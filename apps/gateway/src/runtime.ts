/** Wires the OutboundQueue/inbound delivery to Postgres + Redis (BullMQ). */
import {
  and,
  contacts,
  conversations,
  desc,
  eq,
  gt,
  inArray,
  instanceHealthEvents,
  messages,
  opportunities,
  sql,
  tenants,
  whatsappInstances,
  type Database,
} from '@crm/db';
import { getLocalParts, outboundQueueName, type AgentConfig, type Logger } from '@crm/shared';
import type { NormalizedInbound } from '@crm/whatsapp-provider';
import { DelayedError, Queue, Worker, type Job } from 'bullmq';
import type { Redis } from 'ioredis';
import type { InternalApi } from './api-client.js';
import type { InstanceManager } from './instance-manager.js';
import { processOutbound, type ContactState, type InstanceState, type OutboundDeps, type OutboundJob } from './outbound.js';

/** Jobs carry phone numbers and text: keep them in Redis only briefly (LGPD, docs/contracts.md). */
export const RETENTION = { removeOnComplete: { age: 3600, count: 1000 }, removeOnFail: { age: 24 * 3600 } } as const;
export const INBOUND_QUEUE = 'gateway-inbound';
const ALERT_LOOKBACK_DAYS = 30;

const localDate = (now: Date, tz: string) => {
  const p = getLocalParts(now, tz);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
};

export function dbOutboundDeps(db: Database, redis: Redis, manager: InstanceManager): OutboundDeps {
  const minuteKey = (id: string, now = Date.now()) => `gw:rate:${id}:${Math.floor(now / 60_000)}`;
  return {
    now: () => new Date(),
    random: Math.random,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    async instance(instanceId): Promise<InstanceState | null> {
      const [row] = await db
        .select({ i: whatsappInstances, timezone: tenants.timezone, agentConfig: tenants.agentConfig })
        .from(whatsappInstances)
        .innerJoin(tenants, eq(tenants.id, whatsappInstances.tenantId))
        .where(eq(whatsappInstances.id, instanceId));
      if (!row) return null;
      const since = new Date(Date.now() - ALERT_LOOKBACK_DAYS * 86_400_000);
      const [alert] = await db
        .select({ id: instanceHealthEvents.id })
        .from(instanceHealthEvents)
        .where(and(eq(instanceHealthEvents.instanceId, instanceId), gt(instanceHealthEvents.createdAt, since), sql`${instanceHealthEvents.actionTaken} <> 'none'`))
        .limit(1);
      const today = localDate(new Date(), row.timezone);
      return {
        tenantId: row.i.tenantId,
        status: row.i.status,
        connectedSince: row.i.connectedSince,
        throttleFactor: row.i.throttleFactor,
        sendingPausedUntil: row.i.sendingPausedUntil,
        hasRecentAlerts: !!alert,
        dailyNewConversations: row.i.dailyNewConvoDate === today ? row.i.dailyNewConvoCount : 0,
        timezone: row.timezone,
        allowColdOutbound: (row.agentConfig as AgentConfig).allowColdOutbound === true,
      };
    },
    async contact(tenantId, phone, conversationId): Promise<ContactState> {
      const [ct] = await db.select().from(contacts).where(and(eq(contacts.tenantId, tenantId), eq(contacts.phoneE164, phone)));
      if (!ct) return { exists: false, optedOut: false, consentContact: false, terminalStage: false, lastInboundAt: null, newConversation: true };
      const [opp] = await db
        .select({ stage: opportunities.stage })
        .from(opportunities)
        .where(and(eq(opportunities.tenantId, tenantId), eq(opportunities.contactId, ct.id)))
        .orderBy(desc(opportunities.createdAt))
        .limit(1);
      const [lastIn] = await db
        .select({ at: sql<Date>`max(${messages.createdAt})` })
        .from(messages)
        .innerJoin(conversations, and(eq(conversations.id, messages.conversationId), eq(conversations.tenantId, messages.tenantId)))
        .where(and(eq(conversations.tenantId, tenantId), eq(conversations.contactId, ct.id), eq(messages.direction, 'inbound')));
      let newConversation = true;
      if (conversationId) {
        const [sent] = await db
          .select({ id: messages.id })
          .from(messages)
          .where(and(eq(messages.tenantId, tenantId), eq(messages.conversationId, conversationId), eq(messages.direction, 'outbound'), inArray(messages.deliveryStatus, ['sent', 'delivered', 'read'])))
          .limit(1);
        newConversation = !sent;
      }
      return {
        exists: true,
        optedOut: ct.optedOut,
        consentContact: ct.consentContact,
        terminalStage: opp?.stage === 'LOST' || opp?.stage === 'DISQUALIFIED',
        lastInboundAt: lastIn?.at ? new Date(lastIn.at) : null,
        newConversation,
      };
    },
    socket: (id) => manager.socket(id),
    replyTarget(instanceId, phoneJid) {
      const jid = manager.replyJidFor(instanceId, phoneJid);
      const last = manager.lastInbound(instanceId, jid);
      return { jid, ...(last ? { last } : {}) };
    },
    async messagesThisMinute(id) {
      return Number((await redis.get(minuteKey(id))) ?? 0);
    },
    async wasSent(dedupe) {
      return (await redis.exists(`gw:sent:${dedupe}`)) === 1;
    },
    async recordSent({ instanceId, dedupe, newConversation, timezone }) {
      const k = minuteKey(instanceId);
      await redis.multi().incr(k).expire(k, 120).exec();
      if (dedupe) await redis.set(`gw:sent:${dedupe}`, '1', 'EX', 7 * 86_400);
      if (newConversation) {
        const today = localDate(new Date(), timezone);
        await db
          .update(whatsappInstances)
          .set({
            dailyNewConvoCount: sql`case when ${whatsappInstances.dailyNewConvoDate} = ${today} then ${whatsappInstances.dailyNewConvoCount} + 1 else 1 end`,
            dailyNewConvoDate: today,
          })
          .where(eq(whatsappInstances.id, instanceId));
      }
    },
    async rampExceeded(instanceId, tenantId) {
      const first = await redis.set(`gw:ramp-alert:${instanceId}:${new Date().toISOString().slice(0, 10)}`, '1', 'EX', 86_400, 'NX');
      if (first) await db.insert(instanceHealthEvents).values({ tenantId, instanceId, signal: 'ramp_exceeded', actionTaken: 'queue_hold' });
    },
  };
}

/** One worker per instance queue, concurrency 1 (one message at a time, like a person). */
export class OutboundWorkers {
  private readonly workers = new Map<string, Worker>();

  constructor(private readonly opts: { redis: Redis; deps: OutboundDeps; api: InternalApi; log: Logger }) {}

  ensure(instanceId: string): void {
    if (this.workers.has(instanceId)) return;
    const w = new Worker<OutboundJob>(outboundQueueName(instanceId), (job, token) => this.handle(job, token), {
      connection: this.opts.redis,
      concurrency: 1,
      ...RETENTION,
    });
    w.on('failed', (job, err) => {
      if (!job || job.attemptsMade < (job.opts.attempts ?? 1)) return;
      this.opts.log.error({ err: err.message, instanceId }, 'outbound failed for good');
      if (job.data.messageId) void this.opts.api.patchDelivery(job.data.tenantId, job.data.messageId, 'failed').catch(() => {});
    });
    this.workers.set(instanceId, w);
  }

  private async handle(job: Job<OutboundJob>, token?: string): Promise<void> {
    if (job.name !== 'outbound.text') throw new Error(`unsupported job ${job.name}`);
    const out = await processOutbound(job.data, this.opts.deps);
    const { tenantId, messageId } = job.data;
    if (out.action === 'delay') {
      await job.moveToDelayed(out.until.getTime(), token);
      throw new DelayedError();
    }
    if (out.action === 'blocked') {
      this.opts.log.warn({ instanceId: job.data.instanceId, reason: out.reason }, 'outbound blocked');
      if (messageId) await this.opts.api.patchDelivery(tenantId, messageId, 'blocked');
      return;
    }
    if (out.action === 'sent' && messageId) await this.opts.api.patchDelivery(tenantId, messageId, 'sent', out.waMessageId);
  }

  async close(): Promise<void> {
    await Promise.all([...this.workers.values()].map((w) => w.close()));
  }
}

/** Inbound messages go to the API through a retried queue: an API outage does not lose them. */
export function inboundDelivery(redis: Redis, api: InternalApi) {
  const queue = new Queue(INBOUND_QUEUE, {
    connection: redis,
    defaultJobOptions: { attempts: 20, backoff: { type: 'exponential', delay: 2_000 }, ...RETENTION },
  });
  const worker = new Worker<{ tenantId: string; message: NormalizedInbound['message'] }>(
    INBOUND_QUEUE,
    async (job) => void (await api.postInbound(job.data.tenantId, job.data.message)),
    { connection: redis, concurrency: 8, ...RETENTION },
  );
  return {
    enqueue: (tenantId: string, n: NormalizedInbound) =>
      queue.add('inbound', { tenantId, message: n.message }, { jobId: `in__${n.message.instanceId}__${n.message.messageId}` }).then(() => undefined),
    close: async () => {
      await worker.close();
      await queue.close();
    },
  };
}
