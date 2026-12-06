# CloudSSH Agent state and replay storage

## Why the previous store failed

The previous Agent implementation rewrote devices, enrollment requests, signature nonces, and idempotency results into one agent-v1-state plugin-KV value on every authenticated request. The host enforces a 256 KiB ctx.kv value limit, while the MySQL plugin-storage column is TEXT (64 KiB). A valid state could therefore become permanently unwritable even while the application and local device authentication remained healthy.

The previous implementation also retained every active signature nonce in that same object. Authentication traffic made the state larger and forced every request to rewrite it.

## Storage layout in v30

- agent-v2-state-manifest is the commit pointer for the identity state.
- Small compressed identity states are stored inline in the manifest.
- Larger states are compressed and written as copy-on-write 40 KiB chunks. The manifest is replaced only after all chunks are durable; the previous generation is cleaned up afterward.
- agent-v1-state is retained unchanged for rollback compatibility. The v2 manifest stores its digest; if an older build changes the legacy snapshot during rollback, v30 detects that change and imports the rollback state before the next write.
- Replay nonces are stored separately in agent-nonce-v1:<shard> records. Thirty-two deterministic hash shards keep each MySQL TEXT value bounded and ensure the same nonce is detected even if a timestamp is changed. The active replay window and 10,000-entry safety cap are preserved.
- Legacy nonce maps are migrated into the new buckets before the v2 state pointer is committed. Re-running an interrupted migration is safe and idempotent, and the global 10,000-entry cap is enforced across partially completed migrations.
- lastUsedAt is persisted at most once per minute instead of rewriting the identity state on every request.

## Failure handling

- Queue wait is bounded to 10 seconds and a storage operation is reported timed out after 30 seconds.
- Timed-out work remains serialized until the underlying database operation actually settles; a later request cannot race it.
- Storage failures retain the underlying cause in server logs and include the signed client request ID in the HTTP 5xx response.
- /plugin-api/agent/admin/status reports active and queued state updates, timeouts, write failures, and nonce-store capacity metrics.

The new regression tests emulate MySQL's 65,535-byte TEXT limit, exercise state larger than 256 KiB, migrate legacy replay state, and fill the full 10,000-nonce window without exceeding a single-key limit.
