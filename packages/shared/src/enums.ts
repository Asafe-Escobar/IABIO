/**
 * Enums shared across the system (AGENTS.md section 8, plus the related
 * sections 3, 5, 6, 7 and 10). Each enum is a readonly tuple, so it can feed
 * Drizzle `pgEnum`, Zod `z.enum` and TypeScript union types at once.
 */

const includes = <T extends string>(values: readonly T[], value: unknown): value is T =>
  typeof value === 'string' && (values as readonly string[]).includes(value);

// ---------------------------------------------------------------------------
// Pipeline (opportunities.stage)
// ---------------------------------------------------------------------------
export const PIPELINE_STAGES = [
  'NEW',
  'AI_ENGAGED',
  'QUALIFIED',
  'WITH_HUMAN',
  'PROPOSAL_OR_SCHEDULED',
  'WON',
  'LOST',
  'DISQUALIFIED',
  'NURTURE',
] as const;
export type PipelineStage = (typeof PIPELINE_STAGES)[number];
export const isPipelineStage = (v: unknown): v is PipelineStage => includes(PIPELINE_STAGES, v);

/** Stages that require `opportunities.lost_reason` (AGENTS.md section 8). */
export const STAGES_REQUIRING_REASON = ['LOST', 'DISQUALIFIED'] as const satisfies readonly PipelineStage[];
export const stageRequiresReason = (stage: PipelineStage): boolean =>
  (STAGES_REQUIRING_REASON as readonly PipelineStage[]).includes(stage);

/** Terminal stages: no more automatic messages from the AI. */
export const TERMINAL_STAGES = ['WON', 'LOST', 'DISQUALIFIED'] as const satisfies readonly PipelineStage[];
export const isTerminalStage = (stage: PipelineStage): boolean =>
  (TERMINAL_STAGES as readonly PipelineStage[]).includes(stage);

// ---------------------------------------------------------------------------
// Users / tenants
// ---------------------------------------------------------------------------
export const USER_ROLES = ['admin', 'manager', 'agent', 'doctor', 'patient'] as const;
export type UserRole = (typeof USER_ROLES)[number];
export const isUserRole = (v: unknown): v is UserRole => includes(USER_ROLES, v);

export const TENANT_PLANS = ['trial', 'starter', 'pro', 'enterprise'] as const;
export type TenantPlan = (typeof TENANT_PLANS)[number];

// ---------------------------------------------------------------------------
// WhatsApp instances (section 3 and 5.1)
// ---------------------------------------------------------------------------
export const INSTANCE_STATUSES = [
  'DISCONNECTED',
  'PAIRING',
  'CONNECTED',
  'PAUSED',
  'BLOCKED_OR_LOGGED_OUT',
] as const;
export type InstanceStatus = (typeof INSTANCE_STATUSES)[number];
export const isInstanceStatus = (v: unknown): v is InstanceStatus => includes(INSTANCE_STATUSES, v);

/** Number Guard signals (section 3.6). */
export const HEALTH_SIGNALS = [
  'unanswered_rate',
  'optout_rate',
  'send_failures',
  'unexpected_disconnect',
  'auth_error',
  'ramp_exceeded',
] as const;
export type HealthSignal = (typeof HEALTH_SIGNALS)[number];

/** Number Guard actions (section 3.6). */
export const HEALTH_ACTIONS = [
  'none',
  'throttle',
  'pause_followups',
  'pause_sending_1h',
  'pause_instance',
  'queue_hold',
  'alert',
] as const;
export type HealthAction = (typeof HEALTH_ACTIONS)[number];

// ---------------------------------------------------------------------------
// Opportunities / conversations / messages
// ---------------------------------------------------------------------------
export const OWNER_TYPES = ['ai', 'human'] as const;
export type OwnerType = (typeof OWNER_TYPES)[number];

export const CONVERSATION_STATUSES = ['ai', 'human', 'closed'] as const;
export type ConversationStatus = (typeof CONVERSATION_STATUSES)[number];

export const MESSAGE_DIRECTIONS = ['inbound', 'outbound'] as const;
export type MessageDirection = (typeof MESSAGE_DIRECTIONS)[number];

export const MESSAGE_AUTHORS = ['lead', 'ai', 'human'] as const;
export type MessageAuthor = (typeof MESSAGE_AUTHORS)[number];

/** Same values as `InboundMessage.type` (section 5.1). */
export const MESSAGE_TYPES = ['text', 'audio', 'image', 'document', 'location', 'other'] as const;
export type MessageType = (typeof MESSAGE_TYPES)[number];

/** Message types the gateway may send (section 3.3 item 7: only what the regular app sends). */
export const OUTBOUND_MEDIA_TYPES = ['image', 'audio', 'document', 'location'] as const;
export type OutboundMediaType = (typeof OUTBOUND_MEDIA_TYPES)[number];

export const DELIVERY_STATUSES = [
  'received', // inbound messages
  'queued', // in OutboundQueue
  'sent',
  'delivered',
  'read',
  'failed',
  'blocked', // rejected by section 3 rules (opt-out, ramp, time window...)
] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

// ---------------------------------------------------------------------------
// Agent
// ---------------------------------------------------------------------------
/** Handoff triggers (section 7.3) plus reviewer failure and manual takeover. */
export const HANDOFF_REASONS = [
  'score_threshold',
  'lead_requested_human',
  'out_of_policy_negotiation',
  'complaint_or_sensitive',
  'knowledge_gap',
  'reviewer_rejected',
  'turn_limit_reached',
  'manual_takeover',
  'other',
] as const;
export type HandoffReason = (typeof HANDOFF_REASONS)[number];
export const isHandoffReason = (v: unknown): v is HandoffReason => includes(HANDOFF_REASONS, v);

export const REVIEWER_VERDICTS = ['approved', 'rejected', 'skipped'] as const;
export type ReviewerVerdict = (typeof REVIEWER_VERDICTS)[number];

export const FOLLOWUP_STATUSES = ['pending', 'sent', 'cancelled', 'blocked', 'failed'] as const;
export type FollowupStatus = (typeof FOLLOWUP_STATUSES)[number];

/** Section 3.1: max 2 follow-ups in 72 h. */
export const MAX_FOLLOWUP_ATTEMPTS = 2;

// ---------------------------------------------------------------------------
// Attribution and conversions (sections 6 and 10)
// ---------------------------------------------------------------------------
export const ATTRIBUTION_SOURCES = [
  'meta_ctwa', // Meta click-to-WhatsApp (default)
  'meta_leadform',
  'google_leadform',
  'google_whatsapp_link', // landing page with wa.me link + tracking code
  'organic',
  'unknown',
] as const;
export type AttributionSource = (typeof ATTRIBUTION_SOURCES)[number];

export const CONVERSION_PLATFORMS = ['meta', 'google'] as const;
export type ConversionPlatform = (typeof CONVERSION_PLATFORMS)[number];

/** Internal (platform-agnostic) conversion names; see CONVERSION_EVENT_MAP. */
export const CONVERSION_EVENT_NAMES = ['lead_engaged', 'qualified_lead', 'scheduled', 'purchase'] as const;
export type ConversionEventName = (typeof CONVERSION_EVENT_NAMES)[number];

/** Name of each conversion on each platform (section 10). */
export const CONVERSION_EVENT_MAP: Record<ConversionEventName, Record<ConversionPlatform, string>> = {
  lead_engaged: { meta: 'Lead', google: 'Lead engajado' },
  qualified_lead: { meta: 'QualifiedLead', google: 'Lead qualificado' },
  scheduled: { meta: 'Schedule', google: 'Agendamento' },
  purchase: { meta: 'Purchase', google: 'Venda' },
};

/** Pipeline stage that fires each conversion, when the trigger is a stage change. */
export const STAGE_CONVERSION: Partial<Record<PipelineStage, ConversionEventName>> = {
  AI_ENGAGED: 'lead_engaged',
  QUALIFIED: 'qualified_lead',
  PROPOSAL_OR_SCHEDULED: 'scheduled',
  WON: 'purchase',
};

export const CONVERSION_STATUSES = ['pending', 'sent', 'failed', 'skipped'] as const;
export type ConversionStatus = (typeof CONVERSION_STATUSES)[number];

// ---------------------------------------------------------------------------
// Consent / LGPD (section 11)
// ---------------------------------------------------------------------------
export const CONSENT_SOURCES = ['inbound_message', 'meta_leadform', 'google_leadform', 'manual'] as const;
export type ConsentSource = (typeof CONSENT_SOURCES)[number];

/**
 * Suggested values for `access_logs` (LGPD access audit, section 11). Columns
 * are text so new actions/resources need no migration.
 */
export const ACCESS_LOG_ACTIONS = ['view', 'list', 'export', 'takeover', 'send_message', 'update', 'delete', 'validate', 'sign', 'publish'] as const;
export type AccessLogAction = (typeof ACCESS_LOG_ACTIONS)[number];

export const ACCESS_LOG_RESOURCE_TYPES = [
  'conversation',
  'contact',
  'opportunity',
  'message',
  'knowledge_doc',
  'user',
  'integration',
  'mcp_server',
  'onboarding_submission',
  'clinical_note',
  'prescription',
  'body_measurement',
  'exam',
  'check_in',
  'patient_report',
  'consent',
  'appointment',
  'clinical_ai_analysis',
  'vital_sign',
  'patient_clinical_profile',
  'specialty_assessment',
  'clinical_document',
  'pre_consult_summary',
] as const;
export type AccessLogResourceType = (typeof ACCESS_LOG_RESOURCE_TYPES)[number];

/** LGPD data subject requests (section 11). */
export const DATA_SUBJECT_REQUEST_TYPES = ['erasure', 'access', 'rectification', 'opt_out'] as const;
export type DataSubjectRequestType = (typeof DATA_SUBJECT_REQUEST_TYPES)[number];

export const DATA_SUBJECT_REQUEST_STATUSES = ['pending', 'completed', 'rejected'] as const;
export type DataSubjectRequestStatus = (typeof DATA_SUBJECT_REQUEST_STATUSES)[number];

/** Opt-out keywords (section 3.1 item 4). Compare against normalized text. */
export const OPT_OUT_KEYWORDS = ['parar', 'sair', 'não quero', 'pare', 'remover'] as const;

// ---------------------------------------------------------------------------
// Agent brain and learning (docs/agent-brain.md sections 3, 7 and 8)
// ---------------------------------------------------------------------------
/** `fact` (FAQ answer), `playbook` (how to conduct), `gap` (question the brain cannot answer), `example` (good excerpt). */
export const BRAIN_ENTRY_TYPES = ['fact', 'playbook', 'gap', 'example'] as const;
export type BrainEntryType = (typeof BRAIN_ENTRY_TYPES)[number];

/** Entry types that always need a human approval, whatever the learning mode. */
export const HUMAN_APPROVAL_ONLY_ENTRY_TYPES = ['fact', 'gap'] as const satisfies readonly BrainEntryType[];

export const BRAIN_ENTRY_STATUSES = ['proposed', 'approved', 'rejected', 'retired'] as const;
export type BrainEntryStatus = (typeof BRAIN_ENTRY_STATUSES)[number];

/** Mined style profile of the human attendant: at most one `active` per tenant. */
export const AGENT_STYLE_STATUSES = ['proposed', 'active', 'rejected', 'retired'] as const;
export type AgentStyleStatus = (typeof AGENT_STYLE_STATUSES)[number];

/** `mined` by the daily learning job, or written `manual`ly by a manager. */
export const BRAIN_ENTRY_SOURCES = ['mined', 'manual'] as const;
export type BrainEntrySource = (typeof BRAIN_ENTRY_SOURCES)[number];

/** `agent_config.learning.mode`: `manual` (default) or `auto` (playbook/example only). */
export const LEARNING_MODES = ['manual', 'auto'] as const;
export type LearningMode = (typeof LEARNING_MODES)[number];
export const DEFAULT_LEARNING_MODE: LearningMode = 'manual';

/**
 * Lifecycle of a brain version: `draft` (being assembled), `canary` (rollout % of
 * conversations), `active` (default for everyone), `retired` (replaced or rolled back).
 */
export const BRAIN_VERSION_STATUSES = ['draft', 'canary', 'active', 'retired'] as const;
export type BrainVersionStatus = (typeof BRAIN_VERSION_STATUSES)[number];

/** How the conversation behind a `brain_examples` row ended. */
export const BRAIN_EXAMPLE_OUTCOMES = ['qualified', 'scheduled', 'won', 'lost', 'disqualified', 'opted_out'] as const;
export type BrainExampleOutcome = (typeof BRAIN_EXAMPLE_OUTCOMES)[number];

/** Who wrote a `contact_memories` fact. */
export const CONTACT_MEMORY_SOURCES = ['extractor', 'human', 'lead_form'] as const;
export type ContactMemorySource = (typeof CONTACT_MEMORY_SOURCES)[number];

/** Outcome of one agent turn (`agent_runs.status`). */
export const AGENT_RUN_STATUSES = ['replied', 'handoff', 'skipped', 'error'] as const;
export type AgentRunStatus = (typeof AGENT_RUN_STATUSES)[number];

/** `contact_memories.key`: snake_case slug, 1–64 chars (DB check uses the same pattern). */
export const CONTACT_MEMORY_KEY_PATTERN = /^[a-z0-9_]{1,64}$/;
