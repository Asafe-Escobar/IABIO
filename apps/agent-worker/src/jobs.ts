/**
 * Job handlers, independent of BullMQ so they are testable:
 *  - inbound-messages / message.received -> schedule a debounced agent turn
 *  - agent-turns / agent.turn            -> processTurn (one at a time per conversation)
 *  - memory / memory.extract             -> processMemory
 */
import { processMemory, processTurn, type AgentModelSettings, type ClaudeClient, type Embedder, type AgentApi } from '@crm/agent-core';
import {
  EVENTS,
  INBOUND_DEBOUNCE_MS,
  memoryExtractJobId,
  messageReceivedEventSchema,
  memoryExtractEventSchema,
  QUEUES,
  type Logger,
  type MemoryExtractEvent,
} from '@crm/shared';
import { z } from 'zod';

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
  client: ClaudeClient;
  api: AgentApi;
  embedder: Embedder;
  scheduler: Scheduler;
  lock: ConversationLock;
  log: Logger;
  debounceMs?: number;
  settings?: Partial<AgentModelSettings>;
  now?: () => Date;
}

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
  const token = await deps.lock.acquire(job.conversationId, TURN_LOCK_TTL_MS);
  if (!token) throw new ConversationBusyError(job.conversationId);
  try {
    const out = await processTurn(
      { client: deps.client, api: deps.api, embedder: deps.embedder, ...(deps.settings ? { settings: deps.settings } : {}), ...(deps.now ? { now: deps.now } : {}) },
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

export async function handleMemoryExtract(deps: JobDeps, data: unknown) {
  const event = memoryExtractEventSchema.parse(data);
  const out = await processMemory(
    { client: deps.client, api: deps.api, ...(deps.settings ? { settings: deps.settings } : {}) },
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
