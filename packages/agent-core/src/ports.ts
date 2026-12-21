/**
 * What the agent needs from the rest of the system. The agent-worker implements `AgentApi` over the
 * API's /internal routes (it never touches the database or Baileys); tests use in-memory fakes.
 */
import { HANDOFF_REASONS, MESSAGE_TYPES, REVIEWER_VERDICTS, type HandoffReason } from '@crm/shared';
import type { CalendarApi } from './scheduling/calendar.js';
import { z } from 'zod';

const id = z.string().min(1);

export const contextMessageSchema = z.object({
  id,
  direction: z.enum(['inbound', 'outbound']),
  author: z.enum(['lead', 'ai', 'human']).nullish(),
  type: z.enum(MESSAGE_TYPES).catch('text'),
  text: z.string().nullish(),
  /** Audio transcription (filled by the media pipeline); preferred over `text` for audio. */
  transcription: z.string().nullish(),
  mediaUrl: z.string().nullish(),
  waMessageId: z.string().nullish(),
  createdAt: z.string(),
});
export type ContextMessage = z.infer<typeof contextMessageSchema>;

/** What the model should read for a message: transcription for audio, text otherwise. */
export const messageText = (m: Pick<ContextMessage, 'text' | 'transcription'>): string =>
  (m.transcription?.trim() || m.text?.trim() || '');

const fact = z.object({ key: z.string(), value: z.string(), confidence: z.number().min(0).max(1).catch(0.5) });
const qualification = z.object({ field: z.string(), value: z.string(), confidence: z.number().min(0).max(1).catch(0.5) });

/** Response of GET /internal/conversations/:id/context. */
export const conversationContextSchema = z.object({
  tenant: z.object({
    id,
    timezone: z.string().default('America/Sao_Paulo'),
    handoffThreshold: z.number().int().min(0).max(100).default(70),
    /** Share of conversations on the candidate prompt version (AGENTS.md 7.6). */
    promptRolloutPercent: z.number().min(0).max(100).default(10),
    /** Active `agent_profiles.profile` (validated leniently by `parseAgentProfile`). */
    profile: z.unknown(),
    profileVersion: z.number().int().nullish(),
  }),
  brain: z
    .object({
      version: z.number().int().nullish(),
      playbook: z.array(z.object({ id, content: z.string() })).default([]),
    })
    .default({ playbook: [] }),
  /** Active style profile of the human attendants (agent_style_profiles), or null. */
  style: z
    .object({
      summary: z.string(),
      examples: z.array(z.object({ lead: z.string(), reply: z.string() })).default([]),
    })
    .nullish(),
  contact: z.object({
    id,
    name: z.string().nullish(),
    memories: z.array(fact).default([]),
  }),
  /** Upcoming appointments of the contact (scheduled/confirmed). */
  appointments: z
    .array(
      z.object({
        id,
        start: z.string(),
        durationMinutes: z.number().int(),
        status: z.string(),
        type: z.string().nullish(),
        title: z.string().nullish(),
        externalEventId: z.string().nullish(),
      }),
    )
    .default([]),
  opportunity: z.object({
    id,
    stage: z.string(),
    score: z.number().nullish(),
    attribution: z
      .object({
        source: z.string().nullish(),
        campaign: z.string().nullish(),
        adHeadline: z.string().nullish(),
        adBody: z.string().nullish(),
      })
      .nullish(),
    qualifications: z.array(qualification).default([]),
    missingFields: z.array(z.string()).default([]),
  })
    /** Null only when the contact has no opportunity (the agent does not run then). */
    .nullable(),
  conversation: z.object({
    id,
    instanceId: id,
    status: z.enum(['ai', 'human', 'closed']),
    summary: z.string().nullish(),
    summarizedUntilMessageId: z.string().nullish(),
    aiTurns: z.number().int().min(0).default(0),
    /** Messages after the summary (the context returns at most the last 20 of them). */
    unsummarizedCount: z.number().int().min(0).optional(),
  }),
  messages: z.array(contextMessageSchema),
  latestInboundMessageId: z.string().nullish(),
  signals: z
    .object({
      firstMessage: z.boolean().default(false),
      daysSinceLastInbound: z.number().nullish(),
      outsideBusinessHours: z.boolean().nullish(),
    })
    .default({ firstMessage: false }),
});
export type ConversationContext = z.infer<typeof conversationContextSchema>;

export interface KnowledgeHit {
  id: string;
  title?: string | null;
  content: string;
  similarity: number;
}

export interface ExampleHit {
  id: string;
  content: string;
  similarity: number;
}

export interface MemoryFact {
  key: string;
  value: string;
  confidence: number;
  sourceMessageId?: string;
}

export const AGENT_RUN_STATUSES = ['replied', 'handoff', 'skipped', 'error'] as const;
export type AgentRunStatus = (typeof AGENT_RUN_STATUSES)[number];

export interface AgentRunRecord {
  tenantId: string;
  conversationId: string;
  opportunityId?: string;
  triggerMessageId?: string;
  status: AgentRunStatus;
  promptVersion: string;
  brainVersion: number | null;
  agentProfileVersion: number | null;
  model: string;
  toolCalls: { name: string; ok: boolean; latencyMs: number }[];
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  latencyMs: number;
  reviewerVerdict: (typeof REVIEWER_VERDICTS)[number];
  reviewerReason?: string;
  attempts: number;
  /** Summarized reasoning. Stored for audit; never sent to the lead. */
  thinking?: string;
  error?: string;
}

export interface HandoffRequest {
  opportunityId: string;
  conversationId: string;
  reason: HandoffReason;
  summary: string;
}

/** Thrown by `sendReplies` when the API answers 409: the conversation left the AI (handoff/takeover). */
export class ConversationNotWithAiError extends Error {
  constructor(message = 'conversation is not with the AI') {
    super(message);
    this.name = 'ConversationNotWithAiError';
  }
}

/** Thrown by `sendReplies` when the API answers 422 because the lead opted out. */
export class LeadOptedOutError extends Error {
  constructor(message = 'lead opted out') {
    super(message);
    this.name = 'LeadOptedOutError';
  }
}

export const onboardingSubmissionSchema = z.object({
  id,
  tenantId: id,
  version: z.number().int().min(1),
  answers: z.record(z.string(), z.record(z.string(), z.unknown())),
  submittedBy: z.string().nullish(),
  processedAt: z.string().nullish(),
  agentProfileVersion: z.number().int().nullish(),
});
export type OnboardingSubmission = z.infer<typeof onboardingSubmissionSchema>;

export interface OnboardingApply {
  profile: unknown;
  handoffThreshold?: number;
  timezone?: string;
  facts: { title: string; content: string; embedding: number[] }[];
  playbook: { title: string; content: string; embedding: number[] }[];
}

export interface AgentApi extends Partial<CalendarApi> {
  getContext(tenantId: string, conversationId: string): Promise<ConversationContext>;
  listMessages(tenantId: string, conversationId: string, limit: number): Promise<ContextMessage[]>;
  searchKnowledge(tenantId: string, embedding: number[], limit: number): Promise<KnowledgeHit[]>;
  searchExamples(tenantId: string, embedding: number[], limit: number): Promise<ExampleHit[]>;
  upsertQualification(tenantId: string, opportunityId: string, field: string, value: string, confidence: number): Promise<void>;
  updateScore(tenantId: string, opportunityId: string, score: number): Promise<void>;
  createHandoff(tenantId: string, input: HandoffRequest): Promise<void>;
  /** Saves the AI bubbles and enqueues them on the gateway queue. Idempotent by `dedupeKey`. */
  sendReplies(
    tenantId: string,
    conversationId: string,
    input: { messages: string[]; dedupeKey: string; agentRunId?: string; triggerMessageId?: string },
  ): Promise<{ messageIds: string[]; created: boolean }>;
  recordAgentRun(run: AgentRunRecord): Promise<{ id: string }>;
  upsertMemories(tenantId: string, contactId: string, memories: MemoryFact[]): Promise<void>;
  updateSummary(tenantId: string, conversationId: string, summary: string, summarizedUntilMessageId: string): Promise<void>;
  /**
   * Transcribes an inbound audio message with the tenant's transcription connector (Whisper or
   * Deepgram, in the API) and stores it. Idempotent; null when it cannot be transcribed.
   */
  transcribeMessage?(tenantId: string, messageId: string): Promise<string | null>;
  /** Tenant AI settings (validated with `agentSettingsSchema`). */
  getAgentSettings(tenantId: string): Promise<unknown>;
  getOnboardingSubmission(tenantId: string, submissionId: string): Promise<OnboardingSubmission>;
  /** New active profile version + approved facts/playbook from the form, in one transaction. Idempotent. */
  applyOnboarding(tenantId: string, submissionId: string, input: OnboardingApply): Promise<{ agentProfileVersion: number }>;
}

export const handoffReasonSchema = z.enum(HANDOFF_REASONS);

/** Context with an opportunity (what a turn needs). */
export type TurnContext = ConversationContext & { opportunity: NonNullable<ConversationContext['opportunity']> };
