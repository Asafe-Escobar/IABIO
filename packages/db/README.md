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
(defaults: tenant `demo`, `admin@example.com` / `admin123456`, dev only). With `NODE_ENV=production`
the script refuses to run without `SEED_ADMIN_EMAIL` and a `SEED_ADMIN_PASSWORD` of 12+ characters.

## Rules baked into the schema

- Every table: `id uuid`, `tenant_id`, `created_at`, `updated_at` (`tenants.id` is the tenant id).
- Child → parent FKs are composite `(tenant_id, parent_id) → parent (tenant_id, id)`: rows cannot cross tenants.
  Always insert children with the parent's `tenantId`. Queries must still filter by `tenant_id`.
- `contacts`: `UNIQUE (tenant_id, phone_e164)`, E.164 check. Upsert with `onConflictDoUpdate({ target: [contacts.tenantId, contacts.phoneE164] })`.
- `attributions`: one per opportunity; UPDATE is rejected by trigger `attributions_immutable` (migration 0002).
- `contacts.opted_out` is permanent: trigger `contacts_keep_opt_out` rejects `true → false` and keeps the first
  `opted_out_at`. The only way back is `reactivateOptedOutContact()` (explicit new consent, transaction-local flag).
- `updated_at` is also set by trigger `set_updated_at` on every table (raw SQL included).
- `whatsapp_instances.phone` is unique across all tenants. `tracking_codes` is unique per `(tenant_id, code)`:
  resolve the tenant from the instance that received the message before looking a code up.
- `knowledge_chunks`: the HNSW index is global and `tenant_id` is filtered after the ANN scan, so a small tenant
  may get fewer than k rows. On pgvector >= 0.8 use `SET LOCAL hnsw.iterative_scan = relaxed_order` in the search.
- `opportunities`: `lost_reason` required for `LOST`/`DISQUALIFIED`; score 0–100.
- Migration 0000 creates the `vector` extension (pgvector must be installed on the server).

## Exports

- `@crm/db`: tables, pg enums, row types (`Contact`, `NewContact`, …), `createDb`, `runMigrations`, `seed`,
  `hashPassword`, `Database`/`Transaction`/`DbOrTx`, and Drizzle operators (`eq`, `and`, `sql`, …). Import
  operators from here, not from `drizzle-orm`, to keep a single drizzle copy.
- `@crm/db/schema`: schema only.
- `@crm/db/testing`: `createTestDb()` / `createSeededTestDb()` (in-memory PGlite + pgvector, migrations applied).
  `@electric-sql/pglite` and `@electric-sql/pglite-pgvector` are optional peers: add them as devDependencies where you use it.

## RLS (Supabase)

Todas as tabelas do `public` têm RLS ligado e nenhuma policy (migration 0017), para a REST API do
Supabase não expor nada com a chave pública. Tabela nova: declare com `.enableRLS()` (o `test/rls.test.ts`
falha sem isso). Em deploy, o papel do `DATABASE_URL` precisa ser o dono das tabelas (o que rodou as
migrations) ou ter `BYPASSRLS`: com outro papel as queries voltam vazias, sem erro.
