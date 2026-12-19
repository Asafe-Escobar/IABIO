import { FakeEmbedder } from '@crm/agent-core';
import { messages, tenantIntegrations } from '@crm/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { SandboxRunner } from '../src/services/playground.js';
import { createTestEnv, type TestEnv } from './helpers/app.js';
import { testConfig } from './helpers/config.js';

let env: TestEnv;
const calls: Parameters<SandboxRunner>[] = [];

beforeAll(async () => {
  env = await createTestEnv();
  const app = await buildApp({
    config: testConfig({ ANTHROPIC_API_KEY: 'sk-ant-platform-key-0000', OPENAI_API_KEY: 'sk-openai-platform-key-0000' }),
    embedderFor: async () => new FakeEmbedder(),
    db: env.db,
    publisher: env.ctx.publisher,
    healthChecks: { db: async () => true },
    sandboxRunner: async (deps, input) => {
      calls.push([deps, input]);
      return { status: 'replied', replies: ['Oi! Em que posso ajudar?'], reviewerVerdict: 'approved', toolCalls: [], usage: {} as never, costUsd: 0.001, model: 'claude-sonnet-5-5' };
    },
  });
  await app.ready();
  await env.app.close();
  env.app = app;
});
afterAll(() => env.close());

describe('POST /v1/brain/playground (Testar o agente)', () => {
  it('runs one sandbox turn with the active profile; writes nothing', async () => {
    const res = await env.app.inject({
      method: 'POST',
      url: '/v1/brain/playground',
      headers: env.admin.auth,
      payload: { history: [{ role: 'lead', text: 'Vocês fazem em apartamento?' }] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'replied', replies: ['Oi! Em que posso ajudar?'], model: 'claude-sonnet-5-5' });
    const [, input] = calls[0]!;
    expect(input).toMatchObject({ tenantId: env.tenantId, profileVersion: 1, history: [{ role: 'lead', text: 'Vocês fazem em apartamento?' }] });
    expect(input.settings).toMatchObject({ provider: 'openai', openai: { keySource: 'platform' } });
    expect(calls[0]![0].client.constructor.name).toBe('OpenAIProvider');
    expect(await env.db.select().from(messages)).toHaveLength(0);
    expect(await env.db.select().from(tenantIntegrations)).toHaveLength(0);
  });

  it('last message must be from the lead; agents cannot use it', async () => {
    const bad = await env.app.inject({ method: 'POST', url: '/v1/brain/playground', headers: env.admin.auth, payload: { history: [{ role: 'ai', text: 'oi' }] } });
    expect(bad.statusCode).toBe(400);
    const agent = await env.user('agent');
    const res = await env.app.inject({ method: 'POST', url: '/v1/brain/playground', headers: agent.auth, payload: { history: [{ role: 'lead', text: 'oi' }] } });
    expect(res.statusCode).toBe(403);
  });
});

describe('inbox: manual handoff and copilot suggestion', () => {
  it('suggestion answers the last lead message without sending; handoff silences the AI', async () => {
    const { recordInbound } = await import('../src/services/conversations.js');
    const { sql } = await import('@crm/db');
    const inst = '00000000-0000-4000-8000-0000000000b2';
    await env.db.execute(sql`insert into whatsapp_instances (id, tenant_id, status) values (${inst}, ${env.tenantId}, 'CONNECTED')`);
    const c = await recordInbound(env.ctx, env.tenantId, { instanceId: 'i', messageId: 'pg-1', fromPhone: '+5585911112222', timestamp: new Date().toISOString(), type: 'text', text: 'Quanto custa?', raw: {} }, inst);
    const before = (await env.db.select().from(messages)).length;

    const s = await env.app.inject({ method: 'POST', url: `/v1/conversations/${c.conversationId}/suggestion`, headers: env.admin.auth });
    expect(s.json()).toEqual({ suggestion: 'Oi! Em que posso ajudar?', status: 'replied' });
    expect(calls.at(-1)![1].history).toEqual([{ role: 'lead', text: 'Quanto custa?' }]);
    expect((await env.db.select().from(messages)).length).toBe(before);

    const h = await env.app.inject({ method: 'POST', url: `/v1/conversations/${c.conversationId}/handoff`, headers: env.admin.auth, payload: {} });
    expect(h.statusCode).toBe(200);
    expect(h.json()).toMatchObject({ created: true, handoff: { reason: 'manual_takeover', conversationId: c.conversationId } });
    const again = await env.app.inject({ method: 'POST', url: `/v1/conversations/${c.conversationId}/handoff`, headers: env.admin.auth, payload: {} });
    expect(again.json().created).toBe(false);
    const conv = (await env.app.inject({ url: `/v1/conversations/${c.conversationId}`, headers: env.admin.auth })).json();
    expect(conv.status).toBe('human');
  });
});

describe('sandbox spend and rate limit', () => {
  it('sandbox cost counts toward the monthly cap; 10 turns/min per user', async () => {
    const { sandboxSpendThisMonth } = await import('../src/services/connectors.js');
    const before = await sandboxSpendThisMonth(env.db, env.tenantId);
    expect(before).toBeGreaterThan(0); // earlier tests ran 2 turns at 0.001
    const manager = await env.user('manager');
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) {
      const r = await env.app.inject({ method: 'POST', url: '/v1/brain/playground', headers: manager.auth, payload: { history: [{ role: 'lead', text: 'oi' }] } });
      codes.push(r.statusCode);
    }
    expect(codes.slice(0, 10).every((c) => c === 200)).toBe(true);
    expect(codes[10]).toBe(429);
    expect(await sandboxSpendThisMonth(env.db, env.tenantId)).toBeCloseTo(before + 0.01, 6);
  });
});
