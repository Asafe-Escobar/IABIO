/**
 * End-to-end handling of one `message.received`: context -> turn -> send through the API ->
 * handoff -> agent_run. And the post-turn `memory.extract` job: lead memory + summary.
 * Pure orchestration over ports, so the agent-worker stays thin and this is testable with fakes.
 */
import { asProvider, type AiClient } from './ai/provider.js';
import type { Embedder } from './embedder.js';
import { costUsd } from './models.js';
import {
  ConversationNotWithAiError,
  LeadOptedOutError,
  type AgentApi,
  type AgentRunRecord,
  type ContextMessage,
  type TurnContext,
} from './ports.js';
import { extractLeadMemory, messagesToSummarize, RECENT_MESSAGES, summarizeConversation } from './memory.js';
import { buildBrainFromOnboarding } from './onboarding.js';
import { parseAgentProfile } from './profile.js';
import { getPrompts, selectPromptVersion } from './prompts/index.js';
import { DEFAULT_MODEL_SETTINGS, runTurn, type AgentModelSettings, type TurnDeps, type TurnResult } from './turn.js';

export interface ProcessTurnInput {
  tenantId: string;
  conversationId: string;
  /** WhatsApp id of the inbound message that triggered the turn (`message.received`). */
  waMessageId: string;
}

export interface ProcessTurnOutcome {
  status: 'replied' | 'handoff' | 'skipped' | 'error';
  skipReason?: string;
  agentRunId?: string;
  messageIds?: string[];
  /** Set when a memory.extract job should follow. */
  memory?: { contactId: string; opportunityId: string; upToMessageId: string };
  opportunityId?: string;
  /** Scheduling in the turn (the worker plans the abandoned-scheduling follow-up with it). */
  scheduling?: { askedAvailability: boolean; booked: boolean };
}

/** dedupeKey for the replies of a turn: a retried job never sends twice. */
export const replyDedupeKey = (waMessageId: string) => `turn__${waMessageId}`;

function runRecord(
  ctx: TurnContext,
  input: ProcessTurnInput,
  trigger: ContextMessage,
  turn: TurnResult,
  status: AgentRunRecord['status'],
): AgentRunRecord {
  return {
    tenantId: input.tenantId,
    conversationId: input.conversationId,
    opportunityId: ctx.opportunity.id,
    triggerMessageId: trigger.id,
    status,
    promptVersion: turn.promptVersion,
    brainVersion: ctx.brain.version ?? null,
    agentProfileVersion: ctx.tenant.profileVersion ?? null,
    model: turn.model,
    toolCalls: turn.toolCalls,
    inputTokens: turn.usage.inputTokens,
    outputTokens: turn.usage.outputTokens,
    cacheReadTokens: turn.usage.cacheReadTokens,
    cacheWriteTokens: turn.usage.cacheWriteTokens,
    costUsd: turn.costUsd,
    latencyMs: turn.latencyMs,
    reviewerVerdict: turn.reviewerVerdict,
    ...(turn.reviewerReason ? { reviewerReason: turn.reviewerReason } : {}),
    attempts: Math.max(1, turn.attempts),
    ...(turn.thinking ? { thinking: turn.thinking } : {}),
  };
}

/**
 * Lead audio in the latest burst is transcribed before the turn, so the model and the clinical
 * guardrails read what the lead said. A failure leaves the audio as "[audio]" (never fails the turn).
 */
async function transcribeLeadAudio(deps: TurnDeps, ctx: TurnContext): Promise<void> {
  if (!deps.api.transcribeMessage) return;
  for (let i = ctx.messages.length - 1; i >= 0 && ctx.messages[i]!.direction === 'inbound'; i--) {
    const m = ctx.messages[i]!;
    if (m.type !== 'audio' || m.transcription?.trim()) continue;
    try {
      const text = await deps.api.transcribeMessage(ctx.tenant.id, m.id);
      if (text?.trim()) ctx.messages[i] = { ...m, transcription: text.trim() };
    } catch {
      // keep the audio untranscribed
    }
  }
}

export async function processTurn(deps: TurnDeps, input: ProcessTurnInput): Promise<ProcessTurnOutcome> {
  const context = await deps.api.getContext(input.tenantId, input.conversationId);
  if (!context.opportunity) return { status: 'skipped', skipReason: 'contact has no opportunity' };
  const ctx = context as TurnContext;
  if (ctx.conversation.status !== 'ai') return { status: 'skipped', skipReason: `conversation is ${ctx.conversation.status}` };
  // Debounce: a newer lead message has its own job, which will answer the whole burst.
  const trigger = [...ctx.messages].reverse().find((m) => m.direction === 'inbound');
  if (!trigger || trigger.waMessageId !== input.waMessageId || (ctx.latestInboundMessageId && ctx.latestInboundMessageId !== trigger.id)) {
    return { status: 'skipped', skipReason: 'superseded by a newer lead message' };
  }

  await transcribeLeadAudio(deps, ctx);
  const startedAt = new Date();
  const turn = await runTurn(deps, ctx);
  const trace = (agentRunId?: string) =>
    deps.tracer
      ?.turn({ tenantId: input.tenantId, conversationId: input.conversationId, result: turn, startedAt, ...(agentRunId ? { agentRunId } : {}) })
      .catch(() => undefined);
  if (turn.status === 'skipped') return { status: 'skipped', ...(turn.skipReason ? { skipReason: turn.skipReason } : {}) };

  let messageIds: string[] = [];
  if (turn.replies.length > 0) {
    try {
      const sent = await deps.api.sendReplies(input.tenantId, input.conversationId, {
        messages: turn.replies,
        dedupeKey: replyDedupeKey(input.waMessageId),
        triggerMessageId: trigger.id,
      });
      messageIds = sent.messageIds;
    } catch (err) {
      if (err instanceof ConversationNotWithAiError || err instanceof LeadOptedOutError) {
        const reason = err instanceof ConversationNotWithAiError ? 'conversation left the AI during the turn' : 'lead opted out';
        const run = await deps.api.recordAgentRun(runRecord(ctx, input, trigger, turn, 'skipped'));
        return { status: 'skipped', skipReason: reason, agentRunId: run.id };
      }
      throw err;
    }
  }

  if (turn.status === 'handoff' && turn.handoff) {
    await deps.api.createHandoff(input.tenantId, {
      opportunityId: ctx.opportunity.id,
      conversationId: input.conversationId,
      reason: turn.handoff.reason,
      summary: turn.handoff.summary,
    });
  }

  const run = await deps.api.recordAgentRun(runRecord(ctx, input, trigger, turn, turn.status));
  await trace(run.id);
  return {
    status: turn.status,
    agentRunId: run.id,
    messageIds,
    memory: { contactId: ctx.contact.id, opportunityId: ctx.opportunity.id, upToMessageId: trigger.id },
    opportunityId: ctx.opportunity.id,
    ...(turn.scheduling ? { scheduling: turn.scheduling } : {}),
  };
}

export interface MemoryDeps {
  client: AiClient;
  api: AgentApi;
  settings?: Partial<AgentModelSettings>;
}

export interface MemoryOutcome {
  memoriesSaved: number;
  qualificationsSaved: number;
  summarized: boolean;
  costUsd: number;
}

/** `memory.extract`: update contact_memories + qualifications, and fold old messages into the summary. */
export async function processMemory(
  deps: MemoryDeps,
  input: { tenantId: string; conversationId: string; contactId: string; opportunityId?: string },
): Promise<MemoryOutcome> {
  const settings = { ...DEFAULT_MODEL_SETTINGS, ...deps.settings };
  const ctx = await deps.api.getContext(input.tenantId, input.conversationId);
  if (!ctx.opportunity) return { memoriesSaved: 0, qualificationsSaved: 0, summarized: false, costUsd: 0 };
  const profile = parseAgentProfile(ctx.tenant.profile);
  const prompts = getPrompts(selectPromptVersion(ctx.conversation.id, ctx.tenant.promptRolloutPercent));
  let cost = 0;

  const extraction = await extractLeadMemory(deps.client, prompts, {
    model: settings.fastModel,
    profile,
    messages: ctx.messages,
    existingMemories: ctx.contact.memories,
  });
  cost += costUsd(settings.fastModel, extraction.usage);
  if (extraction.memories.length) await deps.api.upsertMemories(input.tenantId, input.contactId, extraction.memories);

  // Do not overwrite what the AI tool or a human recorded with higher confidence.
  const current = new Map(ctx.opportunity.qualifications.map((q) => [q.field, q]));
  const opportunityId = input.opportunityId ?? ctx.opportunity.id;
  let qualificationsSaved = 0;
  for (const q of extraction.qualifications) {
    const prev = current.get(q.field);
    if (prev && (prev.value === q.value || prev.confidence > q.confidence)) continue;
    await deps.api.upsertQualification(input.tenantId, opportunityId, q.field, q.value, q.confidence);
    qualificationsSaved++;
  }

  let summarized = false;
  const pending = ctx.conversation.unsummarizedCount ?? ctx.messages.length;
  if (pending > RECENT_MESSAGES) {
    const tail = await deps.api.listMessages(input.tenantId, input.conversationId, Math.min(pending, 100));
    const fold = messagesToSummarize(tail);
    if (fold.length > 0) {
      const res = await summarizeConversation(deps.client, prompts, {
        model: settings.fastModel,
        previousSummary: ctx.conversation.summary,
        messages: fold,
      });
      cost += costUsd(settings.fastModel, res.usage);
      if (res.summary) {
        await deps.api.updateSummary(input.tenantId, input.conversationId, res.summary, fold.at(-1)!.id);
        summarized = true;
      }
    }
  }
  return { memoriesSaved: extraction.memories.length, qualificationsSaved, summarized, costUsd: Math.round(cost * 1e6) / 1e6 };
}

export interface OnboardingDeps {
  client: AiClient;
  api: AgentApi;
  embedder: Embedder;
  settings?: Partial<AgentModelSettings>;
}

export interface OnboardingOutcome {
  status: 'applied' | 'already_processed';
  agentProfileVersion: number | null;
  facts: number;
  playbook: number;
  costUsd: number;
}

/** `onboarding.submitted`: form answers -> new profile version + approved facts and playbook (with embeddings). */
export async function processOnboarding(
  deps: OnboardingDeps,
  input: { tenantId: string; submissionId: string },
): Promise<OnboardingOutcome> {
  const settings = { ...DEFAULT_MODEL_SETTINGS, ...deps.settings };
  const sub = await deps.api.getOnboardingSubmission(input.tenantId, input.submissionId);
  if (sub.processedAt) {
    return { status: 'already_processed', agentProfileVersion: sub.agentProfileVersion ?? null, facts: 0, playbook: 0, costUsd: 0 };
  }
  const { brain, usage } = await buildBrainFromOnboarding(deps.client, settings.fastModel, sub.answers);
  const texts = [...brain.facts, ...brain.playbook].map((t) => `${t.title}\n${t.content}`);
  const vectors = texts.length ? await deps.embedder.embed(texts, 'document') : [];
  if (vectors.length !== texts.length) throw new Error('embedder returned a different number of vectors');
  const withEmbedding = (items: typeof brain.facts, offset: number) => items.map((t, i) => ({ ...t, embedding: vectors[offset + i]! }));
  const applied = await deps.api.applyOnboarding(input.tenantId, input.submissionId, {
    profile: brain.profile,
    ...(brain.handoffThreshold !== undefined ? { handoffThreshold: brain.handoffThreshold } : {}),
    ...(brain.timezone ? { timezone: brain.timezone } : {}),
    facts: withEmbedding(brain.facts, 0),
    playbook: withEmbedding(brain.playbook, brain.facts.length),
  });
  return {
    status: 'applied',
    agentProfileVersion: applied.agentProfileVersion,
    facts: brain.facts.length,
    playbook: brain.playbook.length,
    costUsd: costUsd(settings.fastModel, usage),
  };
}
