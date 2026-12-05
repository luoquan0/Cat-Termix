import { randomUUID } from "node:crypto";
import type { PluginContext } from "@termix/plugin-sdk/backend";
import type { Client, ClientChannel, SFTPWrapper } from "ssh2";
import {
  AgentError,
  AgentPreconditionError,
  type Device,
  projectId,
  requireScope,
} from "./identity.js";
import { AgentRecordCollection } from "./persistence.js";

const MAX_PENDING_PERSIST_WRITES = 128;
const PERSIST_QUEUE_WARN_MS = 2_000;
const SFTP_CONNECT_TIMEOUT_MS = 30_000;
const SFTP_OPERATION_TIMEOUT_MS = 120_000;
const SFTP_OPERATION_GUARD_MS = 125_000;

type JobStatus =
  "QUEUED" | "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELED" | "TIMED_OUT";
export type Job = {
  id: string;
  deviceId: string;
  ownerId: string;
  serverId: string;
  command: string;
  /** A sudo job uses the host-owner credential only inside core. */
  sudo?: boolean;
  /** Server-only correlation for a job durably saved before response loss. */
  requestKey?: string;
  state: JobStatus;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timeoutMs: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  failureReason: string | null;
};
type Attachment = {
  id: string;
  deviceId: string;
  mode: "read-only" | "read-write";
};
type Lease = {
  id: string;
  attachmentId: string;
  expiresAt: string;
};
export type Session = {
  id: string;
  deviceId: string;
  ownerId: string;
  serverId: string;
  state: "CREATING" | "RUNNING" | "FAILED" | "CLOSED";
  runtimeMode: "platform" | "tmux";
  /** Correlates an uncertain create response to the original durable session. */
  requestKey?: string;
  pinned: boolean;
  cols: number;
  rows: number;
  createdAt: string;
  updatedAt: string;
  output: string;
  sequence: number;
  attachments: Attachment[];
  writeLease: Lease | null;
  failureReason: string | null;
};
type Runtime = {
  stream: ClientChannel;
  dispose: () => void;
};
type JobController = { cancel: () => void };
function error(status: number, code: string, message: string): never {
  if (code === "SERVER_DENIED" || code === "INVALID_SERVER_ID")
    throw new AgentPreconditionError(status, code, message);
  throw new AgentError(status, code, message);
}
function allowedInt(
  value: unknown,
  min: number,
  max: number,
  fallback?: number,
): number {
  const number = value === undefined ? fallback : Number(value);
  if (
    !Number.isInteger(number) ||
    number === undefined ||
    number < min ||
    number > max
  )
    return error(400, "INVALID_INPUT", "数字超出允许范围");
  return number;
}
export function serverHostId(value: unknown): number {
  const raw = typeof value === "number" ? String(value) : value;
  if (typeof raw !== "string" || !/^[1-9]\d{0,14}$/.test(raw))
    return error(400, "INVALID_SERVER_ID", "服务器 ID 无效");
  const result = Number(raw);
  if (!Number.isSafeInteger(result))
    return error(400, "INVALID_SERVER_ID", "服务器 ID 无效");
  return result;
}
function persistenceIssue(failure: unknown): string {
  const message = failure instanceof Error ? failure.message : String(failure);
  if (
    failure instanceof AgentError &&
    failure.code === "AGENT_PERSISTENCE_BUSY"
  )
    return "Agent 持久化队列繁忙，请稍后重试";
  if (/exceeds.*byte limit|maximum safe size|data too long/i.test(message))
    return "记录超过插件 KV 容量，请检查历史数据";
  if (/SQLITE_BUSY|database is locked|lock wait timeout/i.test(message))
    return "数据库正被锁定";
  if (/SQLITE_FULL|ENOSPC|no space left|disk full/i.test(message))
    return "持久化存储空间不足";
  if (/readonly|read-only|EACCES|permission denied/i.test(message))
    return "数据库或持久化目录不可写";
  return "数据库或插件存储写入失败";
}

function folderOf(value: string | null): string {
  return value || "";
}
function getHostProject(folder: string | null) {
  return projectId(folder);
}
export function validateRemotePath(input: unknown): string {
  if (
    typeof input !== "string" ||
    !input.trim() ||
    input.length > 4096 ||
    input.includes("\0")
  )
    return error(400, "INVALID_REMOTE_PATH", "远程路径无效");
  return input;
}

export class AgentOperations {
  private readonly activeJobs = new Map<string, JobController>();
  private readonly persistedJobs = new Set<string>();
  private readonly persistedSessions = new Set<string>();
  private readonly jobRecords: AgentRecordCollection<Job>;
  private readonly sessionRecords: AgentRecordCollection<Session>;
  private readonly cancelRequests = new Set<string>();
  private readonly activeSessions = new Map<string, Runtime>();
  private writeQueue: Promise<void> = Promise.resolve();
  private pendingWrites = 0;
  private flushTimers = new Map<string, NodeJS.Timeout>();
  private jobs = new Map<string, Job>();
  private sessions = new Map<string, Session>();

  constructor(private readonly ctx: PluginContext) {
    this.jobRecords = new AgentRecordCollection(
      ctx,
      "agent-jobs",
      "agent-jobs-index-v2",
      "agent-job-v2",
      300,
    );
    this.sessionRecords = new AgentRecordCollection(
      ctx,
      "agent-sessions",
      "agent-sessions-index-v2",
      "agent-session-v2",
      100,
    );
  }

  getMetrics() {
    const queuedJobs = [...this.jobs.values()].filter(
      (job) => job.state === "QUEUED",
    ).length;
    const runningJobs = [...this.jobs.values()].filter(
      (job) => job.state === "RUNNING",
    ).length;
    return {
      persistenceQueueDepth: this.pendingWrites,
      maxPersistenceQueueDepth: MAX_PENDING_PERSIST_WRITES,
      queuedJobs,
      runningJobs,
      activeJobs: this.activeJobs.size,
      activeSessions: this.activeSessions.size,
      totalSessions: this.sessions.size,
    };
  }

  async restore() {
    for (const row of await this.jobRecords.load()) {
      if (row.state === "RUNNING" || row.state === "QUEUED") {
        row.state = "FAILED";
        row.failureReason = "服务重启中断了此任务，不会自动重复执行";
        row.finishedAt = new Date().toISOString();
      }
      this.jobs.set(row.id, row);
      this.persistedJobs.add(row.id);
    }
    for (const row of await this.sessionRecords.load()) {
      if (row.state === "CREATING" || row.state === "RUNNING") {
        row.state = "FAILED";
        row.failureReason =
          row.runtimeMode === "tmux"
            ? "连接已断开；等待重附着原 tmux 会话"
            : "服务重启关闭了平台模式会话";
        row.writeLease = null;
        row.attachments = [];
      }
      this.sessions.set(row.id, row);
      this.persistedSessions.add(row.id);
    }
    await this.saveJobs();
    await this.saveSessions();
  }
  private enqueue(fn: () => Promise<void>): Promise<void> {
    if (this.pendingWrites >= MAX_PENDING_PERSIST_WRITES) {
      this.ctx.log?.warn(
        `Local Agent persistence queue is full (depth=${this.pendingWrites})`,
      );
      return Promise.reject(
        new AgentError(
          503,
          "AGENT_PERSISTENCE_BUSY",
          "Agent 历史记录正在集中写入，请稍后重试",
        ),
      );
    }
    this.pendingWrites += 1;
    const queuedAt = Date.now();
    const next = this.writeQueue.then(async () => {
      const waitedMs = Date.now() - queuedAt;
      if (waitedMs >= PERSIST_QUEUE_WARN_MS) {
        this.ctx.log?.warn(
          `Local Agent persistence queue wait was ${waitedMs}ms (depth=${this.pendingWrites})`,
        );
      }
      await fn();
    });
    const settled = next.finally(() => {
      this.pendingWrites -= 1;
    });
    this.writeQueue = settled.catch(() => undefined);
    return settled;
  }
  private saveJobs() {
    return this.enqueue(() => this.jobRecords.save([...this.jobs.values()]));
  }
  private saveSessions() {
    return this.enqueue(() =>
      this.sessionRecords.save([...this.sessions.values()]),
    );
  }
  private async persistSession(id: string) {
    const timer = this.flushTimers.get(id);
    if (timer) clearTimeout(timer);
    this.flushTimers.delete(id);
    await this.saveSessions();
  }
  private scheduleSessionSave(id: string) {
    if (this.flushTimers.has(id)) return;
    this.flushTimers.set(
      id,
      setTimeout(() => {
        this.flushTimers.delete(id);
        void this.saveSessions().catch(() => undefined);
      }, 750),
    );
  }

  async hostsFor(device: Device) {
    return this.ctx.asUser(device.ownerId, async () => {
      const hosts = await this.ctx.hosts.list();
      return hosts.filter(
        (host) =>
          host.userId === device.ownerId &&
          (device.accessMode === "all" ||
            (device.projectIds.includes(getHostProject(host.folder)) &&
              (device.includeFutureHosts === true ||
                device.hostIds.includes(host.id)))),
      );
    });
  }
  async projectsFor(device: Device) {
    const hosts = await this.hostsFor(device);
    const projects = new Map<
      string,
      { id: string; name: string; kind: "personal"; folder: string }
    >();
    for (const host of hosts) {
      const folder = folderOf(host.folder);
      const id = projectId(host.folder);
      projects.set(id, {
        id,
        name: folder || "未分类主机",
        kind: "personal",
        folder,
      });
    }
    return [...projects.values()];
  }
  async assertHost(device: Device, raw: unknown): Promise<number> {
    const hostId = serverHostId(raw);
    const hosts = await this.hostsFor(device);
    if (!hosts.some((host) => host.id === hostId))
      return error(403, "SERVER_DENIED", "此设备未获该服务器的授权");
    return this.ctx.asUser(device.ownerId, async () => {
      const access = await this.ctx.hosts.checkAccess(hostId, "connect");
      if (!access.hasAccess)
        return error(403, "SERVER_DENIED", "主机连接权限已失效");
      return hostId;
    });
  }
  async publicHosts(device: Device) {
    const hosts = await this.hostsFor(device);
    return hosts.map((host) => ({
      hostId: host.id,
      serverId: String(host.id),
      name: host.name || host.ip,
      projectId: projectId(host.folder),
      projectName: folderOf(host.folder) || "未分类主机",
      connectionType: "ssh",
      address: host.ip,
      port: host.port,
      folder: host.folder,
      tags: host.tags?.split(",").filter(Boolean) ?? [],
    }));
  }
  private publicJob(job: Job): Job {
    const { requestKey: _requestKey, ...safe } = job;
    void _requestKey;
    return { ...safe };
  }
  recoverJob(device: Device, requestKey: string): Job | undefined {
    requireScope(device, "jobs:execute");
    if (!requestKey) return undefined;
    const job = [...this.jobs.values()]
      .slice(-300)
      .find(
        (row) =>
          row.deviceId === device.id &&
          row.requestKey === requestKey &&
          this.persistedJobs.has(row.id),
      );
    return job ? this.publicJob(job) : undefined;
  }

  async createJob(
    device: Device,
    rawHost: unknown,
    command: unknown,
    rawTimeout: unknown,
    sudo: unknown = false,
    requestKey?: string,
  ) {
    requireScope(device, "jobs:execute");
    if (sudo !== true && sudo !== false)
      throw new AgentPreconditionError(
        400,
        "INVALID_SUDO_FLAG",
        "sudo must be a boolean",
      );
    if (sudo) requireScope(device, "sudo:execute");
    const hostId = await this.assertHost(device, rawHost);
    const activeCount = [...this.jobs.values()].filter(
      (job) => job.state === "QUEUED" || job.state === "RUNNING",
    ).length;
    if (activeCount >= 32)
      throw new AgentPreconditionError(
        429,
        "JOB_LIMIT_REACHED",
        "并发任务数已达到上限",
      );
    if (
      typeof command !== "string" ||
      !command.trim() ||
      command.length > 65_536
    )
      throw new AgentPreconditionError(400, "INVALID_COMMAND", "命令长度无效");
    const timeoutMs = rawTimeout === undefined ? 30_000 : Number(rawTimeout);
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 900_000)
      throw new AgentPreconditionError(
        400,
        "INVALID_INPUT",
        "数字超出允许范围",
      );
    const now = new Date().toISOString();
    const job: Job = {
      id: randomUUID(),
      deviceId: device.id,
      ownerId: device.ownerId,
      serverId: String(hostId),
      command,
      sudo: sudo === true,
      requestKey,
      state: "QUEUED",
      stdout: "",
      stderr: "",
      exitCode: null,
      timeoutMs,
      createdAt: now,
      startedAt: null,
      finishedAt: null,
      failureReason: null,
    };
    this.jobs.set(job.id, job);
    try {
      await this.saveJobs(); // Persist the id BEFORE a remote command can start.
    } catch (failure) {
      // No SSH side effect has started: release the idempotency claim,
      // and do not leave a QUEUED ghost consuming slots.
      this.jobs.delete(job.id);
      throw new AgentPreconditionError(
        503,
        "JOB_PERSIST_FAILED",
        "任务未成功入队：" + persistenceIssue(failure),
      );
    }
    this.persistedJobs.add(job.id);
    void this.executeJob(job, hostId);
    return this.publicJob(job);
  }
  private async executeJob(job: Job, hostId: number) {
    if (job.state === "CANCELED" || this.cancelRequests.has(job.id)) {
      this.cancelRequests.delete(job.id);
      return;
    }
    let end: (() => void) | null = null;
    let timedOut = false;
    let aborted = false;
    let timer: NodeJS.Timeout | undefined;
    try {
      job.state = "RUNNING";
      job.startedAt = new Date().toISOString();
      await this.saveJobs();
      if (this.cancelRequests.has(job.id)) {
        aborted = true;
        throw new Error("Canceled");
      }
      if (job.sudo === true) {
        await this.ctx.asUser(job.ownerId, async () => {
          // The stored secret never enters this plugin. Core owns the
          // dedicated sudo stdin channel, cancellation and SSH connection.
          const controller = new AbortController();
          const cancel = () => {
            aborted = true;
            controller.abort();
          };
          if (this.cancelRequests.has(job.id)) {
            cancel();
            throw new Error("Canceled");
          }
          end = cancel;
          this.activeJobs.set(job.id, { cancel });
          timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, job.timeoutMs);
          try {
            const result = await this.ctx.ssh.execSudo(hostId, job.command, {
              timeoutMs: job.timeoutMs,
              signal: controller.signal,
              onStdout: (chunk) => {
                if (job.stdout.length < 65_536)
                  job.stdout = (job.stdout + chunk).slice(0, 65_536);
              },
              onStderr: (chunk) => {
                if (job.stderr.length < 65_536)
                  job.stderr = (job.stderr + chunk).slice(0, 65_536);
              },
            });
            job.exitCode = result.exitCode;
          } finally {
            if (timer) clearTimeout(timer);
            this.activeJobs.delete(job.id);
          }
        });
      } else {
        await this.ctx.asUser(job.ownerId, async () => {
          const remainingMs = () =>
            Math.max(
              1,
              job.timeoutMs -
                (Date.now() - Date.parse(job.startedAt ?? job.createdAt)),
            );
          let abandoned = false;
          let rejectPending: ((reason: Error) => void) | undefined;
          const pending = new Promise<never>((_resolve, reject) => {
            rejectPending = reject;
          });
          const cancelPending = () => {
            aborted = true;
            abandoned = true;
            rejectPending?.(new Error("Canceled"));
          };
          this.activeJobs.set(job.id, { cancel: cancelPending });
          timer = setTimeout(() => {
            timedOut = true;
            abandoned = true;
            rejectPending?.(new Error("Timed out waiting for SSH connection"));
          }, remainingMs());
          const connecting = Promise.resolve()
            .then(() =>
              this.ctx.ssh.connect<Client>(hostId, {
                purpose: "agent-job",
                profile: "background",
              }),
            )
            .then((connection) => {
              if (abandoned || this.cancelRequests.has(job.id)) {
                connection.dispose();
                throw new Error("SSH connection abandoned");
              }
              return connection;
            });
          let connection: Awaited<typeof connecting>;
          try {
            if (this.cancelRequests.has(job.id)) cancelPending();
            connection = await Promise.race([connecting, pending]);
          } finally {
            if (timer) clearTimeout(timer);
            timer = undefined;
            this.activeJobs.delete(job.id);
            if (timedOut || aborted) abandoned = true;
          }
          try {
            await new Promise<void>((resolve, reject) => {
              let settled = false;
              const finish = (failure?: Error) => {
                if (settled) return;
                settled = true;
                if (timer) clearTimeout(timer);
                this.activeJobs.delete(job.id);
                if (failure) reject(failure);
                else resolve();
              };
              let openedStream: ClientChannel | undefined;
              end = () => {
                aborted = true;
                finish(new Error("Canceled"));
                openedStream?.close();
              };
              if (this.cancelRequests.has(job.id)) {
                end();
                return;
              }
              // Deadline covers an SSH exec callback that never returns.
              timer = setTimeout(() => {
                timedOut = true;
                finish(new Error("Timed out"));
                openedStream?.close();
              }, remainingMs());
              this.activeJobs.set(job.id, { cancel: () => end?.() });
              connection.client.exec(job.command, (err, stream) => {
                if (settled) {
                  stream?.close();
                  return;
                }
                if (err) {
                  finish(err);
                  return;
                }
                if (this.cancelRequests.has(job.id)) {
                  aborted = true;
                  stream.close();
                  finish(new Error("Canceled"));
                  return;
                }
                openedStream = stream;
                const append = (
                  field: "stdout" | "stderr",
                  chunk: Buffer | string,
                ) => {
                  const current = job[field];
                  if (current.length < 65_536)
                    job[field] = (current + chunk.toString()).slice(0, 65_536);
                };
                stream.on("data", (chunk: Buffer | string) =>
                  append("stdout", chunk),
                );
                stream.stderr.on("data", (chunk: Buffer | string) =>
                  append("stderr", chunk),
                );
                stream.on("exit", (code: number | null) => {
                  job.exitCode = code;
                });
                stream.on("close", () => finish());
                stream.on("error", (failure: Error) => finish(failure));
              });
            });
          } finally {
            connection.dispose();
          }
        });
      }
      job.state = job.exitCode === 0 ? "SUCCEEDED" : "FAILED";
      if (job.state === "FAILED") job.failureReason = "远程命令返回非零退出码";
    } catch (failure) {
      job.state = timedOut
        ? "TIMED_OUT"
        : aborted || this.cancelRequests.has(job.id)
          ? "CANCELED"
          : "FAILED";
      job.failureReason =
        failure instanceof Error ? failure.message.slice(0, 200) : "运行失败";
    } finally {
      if (timer) clearTimeout(timer);
      if (end) this.activeJobs.delete(job.id);
      this.cancelRequests.delete(job.id);
      job.finishedAt = new Date().toISOString();
      await this.saveJobs().catch(() => undefined);
    }
  }
  async listJobs(device: Device) {
    requireScope(device, "jobs:execute");
    return [...this.jobs.values()]
      .filter((job) => job.deviceId === device.id)
      .map((job) => this.publicJob(job));
  }
  getJob(device: Device, id: string): Job {
    requireScope(device, "jobs:execute");
    const job = this.jobs.get(id);
    if (!job || job.deviceId !== device.id)
      return error(404, "JOB_NOT_FOUND", "任务不存在");
    return this.publicJob(job);
  }
  async cancelJob(device: Device, id: string) {
    const job = this.getJob(device, id);
    if (job.state === "QUEUED" || job.state === "RUNNING")
      this.cancelRequests.add(id);
    if (job.state === "QUEUED") {
      const original = this.jobs.get(id)!;
      original.state = "CANCELED";
      original.finishedAt = new Date().toISOString();
    } else if (job.state === "RUNNING") this.activeJobs.get(id)?.cancel();
    await this.saveJobs();
    return this.getJob(device, id);
  }

  private getSession(device: Device, id: string): Session {
    const session = this.sessions.get(id);
    if (!session || session.deviceId !== device.id)
      return error(404, "SESSION_NOT_FOUND", "会话不存在");
    return session;
  }
  private publicSession(session: Session) {
    const { output: _output, requestKey: _requestKey, ...safe } = session;
    void _output;
    void _requestKey;
    return structuredClone(safe);
  }
  recoverSession(device: Device, requestKey: string) {
    requireScope(device, "sessions:create");
    if (!requestKey) return undefined;
    const session = [...this.sessions.values()]
      .slice(-100)
      .find(
        (row) =>
          row.deviceId === device.id &&
          row.requestKey === requestKey &&
          this.persistedSessions.has(row.id),
      );
    return session ? this.publicSession(session) : undefined;
  }
  private async openSession(session: Session) {
    const id = Number(session.serverId);
    await this.ctx.asUser(session.ownerId, async () => {
      const connection = await this.ctx.ssh.connect<Client>(id, {
        purpose: "agent-session",
        profile: "terminal",
      });
      try {
        const stream = await new Promise<ClientChannel>((resolve, reject) => {
          connection.client.shell(
            { cols: session.cols, rows: session.rows, term: "xterm-256color" },
            (failure, channel) =>
              failure ? reject(failure) : resolve(channel),
          );
        });
        if (session.state === "CLOSED") {
          stream.end();
          throw new AgentPreconditionError(
            401,
            "DEVICE_NOT_AUTHORIZED",
            "Device access was revoked",
          );
        }
        this.activeSessions.set(session.id, {
          stream,
          dispose: connection.dispose,
        });
        stream.on("data", (chunk: Buffer | string) => {
          session.output = (session.output + chunk.toString()).slice(-262_144);
          session.sequence += 1;
          this.scheduleSessionSave(session.id);
        });
        stream.on("close", () => {
          if (this.activeSessions.get(session.id)?.stream !== stream) {
            connection.dispose();
            return;
          }
          if (session.state === "RUNNING") {
            session.state = "FAILED";
            session.failureReason =
              session.runtimeMode === "tmux"
                ? "连接已断开；等待重附着原 tmux 会话"
                : "SSH PTY 已结束";
          }
          this.activeSessions.delete(session.id);
          connection.dispose();
          this.scheduleSessionSave(session.id);
        });
        if (session.runtimeMode === "tmux")
          stream.write(
            "tmux new-session -A -s cat-agent-" +
              session.id.slice(0, 12) +
              "\n",
          );
      } catch (e) {
        connection.dispose();
        throw e;
      }
    });
  }
  async createSession(
    device: Device,
    raw: Record<string, unknown>,
    requestKey?: string,
  ) {
    requireScope(device, "sessions:create");
    const id = await this.assertHost(device, raw.serverId);
    const active = [...this.sessions.values()].filter(
      (x) =>
        x.deviceId === device.id &&
        (x.state === "RUNNING" || x.state === "CREATING"),
    );
    if (active.length >= device.maxConcurrentSessions)
      return error(429, "SESSION_LIMIT_REACHED", "设备达到最大会话数量");
    const runtimeMode =
      raw.runtimeMode === "tmux" ||
      (raw.runtimeMode === undefined && raw.pinned === true)
        ? "tmux"
        : "platform";
    if (
      raw.runtimeMode &&
      !["platform", "tmux"].includes(String(raw.runtimeMode))
    )
      return error(400, "INVALID_MODE", "SSH 会话模式无效");
    const now = new Date().toISOString();
    const session: Session = {
      id: randomUUID(),
      deviceId: device.id,
      ownerId: device.ownerId,
      serverId: String(id),
      state: "CREATING",
      runtimeMode,
      requestKey,
      pinned: raw.pinned === true,
      cols: allowedInt(raw.cols, 20, 500, 120),
      rows: allowedInt(raw.rows, 5, 300, 30),
      createdAt: now,
      updatedAt: now,
      output: "",
      sequence: 0,
      attachments: [],
      writeLease: null,
      failureReason: null,
    };
    this.sessions.set(session.id, session);
    try {
      await this.saveSessions();
    } catch (failure) {
      this.sessions.delete(session.id);
      // Session SSH has not been opened. This denial is safe to retry.
      throw new AgentPreconditionError(
        503,
        "SESSION_PERSIST_FAILED",
        "会话未成功创建：" + persistenceIssue(failure),
      );
    }
    this.persistedSessions.add(session.id);
    try {
      await this.openSession(session);
      session.state = "RUNNING";
    } catch (failure) {
      if ((session.state as Session["state"]) !== "CLOSED")
        session.state = "FAILED";
      session.failureReason =
        failure instanceof Error ? failure.message.slice(0, 200) : "连接失败";
    }
    session.updatedAt = new Date().toISOString();
    await this.saveSessions();
    return this.publicSession(session);
  }
  async listSessions(device: Device) {
    requireScope(device, "sessions:read");
    return [...this.sessions.values()]
      .filter((session) => session.deviceId === device.id)
      .map((s) => this.publicSession(s));
  }
  sessionStatus(device: Device, id: string) {
    requireScope(device, "sessions:read");
    return this.publicSession(this.getSession(device, id));
  }
  async attachSession(
    device: Device,
    id: string,
    mode: unknown,
    takeover = false,
  ) {
    requireScope(device, "sessions:read");
    const session = this.getSession(device, id);
    if (
      session.state === "FAILED" &&
      session.runtimeMode === "tmux" &&
      session.failureReason === "连接已断开；等待重附着原 tmux 会话"
    ) {
      // Explicit attach is the recovery boundary. Never reconnect to a host
      // without re-checking its CURRENT owner grants after restart.
      session.state = "CREATING";
      try {
        await this.persistSession(id);
        await this.assertHost(device, session.serverId);
        await this.openSession(session); // Same session ID reattaches original tmux.
        session.state = "RUNNING";
        session.failureReason = null;
        session.updatedAt = new Date().toISOString();
        await this.persistSession(id);
      } catch {
        session.state = "FAILED";
        session.failureReason = "连接已断开；等待重附着原 tmux 会话";
        await this.persistSession(id);
        return error(
          503,
          "TMUX_RECONNECT_FAILED",
          "无法重附着远端 tmux 会话，请检查主机连接和权限",
        );
      }
    }
    if (session.state !== "RUNNING")
      return error(409, "SESSION_NOT_RUNNING", "会话未连接");
    if (mode !== "read-only" && mode !== "read-write")
      return error(400, "INVALID_MODE", "附件模式无效");
    if (mode === "read-write") requireScope(device, "sessions:write");
    if (
      mode === "read-write" &&
      session.writeLease &&
      Date.parse(session.writeLease.expiresAt) > Date.now() &&
      !takeover
    )
      return error(409, "WRITE_LEASE_HELD", "已有其他附件持有写入租约");
    const attachmentId = randomUUID();
    const attachment: Attachment = {
      id: attachmentId,
      deviceId: device.id,
      mode,
    };
    session.attachments.push(attachment);
    if (mode === "read-write") {
      session.writeLease = {
        id: randomUUID(),
        attachmentId,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      };
    }
    await this.persistSession(id);
    return {
      attachmentId,
      mode,
      lease: mode === "read-write" ? { ...session.writeLease } : null,
      session: this.publicSession(session),
    };
  }
  async readSession(device: Device, id: string, cursor?: string) {
    requireScope(device, "sessions:read");
    const s = this.getSession(device, id);
    const position = cursor === undefined ? 0 : Number(cursor);
    if (!Number.isInteger(position) || position < 0)
      return error(400, "INVALID_CURSOR", "输出游标无效");
    return {
      sessionId: id,
      chunks:
        position < s.sequence
          ? [
              {
                generation: 1,
                sequence: s.sequence,
                data: s.output,
                timestamp: s.updatedAt,
              },
            ]
          : [],
      nextCursor: String(s.sequence),
      hasMore: false,
      state: s.state,
    };
  }
  async writeSession(
    device: Device,
    id: string,
    input: Record<string, unknown>,
  ) {
    requireScope(device, "sessions:write");
    const session = this.getSession(device, id);
    const lease = session.writeLease;
    if (
      !lease ||
      lease.id !== input.leaseId ||
      lease.attachmentId !== input.attachmentId ||
      Date.parse(lease.expiresAt) <= Date.now()
    )
      return error(409, "WRITE_LEASE_INVALID", "缺少有效写入租约");
    if (typeof input.data !== "string" || input.data.length > 1_048_576)
      return error(400, "INVALID_INPUT", "输入无效");
    const runtime = this.activeSessions.get(id);
    if (!runtime || session.state !== "RUNNING")
      return error(409, "SESSION_NOT_RUNNING", "SSH 终端已断开");
    runtime.stream.write(input.data);
    lease.expiresAt = new Date(Date.now() + 60_000).toISOString();
    await this.saveSessions();
    return { written: Buffer.byteLength(input.data), lease: { ...lease } };
  }
  async resizeSession(
    device: Device,
    id: string,
    input: Record<string, unknown>,
  ) {
    requireScope(device, "sessions:write");
    const session = this.getSession(device, id);
    if (
      !session.writeLease ||
      session.writeLease.id !== input.leaseId ||
      session.writeLease.attachmentId !== input.attachmentId ||
      Date.parse(session.writeLease.expiresAt) <= Date.now()
    )
      return error(409, "WRITE_LEASE_INVALID", "缺少有效写入租约");
    const cols = allowedInt(input.cols, 20, 500);
    const rows = allowedInt(input.rows, 5, 300);
    const runtime = this.activeSessions.get(id);
    if (!runtime) return error(409, "SESSION_NOT_RUNNING", "会话不在线");
    runtime.stream.setWindow(rows, cols, 0, 0);
    session.cols = cols;
    session.rows = rows;
    await this.saveSessions();
    return this.publicSession(session);
  }
  async detachSession(device: Device, id: string, attachmentId: string) {
    requireScope(device, "sessions:read");
    const session = this.getSession(device, id);
    const attachment = session.attachments.find(
      (a) => a.id === attachmentId && a.deviceId === device.id,
    );
    if (!attachment) return error(404, "ATTACHMENT_NOT_FOUND", "附件不存在");
    session.attachments = session.attachments.filter(
      (a) => a.id !== attachmentId,
    );
    if (session.writeLease?.attachmentId === attachmentId)
      session.writeLease = null;
    await this.saveSessions();
    return { detached: true };
  }
  async closeSession(device: Device, id: string) {
    requireScope(device, "sessions:close");
    const session = this.getSession(device, id);
    const runtime = this.activeSessions.get(id);
    if (runtime) {
      runtime.stream.end("exit\n");
      runtime.dispose();
      this.activeSessions.delete(id);
    }
    session.state = "CLOSED";
    session.writeLease = null;
    session.attachments = [];
    session.updatedAt = new Date().toISOString();
    await this.persistSession(id);
    return this.publicSession(session);
  }
  async disconnectDevice(deviceId: string) {
    for (const job of this.jobs.values()) {
      if (
        job.deviceId !== deviceId ||
        !["QUEUED", "RUNNING"].includes(job.state)
      )
        continue;
      this.cancelRequests.add(job.id);
      this.activeJobs.get(job.id)?.cancel();
      if (job.state === "QUEUED") {
        job.state = "CANCELED";
        job.finishedAt = new Date().toISOString();
      }
    }
    for (const session of this.sessions.values()) {
      if (session.deviceId !== deviceId) continue;
      session.state = "CLOSED";
      session.writeLease = null;
      session.attachments = [];
      session.updatedAt = new Date().toISOString();
      const runtime = this.activeSessions.get(session.id);
      this.activeSessions.delete(session.id);
      runtime?.dispose();
      await this.persistSession(session.id);
    }
    await this.saveJobs();
  }

  async stop() {
    for (const ctl of this.activeJobs.values()) ctl.cancel();
    this.activeJobs.clear();
    for (const [id, item] of this.activeSessions) {
      const session = this.sessions.get(id);
      if (session && session.state === "RUNNING") {
        session.state = "FAILED";
        session.failureReason =
          session.runtimeMode === "tmux"
            ? "连接已断开；等待重附着原 tmux 会话"
            : "服务停机中断了平台会话";
        session.writeLease = null;
        session.attachments = [];
        session.updatedAt = new Date().toISOString();
      }
      item.dispose();
    }
    this.activeSessions.clear();
    for (const timer of this.flushTimers.values()) clearTimeout(timer);
    this.flushTimers.clear();
    await this.saveSessions();
  }

  async withSftp<T>(
    device: Device,
    serverId: unknown,
    scope: "files:read" | "files:write",
    fn: (sftp: SFTPWrapper) => Promise<T>,
  ): Promise<T> {
    requireScope(device, scope);
    const id = await this.assertHost(device, serverId);
    return this.ctx.asUser(device.ownerId, async () => {
      let connection: { client: Client; dispose: () => void };
      try {
        connection = await this.ctx.ssh.connect<Client>(id, {
          purpose: "agent-file",
          profile: "stream",
          timeoutMs: SFTP_CONNECT_TIMEOUT_MS,
        });
      } catch (failure) {
        if (failure instanceof AgentError) throw failure;
        this.ctx.log?.error(
          `Local Agent SSH file connection failed for host ${id}`,
          failure instanceof Error ? failure : new Error(String(failure)),
        );
        throw new AgentError(
          502,
          "SSH_FILE_CONNECT_FAILED",
          "无法建立远程文件连接，请检查 SSH 状态后重试",
        );
      }

      let sftp: SFTPWrapper | null = null;
      try {
        sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
          let settled = false;
          const timer = setTimeout(() => {
            settled = true;
            reject(
              new AgentError(
                504,
                "SFTP_CHANNEL_TIMEOUT",
                "等待远程 SFTP 通道超时",
              ),
            );
          }, SFTP_CONNECT_TIMEOUT_MS);
          try {
            connection.client.sftp((failure, handle) => {
              if (settled) {
                try {
                  handle?.end();
                } catch {
                  // A late channel callback must not escape after timeout.
                }
                return;
              }
              settled = true;
              clearTimeout(timer);
              if (failure) {
                try {
                  handle?.end();
                } catch {
                  // The connection is disposed by the enclosing finally block.
                }
                reject(failure);
              } else if (!handle) {
                reject(new Error("SFTP channel was not created"));
              } else {
                resolve(handle);
              }
            });
          } catch (failure) {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              reject(failure);
            }
          }
        });

        let timer: NodeJS.Timeout | undefined;
        try {
          const operation = Promise.resolve().then(() => fn(sftp!));
          const timeout = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () =>
                reject(
                  new AgentError(
                    504,
                    "SFTP_OPERATION_TIMEOUT",
                    "远程文件操作超时；请先确认远程文件状态，再决定是否重试",
                  ),
                ),
              SFTP_OPERATION_GUARD_MS,
            );
          });
          return await Promise.race([operation, timeout]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      } catch (failure) {
        if (failure instanceof AgentError) throw failure;
        this.ctx.log?.error(
          `Local Agent SFTP operation failed for host ${id}`,
          failure instanceof Error ? failure : new Error(String(failure)),
        );
        const message =
          failure instanceof Error ? failure.message.slice(0, 160) : "未知错误";
        throw new AgentError(
          502,
          "SFTP_OPERATION_FAILED",
          `远程 SFTP 操作失败：${message}`,
        );
      } finally {
        try {
          sftp?.end();
        } catch {
          // The SSH connection is disposed immediately below as a final guard.
        }
        try {
          connection.dispose();
        } catch (failure) {
          this.ctx.log?.warn(
            `Local Agent SSH file connection cleanup failed for host ${id}: ${failure instanceof Error ? failure.message : String(failure)}`,
          );
        }
      }
    });
  }
  async listFiles(device: Device, serverId: unknown, rawPath: unknown) {
    const path = validateRemotePath(rawPath ?? ".");
    return this.withSftp(device, serverId, "files:read", async (sftp) => {
      const entries = await new Promise<import("ssh2").FileEntryWithStats[]>(
        (resolve, reject) =>
          sftp.readdir(path, (err, rows) =>
            err ? reject(err) : resolve(rows),
          ),
      );
      return {
        path,
        files: entries.slice(0, 2000).map((row) => ({
          name: row.filename,
          path: path.replace(/\/+$/, "") + "/" + row.filename,
          type: row.attrs.isDirectory()
            ? "directory"
            : row.attrs.isSymbolicLink()
              ? "link"
              : "file",
          size: row.attrs.size,
          modifiedAt: row.attrs.mtime
            ? new Date(row.attrs.mtime * 1000).toISOString()
            : null,
          permissions: row.attrs.mode,
        })),
      };
    });
  }
  async readFile(device: Device, serverId: unknown, rawPath: unknown) {
    const path = validateRemotePath(rawPath);
    return this.withSftp(device, serverId, "files:read", async (sftp) => {
      const chunks: Buffer[] = [];
      let size = 0;
      const stream = sftp.createReadStream(path);
      await new Promise<void>((resolve, reject) => {
        stream.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 4_194_304)
            stream.destroy(
              new AgentError(413, "FILE_TOO_LARGE", "文件读取超过 4 MiB"),
            );
          else chunks.push(chunk);
        });
        stream.on("end", resolve);
        stream.on("error", reject);
      });
      const buffer = Buffer.concat(chunks);
      if (buffer.includes(0))
        return error(400, "BINARY_FILE", "仅支持文本读取");
      return {
        path,
        content: buffer.toString("utf8"),
        encoding: "utf8" as const,
        size: buffer.length,
        truncated: false,
      };
    });
  }
  async downloadFile(device: Device, serverId: unknown, rawPath: unknown) {
    const path = validateRemotePath(rawPath);
    return this.withSftp(device, serverId, "files:read", async (sftp) => {
      const buffers: Buffer[] = [];
      let size = 0;
      const stream = sftp.createReadStream(path);
      await new Promise<void>((resolve, reject) => {
        stream.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 64 * 1024 * 1024)
            stream.destroy(
              new AgentError(413, "FILE_TOO_LARGE", "下载超过 64 MiB"),
            );
          else buffers.push(chunk);
        });
        stream.on("end", resolve);
        stream.on("error", reject);
      });
      return Buffer.concat(buffers);
    });
  }
  async uploadFile(
    device: Device,
    serverId: unknown,
    rawPath: unknown,
    bytes: Buffer,
  ) {
    const path = validateRemotePath(rawPath);
    if (bytes.length > 64 * 1024 * 1024)
      return error(413, "FILE_TOO_LARGE", "文件超过 64 MiB");
    return this.withSftp(device, serverId, "files:write", async (sftp) => {
      await new Promise<void>((resolve, reject) => {
        const stream = sftp.createWriteStream(path, {
          flags: "w",
          mode: 0o600,
        });
        let finished = false;
        let closed = false;
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(
            new AgentError(
              504,
              "SFTP_UPLOAD_TIMEOUT",
              "文件上传超时；请先检查远程文件是否已写入，再决定是否重试",
            ),
          );
          stream.destroy();
        }, SFTP_OPERATION_TIMEOUT_MS);
        const finish = (failure?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (failure) reject(failure);
          else resolve();
        };
        stream.once("finish", () => {
          finished = true;
          if (closed) finish();
        });
        stream.once("close", () => {
          closed = true;
          if (!finished) {
            finish(new Error("SFTP upload stream closed before finishing"));
          } else {
            finish();
          }
        });
        stream.once("error", (failure: Error) => finish(failure));
        try {
          stream.end(bytes);
        } catch (failure) {
          finish(
            failure instanceof Error ? failure : new Error(String(failure)),
          );
        }
      });
      return { serverId: String(serverId), path, size: bytes.length };
    });
  }
  async mkdir(
    device: Device,
    serverId: unknown,
    rawPath: unknown,
    recursive: boolean,
  ) {
    const path = validateRemotePath(rawPath);
    return this.withSftp(device, serverId, "files:write", async (sftp) => {
      if (recursive) {
        const parts = path.split("/").filter(Boolean);
        let current = path.startsWith("/") ? "/" : "";
        for (const part of parts) {
          current += (current && !current.endsWith("/") ? "/" : "") + part;
          await new Promise<void>((resolve, reject) => {
            sftp.mkdir(current, (err) => {
              if (!err || (err as NodeJS.ErrnoException).code === "EEXIST")
                resolve();
              else
                sftp.stat(current, (statErr, row) =>
                  !statErr && row.isDirectory() ? resolve() : reject(err),
                );
            });
          });
        }
      } else
        await new Promise<void>((resolve, reject) =>
          sftp.mkdir(path, (err) => (err ? reject(err) : resolve())),
        );
      return { serverId: String(serverId), path };
    });
  }
  async rename(
    device: Device,
    serverId: unknown,
    sourceRaw: unknown,
    destinationRaw: unknown,
  ) {
    const sourcePath = validateRemotePath(sourceRaw);
    const destinationPath = validateRemotePath(destinationRaw);
    return this.withSftp(device, serverId, "files:write", async (sftp) => {
      await new Promise<void>((resolve, reject) =>
        sftp.rename(sourcePath, destinationPath, (err) =>
          err ? reject(err) : resolve(),
        ),
      );
      return { serverId: String(serverId), sourcePath, destinationPath };
    });
  }
  async deleteFile(
    device: Device,
    serverId: unknown,
    rawPath: unknown,
    recursive: boolean,
  ) {
    const path = validateRemotePath(rawPath);
    if (path === "/" || path === "." || path === "..")
      return error(400, "UNSAFE_PATH", "不能删除根目录");
    return this.withSftp(device, serverId, "files:write", async (sftp) => {
      const remove = async (target: string, depth = 0): Promise<void> => {
        if (depth > 10)
          return error(400, "RECURSION_LIMIT", "删除目录超过深度限制");
        const stats = await new Promise<import("ssh2").Stats>(
          (resolve, reject) =>
            sftp.lstat(target, (err, value) =>
              err ? reject(err) : resolve(value),
            ),
        );
        if (stats.isDirectory()) {
          if (recursive) {
            const files = await new Promise<
              import("ssh2").FileEntryWithStats[]
            >((resolve, reject) =>
              sftp.readdir(target, (err, rows) =>
                err ? reject(err) : resolve(rows),
              ),
            );
            for (const row of files)
              await remove(
                target.replace(/\/+$/, "") + "/" + row.filename,
                depth + 1,
              );
          }
          await new Promise<void>((resolve, reject) =>
            sftp.rmdir(target, (err) => (err ? reject(err) : resolve())),
          );
        } else
          await new Promise<void>((resolve, reject) =>
            sftp.unlink(target, (err) => (err ? reject(err) : resolve())),
          );
      };
      await remove(path);
      return { serverId: String(serverId), path };
    });
  }
}
