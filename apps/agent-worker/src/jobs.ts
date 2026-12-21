/**
 * Job handlers, independent of BullMQ so they are testable:
 *  - inbound-messages / message.received -> schedule a debounced agent turn
 *  - agent-turns / agent.turn            -> processTurn (one at a time per conversation)
 *  - memory / memory.extract             -> processMemory
 *  - agent-outreach / followup.send      -> processFollowup (stalled lead, abandoned scheduling)
 *  - agent-outreach / reminders.scan     -> processReminders (every 5 min, 24h and 2h before)
 */
import {
  canRunAgent,
  createCalendar,
  DEFAULT_MODEL_SETTINGS,
  disabledHandoffReasons,
  FOLLOWUP_DELAYS_MS,
  planFollowup,
  processFollowup,
  processLearning,
  processMemory,
  processOnboarding,
  processReminders,
  processTurn,
  type AgentApi,
  type FollowupApi,
  type FollowupJob,
  type LearningApi,
  type ReminderApi,
  type Tracer,
} from '@crm/agent-core';
import {
  EVENTS,
  INBOUND_DEBOUNCE_MS,
  memoryExtractJobId,
  messageReceivedEventSchema,
  memoryExtractEventSchema,
  onboardingSubmittedEventSchema,
  learningMineEventSchema,
  learningMineJobId,
  type LearningMineEvent,
  QUEUES,
  type Logger,
  type MemoryExtractEvent,
} from '@crm/shared';
import { z } from 'zod';
import { ApiError, type LearningTenant } from './http-api.js';
import type { TenantRuntimes } from './runtime.js';

export const AGENT_TURN_JOB = 'agent.turn';

export const agentTurnJobSchema = z.object({
  tenantId: z.uuid(),
  conversationId: z.uuid(),
  waMessageId: z.string().min(1),
});
export type AgentTurnJob = z.infer<typeof agentTurnJobSchema>;

/** BullMQ job ids cannot contain ':'; keep them readable and deterministic. */
export const safeJobId = (...parts: string[]) => parts.map((p) => p.replace(/[^A-Za-z0-9_.-]/g, '_')).join('__');
export const agentTurnJobId = (tenantId: string, waMessageId: string) => safeJobId('turn', tenantId, waMessageId);

export interface Scheduler {
  schedule(queue: string, name: string, data: unknown, opts: { jobId: string; delayMs?: number }): Promise<void>;
}

export interface ConversationLock {
  /** Returns a token when acquired, null when another turn of the same conversation is running. */
  acquire(conversationId: string, ttlMs: number): Promise<string | null>;
  release(conversationId: string, token: string): Promise<void>;
}

/** Thrown when the conversation is busy; the BullMQ layer re-delays the job. */
export class ConversationBusyError extends Error {
  constructor(readonly conversationId: string) {
    super(`conversation ${conversationId} has a turn in progress`);
    this.name = 'ConversationBusyError';
  }
}

/** Worker-owned queue for proactive messages (follow-ups and reminders). */
export const OUTREACH_QUEUE = 'agent-outreach';
export const FOLLOWUP_JOB = 'followup.send';
export const REMINDERS_SCAN_JOB = 'reminders.scan';
export const REMINDERS_SCAN_EVERY_MS = 5 * 60_000;

const followupJobSchema = z.object({
  tenantId: z.uuid(),
  conversationId: z.uuid(),
  opportunityId: z.uuid(),
  afterMessageId: z.string().min(1),
  attemptNumber: z.union([z.literal(1), z.literal(2)]),
  reason: z.enum(['stalled', 'abandoned_scheduling']),
});

export interface JobDeps {
  api: AgentApi & LearningApi & FollowupApi & ReminderApi & { listLearningTenants(): Promise<LearningTenant[]> };
  /** Langfuse (optional, env). */
  tracer?: Tracer;
  /** Per-tenant client, embedder, models and AI switch (tenant connectors). */
  runtimes: TenantRuntimes;
  scheduler: Scheduler;
  lock: ConversationLock;
  log: Logger;
  debounceMs?: number;
  now?: () => Date;
}

export const SPEND_LIMIT_HANDOFF_SUMMARY =
  'O limite mensal de gasto com IA deste tenant foi atingido; a assistente está pausada e a conversa precisa de um atendente.';

export const TURN_LOCK_TTL_MS = 5 * 60_000;

export async function handleMessageReceived(deps: JobDeps, data: unknown): Promise<{ scheduled: boolean }> {
  const event = messageReceivedEventSchema.parse(data);
  if (!event.conversationId) {
    deps.log.warn({ tenantId: event.tenantId }, 'message.received without conversationId; ignored');
    return { scheduled: false };
  }
  const job: AgentTurnJob = { tenantId: event.tenantId, conversationId: event.conversationId, waMessageId: event.message.messageId };
  await deps.scheduler.schedule(QUEUES.agent, AGENT_TURN_JOB, job, {
    jobId: agentTurnJobId(event.tenantId, event.message.messageId),
    delayMs: deps.debounceMs ?? INBOUND_DEBOUNCE_MS,
  });
  return { scheduled: true };
}

export async function handleAgentTurn(deps: JobDeps, data: unknown) {
  const job = agentTurnJobSchema.parse(data);
  const runtime = await deps.runtimes.get(job.tenantId);
  const gate = canRunAgent(runtime.settings);
  if (!gate.ok) {
    deps.log.info({ tenantId: job.tenantId, conversationId: job.conversationId, reason: gate.reason }, 'agent turn not run');
    if (gate.reason === 'spend_limit_reached') await handOffForSpendLimit(deps, job);
    return { status: 'skipped' as const, skipReason: gate.reason };
  }
  const token = await deps.lock.acquire(job.conversationId, TURN_LOCK_TTL_MS);
  if (!token) throw new ConversationBusyError(job.conversationId);
  try {
    const out = await processTurn(
      {
        client: runtime.client,
        api: deps.api,
        embedder: runtime.embedder,
        settings: runtime.modelSettings,
        mcpServers: runtime.settings.mcpServers,
        disabledHandoffs: disabledHandoffReasons(runtime.settings),
        ...(deps.now ? { now: deps.now } : {}),
        ...(deps.tracer ? { tracer: deps.tracer } : {}),
        ...((s) => (s ? { scheduling: s } : {}))(createCalendar(runtime.settings, deps.api, job.tenantId)),
      },
      job,
    );
    deps.log.info(
      { tenantId: job.tenantId, conversationId: job.conversationId, status: out.status, skipReason: out.skipReason, agentRunId: out.agentRunId },
      'agent turn finished',
    );
    if (out.memory) {
      const event: MemoryExtractEvent = {
        type: EVENTS.memoryExtract,
        tenantId: job.tenantId,
        occurredAt: (deps.now?.() ?? new Date()).toISOString(),
        conversationId: job.conversationId,
        contactId: out.memory.contactId,
        opportunityId: out.memory.opportunityId,
        upToMessageId: out.memory.upToMessageId,
        ...(out.agentRunId && z.uuid().safeParse(out.agentRunId).success ? { agentRunId: out.agentRunId } : {}),
      };
      await deps.scheduler.schedule(QUEUES.memory, EVENTS.memoryExtract, event, {
        jobId: memoryExtractJobId(job.tenantId, out.memory.upToMessageId),
      });
    }
    const lastMessageId = out.messageIds?.at(-1);
    if (runtime.settings.followups?.enabled && lastMessageId && out.opportunityId) {
      const plan = planFollowup({
        tenantId: job.tenantId,
        conversationId: job.conversationId,
        opportunityId: out.opportunityId,
        lastMessageId,
        status: out.status,
        ...(out.scheduling ? { scheduling: out.scheduling } : {}),
      });
      if (plan) await scheduleFollowup(deps, plan.job, plan.delayMs);
    }
    return out;
  } finally {
    await deps.lock.release(job.conversationId, token);
  }
}

/** Over the spend cap the AI stays silent; the lead must not be left without anyone, so hand off. */
async function handOffForSpendLimit(deps: JobDeps, job: AgentTurnJob) {
  const ctx = await deps.api.getContext(job.tenantId, job.conversationId);
  if (ctx.conversation.status !== 'ai' || !ctx.opportunity) return;
  await deps.api.createHandoff(job.tenantId, {
    opportunityId: ctx.opportunity.id,
    conversationId: job.conversationId,
    reason: 'other',
    summary: SPEND_LIMIT_HANDOFF_SUMMARY,
  });
}

export async function handleMemoryExtract(deps: JobDeps, data: unknown) {
  const event = memoryExtractEventSchema.parse(data);
  const runtime = await deps.runtimes.get(event.tenantId);
  const gate = canRunAgent(runtime.settings);
  if (!gate.ok) {
    deps.log.info({ tenantId: event.tenantId, reason: gate.reason }, 'memory extraction not run');
    return null;
  }
  const out = await processMemory(
    { client: runtime.client, api: deps.api, settings: runtime.modelSettings },
    {
      tenantId: event.tenantId,
      conversationId: event.conversationId,
      contactId: event.contactId,
      ...(event.opportunityId ? { opportunityId: event.opportunityId } : {}),
    },
  );
  deps.log.info({ tenantId: event.tenantId, conversationId: event.conversationId, ...out }, 'memory extracted');
  return out;
}

/** onboarding.submitted: runs even while the AI is off (the form is what allows turning it on). */
export async function handleOnboardingSubmitted(deps: JobDeps, data: unknown) {
  const event = onboardingSubmittedEventSchema.parse(data);
  const runtime = await deps.runtimes.get(event.tenantId);
  let out;
  try {
    out = await processOnboarding(
      { client: runtime.client, api: deps.api, embedder: runtime.embedder, settings: runtime.modelSettings },
      { tenantId: event.tenantId, submissionId: event.submissionId },
    );
  } catch (err) {
    // A newer submission already exists: this one is superseded, do not retry.
    if (err instanceof ApiError && err.status === 409) {
      deps.log.info({ tenantId: event.tenantId, submissionId: event.submissionId }, 'onboarding superseded');
      return { status: 'superseded' as const };
    }
    throw err;
  }
  deps.log.info({ tenantId: event.tenantId, submissionId: event.submissionId, ...out }, 'onboarding processed');
  return out;
}

export const LEARNING_SCAN_JOB = 'learning.scan';

/** Calendar day before `now` in the tenant's timezone (YYYY-MM-DD). */
export function previousDay(now: Date, timeZone: string): string {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  return fmt.format(new Date(now.getTime() - 24 * 60 * 60 * 1000));
}

/** Daily scan: one learning.mine per tenant (with AI on) for its previous day; the jobId makes it once per day. */
export async function handleLearningScan(deps: JobDeps) {
  const now = deps.now?.() ?? new Date();
  const tenants = await deps.api.listLearningTenants();
  for (const t of tenants) {
    const day = previousDay(now, t.timezone);
    const event: LearningMineEvent = { type: EVENTS.learningMine, tenantId: t.tenantId, occurredAt: now.toISOString(), day };
    await deps.scheduler.schedule(QUEUES.learning, EVENTS.learningMine, event, { jobId: learningMineJobId(t.tenantId, day) });
  }
  return { scheduled: tenants.length };
}

export async function handleLearningMine(deps: JobDeps, data: unknown) {
  const event = learningMineEventSchema.parse(data);
  const runtime = await deps.runtimes.get(event.tenantId);
  if (!canRunAgent(runtime.settings).ok) return null;
  const tenant = (await deps.api.listLearningTenants()).find((t) => t.tenantId === event.tenantId);
  const out = await processLearning(
    { client: runtime.client, api: deps.api, embedder: runtime.embedder, fastModel: runtime.modelSettings.fastModel },
    { tenantId: event.tenantId, day: event.day, learning: tenant?.learning },
  );
  deps.log.info({ tenantId: event.tenantId, day: event.day, ...out }, 'learning mined');
  return out;
}

const followupJobId = (j: FollowupJob, suffix = '') => safeJobId('followup', j.conversationId, j.afterMessageId, String(j.attemptNumber)) + suffix;

async function scheduleFollowup(deps: JobDeps, job: FollowupJob, delayMs: number, suffix = '') {
  await deps.scheduler.schedule(OUTREACH_QUEUE, FOLLOWUP_JOB, job, { jobId: followupJobId(job, suffix), delayMs });
}

/** A planned follow-up is due: re-check everything (the lead may have answered), then send through the API. */
export async function handleFollowup(deps: JobDeps, data: unknown) {
  const job = followupJobSchema.parse(data) as FollowupJob;
  const runtime = await deps.runtimes.get(job.tenantId);
  if (!canRunAgent(runtime.settings).ok || !runtime.settings.followups?.enabled) return { status: 'skipped' as const, reason: 'followups_off' };
  const now = deps.now?.() ?? new Date();
  const out = await processFollowup(
    { client: runtime.client, api: deps.api, fastModel: runtime.modelSettings.fastModel ?? DEFAULT_MODEL_SETTINGS.fastModel, now: () => now },
    job,
  );
  if (out.status === 'reschedule') {
    await scheduleFollowup(deps, job, Math.max(0, out.at.getTime() - now.getTime()), `__r${out.at.getTime()}`);
  } else if (out.status === 'sent' && out.next) {
    await scheduleFollowup(deps, out.next, FOLLOWUP_DELAYS_MS[out.next.reason][2]);
  }
  deps.log.info({ tenantId: job.tenantId, conversationId: job.conversationId, attempt: job.attemptNumber, status: out.status, reason: 'reason' in out ? out.reason : undefined }, 'follow-up');
  return out;
}

/** Every 5 min: reminders whose time (24h or 2h before) fell in the last window; dedupe makes overlap safe. */
export async function handleRemindersScan(deps: JobDeps) {
  const now = deps.now?.() ?? new Date();
  const out = await processReminders(deps.api, new Date(now.getTime() - 2 * REMINDERS_SCAN_EVERY_MS), now);
  if (out.sent || out.failed) deps.log.info(out, 'reminders sent');
  return out;
}
