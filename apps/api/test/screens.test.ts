import { opportunities, eq, whatsappInstances } from '@crm/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordInbound } from '../src/services/conversations.js';
import { createHandoff } from '../src/services/handoffs.js';
import { createTestEnv, type TestEnv } from './helpers/app.js';

let env: TestEnv;
const inst = '00000000-0000-4000-8000-0000000000a1';
const inbound = (from: string, id: string) => ({ instanceId: 'i', messageId: id, fromPhone: from, timestamp: new Date().toISOString(), type: 'text' as const, text: 'oi', raw: {} });

beforeAll(async () => {
  env = await createTestEnv();
  await env.db.insert(whatsappInstances).values({ id: inst, tenantId: env.tenantId, label: 'Comercial 01', phone: '+5585999991020', status: 'CONNECTED' });
  const base = {
    tenantId: env.tenantId, phone: null, connectedSince: new Date(Date.now() - 10 * 86_400_000).toISOString(),
    counters24h: { sent: 0, failed: 0, blocked: 0, inbound: 0 }, updatedAt: new Date().toISOString(),
    ramp: { tier: 1, daysConnected: 10, maxNewConversationsPerDay: 20, maxMessagesPerMinute: 3, newConversationsToday: 4, routingThreshold: 0.6 },
    signals: { throttleFactor: 0.5, followupsPaused: false, sendingPausedUntil: null },
  };
  env.gateway.instances = [
    { ...base, id: inst, label: 'Comercial 01', status: 'CONNECTED', healthStatus: 'throttled' },
    { ...base, id: '00000000-0000-4000-8000-0000000000a2', label: 'Reserva', status: 'DISCONNECTED', healthStatus: 'ok', connectedSince: null },
  ];
});
afterAll(() => env.close());

describe('data for the panel screens', () => {
  it('Saúde dos números: read from the gateway (cached), screen status, totals, Number Guard events, pause (admin)', async () => {
    env.gateway.events = [
      { id: '00000000-0000-4000-8000-0000000000f1', instanceId: inst, signal: 'unanswered_rate', action: 'throttle', value: 0.34, threshold: 0.3, details: null, createdAt: new Date().toISOString() },
    ];
    const res = await env.app.inject({ url: '/v1/instances', headers: env.admin.auth });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.items[0]).toMatchObject({ healthStatus: 'braked', label: 'Comercial 01', daysConnected: 10, newConversationsToday: 4, recentAlerts: true, ramp: { tierIndex: 1, maxNewConversationsPerDay: 20, throttleFactor: 0.5 } });
    expect(body.items[1]).toMatchObject({ healthStatus: 'reserve' });
    expect(body.summary).toMatchObject({ connected: 1, reserves: 1, pausedByGuard90d: 0 });
    expect(body.summary.rampTiers).toHaveLength(4);

    // gateway down: the cached copy is served
    env.gateway.down = true;
    expect((await env.app.inject({ url: '/v1/instances', headers: env.admin.auth })).statusCode).toBe(200);
    env.gateway.down = false;

    const ev = (await env.app.inject({ url: '/v1/instances/events', headers: env.admin.auth })).json();
    expect(ev.items[0]).toMatchObject({ instanceLabel: 'Comercial 01', signal: 'unanswered_rate', actionTaken: 'throttle', value: 0.34 });

    const manager = await env.user('manager');
    expect((await env.app.inject({ method: 'POST', url: `/v1/instances/${inst}/pause`, headers: manager.auth })).statusCode).toBe(403);
    expect((await env.app.inject({ method: 'POST', url: `/v1/instances/${inst}/pause`, headers: env.admin.auth })).statusCode).toBe(204);
    expect(env.gateway.pauses).toEqual([{ instanceId: inst, paused: true }]);
  });

  it('Pipeline: items embed contact, owner, attribution, summary; stats', async () => {
    const a = await recordInbound(env.ctx, env.tenantId, inbound('+5585988124421', 'sc-1'), inst);
    await env.db.update(opportunities).set({ ownerUserId: env.admin.id, ownerType: 'human' }).where(eq(opportunities.contactId, a.contactId));
    const list = (await env.app.inject({ url: '/v1/opportunities?stage=NEW', headers: env.admin.auth })).json();
    const item = list.items.find((o: { contactId: string }) => o.contactId === a.contactId);
    expect(item).toMatchObject({ contact: { id: a.contactId, phoneE164: '+5585988124421' }, owner: { id: env.admin.id }, attribution: { source: 'organic' }, summary: null });
    const stats = (await env.app.inject({ url: '/v1/opportunities/stats', headers: env.admin.auth })).json();
    expect(stats).toMatchObject({ leadsToday: expect.any(Number), awaitingHuman: 0, firstResponseMedianSeconds: null });
    expect(stats.leadsToday).toBeGreaterThan(0);
  });

  it('Inbox: waiting / mine views, counts, source per item', async () => {
    const b = await recordInbound(env.ctx, env.tenantId, inbound('+5585977773344', 'sc-2'), inst);
    const [opp] = await env.db.select().from(opportunities).where(eq(opportunities.contactId, b.contactId));
    await createHandoff(env.ctx, env.tenantId, { opportunityId: opp!.id, conversationId: b.conversationId, reason: 'lead_requested_human', summary: 'quer financiamento' });

    const waiting = (await env.app.inject({ url: '/v1/conversations?view=waiting', headers: env.admin.auth })).json();
    expect(waiting.items.map((c: { id: string }) => c.id)).toEqual([b.conversationId]);
    expect(waiting.items[0]).toMatchObject({ waitingHuman: true, source: 'organic' });
    const mine = (await env.app.inject({ url: '/v1/conversations?view=mine', headers: env.admin.auth })).json();
    expect(mine.items).toHaveLength(1);
    const counts = (await env.app.inject({ url: '/v1/conversations/counts', headers: env.admin.auth })).json();
    expect(counts).toMatchObject({ all: 2, waiting: 1, mine: 1 });
    const stats = (await env.app.inject({ url: '/v1/opportunities/stats', headers: env.admin.auth })).json();
    expect(stats.awaitingHuman).toBe(1);
  });

  it('Agente: profile canary ("Testar com 10%"), activate ends it', async () => {
    const active = (await env.app.inject({ url: '/v1/brain/profile', headers: env.admin.auth })).json();
    const put = await env.app.inject({ method: 'PUT', url: '/v1/brain/profile/canary', headers: env.admin.auth, payload: { profile: { ...active.profile, companyName: 'Teste' } } });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toMatchObject({ version: active.version + 1, isActive: false });
    expect((await env.app.inject({ url: '/v1/brain/profile/canary', headers: env.admin.auth })).json()).toEqual({ canary: { version: active.version + 1, percent: 10 } });
    await env.app.inject({ method: 'POST', url: `/v1/brain/profile/versions/${active.version + 1}/activate`, headers: env.admin.auth });
    expect((await env.app.inject({ url: '/v1/brain/profile/canary', headers: env.admin.auth })).json()).toEqual({ canary: null });
  });
});
