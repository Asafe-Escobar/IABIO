/**
 * Job handlers, independent of BullMQ so they are testable:
 *  - inbound-messages / message.received -> schedule a debounced agent turn
 *  - agent-turns / agent.turn            -> processTurn (one at a time per conversation)
 *  - memory / memory.extract             -> processMemory
 */
import { canRunAgent, processMemory, processOnboarding, processTurn, type AgentApi } from '@crm/agent-core';
import {
  EVENTS,
  INBOUND_DEBOUNCE_MS,
  memoryExtractJobId,
  messageReceivedEventSchema,
  memoryExtractEventSchema,
  onboardingSubmittedEventSchema,
  QUEUES,
  type Logger,
  type MemoryExtractEvent,
} from '@crm/shared';
import { z } from 'zod';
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

export interface JobDeps {
  api: AgentApi;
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
        ...(deps.now ? { now: deps.now } : {}),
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
  const out = await processOnboarding(
    { client: runtime.client, api: deps.api, embedder: runtime.embedder, settings: runtime.modelSettings },
    { tenantId: event.tenantId, submissionId: event.submissionId },
  );
  deps.log.info({ tenantId: event.tenantId, submissionId: event.submissionId, ...out }, 'onboarding processed');
  return out;
}
