import { createHash, randomUUID } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import type { PluginContext } from "@termix/plugin-sdk/backend";

// A base64-encoded 40 KiB chunk fits both the 256 KiB plugin KV limit and
// MySQL's smaller TEXT column. Do not store unbounded session output in one KV.
const CHUNK_BYTES = 40 * 1024;
const MAX_COMPRESSED_BYTES = 8 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 8 * 1024 * 1024;

type Manifest = {
  version: 1;
  generation: string;
  chunks: number;
  digest: string;
};

function hash(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

/**
 * Record-level, copy-on-write storage. The small index is committed only
 * after every referenced record is durable. A torn write cannot overwrite
 * the previous generation's chunks. Legacy data remains for v24 rollback.
 */
export class AgentRecordCollection<T extends { id: string }> {
  private ids: string[] = [];
  private readonly lastSaved = new Map<string, string>();
  private readonly manifests = new Map<string, Manifest>();

  constructor(
    private readonly ctx: PluginContext,
    private readonly legacyKey: string,
    private readonly indexKey: string,
    private readonly prefix: string,
    private readonly limit: number,
  ) {}

  private itemKey(id: string) {
    return this.prefix + ":" + id;
  }

  private chunkKey(id: string, manifest: Manifest, index: number) {
    return this.itemKey(id) + ":" + manifest.generation + ":" + index;
  }

  private async removeChunks(id: string, manifest: Manifest) {
    for (let i = 0; i < manifest.chunks; i++) {
      // Cleanup is best-effort. A failure may leave an unreferenced chunk,
      // but must never roll back a successfully committed generation.
      await this.ctx.kv
        .delete(this.chunkKey(id, manifest, i))
        .catch(() => undefined);
    }
  }

  async load(): Promise<T[]> {
    const index = await this.ctx.kv.get(this.indexKey);
    if (index === null || index === undefined) {
      const legacy = await this.ctx.kv.get(this.legacyKey);
      if (legacy !== null && legacy !== undefined && !Array.isArray(legacy)) {
        throw new Error("Invalid legacy Agent record collection");
      }
      const records = ((legacy ?? []) as T[]).slice(-this.limit);
      await this.save(records);
      return records;
    }
    if (
      !Array.isArray(index) ||
      index.length > this.limit ||
      index.some((id) => typeof id !== "string" || id.length > 64) ||
      new Set(index).size !== index.length
    ) {
      throw new Error("Invalid Agent record index");
    }
    const records: T[] = [];
    for (const id of index as string[]) {
      const raw = await this.ctx.kv.get(this.itemKey(id));
      const manifest = raw as Manifest | null;
      if (
        !manifest ||
        manifest.version !== 1 ||
        typeof manifest.generation !== "string" ||
        !/^[0-9a-f-]{36}$/.test(manifest.generation) ||
        !Number.isInteger(manifest.chunks) ||
        manifest.chunks < 1 ||
        manifest.chunks > 256 ||
        typeof manifest.digest !== "string"
      ) {
        throw new Error("Agent record manifest missing or invalid");
      }
      const chunks: Buffer[] = [];
      for (let i = 0; i < manifest.chunks; i++) {
        const chunk = await this.ctx.kv.get(this.chunkKey(id, manifest, i));
        if (typeof chunk !== "string") {
          throw new Error("Agent record chunk missing");
        }
        chunks.push(Buffer.from(chunk, "base64"));
      }
      const compressed = Buffer.concat(chunks);
      if (
        compressed.length > MAX_COMPRESSED_BYTES ||
        hash(compressed) !== manifest.digest
      ) {
        throw new Error("Agent record integrity check failed");
      }
      const record = JSON.parse(
        inflateRawSync(compressed, {
          maxOutputLength: MAX_UNCOMPRESSED_BYTES,
        }).toString("utf8"),
      ) as T;
      if (record.id !== id) throw new Error("Agent record ID mismatch");
      records.push(record);
      this.manifests.set(id, manifest);
      this.lastSaved.set(id, JSON.stringify(record));
    }
    this.ids = [...index];
    return records;
  }

  async save(records: readonly T[]): Promise<void> {
    const recent = records.slice(-this.limit);
    const ids = recent.map((record) => record.id);
    if (
      ids.some((id) => typeof id !== "string" || id.length > 64) ||
      new Set(ids).size !== ids.length
    ) {
      throw new Error("Invalid Agent record ID");
    }
    for (const record of recent) {
      const serialized = JSON.stringify(record);
      if (this.lastSaved.get(record.id) === serialized) continue;
      const compressed = deflateRawSync(Buffer.from(serialized, "utf8"));
      if (
        compressed.length > MAX_COMPRESSED_BYTES ||
        Buffer.byteLength(serialized, "utf8") > MAX_UNCOMPRESSED_BYTES
      ) {
        throw new Error("Agent record exceeds maximum safe size");
      }
      const next: Manifest = {
        version: 1,
        generation: randomUUID(),
        chunks: Math.max(1, Math.ceil(compressed.length / CHUNK_BYTES)),
        digest: hash(compressed),
      };
      for (let i = 0; i < next.chunks; i++) {
        await this.ctx.kv.set(
          this.chunkKey(record.id, next, i),
          compressed
            .subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES)
            .toString("base64"),
        );
      }
      // Commit the record pointer last, never mutate the old chunks in place.
      await this.ctx.kv.set(this.itemKey(record.id), next);
      const old = this.manifests.get(record.id);
      this.manifests.set(record.id, next);
      this.lastSaved.set(record.id, serialized);
      if (old) await this.removeChunks(record.id, old);
    }

    if (ids.join("\0") !== this.ids.join("\0")) {
      await this.ctx.kv.set(this.indexKey, ids);
      const removed = this.ids.filter((id) => !ids.includes(id));
      this.ids = ids;
      for (const id of removed) {
        const old = this.manifests.get(id);
        // Index commit precedes deletion, so interrupted cleanup is safe.
        await this.ctx.kv.delete(this.itemKey(id)).catch(() => undefined);
        if (old) await this.removeChunks(id, old);
        this.manifests.delete(id);
        this.lastSaved.delete(id);
      }
    }
  }
}

const AGENT_STATE_CHUNK_BYTES = 40 * 1024;
const AGENT_STATE_MAX_BYTES = 8 * 1024 * 1024;
const AGENT_STATE_MAX_CHUNKS = 256;

type AgentStateManifest = {
  version: 1;
  generation: string;
  chunks: number;
  digest: string;
  legacyDigest?: string | null;
  inline?: string;
};

/**
 * The v1 Agent identity object could grow beyond both the SDK's 256 KiB KV
 * limit and MySQL's 64 KiB TEXT column. Keep small compressed states inline;
 * use copy-on-write 40 KiB chunks for larger states and commit the manifest
 * only after every chunk is durable. The legacy key is deliberately retained
 * for rollback to versions that still read agent-v1-state.
 */
export class AgentStatePersistence<T> {
  private currentManifest: AgentStateManifest | null = null;
  private legacyDigest: string | null = null;
  private legacySnapshot: unknown = null;
  private legacyLoaded = false;
  private cleanupAttempted = false;

  constructor(
    private readonly ctx: PluginContext,
    private readonly legacyKey = "agent-v1-state",
    private readonly manifestKey = "agent-v2-state-manifest",
    private readonly chunkPrefix = "agent-v2-state-chunk",
  ) {}

  async load(): Promise<T | null> {
    const raw = await this.ctx.kv.get(this.manifestKey);
    if (raw === null || raw === undefined) {
      this.currentManifest = null;
      const legacy = await this.getLegacySnapshot();
      await this.cleanupOrphans(null);
      return legacy === null || legacy === undefined ? null : (legacy as T);
    }

    const manifest = this.parseManifest(raw);
    const legacy = await this.getLegacySnapshot();
    const currentLegacyDigest = this.legacyDigest;
    const legacyChanged =
      manifest.legacyDigest !== undefined &&
      manifest.legacyDigest !== currentLegacyDigest;
    this.currentManifest = manifest;
    this.legacyDigest = currentLegacyDigest;

    // If an older build ran during rollback, its writes only reach v1. Prefer
    // that changed v1 snapshot, then write a fresh v2 generation on next update.
    if (legacyChanged) {
      await this.cleanupOrphans(manifest.generation);
      return legacy === null || legacy === undefined ? null : (legacy as T);
    }

    let compressed: Buffer;
    if (typeof manifest.inline === "string") {
      compressed = Buffer.from(manifest.inline, "base64");
    } else {
      const chunks: Buffer[] = [];
      for (let index = 0; index < manifest.chunks; index++) {
        const value = await this.ctx.kv.get(
          this.chunkKey(manifest.generation, index),
        );
        if (typeof value !== "string") {
          throw new Error("Agent state chunk missing");
        }
        chunks.push(Buffer.from(value, "base64"));
      }
      compressed = Buffer.concat(chunks);
    }

    if (
      compressed.length > AGENT_STATE_MAX_BYTES ||
      hash(compressed) !== manifest.digest
    ) {
      throw new Error("Agent state integrity check failed");
    }

    const decoded = inflateRawSync(compressed, {
      maxOutputLength: AGENT_STATE_MAX_BYTES,
    });
    const value = JSON.parse(decoded.toString("utf8")) as T;
    await this.cleanupOrphans(manifest.generation);
    return value;
  }

  async save(value: T): Promise<void> {
    const serialized = JSON.stringify(value);
    if (typeof serialized !== "string") {
      throw new Error("Agent state is not serializable");
    }
    const uncompressed = Buffer.from(serialized, "utf8");
    if (uncompressed.length > AGENT_STATE_MAX_BYTES) {
      throw new Error("Agent state exceeds maximum safe size");
    }
    const compressed = deflateRawSync(uncompressed);
    if (compressed.length > AGENT_STATE_MAX_BYTES) {
      throw new Error("Compressed Agent state exceeds maximum safe size");
    }

    const generation = randomUUID();
    let next: AgentStateManifest;
    if (compressed.length <= AGENT_STATE_CHUNK_BYTES) {
      next = {
        version: 1,
        generation,
        chunks: 0,
        digest: hash(compressed),
        legacyDigest: this.legacyDigest,
        inline: compressed.toString("base64"),
      };
    } else {
      const chunks = Math.ceil(compressed.length / AGENT_STATE_CHUNK_BYTES);
      if (chunks > AGENT_STATE_MAX_CHUNKS) {
        throw new Error("Agent state requires too many storage chunks");
      }
      for (let index = 0; index < chunks; index++) {
        await this.ctx.kv.set(
          this.chunkKey(generation, index),
          compressed
            .subarray(
              index * AGENT_STATE_CHUNK_BYTES,
              (index + 1) * AGENT_STATE_CHUNK_BYTES,
            )
            .toString("base64"),
        );
      }
      next = {
        version: 1,
        generation,
        chunks,
        digest: hash(compressed),
        legacyDigest: this.legacyDigest,
      };
    }

    const previous = this.currentManifest;
    // The pointer is the commit point. Never delete the previous generation
    // before this write succeeds; a failed write may have an uncertain result.
    await this.ctx.kv.set(this.manifestKey, next);
    this.currentManifest = next;
    if (
      previous &&
      previous.chunks > 0 &&
      previous.generation !== next.generation
    ) {
      await this.removeChunks(previous.generation, previous.chunks);
    }
  }

  private parseManifest(raw: unknown): AgentStateManifest {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("Invalid Agent state manifest");
    }
    const value = raw as Partial<AgentStateManifest>;
    if (
      value.version !== 1 ||
      typeof value.generation !== "string" ||
      !/^[0-9a-f-]{36}$/.test(value.generation) ||
      !Number.isInteger(value.chunks) ||
      (value.chunks ?? -1) < 0 ||
      (value.chunks ?? AGENT_STATE_MAX_CHUNKS + 1) > AGENT_STATE_MAX_CHUNKS ||
      typeof value.digest !== "string" ||
      !/^[a-f0-9]{64}$/.test(value.digest) ||
      (value.legacyDigest !== undefined &&
        value.legacyDigest !== null &&
        (typeof value.legacyDigest !== "string" ||
          !/^[a-f0-9]{64}$/.test(value.legacyDigest)))
    ) {
      throw new Error("Invalid Agent state manifest");
    }
    if (typeof value.inline === "string") {
      if (value.chunks !== 0) {
        throw new Error("Invalid inline Agent state manifest");
      }
    } else if ((value.chunks ?? 0) < 1) {
      throw new Error("Agent state manifest has no data");
    }
    return value as AgentStateManifest;
  }

  private digestLegacy(value: unknown): string | null {
    if (value === null || value === undefined) return null;
    const serialized = JSON.stringify(value);
    if (typeof serialized !== "string") {
      throw new Error("Legacy Agent state is not serializable");
    }
    return hash(Buffer.from(serialized, "utf8"));
  }

  private async getLegacySnapshot(): Promise<unknown> {
    if (!this.legacyLoaded) {
      this.legacySnapshot = await this.ctx.kv.get(this.legacyKey);
      this.legacyDigest = this.digestLegacy(this.legacySnapshot);
      this.legacyLoaded = true;
    }
    return this.legacySnapshot;
  }

  private chunkKey(generation: string, index: number): string {
    return this.chunkPrefix + ":" + generation + ":" + index;
  }

  private async removeChunks(generation: string, count: number): Promise<void> {
    for (let index = 0; index < count; index++) {
      await this.ctx.kv
        .delete(this.chunkKey(generation, index))
        .catch(() => false);
    }
  }

  private async cleanupOrphans(
    currentGeneration: string | null,
  ): Promise<void> {
    if (this.cleanupAttempted || typeof this.ctx.kv.list !== "function") return;
    this.cleanupAttempted = true;
    try {
      const keys = await this.ctx.kv.list();
      const prefix = this.chunkPrefix + ":";
      const keep = currentGeneration ? prefix + currentGeneration + ":" : "";
      for (const key of keys) {
        if (!key.startsWith(prefix)) continue;
        if (currentGeneration && key.startsWith(keep)) continue;
        await this.ctx.kv.delete(key).catch(() => false);
      }
    } catch (failure) {
      this.ctx.log?.warn(
        "Local Agent orphan state chunk cleanup failed: " +
          (failure instanceof Error ? failure.message : String(failure)),
      );
    }
  }
}

const NONCE_SHARDS = 32;
const NONCE_TTL_MS = 600_000;
const MAX_ACTIVE_NONCES = 10_000;
const MAX_NONCES_PER_BUCKET_SHARD = 512;
const NONCE_KEY_PREFIX = "agent-nonce-v1";

export type AgentNonceConsumeResult = "consumed" | "replayed" | "full";

function nonceDigest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Replay protection is deliberately not part of the frequently rewritten
 * device state. A deterministic hash shard keeps the same nonce in the same
 * bucket even if a signed timestamp changes, while 32 bounded records stay
 * below MySQL's 64 KiB TEXT column limit.
 */
export class AgentNonceStore {
  private activeCount: number | null = null;
  private lastCleanupAt = 0;

  constructor(private readonly ctx: PluginContext) {}

  getMetrics() {
    return {
      activeNonces: this.activeCount,
      maxActiveNonces: MAX_ACTIVE_NONCES,
      shardCount: NONCE_SHARDS,
    };
  }

  async consume(
    scope: string,
    nonce: string,
    timestamp: number,
    now = Date.now(),
  ): Promise<AgentNonceConsumeResult> {
    const id = nonceDigest(scope + ":" + nonce);
    const shard = Number.parseInt(id.slice(0, 2), 16) % NONCE_SHARDS;
    const key = this.bucketKey(shard);

    await this.ensureActiveCount(now);
    const entries = this.parseBucket(await this.ctx.kv.get(key), key);
    const previous = entries[id];
    if (previous !== undefined && previous > now) return "replayed";

    let expired = 0;
    for (const [entryId, expiry] of Object.entries(entries)) {
      if (expiry <= now) {
        delete entries[entryId];
        expired++;
      }
    }
    const activeAfterPrune = Math.max(0, (this.activeCount ?? 0) - expired);
    if (
      activeAfterPrune >= MAX_ACTIVE_NONCES ||
      (Object.keys(entries).length >= MAX_NONCES_PER_BUCKET_SHARD &&
        previous === undefined)
    ) {
      if (expired > 0) {
        try {
          if (Object.keys(entries).length === 0) {
            await this.ctx.kv.delete(key);
          } else {
            await this.ctx.kv.set(key, entries);
          }
          this.activeCount = activeAfterPrune;
        } catch (failure) {
          this.activeCount = null;
          throw failure;
        }
      }
      return "full";
    }

    entries[id] = timestamp + NONCE_TTL_MS;
    try {
      await this.ctx.kv.set(key, entries);
    } catch (failure) {
      // A database write may have committed before its flush failed. Recount
      // from storage before admitting another nonce.
      this.activeCount = null;
      throw failure;
    }
    this.activeCount = activeAfterPrune + 1;
    await this.cleanupExpired(now);
    return "consumed";
  }

  async migrateLegacy(legacy: Record<string, number>): Promise<void> {
    const now = Date.now();
    const groups = new Map<string, Record<string, number>>();
    let migrated = 0;

    for (const [legacyKey, expiry] of Object.entries(legacy)) {
      if (!Number.isFinite(expiry) || expiry <= now) continue;
      const id = nonceDigest(legacyKey);
      const shard = Number.parseInt(id.slice(0, 2), 16) % NONCE_SHARDS;
      const key = this.bucketKey(shard);
      const group = groups.get(key) ?? {};
      group[id] = Math.max(group[id] ?? 0, expiry);
      groups.set(key, group);
      migrated++;
    }

    if (migrated > MAX_ACTIVE_NONCES) {
      throw new Error("Legacy Agent nonce state exceeds the active nonce limit");
    }

    await this.ensureActiveCount(now);
    const merged: Array<[string, Record<string, number>]> = [];
    let expiredTotal = 0;
    let added = 0;
    for (const [key, additions] of groups) {
      const entries = this.parseBucket(await this.ctx.kv.get(key), key);
      for (const [id, expiry] of Object.entries(entries)) {
        if (expiry <= now) {
          delete entries[id];
          expiredTotal++;
        }
      }
      for (const [id, expiry] of Object.entries(additions)) {
        if (entries[id] === undefined) added++;
        entries[id] = Math.max(entries[id] ?? 0, expiry);
      }
      if (Object.keys(entries).length > MAX_NONCES_PER_BUCKET_SHARD) {
        throw new Error("Legacy Agent nonce bucket exceeds its safe size");
      }
      merged.push([key, entries]);
    }

    const activeAfterPrune = Math.max(
      0,
      (this.activeCount ?? 0) - expiredTotal,
    );
    if (activeAfterPrune + added > MAX_ACTIVE_NONCES) {
      throw new Error("Migrated Agent nonce state exceeds the active nonce limit");
    }
    for (const [key, entries] of merged) {
      try {
        if (Object.keys(entries).length === 0) {
          await this.ctx.kv.delete(key);
        } else {
          await this.ctx.kv.set(key, entries);
        }
      } catch (failure) {
        this.activeCount = null;
        throw failure;
      }
    }
    this.activeCount = activeAfterPrune + added;
  }

  private bucketKey(shard: number): string {
    return NONCE_KEY_PREFIX + ":" + shard;
  }

  private isBucketKey(key: string): boolean {
    const parts = key.split(":");
    return (
      parts.length === 2 &&
      parts[0] === NONCE_KEY_PREFIX &&
      /^\d+$/.test(parts[1]) &&
      Number(parts[1]) < NONCE_SHARDS
    );
  }

  private parseBucket(raw: unknown, key: string): Record<string, number> {
    if (raw === null || raw === undefined) return {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("Invalid Agent nonce bucket: " + key);
    }
    const result: Record<string, number> = {};
    for (const [id, expiry] of Object.entries(raw as Record<string, unknown>)) {
      if (
        !/^[a-f0-9]{64}$/.test(id) ||
        typeof expiry !== "number" ||
        !Number.isSafeInteger(expiry)
      ) {
        throw new Error("Invalid Agent nonce entry: " + key);
      }
      result[id] = expiry;
    }
    return result;
  }

  private async ensureActiveCount(now: number): Promise<void> {
    if (this.activeCount !== null) return;
    const keys = await this.ctx.kv.list();
    let count = 0;
    for (const key of keys) {
      if (!this.isBucketKey(key)) continue;
      const entries = this.parseBucket(await this.ctx.kv.get(key), key);
      count += Object.values(entries).filter((expiry) => expiry > now).length;
    }
    this.activeCount = count;
  }

  private async cleanupExpired(now: number): Promise<void> {
    if (now - this.lastCleanupAt < 60_000) return;
    this.lastCleanupAt = now;
    try {
      const keys = await this.ctx.kv.list();
      let expiredTotal = 0;
      for (const key of keys) {
        if (!this.isBucketKey(key)) continue;
        const entries = this.parseBucket(await this.ctx.kv.get(key), key);
        let expired = 0;
        for (const [id, expiry] of Object.entries(entries)) {
          if (expiry <= now) {
            delete entries[id];
            expired++;
          }
        }
        if (expired === 0) continue;
        if (Object.keys(entries).length === 0) {
          await this.ctx.kv.delete(key);
        } else {
          await this.ctx.kv.set(key, entries);
        }
        expiredTotal += expired;
      }
      if (this.activeCount !== null) {
        this.activeCount = Math.max(0, this.activeCount - expiredTotal);
      }
    } catch (failure) {
      this.activeCount = null;
      this.ctx.log?.warn(
        "Local Agent expired nonce cleanup failed: " +
          (failure instanceof Error ? failure.message : String(failure)),
      );
    }
  }
}
