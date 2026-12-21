import { sql } from '@crm/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordInbound } from '../src/services/conversations.js';
import { createTestEnv, type TestEnv } from './helpers/app.js';

let env: TestEnv;

beforeAll(async () => {
  env = await createTestEnv();
});
afterAll(() => env.close());

const inbound = (from: string, id: string) => ({
  instanceId: 'inst',
  messageId: id,
  fromPhone: from,
  timestamp: new Date().toISOString(),
  type: 'text' as const,
  text: 'Olá',
  raw: {},
});

describe('reports overview', () => {
  it('aggregates conversations, messages, contacts, pipeline, handoffs and AI usage for the period', async () => {
    const manager = await env.user('manager');
    const agent = await env.user('agent');
    const r = await recordInbound(env.ctx, env.tenantId, inbound('+5531999990001', 'rep-1'), null);
    await env.db.execute(sql`update opportunities set stage = 'QUALIFIED' where id = ${r.opportunityId}`);
    await env.db.execute(sql`insert into handoffs (tenant_id, opportunity_id, reason, summary) values (${env.tenantId}, ${r.opportunityId}, 'manual_takeover', 'teste')`);
    await env.db.execute(
      sql`insert into agent_runs (tenant_id, conversation_id, prompt_version, status, tokens_in, tokens_out, cost_usd) values (${env.tenantId}, ${r.conversationId}, 'v1', 'replied', 100, 50, 0.012)`,
    );
    await env.db.execute(
      sql`insert into messages (tenant_id, conversation_id, direction, author, type, text, delivery_status) values
          (${env.tenantId}, ${r.conversationId}, 'outbound', 'ai', 'text', 'oi', 'blocked'),
          (${env.tenantId}, ${r.conversationId}, 'outbound', 'ai', 'text', 'oi2', 'queued')`,
    );

    const res = await env.app.inject({ url: '/v1/reports/overview', headers: manager.auth });
    expect(res.statusCode).toBe(200);
    const b = res.json();
    expect(b.conversations).toMatchObject({ total: 1, byStatus: { ai: 1, human: 0, closed: 0 } });
    expect(b.messages.inbound).toBe(1);
    expect(b.messages.outbound).toMatchObject({ total: 2, blocked: 1, queued: 1 });
    expect(b.contacts).toMatchObject({ new: 1, optedOutInPeriod: 0 });
    expect(b.opportunities).toMatchObject({ total: 1, qualified: 1 });
    expect(b.opportunities.byStage.QUALIFIED).toBe(1);
    expect(b.handoffs).toMatchObject({ total: 1, accepted: 0, pending: 1 });
    expect(b.ai).toMatchObject({ runs: 1, errors: 0, costUsd: 0.012, tokensIn: 100, tokensOut: 50 });

    // Period filter: a future window has nothing.
    const future = await env.app.inject({ url: '/v1/reports/overview?from=2030-01-01T00:00:00.000Z&to=2030-02-01T00:00:00.000Z', headers: manager.auth });
    expect(future.json().conversations.total).toBe(0);

    // Validation, role and tenant isolation.
    const badRange = await env.app.inject({ url: '/v1/reports/overview?from=2026-02-01T00:00:00.000Z&to=2026-01-01T00:00:00.000Z', headers: manager.auth });
    expect(badRange.statusCode).toBe(422);
    expect((await env.app.inject({ url: '/v1/reports/overview', headers: agent.auth })).statusCode).toBe(403);
    expect((await env.app.inject({ url: '/v1/reports/overview' })).statusCode).toBe(401);
    const other = await env.user('admin', { tenantId: await env.newTenant('rep-other') });
    const otherRes = await env.app.inject({ url: '/v1/reports/overview?from=2026-01-01T00:00:00.000Z&to=2027-01-01T00:00:00.000Z', headers: other.auth });
    expect(otherRes.json().conversations.total).toBe(0);
    expect(otherRes.json().opportunities.total).toBe(0);
  });
});
