# @crm/db

Drizzle ORM schema (AGENTS.md section 8), migrations, seed and database helpers.

```bash
pnpm --filter @crm/shared --filter @crm/db build
pnpm --filter @crm/db test            # vitest on PGlite (no Postgres needed)
pnpm --filter @crm/db db:generate     # after editing src/schema → new SQL in drizzle/
DATABASE_URL=postgres://localhost:5432/crm pnpm --filter @crm/db db:migrate
DATABASE_URL=postgres://localhost:5432/crm pnpm --filter @crm/db db:seed
```

Seed env (optional): `SEED_TENANT_NAME`, `SEED_TENANT_SLUG`, `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD`
(defaults: tenant `demo`, `admin@example.com` / `admin123456`, dev only).

## Rules baked into the schema

- Every table: `id uuid`, `tenant_id`, `created_at`, `updated_at` (`tenants.id` is the tenant id).
- Child → parent FKs are composite `(tenant_id, parent_id) → parent (tenant_id, id)`: rows cannot cross tenants.
  Always insert children with the parent's `tenantId`. Queries must still filter by `tenant_id`.
- `contacts`: `UNIQUE (tenant_id, phone_e164)`, E.164 check. Upsert with `onConflictDoUpdate({ target: [contacts.tenantId, contacts.phoneE164] })`.
- `attributions`: one per opportunity; UPDATE is rejected by trigger `attributions_immutable` (migration 0002).
- `opportunities`: `lost_reason` required for `LOST`/`DISQUALIFIED`; score 0–100.
- Migration 0000 creates the `vector` extension (pgvector must be installed on the server).

## Exports

- `@crm/db`: tables, pg enums, row types (`Contact`, `NewContact`, …), `createDb`, `runMigrations`, `seed`,
  `hashPassword`, `Database`/`Transaction`/`DbOrTx`, and Drizzle operators (`eq`, `and`, `sql`, …). Import
  operators from here, not from `drizzle-orm`, to keep a single drizzle copy.
- `@crm/db/schema`: schema only.
- `@crm/db/testing`: `createTestDb()` / `createSeededTestDb()` (in-memory PGlite + pgvector, migrations applied).
