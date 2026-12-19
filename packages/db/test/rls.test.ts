/**
 * Supabase exposes every table of `public` through its REST API with the public
 * key: each one must have RLS enabled (no policies, so the API sees nothing; the
 * app connects as the table owner and bypasses RLS). A new table must be declared
 * with `.enableRLS()` so drizzle-kit puts ENABLE ROW LEVEL SECURITY in its migration.
 */
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../src/orm.js';
import * as schema from '../src/schema/index.js';
import { createTestDb, type TestDb } from '../src/testing.js';

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
}, 60_000);
afterAll(() => t.close());

describe('row level security', () => {
  it('every table of the schema is declared with .enableRLS()', () => {
    const tables = (Object.values(schema) as unknown[]).filter((v): v is PgTable => v instanceof PgTable);
    expect(tables.length).toBeGreaterThan(0);
    const missing = tables.map((tb) => getTableConfig(tb)).filter((c) => !c.enableRLS).map((c) => c.name);
    expect(missing).toEqual([]);
  });

  it('after all migrations, no table in public is left without RLS', async () => {
    const res = await t.db.execute(sql`
      select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relrowsecurity`);
    const rows = (Array.isArray(res) ? res : (res as { rows: unknown[] }).rows) as Array<{ relname: string }>;
    expect(rows.map((r) => r.relname)).toEqual([]);
  });
});
