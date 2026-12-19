/**
 * Review tests (Lince) for b425cb2 (brain services and routes).
 * `it.fails` = open finding (passes while the bug exists). After the fix, change it to `it`.
 */
import { and, brainEntries, brainVersionEntries, brainVersions, eq, sql } from '@crm/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { playbookOf } from '../src/services/brain.js';
import { createTestEnv, type TestEnv, type TestUser } from './helpers/app.js';

let env: TestEnv;
let manager: TestUser;

async function entry(type: 'fact' | 'playbook', content: string) {
  const [row] = await env.db.insert(brainEntries).values({ tenantId: env.tenantId, type, source: 'mined', content }).returning();
  return row!;
}
const approve = (id: string) => env.app.inject({ method: 'POST', url: `/v1/brain/entries/${id}/approve`, headers: manager.auth });
const versionEntries = async (v: number) =>
  (
    await env.db
      .select({ id: brainVersionEntries.entryId })
      .from(brainVersionEntries)
      .where(and(eq(brainVersionEntries.tenantId, env.tenantId), eq(brainVersionEntries.brainVersion, v)))
  ).map((r) => r.id);
const lastVersion = async () =>
  (await env.db.select({ v: sql<number>`max(${brainVersions.version})` }).from(brainVersions).where(eq(brainVersions.tenantId, env.tenantId)))[0]!.v;

beforeAll(async () => {
  env = await createTestEnv();
  manager = await env.user('manager');
});
afterAll(() => env.close());

describe('brain versions', () => {
  // [M] services/brain.ts discardBrainVersion only retires the version row: the entries it added stay
  // `approved`, and cutBrainVersion copies every approved entry, so the next approval brings the
  // discarded playbook back (now in canary, later active). "Esquecimento" (agent-brain.md 7.5) never
  // happens. Suggested fix: in discard, retire (status = 'retired', retired_reason = 'canary discarded')
  // the entries that are in the discarded version and not in the active one, in the same tx.
  it('a discarded canary does not come back in the next version', async () => {
    const base = await entry('playbook', 'Base aprovada');
    await approve(base.id); // v1 active
    const bad = await entry('playbook', 'Abordagem que piorou as métricas');
    await approve(bad.id);
    const canary = await lastVersion();
    await env.app.inject({ method: 'POST', url: `/v1/brain/versions/${canary}/discard`, headers: manager.auth });

    const next = await entry('playbook', 'Outra abordagem');
    await approve(next.id);
    expect(await versionEntries(await lastVersion())).not.toContain(bad.id);
  });

  // [m] retireEntry cuts a new canary, but the active version keeps serving the retired playbook
  // to ~90% of conversations until someone promotes it (playbookOf does not filter by status). A
  // manager retiring a harmful entry expects it gone. Suggested fix: playbookOf (and fact search)
  // filter brain_entries.status = 'approved'.
  it('a retired playbook entry leaves the active version immediately', async () => {
    const e = await entry('playbook', 'Frase que o gestor vai aposentar');
    await approve(e.id);
    const [active] = await env.db
      .select({ v: brainVersions.version })
      .from(brainVersions)
      .where(and(eq(brainVersions.tenantId, env.tenantId), eq(brainVersions.status, 'active')));
    // make sure the entry is in the active version
    if (!(await versionEntries(active!.v)).includes(e.id)) {
      await env.app.inject({ method: 'POST', url: `/v1/brain/versions/${await lastVersion()}/promote`, headers: manager.auth });
    }
    const [act] = await env.db
      .select({ v: brainVersions.version })
      .from(brainVersions)
      .where(and(eq(brainVersions.tenantId, env.tenantId), eq(brainVersions.status, 'active')));
    expect((await playbookOf(env.db, env.tenantId, act!.v)).map((p) => p.id)).toContain(e.id);

    const r = await env.app.inject({ method: 'POST', url: `/v1/brain/entries/${e.id}/retire`, headers: manager.auth, payload: { reason: 'piorou' } });
    expect(r.statusCode).toBe(200);
    expect((await playbookOf(env.db, env.tenantId, act!.v)).map((p) => p.id)).not.toContain(e.id);
  });
});

describe('brain versions: discard vs facts', () => {
  // [m] a13c860: discard retires every approved entry that is in the canary and not in the active
  // version. Facts go live when approved (contracts.md) and every approval cuts a canary, so a
  // fact a manager approved after the active version is retired when the canary is discarded for
  // a bad playbook. Suggested fix: retire only type = 'playbook' (the only type gated by canary).
  it.fails('discarding a canary keeps facts a human approved meanwhile', async () => {
    const base = await entry('playbook', 'Base para fato');
    await approve(base.id);
    const active = await lastVersion();
    await env.app.inject({ method: 'POST', url: `/v1/brain/versions/${active}/promote`, headers: manager.auth });
    const fact = await entry('fact', 'Estacionamento gratuito no local');
    await approve(fact.id);
    const bad = await entry('playbook', 'Playbook ruim');
    await approve(bad.id);
    await env.app.inject({ method: 'POST', url: `/v1/brain/versions/${await lastVersion()}/discard`, headers: manager.auth });
    const [row] = await env.db.select({ status: brainEntries.status }).from(brainEntries).where(eq(brainEntries.id, fact.id));
    expect(row!.status).toBe('approved');
  });
});
