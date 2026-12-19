import { and, brainEntries, brainVersionEntries, conversations, eq, knowledgeChunks, knowledgeDocs, sql } from '@crm/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordInbound } from '../src/services/conversations.js';
import { isOutsideHours } from '../src/services/agent.js';
import { bucketOf } from '../src/services/brain.js';
import { TEST_INTERNAL_TOKEN } from './helpers/config.js';
import { createTestEnv, type TestEnv, type TestUser } from './helpers/app.js';
import { enableAi } from './helpers/ai.js';
import { rowsOf } from '../src/lib/db-rows.js';

let env: TestEnv;
let manager: TestUser;
let agent: TestUser;
let otherAdmin: TestUser;
const internal = { authorization: `Bearer ${TEST_INTERNAL_TOKEN}` };
const instanceId = '00000000-0000-4000-8000-0000000000f1';
let seq = 0;
const phone = () => `+55419${String(50000000 + ++seq).padStart(8, '0')}`;
const vec = (i: number) => Array.from({ length: 1024 }, (_, k) => (k === i ? 1 : 0));

async function entry(type: 'fact' | 'playbook' | 'gap' | 'example', content: string, extra: Record<string, unknown> = {}) {
  const [row] = await env.db
    .insert(brainEntries)
    .values({ tenantId: env.tenantId, type, source: 'mined', title: `T ${content}`, content, ...extra })
    .returning();
  return row!;
}

const inbound = (from: string, id: string, extra: Record<string, unknown> = {}) => ({
  instanceId: 'inst',
  messageId: id,
  fromPhone: from,
  timestamp: new Date().toISOString(),
  type: 'text' as const,
  text: 'Oi, quero saber o preço',
  raw: {},
  ...extra,
});

beforeAll(async () => {
  env = await createTestEnv();
  manager = await env.user('manager');
  agent = await env.user('agent');
  otherAdmin = await env.user('admin', { tenantId: await env.newTenant('brain-other') });
  await env.db.execute(sql`insert into whatsapp_instances (id, tenant_id, status) values (${instanceId}, ${env.tenantId}, 'CONNECTED')`);
});
afterAll(() => env.close());

describe('profile and persona (versioned)', () => {
  it('reads v1 from the seed, saves v2 as active, keeps history and rolls back', async () => {
    const v1 = await env.app.inject({ url: '/v1/brain/profile', headers: manager.auth });
    expect(v1.statusCode).toBe(200);
    expect(v1.json()).toMatchObject({ version: 1, isActive: true, profile: { persona: { name: expect.any(String) } } });

    const profile = { ...v1.json().profile, companyName: 'Clínica Sorriso', persona: { name: 'Bia', tone: 'leve', speechExamples: ['Oi! Tudo bem?'] } };
    const v2 = await env.app.inject({ method: 'PUT', url: '/v1/brain/profile', headers: manager.auth, payload: { profile, note: 'onboarding' } });
    expect(v2.statusCode).toBe(200);
    expect(v2.json()).toMatchObject({ version: 2, isActive: true, note: 'onboarding', createdBy: manager.id, profile: { companyName: 'Clínica Sorriso' } });

    const hist = (await env.app.inject({ url: '/v1/brain/profile/versions', headers: manager.auth })).json();
    expect(hist.items.map((v: { version: number; isActive: boolean }) => [v.version, v.isActive])).toEqual([
      [2, true],
      [1, false],
    ]);

    const back = await env.app.inject({ method: 'POST', url: '/v1/brain/profile/versions/1/activate', headers: manager.auth });
    expect(back.json()).toMatchObject({ version: 1, isActive: true });
    await env.app.inject({ method: 'POST', url: '/v1/brain/profile/versions/2/activate', headers: manager.auth });
  });

  it('invalid profile → 400; agents and other tenants are kept out', async () => {
    expect((await env.app.inject({ method: 'PUT', url: '/v1/brain/profile', headers: manager.auth, payload: { profile: { companyName: '' } } })).statusCode).toBe(400);
    expect((await env.app.inject({ url: '/v1/brain/profile', headers: agent.auth })).statusCode).toBe(403);
    expect((await env.app.inject({ url: '/v1/brain/profile/versions', headers: otherAdmin.auth })).json().items.every((v: { version: number }) => v.version === 1)).toBe(true);
    expect((await env.app.inject({ method: 'POST', url: '/v1/brain/profile/versions/2/activate', headers: otherAdmin.auth })).statusCode).toBe(404);
  });
});

describe('learning mode', () => {
  it('defaults to manual and switches to auto', async () => {
    expect((await env.app.inject({ url: '/v1/brain/learning', headers: manager.auth })).json()).toMatchObject({ mode: 'manual' });
    const put = await env.app.inject({ method: 'PUT', url: '/v1/brain/learning', headers: manager.auth, payload: { mode: 'auto', autoApproval: { minConversations: 8, minConversionLift: 0.1 } } });
    expect(put.json()).toEqual({ mode: 'auto', autoApproval: { minConversations: 8, minConversionLift: 0.1 } });
    expect((await env.app.inject({ url: '/v1/brain/learning', headers: manager.auth })).json().mode).toBe('auto');
    await env.app.inject({ method: 'PUT', url: '/v1/brain/learning', headers: manager.auth, payload: { mode: 'manual' } });
  });
});

describe('brain entries and versions', () => {
  it('lists with filters, never exposing embeddings', async () => {
    await entry('playbook', 'Ao ouvir "tá caro", mostre o parcelamento', { embedding: vec(1) });
    await entry('fact', 'Atendemos sábado até 12h');
    const res = (await env.app.inject({ url: '/v1/brain/entries?type=playbook&status=proposed', headers: manager.auth })).json();
    expect(res.items.length).toBeGreaterThan(0);
    expect(res.items.every((e: { type: string; status: string }) => e.type === 'playbook' && e.status === 'proposed')).toBe(true);
    expect(res.items[0]).not.toHaveProperty('embedding');
    const q = (await env.app.inject({ url: '/v1/brain/entries?q=sábado', headers: manager.auth })).json();
    expect(q.items.map((e: { content: string }) => e.content)).toEqual(['Atendemos sábado até 12h']);
  });

  it('approve: first version goes live, the next ones start as canary; promote and discard', async () => {
    const p = await entry('playbook', 'Pergunte a cidade antes do preço');
    const a1 = await env.app.inject({ method: 'POST', url: `/v1/brain/entries/${p.id}/approve`, headers: manager.auth });
    expect(a1.statusCode).toBe(200);
    expect(a1.json()).toMatchObject({ entry: { status: 'approved', approvedBy: manager.id }, brainVersion: 1 });

    const f = await entry('fact', 'Estacionamento gratuito');
    const a2 = (await env.app.inject({ method: 'POST', url: `/v1/brain/entries/${f.id}/approve`, headers: manager.auth })).json();
    expect(a2.brainVersion).toBe(2);
    const versions = (await env.app.inject({ url: '/v1/brain/versions', headers: manager.auth })).json().items;
    expect(versions.map((v: { version: number; status: string }) => [v.version, v.status])).toEqual([
      [2, 'canary'],
      [1, 'active'],
    ]);
    const included = await env.db.select().from(brainVersionEntries).where(and(eq(brainVersionEntries.tenantId, env.tenantId), eq(brainVersionEntries.brainVersion, 2)));
    expect(included.map((r) => r.entryId).sort()).toEqual([p.id, f.id].sort());

    // approving again is idempotent
    expect((await env.app.inject({ method: 'POST', url: `/v1/brain/entries/${f.id}/approve`, headers: manager.auth })).json().brainVersion).toBe(2);

    const promoted = await env.app.inject({ method: 'POST', url: '/v1/brain/versions/2/promote', headers: manager.auth });
    expect(promoted.json()).toMatchObject({ version: 2, status: 'active', rolloutPercent: 100 });
    expect((await env.app.inject({ method: 'POST', url: '/v1/brain/versions/1/promote', headers: manager.auth })).statusCode).toBe(409);

    const r = await entry('playbook', 'Use o nome da pessoa');
    await env.app.inject({ method: 'POST', url: `/v1/brain/entries/${r.id}/approve`, headers: manager.auth });
    const discarded = await env.app.inject({ method: 'POST', url: '/v1/brain/versions/3/discard', headers: manager.auth });
    expect(discarded.json()).toMatchObject({ version: 3, status: 'retired' });
  });

  it('gap never gets approved: answering it creates an approved fact, a knowledge doc and its embedding job', async () => {
    const gap = await entry('gap', 'Vocês atendem convênio Unimed?', { title: 'Atendem Unimed?', evidenceCount: 4 });
    expect((await env.app.inject({ method: 'POST', url: `/v1/brain/entries/${gap.id}/approve`, headers: manager.auth })).statusCode).toBe(409);

    const res = await env.app.inject({ method: 'POST', url: `/v1/brain/entries/${gap.id}/answer`, headers: manager.auth, payload: { answer: 'Sim, Unimed e Bradesco.' } });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.fact).toMatchObject({ type: 'fact', status: 'approved', source: 'manual', approvedBy: manager.id, title: 'Atendem Unimed?', content: 'Sim, Unimed e Bradesco.', evidenceCount: 4 });
    expect(body.gap).toMatchObject({ status: 'retired', retiredReason: `answered:${body.fact.id}` });
    const [doc] = await env.db.select().from(knowledgeDocs).where(eq(knowledgeDocs.id, body.knowledgeDocId));
    expect(doc?.content).toContain('Sim, Unimed e Bradesco.');
    // indexed in-process (chunks + embedding) and the fact embedded
    expect((await env.db.select().from(knowledgeChunks).where(eq(knowledgeChunks.docId, body.knowledgeDocId))).length).toBeGreaterThan(0);
    const [fact] = await env.db.select({ e: brainEntries.embedding }).from(brainEntries).where(eq(brainEntries.id, body.fact.id));
    expect(fact?.e).toHaveLength(1024);

    expect((await env.app.inject({ method: 'POST', url: `/v1/brain/entries/${gap.id}/answer`, headers: manager.auth, payload: { answer: 'x' } })).statusCode).toBe(409);
  });

  it('fact/gap never approve without a human: the database refuses it too', async () => {
    await expect(entry('fact', 'Desconto de 50%', { status: 'approved', approvedAt: new Date() })).rejects.toThrow();
  });

  it('reject proposals; retire approved entries (new version without them)', async () => {
    const p = await entry('playbook', 'Ofereça brinde');
    const rej = await env.app.inject({ method: 'POST', url: `/v1/brain/entries/${p.id}/reject`, headers: manager.auth, payload: { reason: 'não temos brinde' } });
    expect(rej.json()).toMatchObject({ status: 'rejected', evidence: { notes: 'não temos brinde' } });
    expect((await env.app.inject({ method: 'POST', url: `/v1/brain/entries/${p.id}/approve`, headers: manager.auth })).statusCode).toBe(409);

    const ok = await entry('playbook', 'Confirme o horário no fim');
    const appr = (await env.app.inject({ method: 'POST', url: `/v1/brain/entries/${ok.id}/approve`, headers: manager.auth })).json();
    const ret = await env.app.inject({ method: 'POST', url: `/v1/brain/entries/${ok.id}/retire`, headers: manager.auth, payload: { reason: 'piorou a taxa de resposta' } });
    expect(ret.json()).toMatchObject({ entry: { status: 'retired', retiredReason: 'piorou a taxa de resposta' }, brainVersion: appr.brainVersion + 1 });
    const included = await env.db
      .select()
      .from(brainVersionEntries)
      .where(and(eq(brainVersionEntries.tenantId, env.tenantId), eq(brainVersionEntries.brainVersion, appr.brainVersion + 1), eq(brainVersionEntries.entryId, ok.id)));
    expect(included).toHaveLength(0);
  });

  it('other tenants cannot touch entries; agents are refused', async () => {
    const p = await entry('playbook', 'Seja breve');
    expect((await env.app.inject({ method: 'POST', url: `/v1/brain/entries/${p.id}/approve`, headers: otherAdmin.auth })).statusCode).toBe(404);
    expect((await env.app.inject({ url: '/v1/brain/entries', headers: agent.auth })).statusCode).toBe(403);
  });
});

describe('agent-worker internal routes', () => {
  let conv: { contactId: string; conversationId: string; opportunityId: string; messageId: string };

  beforeAll(async () => {
    await enableAi(env);
    conv = await recordInbound(env.ctx, env.tenantId, inbound(phone(), `bw-${seq}`), instanceId);
  });

  it('context: profile, brain version, contact with memories, opportunity, chronological history and signals', async () => {
    await env.app.inject({
      method: 'PUT',
      url: `/internal/contacts/${conv.contactId}/memories`,
      headers: internal,
      payload: { tenantId: env.tenantId, memories: [{ key: 'preferred_name', value: 'Lu', confidence: 0.9, sourceMessageId: conv.messageId }] },
    });
    const second = await recordInbound(env.ctx, env.tenantId, inbound((await contactPhone()), `bw2-${seq}`, { text: 'é para amanhã' }), instanceId);
    const res = await env.app.inject({ url: `/internal/conversations/${conv.conversationId}/context?tenantId=${env.tenantId}`, headers: internal });
    expect(res.statusCode).toBe(200);
    const c = res.json();
    expect(c.tenant).toMatchObject({ id: env.tenantId, timezone: expect.any(String), handoffThreshold: expect.any(Number), promptRolloutPercent: expect.any(Number), profileVersion: 2, profile: { companyName: 'Clínica Sorriso' } });
    expect(c.brain.version).toEqual(expect.any(Number));
    expect(c.contact).toMatchObject({ id: conv.contactId, memories: [expect.objectContaining({ key: 'preferred_name', value: 'Lu' })] });
    expect(c.contact).not.toHaveProperty('phoneE164');
    expect(c.opportunity).toMatchObject({ id: conv.opportunityId, stage: 'NEW', missingFields: expect.arrayContaining(['budget']) });
    expect(c.conversation).toMatchObject({ id: conv.conversationId, status: 'ai', instanceId, aiTurns: 0, maxAiTurns: 40, unsummarizedCount: 2 });
    expect(c.messages.map((m: { text: string }) => m.text)).toEqual(['Oi, quero saber o preço', 'é para amanhã']);
    expect(c.messages[0]).not.toHaveProperty('raw');
    expect(c.messages[0].waMessageId).toMatch(/^bw-/);
    expect(c.latestInboundMessageId).toBe(second.messageId);
    expect(c.signals).toMatchObject({ firstMessage: true, daysSinceLastInbound: 0 });

    expect((await env.app.inject({ url: `/internal/conversations/${conv.conversationId}/context?tenantId=${otherAdmin.tenantId}`, headers: internal })).statusCode).toBe(404);
    expect((await env.app.inject({ url: `/internal/conversations/${conv.conversationId}/context?tenantId=${env.tenantId}`, headers: manager.auth })).statusCode).toBe(401);
  });

  async function contactPhone() {
    const [row] = await env.db.execute<{ phone_e164: string }>(sql`select phone_e164 from contacts where id = ${conv.contactId}`).then((r) => rowsOf<{ phone_e164: string }>(r));
    return row!.phone_e164;
  }

  it('memories: upsert by key, extractor never overwrites a human, invalid key → 400, ficha shows them', async () => {
    const put = (memories: unknown[]) =>
      env.app.inject({ method: 'PUT', url: `/internal/contacts/${conv.contactId}/memories`, headers: internal, payload: { tenantId: env.tenantId, memories } });
    expect((await put([{ key: 'need', value: 'clareamento', confidence: 0.6 }])).json().items).toHaveLength(2);
    await env.app.inject({ method: 'PUT', url: `/v1/contacts/${conv.contactId}/memories/need`, headers: manager.auth, payload: { value: 'clareamento e limpeza' } });
    const after = (await put([{ key: 'need', value: 'só limpeza', confidence: 0.9 }])).json().items;
    expect(after.find((m: { key: string }) => m.key === 'need')).toMatchObject({ value: 'clareamento e limpeza', source: 'human' });
    expect((await put([{ key: 'Bad Key', value: 'x', confidence: 1 }])).statusCode).toBe(400);
    expect((await put([{ key: 'k', value: 'x', confidence: 1, sourceMessageId: '00000000-0000-4000-8000-000000000999' }])).statusCode).toBe(422);

    const ficha = await env.app.inject({ url: `/v1/contacts/${conv.contactId}/memories`, headers: agent.auth });
    expect(ficha.json().items.map((m: { key: string }) => m.key)).toEqual(['need', 'preferred_name']);
    expect((await env.app.inject({ method: 'DELETE', url: `/v1/contacts/${conv.contactId}/memories/need`, headers: agent.auth })).statusCode).toBe(403);
    expect((await env.app.inject({ method: 'DELETE', url: `/v1/contacts/${conv.contactId}/memories/need`, headers: manager.auth })).statusCode).toBe(204);
    expect((await env.app.inject({ url: `/v1/contacts/${conv.contactId}/memories`, headers: otherAdmin.auth })).statusCode).toBe(404);
  });

  it('knowledge search returns approved facts; example search is empty without examples', async () => {
    await entry('fact', 'Clareamento custa a partir de R$ 600', { embedding: vec(7), status: 'approved', approvedBy: manager.id, approvedAt: new Date() });
    const res = await env.app.inject({ method: 'POST', url: '/internal/knowledge/search', headers: internal, payload: { tenantId: env.tenantId, embedding: vec(7), limit: 3 } });
    expect(res.statusCode).toBe(200);
    expect(res.json().items[0]).toMatchObject({ kind: 'fact', content: 'Clareamento custa a partir de R$ 600', similarity: expect.closeTo(1, 5) });
    const other = await env.app.inject({ method: 'POST', url: '/internal/knowledge/search', headers: internal, payload: { tenantId: otherAdmin.tenantId, embedding: vec(7) } });
    expect(other.json().items).toEqual([]);
    expect((await env.app.inject({ method: 'POST', url: '/internal/knowledge/search', headers: internal, payload: { tenantId: env.tenantId, embedding: [1, 2] } })).statusCode).toBe(400);
    const ex = await env.app.inject({ method: 'POST', url: '/internal/brain/examples/search', headers: internal, payload: { tenantId: env.tenantId, embedding: vec(7) } });
    expect(ex.json()).toEqual({ items: [] });
  });

  it('agent runs: recorded with tokens and tool calls; error status needs error; foreign trigger → 422', async () => {
    const ok = await env.app.inject({
      method: 'POST',
      url: '/internal/agent-runs',
      headers: internal,
      payload: {
        tenantId: env.tenantId,
        conversationId: conv.conversationId,
        opportunityId: conv.opportunityId,
        triggerMessageId: conv.messageId,
        status: 'replied',
        model: 'claude-sonnet-5-5',
        promptVersion: 'p1',
        agentProfileVersion: 2,
        toolCalls: [{ name: 'search_knowledge', ok: true, latencyMs: 40 }],
        reviewerVerdict: 'approved',
        attempts: 1,
        inputTokens: 1200,
        outputTokens: 80,
        cacheReadTokens: 1000,
        cacheWriteTokens: 0,
        costUsd: 0.0021,
        latencyMs: 2100,
        thinking: 'lead quer preço; buscar conhecimento',
      },
    });
    expect(ok.statusCode).toBe(201);
    const bad = { tenantId: env.tenantId, conversationId: conv.conversationId, status: 'error', promptVersion: 'p1' };
    expect((await env.app.inject({ method: 'POST', url: '/internal/agent-runs', headers: internal, payload: bad })).statusCode).toBe(400);
    const other = await recordInbound(env.ctx, env.tenantId, inbound(phone(), `bo-${seq}`), instanceId);
    const foreign = await env.app.inject({ method: 'POST', url: '/internal/agent-runs', headers: internal, payload: { ...bad, status: 'skipped', triggerMessageId: other.messageId } });
    expect(foreign.statusCode).toBe(422);
  });

  it('summary cursor must be a message of the conversation', async () => {
    const res = await env.app.inject({ method: 'PATCH', url: `/internal/conversations/${conv.conversationId}/summary`, headers: internal, payload: { tenantId: env.tenantId, summary: 'Lead quer clareamento.', summarizedUntilMessageId: conv.messageId } });
    expect(res.json()).toMatchObject({ id: conv.conversationId });
    const [row] = await env.db.select().from(conversations).where(eq(conversations.id, conv.conversationId));
    expect(row).toMatchObject({ summary: 'Lead quer clareamento.', summarizedUntilMessageId: conv.messageId });
    const other = await recordInbound(env.ctx, env.tenantId, inbound(phone(), `bs-${seq}`), instanceId);
    expect((await env.app.inject({ method: 'PATCH', url: `/internal/conversations/${conv.conversationId}/summary`, headers: internal, payload: { tenantId: env.tenantId, summary: 'x', summarizedUntilMessageId: other.messageId } })).statusCode).toBe(422);
    // the context now starts after the cursor
    const c = (await env.app.inject({ url: `/internal/conversations/${conv.conversationId}/context?tenantId=${env.tenantId}`, headers: internal })).json();
    expect(c.messages.map((m: { id: string }) => m.id)).not.toContain(conv.messageId);
    expect(c.conversation.summary).toBe('Lead quer clareamento.');
  });

  it('replies: up to 3 bubbles queued in order, one turn counted, deduped by key', async () => {
    const r = await recordInbound(env.ctx, env.tenantId, inbound(phone(), `br-${seq}`), instanceId);
    const body = { tenantId: env.tenantId, messages: ['Oi! Sou a Bia, assistente virtual da Clínica Sorriso.', 'Me conta: é para clareamento?'], dedupeKey: 'run-1:1', triggerMessageId: r.messageId };
    const res = await env.app.inject({ method: 'POST', url: `/internal/conversations/${r.conversationId}/replies`, headers: internal, payload: body });
    expect(res.statusCode).toBe(200);
    const out = res.json();
    expect(out).toMatchObject({ created: true, messageIds: [expect.any(String), expect.any(String)] });
    const sends = out.messageIds.map((id: string) => env.gateway.sent.find((s) => s.crmMessageId === id));
    expect(sends.map((s: { text: string }) => s.text)).toEqual(body.messages);
    expect(sends[0]).toMatchObject({ kind: 'reply', instanceId, replyToMessageId: `br-${seq}`, contact: { optedOut: false, hasReplied: true } });

    const again = await env.app.inject({ method: 'POST', url: `/internal/conversations/${r.conversationId}/replies`, headers: internal, payload: body });
    expect(again.json()).toEqual({ created: false, messageIds: out.messageIds });
    const [row] = await env.db.select().from(conversations).where(eq(conversations.id, r.conversationId));
    expect(row?.aiTurnCount).toBe(1);

    const msgs = (await env.app.inject({ url: `/v1/conversations/${r.conversationId}/messages`, headers: manager.auth })).json().items;
    expect(msgs.slice(-2).map((m: { text: string; deliveryStatus: string }) => [m.text, m.deliveryStatus])).toEqual(body.messages.map((t) => [t, 'queued']));
    expect((await env.app.inject({ method: 'POST', url: `/internal/conversations/${r.conversationId}/replies`, headers: internal, payload: { ...body, messages: ['a', 'b', 'c', 'd'], dedupeKey: 'x' } })).statusCode).toBe(400);
  });

  it('replies refused: human conversation 409, opted-out 422, turn limit 409', async () => {
    const h = await recordInbound(env.ctx, env.tenantId, inbound(phone(), `bh-${seq}`), instanceId);
    await env.app.inject({ method: 'PATCH', url: `/v1/conversations/${h.conversationId}/status`, headers: manager.auth, payload: { status: 'human' } });
    const send = (conversationId: string, key: string) =>
      env.app.inject({ method: 'POST', url: `/internal/conversations/${conversationId}/replies`, headers: internal, payload: { tenantId: env.tenantId, messages: ['oi'], dedupeKey: key } });
    expect((await send(h.conversationId, 'h1')).statusCode).toBe(409);

    const o = await recordInbound(env.ctx, env.tenantId, inbound(phone(), `bo2-${seq}`, { text: 'sair' }), instanceId);
    expect(o.optedOut).toBe(true);
    expect((await send(o.conversationId, 'o1')).statusCode).toBe(422);

    const l = await recordInbound(env.ctx, env.tenantId, inbound(phone(), `bl-${seq}`), instanceId);
    await env.db.update(conversations).set({ aiTurnCount: 40 }).where(eq(conversations.id, l.conversationId));
    const lim = await send(l.conversationId, 'l1');
    expect(lim.statusCode).toBe(409);
    expect(lim.json().error.message).toMatch(/handoff/);
  });
});

describe('helpers', () => {
  it('canary bucket is stable and spread', () => {
    const ids = Array.from({ length: 400 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    expect(bucketOf(ids[0]!)).toBe(bucketOf(ids[0]!));
    const inCanary = ids.filter((id) => bucketOf(id) < 10).length;
    expect(inCanary).toBeGreaterThan(10);
    expect(inCanary).toBeLessThan(80);
  });

  it('business hours in the tenant timezone', () => {
    const hours = { start: '08:00', end: '18:00', weekdays: [1, 2, 3, 4, 5] };
    // Monday 2026-12-14 12:00 in São Paulo = 15:00 UTC
    expect(isOutsideHours(new Date('2026-12-14T15:00:00Z'), 'America/Sao_Paulo', hours)).toBe(false);
    expect(isOutsideHours(new Date('2026-12-14T22:00:00Z'), 'America/Sao_Paulo', hours)).toBe(true);
    expect(isOutsideHours(new Date('2026-12-13T15:00:00Z'), 'America/Sao_Paulo', hours)).toBe(true);
    expect(isOutsideHours(new Date(), 'America/Sao_Paulo', undefined)).toBeNull();
  });
});
