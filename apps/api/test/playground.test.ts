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
    config: testConfig({ ANTHROPIC_API_KEY: 'sk-ant-platform-key-0000' }),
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
    expect(input.settings.anthropic.keySource).toBe('platform');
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
