import { randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import type { TerminalSession } from "./session-manager.js";

export interface SharedCommandResult {
  output: string;
  error?: string;
  code: number | null;
}
interface PendingRun {
  begin: string;
  end: string;
  pending: string;
  started: boolean;
  code: number | null;
  output: string;
  truncated: boolean;
  header: string;
  finish: (reason?: string) => void;
  cancel: (reason: string) => void;
}
interface PromptState {
  ready: boolean;
  dirty: boolean;
  alternate: boolean;
  tail: string;
  readlinePromptSeen: boolean;
  probePending: boolean;
  probeSawNewline: boolean;
  probeAllowFirstLine: boolean;
  probeBuffer: string;
  probeTimer?: NodeJS.Timeout;
  readyWaiters: Set<() => void>;
  run?: PendingRun;
}
const LIMIT = 64 * 1024;
const PROMPT_PROBE_DELAY_MS = 200;
const INITIAL_PROMPT_WAIT_MS = 5_000;
const SHELL_PROMPT =
  /^(?:[A-Za-z0-9_.-]{1,64}@[A-Za-z0-9_.-]{1,128}(?::[^\r\n]{0,128})?|\[[^\]\r\n]{1,160}\])[#$%>]$/;
// These keys only move the cursor, redraw/scroll the terminal, or report focus.
// They must not make an otherwise idle shell look like it has unsubmitted input.
const NON_MUTATING_INPUT =
  /^(?:\x0c|[\x01\x02\x05\x06]|\x1b\[[0-9;]*[CDFH]|\x1b\[(?:1|4|5|6)~|\x1b\[[IO]|\x1bO[CDHF])$/;

/** Executes on the existing PTY, never a second SSH connection. */
export class SharedTerminalRunner {
  private states = new Map<string, PromptState>();
  private state(id: string): PromptState {
    let state = this.states.get(id);
    if (!state) {
      state = {
        ready: false,
        dirty: false,
        alternate: false,
        tail: "",
        readlinePromptSeen: false,
        // The first PTY output belongs to shell startup. Probe it immediately
        // so non-Readline shells can become ready without a synthetic Enter.
        probePending: true,
        probeSawNewline: false,
        probeAllowFirstLine: true,
        probeBuffer: "",
        readyWaiters: new Set(),
      };
      this.states.set(id, state);
    }
    return state;
  }
  isReady(id: string): boolean {
    const s = this.state(id);
    return s.ready && !s.dirty && !s.alternate && !s.run;
  }
  /** Gate human/service input before writing to the PTY. Ctrl+C takes over. */
  input(id: string, data: string): boolean {
    const s = this.state(id);
    if (/^\x1b\[[?\d;]*[Rcn]$/.test(data)) return true;
    if (s.run) {
      if (data.includes("\x03"))
        s.run.cancel("Interrupted by the user (Ctrl+C)");
      return false;
    }
    if (NON_MUTATING_INPUT.test(data)) {
      // Scrolling/cursor keys must not cancel initial shell-startup detection.
      if (!s.probeAllowFirstLine) this.clearPromptProbe(s);
      return true;
    }
    if (/[\r\n\x03]/.test(data)) {
      const submittedText = s.dirty || /[^\r\n\x03]/.test(data);
      s.ready = false;
      s.dirty = false;
      if (!submittedText || data.includes("\x03")) this.beginPromptProbe(s);
      else this.clearPromptProbe(s);
    } else if (data) {
      this.clearPromptProbe(s);
      s.dirty = true;
    }
    this.notifyStateWaiters(s);
    return true;
  }
  private notifyStateWaiters(s: PromptState): void {
    for (const notify of [...s.readyWaiters]) notify();
  }
  private clearPromptProbe(s: PromptState): void {
    if (s.probeTimer) clearTimeout(s.probeTimer);
    s.probeTimer = undefined;
    s.probePending = false;
    s.probeSawNewline = false;
    s.probeAllowFirstLine = false;
    s.probeBuffer = "";
  }
  private beginPromptProbe(s: PromptState): void {
    this.clearPromptProbe(s);
    s.probePending = true;
  }
  /**
   * Wait briefly for the first shell prompt (or an explicit empty-Enter probe)
   * to settle. A pending command, typed input, or alternate-screen app cancels
   * the wait; no bytes are written to the PTY while this wait is active.
   */
  private waitForPrompt(
    id: string,
    s: PromptState,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    if (this.isReady(id)) return Promise.resolve(true);
    if (!s.probePending || s.dirty || s.alternate || s.run || signal?.aborted)
      return Promise.resolve(false);
    return new Promise((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      let check: () => void = () => {};
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", finish);
        s.readyWaiters.delete(check);
        resolve(this.states.get(id) === s && this.isReady(id));
      };
      check = () => {
        if (
          this.states.get(id) !== s ||
          this.isReady(id) ||
          !s.probePending ||
          s.dirty ||
          s.alternate ||
          s.run ||
          signal?.aborted
        )
          finish();
      };
      timer = setTimeout(finish, INITIAL_PROMPT_WAIT_MS);
      s.readyWaiters.add(check);
      signal?.addEventListener("abort", finish, { once: true });
      check();
    });
  }
  /**
   * BusyBox ash and other non-Readline shells do not emit bracketed-paste
   * mode markers. The first PTY output is probed automatically; later probes
   * require an explicit empty Enter/Ctrl+C. Only stable, host-qualified
   * prompts are accepted, never arbitrary output.
   */
  private observePromptProbe(s: PromptState, data: string): void {
    if (!s.probePending || s.readlinePromptSeen) return;
    s.probeBuffer = (s.probeBuffer + data).slice(-2048);
    s.probeSawNewline ||= /[\r\n]/.test(data);
    const candidate = () => {
      const plain = stripVTControlCharacters(s.probeBuffer).replace(
        /\r\n?/g,
        "\n",
      );
      return plain.slice(plain.lastIndexOf("\n") + 1).trimEnd();
    };
    const hasLineStart = s.probeSawNewline || s.probeAllowFirstLine;
    if (!hasLineStart || !SHELL_PROMPT.test(candidate())) {
      if (s.probeTimer) clearTimeout(s.probeTimer);
      s.probeTimer = undefined;
      return;
    }
    if (s.probeTimer) clearTimeout(s.probeTimer);
    s.probeTimer = setTimeout(() => {
      s.probeTimer = undefined;
      if (
        !s.probePending ||
        s.readlinePromptSeen ||
        !(s.probeSawNewline || s.probeAllowFirstLine) ||
        !SHELL_PROMPT.test(candidate())
      )
        return;
      this.clearPromptProbe(s);
      s.ready = true;
      s.dirty = false;
      if (s.run && s.run.code !== null) s.run.finish();
      this.notifyStateWaiters(s);
    }, PROMPT_PROBE_DELAY_MS);
  }
  /** Observe shell prompt state without treating arbitrary output as a prompt. */
  filterOutput(id: string, data: string): string {
    const s = this.state(id);
    const controls = s.tail + data;
    const pattern = /\x1b\[\?(2004|1049|1047|47)([hl])/g;
    for (const match of controls.matchAll(pattern)) {
      if (match[1] === "2004") {
        if (match[2] === "h") {
          s.readlinePromptSeen = true;
          this.clearPromptProbe(s);
          s.ready = true;
          s.dirty = false;
        } else {
          s.readlinePromptSeen = false;
          s.ready = false;
        }
      } else s.alternate = match[2] === "h";
    }
    this.observePromptProbe(s, data);
    this.notifyStateWaiters(s);
    const escape = controls.lastIndexOf("\x1b");
    const tail = escape >= 0 ? controls.slice(escape) : "";
    s.tail = /^\x1b(?:\[(?:\?(?:\d*)?)?)?$/.test(tail) ? tail : "";
    const run = s.run;
    if (!run) return data;
    if (run.code !== null) {
      if (s.ready) run.finish();
      return data;
    }
    run.pending += data;
    let visible = "";
    if (!run.started) {
      const start = run.pending.indexOf(run.begin);
      if (start < 0) {
        run.pending = run.pending.slice(-(run.begin.length - 1));
        return "";
      }
      run.started = true;
      run.pending = run.pending.slice(start + run.begin.length);
      visible = run.header;
    }
    const end = run.pending.indexOf(run.end);
    if (end >= 0) {
      const closing = run.pending.indexOf("\x1f", end + run.end.length);
      if (closing >= 0) {
        const code = run.pending.slice(end + run.end.length, closing);
        if (/^\d{1,3}$/.test(code)) {
          const output = run.pending.slice(0, end);
          this.capture(run, output);
          run.code = Number(code);
          visible +=
            output +
            `\r\n[AI] exit: ${code}\r\n` +
            run.pending.slice(closing + 1);
          run.pending = "";
          if (s.ready) run.finish();
          else if (!s.readlinePromptSeen) {
            this.beginPromptProbe(s);
            this.observePromptProbe(
              s,
              visible.slice(visible.indexOf("\r\n[AI] exit:")),
            );
          }
          return visible;
        }
      }
    }
    let keep = 0;
    for (
      let size = Math.min(run.end.length - 1, run.pending.length);
      size > 0;
      size--
    ) {
      if (run.end.startsWith(run.pending.slice(-size))) {
        keep = size;
        break;
      }
    }
    const safe = end >= 0 ? end : run.pending.length - keep;
    const output = run.pending.slice(0, safe);
    this.capture(run, output);
    run.pending = run.pending.slice(safe);
    return visible + output;
  }
  private capture(run: PendingRun, data: string): void {
    const remaining = LIMIT - run.output.length;
    run.output += data.slice(0, Math.max(0, remaining));
    if (data.length > remaining) run.truncated = true;
  }
  async execute(
    session: TerminalSession,
    command: string,
    signal: AbortSignal | undefined,
    busy: (active: boolean) => void,
    timeoutMs = 60_000,
  ): Promise<SharedCommandResult> {
    const s = this.state(session.id);
    if (signal?.aborted) throw new Error("The user stopped this run");
    if (
      !session.isConnected ||
      !session.sshStream ||
      session.sshStream.destroyed
    )
      throw new Error(
        "The shared terminal is disconnected; no command was sent",
      );
    if (
      !this.isReady(session.id) &&
      s.probePending &&
      !s.dirty &&
      !s.alternate &&
      !s.run
    ) {
      await this.waitForPrompt(session.id, s, signal);
    }
    if (signal?.aborted) throw new Error("The user stopped this run");
    if (!this.isReady(session.id)) {
      const reason = s.run
        ? "another shared terminal task is running"
        : s.alternate
          ? "a full-screen terminal application is active"
          : s.dirty
            ? "the shell has unsubmitted input or command-history text"
            : "the shell prompt has not confirmed that it is idle";
      const nextStep = s.run
        ? "Wait for that task to finish or stop it from the same terminal."
        : s.alternate
          ? "Exit the full-screen application and return to the shell prompt."
          : s.dirty
            ? "Finish or clear the pending input; do not press Enter unless you intend to run it."
            : "Wait for the initial shell prompt to finish initializing. If it remains unrecognized, confirm the terminal is at an empty shell prompt before retrying.";
      throw new Error(
        `Shared terminal unavailable: ${reason}. ${nextStep} No command was sent. Reading terminal scrollback is read-only and does not change prompt state.`,
      );
    }
    if (
      !command.trim() ||
      command.length > 16_384 ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(command)
    )
      throw new Error(
        "Command is empty, too long or contains terminal control characters",
      );
    const stream = session.sshStream;
    const nonce = randomUUID().replace(/-/g, "");
    const prefix = `CAT_AI_${nonce}`;
    const encoded = Buffer.from(command, "utf8").toString("base64");
    // A foreground subshell inherits cwd/environment/TTY. Its exit/exec cannot
    // terminate the user's shell. Single-line transport supports multiline scripts.
    const wrapper = ` printf '\\036${prefix}_B\\037'; ( __ct_cmd=$(printf '%s' '${encoded}' | base64 -d) && eval "$__ct_cmd" ); printf '\\036${prefix}_E:%s\\037' "$?"\r`;
    return new Promise<SharedCommandResult>((resolve) => {
      let settled = false;
      const finish = (reason?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", aborted);
        stream.removeListener("close", closed);
        stream.removeListener("error", closed);
        if (s.run === run) s.run = undefined;
        busy(false);
        const output =
          stripVTControlCharacters(run.output) +
          (run.truncated ? "\n[Output truncated at 65536 characters]" : "");
        const error =
          reason ||
          (run.code !== 0 ? `Exited with code ${run.code}` : undefined);
        resolve({
          output,
          code: run.code,
          ...(error ? { error: `${error}${output ? `\n${output}` : ""}` } : {}),
        });
      };
      const cancel = (reason: string) => {
        s.ready = false;
        try {
          stream.write("\x03");
        } catch {
          /* already disconnected */
        }
        if (run.started) this.capture(run, run.pending);
        finish(reason);
      };
      const aborted = () =>
        cancel("Stopped by the user; completed changes were not rolled back");
      const closed = () =>
        finish("Terminal connection ended before a verified result");
      const run: PendingRun = {
        begin: `\x1e${prefix}_B\x1f`,
        end: `\x1e${prefix}_E:`,
        pending: "",
        started: false,
        code: null,
        output: "",
        truncated: false,
        header: `\r\n[AI] $ ${command.replace(/\r?\n/g, "\r\n> ")}\r\n`,
        finish,
        cancel,
      };
      s.ready = false;
      s.run = run;
      const timer = setTimeout(
        () =>
          cancel(
            "Shared terminal command timed out; verify the host before retrying",
          ),
        timeoutMs,
      );
      signal?.addEventListener("abort", aborted, { once: true });
      stream.once("close", closed);
      stream.once("error", closed);
      busy(true);
      if (signal?.aborted) {
        aborted();
        return;
      }
      try {
        stream.write(wrapper);
      } catch {
        closed();
      }
    });
  }
  cancel(id: string, reason: string): void {
    this.states.get(id)?.run?.cancel(reason);
  }
  forget(id: string): void {
    const state = this.states.get(id);
    if (state) {
      this.clearPromptProbe(state);
      this.notifyStateWaiters(state);
    }
    this.cancel(id, "Shared terminal was closed");
    this.states.delete(id);
  }
}
