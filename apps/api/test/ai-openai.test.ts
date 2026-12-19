import { agentStyleProfiles, eq, sql } from '@crm/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestEnv, type TestEnv } from './helpers/app.js';
import { TEST_INTERNAL_TOKEN } from './helpers/config.js';

const OPENAI_KEY = 'sk-proj-test-0123456789abcdQRST';
const internal = { authorization: `Bearer ${TEST_INTERNAL_TOKEN}` };
let env: TestEnv;

beforeAll(async () => {
  env = await createTestEnv();
});
afterAll(() => env.close());

describe('OpenAI provider in agent-settings', () => {
  it('provider from env by default, tenant choice wins, openai key decrypted only for the worker', async () => {
    const settings = () => env.app.inject({ url: `/internal/tenants/${env.tenantId}/agent-settings`, headers: internal });
    let s = (await settings()).json();
    expect(s).toMatchObject({ provider: 'openai', monthlySpendLimitUsd: null, monthSpendUsd: 0, openai: { keySource: 'platform', apiKey: null, mainModel: 'gpt-5.5', fastModel: 'gpt-5.4-mini' } });

    const put = await env.app.inject({
      method: 'PUT',
      url: '/v1/integrations/openai',
      headers: env.admin.auth,
      payload: { config: { keySource: 'own', monthlySpendLimitUsd: 50 }, secrets: { apiKey: OPENAI_KEY } },
    });
    expect(put.statusCode).toBe(200);
    expect(put.body).not.toContain(OPENAI_KEY);
    s = (await settings()).json();
    expect(s).toMatchObject({ provider: 'openai', monthlySpendLimitUsd: 50, openai: { keySource: 'own', apiKey: OPENAI_KEY } });

    const ai = await env.app.inject({ method: 'PUT', url: '/v1/settings/ai', headers: env.admin.auth, payload: { aiProvider: 'anthropic' } });
    expect(ai.json().aiProvider).toBe('anthropic');
    s = (await settings()).json();
    expect(s).toMatchObject({ provider: 'anthropic', monthlySpendLimitUsd: null, anthropic: { keySource: 'platform' } });

    await env.app.inject({ method: 'PUT', url: '/v1/settings/ai', headers: env.admin.auth, payload: { aiProvider: null } });
    expect((await settings()).json().provider).toBe('openai');
    expect((await env.app.inject({ url: '/v1/settings/ai', headers: env.admin.auth })).json().aiProvider).toBeNull();
  });
});

describe('attendant style profile', () => {
  const body = (activate: boolean, summary = 'Respostas curtas, calorosas, sempre com pergunta no fim') => ({
    tenantId: env.tenantId,
    summary,
    traits: { tone: 'casual' },
    examples: [{ lead: 'quanto custa?', reply: 'Depende do serviço! Qual você procura?' }],
    sourceConversationIds: [],
    activate,
  });
  const post = (payload: Record<string, unknown>) => env.app.inject({ method: 'POST', url: '/internal/brain/style-profile', headers: internal, payload });

  it('manual mode: activate=false|true stays proposed; manager approves; context carries the active style', async () => {
    const a = await post(body(true));
    expect(a.statusCode).toBe(201);
    expect(a.json()).toMatchObject({ version: 1, status: 'proposed' });

    const agent = await env.user('agent');
    expect((await env.app.inject({ url: '/v1/brain/style-profile', headers: agent.auth })).statusCode).toBe(403);
    const manager = await env.user('manager');
    let got = (await env.app.inject({ url: '/v1/brain/style-profile', headers: manager.auth })).json();
    expect(got).toMatchObject({ active: null, proposed: { id: a.json().id, status: 'proposed' } });

    const ok = await env.app.inject({ method: 'POST', url: `/v1/brain/style-profile/${a.json().id}/approve`, headers: manager.auth });
    expect(ok.json()).toMatchObject({ status: 'active', approvedBy: manager.id });
    expect((await env.app.inject({ method: 'POST', url: `/v1/brain/style-profile/${a.json().id}/reject`, headers: manager.auth })).statusCode).toBe(409);

    const b = (await post(body(false, 'Mais formal'))).json();
    expect(b).toMatchObject({ version: 2, status: 'proposed' });
    const rej = await env.app.inject({ method: 'POST', url: `/v1/brain/style-profile/${b.id}/reject`, headers: manager.auth });
    expect(rej.json().status).toBe('rejected');

    got = (await env.app.inject({ url: `/internal/brain/style-profile?tenantId=${env.tenantId}`, headers: internal })).json();
    expect(got).toMatchObject({ active: { version: 1 }, proposed: null });
  });

  it('auto mode: activate=true activates and retires the previous; PII is refused', async () => {
    await env.db.execute(sql`update tenants set agent_config = jsonb_set(agent_config, '{learning}', '{"mode":"auto"}') where id = ${env.tenantId}`);
    const c = (await post(body(true, 'Usa emojis com moderação'))).json();
    expect(c).toMatchObject({ version: 3, status: 'active' });
    const rows = await env.db.select({ v: agentStyleProfiles.version, s: agentStyleProfiles.status }).from(agentStyleProfiles).where(eq(agentStyleProfiles.tenantId, env.tenantId));
    expect(rows.find((r) => r.v === 1)?.s).toBe('retired');

    const pii = await post({ ...body(true), examples: [{ lead: 'meu número é 41 99999-8888', reply: 'ok' }] });
    expect(pii.statusCode).toBe(422);
    expect((await post({ ...body(true), traits: { price: 'cobra R$ 200' } })).statusCode).toBe(422);
    expect((await post(body(true, 'Fala de exames e diagnóstico'))).statusCode).toBe(422);
  });
});
