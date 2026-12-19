/**
 * Review tests (Lince) for the section 3 rules (commit 8992850): boundary values.
 * `it.fails` = open finding (passes while the bug exists). After the fix, change it to `it`.
 */
import { describe, expect, it } from 'vitest';
import {
  baseTypingMs,
  canSendMessage,
  canStartNewConversation,
  evaluateFollowup,
  getRampLimits,
  isAvailableForNewLeads,
  isInboundBurstSettled,
  isWithinAllowedHours,
  nextAllowedTime,
  pickInstanceForNewLead,
  planSend,
  typingDelayMs,
} from '../src/index.js';

// São Paulo is UTC-3 (no DST since 2019).
const sp = (iso: string) => new Date(`${iso}-03:00`);
const H = 3_600_000;
const D = 24 * H;

describe('allowed hours 08:00–20:00 in the tenant timezone (§3.1.3)', () => {
  it.each([
    ['2026-12-18T07:59:59', false],
    ['2026-12-18T08:00:00', true],
    ['2026-12-18T19:59:59', true],
    ['2026-12-18T20:00:00', false],
    ['2026-12-18T23:30:00', false],
    ['2026-12-19T00:00:00', false],
  ])('%s São Paulo → %s', (local, expected) => {
    expect(isWithinAllowedHours(sp(local), 'America/Sao_Paulo')).toBe(expected);
  });

  it('same instant differs by tenant timezone (Manaus is UTC-4)', () => {
    const at = sp('2026-12-18T08:30:00'); // 07:30 in Manaus
    expect(isWithinAllowedHours(at, 'America/Sao_Paulo')).toBe(true);
    expect(isWithinAllowedHours(at, 'America/Manaus')).toBe(false);
  });

  it('nextAllowedTime from 20:00 is next day 08:00; from 03:00 is same day 08:00', () => {
    expect(nextAllowedTime(sp('2026-12-18T20:00:00'), 'America/Sao_Paulo').toISOString()).toBe(sp('2026-12-19T08:00:00').toISOString());
    expect(nextAllowedTime(sp('2026-12-18T03:00:00'), 'America/Sao_Paulo').toISOString()).toBe(sp('2026-12-18T08:00:00').toISOString());
  });

  it('invalid timezone throws instead of silently using server time', () => {
    expect(() => isWithinAllowedHours(new Date(), 'Mars/Olympus')).toThrow();
  });
});

describe('ramp (§3.2)', () => {
  const start = new Date('2026-01-01T00:00:00Z');
  const at = (days: number, extraMs = 0) => new Date(start.getTime() + days * D + extraMs);
  it.each([
    [0, 20, 4],
    [6.99, 20, 4],
    [7, 40, 6],
    [13.99, 40, 6],
    [14, 80, 8],
    [29.99, 80, 8],
    [30, 150, 10],
  ])('day %s → %s conv/day, %s msg/min', (days, conv, mpm) => {
    const l = getRampLimits({ connectedSince: start, now: at(days) });
    expect(l.maxNewConversationsPerDay).toBe(conv);
    expect(l.maxMessagesPerMinute).toBe(mpm);
  });

  it('after 1 month WITH alerts stays at 80/8', () => {
    const l = getRampLimits({ connectedSince: start, now: at(60), hasRecentAlerts: true });
    expect(l.maxNewConversationsPerDay).toBe(80);
  });

  it('clock skew (connected_since in the future) stays in week 1', () => {
    const l = getRampLimits({ connectedSince: at(1), now: start });
    expect(l.maxNewConversationsPerDay).toBe(20);
  });

  it('hard ceilings are exclusive: the 20th conversation is the last one in week 1', () => {
    const l = getRampLimits({ connectedSince: start, now: at(0) });
    expect(canStartNewConversation(19, l)).toBe(true);
    expect(canStartNewConversation(20, l)).toBe(false);
    expect(canSendMessage(3, l)).toBe(true);
    expect(canSendMessage(4, l)).toBe(false);
  });

  it('60% routing: week 1 receives new leads up to 12 (=60% of 20), never above', () => {
    const l = getRampLimits({ connectedSince: start, now: at(0) });
    expect(isAvailableForNewLeads(11, l)).toBe(true);
    expect(isAvailableForNewLeads(12, l)).toBe(false);
  });

  it('throttle 0.5 halves the ceilings (Number Guard)', () => {
    const l = getRampLimits({ connectedSince: start, now: at(30), throttleFactor: 0.5 });
    expect(l.maxNewConversationsPerDay).toBe(75);
    expect(l.maxMessagesPerMinute).toBe(5);
    expect(l.routingNewConversationsPerDay).toBe(45);
  });

  it('router returns null when every number is at 60% and never picks a disconnected one', () => {
    const l = getRampLimits({ connectedSince: start, now: at(0) });
    const off = getRampLimits({ connectedSince: null, now: at(0) });
    expect(pickInstanceForNewLead([{ id: 'a', limits: l, newConversationsToday: 12 }, { id: 'b', limits: off, newConversationsToday: 0 }])).toBeNull();
  });
});

describe('typing / timing (§3.3)', () => {
  it('clamp(len*40, 1500, 6000) with emoji counted as one char', () => {
    expect(baseTypingMs('')).toBe(1500);
    expect(baseTypingMs('a'.repeat(100))).toBe(4000);
    expect(baseTypingMs('a'.repeat(1000))).toBe(6000);
    expect(baseTypingMs('👍'.repeat(50))).toBe(2000);
  });

  it('jitter stays in [0, 1500)', () => {
    expect(typingDelayMs('x', () => 0)).toBe(1500);
    expect(typingDelayMs('x', () => 0.9999999)).toBeLessThan(3000);
    expect(typingDelayMs('x', () => 5)).toBeLessThan(3000); // bad RNG is clamped
  });

  it('never < 2 s after the inbound even with minimal typing', () => {
    const inboundAt = new Date('2026-12-18T12:00:00Z');
    const plan = planSend({ text: '', inboundAt, now: inboundAt, random: () => 0 });
    expect(plan.sendAt.getTime() - inboundAt.getTime()).toBeGreaterThanOrEqual(2000);
  });

  it('8 s debounce boundary', () => {
    const last = new Date('2026-12-18T12:00:00Z');
    expect(isInboundBurstSettled(last, new Date(last.getTime() + 7999))).toBe(false);
    expect(isInboundBurstSettled(last, new Date(last.getTime() + 8000))).toBe(true);
  });
});

describe('follow-up policy (§3.1.3)', () => {
  const base = {
    dueAt: sp('2026-12-18T10:00:00'),
    contact: { optedOut: false },
    instance: { followupsPaused: false },
    leadInboundCount: 1,
    otherFollowupTimes: [] as Date[],
    timezone: 'America/Sao_Paulo',
  };

  it('3rd follow-up 71h59m after the 1st is blocked; 72h after is allowed', () => {
    const first = sp('2026-12-15T10:00:00');
    const second = sp('2026-12-16T10:00:00');
    const blocked = evaluateFollowup({ ...base, dueAt: new Date(first.getTime() + 72 * H - 60_000), otherFollowupTimes: [first, second] });
    expect(blocked).toMatchObject({ allowed: false, reason: 'max_attempts_reached' });
    const ok = evaluateFollowup({ ...base, dueAt: new Date(first.getTime() + 72 * H), otherFollowupTimes: [first, second] });
    expect(ok.allowed).toBe(true);
  });

  it('a new follow-up BEFORE two already pending ones is also blocked', () => {
    const r = evaluateFollowup({
      ...base,
      dueAt: sp('2026-12-18T10:00:00'),
      otherFollowupTimes: [sp('2026-12-18T12:00:00'), sp('2026-12-19T12:00:00')],
    });
    expect(r).toMatchObject({ allowed: false, reason: 'max_attempts_reached' });
  });

  it('outside hours suggests a time that is itself inside the window', () => {
    const r = evaluateFollowup({ ...base, dueAt: sp('2026-12-18T21:00:00') });
    expect(r.allowed).toBe(false);
    if (!r.allowed) {
      expect(r.reason).toBe('outside_allowed_hours');
      expect(isWithinAllowedHours(r.nextAllowedAt!, 'America/Sao_Paulo')).toBe(true);
    }
  });

  // [m] Finding: after handoff the AI must stay silent (§9); an AI follow-up scheduled earlier
  // is still allowed when the conversation is with a human. Policy has no input for it.
  it.fails('blocks AI follow-ups when the conversation is owned by a human', () => {
    const r = evaluateFollowup({ ...base, conversationStatus: 'human' } as Parameters<typeof evaluateFollowup>[0]);
    expect(r.allowed).toBe(false);
  });
});
