import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contacts, conversations, eq, instanceHealthEvents, messages, whatsappInstances } from '@crm/db';
import { createSeededTestDb, type TestDb } from '@crm/db/testing';
import { evaluateGuard, runGuard, type GuardStats } from '../src/guard.js';

const base: GuardStats = { outboundConversations: 20, unansweredConversations: 2, activeConversations: 100, optOuts: 0, failures24h: 0, failuresDailyAvg7d: 0 };

describe('evaluateGuard (3.6)', () => {
  it('thresholds', () => {
    expect(evaluateGuard(base)).toEqual([]);
    expect(evaluateGuard({ ...base, unansweredConversations: 7 }).map((a) => a.action)).toEqual(['throttle']); // 35%
    expect(evaluateGuard({ ...base, unansweredConversations: 6 })).toEqual([]); // 30% is not > 30%
    expect(evaluateGuard({ ...base, outboundConversations: 5, unansweredConversations: 5 })).toEqual([]); // sample too small
    expect(evaluateGuard({ ...base, optOuts: 3 }).map((a) => a.action)).toEqual(['pause_followups']); // 3%
    expect(evaluateGuard({ ...base, failures24h: 10, failuresDailyAvg7d: 2 }).map((a) => a.action)).toEqual(['pause_sending_1h']);
    expect(evaluateGuard({ ...base, failures24h: 5, failuresDailyAvg7d: 2 })).toEqual([]);
    expect(evaluateGuard({ ...base, failures24h: 3 })).toEqual([]); // not > max(3, 0)
  });
});

describe('runGuard on Postgres', () => {
  let t: TestDb & { seed: { tenantId: string } };
  beforeAll(async () => {
    t = (await createSeededTestDb()) as never;
  }, 60_000);
  afterAll(() => t.close());

  it('computes the stats from messages and applies throttle / pause actions with health events', async () => {
    const T = t.seed.tenantId;
    const [inst] = await t.db.insert(whatsappInstances).values({ tenantId: T, status: 'CONNECTED' }).returning();
    const I = inst!.id;
    for (let n = 0; n < 14; n++) {
      const [c] = await t.db
        .insert(contacts)
        .values({ tenantId: T, phoneE164: `+55119100000${String(n).padStart(2, '0')}`, ...(n === 0 ? { optedOut: true, optedOutAt: new Date() } : {}) })
        .returning();
      const [cv] = await t.db.insert(conversations).values({ tenantId: T, contactId: c!.id, instanceId: I }).returning();
      const at = (minAgo: number) => new Date(Date.now() - minAgo * 60_000);
      await t.db.insert(messages).values({ tenantId: T, conversationId: cv!.id, direction: 'inbound', author: 'lead', deliveryStatus: 'received', text: 'oi', createdAt: at(30) });
      await t.db.insert(messages).values({ tenantId: T, conversationId: cv!.id, direction: 'outbound', author: 'ai', deliveryStatus: n < 4 ? 'failed' : 'sent', text: 'olá', createdAt: at(20) });
      // only 2 leads answered after our message
      if (n >= 12) await t.db.insert(messages).values({ tenantId: T, conversationId: cv!.id, direction: 'inbound', author: 'lead', deliveryStatus: 'received', text: 'ok', createdAt: at(10) });
    }
    const actions = await runGuard(t.db, T, I);
    expect(actions.map((a) => a.action).sort()).toEqual(['pause_followups', 'pause_sending_1h', 'throttle']);
    const [after] = await t.db.select().from(whatsappInstances).where(eq(whatsappInstances.id, I));
    expect(after!.throttleFactor).toBe(0.5);
    expect(after!.followupsPaused).toBe(true);
    expect(after!.sendingPausedUntil!.getTime()).toBeGreaterThan(Date.now() + 3_500_000);
    const ev = await t.db.select().from(instanceHealthEvents).where(eq(instanceHealthEvents.instanceId, I));
    expect(ev.map((e) => e.signal).sort()).toEqual(['optout_rate', 'send_failures', 'unanswered_rate']);
  });
});
