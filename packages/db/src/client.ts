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
  /**
   * Close pooled connections idle for this long (seconds), so the server never closes them
   * under us. Default 20 s.
   */
  idleTimeoutSeconds?: number;
  /** Recycle connections after this long (seconds). Default 15 min. */
  maxLifetimeSeconds?: number;
  /** TCP keep-alive interval (seconds). Default 10 s. */
  keepAliveSeconds?: number;
  /** TCP connect timeout (seconds). Default 10 s. */
  connectTimeoutSeconds?: number;
  /** Delay before reconnecting a dead connection, in seconds, as a function of failed attempts. */
  backoffSeconds?: (retries: number) => number;
}

/**
 * Pool defaults for cloud Postgres (Supabase): Supabase or an intermediary can cut idle TCP
 * connections at any time; recycling before that happens and keeping the socket alive makes
 * drops rare. When one still happens, postgres-js reconnects on the next query.
 */
export const DB_POOL_DEFAULTS = {
  idleTimeoutSeconds: 20,
  maxLifetimeSeconds: 15 * 60,
  keepAliveSeconds: 10,
  connectTimeoutSeconds: 10,
} as const;

/** Exponential reconnect delay: 0.5 s, 1 s, 2 s, 4 s, 8 s, then 10 s. */
export const dbBackoffSeconds = (retries: number): number => Math.min(0.5 * 2 ** Math.max(retries, 0), 10);

function resolveUrl(url?: string): string {
  const resolved = url ?? process.env.DATABASE_URL;
  if (!resolved) throw new Error('DATABASE_URL is not set');
  return resolved;
}

/** Creates a postgres-js pool + typed Drizzle client. */
export function createDb(url?: string, opts: CreateDbOptions = {}): DbHandle {
  const client = postgres(resolveUrl(url), {
    max: opts.max ?? 10,
    onnotice: () => {},
    idle_timeout: opts.idleTimeoutSeconds ?? DB_POOL_DEFAULTS.idleTimeoutSeconds,
    max_lifetime: opts.maxLifetimeSeconds ?? DB_POOL_DEFAULTS.maxLifetimeSeconds,
    keep_alive: opts.keepAliveSeconds ?? DB_POOL_DEFAULTS.keepAliveSeconds,
    connect_timeout: opts.connectTimeoutSeconds ?? DB_POOL_DEFAULTS.connectTimeoutSeconds,
    backoff: opts.backoffSeconds ?? dbBackoffSeconds,
  });
  const db = drizzle(client, { schema, logger: opts.logger ?? false });
  return {
    db: db as unknown as Database,
    client,
    close: () => client.end({ timeout: 5 }),
  };
}

/** Applies every pending migration in packages/db/drizzle. */
export async function runMigrations(url?: string): Promise<void> {
  const client = postgres(resolveUrl(url), {
    max: 1,
    onnotice: () => {},
    keep_alive: DB_POOL_DEFAULTS.keepAliveSeconds,
    connect_timeout: DB_POOL_DEFAULTS.connectTimeoutSeconds,
    backoff: dbBackoffSeconds,
  });
  try {
    await migrate(drizzle(client), { migrationsFolder: MIGRATIONS_FOLDER });
  } finally {
    await client.end({ timeout: 5 });
  }
}
