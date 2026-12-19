import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import postgres from 'postgres';
import * as schema from './schema/index.js';
import { MIGRATIONS_FOLDER } from './paths.js';

export type Schema = typeof schema;

/**
 * Driver-agnostic database type: works for postgres-js (production) and
 * PGlite (tests, see `@crm/db/testing`).
 */
export type Database = PgDatabase<PgQueryResultHKT, Schema>;

/** A transaction handle, usable wherever a `Database` is accepted for queries. */
export type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

/** Either the database or an open transaction. */
export type DbOrTx = Database | Transaction;

export interface DbHandle {
  db: Database;
  client: postgres.Sql;
  close(): Promise<void>;
}

export interface CreateDbOptions {
  /** Max pool size (default 10). */
  max?: number;
  /** Log SQL (default false). */
  logger?: boolean;
}

function resolveUrl(url?: string): string {
  const resolved = url ?? process.env.DATABASE_URL;
  if (!resolved) throw new Error('DATABASE_URL is not set');
  return resolved;
}

/** Creates a postgres-js pool + typed Drizzle client. */
export function createDb(url?: string, opts: CreateDbOptions = {}): DbHandle {
  const client = postgres(resolveUrl(url), { max: opts.max ?? 10, onnotice: () => {} });
  const db = drizzle(client, { schema, logger: opts.logger ?? false });
  return {
    db: db as unknown as Database,
    client,
    close: () => client.end({ timeout: 5 }),
  };
}

/** Applies every pending migration in packages/db/drizzle. */
export async function runMigrations(url?: string): Promise<void> {
  const client = postgres(resolveUrl(url), { max: 1, onnotice: () => {} });
  try {
    await migrate(drizzle(client), { migrationsFolder: MIGRATIONS_FOLDER });
  } finally {
    await client.end({ timeout: 5 });
  }
}
