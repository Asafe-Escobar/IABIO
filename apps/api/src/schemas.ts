/**
 * Request/response schemas shared by the routes. Responses are Zod objects, so unknown
 * columns (e.g. users.password_hash) are stripped by the serializer and never leak.
 */
import { CLINICAL_SPECIALTIES,
  CONTACT_SEXES,
  ATTRIBUTION_SOURCES,
  CONSENT_SOURCES,
  CONVERSATION_STATUSES,
  DELIVERY_STATUSES,
  HANDOFF_REASONS,
  MESSAGE_AUTHORS,
  MESSAGE_DIRECTIONS,
  MESSAGE_TYPES,
  OWNER_TYPES,
  PIPELINE_STAGES,
  USER_ROLES,
  INSTANCE_STATUSES,
  BRAIN_ENTRY_SOURCES,
  BRAIN_ENTRY_STATUSES,
  BRAIN_ENTRY_TYPES,
  BRAIN_VERSION_STATUSES,
  CONTACT_MEMORY_SOURCES,
  agentProfileSchema,
  learningSettingsSchema,
  BUSINESS_SEGMENTS,
  CONNECTION_TEST_STATUSES,
  FORM_FIELD_TYPES,
  INTEGRATION_PROVIDERS,
  MCP_TOOL_MODES,
  ONBOARDING_STATUSES,
} from '@crm/shared';
import { z } from 'zod';

export const idParam = z.object({ id: z.uuid() });
export const pagination = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
export const page = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item), total: z.number().int() });

export const tenantStatusDto = z.enum(['active', 'suspended']);

export const userDto = z
  .object({
    id: z.uuid(),
    tenantId: z.uuid(),
    name: z.string(),
    email: z.string(),
    role: z.enum(USER_ROLES),
    online: z.boolean(),
    active: z.boolean(),
    /** First access / password reset: only /auth/me and /auth/password work until changed. */
    mustChangePassword: z.boolean(),
    /** Invited by e-mail and not accepted yet (cannot log in until then). */
    invitationPending: z.boolean(),
    lastLoginAt: z.date().nullable(),
    createdAt: z.date(),
  })
  .meta({ id: 'User' });

/** User as managed by the institution master (adds clinical specialty and patient link). */
export const managedUserDto = userDto
  .extend({ clinicalSpecialty: z.enum(CLINICAL_SPECIALTIES).nullable(), patientContactId: z.uuid().nullable() })
  .meta({ id: 'ManagedUser' });

const contactAddressDto = z
  .object({
    cep: z.string().nullable().optional(),
    street: z.string().nullable().optional(),
    number: z.string().nullable().optional(),
    complement: z.string().nullable().optional(),
    district: z.string().nullable().optional(),
    city: z.string().nullable().optional(),
    state: z.string().nullable().optional(),
  })
  .nullable();

export const contactDto = z
  .object({
    id: z.uuid(),
    name: z.string().nullable(),
    phoneE164: z.string(),
    email: z.string().nullable(),
    city: z.string().nullable(),
    tags: z.array(z.string()),
    consentContact: z.boolean(),
    consentSource: z.enum(CONSENT_SOURCES).nullable(),
    legalBasis: z.string().nullable(),
    optedOut: z.boolean(),
    optedOutAt: z.date().nullable(),
    cpf: z.string().nullable(),
    birthDate: z.string().nullable(),
    sex: z.enum(CONTACT_SEXES).nullable(),
    address: contactAddressDto,
    guardianName: z.string().nullable(),
    guardianPhone: z.string().nullable(),
    emergencyContactName: z.string().nullable(),
    emergencyContactPhone: z.string().nullable(),
    insuranceName: z.string().nullable(),
    insuranceNumber: z.string().nullable(),
    createdAt: z.date(),
    updatedAt: z.date(),
  })
  .meta({ id: 'Contact' });

export const attributionDto = z
  .object({
    id: z.uuid(),
    opportunityId: z.uuid(),
    source: z.enum(ATTRIBUTION_SOURCES),
    campaignId: z.string().nullable(),
    adsetId: z.string().nullable(),
    adId: z.string().nullable(),
    adgroupId: z.string().nullable(),
    formId: z.string().nullable(),
    keyword: z.string().nullable(),
    gclid: z.string().nullable(),
    ctwaClid: z.string().nullable(),
    sourceId: z.string().nullable(),
    sourceUrl: z.string().nullable(),
    headline: z.string().nullable(),
    body: z.string().nullable(),
    utmSource: z.string().nullable(),
    utmMedium: z.string().nullable(),
    utmCampaign: z.string().nullable(),
    utmTerm: z.string().nullable(),
    utmContent: z.string().nullable(),
    trackingCode: z.string().nullable(),
    createdAt: z.date(),
  })
  .meta({ id: 'Attribution' });

export const opportunityDto = z
  .object({
    id: z.uuid(),
    contactId: z.uuid(),
    stage: z.enum(PIPELINE_STAGES),
    score: z.number().int(),
    estimatedValue: z.number().nullable(),
    ownerType: z.enum(OWNER_TYPES),
    ownerUserId: z.uuid().nullable(),
    lostReason: z.string().nullable(),
    stageChangedAt: z.date(),
    createdAt: z.date(),
    updatedAt: z.date(),
  })
  .meta({ id: 'Opportunity' });

export const qualificationDto = z
  .object({
    id: z.uuid(),
    opportunityId: z.uuid(),
    field: z.string(),
    value: z.string(),
    confidence: z.number(),
    updatedAt: z.date(),
  })
  .meta({ id: 'Qualification' });

/** Later lead entries on an open opportunity (the first one is `attribution`). */
export const leadTouchDto = z
  .object({
    id: z.uuid(),
    source: z.enum(ATTRIBUTION_SOURCES),
    externalLeadId: z.string().nullable(),
    createdAt: z.date(),
  })
  .meta({ id: 'LeadTouch' });

export const opportunityDetailDto = opportunityDto
  .extend({
    contact: contactDto,
    attribution: attributionDto.nullable(),
    touches: z.array(leadTouchDto),
    qualifications: z.array(qualificationDto),
  })
  .meta({ id: 'OpportunityDetail' });

export const conversationDto = z
  .object({
    id: z.uuid(),
    contactId: z.uuid(),
    instanceId: z.uuid().nullable(),
    status: z.enum(CONVERSATION_STATUSES),
    lastInboundAt: z.date().nullable(),
    lastOutboundAt: z.date().nullable(),
    summary: z.string().nullable(),
    aiTurnCount: z.number().int(),
    createdAt: z.date(),
    updatedAt: z.date(),
  })
  .meta({ id: 'Conversation' });

/** Inbox list item: the conversation plus who it is with and the last message (no N+1). */
export const conversationListItemDto = z
  .object({
    id: z.uuid(),
    contactId: z.uuid(),
    instanceId: z.uuid().nullable(),
    status: z.enum(CONVERSATION_STATUSES),
    lastInboundAt: z.date().nullable(),
    lastOutboundAt: z.date().nullable(),
    summary: z.string().nullable(),
    aiTurnCount: z.number().int(),
    createdAt: z.date(),
    updatedAt: z.date(),
    contact: z.object({ id: z.uuid(), name: z.string().nullable(), phoneE164: z.string(), optedOut: z.boolean() }),
    /** Attribution source of the contact's latest opportunity. */
    source: z.enum(ATTRIBUTION_SOURCES).nullable(),
    /** A handoff waits for a human. */
    waitingHuman: z.boolean(),
    lastMessage: z
      .object({
        id: z.uuid(),
        text: z.string().nullable(),
        type: z.enum(MESSAGE_TYPES),
        direction: z.enum(MESSAGE_DIRECTIONS),
        author: z.enum(MESSAGE_AUTHORS),
        deliveryStatus: z.enum(DELIVERY_STATUSES),
        createdAt: z.date(),
      })
      .nullable(),
  })
  .meta({ id: 'ConversationListItem' });

/** raw.failureReason (gateway message.status) or, when blocked at send, raw.gatewayRejection.reason. */
export function failureReasonOf(row: unknown): string | null {
  const r = row as { deliveryStatus?: string; raw?: { failureReason?: unknown; gatewayRejection?: { reason?: unknown } } | null; failureReason?: unknown };
  if (typeof r.failureReason === 'string' || r.failureReason === null) return r.failureReason;
  if (r.deliveryStatus !== 'failed' && r.deliveryStatus !== 'blocked') return null;
  const v = r.raw?.failureReason ?? (r.deliveryStatus === 'blocked' ? r.raw?.gatewayRejection?.reason : undefined);
  return typeof v === 'string' ? v : null;
}

export const messageDto = z
  .object({
    id: z.uuid(),
    conversationId: z.uuid(),
    direction: z.enum(MESSAGE_DIRECTIONS),
    author: z.enum(MESSAGE_AUTHORS),
    authorUserId: z.uuid().nullable(),
    type: z.enum(MESSAGE_TYPES),
    text: z.string().nullable(),
    mediaUrl: z.string().nullable(),
    transcription: z.string().nullable(),
    deliveryStatus: z.enum(DELIVERY_STATUSES),
    /** Raw failure code when failed/blocked (e.g. 'meta_130497', 'opted_out'); null otherwise. */
    failureReason: z.string().nullable().optional(),
    waMessageId: z.string().nullable(),
    createdAt: z.date(),
  })
  .meta({ id: 'Message' });
/** Message row as the API returns it (adds failureReason). */
export function messageView<T extends object>(row: T): T & { failureReason: string | null } {
  return { ...row, failureReason: failureReasonOf(row) };
}

export const handoffDto = z
  .object({
    id: z.uuid(),
    opportunityId: z.uuid(),
    conversationId: z.uuid().nullable(),
    reason: z.enum(HANDOFF_REASONS),
    summary: z.string(),
    assignedUserId: z.uuid().nullable(),
    assignedAt: z.date().nullable(),
    acceptedAt: z.date().nullable(),
    createdAt: z.date(),
  })
  .meta({ id: 'Handoff' });

export const knowledgeDocDto = z
  .object({
    id: z.uuid(),
    title: z.string(),
    content: z.string(),
    sourceUrl: z.string().nullable(),
    active: z.boolean(),
    createdAt: z.date(),
    updatedAt: z.date(),
  })
  .meta({ id: 'KnowledgeDoc' });

/** Free-text reason for LOST / DISQUALIFIED. */
export const reasonText = z.string().trim().min(3).max(500);

/**
 * Socket.IO `instance.updated` (relayed from the gateway). Only what the panel shows: anything
 * else the gateway sends (proxy IP, device identity, counters) is stripped.
 */
export const instanceUpdatedDto = z
  .object({
    id: z.uuid(),
    status: z.enum(INSTANCE_STATUSES),
    label: z.string().nullable().optional(),
    phone: z.string().nullable().optional(),
    /** Pairing QR code (data URL or raw string) while status is PAIRING. */
    qr: z.string().nullable().optional(),
    /** Number Guard summary from the gateway (ok, throttled, paused...). */
    healthStatus: z.string().optional(),
    /** Set when the update comes from a Number Guard action. */
    guardEvent: z.object({ signal: z.string(), action: z.string(), value: z.number().nullable(), threshold: z.number().nullable() }).optional(),
  })
  .meta({ id: 'InstanceUpdated' });

// ---------------------------------------------------------------------------
// agent brain
// ---------------------------------------------------------------------------
export const agentProfileBody = agentProfileSchema.meta({ id: 'AgentProfile' });
const styleExample = z.object({ lead: z.string(), reply: z.string() });
export const styleProfileDto = z
  .object({
    id: z.uuid(),
    version: z.number().int(),
    status: z.enum(['proposed', 'active', 'rejected', 'retired']),
    summary: z.string(),
    traits: z.record(z.string(), z.unknown()),
    examples: z.array(styleExample),
    sourceConversationIds: z.array(z.uuid()),
    approvedBy: z.uuid().nullable(),
    activatedAt: z.date().nullable(),
    createdAt: z.date(),
    updatedAt: z.date(),
  })
  .meta({ id: 'StyleProfile' });
export const styleProfilesDto = z.object({ active: styleProfileDto.nullable(), proposed: styleProfileDto.nullable() }).meta({ id: 'StyleProfiles' });

export const learningSettingsDto = learningSettingsSchema.meta({ id: 'LearningSettings' });

export const agentProfileVersionDto = z
  .object({
    version: z.number().int(),
    profile: agentProfileBody,
    isActive: z.boolean(),
    note: z.string().nullable(),
    createdBy: z.uuid().nullable(),
    createdAt: z.date(),
    activatedAt: z.date().nullable(),
  })
  .meta({ id: 'AgentProfileVersion' });

export const brainEntryEvidenceDto = z
  .object({
    conversationIds: z.array(z.string()).optional(),
    counts: z.record(z.string(), z.number()).optional(),
    metrics: z.record(z.string(), z.number()).optional(),
    notes: z.string().optional(),
  })
  .meta({ id: 'BrainEntryEvidence' });

export const brainEntryDto = z
  .object({
    id: z.uuid(),
    type: z.enum(BRAIN_ENTRY_TYPES),
    status: z.enum(BRAIN_ENTRY_STATUSES),
    source: z.enum(BRAIN_ENTRY_SOURCES),
    title: z.string().nullable(),
    content: z.string(),
    evidence: brainEntryEvidenceDto,
    evidenceCount: z.number().int(),
    approvedBy: z.uuid().nullable(),
    approvedAt: z.date().nullable(),
    brainVersion: z.number().int().nullable(),
    retiredAt: z.date().nullable(),
    retiredReason: z.string().nullable(),
    createdAt: z.date(),
    updatedAt: z.date(),
  })
  .meta({ id: 'BrainEntry' });

export const brainVersionDto = z
  .object({
    version: z.number().int(),
    status: z.enum(BRAIN_VERSION_STATUSES),
    rolloutPercent: z.number().int(),
    metrics: z.record(z.string(), z.number()),
    note: z.string().nullable(),
    createdBy: z.uuid().nullable(),
    createdAt: z.date(),
    activatedAt: z.date().nullable(),
    retiredAt: z.date().nullable(),
  })
  .meta({ id: 'BrainVersion' });

export const contactMemoryDto = z
  .object({
    id: z.uuid(),
    contactId: z.uuid(),
    key: z.string(),
    value: z.string(),
    confidence: z.number(),
    source: z.enum(CONTACT_MEMORY_SOURCES),
    sourceMessageId: z.uuid().nullable(),
    updatedAt: z.date(),
  })
  .meta({ id: 'ContactMemory' });

// ---------------------------------------------------------------------------
// onboarding form
// ---------------------------------------------------------------------------
const formOptionDto = z.object({ value: z.string(), label: z.string() });

export const formFieldDto = z
  .object({
    key: z.string(),
    label: z.string(),
    type: z.enum(FORM_FIELD_TYPES),
    required: z.boolean().optional(),
    help: z.string().optional(),
    placeholder: z.string().optional(),
    options: z.array(formOptionDto).optional(),
    /** `list`: fields of each item. */
    get fields() {
      return z.array(formFieldDto).optional();
    },
    minItems: z.number().int().optional(),
    maxItems: z.number().int().optional(),
    min: z.number().optional(),
    max: z.number().optional(),
  })
  .meta({ id: 'FormField' });

export const formDefinitionDto = z
  .object({
    version: z.number().int(),
    segment: z.enum(BUSINESS_SEGMENTS),
    sections: z.array(
      z.object({
        key: z.string(),
        title: z.string(),
        description: z.string().optional(),
        required: z.boolean(),
        segment: z.enum(BUSINESS_SEGMENTS).optional(),
        fields: z.array(formFieldDto),
      }),
    ),
  })
  .meta({ id: 'FormDefinition' });

/** `{ sectionKey: { fieldKey: value } }`; validated against the form definition by the service. */
export const onboardingAnswersBody = z.record(z.string(), z.record(z.string(), z.unknown())).meta({ id: 'OnboardingAnswers' });

const submissionBase = {
  id: z.uuid(),
  status: z.enum(ONBOARDING_STATUSES),
  version: z.number().int().nullable(),
  formVersion: z.number().int(),
  segment: z.enum(BUSINESS_SEGMENTS).nullable(),
  submittedBy: z.uuid().nullable(),
  submittedAt: z.date().nullable(),
  processedAt: z.date().nullable(),
  processingError: z.string().nullable(),
  agentProfileVersion: z.number().int().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
};
export const onboardingSubmissionSummaryDto = z.object(submissionBase).meta({ id: 'OnboardingSubmissionSummary' });
export const onboardingSubmissionDto = z.object({ ...submissionBase, answers: onboardingAnswersBody }).meta({ id: 'OnboardingSubmission' });

export const onboardingStateDto = z
  .object({
    formVersion: z.number().int(),
    segment: z.enum(BUSINESS_SEGMENTS),
    draft: onboardingSubmissionDto.nullable(),
    latest: onboardingSubmissionDto.nullable(),
    /** Share of required fields filled, 0–1. */
    progress: z.number(),
    /** `section.field` paths still missing. */
    missing: z.array(z.string()),
    submitted: z.boolean(),
    aiEnabled: z.boolean(),
  })
  .meta({ id: 'OnboardingState' });

export const handoffTriggersDto = z
  .object({
    lead_requested_human: z.boolean(),
    out_of_policy_negotiation: z.boolean(),
    complaint_or_sensitive: z.boolean(),
    knowledge_gap: z.boolean(),
  })
  .meta({ id: 'HandoffTriggers' });

export const aiSettingsDto = z
  .object({
    enabled: z.boolean(),
    handoffThreshold: z.number().int(),
    /** The 4 checkboxes of "Quando passar para o atendente" (besides the score). */
    handoffTriggers: handoffTriggersDto,
    /** AI of the agent; null = platform default (env AI_PROVIDER). */
    aiProvider: z.enum(['openai', 'anthropic']).nullable(),
    onboardingSubmitted: z.boolean(),
    canEnable: z.boolean(),
  })
  .meta({ id: 'AiSettings' });

// ---------------------------------------------------------------------------
// connectors (never carry a secret: only last 4 chars and change date)
// ---------------------------------------------------------------------------
export const secretHintDto = z
  .object({ key: z.string(), set: z.boolean(), last4: z.string().nullable(), updatedAt: z.string().nullable() })
  .meta({ id: 'SecretHint' });

export const integrationDto = z
  .object({
    provider: z.enum(INTEGRATION_PROVIDERS),
    group: z.enum(['ai', 'ads', 'calendar']),
    configured: z.boolean(),
    enabled: z.boolean(),
    /** Non-secret settings (shape per provider, see INTEGRATION_CONFIG_SCHEMAS). */
    config: z.record(z.string(), z.unknown()),
    secrets: z.array(secretHintDto),
    lastTestStatus: z.enum(CONNECTION_TEST_STATUSES),
    lastTestedAt: z.date().nullable(),
    lastTestError: z.string().nullable(),
    updatedAt: z.date().nullable(),
  })
  .meta({ id: 'Integration' });

export const mcpToolDto = z
  .object({
    id: z.uuid(),
    name: z.string(),
    description: z.string().nullable(),
    inputSchema: z.record(z.string(), z.unknown()).nullable(),
    mode: z.enum(MCP_TOOL_MODES),
    enabled: z.boolean(),
    available: z.boolean(),
    enabledAt: z.date().nullable(),
    discoveredAt: z.date(),
  })
  .meta({ id: 'McpTool' });

export const mcpServerDto = z
  .object({
    id: z.uuid(),
    name: z.string(),
    url: z.string(),
    description: z.string().nullable(),
    enabled: z.boolean(),
    token: z.object({ set: z.boolean(), last4: z.string().nullable(), updatedAt: z.date().nullable() }),
    lastTestStatus: z.enum(CONNECTION_TEST_STATUSES),
    lastTestedAt: z.date().nullable(),
    lastTestError: z.string().nullable(),
    lastDiscoveredAt: z.date().nullable(),
    createdAt: z.date(),
    updatedAt: z.date(),
    tools: z.array(mcpToolDto),
  })
  .meta({ id: 'McpServer' });

/** Kanban/list item: opportunity + contact, owner, short attribution and the latest conversation summary. */
export const opportunityListItemDto = opportunityDto
  .extend({
    contact: z.object({ id: z.uuid(), name: z.string().nullable(), phoneE164: z.string() }),
    owner: z.object({ id: z.uuid(), name: z.string().nullable() }).nullable(),
    attribution: z
      .object({ source: z.enum(ATTRIBUTION_SOURCES), campaign: z.string().nullable(), adHeadline: z.string().nullable() })
      .nullable(),
    summary: z.string().nullable(),
  })
  .meta({ id: 'OpportunityListItem' });

export const pipelineStatsDto = z
  .object({
    leadsToday: z.number().int(),
    qualifiedByAiToday: z.number().int(),
    qualifiedRate: z.number().nullable(),
    firstResponseMedianSeconds: z.number().int().nullable(),
    awaitingHuman: z.number().int(),
    oldestAwaitingSince: z.date().nullable(),
  })
  .meta({ id: 'PipelineStats' });
