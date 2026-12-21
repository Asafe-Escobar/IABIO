import { hashPhoneForAudit } from '@crm/shared';
import { accessLogs, and, contacts, dataSubjectRequests, eq, leadTouches, messages, outboxEvents, sql, tenants } from '@crm/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMemoryPublisher, type JobPublisher } from '../src/lib/queue.js';
import { OUTBOX_MAX_ATTEMPTS, createOutboxRelay } from '../src/lib/outbox.js';
import { recordInbound, sendHumanMessage } from '../src/services/conversations.js';
import { enqueueReplies } from '../src/services/agent.js';
import { createHandoff, acceptHandoff } from '../src/services/handoffs.js';
import { ingestLead } from '../src/services/leads.js';
import { changeStage } from '../src/services/opportunities.js';
import type { ServiceCtx } from '../src/services/context.js';
import { createTestEnv, type TestEnv, type TestUser } from './helpers/app.js';
import { enableAi } from './helpers/ai.js';

let env: TestEnv;
let agent: TestUser;
const instanceId = '00000000-0000-4000-8000-0000000000dd';
let seq = 0;
const phone = () => `+55219${String(70000000 + ++seq).padStart(8, '0')}`;

const silentLog = { warn: () => {}, error: () => {}, info: () => {} } as never;

/** A publisher that is down until `up = true`. */
function flakyPublisher() {
  const inner = createMemoryPublisher();
  const state = { up: false };
  const pub: JobPublisher & { jobs: typeof inner.jobs } = {
    jobs: inner.jobs,
    publish: async (...args) => {
      if (!state.up) throw new Error('redis down');
      return inner.publish(...args);
    },
    ping: async () => state.up,
    close: async () => {},
  };
  return { pub, state };
}

/** Service context whose queue is down; the relay retries later. */
function downCtx() {
  const { pub, state } = flakyPublisher();
  const relay = createOutboxRelay({ db: env.db, publisher: pub, log: silentLog, intervalMs: 0, backoffBaseSeconds: 0 });
  const ctx: ServiceCtx = { ...env.ctx, publisher: pub, outbox: relay };
  return { ctx, relay, pub, state };
}

const inbound = (from: string, id: string, extra: Record<string, unknown> = {}) => ({
  instanceId: 'inst',
  messageId: id,
  fromPhone: from,
  timestamp: new Date().toISOString(),
  type: 'text' as const,
  text: 'Olá',
  raw: {},
  ...extra,
});

beforeAll(async () => {
  env = await createTestEnv();
  agent = await env.user('agent');
  await env.db.execute(sql`insert into whatsapp_instances (id, tenant_id, status) values (${instanceId}, ${env.tenantId}, 'CONNECTED')`);
});
afterAll(() => env.close());

describe('transactional outbox', () => {
  it('stage change commits even with Redis down; the relay publishes it later, once', async () => {
    const lead = await ingestLead(env.ctx, { tenantId: env.tenantId, phone: phone(), attribution: { source: 'organic' } });
    const { ctx, relay, pub, state } = downCtx();

    const opp = await changeStage(ctx, env.tenantId, lead.opportunity.id, { stage: 'QUALIFIED' }, { type: 'ai' });
    expect(opp.stage).toBe('QUALIFIED');
    const [row] = await env.db.select().from(outboxEvents).where(sql`${outboxEvents.payload}->>'opportunityId' = ${opp.id}`);
    expect(row).toMatchObject({ queue: 'conversions', name: 'opportunity.stage_changed', publishedAt: null, attempts: 1 });
    expect(row?.lastError).toContain('redis down');
    expect(pub.jobs).toHaveLength(0);

    state.up = true;
    await relay.drain();
    await relay.drain();
    expect(pub.jobs.filter((j) => (j.data as { opportunityId: string }).opportunityId === opp.id)).toHaveLength(1);
    const [after] = await env.db.select().from(outboxEvents).where(eq(outboxEvents.id, row!.id));
    expect(after?.publishedAt).toBeInstanceOf(Date);
  });

  it('a rolled-back change leaves no event behind', async () => {
    const lead = await ingestLead(env.ctx, { tenantId: env.tenantId, phone: phone(), attribution: { source: 'organic' } });
    const before = (await env.db.select({ n: sql<number>`count(*)::int` }).from(outboxEvents))[0]?.n;
    await expect(changeStage(env.ctx, env.tenantId, lead.opportunity.id, { stage: 'LOST' }, { type: 'ai' })).rejects.toThrow();
    const after = (await env.db.select({ n: sql<number>`count(*)::int` }).from(outboxEvents))[0]?.n;
    expect(after).toBe(before);
  });

  it('accepting a handoff publishes stage_changed → WITH_HUMAN for the conversions worker', async () => {
    const r = await recordInbound(env.ctx, env.tenantId, inbound(phone(), `h-${seq}`), instanceId);
    const { handoff } = await createHandoff(env.ctx, env.tenantId, { opportunityId: r.opportunityId, conversationId: r.conversationId, reason: 'lead_requested_human', summary: 'quer humano' });
    expect(env.jobs.some((j) => j.name === 'handoff.created' && j.opts.jobId === handoff.id)).toBe(true);
    await acceptHandoff(env.ctx, env.tenantId, handoff.id, { id: agent.id, role: 'agent' });
    const job = env.jobs.find((j) => j.name === 'opportunity.stage_changed' && (j.data as { opportunityId: string }).opportunityId === r.opportunityId);
    expect(job?.data).toMatchObject({ from: 'NEW', to: 'WITH_HUMAN', changedBy: { type: 'human', userId: agent.id } });
  });

  it('gateway down: message stays queued in the outbox and is sent later; a 409 marks it blocked', async () => {
    const r = await recordInbound(env.ctx, env.tenantId, inbound(phone(), `m-${seq}`), instanceId);
    await env.app.inject({ method: 'PATCH', url: `/v1/conversations/${r.conversationId}/status`, headers: agent.auth, payload: { status: 'human' } });
    const { sendHumanMessage } = await import('../src/services/conversations.js');
    const actor = { type: 'human' as const, userId: agent.id, role: 'agent' as const };
    env.gateway.down = true;
    const msg = await sendHumanMessage(env.ctx, env.tenantId, r.conversationId, actor, 'Oi!');
    expect(msg.deliveryStatus).toBe('queued');
    expect(env.gateway.sent.some((x) => x.crmMessageId === msg.id)).toBe(false);
    env.gateway.down = false;
    const { gatewayRoutingPublisher } = await import('../src/gateway/relay.js');
    const relay = createOutboxRelay({ db: env.db, publisher: gatewayRoutingPublisher(createMemoryPublisher(), env.gateway, { blocked: async () => {}, deferred: async () => {} }), log: env.app.log, intervalMs: 0, backoffBaseSeconds: 0 });
    while ((await relay.drain()) > 0 && !env.gateway.sent.some((x) => x.crmMessageId === msg.id));
    expect(env.gateway.sent.find((x) => x.crmMessageId === msg.id)).toMatchObject({ kind: 'human', text: 'Oi!', instanceId });

    // temporary refusal: stays queued, retried at retryAt without counting an attempt
    const retryAt = new Date(Date.now() + 3_600_000).toISOString();
    env.gateway.nextSend = () => ({ ok: false, reason: 'outside_hours', retryAt });
    const late = await sendHumanMessage(env.ctx, env.tenantId, r.conversationId, actor, 'Ainda aí?');
    const [waiting] = await env.db.select().from(messages).where(eq(messages.id, late.id));
    expect(waiting).toMatchObject({ deliveryStatus: 'queued', raw: { gatewayRejection: { reason: 'outside_hours', retryAt } } });
    const [ev] = await env.db.select().from(outboxEvents).where(eq(outboxEvents.jobId, late.id));
    expect(ev).toMatchObject({ publishedAt: null, attempts: 0, payload: { notBefore: retryAt } });
    const sentBefore = env.gateway.sent.length;
    await relay.drain(); // not due yet
    expect(env.gateway.sent.length).toBe(sentBefore);
    await env.db.execute(sql`update outbox_events set payload = jsonb_set(payload, '{notBefore}', to_jsonb((now() - interval '1 minute')::text)) where id = ${ev!.id}`);
    await relay.drain();
    expect(env.gateway.sent.at(-1)).toMatchObject({ crmMessageId: late.id });

    // final refusal: blocked, not retried, panel told
    env.gateway.nextSend = () => ({ ok: false, reason: 'link_in_first_reply' });
    const bad = await sendHumanMessage(env.ctx, env.tenantId, r.conversationId, actor, 'veja http://x.y');
    const [blocked] = await env.db.select().from(messages).where(eq(messages.id, bad.id));
    expect(blocked).toMatchObject({ deliveryStatus: 'blocked', raw: { gatewayRejection: { reason: 'link_in_first_reply' } } });
    const [ev2] = await env.db.select().from(outboxEvents).where(eq(outboxEvents.jobId, bad.id));
    expect(ev2?.publishedAt).toBeInstanceOf(Date);
    expect(env.emitted.some((e) => e.event === 'message.updated' && (e.payload as { id: string }).id === bad.id)).toBe(true);
  });
});

describe('gateway relay re-check (anti-ban)', () => {
  const actor = { type: 'human' as const, userId: '00000000-0000-4000-8000-000000000000', role: 'agent' as const };
  const statusOf = async (id: string) => (await env.db.select().from(messages).where(eq(messages.id, id)))[0];
  /** A failed attempt puts the row in backoff; reset it so the relay picks the row now. */
  const dueNow = () => env.db.execute(sql`update outbox_events set attempts = 0 where published_at is null`);
  /** AI on for the test, then fully off again (the onboarding trigger requires a submission). */
  const aiOn = () => enableAi(env);
  const aiOff = async () => {
    await env.db.update(tenants).set({ aiEnabled: false }).where(eq(tenants.id, env.tenantId));
  };

  it('a queued send is blocked when the lead opts out before the relay retries it', async () => {
    const p = phone();
    const r = await recordInbound(env.ctx, env.tenantId, inbound(p, `rv1-${seq}`), instanceId);
    await env.app.inject({ method: 'PATCH', url: `/v1/conversations/${r.conversationId}/status`, headers: agent.auth, payload: { status: 'human' } });
    env.gateway.down = true;
    const msg = await sendHumanMessage(env.ctx, env.tenantId, r.conversationId, { ...actor, userId: agent.id }, 'Oi!');
    expect(msg.deliveryStatus).toBe('queued');

    const opt = await recordInbound(env.ctx, env.tenantId, inbound(p, `rv1-opt-${seq}`, { text: 'parar' }), instanceId);
    expect(opt.optedOut).toBe(true);

    env.gateway.down = false;
    await dueNow();
    await env.app.outbox.drain();
    expect(await statusOf(msg.id)).toMatchObject({ deliveryStatus: 'blocked', raw: { gatewayRejection: { reason: 'opted_out' } } });
    expect(env.gateway.sent.some((x) => x.crmMessageId === msg.id)).toBe(false);
    expect(env.gateway.optOuts.some((o) => o.phone === p)).toBe(true);
  });

  it('an AI reply that was waiting is not sent after a human takes over the conversation', async () => {
    await aiOn();
    try {
      const r = await recordInbound(env.ctx, env.tenantId, inbound(phone(), `rv2-${seq}`), instanceId);
      env.gateway.down = true;
      const out = await enqueueReplies(env.ctx, env.tenantId, r.conversationId, { messages: ['Olá! Tudo bem?'], dedupeKey: `rv2-${seq}` });
      expect((await statusOf(out.messageIds[0]!))?.deliveryStatus).toBe('queued');

      await env.app.inject({ method: 'PATCH', url: `/v1/conversations/${r.conversationId}/status`, headers: agent.auth, payload: { status: 'human' } });
      env.gateway.down = false;
      await dueNow();
      await env.app.outbox.drain();
      expect(await statusOf(out.messageIds[0]!)).toMatchObject({ deliveryStatus: 'blocked', raw: { gatewayRejection: { reason: 'conversation_not_ai' } } });
      expect(env.gateway.sent.some((x) => x.crmMessageId === out.messageIds[0])).toBe(false);
    } finally {
      await aiOff();
    }
  });

  it('a suspended institution does not send queued messages', async () => {
    const r = await recordInbound(env.ctx, env.tenantId, inbound(phone(), `rv3-${seq}`), instanceId);
    await env.app.inject({ method: 'PATCH', url: `/v1/conversations/${r.conversationId}/status`, headers: agent.auth, payload: { status: 'human' } });
    env.gateway.down = true;
    const msg = await sendHumanMessage(env.ctx, env.tenantId, r.conversationId, { ...actor, userId: agent.id }, 'Oi!');
    await env.db.update(tenants).set({ status: 'suspended', suspendedAt: sql`now()`, suspendedReason: 'teste' }).where(eq(tenants.id, env.tenantId));
    try {
      env.gateway.down = false;
      await dueNow();
      await env.app.outbox.drain();
      expect(await statusOf(msg.id)).toMatchObject({ deliveryStatus: 'blocked', raw: { gatewayRejection: { reason: 'tenant_suspended' } } });
      expect(env.gateway.sent.some((x) => x.crmMessageId === msg.id)).toBe(false);
    } finally {
      await env.db.update(tenants).set({ status: 'active', suspendedAt: null, suspendedReason: null }).where(eq(tenants.id, env.tenantId));
    }
  });

  it('the request handed to the gateway carries the live contact state, not the queued snapshot', async () => {
    await aiOn();
    try {
      const p = phone();
      const r = await recordInbound(env.ctx, env.tenantId, inbound(p, `rv4-${seq}`), instanceId);
      env.gateway.down = true;
      const out = await enqueueReplies(env.ctx, env.tenantId, r.conversationId, { messages: ['Oi!'], dedupeKey: `rv4-${seq}` });
      // A newer inbound arrived after the reply was queued (new consent/inbound facts).
      await recordInbound(env.ctx, env.tenantId, inbound(p, `rv4-b-${seq}`, { text: 'Oi de novo' }), instanceId);
      env.gateway.down = false;
      await dueNow();
      await env.app.outbox.drain();
      const sent = env.gateway.sent.find((x) => x.crmMessageId === out.messageIds[0]);
      expect(sent?.contact).toEqual({ optedOut: false, consentContact: false, hasReplied: true });
    } finally {
      await aiOff();
    }
  });

  it('a gateway opt-out refusal is mirrored in the CRM contact', async () => {
    const p = phone();
    const r = await recordInbound(env.ctx, env.tenantId, inbound(p, `rv5-${seq}`), instanceId);
    await env.app.inject({ method: 'PATCH', url: `/v1/conversations/${r.conversationId}/status`, headers: agent.auth, payload: { status: 'human' } });
    env.gateway.nextSend = () => ({ ok: false, reason: 'opted_out' });
    const msg = await sendHumanMessage(env.ctx, env.tenantId, r.conversationId, { ...actor, userId: agent.id }, 'Oi!');
    expect(await statusOf(msg.id)).toMatchObject({ deliveryStatus: 'blocked', raw: { gatewayRejection: { reason: 'opted_out' } } });
    const [contact] = await env.db.select({ optedOut: contacts.optedOut }).from(contacts).where(eq(contacts.id, r.contactId));
    expect(contact?.optedOut).toBe(true);
  });

  it('a suspended institution does not wake the agent-worker for a new inbound message', async () => {
    await aiOn();
    await env.db.update(tenants).set({ status: 'suspended', suspendedAt: sql`now()`, suspendedReason: 'teste' }).where(eq(tenants.id, env.tenantId));
    try {
      const r = await recordInbound(env.ctx, env.tenantId, inbound(phone(), `rv6-${seq}`), instanceId);
      expect(env.jobs.some((j) => j.name === 'message.received' && (j.data as { conversationId?: string }).conversationId === r.conversationId)).toBe(false);
    } finally {
      await env.db.update(tenants).set({ status: 'active', suspendedAt: null, suspendedReason: null }).where(eq(tenants.id, env.tenantId));
      await aiOff();
    }
  });
});

describe('outbox backoff and dead events', () => {
  it('a failed row waits its backoff; after max attempts it is dead and left out', async () => {
    const { pub, state } = flakyPublisher();
    const slow = createOutboxRelay({ db: env.db, publisher: pub, log: silentLog, intervalMs: 0, backoffBaseSeconds: 3600 });
    const [row] = await env.db.insert(outboxEvents).values({ tenantId: env.tenantId, queue: 'q-backoff', name: 'x', payload: {} }).returning();
    await slow.flush([row!.id]);
    state.up = true;
    await slow.flush([row!.id]); // still in backoff
    expect(pub.jobs.some((j) => j.queue === 'q-backoff')).toBe(false);

    const fast = createOutboxRelay({ db: env.db, publisher: pub, log: silentLog, intervalMs: 0, backoffBaseSeconds: 0 });
    const [dead] = await env.db.insert(outboxEvents).values({ tenantId: env.tenantId, queue: 'q-dead', name: 'x', payload: {}, attempts: OUTBOX_MAX_ATTEMPTS }).returning();
    await fast.flush([dead!.id]);
    expect(pub.jobs.some((j) => j.queue === 'q-dead')).toBe(false);
    await fast.flush([row!.id]);
    expect(pub.jobs.some((j) => j.queue === 'q-backoff')).toBe(true);
  });
});

describe('outbox relay resilience', () => {
  it('survives database connection drops, backs off between attempts and resumes publishing', async () => {
    const pub = createMemoryPublisher();
    const [row] = await env.db.insert(outboxEvents).values({ tenantId: env.tenantId, queue: 'q-drop', name: 'x', payload: { ok: true } }).returning();
    expect(row).toBeDefined();
    let failuresLeft = 2;
    const attempts: number[] = [];
    // Wraps the database so the relay's transaction throws a dropped-connection error twice.
    const db = new Proxy(env.db, {
      get(target, prop, receiver) {
        if (prop === 'transaction') {
          return async (fn: (tx: unknown) => unknown) => {
            attempts.push(Date.now());
            if (failuresLeft > 0) {
              failuresLeft--;
              throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
            }
            return (target.transaction as unknown as (cb: (tx: unknown) => unknown) => Promise<unknown>)(fn);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    const errors: unknown[] = [];
    const log = { warn: () => {}, error: (obj: unknown) => void errors.push(obj), info: () => {} } as never;
    const relay = createOutboxRelay({ db, publisher: pub, log, intervalMs: 20, maxBackoffMs: 80, backoffBaseSeconds: 0 });
    relay.start();
    try {
      const deadline = Date.now() + 3000;
      while (!pub.jobs.some((j) => j.queue === 'q-drop') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    } finally {
      await relay.stop();
    }
    expect(pub.jobs.filter((j) => j.queue === 'q-drop')).toHaveLength(1);
    expect(errors).toHaveLength(2);
    expect(attempts.length).toBeGreaterThanOrEqual(3);
    // The relay keeps running after each failure: retry delays double (20 ms → 40 ms → 80 ms).
    expect(attempts[1]! - attempts[0]!).toBeGreaterThanOrEqual(15);
    expect(attempts[2]! - attempts[1]!).toBeGreaterThanOrEqual(30);
  });
});

describe('lead_touches', () => {
  const google = (leadId: string, p: string) => ({
    tenantId: env.tenantId,
    phone: p,
    attribution: { source: 'google_leadform' as const, externalLeadId: leadId, campaignId: 'c9', raw: { lead_id: leadId } },
  });

  it('second lead on an open opportunity becomes a touch; attribution untouched; redelivery is a duplicate', async () => {
    const p = phone();
    const first = await ingestLead(env.ctx, google('GT-1', p));
    const second = await ingestLead(env.ctx, google('GT-2', p));
    expect(second.opportunity.id).toBe(first.opportunity.id);
    expect(second.attribution?.externalLeadId).toBe('GT-1');
    expect(second.touch).toMatchObject({ source: 'google_leadform', externalLeadId: 'GT-2', contactId: first.contact.id });
    expect(second.touch?.raw).toMatchObject({ campaignId: 'c9' });

    const again = await ingestLead(env.ctx, google('GT-2', p));
    expect(again.duplicate).toBe(true);
    expect(again.touch?.id).toBe(second.touch?.id);
    const rows = await env.db.select().from(leadTouches).where(eq(leadTouches.opportunityId, first.opportunity.id));
    expect(rows).toHaveLength(1);

    const detail = (await env.app.inject({ url: `/v1/opportunities/${first.opportunity.id}`, headers: env.admin.auth })).json();
    expect(detail.touches).toEqual([expect.objectContaining({ source: 'google_leadform', externalLeadId: 'GT-2' })]);
    expect(detail.touches[0]).not.toHaveProperty('raw');
  });

  it('organic messages never create touches; a new ad click does, once even if redelivered', async () => {
    const p = phone();
    const r = await recordInbound(env.ctx, env.tenantId, inbound(p, `o-${seq}`), instanceId);
    await recordInbound(env.ctx, env.tenantId, inbound(p, `o2-${seq}`), instanceId);
    const ad = inbound(p, `ad-${seq}`, { adContext: { ctwaClid: 'clid-2', sourceId: 'ad-2' } });
    await recordInbound(env.ctx, env.tenantId, ad, instanceId);
    await recordInbound(env.ctx, env.tenantId, ad, instanceId);
    const rows = await env.db.select().from(leadTouches).where(eq(leadTouches.opportunityId, r.opportunityId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: 'meta_ctwa', raw: expect.objectContaining({ ctwaClid: 'clid-2' }) });
  });
});

describe('message.received for the agent-worker', () => {
  const received = (waId: string) => env.jobs.filter((j) => j.name === 'message.received' && (j.data as { message: { messageId: string } }).message.messageId === waId);

  it('AI switched off (no onboarding form): no message.received', async () => {
    await recordInbound(env.ctx, env.tenantId, { instanceId: 'i', messageId: 'off-1', fromPhone: phone(), timestamp: new Date().toISOString(), type: 'text', text: 'oi', raw: {} }, instanceId);
    expect(received('off-1')).toHaveLength(0);
  });

  it('new message of an AI conversation → one job (deduped by wa id), no gateway raw', async () => {
    await enableAi(env);
    const p = phone();
    const m = inbound(p, `mr-${seq}`, { raw: { pushName: 'Maria' } });
    const r = await recordInbound(env.ctx, env.tenantId, m, instanceId);
    await recordInbound(env.ctx, env.tenantId, m, instanceId);
    const jobs = received(m.messageId);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ queue: 'inbound-messages', data: { tenantId: env.tenantId, contactId: r.contactId, conversationId: r.conversationId, message: { text: 'Olá', fromPhone: p } } });
    expect(JSON.stringify(jobs[0]!.data)).not.toContain('pushName');
  });

  it('nothing for a conversation with a human or an opted-out lead', async () => {
    const p = phone();
    const r = await recordInbound(env.ctx, env.tenantId, inbound(p, `mh-${seq}`), instanceId);
    await env.app.inject({ method: 'PATCH', url: `/v1/conversations/${r.conversationId}/status`, headers: agent.auth, payload: { status: 'human' } });
    const human = inbound(p, `mh2-${seq}`);
    await recordInbound(env.ctx, env.tenantId, human, instanceId);
    expect(received(human.messageId)).toHaveLength(0);

    const stop = inbound(phone(), `mo-${seq}`, { text: 'parar' });
    const o = await recordInbound(env.ctx, env.tenantId, stop, instanceId);
    expect(o.optedOut).toBe(true);
    expect(received(stop.messageId)).toHaveLength(0);
  });
});

describe('inbound dedupe by wa_message_id', () => {
  it('redelivery after the conversation was closed returns the stored message', async () => {
    const p = phone();
    const r = await recordInbound(env.ctx, env.tenantId, inbound(p, `d-${seq}`), instanceId);
    await env.app.inject({ method: 'PATCH', url: `/v1/conversations/${r.conversationId}/status`, headers: env.admin.auth, payload: { status: 'closed' } });
    const again = await recordInbound(env.ctx, env.tenantId, inbound(p, `d-${seq}`), instanceId);
    expect(again).toMatchObject({ created: false, messageId: r.messageId, conversationId: r.conversationId, opportunityId: r.opportunityId });
    const rows = await env.db.select().from(messages).where(and(eq(messages.tenantId, env.tenantId), eq(messages.waMessageId, `d-${seq}`)));
    expect(rows).toHaveLength(1);
  });

  it('concurrent deliveries of one message store it once', async () => {
    const m = inbound(phone(), `c-${++seq}`);
    const out = await Promise.all([recordInbound(env.ctx, env.tenantId, m, instanceId), recordInbound(env.ctx, env.tenantId, m, instanceId)]);
    expect(new Set(out.map((o) => o.messageId)).size).toBe(1);
    expect(out.filter((o) => o.created)).toHaveLength(1);
  });
});

describe('access_logs (LGPD §11)', () => {
  const logsOf = (resourceId: string) =>
    env.db.select().from(accessLogs).where(and(eq(accessLogs.tenantId, env.tenantId), eq(accessLogs.resourceId, resourceId))).orderBy(accessLogs.createdAt);

  it('records view, takeover, send_message and delete with user, ip and user agent', async () => {
    const p = phone();
    const r = await recordInbound(env.ctx, env.tenantId, inbound(p, `a-${seq}`), instanceId);
    const headers = { ...agent.auth, 'user-agent': 'painel-test' };
    await env.app.inject({ url: `/v1/conversations/${r.conversationId}`, headers });
    await env.app.inject({ url: `/v1/conversations/${r.conversationId}/messages`, headers });
    await env.app.inject({ method: 'PATCH', url: `/v1/conversations/${r.conversationId}/status`, headers, payload: { status: 'human' } });
    const sent = await env.app.inject({ method: 'POST', url: `/v1/conversations/${r.conversationId}/messages`, headers, payload: { text: 'Olá!' } });
    expect(sent.statusCode).toBe(202);

    const conv = await logsOf(r.conversationId);
    expect(conv.map((l) => l.action)).toEqual(['view', 'view', 'takeover', 'send_message']);
    expect(conv.every((l) => l.userId === agent.id && l.resourceType === 'conversation' && l.userAgent === 'painel-test' && !!l.ip)).toBe(true);

    await env.app.inject({ url: `/v1/contacts/${r.contactId}`, headers: env.admin.auth });
    expect((await env.app.inject({ method: 'DELETE', url: `/v1/contacts/${r.contactId}`, headers: env.admin.auth })).statusCode).toBe(204);
    // the trail survives the erasure it records
    expect((await logsOf(r.contactId)).map((l) => [l.action, l.resourceType, l.userId])).toEqual([
      ['view', 'contact', env.admin.id],
      ['delete', 'contact', env.admin.id],
    ]);
    // erasure recorded with the peppered phone hash only
    const [dsr] = await env.db.select().from(dataSubjectRequests).where(eq(dataSubjectRequests.contactId, r.contactId));
    expect(dsr).toMatchObject({ requestType: 'erasure', status: 'completed', requestedByUserId: env.admin.id, phoneHash: hashPhoneForAudit(p, env.ctx.piiHashPepper) });
    expect(JSON.stringify(dsr)).not.toContain(p);
  });

  it('a 404 for another tenant writes nothing', async () => {
    const other = await env.user('admin', { tenantId: await env.newTenant('al-other') });
    const r = await recordInbound(env.ctx, env.tenantId, inbound(phone(), `x-${seq}`), instanceId);
    expect((await env.app.inject({ url: `/v1/conversations/${r.conversationId}`, headers: other.auth })).statusCode).toBe(404);
    expect(await logsOf(r.conversationId)).toHaveLength(0);
  });
});
