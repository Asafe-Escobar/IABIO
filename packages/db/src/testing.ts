/**
 * In-memory Postgres (PGlite + pgvector) with all migrations applied, for
 * tests that need real SQL (constraints, triggers) without a running server.
 *
 *   import { createTestDb } from '@crm/db/testing';
 *   const { db, close } = await createTestDb();
 */
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import type { Database } from './client.js';
import { MIGRATIONS_FOLDER } from './paths.js';
import * as schema from './schema/index.js';
import { seed, type SeedOptions, type SeedResult } from './seed.js';

export interface TestDb {
  db: Database;
  client: PGlite;
  close(): Promise<void>;
}

export async function createTestDb(): Promise<TestDb> {
  const client = await PGlite.create({ extensions: { vector } });
  const db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  return {
    db: db as unknown as Database,
    client,
    close: () => client.close(),
  };
}

/** `createTestDb()` + the default seed (1 tenant + admin). */
export async function createSeededTestDb(opts?: SeedOptions): Promise<TestDb & { seed: SeedResult }> {
  const t = await createTestDb();
  return { ...t, seed: await seed(t.db, opts) };
}
