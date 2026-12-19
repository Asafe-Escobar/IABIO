import { describe, expect, it } from 'vitest';
import { MockDriver, type DriverSocket } from '@crm/whatsapp-provider';
import { processOutbound, type ContactState, type InstanceState, type OutboundDeps, type OutboundJob } from '../src/outbound.js';

const T = '11111111-1111-4111-8111-111111111111';
const I = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2026-12-18T15:00:00Z'); // 12:00 in São Paulo
const DAY = 86_400_000;

async function setup(over: { inst?: Partial<InstanceState>; contact?: Partial<ContactState>; minute?: number; sent?: boolean; last?: number } = {}) {
  const driver = new MockDriver();
  driver.onOpen = () => {};
  const sock: DriverSocket = await driver.open({ instanceId: I, auth: { readCreds: async () => 'x' } as never, browser: ['a', 'b', 'c'], events: { onConnection() {}, onMessages() {} } });
  const sleeps: number[] = [];
  const recorded: unknown[] = [];
  const ramp: string[] = [];
  let clock = NOW.getTime();
  const deps: OutboundDeps = {
    now: () => new Date(clock),
    random: () => 0.5,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    instance: async () => ({
      tenantId: T, status: 'CONNECTED', connectedSince: new Date(NOW.getTime() - 40 * DAY), throttleFactor: 1, sendingPausedUntil: null,
      hasRecentAlerts: false, dailyNewConversations: 0, timezone: 'America/Sao_Paulo', allowColdOutbound: false, ...over.inst,
    }),
    contact: async () => ({ exists: true, optedOut: false, consentContact: false, terminalStage: false, lastInboundAt: new Date(NOW.getTime() - 60_000), newConversation: true, ...over.contact }),
    socket: () => sock,
    replyTarget: (_i, jid) => ({
      jid,
      ...(over.last !== undefined ? { last: { key: { remoteJid: jid, id: 'IN1', fromMe: false }, at: over.last } } : {}),
    }),
    messagesThisMinute: async () => over.minute ?? 0,
    wasSent: async () => over.sent ?? false,
    recordSent: async (x) => void recorded.push(x),
    rampExceeded: async (id) => void ramp.push(id),
  };
  return { driver, deps, sleeps, recorded, ramp };
}

const job: OutboundJob = { tenantId: T, instanceId: I, toPhone: '+5511987654321', text: 'Oi! Posso te ajudar com o horário?', author: 'ai', messageId: 'm1' };

describe('OutboundQueue rules (AGENTS.md section 3)', () => {
  it('sends like a person: read receipt, >= 2 s after the lead, typing presence, then text', async () => {
    const s = await setup({ last: NOW.getTime() - 500 });
    const out = await processOutbound(job, s.deps);
    expect(out).toEqual({ action: 'sent', waMessageId: 'MOCK1' });
    expect(s.driver.calls.map((c) => c.op)).toEqual(['read', 'presence', 'presence', 'sendText']);
    expect(s.driver.calls[1]!.args[0]).toBe('composing');
    expect(s.driver.calls[3]!.args).toEqual(['5511987654321@s.whatsapp.net', job.text]);
    expect(s.sleeps[0]).toBe(1500); // waits until 2 s after the inbound message
    expect(s.sleeps[1]).toBeGreaterThanOrEqual(1500); // typing time clamp(len*40, 1.5 s, 6 s) + jitter
    expect(s.sleeps[1]).toBeLessThanOrEqual(7500);
    expect(s.recorded).toEqual([{ instanceId: I, dedupe: 'm1', newConversation: true, timezone: 'America/Sao_Paulo' }]);
  });

  it('never sends twice the same message', async () => {
    const s = await setup({ sent: true });
    expect(await processOutbound(job, s.deps)).toEqual({ action: 'skipped', reason: 'already_sent' });
    expect(s.driver.calls).toEqual([]);
  });

  it('blocks opted-out, terminal-stage, unknown and cold contacts, and URL shorteners', async () => {
    const cases: [Parameters<typeof setup>[0], string][] = [
      [{ contact: { optedOut: true } }, 'opted_out'],
      [{ contact: { terminalStage: true } }, 'terminal_stage'],
      [{ contact: { exists: false } }, 'unknown_contact'],
      [{ contact: { lastInboundAt: null } }, 'cold_outbound'],
      [{ contact: { lastInboundAt: null, consentContact: true } }, 'cold_outbound'],
    ];
    for (const [over, reason] of cases) {
      const s = await setup(over);
      expect(await processOutbound(job, s.deps), reason).toEqual({ action: 'blocked', reason });
      expect(s.driver.calls.filter((c) => c.op === 'sendText')).toEqual([]);
    }
    const s = await setup();
    expect(await processOutbound({ ...job, text: 'veja bit.ly/abc' }, s.deps)).toEqual({ action: 'blocked', reason: 'url_shortener' });
  });

  it('cold outbound only with tenant allowColdOutbound AND contact consent, inside 08–20h', async () => {
    const s = await setup({ inst: { allowColdOutbound: true }, contact: { lastInboundAt: null, consentContact: true } });
    expect((await processOutbound(job, s.deps)).action).toBe('sent');
    const night = await setup({ inst: { allowColdOutbound: true }, contact: { lastInboundAt: null, consentContact: true } });
    night.deps.now = () => new Date('2026-12-19T01:00:00Z'); // 22:00 local
    const out = await processOutbound(job, night.deps);
    expect(out).toMatchObject({ action: 'delay', reason: 'outside_hours' });
    expect((out as { until: Date }).until.toISOString()).toBe('2026-12-19T11:00:00.000Z'); // 08:00 local
  });

  it('a follow-up (lead silent for > 24 h) waits for 08:00–20:00; a reply does not', async () => {
    const night = new Date('2026-12-19T02:00:00Z'); // 23:00 local
    const reply = await setup({ contact: { lastInboundAt: new Date(night.getTime() - 60_000) } });
    reply.deps.now = () => night;
    expect((await processOutbound(job, reply.deps)).action).toBe('sent');
    const followup = await setup({ contact: { lastInboundAt: new Date(night.getTime() - 2 * DAY) } });
    followup.deps.now = () => night;
    expect(await processOutbound(job, followup.deps)).toMatchObject({ action: 'delay', reason: 'outside_hours' });
  });

  it('keeps the message queued while the instance is not connected or paused by the Number Guard', async () => {
    const s = await setup({ inst: { status: 'PAUSED' } });
    expect(await processOutbound(job, s.deps)).toMatchObject({ action: 'delay', reason: 'instance_paused' });
    const until = new Date(NOW.getTime() + 30 * 60_000);
    const p = await setup({ inst: { sendingPausedUntil: until } });
    expect(await processOutbound(job, p.deps)).toEqual({ action: 'delay', until, reason: 'sending_paused' });
  });

  it('ramp: per-minute and daily new-conversation ceilings keep messages in the queue (3.2)', async () => {
    const week1 = { connectedSince: new Date(NOW.getTime() - 2 * DAY) };
    const minute = await setup({ inst: week1, minute: 4 });
    const out = await processOutbound(job, minute.deps);
    expect(out).toMatchObject({ action: 'delay', reason: 'ramp_minute' });
    expect((out as { until: Date }).until.getTime()).toBeGreaterThanOrEqual(NOW.getTime() + 60_000 - (NOW.getTime() % 60_000));

    const daily = await setup({ inst: { ...week1, dailyNewConversations: 20 } });
    expect(await processOutbound(job, daily.deps)).toMatchObject({ action: 'delay', reason: 'ramp_daily' });
    expect(daily.ramp).toEqual([I]);
    // an ongoing conversation is not a new one
    const ongoing = await setup({ inst: { ...week1, dailyNewConversations: 20 }, contact: { newConversation: false } });
    expect((await processOutbound(job, ongoing.deps)).action).toBe('sent');

    const zero = await setup({ inst: { ...week1, throttleFactor: 0.1 } });
    expect(await processOutbound(job, zero.deps)).toMatchObject({ action: 'delay', reason: 'throttled_to_zero' });
  });

  it('refuses a job whose tenant does not own the instance', async () => {
    const s = await setup({ inst: { tenantId: '33333333-3333-4333-8333-333333333333' } });
    expect(await processOutbound(job, s.deps)).toEqual({ action: 'blocked', reason: 'unknown_instance' });
  });
});
