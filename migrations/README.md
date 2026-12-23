# Durable Object migrations

`wrangler.jsonc` tag `v1` creates the single SQLite-backed `FundCoordinator` class. The class applies idempotent in-object schema version 1 before serving requests. Future changes must be additive, advance `schema_meta`, preserve the append-only `events` table, and include interruption/replay tests. Never drop experiment history, quota meters, holds, identities or broker-effect records.

There is intentionally no D1 database and no reset migration.
