import { describe, expect, it } from 'vitest';
import {
  baseTypingMs,
  canSendMessage,
  canStartNewConversation,
  DEFAULT_RAMP,
  evaluateFollowup,
  getLocalParts,
  getRampLimits,
  isAvailableForNewLeads,
  isInboundBurstSettled,
  isWithinAllowedHours,
  nextAllowedTime,
  pickInstanceForNewLead,
  planSend,
  typingDelayMs,
  zonedTimeToUtc,
  type FollowupPolicyInput,
} from '../src/rules/index.js';

const SP = 'America/Sao_Paulo'; // UTC-3, no DST
/** São Paulo wall clock → Date. */
const sp = (iso: string) => new Date(`${iso}-03:00`);
const H = 3_600_000;
const DAY = 24 * H;

describe('time helpers', () => {
  it('local parts and zoned → UTC', () => {
    const p = getLocalParts(new Date('2026-12-18T11:00:00Z'), SP);
    expect([p.hour, p.minute, p.weekday]).toEqual([8, 0, 5]); // Friday
    expect(zonedTimeToUtc({ year: 2026, month: 12, day: 18, hour: 8, minute: 0 }, SP).toISOString()).toBe(
      '2026-12-18T11:00:00.000Z',
    );
  });

  it('handles DST zones', () => {
    // New York: EDT (UTC-4) in July, EST (UTC-5) in January
    expect(zonedTimeToUtc({ year: 2026, month: 7, day: 1, hour: 8, minute: 0 }, 'America/New_York').toISOString()).toBe(
      '2026-07-01T12:00:00.000Z',
    );
    expect(zonedTimeToUtc({ year: 2026, month: 1, day: 15, hour: 8, minute: 0 }, 'America/New_York').toISOString()).toBe(
      '2026-01-15T13:00:00.000Z',
    );
  });
});

describe('allowed hours 08:00–20:00 (tenant timezone)', () => {
  it.each([
    ['2026-12-18T07:59:59', false],
    ['2026-12-18T08:00:00', true],
    ['2026-12-18T12:00:00', true],
    ['2026-12-18T19:59:59', true],
    ['2026-12-18T20:00:00', false],
    ['2026-12-18T23:30:00', false],
    ['2026-12-18T00:00:00', false],
  ])('%s → %s', (local, expected) => {
    expect(isWithinAllowedHours(sp(local), SP)).toBe(expected);
  });

  it('uses the tenant timezone, not the server one', () => {
    const at = new Date('2026-12-18T10:30:00Z'); // 07:30 in São Paulo, 10:30 in Lisbon
    expect(isWithinAllowedHours(at, SP)).toBe(false);
    expect(isWithinAllowedHours(at, 'Europe/Lisbon')).toBe(true);
  });

  it('honours weekdays and custom windows', () => {
    const saturdayNoon = sp('2026-12-19T12:00:00');
    expect(isWithinAllowedHours(saturdayNoon, SP, { start: '08:00', end: '20:00', weekdays: [1, 2, 3, 4, 5] })).toBe(false);
    expect(isWithinAllowedHours(sp('2026-12-18T08:30:00'), SP, { start: '09:00', end: '18:00' })).toBe(false);
    expect(() => isWithinAllowedHours(saturdayNoon, SP, { start: '20:00', end: '08:00' })).toThrow();
  });

  it('nextAllowedTime', () => {
    const inside = sp('2026-12-18T10:00:00');
    expect(nextAllowedTime(inside, SP)).toBe(inside);
    expect(nextAllowedTime(sp('2026-12-18T06:00:00'), SP).toISOString()).toBe(sp('2026-12-18T08:00:00').toISOString());
    expect(nextAllowedTime(sp('2026-12-18T20:00:00'), SP).toISOString()).toBe(sp('2026-12-19T08:00:00').toISOString());
    // Friday night with weekdays Mon–Fri → Monday 08:00
    expect(
      nextAllowedTime(sp('2026-12-18T21:00:00'), SP, { start: '08:00', end: '20:00', weekdays: [1, 2, 3, 4, 5] }).toISOString(),
    ).toBe(sp('2026-12-21T08:00:00').toISOString());
  });
});

describe('ramp (section 3.2)', () => {
  const since = new Date('2026-12-01T12:00:00Z');
  const at = (days: number, extraMs = 0) => new Date(since.getTime() + days * DAY + extraMs);

  it.each([
    [0, 20, 4],
    [6, 20, 4], // last moment of week 1 is still day 6
    [7, 40, 6],
    [13, 40, 6],
    [14, 80, 8],
    [29, 80, 8],
    [30, 150, 10],
    [365, 150, 10],
  ])('day %i → %i convos/day, %i msgs/min', (days, convos, perMin) => {
    const l = getRampLimits({ connectedSince: since, now: at(days) });
    expect([l.maxNewConversationsPerDay, l.maxMessagesPerMinute]).toEqual([convos, perMin]);
  });

  it('week boundary is by elapsed time (6 days 23:59 is still week 1)', () => {
    expect(getRampLimits({ connectedSince: since, now: at(7, -60_000) }).maxNewConversationsPerDay).toBe(20);
    expect(getRampLimits({ connectedSince: since, now: at(7) }).maxNewConversationsPerDay).toBe(40);
  });

  it('mature tier requires no alerts', () => {
    const l = getRampLimits({ connectedSince: since, now: at(60), hasRecentAlerts: true });
    expect(l.maxNewConversationsPerDay).toBe(80);
    expect(l.tierIndex).toBe(2);
  });

  it('applies throttle_factor and the 60% routing threshold', () => {
    const l = getRampLimits({ connectedSince: since, now: at(30), throttleFactor: 0.5 });
    expect(l.maxNewConversationsPerDay).toBe(75);
    expect(l.maxMessagesPerMinute).toBe(5);
    expect(l.routingNewConversationsPerDay).toBe(45);

    const w1 = getRampLimits({ connectedSince: since, now: at(0) });
    expect(w1.routingNewConversationsPerDay).toBe(12); // 60% of 20
    expect(isAvailableForNewLeads(11, w1)).toBe(true);
    expect(isAvailableForNewLeads(12, w1)).toBe(false);
    expect(canStartNewConversation(19, w1)).toBe(true);
    expect(canStartNewConversation(20, w1)).toBe(false);
    expect(canSendMessage(3, w1)).toBe(true);
    expect(canSendMessage(4, w1)).toBe(false);
  });

  it('not connected → no sending', () => {
    const l = getRampLimits({ connectedSince: null, now: at(0) });
    expect(l.maxMessagesPerMinute).toBe(0);
    expect(canSendMessage(0, l)).toBe(false);
  });

  it('is configurable and validates the config', () => {
    const custom = { ...DEFAULT_RAMP, tiers: [{ fromDay: 0, maxNewConversationsPerDay: 10, maxMessagesPerMinute: 2 }] };
    expect(getRampLimits({ connectedSince: since, now: at(100) }, custom).maxNewConversationsPerDay).toBe(10);
    expect(() => getRampLimits({ connectedSince: since, now: at(0) }, { ...DEFAULT_RAMP, tiers: [] })).toThrow();
    expect(() =>
      getRampLimits({ connectedSince: since, now: at(0) }, { ...DEFAULT_RAMP, routingThreshold: 1.5 }),
    ).toThrow();
  });

  it('pickInstanceForNewLead chooses the least loaded under 60%', () => {
    const limits = getRampLimits({ connectedSince: since, now: at(14) }); // 80/day, routing 48
    const a = { id: 'a', limits, newConversationsToday: 40 };
    const b = { id: 'b', limits, newConversationsToday: 10 };
    const full = { id: 'c', limits, newConversationsToday: 48 };
    expect(pickInstanceForNewLead([a, b, full])?.id).toBe('b');
    expect(pickInstanceForNewLead([full])).toBeNull();
  });
});

describe('typing delay (section 3.3)', () => {
  it('clamp(len * 40, 1500, 6000)', () => {
    expect(baseTypingMs('oi')).toBe(1500);
    expect(baseTypingMs('a'.repeat(100))).toBe(4000);
    expect(baseTypingMs('a'.repeat(1000))).toBe(6000);
    expect(baseTypingMs('😀'.repeat(50))).toBe(2000); // counts characters, not UTF-16 units
  });

  it('adds jitter 0–1500 ms', () => {
    expect(typingDelayMs('oi', () => 0)).toBe(1500);
    expect(typingDelayMs('oi', () => 0.5)).toBe(2250);
    const max = typingDelayMs('a'.repeat(1000), () => 0.9999999);
    expect(max).toBeLessThan(7500);
    for (let i = 0; i < 200; i++) {
      const d = typingDelayMs('hello');
      expect(d).toBeGreaterThanOrEqual(1500);
      expect(d).toBeLessThan(3000);
    }
  });

  it('never sends less than 2 s after the inbound', () => {
    const inboundAt = new Date('2026-12-18T12:00:00Z');
    const plan = planSend({ text: 'oi', inboundAt, now: inboundAt, random: () => 0 });
    expect(plan.typingMs).toBe(1500);
    expect(plan.waitBeforeTypingMs).toBe(500);
    expect(plan.sendAt.getTime() - inboundAt.getTime()).toBe(2000);

    const later = planSend({ text: 'oi', inboundAt, now: new Date(inboundAt.getTime() + 10_000), random: () => 0 });
    expect(later.waitBeforeTypingMs).toBe(0);
    expect(later.sendAt.getTime() - inboundAt.getTime()).toBe(11_500);
  });

  it('8 s debounce for bursts', () => {
    const last = new Date('2026-12-18T12:00:00Z');
    expect(isInboundBurstSettled(last, new Date(last.getTime() + 7999))).toBe(false);
    expect(isInboundBurstSettled(last, new Date(last.getTime() + 8000))).toBe(true);
  });
});

describe('follow-up policy (section 3.1)', () => {
  const due = sp('2026-12-18T10:00:00');
  const base: FollowupPolicyInput = {
    dueAt: due,
    contact: { optedOut: false },
    instance: { followupsPaused: false },
    leadInboundCount: 1,
    otherFollowupTimes: [],
    timezone: SP,
  };

  it('allows a valid follow-up', () => {
    expect(evaluateFollowup(base)).toEqual({ allowed: true });
  });

  it('blocks opted-out contacts, paused instances, leads that never replied and terminal stages', () => {
    expect(evaluateFollowup({ ...base, contact: { optedOut: true } })).toMatchObject({ allowed: false, reason: 'opted_out' });
    expect(evaluateFollowup({ ...base, instance: { followupsPaused: true } })).toMatchObject({ reason: 'followups_paused' });
    expect(evaluateFollowup({ ...base, leadInboundCount: 0 })).toMatchObject({ reason: 'lead_never_replied' });
    expect(evaluateFollowup({ ...base, stage: 'LOST' })).toMatchObject({ reason: 'terminal_stage' });
    expect(evaluateFollowup({ ...base, stage: 'NURTURE' })).toEqual({ allowed: true });
  });

  it('opt-out wins over every other reason', () => {
    expect(
      evaluateFollowup({ ...base, contact: { optedOut: true }, instance: { followupsPaused: true }, leadInboundCount: 0 }),
    ).toMatchObject({ reason: 'opted_out' });
  });

  it('max 2 in any 72 h window', () => {
    const t = (h: number) => new Date(due.getTime() + h * H);
    expect(evaluateFollowup({ ...base, otherFollowupTimes: [t(-24)] })).toEqual({ allowed: true });
    expect(evaluateFollowup({ ...base, otherFollowupTimes: [t(-48), t(-24)] })).toMatchObject({
      reason: 'max_attempts_reached',
    });
    // two earlier ones, the oldest just outside 72 h
    expect(evaluateFollowup({ ...base, otherFollowupTimes: [t(-72), t(-24)] })).toEqual({ allowed: true });
    // a pending future one counts too
    expect(evaluateFollowup({ ...base, otherFollowupTimes: [t(-24), t(24)] })).toMatchObject({
      reason: 'max_attempts_reached',
    });
    // one 71 h before and one 71 h after: no single 72 h window holds three
    expect(evaluateFollowup({ ...base, otherFollowupTimes: [t(-71), t(71)] })).toEqual({ allowed: true });
  });

  it('outside 08–20 returns the next allowed time', () => {
    const night = sp('2026-12-18T20:00:00');
    const r = evaluateFollowup({ ...base, dueAt: night });
    expect(r).toMatchObject({ allowed: false, reason: 'outside_allowed_hours' });
    if (!r.allowed) expect(r.nextAllowedAt?.toISOString()).toBe(sp('2026-12-19T08:00:00').toISOString());
    expect(evaluateFollowup({ ...base, dueAt: sp('2026-12-18T07:59:00') })).toMatchObject({ reason: 'outside_allowed_hours' });
    expect(evaluateFollowup({ ...base, dueAt: sp('2026-12-18T08:00:00') })).toEqual({ allowed: true });
  });
});

describe('review follow-ups', () => {
  const due = sp('2026-12-18T10:00:00');
  const base: FollowupPolicyInput = {
    dueAt: due,
    contact: { optedOut: false },
    instance: { followupsPaused: false },
    leadInboundCount: 1,
    otherFollowupTimes: [],
    timezone: SP,
  };

  it('blocks AI follow-ups on human-owned or closed conversations', () => {
    expect(evaluateFollowup({ ...base, conversationStatus: 'human' })).toMatchObject({ reason: 'human_owned' });
    expect(evaluateFollowup({ ...base, conversationStatus: 'closed' })).toMatchObject({ reason: 'conversation_closed' });
    expect(evaluateFollowup({ ...base, conversationStatus: 'ai' })).toEqual({ allowed: true });
    expect(evaluateFollowup({ ...base, conversationStatus: 'human', contact: { optedOut: true } })).toMatchObject({
      reason: 'opted_out',
    });
  });

  it('flags throttle that floors a ceiling to zero', () => {
    const since = new Date('2026-12-01T00:00:00Z');
    const l = getRampLimits({ connectedSince: since, now: since, throttleFactor: 0.1 }); // 20*0.1=2, 4*0.1=0.4→0
    expect(l.maxMessagesPerMinute).toBe(0);
    expect(l.throttledToZero).toBe(true);
    expect(getRampLimits({ connectedSince: since, now: since }).throttledToZero).toBe(false);
    expect(getRampLimits({ connectedSince: null, now: since }).throttledToZero).toBe(false);
  });
});
