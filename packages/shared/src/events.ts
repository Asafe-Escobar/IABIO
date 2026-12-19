/**
 * BullMQ queues and events (AGENTS.md section 4). Modules talk only through
 * these events or the internal API. Every payload has a Zod schema so
 * consumers validate what they read from Redis.
 */
import { z } from 'zod';
import {
  CONVERSION_EVENT_NAMES,
  CONVERSION_PLATFORMS,
  HANDOFF_REASONS,
  INSTANCE_STATUSES,
  MESSAGE_TYPES,
  PIPELINE_STAGES,
} from './enums.js';

/** BullMQ queue names. The gateway OutboundQueue is one queue per instance: use `outboundQueueName`. */
export const QUEUES = {
  inbound: 'inbound-messages',
  agent: 'agent-turns',
  handoffs: 'handoffs',
  conversions: 'conversions',
  followups: 'followups',
  webhooks: 'webhooks',
  numberGuard: 'number-guard',
  /** Knowledge base ingestion (chunking + embeddings). */
  knowledge: 'knowledge',
  /** Daily learning job (mining closed conversations into brain_entries). */
  learning: 'learning',
  /** Lead memory extraction at the end of each AI turn. */
  memory: 'memory',
  /** Onboarding form submitted: build the agent profile + approved facts. */
  onboarding: 'onboarding',
} as const;
export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

export const outboundQueueName = (instanceId: string): string => `outbound-${instanceId}`;

export const EVENTS = {
  messageReceived: 'message.received',
  handoffCreated: 'handoff.created',
  conversionEvent: 'conversion.event',
  opportunityStageChanged: 'opportunity.stage_changed',
  instanceStatusChanged: 'instance.status_changed',
  leadFormReceived: 'lead_form.received',
  learningMine: 'learning.mine',
  memoryExtract: 'memory.extract',
  onboardingSubmitted: 'onboarding.submitted',
} as const;
export type EventName = (typeof EVENTS)[keyof typeof EVENTS];

const uuid = z.uuid();
const isoDate = z.iso.datetime({ offset: true });
const e164 = z.string().regex(/^\+[1-9]\d{7,14}$/, 'phone must be E.164');

export const adContextSchema = z.object({
  sourceId: z.string().optional(),
  sourceUrl: z.string().optional(),
  ctwaClid: z.string().optional(),
  headline: z.string().optional(),
  body: z.string().optional(),
});

export const inboundMessageSchema = z.object({
  instanceId: z.string().min(1),
  messageId: z.string().min(1),
  fromPhone: e164,
  timestamp: isoDate,
  type: z.enum(MESSAGE_TYPES),
  text: z.string().optional(),
  mediaUrl: z.string().optional(),
  adContext: adContextSchema.optional(),
  raw: z.unknown(),
});

const envelope = {
  tenantId: uuid,
  occurredAt: isoDate,
};

export const messageReceivedEventSchema = z.object({
  ...envelope,
  type: z.literal(EVENTS.messageReceived),
  message: inboundMessageSchema,
  /** Filled once the API/worker resolved them; optional in the gateway. */
  contactId: uuid.optional(),
  conversationId: uuid.optional(),
});
export type MessageReceivedEvent = z.infer<typeof messageReceivedEventSchema>;

export const handoffCreatedEventSchema = z.object({
  ...envelope,
  type: z.literal(EVENTS.handoffCreated),
  handoffId: uuid,
  opportunityId: uuid,
  conversationId: uuid.optional(),
  reason: z.enum(HANDOFF_REASONS),
  summary: z.string(),
  assignedUserId: uuid.optional(),
});
export type HandoffCreatedEvent = z.infer<typeof handoffCreatedEventSchema>;

export const conversionEventSchema = z.object({
  ...envelope,
  type: z.literal(EVENTS.conversionEvent),
  opportunityId: uuid,
  eventName: z.enum(CONVERSION_EVENT_NAMES),
  platforms: z.array(z.enum(CONVERSION_PLATFORMS)).min(1),
  value: z.number().nonnegative().optional(),
  currency: z.string().length(3).optional(),
});
export type ConversionEvent = z.infer<typeof conversionEventSchema>;

export const opportunityStageChangedEventSchema = z.object({
  ...envelope,
  type: z.literal(EVENTS.opportunityStageChanged),
  opportunityId: uuid,
  from: z.enum(PIPELINE_STAGES).nullable(),
  to: z.enum(PIPELINE_STAGES),
  reason: z.string().optional(),
  changedBy: z.object({ type: z.enum(['ai', 'human', 'system']), userId: uuid.optional() }),
});
export type OpportunityStageChangedEvent = z.infer<typeof opportunityStageChangedEventSchema>;

export const instanceStatusChangedEventSchema = z.object({
  ...envelope,
  type: z.literal(EVENTS.instanceStatusChanged),
  instanceId: uuid,
  from: z.enum(INSTANCE_STATUSES).nullable(),
  to: z.enum(INSTANCE_STATUSES),
  reason: z.string().optional(),
});
export type InstanceStatusChangedEvent = z.infer<typeof instanceStatusChangedEventSchema>;

export const leadFormReceivedEventSchema = z.object({
  ...envelope,
  type: z.literal(EVENTS.leadFormReceived),
  platform: z.enum(CONVERSION_PLATFORMS),
  /** Raw webhook body, already signature-validated. */
  payload: z.unknown(),
});
export type LeadFormReceivedEvent = z.infer<typeof leadFormReceivedEventSchema>;

/**
 * Daily mining of one tenant's closed conversations (docs/agent-brain.md 7).
 * Scheduled once a day per tenant; `day` is the tenant-local date mined.
 * Use `learningMineJobId` as the BullMQ jobId so a day is never mined twice.
 */
export const learningMineEventSchema = z.object({
  ...envelope,
  type: z.literal(EVENTS.learningMine),
  day: z.iso.date(),
});
export type LearningMineEvent = z.infer<typeof learningMineEventSchema>;
export const learningMineJobId = (tenantId: string, day: string): string => `learning-mine__${tenantId}__${day}`;

/**
 * Extract lead memory (`contact_memories` + `qualifications`) after an AI turn.
 * `upToMessageId` is the last message the extractor may read.
 * Use `memoryExtractJobId` as the BullMQ jobId (one extraction per turn).
 */
export const memoryExtractEventSchema = z.object({
  ...envelope,
  type: z.literal(EVENTS.memoryExtract),
  conversationId: uuid,
  contactId: uuid,
  opportunityId: uuid.optional(),
  agentRunId: uuid.optional(),
  upToMessageId: uuid,
});
export type MemoryExtractEvent = z.infer<typeof memoryExtractEventSchema>;
export const memoryExtractJobId = (tenantId: string, upToMessageId: string): string =>
  `memory-extract__${tenantId}__${upToMessageId}`;

/**
 * Onboarding form submitted (published through the outbox in the same tx as the
 * submit). The worker turns the answers into a new agent profile version and
 * approved facts. Use `onboardingSubmittedJobId` as the BullMQ jobId.
 */
export const onboardingSubmittedEventSchema = z.object({
  ...envelope,
  type: z.literal(EVENTS.onboardingSubmitted),
  submissionId: uuid,
  version: z.number().int().min(1),
});
export type OnboardingSubmittedEvent = z.infer<typeof onboardingSubmittedEventSchema>;
export const onboardingSubmittedJobId = (tenantId: string, submissionId: string): string =>
  `onboarding-submitted__${tenantId}__${submissionId}`;

export const domainEventSchema = z.discriminatedUnion('type', [
  messageReceivedEventSchema,
  handoffCreatedEventSchema,
  conversionEventSchema,
  opportunityStageChangedEventSchema,
  instanceStatusChangedEventSchema,
  leadFormReceivedEventSchema,
  learningMineEventSchema,
  memoryExtractEventSchema,
  onboardingSubmittedEventSchema,
]);
export type DomainEvent = z.infer<typeof domainEventSchema>;

/** Maps each event to the queue it is published on. */
export const EVENT_QUEUE: Record<EventName, QueueName> = {
  'message.received': QUEUES.inbound,
  'handoff.created': QUEUES.handoffs,
  'conversion.event': QUEUES.conversions,
  'opportunity.stage_changed': QUEUES.conversions,
  'instance.status_changed': QUEUES.numberGuard,
  'lead_form.received': QUEUES.webhooks,
  'learning.mine': QUEUES.learning,
  'memory.extract': QUEUES.memory,
  'onboarding.submitted': QUEUES.onboarding,
};
