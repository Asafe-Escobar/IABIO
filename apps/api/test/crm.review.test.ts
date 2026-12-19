/**
 * Review tests (Lince) for the CRM block (commit a356011).
 * `it.fails` = open finding (passes while the bug exists). After the fix, change it to `it`.
 */
import { attributions, contacts, conversations, eq, opportunities } from '@crm/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordInbound } from '../src/services/conversations.js';
import { createHandoff } from '../src/services/handoffs.js';
import { ingestLead } from '../src/services/leads.js';
import { createTestEnv, type TestEnv, type TestUser } from './helpers/app.js';

let env: TestEnv;
let agentA: TestUser;
let agentA2: TestUser;
let adminB: TestUser;
let seq = 0;
const phone = () => `+55219${String(70000000 + ++seq).padStart(8, '0')}`;

beforeAll(async () => {
  env = await createTestEnv();
  agentA = await env.user('agent');
  agentA2 = await env.user('agent');
  adminB = await env.user('admin', { tenantId: await env.newTenant('tenant-b-review') });
});
afterAll(() => env.close());

/** Creates, in tenant A, a contact + opportunity + conversation + message + handoff + doc. */
async function fixtureA() {
  const r = await recordInbound(
    env.ctx,
    env.tenantId,
    {
      instanceId: 'inst',
      messageId: `w-${++seq}`,
      fromPhone: phone(),
      timestamp: new Date().toISOString(),
      type: 'text',
      text: 'oi',
      raw: {},
    },
    null,
  );
  const { handoff } = await createHandoff(env.ctx, env.tenantId, {
    opportunityId: r.opportunityId,
    conversationId: r.conversationId,
    reason: 'other',
    summary: 'resumo',
  });
  const doc = await env.app.inject({
    method: 'POST',
    url: '/v1/knowledge-docs',
    headers: env.admin.auth,
    payload: { title: 'Preços', content: 'x' },
  });
  return { ...r, handoffId: handoff.id, docId: doc.json().id as string };
}

describe('tenant isolation: every route with an id of tenant A answers 404 to tenant B', () => {
  it('reads and writes', async () => {
    const f = await fixtureA();
    const h = adminB.auth;
    const calls: { method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'; url: string; payload?: object }[] = [
      { method: 'GET', url: `/v1/contacts/${f.contactId}` },
      { method: 'PATCH', url: `/v1/contacts/${f.contactId}`, payload: { name: 'hack' } },
      { method: 'DELETE', url: `/v1/contacts/${f.contactId}` },
      { method: 'GET', url: `/v1/opportunities/${f.opportunityId}` },
      { method: 'PATCH', url: `/v1/opportunities/${f.opportunityId}/stage`, payload: { stage: 'WON' } },
      { method: 'PATCH', url: `/v1/opportunities/${f.opportunityId}`, payload: { score: 99 } },
      { method: 'GET', url: `/v1/opportunities/${f.opportunityId}/qualifications` },
      { method: 'PUT', url: `/v1/opportunities/${f.opportunityId}/qualifications/budget`, payload: { value: '1' } },
      { method: 'GET', url: `/v1/conversations/${f.conversationId}` },
      { method: 'PATCH', url: `/v1/conversations/${f.conversationId}/status`, payload: { status: 'closed' } },
      { method: 'GET', url: `/v1/conversations/${f.conversationId}/messages` },
      { method: 'POST', url: `/v1/conversations/${f.conversationId}/messages`, payload: { text: 'oi' } },
      { method: 'POST', url: `/v1/handoffs/${f.handoffId}/accept` },
      { method: 'GET', url: `/v1/knowledge-docs/${f.docId}` },
      { method: 'PATCH', url: `/v1/knowledge-docs/${f.docId}`, payload: { title: 'x' } },
      { method: 'DELETE', url: `/v1/knowledge-docs/${f.docId}` },
      { method: 'GET', url: `/v1/users/${env.admin.id}` },
      { method: 'PATCH', url: `/v1/users/${env.admin.id}`, payload: { active: false } },
    ];
    for (const c of calls) {
      const res = await env.app.inject({ method: c.method, url: c.url, headers: h, ...(c.payload ? { payload: c.payload } : {}) });
      expect(res.statusCode, `${c.method} ${c.url}`).toBe(404);
    }
    // nothing changed in tenant A
    const [opp] = await env.db.select().from(opportunities).where(eq(opportunities.id, f.opportunityId));
    expect(opp!.stage).not.toBe('WON');
    expect(opp!.score).not.toBe(99);
  });

  it('lists of tenant B never contain rows of tenant A', async () => {
    await fixtureA();
    for (const url of ['/v1/contacts', '/v1/opportunities', '/v1/conversations', '/v1/handoffs?scope=all', '/v1/knowledge-docs', '/v1/users']) {
      const res = await env.app.inject({ url, headers: adminB.auth });
      expect(res.statusCode, url).toBe(200);
      const items = res.json().items as { tenantId?: string; id: string }[];
      const bOnly = items.every((i) => i.tenantId === undefined || i.tenantId === adminB.tenantId);
      expect(bOnly, url).toBe(true);
      if (url !== '/v1/users') expect(items, url).toHaveLength(0);
    }
  });

  it('cannot assign an opportunity of A to a user of B', async () => {
    const f = await fixtureA();
    const res = await env.app.inject({
      method: 'PATCH',
      url: `/v1/opportunities/${f.opportunityId}`,
      headers: env.admin.auth,
      payload: { ownerUserId: adminB.id },
    });
    expect(res.statusCode).toBe(422);
  });

  it('cannot filter by contactId of another tenant to discover data', async () => {
    const f = await fixtureA();
    const res = await env.app.inject({ url: `/v1/opportunities?contactId=${f.contactId}`, headers: adminB.auth });
    expect(res.json().items).toHaveLength(0);
  });
});

describe('attribution immutability through ingestion', () => {
  it('a second lead for the same contact keeps the original attribution', async () => {
    const p = phone();
    const first = await ingestLead(env.ctx, { tenantId: env.tenantId, phone: p, attribution: { source: 'meta_ctwa', ctwaClid: 'C1' } });
    const second = await ingestLead(env.ctx, { tenantId: env.tenantId, phone: p, attribution: { source: 'google_leadform', gclid: 'G1' } });
    expect(second.opportunity.id).toBe(first.opportunity.id);
    const rows = await env.db.select().from(attributions).where(eq(attributions.opportunityId, first.opportunity.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.ctwaClid).toBe('C1');
    expect(rows[0]!.gclid).toBeNull();
  });

  it('a lead never reverts opt-out nor grants consent without explicit flag', async () => {
    const p = phone();
    const a = await ingestLead(env.ctx, { tenantId: env.tenantId, phone: p, attribution: { source: 'organic' } });
    await env.app.inject({ method: 'PATCH', url: `/v1/contacts/${a.contact.id}`, headers: agentA.auth, payload: { optedOut: true } });
    const b = await ingestLead(env.ctx, {
      tenantId: env.tenantId,
      phone: p,
      consent: { granted: false, source: 'meta_leadform' },
      attribution: { source: 'meta_leadform', externalLeadId: `L-${seq}` },
    });
    expect(b.contact.optedOut).toBe(true);
    expect(b.contact.consentContact).toBe(false);
  });

  it('PATCH contact cannot set optedOut=false nor consent', async () => {
    const a = await ingestLead(env.ctx, { tenantId: env.tenantId, phone: phone(), attribution: { source: 'organic' } });
    for (const payload of [{ optedOut: false }, { consentContact: true }, { phoneE164: '+5511999999999' }]) {
      const res = await env.app.inject({ method: 'PATCH', url: `/v1/contacts/${a.contact.id}`, headers: agentA.auth, payload });
      expect(res.statusCode).toBe(400);
    }
  });
});

describe('human messages', () => {
  it('opted-out contact: human message refused and nothing enqueued', async () => {
    const f = await fixtureA();
    await env.db.update(conversations).set({ instanceId: null }).where(eq(conversations.id, f.conversationId));
    await env.db.update(contacts).set({ optedOut: true, optedOutAt: new Date() }).where(eq(contacts.id, f.contactId));
    const before = env.jobs.length;
    const res = await env.app.inject({
      method: 'POST',
      url: `/v1/conversations/${f.conversationId}/messages`,
      headers: agentA.auth,
      payload: { text: 'oi' },
    });
    expect(res.statusCode).toBe(422);
    expect(env.jobs.length).toBe(before);
  });
});

describe('findings', () => {
  // [M] Deactivated user keeps full access until the JWT expires (12h): authenticate only checks the signature.
  it.fails('a deactivated user is locked out immediately', async () => {
    const victim = await env.user('agent');
    const off = await env.app.inject({ method: 'PATCH', url: `/v1/users/${victim.id}`, headers: env.admin.auth, payload: { active: false } });
    expect(off.statusCode).toBe(200);
    const res = await env.app.inject({ url: '/v1/contacts', headers: victim.auth });
    expect(res.statusCode).toBe(401);
  });

  // [M] Demoted admin keeps admin powers (role read from token).
  it.fails('a demoted admin loses admin routes immediately', async () => {
    const other = await env.user('admin');
    await env.app.inject({ method: 'PATCH', url: `/v1/users/${other.id}`, headers: env.admin.auth, payload: { role: 'agent' } });
    const res = await env.app.inject({
      method: 'POST',
      url: '/v1/users',
      headers: other.auth,
      payload: { name: 'x', email: `x${++seq}@example.com`, password: 'password-123456', role: 'admin' },
    });
    expect(res.statusCode).toBe(403);
  });

  // [m] Admin can lock the tenant out (deactivate/demote the last admin, including themselves).
  it.fails('the last active admin cannot deactivate or demote themselves', async () => {
    const { tenantId } = env;
    const tId = await env.newTenant(`solo-${++seq}`);
    const solo = await env.user('admin', { tenantId: tId });
    const res = await env.app.inject({ method: 'PATCH', url: `/v1/users/${solo.id}`, headers: solo.auth, payload: { role: 'agent' } });
    expect(tenantId).toBeTruthy();
    expect(res.statusCode).toBe(409);
  });

  // [m] Stored XSS vector: sourceUrl accepts javascript: URLs, later rendered as a link in the panel.
  it.fails('knowledge sourceUrl only accepts http(s)', async () => {
    const res = await env.app.inject({
      method: 'POST',
      url: '/v1/knowledge-docs',
      headers: env.admin.auth,
      payload: { title: 't', content: 'c', sourceUrl: 'javascript:alert(document.cookie)' },
    });
    expect(res.statusCode).toBe(400);
  });

  // [m] Any agent can take over a conversation already owned by another attendant (bypasses acceptHandoff rules).
  it.fails('an agent cannot take over a conversation owned by another agent', async () => {
    const f = await fixtureA();
    const acc = await env.app.inject({ method: 'POST', url: `/v1/handoffs/${f.handoffId}/accept`, headers: agentA.auth });
    expect(acc.statusCode).toBe(200);
    const res = await env.app.inject({
      method: 'PATCH',
      url: `/v1/conversations/${f.conversationId}/status`,
      headers: agentA2.auth,
      payload: { status: 'human' },
    });
    expect(res.statusCode).toBe(403);
    const [opp] = await env.db.select().from(opportunities).where(eq(opportunities.id, f.opportunityId));
    expect(opp!.ownerUserId).toBe(agentA.id);
  });

  // [M] Login has no brute-force protection (no rate limit / lockout).
  it.fails('login is rate limited after repeated failures', async () => {
    let last = 0;
    for (let i = 0; i < 30; i++) {
      last = (
        await env.app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email: 'admin@example.com', password: `wrong-${i}` } })
      ).statusCode;
    }
    expect(last).toBe(429);
  });
});
