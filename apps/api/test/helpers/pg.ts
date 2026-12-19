/**
 * Real Postgres for the api suite (postgres-js driver, as in production), enabled when
 * DATABASE_URL_TEST is set. globalSetup migrates that database once and uses it as a template;
 * each test env gets its own clone, dropped on close.
 */
import { createDb, runMigrations, seed, type SeedOptions } from '@crm/db';
import type { TestDb } from '@crm/db/testing';

const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;

function split(url: string) {
  const u = new URL(url);
  const name = decodeURIComponent(u.pathname.slice(1));
  const admin = new URL(url);
  admin.pathname = '/postgres';
  return { name, admin: admin.toString(), withDb: (db: string) => Object.assign(new URL(url), { pathname: `/${db}` }).toString() };
}

async function adminExec(url: string, stmts: string[]) {
  const h = createDb(split(url).admin, { max: 1 });
  try {
    for (const s of stmts) await h.client.unsafe(s);
  } finally {
    await h.close();
  }
}

/** Recreates and migrates the template database; drops clones left by an earlier run. */
export async function preparePgTemplate(url: string) {
  const { name } = split(url);
  // this drops databases: refuse anything that is not clearly a throwaway test database
  if (!name.endsWith('_test')) throw new Error(`DATABASE_URL_TEST must name a *_test database (got "${name}")`);
  if (process.env.DATABASE_URL && split(process.env.DATABASE_URL).name === name) {
    throw new Error('DATABASE_URL_TEST must not point at the DATABASE_URL database');
  }
  const h = createDb(split(url).admin, { max: 1 });
  try {
    const left = await h.client.unsafe<{ datname: string }[]>(
      `select datname from pg_database where datname like $1`,
      [`${name.replace(/[_%\\]/g, '\\$&')}\\_%`],
    );
    const clone = new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}_\\d+_\\d+$`);
    for (const { datname } of left.filter((d) => clone.test(d.datname))) await h.client.unsafe(`drop database if exists ${ident(datname)} with (force)`);
    await h.client.unsafe(`drop database if exists ${ident(name)} with (force)`);
    await h.client.unsafe(`create database ${ident(name)}`);
  } finally {
    await h.close();
  }
  await runMigrations(url);
}

let n = 0;

export async function createPgTestDb(url: string, opts?: SeedOptions) {
  const { name, withDb } = split(url);
  const clone = `${name}_${process.pid}_${++n}`;
  await adminExec(url, [`create database ${ident(clone)} template ${ident(name)}`]);
  const h = createDb(withDb(clone), { max: 5 });
  const db = h.db as TestDb['db'];
  return {
    db,
    seed: await seed(db, opts),
    async close() {
      await h.close();
      await adminExec(url, [`drop database if exists ${ident(clone)} with (force)`]);
    },
  };
}
