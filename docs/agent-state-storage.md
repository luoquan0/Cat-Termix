# CloudSSH Agent identity state and replay storage

## Failure mechanism

The prior Agent implementation rewrote device grants, enrollment requests, signature nonces and idempotency results into one agent-v1-state plugin KV value on every authenticated request. The host enforces a 256 KiB value limit; the MySQL TEXT column has a smaller 65,535-byte limit. A valid state can grow beyond these limits. This is a reproducible failure mechanism, not a confirmed diagnosis of any particular deployment without its logs.

## v30 storage layout

- The original agent-v1-state key is the atomic commit point. Legacy objects are read and migrated on a successful update. A small compressed manifest is written inline; larger values use 40 KiB compressed chunks and commit the pointer only after all chunks are durable.
- All identity reads and writes share the bounded single-process queue, so a reader cannot race deletion of old chunks. Failed or uncertain writes are recovered by reading the actual pointer before cleaning orphans.
- Nonces use 32 bounded deterministic hash shards; replay protection is not tied to a timestamp bucket. Expired entries are pruned before admission, including when capacity is exhausted. Existing live nonces migrate before the identity manifest is committed.
- Device grants, transport policy, pending idempotency markers, and successful results are preserved on normal upgrade. lastUsedAt is persisted at most once per minute.

## Rollback safety

The manifest intentionally contains no top-level device grants, registration requests, or HTTP transport policy. A downgrade to v29 cannot resurrect stale grants or bypass the new replay store. The old binary sees an empty identity store and must not be used for Agent operations after migration. Re-upgrading restores the committed v30 identity state; any grants created while downgraded are not imported. Take an application data backup before upgrading. Do not restore older authorization data without reviewing/revoking stale grants. This is a forward storage migration, not a transparent identity-format downgrade.

## Failure handling

Queue wait is limited to 10 seconds, and a storage operation reports a timeout after 30 seconds. Timed-out underlying work remains serialized until it settles. The API retains the request ID and logs the storage error; it does not expose internal error details to clients. Admin status reports queue, timeout, failure and nonce counts.

Tests cover the KV limits, migration, replay protection across timestamps, full nonce capacity and expiration, durable write interruption and uncertain commit recovery, and safe rejection of stale legacy grants. Live deployment acceptance remains separate from CI.
