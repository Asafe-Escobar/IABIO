import { attributions, contacts, eq, knowledgeChunks, opportunities, sql } from '@crm/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHandoff } from '../src/services/handoffs.js';
import { recordInbound } from '../src/services/conversations.js';
import { ingestLead } from '../src/services/leads.js';
import { createTestEnv, type TestEnv, type TestUser } from './helpers/app.js';

let env: TestEnv;
let agent: TestUser;
let agent2: TestUser;
let manager: TestUser;
let otherTenantAdmin: TestUser;

beforeAll(async () => {
  env = await createTestEnv();
  agent = await env.user('agent');
  agent2 = await env.user('agent');
  manager = await env.user('manager');
  otherTenantAdmin = await env.user('admin', { tenantId: await env.newTenant('other') });
});
afterAll(() => env.close());

const inbound = (phone: string, id: string, extra: Record<string, unknown> = {}) => ({
  instanceId: 'inst-1',
  messageId: id,
  fromPhone: phone,
  timestamp: new Date().toISOString(),
  type: 'text' as const,
  text: 'Olá, quero saber mais',
  raw: { id },
  ...extra,
});

describe('auth', () => {
  it('logs in with argon2 password and returns a usable token', async () => {
    const res = await env.app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email: 'ADMIN@example.com', password: 'admin-password-123' } });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.user.role).toBe('admin');
    expect(body.user).not.toHaveProperty('passwordHash');
    const me = await env.app.inject({ url: '/v1/auth/me', headers: { authorization: `Bearer ${body.accessToken}` } });
    expect(me.json().id).toBe(env.admin.id);
  });

  it('same 401 for wrong password and unknown e-mail', async () => {
    const a = await env.app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email: 'admin@example.com', password: 'nope' } });
    const b = await env.app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email: 'ghost@example.com', password: 'nope' } });
    expect(a.statusCode).toBe(401);
    expect(b.statusCode).toBe(401);
    expect(a.json().error.message).toBe(b.json().error.message);
  });

  it('presence toggles online', async () => {
    const res = await env.app.inject({ method: 'PUT', url: '/v1/auth/me/presence', headers: agent.auth, payload: { online: true } });
    expect(res.json().online).toBe(true);
  });

  it('only admins create users; e-mail is unique', async () => {
    const body = { name: 'Nova', email: 'nova@example.com', password: 'Senha-Forte-2026!', role: 'agent' };
    expect((await env.app.inject({ method: 'POST', url: '/v1/users', headers: manager.auth, payload: body })).statusCode).toBe(403);
    expect((await env.app.inject({ method: 'POST', url: '/v1/users', headers: env.admin.auth, payload: body })).statusCode).toBe(201);
    expect((await env.app.inject({ method: 'POST', url: '/v1/users', headers: env.admin.auth, payload: body })).statusCode).toBe(409);
  });
});

describe('contacts', () => {
  it('normalizes the phone to E.164 and dedups by tenant + phone', async () => {
    const res = await env.app.inject({ method: 'POST', url: '/v1/contacts', headers: agent.auth, payload: { phone: '(11) 98765-4321', name: 'Ana' } });
    expect(res.statusCode).toBe(201);
    expect(res.json().contact.phoneE164).toBe('+5511987654321');
    expect(res.json().opportunity.stage).toBe('NEW');

    const dup = await env.app.inject({ method: 'POST', url: '/v1/contacts', headers: agent.auth, payload: { phone: '+55 11 98765-4321' } });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error.details.contactId).toBe(res.json().contact.id);
  });

  it('rejects invalid phones with 422', async () => {
    const res = await env.app.inject({ method: 'POST', url: '/v1/contacts', headers: agent.auth, payload: { phone: '12345678' } });
    expect(res.statusCode).toBe(422);
  });

  it('same phone in another tenant is a different contact; cross-tenant reads are 404', async () => {
    const mine = await env.app.inject({ method: 'POST', url: '/v1/contacts', headers: agent.auth, payload: { phone: '11 91111-2222' } });
    const theirs = await env.app.inject({ method: 'POST', url: '/v1/contacts', headers: otherTenantAdmin.auth, payload: { phone: '11 91111-2222' } });
    expect(theirs.statusCode).toBe(201);
    expect(theirs.json().contact.id).not.toBe(mine.json().contact.id);

    const id = mine.json().contact.id;
    expect((await env.app.inject({ url: `/v1/contacts/${id}`, headers: otherTenantAdmin.auth })).statusCode).toBe(404);
    expect((await env.app.inject({ method: 'PATCH', url: `/v1/contacts/${id}`, headers: otherTenantAdmin.auth, payload: { name: 'x' } })).statusCode).toBe(404);
    expect((await env.app.inject({ method: 'DELETE', url: `/v1/contacts/${id}`, headers: otherTenantAdmin.auth })).statusCode).toBe(404);
    const list = await env.app.inject({ url: '/v1/contacts', headers: otherTenantAdmin.auth });
    expect(list.json().items.map((c: { id: string }) => c.id)).not.toContain(id);
  });

  it('search by name and phone digits', async () => {
    const res = await env.app.inject({ url: '/v1/contacts?q=ana', headers: agent.auth });
    expect(res.json().items.some((c: { name: string }) => c.name === 'Ana')).toBe(true);
    const byPhone = await env.app.inject({ url: '/v1/contacts?q=98765', headers: agent.auth });
    expect(byPhone.json().total).toBeGreaterThanOrEqual(1);
  });

  it('opt-out is permanent: only true is accepted', async () => {
    const c = (await env.app.inject({ method: 'POST', url: '/v1/contacts', headers: agent.auth, payload: { phone: '21 98888-7777' } })).json().contact;
    const out = await env.app.inject({ method: 'PATCH', url: `/v1/contacts/${c.id}`, headers: agent.auth, payload: { optedOut: true } });
    expect(out.json()).toMatchObject({ optedOut: true, optedOutAt: expect.any(String) });
    const back = await env.app.inject({ method: 'PATCH', url: `/v1/contacts/${c.id}`, headers: agent.auth, payload: { optedOut: false } });
    expect(back.statusCode).toBe(400);
  });

  it('only admins delete (LGPD)', async () => {
    const c = (await env.app.inject({ method: 'POST', url: '/v1/contacts', headers: agent.auth, payload: { phone: '31 97777-6666' } })).json().contact;
    expect((await env.app.inject({ method: 'DELETE', url: `/v1/contacts/${c.id}`, headers: manager.auth })).statusCode).toBe(403);
    expect((await env.app.inject({ method: 'DELETE', url: `/v1/contacts/${c.id}`, headers: env.admin.auth })).statusCode).toBe(204);
    expect((await env.app.inject({ url: `/v1/contacts/${c.id}`, headers: env.admin.auth })).statusCode).toBe(404);
  });
});

describe('lead ingestion and attribution', () => {
  it('reuses the open opportunity and keeps the first attribution', async () => {
    const first = await ingestLead(env.ctx, {
      tenantId: env.tenantId,
      phone: '5541999990000',
      name: 'Bruno',
      attribution: { source: 'meta_ctwa', ctwaClid: 'clid-1', sourceId: 'ad-1' },
    });
    const second = await ingestLead(env.ctx, {
      tenantId: env.tenantId,
      phone: '(41) 99999-0000',
      name: 'Outro Nome',
      email: 'bruno@example.com',
      attribution: { source: 'google_leadform', gclid: 'g-1' },
    });
    expect(second.contact.id).toBe(first.contact.id);
    expect(second.opportunity.id).toBe(first.opportunity.id);
    expect(second.created).toEqual({ contact: false, opportunity: false });
    expect(second.attribution?.ctwaClid).toBe('clid-1');
    expect(second.attribution?.gclid).toBeNull();
    // fills gaps but never overwrites
    expect(second.contact.name).toBe('Bruno');
    expect(second.contact.email).toBe('bruno@example.com');
  });

  it('attributions are immutable in the database', async () => {
    const lead = await ingestLead(env.ctx, { tenantId: env.tenantId, phone: '5541999991111', attribution: { source: 'meta_ctwa', ctwaClid: 'orig' } });
    await expect(env.db.update(attributions).set({ ctwaClid: 'hacked' }).where(eq(attributions.opportunityId, lead.opportunity.id))).rejects.toThrow();
  });

  it('a closed opportunity makes the next lead open a new one with its own attribution', async () => {
    const lead = await ingestLead(env.ctx, { tenantId: env.tenantId, phone: '5541999992222', attribution: { source: 'meta_ctwa', ctwaClid: 'a' } });
    await env.app.inject({
      method: 'PATCH',
      url: `/v1/opportunities/${lead.opportunity.id}/stage`,
      headers: agent.auth,
      payload: { stage: 'LOST', reason: 'Sem orçamento' },
    });
    const again = await ingestLead(env.ctx, { tenantId: env.tenantId, phone: '5541999992222', attribution: { source: 'google_leadform', gclid: 'b' } });
    expect(again.created.opportunity).toBe(true);
    expect(again.opportunity.id).not.toBe(lead.opportunity.id);
    expect(again.attribution?.gclid).toBe('b');
  });

  it('the same external lead id is ingested once', async () => {
    const input = { tenantId: env.tenantId, phone: '5541999993333', attribution: { source: 'meta_leadform' as const, externalLeadId: 'leadgen-1' } };
    const a = await ingestLead(env.ctx, input);
    const b = await ingestLead(env.ctx, input);
    expect(b.duplicate).toBe(true);
    expect(b.opportunity.id).toBe(a.opportunity.id);
  });

  it('concurrent leads for the same phone create one contact and one opportunity', async () => {
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        ingestLead(env.ctx, { tenantId: env.tenantId, phone: '5541999994444', attribution: { source: 'meta_ctwa', ctwaClid: `c${i}` } }),
      ),
    );
    expect(new Set(results.map((r) => r.contact.id)).size).toBe(1);
    expect(new Set(results.map((r) => r.opportunity.id)).size).toBe(1);
  });
});

describe('opportunities', () => {
  let oppId: string;
  beforeAll(async () => {
    const lead = await ingestLead(env.ctx, { tenantId: env.tenantId, phone: '5551988887777', attribution: { source: 'meta_ctwa', headline: 'Promo' } });
    oppId = lead.opportunity.id;
  });

  it('detail carries contact, attribution and qualifications', async () => {
    await env.app.inject({ method: 'PUT', url: `/v1/opportunities/${oppId}/qualifications/budget`, headers: agent.auth, payload: { value: 'R$ 5 mil', confidence: 0.8 } });
    await env.app.inject({ method: 'PUT', url: `/v1/opportunities/${oppId}/qualifications/budget`, headers: agent.auth, payload: { value: 'R$ 6 mil' } });
    const res = await env.app.inject({ url: `/v1/opportunities/${oppId}`, headers: agent.auth });
    expect(res.statusCode).toBe(200);
    expect(res.json().attribution.headline).toBe('Promo');
    expect(res.json().contact.phoneE164).toBe('+5551988887777');
    expect(res.json().qualifications).toEqual([expect.objectContaining({ field: 'budget', value: 'R$ 6 mil', confidence: 1 })]);
  });

  it('LOST and DISQUALIFIED require a reason', async () => {
    for (const stage of ['LOST', 'DISQUALIFIED']) {
      const res = await env.app.inject({ method: 'PATCH', url: `/v1/opportunities/${oppId}/stage`, headers: agent.auth, payload: { stage } });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('stage change publishes opportunity.stage_changed and clears the reason on reopen', async () => {
    const before = env.jobs.length;
    const q = await env.app.inject({ method: 'PATCH', url: `/v1/opportunities/${oppId}/stage`, headers: agent.auth, payload: { stage: 'QUALIFIED' } });
    expect(q.json().stage).toBe('QUALIFIED');
    const job = env.jobs.slice(before).find((j) => j.name === 'opportunity.stage_changed');
    expect(job?.queue).toBe('conversions');
    expect(job?.data).toMatchObject({ opportunityId: oppId, from: 'NEW', to: 'QUALIFIED', tenantId: env.tenantId, changedBy: { type: 'human', userId: agent.id } });

    const dq = await env.app.inject({ method: 'PATCH', url: `/v1/opportunities/${oppId}/stage`, headers: agent.auth, payload: { stage: 'DISQUALIFIED', reason: 'Fora da região' } });
    expect(dq.json().lostReason).toBe('Fora da região');
    const nurture = await env.app.inject({ method: 'PATCH', url: `/v1/opportunities/${oppId}/stage`, headers: manager.auth, payload: { stage: 'NURTURE' } });
    expect(nurture.json().lostReason).toBeNull();
  });

  it('same stage twice is a no-op (no duplicate event)', async () => {
    const before = env.jobs.length;
    await env.app.inject({ method: 'PATCH', url: `/v1/opportunities/${oppId}/stage`, headers: agent.auth, payload: { stage: 'NURTURE' } });
    expect(env.jobs.length).toBe(before);
  });

  it('only managers/admins reopen a terminal stage', async () => {
    const lead = await ingestLead(env.ctx, { tenantId: env.tenantId, phone: '5551977776666', attribution: { source: 'organic' } });
    const url = `/v1/opportunities/${lead.opportunity.id}/stage`;
    await env.app.inject({ method: 'PATCH', url, headers: agent.auth, payload: { stage: 'WON' } });
    const reopen = await env.app.inject({ method: 'PATCH', url, headers: agent.auth, payload: { stage: 'NEW' } });
    expect(reopen.statusCode).toBe(403);
    expect((await env.app.inject({ method: 'PATCH', url, headers: manager.auth, payload: { stage: 'NEW' } })).json().stage).toBe('NEW');
  });

  it('owner/value edits are for managers; owner must be in the tenant', async () => {
    expect((await env.app.inject({ method: 'PATCH', url: `/v1/opportunities/${oppId}`, headers: agent.auth, payload: { score: 50 } })).statusCode).toBe(403);
    const ok = await env.app.inject({ method: 'PATCH', url: `/v1/opportunities/${oppId}`, headers: manager.auth, payload: { ownerUserId: agent.id, estimatedValue: 1500.5 } });
    expect(ok.json()).toMatchObject({ ownerUserId: agent.id, ownerType: 'human', estimatedValue: 1500.5 });
    const foreign = await env.app.inject({ method: 'PATCH', url: `/v1/opportunities/${oppId}`, headers: manager.auth, payload: { ownerUserId: otherTenantAdmin.id } });
    expect(foreign.statusCode).toBe(422);
  });

  it('filters by stage and hides other tenants', async () => {
    const res = await env.app.inject({ url: '/v1/opportunities?stage=NURTURE', headers: agent.auth });
    expect(res.json().items.every((o: { stage: string }) => o.stage === 'NURTURE')).toBe(true);
    expect((await env.app.inject({ url: `/v1/opportunities/${oppId}`, headers: otherTenantAdmin.auth })).statusCode).toBe(404);
  });
});

describe('conversations, messages and handoffs', () => {
  let conversationId: string;
  let opportunityId: string;
  const instanceId = '00000000-0000-4000-8000-0000000000aa';

  beforeAll(async () => {
    await env.db.execute(sql`insert into whatsapp_instances (id, tenant_id, status) values (${instanceId}, ${env.tenantId}, 'CONNECTED')`);
    const r = await recordInbound(
      env.ctx,
      env.tenantId,
      inbound('+5511955554444', 'wa-1', { adContext: { ctwaClid: 'ctwa-xyz', sourceId: 'ad-9', headline: 'Anúncio' } }),
      instanceId,
    );
    conversationId = r.conversationId;
    opportunityId = r.opportunityId;
  });

  it('inbound creates contact, CTWA attribution, conversation and message; retries are idempotent', async () => {
    const again = await recordInbound(env.ctx, env.tenantId, inbound('+5511955554444', 'wa-1'), instanceId);
    expect(again.created).toBe(false);
    expect(again.conversationId).toBe(conversationId);
    const detail = (await env.app.inject({ url: `/v1/opportunities/${opportunityId}`, headers: agent.auth })).json();
    expect(detail.attribution).toMatchObject({ source: 'meta_ctwa', ctwaClid: 'ctwa-xyz', sourceId: 'ad-9' });
    const msgs = (await env.app.inject({ url: `/v1/conversations/${conversationId}/messages`, headers: agent.auth })).json().items;
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ direction: 'inbound', author: 'lead', deliveryStatus: 'received' });
  });

  it('a human cannot write while the AI owns the conversation', async () => {
    const res = await env.app.inject({ method: 'POST', url: `/v1/conversations/${conversationId}/messages`, headers: agent.auth, payload: { text: 'Oi' } });
    expect(res.statusCode).toBe(409);
  });

  it('handoff silences the AI, accept makes the agent owner and moves to WITH_HUMAN', async () => {
    const { handoff, created } = await createHandoff(env.ctx, env.tenantId, {
      opportunityId,
      conversationId,
      reason: 'lead_requested_human',
      summary: 'Quer falar com atendente sobre prazo.',
    });
    expect(created).toBe(true);
    expect(env.jobs.find((j) => j.name === 'handoff.created' && j.opts.jobId === handoff.id)?.queue).toBe('handoffs');
    const conv = (await env.app.inject({ url: `/v1/conversations/${conversationId}`, headers: agent.auth })).json();
    expect(conv.status).toBe('human');

    // a second handoff while one is open is reused
    const dup = await createHandoff(env.ctx, env.tenantId, { opportunityId, reason: 'other', summary: 'x' });
    expect(dup).toMatchObject({ created: false, handoff: { id: handoff.id } });

    const pending = (await env.app.inject({ url: '/v1/handoffs', headers: agent.auth })).json();
    expect(pending.items.map((h: { id: string }) => h.id)).toContain(handoff.id);

    const acc = await env.app.inject({ method: 'POST', url: `/v1/handoffs/${handoff.id}/accept`, headers: agent.auth });
    expect(acc.statusCode).toBe(200);
    expect(acc.json()).toMatchObject({ assignedUserId: agent.id, acceptedAt: expect.any(String) });
    expect(env.emitted.some((e) => e.event === 'handoff.accepted' && e.tenantId === env.tenantId)).toBe(true);

    const opp = (await env.app.inject({ url: `/v1/opportunities/${opportunityId}`, headers: agent.auth })).json();
    expect(opp).toMatchObject({ stage: 'WITH_HUMAN', ownerType: 'human', ownerUserId: agent.id });

    const other = await env.app.inject({ method: 'POST', url: `/v1/handoffs/${handoff.id}/accept`, headers: agent2.auth });
    expect(other.statusCode).toBe(409);
    // accepting again by the same agent is idempotent
    expect((await env.app.inject({ method: 'POST', url: `/v1/handoffs/${handoff.id}/accept`, headers: agent.auth })).statusCode).toBe(200);
    expect((await env.app.inject({ method: 'POST', url: `/v1/handoffs/${handoff.id}/accept`, headers: otherTenantAdmin.auth })).statusCode).toBe(404);
  });

  it('human message is stored queued and goes to the gateway (POST /v1/messages via outbox)', async () => {
    const res = await env.app.inject({ method: 'POST', url: `/v1/conversations/${conversationId}/messages`, headers: agent.auth, payload: { text: 'Olá! Sou a Ana.' } });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ author: 'human', authorUserId: agent.id, deliveryStatus: 'queued' });
    expect(env.gateway.sent.find((s) => s.crmMessageId === res.json().id)).toMatchObject({ toPhone: '+5511955554444', kind: 'human', instanceId });
  });

  it('keyword opt-out flags the contact and blocks human sends', async () => {
    const r = await recordInbound(env.ctx, env.tenantId, inbound('+5511955554444', 'wa-2', { text: 'Parar' }), instanceId);
    expect(r.optedOut).toBe(true);
    const [c] = await env.db.select().from(contacts).where(eq(contacts.id, r.contactId));
    expect(c?.optedOut).toBe(true);
    const res = await env.app.inject({ method: 'POST', url: `/v1/conversations/${conversationId}/messages`, headers: agent.auth, payload: { text: 'Oi?' } });
    expect(res.statusCode).toBe(422);
  });

  it('takeover via status makes the human owner; give back to AI works', async () => {
    const r = await recordInbound(env.ctx, env.tenantId, inbound('+5511944443333', 'wa-3'), instanceId);
    const take = await env.app.inject({ method: 'PATCH', url: `/v1/conversations/${r.conversationId}/status`, headers: agent2.auth, payload: { status: 'human' } });
    expect(take.json().status).toBe('human');
    const [opp] = await env.db.select().from(opportunities).where(eq(opportunities.id, r.opportunityId));
    expect(opp).toMatchObject({ ownerType: 'human', ownerUserId: agent2.id });
    const back = await env.app.inject({ method: 'PATCH', url: `/v1/conversations/${r.conversationId}/status`, headers: agent2.auth, payload: { status: 'ai' } });
    expect(back.json().status).toBe('ai');
  });

  it('conversation lists and messages are tenant-scoped', async () => {
    expect((await env.app.inject({ url: `/v1/conversations/${conversationId}/messages`, headers: otherTenantAdmin.auth })).statusCode).toBe(404);
    const list = await env.app.inject({ url: '/v1/conversations', headers: otherTenantAdmin.auth });
    expect(list.json().items).toEqual([]);
  });
});

describe('knowledge docs', () => {
  it('agents read, managers write; changes enqueue re-embedding', async () => {
    const body = { title: 'Tabela de preços', content: 'Plano básico: R$ 99/mês' };
    expect((await env.app.inject({ method: 'POST', url: '/v1/knowledge-docs', headers: agent.auth, payload: body })).statusCode).toBe(403);
    const created = await env.app.inject({ method: 'POST', url: '/v1/knowledge-docs', headers: manager.auth, payload: body });
    expect(created.statusCode).toBe(201);
    const id = created.json().id;
    const chunks = () => env.db.select().from(knowledgeChunks).where(eq(knowledgeChunks.docId, id));
    expect((await chunks()).map((c) => c.chunk)).toEqual(['Tabela de preços\n\nPlano básico: R$ 99/mês']);

    const upd = await env.app.inject({ method: 'PATCH', url: `/v1/knowledge-docs/${id}`, headers: manager.auth, payload: { active: false } });
    expect(upd.json().active).toBe(false);
    expect(await chunks()).toHaveLength(0);
    const list = await env.app.inject({ url: '/v1/knowledge-docs?active=false', headers: agent.auth });
    expect(list.json().items.map((d: { id: string }) => d.id)).toContain(id);
    expect((await env.app.inject({ url: `/v1/knowledge-docs/${id}`, headers: otherTenantAdmin.auth })).statusCode).toBe(404);
    expect((await env.app.inject({ method: 'DELETE', url: `/v1/knowledge-docs/${id}`, headers: manager.auth })).statusCode).toBe(204);
  });
});
