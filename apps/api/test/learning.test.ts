import { brainExamples, contacts, conversations, eq, opportunities, sql, tenants } from '@crm/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordInbound } from '../src/services/conversations.js';
import { enableAi } from './helpers/ai.js';
import { createTestEnv, type TestEnv } from './helpers/app.js';
import { TEST_INTERNAL_TOKEN } from './helpers/config.js';
import { rowsOf } from '../src/lib/db-rows.js';

let env: TestEnv;
const instanceId = '00000000-0000-4000-8000-0000000000e7';
const auth = { authorization: `Bearer ${TEST_INTERNAL_TOKEN}` };
const emb = (x: number) => Array.from({ length: 1024 }, (_, i) => (i === 0 ? 1 : x));
const call = (method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) =>
  env.app.inject({ method, url: `/internal${url}`, headers: auth, ...(payload ? { payload } : {}) });

beforeAll(async () => {
  env = await createTestEnv();
  await env.db.execute(sql`insert into whatsapp_instances (id, tenant_id, status) values (${instanceId}, ${env.tenantId}, 'CONNECTED')`);
});
afterAll(() => env.close());

describe('learning (mining) internal routes', () => {
  let convId: string;

  it('tenants: only AI-enabled ones', async () => {
    expect((await call('GET', '/learning/tenants')).json().items).toEqual([]);
    await enableAi(env);
    const items = (await call('GET', '/learning/tenants')).json().items;
    expect(items).toEqual([{ tenantId: env.tenantId, timezone: expect.any(String), learning: expect.objectContaining({ mode: 'manual' }) }]);
  });

  it('conversations of the day: outcome, anonymised, positiveRate', async () => {
    const r = await recordInbound(
      env.ctx,
      env.tenantId,
      { instanceId: 'i', messageId: 'lm-1', fromPhone: '+5511977770000', timestamp: new Date().toISOString(), type: 'text', text: 'Sou Maria Souza, meu email é maria@x.com e fone 11 97777-0000', raw: {} },
      instanceId,
    );
    convId = r.conversationId;
    await env.db.update(contacts).set({ name: 'Maria Souza' }).where(eq(contacts.id, r.contactId));
    await env.db.update(conversations).set({ status: 'closed' }).where(eq(conversations.id, convId));
    await env.db.update(opportunities).set({ stage: 'WON', stageChangedAt: sql`now()` }).where(eq(opportunities.contactId, r.contactId));
    const dayRes = await env.db.execute(sql`select to_char((now() at time zone ${'America/Sao_Paulo'})::date, 'YYYY-MM-DD') as day`);
    const day = rowsOf<{ day: string }>(dayRes)[0]!.day;
    await env.db.update(tenants).set({ timezone: 'America/Sao_Paulo' }).where(eq(tenants.id, env.tenantId));

    const res = await call('GET', `/learning/conversations?tenantId=${env.tenantId}&day=${day}`);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.positiveRate).toBe(1);
    expect(body.items[0]).toMatchObject({ id: convId, outcome: 'won', hadHandoff: false });
    const text = body.items[0].messages[0].text as string;
    expect(text).not.toMatch(/Maria|Souza|maria@x\.com|97777/);
    expect(text).toContain('[lead]');
    expect(JSON.stringify(body)).not.toContain('+5511977770000');

    const other = await call('GET', `/learning/conversations?tenantId=${env.tenantId}&day=2001-01-01`);
    expect(other.json()).toEqual({ items: [], positiveRate: null });
  });

  it('mined entry (+ inactive example), similar with evidence, evidence + guarded auto-approval', async () => {
    const created = await call('POST', '/brain/entries', {
      tenantId: env.tenantId,
      type: 'playbook',
      title: 'Objeção de preço',
      content: 'Mostre o parcelamento antes do valor total.',
      embedding: emb(0),
      evidence: { conversationIds: [convId], conversations: 1, positive: 1 },
      example: { outcome: 'won', sourceConversationId: convId },
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;
    const [ex] = await env.db.select().from(brainExamples).where(eq(brainExamples.entryId, id));
    expect(ex?.active).toBe(false);

    const pii = await call('POST', '/brain/entries', {
      tenantId: env.tenantId, type: 'fact', title: 'x', content: 'ligue 11 98888-7777', embedding: emb(0.1), evidence: { conversationIds: [], conversations: 1, positive: 0 },
    });
    expect(pii.statusCode).toBe(422);

    const sim = (await call('POST', '/brain/entries/similar', { tenantId: env.tenantId, embedding: emb(0), types: ['playbook'] })).json();
    expect(sim.items[0]).toMatchObject({ id, type: 'playbook', status: 'proposed', evidence: { conversationIds: [convId], conversations: 1, positive: 1 } });
    expect(sim.items[0].similarity).toBeGreaterThan(0.99);

    // manual mode: approve is ignored
    const otherConv = '00000000-0000-4000-8000-00000000abcd';
    let ev = await call('POST', `/brain/entries/${id}/evidence`, { tenantId: env.tenantId, conversationIds: [otherConv], counts: { conversations: 1, positive: 1 }, approve: true });
    expect(ev.json()).toEqual({ evidenceCount: 2, status: 'proposed' });

    await env.db.execute(sql`update tenants set agent_config = jsonb_set(agent_config, '{learning}', '{"mode":"auto"}') where id = ${env.tenantId}`);
    ev = await call('POST', `/brain/entries/${id}/evidence`, { tenantId: env.tenantId, conversationIds: [otherConv], counts: { conversations: 1, positive: 1 }, approve: true });
    expect(ev.json()).toEqual({ evidenceCount: 2, status: 'approved' });
    const [ex2] = await env.db.select().from(brainExamples).where(eq(brainExamples.entryId, id));
    expect(ex2?.active).toBe(true);
  });

  it('a fact is never auto-approved, even in auto mode', async () => {
    const f = await call('POST', '/brain/entries', {
      tenantId: env.tenantId, type: 'fact', title: 'Estaciona?', content: 'Sim, há estacionamento.', embedding: emb(0.3), evidence: { conversationIds: [], conversations: 3, positive: 2 },
    });
    const ev = await call('POST', `/brain/entries/${f.json().id}/evidence`, { tenantId: env.tenantId, conversationIds: [], counts: { conversations: 5, positive: 5 }, approve: true });
    expect(ev.json().status).toBe('proposed');
  });
});
