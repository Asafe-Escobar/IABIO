/**
 * Migration 0008 turns conversation_access_logs into access_logs by renaming it:
 * rows written before the migration must survive.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import { afterAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_FOLDER } from '../src/paths.js';

const journal = JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8')) as {
  entries: { idx: number; tag: string }[];
};

async function apply(db: PGlite, tag: string) {
  const sql = readFileSync(join(MIGRATIONS_FOLDER, `${tag}.sql`), 'utf8');
  for (const stmt of sql.split('--> statement-breakpoint')) {
    if (stmt.trim()) await db.exec(stmt);
  }
}

let db: PGlite;
afterAll(() => db?.close());

describe('migration 0008', () => {
  it('keeps conversation_access_logs rows as access_logs', async () => {
    db = await PGlite.create({ extensions: { vector } });
    const before = journal.entries.filter((e) => e.idx < 8);
    for (const e of before) await apply(db, e.tag);

    const t = await db.query<{ id: string }>(`insert into tenants (name, slug) values ('T', 't') returning id`);
    const tenantId = t.rows[0]!.id;
    const u = await db.query<{ id: string }>(
      `insert into users (tenant_id, name, email, password_hash) values ($1, 'u', 'u@t.test', 'x') returning id`,
      [tenantId],
    );
    const convId = '11111111-1111-4111-8111-111111111111';
    await db.query(
      `insert into conversation_access_logs (tenant_id, user_id, conversation_id, action, ip) values ($1, $2, $3, 'delete', '10.0.0.9')`,
      [tenantId, u.rows[0]!.id, convId],
    );

    for (const e of journal.entries.filter((x) => x.idx >= 8)) await apply(db, e.tag);

    const rows = await db.query<{ action: string; resource_type: string; resource_id: string; ip: string }>(
      `select action, resource_type, resource_id, ip from access_logs`,
    );
    expect(rows.rows).toEqual([{ action: 'delete', resource_type: 'conversation', resource_id: convId, ip: '10.0.0.9' }]);
    const old = await db.query(`select to_regclass('public.conversation_access_logs') as t`);
    expect((old.rows[0] as { t: unknown }).t).toBeNull();
    await expect(db.query(`update access_logs set action = 'view'`)).rejects.toThrow(/append-only/);
    // Applies every migration on a fresh PGlite: slower than the default 5 s under a parallel run.
  }, 60_000);
});
