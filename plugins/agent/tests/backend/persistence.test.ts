import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@termix/plugin-sdk/backend";
import {
  AgentNonceStore,
  AgentRecordCollection,
  AgentStatePersistence,
} from "../../src/backend/persistence.js";

type Row = { id: string; output: string; status: string };

function fixture() {
  const data = new Map<string, unknown>();
  const set = vi.fn(async (key: string, value: unknown) => {
    // MySQL's TEXT column is smaller than the plugin SDK's 256 KiB cap.
    if (Buffer.byteLength(JSON.stringify(value), "utf8") > 65_535) {
      throw new Error("Data too long for column value");
    }
    data.set(key, structuredClone(value));
  });
  const ctx = {
    kv: {
      get: async (key: string) => data.get(key),
      set,
      delete: async (key: string) => data.delete(key),
      list: async () => [...data.keys()],
    },
  } as unknown as PluginContext;
  const create = () =>
    new AgentRecordCollection<Row>(
      ctx,
      "agent-jobs",
      "agent-jobs-index-v2",
      "agent-job-v2",
      300,
    );
  return { data, set, ctx, create };
}

describe("Agent record storage across database backends", () => {
  it("migrates existing v24 history without deleting rollback data", async () => {
    const f = fixture();
    const legacy: Row[] = [
      { id: "old-one", output: "old data", status: "FAILED" },
    ];
    f.data.set("agent-jobs", structuredClone(legacy));
    const records = f.create();
    expect(await records.load()).toEqual(legacy);
    expect(f.data.get("agent-jobs")).toEqual(legacy);
    expect(f.data.get("agent-jobs-index-v2")).toEqual(["old-one"]);
    expect(await f.create().load()).toEqual(legacy);
  });

  it("round-trips incompressible output larger than 256 KiB in bounded chunks", async () => {
    const f = fixture();
    const store = f.create();
    await store.load();
    const large = randomBytes(480_000).toString("base64");
    await store.save([{ id: "large-job", output: large, status: "RUNNING" }]);
    expect(await f.create().load()).toEqual([
      { id: "large-job", output: large, status: "RUNNING" },
    ]);
    for (const [, value] of f.data) {
      expect(Buffer.byteLength(JSON.stringify(value), "utf8")).toBeLessThan(
        65_536,
      );
    }
  });

  it("retains the last complete generation if a replacement write fails", async () => {
    const f = fixture();
    const store = f.create();
    await store.load();
    const original: Row = {
      id: "original",
      output: randomBytes(100_000).toString("base64"),
      status: "QUEUED",
    };
    await store.save([original]);
    const previous = await f.create().load();
    const originalSet = f.ctx.kv.set.bind(f.ctx.kv);
    f.ctx.kv.set = vi.fn(async (key: string, value: unknown) => {
      if (key === "agent-job-v2:original") {
        throw new Error("interrupted before manifest commit");
      }
      return originalSet(key, value);
    });
    await expect(
      store.save([
        { ...original, output: randomBytes(300_000).toString("base64") },
      ]),
    ).rejects.toThrow("interrupted");
    expect(await f.create().load()).toEqual(previous);
  });
});

describe("Agent identity state persistence", () => {
  it("stores state larger than MySQL TEXT in verified copy-on-write chunks", async () => {
    const f = fixture();
    const create = () =>
      new AgentStatePersistence<{ id: string; output: string }>(f.ctx);
    const value = {
      id: "state",
      output: randomBytes(200_000).toString("base64"),
    };

    await create().save(value);
    expect(
      [...f.data.keys()].some((key) => key.startsWith("agent-v2-state-chunk:")),
    ).toBe(true);
    expect(await create().load()).toEqual(value);
    for (const stored of f.data.values()) {
      expect(Buffer.byteLength(JSON.stringify(stored), "utf8")).toBeLessThan(
        65_536,
      );
    }
  });

  it("reads the legacy identity key before the first v2 commit", async () => {
    const f = fixture();
    const legacy = { id: "state", output: "legacy" };
    f.data.set("agent-v1-state", legacy);
    const store = new AgentStatePersistence<typeof legacy>(f.ctx);
    expect(await store.load()).toEqual(legacy);
    expect(f.data.get("agent-v1-state")).toEqual(legacy);
  });
});

describe("Agent nonce replay buckets", () => {
  it("keeps 10,000 active nonces in 32 bounded MySQL-compatible shards", async () => {
    const f = fixture();
    const store = new AgentNonceStore(f.ctx);
    const timestamp = Date.now();
    const first = randomBytes(18).toString("base64url");

    expect(await store.consume("device:test", first, timestamp)).toBe(
      "consumed",
    );
    expect(await store.consume("device:test", first, timestamp)).toBe(
      "replayed",
    );
    expect(await store.consume("device:test", first, timestamp + 10_000)).toBe(
      "replayed",
    );
    for (let index = 1; index < 10_000; index++) {
      const nonce = randomBytes(18).toString("base64url");
      expect(await store.consume("device:test", nonce, timestamp)).toBe(
        "consumed",
      );
    }

    expect(store.getMetrics().activeNonces).toBe(10_000);
    expect(
      await store.consume(
        "device:test",
        randomBytes(18).toString("base64url"),
        timestamp,
      ),
    ).toBe("full");

    const buckets = [...f.data.keys()].filter((key) =>
      key.startsWith("agent-nonce-v1:"),
    );
    expect(buckets.length).toBeLessThanOrEqual(32);
    for (const key of buckets) {
      expect(
        Buffer.byteLength(JSON.stringify(f.data.get(key)), "utf8"),
      ).toBeLessThan(65_536);
    }
    const later = timestamp + 600_001;
    expect(
      await store.consume(
        "device:test",
        randomBytes(18).toString("base64url"),
        later,
        later,
      ),
    ).toBe("consumed");
    expect(store.getMetrics().activeNonces).toBe(1);
  });

  it("migrates legacy nonce keys and continues rejecting their replay", async () => {
    const f = fixture();
    const store = new AgentNonceStore(f.ctx);
    const timestamp = Date.now();
    const nonce = randomBytes(18).toString("base64url");
    await store.migrateLegacy({
      ["device:device-a:" + nonce]: timestamp + 600_000,
    });
    expect(await store.consume("device:device-a", nonce, timestamp)).toBe(
      "replayed",
    );
  });
});

describe("Agent state migration safety", () => {
  it("keeps the committed state after interrupted writes and removes orphans", async () => {
    const f = fixture();
    const create = () => new AgentStatePersistence<Row>(f.ctx);
    const original = {
      id: "state",
      output: randomBytes(100_000).toString("base64"),
      status: "ready",
    };
    f.data.set("agent-v1-state", original);
    const store = create();
    expect(await store.load()).toEqual(original);
    const set = f.ctx.kv.set.bind(f.ctx.kv);
    f.ctx.kv.set = async (key, value) => {
      if (key === "agent-v1-state") throw new Error("commit failed");
      await set(key, value);
    };
    const next = {
      ...original,
      output: randomBytes(300_000).toString("base64"),
    };
    await expect(store.save(next)).rejects.toThrow("commit failed");
    expect(await store.load()).toEqual(original);
    expect([...f.data.keys()]).toEqual(["agent-v1-state"]);
    f.ctx.kv.set = set;
    await store.save(next);
    expect(await create().load()).toEqual(next);
    const committed = [...f.data.keys()];
    f.ctx.kv.set = async (key, value) => {
      await set(key, value);
      if (key === "agent-v1-state") throw new Error("commit response lost");
    };
    await expect(store.save(original)).rejects.toThrow("commit response lost");
    expect(await store.load()).toEqual(original);
    expect(f.data.get("agent-v1-state")).toMatchObject({
      format: "agent-state-v2",
    });
    expect(
      committed
        .filter((key) => key.startsWith("agent-v2-state-chunk:"))
        .some((key) => f.data.has(key)),
    ).toBe(false);
  });

  it("never treats unreadable stored state as an empty installation", async () => {
    const f = fixture();
    f.data.set("agent-v1-state", null);
    await expect(new AgentStatePersistence<Row>(f.ctx).load()).rejects.toThrow(
      "unreadable",
    );
  });
});
