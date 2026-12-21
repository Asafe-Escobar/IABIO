/**
 * All tables of AGENTS.md section 8.
 *
 * Conventions
 * - Every table has `id uuid`, `tenant_id uuid NOT NULL`, `created_at`, `updated_at`.
 *   Exceptions: `tenants`, whose `id` *is* the tenant id; the platform tables
 *   `platform_admins` (no tenant) and `audit_log` (tenant_id nullable).
 * - Every tenant-scoped table has `UNIQUE (tenant_id, id)`, and child → parent
 *   foreign keys are composite `(tenant_id, parent_id) → parent (tenant_id, id)`,
 *   so the database itself refuses links across tenants.
 * - `attributions` is immutable: a trigger (migration 0002) rejects UPDATE.
 */
import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  type PgTableExtraConfigValue,
  real,
  text,
  unique,
  uniqueIndex,
  uuid,
  vector,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import type {
  AccessLogAction,
  AuditAction,
  AccessLogResourceType,
  AgentConfig,
  AgentProfile,
  BrainEntryEvidence,
  BrainVersionMetrics,
  OnboardingAnswers,
  SecretHints,
} from '@crm/shared';
import { DEFAULT_HANDOFF_THRESHOLD, DEFAULT_TIMEZONE } from '@crm/shared';
import { id, timestamps, tstz } from './columns.js';
import type {
  AllergySeverity,
  AnamnesisStatus,
  ClinicalDocumentKind,
  ClinicalDocumentStatus,
  ContactAddress,
  ContactSex,
  PreConsultSummary,
  AppointmentStatus,
  AppointmentType as ClinicalAppointmentType,
  CdsAlert,
  CheckInAlertLevel,
  CareRouting,
  CheckInEscalationTarget,
  ClinicalAiAnalysis,
  ProfessionalRegistrationStatus,
  ClinicalNoteStatus,
  ClinicalSpecialty,
  ConsentKind,
  ExamSource,
  ExamStatus,
  MeasurementSource,
  PackageStatus,
  PaymentMethod,
  PaymentStatus,
  PrescriptionItem,
  PrescriptionKind,
  PrescriptionStatus,
  ReportStatus,
  WaitlistStatus,
} from '@crm/shared';
import {
  agentRunStatusEnum,
  businessSegmentEnum,
  connectionTestStatusEnum,
  integrationProviderEnum,
  mcpToolModeEnum,
  onboardingStatusEnum,
  attributionSourceEnum,
  brainEntrySourceEnum,
  agentStyleStatusEnum,
  authTokenKindEnum,
  tenantStatusEnum,
  brainEntryStatusEnum,
  brainEntryTypeEnum,
  brainExampleOutcomeEnum,
  brainVersionStatusEnum,
  contactMemorySourceEnum,
  consentSourceEnum,
  dataSubjectRequestStatusEnum,
  dataSubjectRequestTypeEnum,
  conversationStatusEnum,
  conversionEventNameEnum,
  conversionPlatformEnum,
  conversionStatusEnum,
  deliveryStatusEnum,
  followupStatusEnum,
  handoffReasonEnum,
  healthActionEnum,
  healthSignalEnum,
  instanceStatusEnum,
  messageAuthorEnum,
  messageDirectionEnum,
  messageTypeEnum,
  ownerTypeEnum,
  pipelineStageEnum,
  reviewerVerdictEnum,
  tenantPlanEnum,
  userRoleEnum,
} from './enums.js';

/**
 * Safety net for anonymized text (mined brain entries, examples): rejects
 * anything that looks like a phone number (11+ digit-ish chars, also catches CPF)
 * or an e-mail. The miner must anonymize first; this only stops leaks.
 */
const noPii = (column: unknown) =>
  sql`${column} !~ '\\+?\\d[\\d\\s().-]{9,}\\d' and ${column} !~* '[^\\s@]+@[^\\s@]+\\.[a-z]{2,}'`;

/** Embedding size of `knowledge_chunks.embedding` (e.g. Voyage voyage-3 = 1024). */
export const EMBEDDING_DIMENSIONS = 1024;

const tenantId = () =>
  uuid('tenant_id')
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' });

// ---------------------------------------------------------------------------
// tenants / users
// ---------------------------------------------------------------------------
export const tenants = pgTable('tenants', {
  id: id(),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  plan: tenantPlanEnum('plan').notNull().default('trial'),
  timezone: text('timezone').notNull().default(DEFAULT_TIMEZONE),
  agentConfig: jsonb('agent_config').$type<AgentConfig>().notNull().default(sql`'{"qualificationCriteria":[]}'::jsonb`),
  handoffThreshold: integer('handoff_threshold').notNull().default(DEFAULT_HANDOFF_THRESHOLD),
  /**
   * The AI answers leads only when true. Can only be turned on once the tenant
   * has a submitted onboarding form (trigger `tenants_ai_requires_onboarding`).
   */
  aiEnabled: boolean('ai_enabled').notNull().default(false),
  /** `suspended`: users cannot log in, the agent and sending stop (super admin only). */
  status: tenantStatusEnum('status').notNull().default('active'),
  suspendedAt: tstz('suspended_at'),
  suspendedReason: text('suspended_reason'),
  ...timestamps(),
}, (t) => [
  check('tenants_handoff_threshold_range', sql`${t.handoffThreshold} between 0 and 100`),
  check('tenants_suspended_has_suspended_at', sql`${t.status} <> 'suspended' or ${t.suspendedAt} is not null`),
]).enableRLS();

export const users = pgTable('users', {
  id: id(),
  tenantId: tenantId(),
  name: text('name').notNull(),
  /** Always stored lower-cased; unique across the system (login by e-mail). */
  email: text('email').notNull(),
  passwordHash: text('password_hash').notNull(),
  role: userRoleEnum('role').notNull().default('agent'),
  online: boolean('online').notNull().default(false),
  active: boolean('active').notNull().default(true),
  /** Set for invited users / masters created by the super admin: change on first login. */
  mustChangePassword: boolean('must_change_password').notNull().default(false),
  passwordChangedAt: tstz('password_changed_at'),
  /**
   * Set on the proxy user (role admin, no login) the super admin acts as inside
   * this tenant, so FKs like approved_by / access_logs.user_id keep working.
   */
  platformAdminId: uuid('platform_admin_id').references((): AnyPgColumn => platformAdmins.id),
  lastLoginAt: tstz('last_login_at'),
  /** JWTs issued before this are refused (password reset, 2FA disabled): kills old sessions. */
  sessionsValidAfter: tstz('sessions_valid_after'),
  /** Invited and not accepted yet (cannot log in until the invite link is used). */
  invitationPending: boolean('invitation_pending').notNull().default(false),
  /** TOTP (optional for users): secret AES-GCM encrypted by the API, null until enrolled. */
  totpSecret: text('totp_secret'),
  totpEnabledAt: tstz('totp_enabled_at'),
  /** Last accepted TOTP time step (unix / 30): a code is never accepted twice. */
  totpLastStep: integer('totp_last_step'),
  /** Clinical director: a doctor who may read every doctor's records in the institution. */
  clinicalDirector: boolean('clinical_director').notNull().default(false),
  /** For role `patient`: the contact (the person) this portal login belongs to. */
  patientContactId: uuid('patient_contact_id'),
  /** For role `doctor`: the clinical profession (physician, nutritionist, nurse). */
  clinicalSpecialty: text('clinical_specialty').$type<ClinicalSpecialty>(),
  ...timestamps(),
}, (t) => [
  unique('users_tenant_id_id_key').on(t.tenantId, t.id),
  unique('users_tenant_platform_admin_key').on(t.tenantId, t.platformAdminId),
  index('users_tenant_patient_idx').on(t.tenantId, t.patientContactId),
  uniqueIndex('users_email_key').on(t.email),
  check('users_email_lowercase', sql`${t.email} = lower(${t.email})`),
  check('users_totp_enabled_has_secret', sql`${t.totpEnabledAt} is null or ${t.totpSecret} is not null`),
  index('users_tenant_role_idx').on(t.tenantId, t.role, t.online),
]).enableRLS();

// ---------------------------------------------------------------------------
// WhatsApp (sections 3 and 5)
// ---------------------------------------------------------------------------
/** Ramp snapshot from the gateway (cache for the screen). */
export interface InstanceRampCache {
  tier?: number;
  maxNewConversationsPerDay?: number;
  maxMessagesPerMinute?: number;
  newConversationsToday?: number;
  [key: string]: unknown;
}

/**
 * Light cache of the gateway's instances (docs/gateway-split.md). The gateway
 * (own repo and database) owns numbers, sessions and the Number Guard; `id` is
 * the gateway's instance id, filled from its API/webhooks.
 */
export const whatsappInstances = pgTable('whatsapp_instances', {
  id: id(),
  tenantId: tenantId(),
  label: text('label'),
  /** E.164, null until paired. */
  phone: text('phone'),
  status: instanceStatusEnum('status').notNull().default('DISCONNECTED'),
  /** Number Guard summary from the gateway, e.g. ok | throttled | paused. */
  healthStatus: text('health_status'),
  ramp: jsonb('ramp').$type<InstanceRampCache>(),
  /** 24 h counters from the gateway (sent, failed, inbound...). */
  counters: jsonb('counters').$type<Record<string, number>>(),
  lastEventAt: tstz('last_event_at'),
  ...timestamps(),
}, (t) => [
  unique('whatsapp_instances_tenant_id_id_key').on(t.tenantId, t.id),
]).enableRLS();

/** Gateway webhooks already processed (idempotency by `eventId` = `id`). */
export const gatewayWebhookEvents = pgTable('gateway_webhook_events', {
  /** The gateway's `eventId`. */
  id: uuid('id').primaryKey(),
  tenantId: tenantId(),
  type: text('type').notNull(),
  receivedAt: tstz('received_at').notNull().defaultNow(),
  ...timestamps(),
}, (t) => [
  index('gateway_webhook_events_received_idx').on(t.receivedAt),
]).enableRLS();

// ---------------------------------------------------------------------------
// CRM
// ---------------------------------------------------------------------------
export const contacts = pgTable('contacts', {
  id: id(),
  tenantId: tenantId(),
  name: text('name'),
  phoneE164: text('phone_e164').notNull(),
  email: text('email'),
  city: text('city'),
  tags: text('tags').array().notNull().default(sql`'{}'::text[]`),
  consentContact: boolean('consent_contact').notNull().default(false),
  consentSource: consentSourceEnum('consent_source'),
  /** LGPD legal basis (section 11). */
  legalBasis: text('legal_basis'),
  optedOut: boolean('opted_out').notNull().default(false),
  optedOutAt: tstz('opted_out_at'),
  /** Patient registration (PEP): 11 digits, check digits validated by the API, unique per tenant. */
  cpf: text('cpf'),
  /** ISO calendar date YYYY-MM-DD; never in the future. */
  birthDate: date('birth_date', { mode: 'string' }),
  sex: text('sex').$type<ContactSex>(),
  address: jsonb('address').$type<ContactAddress>(),
  guardianName: text('guardian_name'),
  guardianPhone: text('guardian_phone'),
  emergencyContactName: text('emergency_contact_name'),
  emergencyContactPhone: text('emergency_contact_phone'),
  insuranceName: text('insurance_name'),
  insuranceNumber: text('insurance_number'),
  ...timestamps(),
}, (t) => [
  unique('contacts_tenant_id_id_key').on(t.tenantId, t.id),
  uniqueIndex('contacts_tenant_phone_key').on(t.tenantId, t.phoneE164),
  uniqueIndex('contacts_tenant_cpf_key')
    .on(t.tenantId, t.cpf)
    .where(sql`${t.cpf} is not null`),
  check('contacts_phone_e164_format', sql`${t.phoneE164} ~ '^\\+[1-9][0-9]{7,14}$'`),
  check('contacts_opted_out_at', sql`(not ${t.optedOut}) or ${t.optedOutAt} is not null`),
  check('contacts_cpf_format', sql`${t.cpf} is null or ${t.cpf} ~ '^[0-9]{11}$'`),
  check('contacts_birth_date_not_future', sql`${t.birthDate} is null or ${t.birthDate} <= (now() at time zone 'America/Sao_Paulo')::date`),
  check('contacts_sex_valid', sql`${t.sex} is null or ${t.sex} in ('female', 'male', 'other', 'not_informed')`),
]).enableRLS();

export const opportunities = pgTable('opportunities', {
  id: id(),
  tenantId: tenantId(),
  contactId: uuid('contact_id').notNull(),
  stage: pipelineStageEnum('stage').notNull().default('NEW'),
  score: integer('score').notNull().default(0),
  estimatedValue: numeric('estimated_value', { precision: 14, scale: 2, mode: 'number' }),
  ownerType: ownerTypeEnum('owner_type').notNull().default('ai'),
  ownerUserId: uuid('owner_user_id'),
  lostReason: text('lost_reason'),
  stageChangedAt: tstz('stage_changed_at').notNull().defaultNow(),
  ...timestamps(),
}, (t) => [
  unique('opportunities_tenant_id_id_key').on(t.tenantId, t.id),
  // Target of lead_touches' FK: a touch's contact must be its opportunity's contact.
  unique('opportunities_tenant_id_id_contact_key').on(t.tenantId, t.id, t.contactId),
  foreignKey({
    name: 'opportunities_contact_fk',
    columns: [t.tenantId, t.contactId],
    foreignColumns: [contacts.tenantId, contacts.id],
  }).onDelete('cascade'),
  foreignKey({
    name: 'opportunities_owner_user_fk',
    columns: [t.tenantId, t.ownerUserId],
    foreignColumns: [users.tenantId, users.id],
  }),
  check('opportunities_score_range', sql`${t.score} between 0 and 100`),
  check(
    'opportunities_lost_reason_required',
    sql`${t.stage} not in ('LOST', 'DISQUALIFIED') or (${t.lostReason} is not null and length(trim(${t.lostReason})) > 0)`,
  ),
  index('opportunities_tenant_stage_idx').on(t.tenantId, t.stage),
  index('opportunities_tenant_contact_idx').on(t.tenantId, t.contactId),
]).enableRLS();

/** Immutable after insert (trigger `attributions_immutable`). */
export const attributions = pgTable('attributions', {
  id: id(),
  tenantId: tenantId(),
  opportunityId: uuid('opportunity_id').notNull(),
  source: attributionSourceEnum('source').notNull(),
  /** Platform lead id (Meta `leadgen_id`, Google `lead_id`): webhook idempotency. */
  externalLeadId: text('external_lead_id'),
  campaignId: text('campaign_id'),
  adsetId: text('adset_id'),
  adId: text('ad_id'),
  adgroupId: text('adgroup_id'),
  formId: text('form_id'),
  keyword: text('keyword'),
  gclid: text('gclid'),
  ctwaClid: text('ctwa_clid'),
  /** Meta ad `source_id` from click-to-WhatsApp contextInfo. */
  sourceId: text('source_id'),
  sourceUrl: text('source_url'),
  headline: text('headline'),
  body: text('body'),
  utmSource: text('utm_source'),
  utmMedium: text('utm_medium'),
  utmCampaign: text('utm_campaign'),
  utmTerm: text('utm_term'),
  utmContent: text('utm_content'),
  trackingCode: text('tracking_code'),
  raw: jsonb('raw').$type<unknown>(),
  ...timestamps(),
}, (t) => [
  uniqueIndex('attributions_opportunity_key').on(t.opportunityId),
  foreignKey({
    name: 'attributions_opportunity_fk',
    columns: [t.tenantId, t.opportunityId],
    foreignColumns: [opportunities.tenantId, opportunities.id],
  }).onDelete('cascade'),
  index('attributions_tenant_campaign_idx').on(t.tenantId, t.source, t.campaignId),
  uniqueIndex('attributions_tenant_source_external_lead_key')
    .on(t.tenantId, t.source, t.externalLeadId)
    .where(sql`${t.externalLeadId} is not null`),
]).enableRLS();

/**
 * Tracking codes for Google landing pages with a wa.me button (section 6):
 * gclid + UTMs are stored before the redirect and linked to the code that goes
 * in the pre-filled message.
 */
export const trackingCodes = pgTable('tracking_codes', {
  id: id(),
  tenantId: tenantId(),
  code: text('code').notNull(),
  gclid: text('gclid'),
  campaignId: text('campaign_id'),
  adgroupId: text('adgroup_id'),
  keyword: text('keyword'),
  utmSource: text('utm_source'),
  utmMedium: text('utm_medium'),
  utmCampaign: text('utm_campaign'),
  utmTerm: text('utm_term'),
  utmContent: text('utm_content'),
  landingUrl: text('landing_url'),
  raw: jsonb('raw').$type<unknown>(),
  consumedAt: tstz('consumed_at'),
  ...timestamps(),
}, (t) => [
  unique('tracking_codes_tenant_id_id_key').on(t.tenantId, t.id),
  // Look codes up with the tenant resolved from the instance that received the message.
  uniqueIndex('tracking_codes_tenant_code_key').on(t.tenantId, t.code),
]).enableRLS();

/**
 * Every later lead entry (form / ad click) that lands on an already-open
 * opportunity, without touching its immutable attribution. Append-only
 * (trigger `lead_touches_append_only` blocks UPDATE; DELETE stays allowed on
 * purpose so tenant/contact cascades and LGPD erasure can remove rows).
 * `updated_at` exists only for schema uniformity and never changes.
 * `external_lead_id` dedupes webhooks. `contact_id` is pinned to the
 * opportunity's contact by the composite FK `lead_touches_opportunity_contact_fk`.
 */
export const leadTouches = pgTable('lead_touches', {
  id: id(),
  tenantId: tenantId(),
  opportunityId: uuid('opportunity_id').notNull(),
  contactId: uuid('contact_id').notNull(),
  source: attributionSourceEnum('source').notNull(),
  externalLeadId: text('external_lead_id'),
  raw: jsonb('raw').$type<unknown>(),
  ...timestamps(),
}, (t) => [
  foreignKey({
    name: 'lead_touches_opportunity_contact_fk',
    columns: [t.tenantId, t.opportunityId, t.contactId],
    foreignColumns: [opportunities.tenantId, opportunities.id, opportunities.contactId],
  }).onDelete('cascade'),
  foreignKey({
    name: 'lead_touches_contact_fk',
    columns: [t.tenantId, t.contactId],
    foreignColumns: [contacts.tenantId, contacts.id],
  }).onDelete('cascade'),
  uniqueIndex('lead_touches_tenant_source_external_lead_key')
    .on(t.tenantId, t.source, t.externalLeadId)
    .where(sql`${t.externalLeadId} is not null`),
  index('lead_touches_tenant_opportunity_idx').on(t.tenantId, t.opportunityId, t.createdAt),
]).enableRLS();

export const conversations = pgTable('conversations', {
  id: id(),
  tenantId: tenantId(),
  contactId: uuid('contact_id').notNull(),
  instanceId: uuid('instance_id'),
  status: conversationStatusEnum('status').notNull().default('ai'),
  lastInboundAt: tstz('last_inbound_at'),
  lastOutboundAt: tstz('last_outbound_at'),
  /** Rolling summary written by the fast model once the conversation exceeds 20 messages. */
  summary: text('summary'),
  /**
   * Last message covered by `summary` (a message of this same conversation, FK
   * `conversations_summarized_until_fk`). Messages after it go to the prompt verbatim.
   */
  summarizedUntilMessageId: uuid('summarized_until_message_id'),
  /** AI turns so far (limit 40 per conversation, section 7.1). */
  aiTurnCount: integer('ai_turn_count').notNull().default(0),
  ...timestamps(),
  // Explicit return type: conversations ↔ messages reference each other.
}, (t): PgTableExtraConfigValue[] => [
  unique('conversations_tenant_id_id_key').on(t.tenantId, t.id),
  foreignKey({
    name: 'conversations_contact_fk',
    columns: [t.tenantId, t.contactId],
    foreignColumns: [contacts.tenantId, contacts.id],
  }).onDelete('cascade'),
  foreignKey({
    name: 'conversations_summarized_until_fk',
    columns: [t.tenantId, t.id, t.summarizedUntilMessageId],
    foreignColumns: [messages.tenantId, messages.conversationId, messages.id],
  }),
  index('conversations_tenant_contact_idx').on(t.tenantId, t.contactId),
  index('conversations_tenant_status_idx').on(t.tenantId, t.status, t.lastInboundAt),
]).enableRLS();

export const messages = pgTable('messages', {
  id: id(),
  tenantId: tenantId(),
  conversationId: uuid('conversation_id').notNull(),
  direction: messageDirectionEnum('direction').notNull(),
  author: messageAuthorEnum('author').notNull(),
  /** Human author of an outbound message, when `author = 'human'`. */
  authorUserId: uuid('author_user_id'),
  type: messageTypeEnum('type').notNull().default('text'),
  text: text('text'),
  mediaUrl: text('media_url'),
  transcription: text('transcription'),
  deliveryStatus: deliveryStatusEnum('delivery_status').notNull(),
  waMessageId: text('wa_message_id'),
  raw: jsonb('raw').$type<unknown>(),
  ...timestamps(),
}, (t) => [
  foreignKey({
    name: 'messages_conversation_fk',
    columns: [t.tenantId, t.conversationId],
    foreignColumns: [conversations.tenantId, conversations.id],
  }).onDelete('cascade'),
  foreignKey({
    name: 'messages_author_user_fk',
    columns: [t.tenantId, t.authorUserId],
    foreignColumns: [users.tenantId, users.id],
  }),
  unique('messages_tenant_id_id_key').on(t.tenantId, t.id),
  // Lets other tables require "a message of this conversation" (summary cursor, agent_runs trigger).
  unique('messages_tenant_conversation_id_key').on(t.tenantId, t.conversationId, t.id),
  index('messages_tenant_conversation_idx').on(t.tenantId, t.conversationId, t.createdAt),
  uniqueIndex('messages_conversation_wa_id_key').on(t.conversationId, t.waMessageId),
  // Inbound dedupe across conversations (gateway redelivery). WhatsApp ids are random
  // per message, so a collision between two leads of one tenant is not a real concern.
  uniqueIndex('messages_tenant_inbound_wa_id_key')
    .on(t.tenantId, t.waMessageId)
    .where(sql`${t.direction} = 'inbound' and ${t.waMessageId} is not null`),
  check(
    'messages_author_direction',
    sql`(${t.direction} = 'inbound' and ${t.author} = 'lead') or (${t.direction} = 'outbound' and ${t.author} in ('ai', 'human'))`,
  ),
]).enableRLS();

export const qualifications = pgTable('qualifications', {
  id: id(),
  tenantId: tenantId(),
  opportunityId: uuid('opportunity_id').notNull(),
  field: text('field').notNull(),
  value: text('value').notNull(),
  confidence: real('confidence').notNull().default(1),
  ...timestamps(),
}, (t) => [
  foreignKey({
    name: 'qualifications_opportunity_fk',
    columns: [t.tenantId, t.opportunityId],
    foreignColumns: [opportunities.tenantId, opportunities.id],
  }).onDelete('cascade'),
  uniqueIndex('qualifications_opportunity_field_key').on(t.opportunityId, t.field),
  check('qualifications_confidence_range', sql`${t.confidence} between 0 and 1`),
]).enableRLS();

/**
 * LGPD access audit (section 11): who read/exported/changed which conversation,
 * contact, etc. Append-only: UPDATE is rejected by trigger `access_logs_append_only`.
 * DELETE is deliberately not blocked: the tenant cascade must still work.
 * `resource_id` deliberately has no foreign key, so the trail (including 'delete'
 * rows) survives the erasure of the resource. Write it with the tenant from the
 * authenticated context only.
 * `user_id` → users has no ON DELETE: users are deactivated (`active = false`), not deleted.
 */
export const accessLogs = pgTable('access_logs', {
  id: id(),
  tenantId: tenantId(),
  userId: uuid('user_id').notNull(),
  action: text('action').$type<AccessLogAction | (string & {})>().notNull(),
  resourceType: text('resource_type').$type<AccessLogResourceType | (string & {})>().notNull(),
  resourceId: uuid('resource_id'),
  ip: text('ip'),
  userAgent: text('user_agent'),
  ...timestamps(),
}, (t) => [
  foreignKey({
    name: 'access_logs_user_fk',
    columns: [t.tenantId, t.userId],
    foreignColumns: [users.tenantId, users.id],
  }),
  index('access_logs_resource_idx').on(t.tenantId, t.resourceType, t.resourceId, t.createdAt),
  index('access_logs_user_idx').on(t.tenantId, t.userId, t.createdAt),
  check('access_logs_action_not_empty', sql`length(${t.action}) > 0`),
  check('access_logs_resource_type_not_empty', sql`length(${t.resourceType}) > 0`),
]).enableRLS();

/**
 * LGPD data subject requests (erasure, access…). Survives the erasure it records:
 * `contact_id` has no foreign key and the phone is kept only as an HMAC-SHA256
 * (`hashPhoneForAudit` from @crm/shared, keyed with the PII_HASH_PEPPER secret).
 */
export const dataSubjectRequests = pgTable('data_subject_requests', {
  id: id(),
  tenantId: tenantId(),
  contactId: uuid('contact_id'),
  phoneHash: text('phone_hash'),
  requestType: dataSubjectRequestTypeEnum('request_type').notNull(),
  status: dataSubjectRequestStatusEnum('status').notNull().default('pending'),
  requestedByUserId: uuid('requested_by_user_id'),
  requestedAt: tstz('requested_at').notNull().defaultNow(),
  executedAt: tstz('executed_at'),
  notes: text('notes'),
  ...timestamps(),
}, (t) => [
  foreignKey({
    name: 'data_subject_requests_requested_by_fk',
    columns: [t.tenantId, t.requestedByUserId],
    foreignColumns: [users.tenantId, users.id],
  }),
  index('data_subject_requests_tenant_status_idx').on(t.tenantId, t.status, t.requestedAt),
  index('data_subject_requests_tenant_contact_idx').on(t.tenantId, t.contactId),
  check('data_subject_requests_executed_at', sql`${t.status} <> 'completed' or ${t.executedAt} is not null`),
]).enableRLS();

// ---------------------------------------------------------------------------
// Agent
// ---------------------------------------------------------------------------
export interface ToolCallRecord {
  name: string;
  input: unknown;
  output?: unknown;
  error?: string;
  latencyMs?: number;
}

export const agentRuns = pgTable('agent_runs', {
  id: id(),
  tenantId: tenantId(),
  conversationId: uuid('conversation_id').notNull(),
  opportunityId: uuid('opportunity_id'),
  /** Inbound message that started the turn (a message of this conversation). */
  triggerMessageId: uuid('trigger_message_id'),
  status: agentRunStatusEnum('status'),
  /** Generation attempts in the turn (1 + reviewer retries, max 3). */
  attempts: integer('attempts').notNull().default(1),
  error: text('error'),
  model: text('model'),
  promptVersion: text('prompt_version').notNull(),
  /** `brain_versions.version` used in the turn (null = no brain yet). */
  brainVersion: integer('brain_version'),
  /** `agent_profiles.version` used in the turn. */
  agentProfileVersion: integer('agent_profile_version'),
  /** Extended-thinking output. Never sent to the lead. */
  thinking: text('thinking'),
  toolCalls: jsonb('tool_calls').$type<ToolCallRecord[]>().notNull().default(sql`'[]'::jsonb`),
  output: text('output'),
  reviewerVerdict: reviewerVerdictEnum('reviewer_verdict'),
  reviewerNotes: text('reviewer_notes'),
  tokensIn: integer('tokens_in').notNull().default(0),
  tokensOut: integer('tokens_out').notNull().default(0),
  cacheReadTokens: integer('cache_read_tokens').notNull().default(0),
  cacheWriteTokens: integer('cache_write_tokens').notNull().default(0),
  costUsd: numeric('cost_usd', { precision: 12, scale: 6, mode: 'number' }).notNull().default(0),
  latencyMs: integer('latency_ms'),
  ...timestamps(),
}, (t) => [
  foreignKey({
    name: 'agent_runs_conversation_fk',
    columns: [t.tenantId, t.conversationId],
    foreignColumns: [conversations.tenantId, conversations.id],
  }).onDelete('cascade'),
  foreignKey({
    name: 'agent_runs_opportunity_fk',
    columns: [t.tenantId, t.opportunityId],
    foreignColumns: [opportunities.tenantId, opportunities.id],
  }).onDelete('cascade'),
  foreignKey({
    name: 'agent_runs_trigger_message_fk',
    columns: [t.tenantId, t.conversationId, t.triggerMessageId],
    foreignColumns: [messages.tenantId, messages.conversationId, messages.id],
  }).onDelete('cascade'),
  foreignKey({
    name: 'agent_runs_brain_version_fk',
    columns: [t.tenantId, t.brainVersion],
    foreignColumns: [brainVersions.tenantId, brainVersions.version],
  }),
  foreignKey({
    name: 'agent_runs_agent_profile_version_fk',
    columns: [t.tenantId, t.agentProfileVersion],
    foreignColumns: [agentProfiles.tenantId, agentProfiles.version],
  }),
  index('agent_runs_tenant_conversation_idx').on(t.tenantId, t.conversationId, t.createdAt),
  index('agent_runs_tenant_brain_version_idx').on(t.tenantId, t.brainVersion, t.createdAt),
  check('agent_runs_attempts_range', sql`${t.attempts} between 1 and 10`),
  check(
    'agent_runs_tokens_non_negative',
    sql`${t.tokensIn} >= 0 and ${t.tokensOut} >= 0 and ${t.cacheReadTokens} >= 0 and ${t.cacheWriteTokens} >= 0`,
  ),
  check('agent_runs_error_status', sql`${t.status} is distinct from 'error' or ${t.error} is not null`),
]).enableRLS();

export const handoffs = pgTable('handoffs', {
  id: id(),
  tenantId: tenantId(),
  opportunityId: uuid('opportunity_id').notNull(),
  conversationId: uuid('conversation_id'),
  reason: handoffReasonEnum('reason').notNull(),
  summary: text('summary').notNull(),
  assignedUserId: uuid('assigned_user_id'),
  assignedAt: tstz('assigned_at'),
  acceptedAt: tstz('accepted_at'),
  ...timestamps(),
}, (t) => [
  foreignKey({
    name: 'handoffs_opportunity_fk',
    columns: [t.tenantId, t.opportunityId],
    foreignColumns: [opportunities.tenantId, opportunities.id],
  }).onDelete('cascade'),
  foreignKey({
    name: 'handoffs_conversation_fk',
    columns: [t.tenantId, t.conversationId],
    foreignColumns: [conversations.tenantId, conversations.id],
  }).onDelete('cascade'),
  foreignKey({
    name: 'handoffs_assigned_user_fk',
    columns: [t.tenantId, t.assignedUserId],
    foreignColumns: [users.tenantId, users.id],
  }),
  index('handoffs_tenant_pending_idx').on(t.tenantId, t.acceptedAt, t.createdAt),
  index('handoffs_tenant_opportunity_idx').on(t.tenantId, t.opportunityId),
]).enableRLS();

export const followups = pgTable('followups', {
  id: id(),
  tenantId: tenantId(),
  opportunityId: uuid('opportunity_id').notNull(),
  dueAt: tstz('due_at').notNull(),
  status: followupStatusEnum('status').notNull().default('pending'),
  attemptNumber: integer('attempt_number').notNull().default(1),
  note: text('note'),
  sentAt: tstz('sent_at'),
  ...timestamps(),
}, (t) => [
  foreignKey({
    name: 'followups_opportunity_fk',
    columns: [t.tenantId, t.opportunityId],
    foreignColumns: [opportunities.tenantId, opportunities.id],
  }).onDelete('cascade'),
  index('followups_due_idx').on(t.status, t.dueAt),
  index('followups_tenant_opportunity_idx').on(t.tenantId, t.opportunityId),
  check('followups_attempt_range', sql`${t.attemptNumber} between 1 and 2`),
]).enableRLS();

// ---------------------------------------------------------------------------
// Knowledge base (RAG)
// ---------------------------------------------------------------------------
export const knowledgeDocs = pgTable('knowledge_docs', {
  id: id(),
  tenantId: tenantId(),
  title: text('title').notNull(),
  content: text('content').notNull(),
  sourceUrl: text('source_url'),
  active: boolean('active').notNull().default(true),
  ...timestamps(),
}, (t) => [
  unique('knowledge_docs_tenant_id_id_key').on(t.tenantId, t.id),
  index('knowledge_docs_tenant_idx').on(t.tenantId, t.active),
]).enableRLS();

export const knowledgeChunks = pgTable('knowledge_chunks', {
  id: id(),
  tenantId: tenantId(),
  docId: uuid('doc_id').notNull(),
  chunkIndex: integer('chunk_index').notNull(),
  chunk: text('chunk').notNull(),
  embedding: vector('embedding', { dimensions: EMBEDDING_DIMENSIONS }),
  tokenCount: integer('token_count'),
  ...timestamps(),
}, (t) => [
  foreignKey({
    name: 'knowledge_chunks_doc_fk',
    columns: [t.tenantId, t.docId],
    foreignColumns: [knowledgeDocs.tenantId, knowledgeDocs.id],
  }).onDelete('cascade'),
  uniqueIndex('knowledge_chunks_doc_index_key').on(t.docId, t.chunkIndex),
  index('knowledge_chunks_tenant_idx').on(t.tenantId),
  // Global HNSW index; tenant_id is filtered after the ANN scan, so a small tenant may get fewer
  // than k rows. On pgvector >= 0.8 run `SET LOCAL hnsw.iterative_scan = relaxed_order` in the search
  // transaction; partial index / partitioning per tenant later if needed.
  index('knowledge_chunks_embedding_hnsw_idx').using('hnsw', t.embedding.op('vector_cosine_ops')),
]).enableRLS();

// ---------------------------------------------------------------------------
// Agent brain (docs/agent-brain.md sections 3, 7 and 8)
// ---------------------------------------------------------------------------
/**
 * Business profile + persona, versioned. One row per version; at most one
 * active per tenant (`agent_profiles_one_active_per_tenant`). `profile` and
 * `version` are immutable (trigger `agent_profiles_immutable`): editing the
 * profile means inserting version n+1 and moving `is_active`, which keeps the
 * history. Learning settings stay in `tenants.agent_config.learning`.
 */
export const agentProfiles = pgTable('agent_profiles', {
  id: id(),
  tenantId: tenantId(),
  version: integer('version').notNull(),
  profile: jsonb('profile').$type<AgentProfile>().notNull(),
  isActive: boolean('is_active').notNull().default(false),
  createdBy: uuid('created_by'),
  note: text('note'),
  activatedAt: tstz('activated_at'),
  ...timestamps(),
}, (t) => [
  unique('agent_profiles_tenant_id_id_key').on(t.tenantId, t.id),
  unique('agent_profiles_tenant_version_key').on(t.tenantId, t.version),
  uniqueIndex('agent_profiles_one_active_per_tenant').on(t.tenantId).where(sql`${t.isActive}`),
  foreignKey({
    name: 'agent_profiles_created_by_fk',
    columns: [t.tenantId, t.createdBy],
    foreignColumns: [users.tenantId, users.id],
  }),
  check('agent_profiles_version_positive', sql`${t.version} >= 1`),
  check('agent_profiles_active_has_activated_at', sql`not ${t.isActive} or ${t.activatedAt} is not null`),
]).enableRLS();

/**
 * Brain versions. Each approval produces version n+1, listed with its entries
 * in `brain_version_entries`. `canary` goes to `rollout_percent` of the
 * conversations; at most one `active` and one `canary` per tenant.
 */
export const brainVersions = pgTable('brain_versions', {
  id: id(),
  tenantId: tenantId(),
  version: integer('version').notNull(),
  status: brainVersionStatusEnum('status').notNull().default('draft'),
  rolloutPercent: integer('rollout_percent').notNull().default(10),
  metrics: jsonb('metrics').$type<BrainVersionMetrics>().notNull().default(sql`'{"conversations":0}'::jsonb`),
  createdBy: uuid('created_by'),
  note: text('note'),
  activatedAt: tstz('activated_at'),
  retiredAt: tstz('retired_at'),
  ...timestamps(),
}, (t) => [
  unique('brain_versions_tenant_id_id_key').on(t.tenantId, t.id),
  unique('brain_versions_tenant_version_key').on(t.tenantId, t.version),
  uniqueIndex('brain_versions_one_active_per_tenant').on(t.tenantId).where(sql`${t.status} = 'active'`),
  uniqueIndex('brain_versions_one_canary_per_tenant').on(t.tenantId).where(sql`${t.status} = 'canary'`),
  foreignKey({
    name: 'brain_versions_created_by_fk',
    columns: [t.tenantId, t.createdBy],
    foreignColumns: [users.tenantId, users.id],
  }),
  check('brain_versions_version_positive', sql`${t.version} >= 1`),
  check('brain_versions_rollout_range', sql`${t.rolloutPercent} between 0 and 100`),
  check('brain_versions_active_has_activated_at', sql`${t.status} <> 'active' or ${t.activatedAt} is not null`),
  check('brain_versions_retired_has_retired_at', sql`${t.status} <> 'retired' or ${t.retiredAt} is not null`),
]).enableRLS();

/**
 * Learned or manual brain entries. `fact` and `gap` can never be approved
 * without a human (`brain_entries_human_approval`: approved_by required);
 * `playbook` / `example` may be auto-approved (approved_by null) in learning
 * mode `auto`. `brain_version` is the version the approval created. Entries are
 * never deleted by the app: `retired` keeps the history. `evidence_count` is
 * bumped by mining dedupe instead of inserting a near-duplicate.
 */
export const brainEntries = pgTable('brain_entries', {
  id: id(),
  tenantId: tenantId(),
  type: brainEntryTypeEnum('type').notNull(),
  status: brainEntryStatusEnum('status').notNull().default('proposed'),
  source: brainEntrySourceEnum('source').notNull(),
  /** Short label: the question (fact/gap), the situation (playbook). */
  title: text('title'),
  content: text('content').notNull(),
  embedding: vector('embedding', { dimensions: EMBEDDING_DIMENSIONS }),
  evidence: jsonb('evidence').$type<BrainEntryEvidence>().notNull().default(sql`'{}'::jsonb`),
  evidenceCount: integer('evidence_count').notNull().default(1),
  approvedBy: uuid('approved_by'),
  approvedAt: tstz('approved_at'),
  brainVersion: integer('brain_version'),
  retiredAt: tstz('retired_at'),
  retiredReason: text('retired_reason'),
  ...timestamps(),
}, (t) => [
  unique('brain_entries_tenant_id_id_key').on(t.tenantId, t.id),
  foreignKey({
    name: 'brain_entries_approved_by_fk',
    columns: [t.tenantId, t.approvedBy],
    foreignColumns: [users.tenantId, users.id],
  }),
  foreignKey({
    name: 'brain_entries_brain_version_fk',
    columns: [t.tenantId, t.brainVersion],
    foreignColumns: [brainVersions.tenantId, brainVersions.version],
  }),
  index('brain_entries_tenant_status_type_idx').on(t.tenantId, t.status, t.type),
  // Same caveat as knowledge_chunks: global HNSW, filter tenant/status after the scan.
  index('brain_entries_embedding_hnsw_idx').using('hnsw', t.embedding.op('vector_cosine_ops')),
  check('brain_entries_content_not_empty', sql`length(btrim(${t.content})) > 0`),
  check('brain_entries_evidence_count_non_negative', sql`${t.evidenceCount} >= 0`),
  check('brain_entries_approved_has_approved_at', sql`${t.status} <> 'approved' or ${t.approvedAt} is not null`),
  check(
    'brain_entries_human_approval',
    sql`${t.type} not in ('fact', 'gap') or ${t.approvedAt} is null or ${t.approvedBy} is not null`,
  ),
  check('brain_entries_retired_has_retired_at', sql`${t.status} <> 'retired' or ${t.retiredAt} is not null`),
  check(
    'brain_entries_mined_no_pii',
    sql`${t.source} <> 'mined' or (${noPii(t.content)} and (${t.title} is null or (${noPii(t.title)})))`,
  ),
]).enableRLS();

/** Entries included in each brain version. Append-only (trigger `brain_version_entries_append_only`). */
export const brainVersionEntries = pgTable('brain_version_entries', {
  id: id(),
  tenantId: tenantId(),
  brainVersion: integer('brain_version').notNull(),
  entryId: uuid('entry_id').notNull(),
  ...timestamps(),
}, (t) => [
  foreignKey({
    name: 'brain_version_entries_version_fk',
    columns: [t.tenantId, t.brainVersion],
    foreignColumns: [brainVersions.tenantId, brainVersions.version],
  }).onDelete('cascade'),
  foreignKey({
    name: 'brain_version_entries_entry_fk',
    columns: [t.tenantId, t.entryId],
    foreignColumns: [brainEntries.tenantId, brainEntries.id],
  }).onDelete('cascade'),
  uniqueIndex('brain_version_entries_version_entry_key').on(t.tenantId, t.brainVersion, t.entryId),
  index('brain_version_entries_entry_idx').on(t.tenantId, t.entryId),
]).enableRLS();

/**
 * Anonymized excerpts of real conversations (no phone, name or e-mail) used as
 * few-shot examples, retrieved by similarity. Removed with the source
 * conversation (LGPD erasure) and with the entry they belong to.
 */
export const brainExamples = pgTable('brain_examples', {
  id: id(),
  tenantId: tenantId(),
  entryId: uuid('entry_id'),
  sourceConversationId: uuid('source_conversation_id'),
  content: text('content').notNull(),
  embedding: vector('embedding', { dimensions: EMBEDDING_DIMENSIONS }),
  outcome: brainExampleOutcomeEnum('outcome').notNull(),
  active: boolean('active').notNull().default(true),
  ...timestamps(),
}, (t) => [
  unique('brain_examples_tenant_id_id_key').on(t.tenantId, t.id),
  foreignKey({
    name: 'brain_examples_entry_fk',
    columns: [t.tenantId, t.entryId],
    foreignColumns: [brainEntries.tenantId, brainEntries.id],
  }).onDelete('cascade'),
  foreignKey({
    name: 'brain_examples_source_conversation_fk',
    columns: [t.tenantId, t.sourceConversationId],
    foreignColumns: [conversations.tenantId, conversations.id],
  }).onDelete('cascade'),
  index('brain_examples_tenant_active_idx').on(t.tenantId, t.active),
  index('brain_examples_embedding_hnsw_idx').using('hnsw', t.embedding.op('vector_cosine_ops')),
  check('brain_examples_content_not_empty', sql`length(btrim(${t.content})) > 0`),
  check('brain_examples_no_pii', noPii(t.content)),
]).enableRLS();

/**
 * What the agent knows about a person, across conversations: one value per
 * `key` (snake_case slug, `CONTACT_MEMORY_KEY_PATTERN`) per contact; the
 * extractor upserts on `contact_memories_contact_key`. Erased with the contact.
 */
export const contactMemories = pgTable('contact_memories', {
  id: id(),
  tenantId: tenantId(),
  contactId: uuid('contact_id').notNull(),
  key: text('key').notNull(),
  value: text('value').notNull(),
  confidence: real('confidence').notNull().default(1),
  source: contactMemorySourceEnum('source').notNull().default('extractor'),
  sourceMessageId: uuid('source_message_id'),
  ...timestamps(),
}, (t) => [
  unique('contact_memories_tenant_id_id_key').on(t.tenantId, t.id),
  foreignKey({
    name: 'contact_memories_contact_fk',
    columns: [t.tenantId, t.contactId],
    foreignColumns: [contacts.tenantId, contacts.id],
  }).onDelete('cascade'),
  foreignKey({
    name: 'contact_memories_source_message_fk',
    columns: [t.tenantId, t.sourceMessageId],
    foreignColumns: [messages.tenantId, messages.id],
  }).onDelete('cascade'),
  uniqueIndex('contact_memories_contact_key').on(t.tenantId, t.contactId, t.key),
  check('contact_memories_key_format', sql`${t.key} ~ '^[a-z0-9_]{1,64}$'`),
  check('contact_memories_value_not_empty', sql`length(btrim(${t.value})) > 0`),
  check('contact_memories_confidence_range', sql`${t.confidence} between 0 and 1`),
]).enableRLS();

// ---------------------------------------------------------------------------
// Onboarding form and connectors (docs/onboarding-and-connectors.md)
// ---------------------------------------------------------------------------
/**
 * Onboarding form answers. At most one `draft` per tenant (autosave); submitting
 * turns it into `submitted` with version n (per tenant). A submitted row is
 * immutable (trigger `onboarding_submissions_immutable`) except for the
 * processing columns the profile job fills (`processed_at`, `processing_error`,
 * `agent_profile_version`). `form_version` = `ONBOARDING_FORM_VERSION` used.
 * A submitted row cannot be deleted while its tenant exists
 * (`onboarding_submissions_keep_submitted`), so `tenants.ai_enabled` never
 * outlives the form that allowed it; the tenant cascade still removes it.
 */
export const onboardingSubmissions = pgTable('onboarding_submissions', {
  id: id(),
  tenantId: tenantId(),
  status: onboardingStatusEnum('status').notNull().default('draft'),
  version: integer('version'),
  formVersion: integer('form_version').notNull(),
  segment: businessSegmentEnum('segment'),
  answers: jsonb('answers').$type<OnboardingAnswers>().notNull().default(sql`'{}'::jsonb`),
  createdBy: uuid('created_by'),
  submittedBy: uuid('submitted_by'),
  submittedAt: tstz('submitted_at'),
  processedAt: tstz('processed_at'),
  processingError: text('processing_error'),
  /** Profile version generated from this submission. */
  agentProfileVersion: integer('agent_profile_version'),
  ...timestamps(),
}, (t) => [
  unique('onboarding_submissions_tenant_id_id_key').on(t.tenantId, t.id),
  unique('onboarding_submissions_tenant_version_key').on(t.tenantId, t.version),
  uniqueIndex('onboarding_submissions_one_draft_per_tenant').on(t.tenantId).where(sql`${t.status} = 'draft'`),
  foreignKey({
    name: 'onboarding_submissions_created_by_fk',
    columns: [t.tenantId, t.createdBy],
    foreignColumns: [users.tenantId, users.id],
  }),
  foreignKey({
    name: 'onboarding_submissions_submitted_by_fk',
    columns: [t.tenantId, t.submittedBy],
    foreignColumns: [users.tenantId, users.id],
  }),
  foreignKey({
    name: 'onboarding_submissions_agent_profile_version_fk',
    columns: [t.tenantId, t.agentProfileVersion],
    foreignColumns: [agentProfiles.tenantId, agentProfiles.version],
  }),
  check('onboarding_submissions_form_version_positive', sql`${t.formVersion} >= 1`),
  check(
    'onboarding_submissions_status_fields',
    sql`(${t.status} = 'draft' and ${t.version} is null and ${t.submittedAt} is null)
      or (${t.status} = 'submitted' and ${t.version} >= 1 and ${t.submittedAt} is not null
          and ${t.submittedBy} is not null and ${t.segment} is not null)`,
  ),
  index('onboarding_submissions_tenant_submitted_idx').on(t.tenantId, t.submittedAt),
]).enableRLS();

/**
 * One row per (tenant, provider). Secrets live only in `secrets_ciphertext`
 * (AES-256-GCM envelope from `encryptSecrets(..., integrationAad(tenantId,
 * provider))`); the API returns `config` + `secret_hints` (last 4 chars and
 * change date per secret), never the secret.
 */
export const tenantIntegrations = pgTable('tenant_integrations', {
  id: id(),
  tenantId: tenantId(),
  provider: integrationProviderEnum('provider').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  /** Non-secret settings, validated by `INTEGRATION_CONFIG_SCHEMAS[provider]`. */
  config: jsonb('config').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
  secretsCiphertext: text('secrets_ciphertext'),
  secretHints: jsonb('secret_hints').$type<SecretHints>().notNull().default(sql`'{}'::jsonb`),
  lastTestStatus: connectionTestStatusEnum('last_test_status').notNull().default('untested'),
  lastTestedAt: tstz('last_tested_at'),
  lastTestError: text('last_test_error'),
  updatedBy: uuid('updated_by'),
  ...timestamps(),
}, (t) => [
  unique('tenant_integrations_tenant_id_id_key').on(t.tenantId, t.id),
  uniqueIndex('tenant_integrations_tenant_provider_key').on(t.tenantId, t.provider),
  foreignKey({
    name: 'tenant_integrations_updated_by_fk',
    columns: [t.tenantId, t.updatedBy],
    foreignColumns: [users.tenantId, users.id],
  }),
  check('tenant_integrations_ciphertext_format', sql`${t.secretsCiphertext} is null or ${t.secretsCiphertext} ~ '^v1\\.[0-9a-f]{8}\\.'`),
  check('tenant_integrations_hints_need_secret', sql`${t.secretsCiphertext} is not null or ${t.secretHints} = '{}'::jsonb`),
  // A hint is at most 4 chars (or null): a bug can never store a whole secret here.
  check(
    'tenant_integrations_hints_last4_only',
    sql`jsonb_typeof(${t.secretHints}) = 'object' and not jsonb_path_exists(${t.secretHints}, '$.* ? (!(@.last4.type() == "string" || @.last4.type() == "null") || @.last4 like_regex "^.{5,}$")')`,
  ),
  check(
    'tenant_integrations_test_fields',
    sql`${t.lastTestStatus} = 'untested' or (${t.lastTestedAt} is not null and (${t.lastTestStatus} = 'ok' or ${t.lastTestError} is not null))`,
  ),
]).enableRLS();

/**
 * MCP servers used through the Claude API MCP connector: public HTTPS only.
 * The access token is stored encrypted (`integrationAad(tenantId, 'mcp:' + id)`).
 * A server starts disabled.
 */
export const mcpServers = pgTable('mcp_servers', {
  id: id(),
  tenantId: tenantId(),
  name: text('name').notNull(),
  url: text('url').notNull(),
  /** When the agent should use it (goes to the prompt as data). */
  description: text('description'),
  tokenCiphertext: text('token_ciphertext'),
  tokenLast4: text('token_last4'),
  tokenUpdatedAt: tstz('token_updated_at'),
  enabled: boolean('enabled').notNull().default(false),
  lastTestStatus: connectionTestStatusEnum('last_test_status').notNull().default('untested'),
  lastTestedAt: tstz('last_tested_at'),
  lastTestError: text('last_test_error'),
  lastDiscoveredAt: tstz('last_discovered_at'),
  createdBy: uuid('created_by'),
  ...timestamps(),
}, (t) => [
  unique('mcp_servers_tenant_id_id_key').on(t.tenantId, t.id),
  uniqueIndex('mcp_servers_tenant_name_key').on(t.tenantId, t.name),
  foreignKey({
    name: 'mcp_servers_created_by_fk',
    columns: [t.tenantId, t.createdBy],
    foreignColumns: [users.tenantId, users.id],
  }),
  check('mcp_servers_name_not_empty', sql`length(btrim(${t.name})) between 1 and 100`),
  check('mcp_servers_url_https', sql`${t.url} ~ '^https://[^/?#\\s]+' and length(${t.url}) <= 2000`),
  check('mcp_servers_token_format', sql`${t.tokenCiphertext} is null or ${t.tokenCiphertext} ~ '^v1\\.[0-9a-f]{8}\\.'`),
  check(
    'mcp_servers_token_hint_needs_token',
    sql`${t.tokenCiphertext} is not null or (${t.tokenLast4} is null and ${t.tokenUpdatedAt} is null)`,
  ),
  check('mcp_servers_token_last4_len', sql`${t.tokenLast4} is null or length(${t.tokenLast4}) = 4`),
  check(
    'mcp_servers_test_fields',
    sql`${t.lastTestStatus} = 'untested' or (${t.lastTestedAt} is not null and (${t.lastTestStatus} = 'ok' or ${t.lastTestError} is not null))`,
  ),
]).enableRLS();

/**
 * Tools discovered on an MCP server. Every tool starts disabled and in mode
 * `action` (the safer one: the reviewer checks the call); the admin enables
 * each one and may mark it `read`. `available = false` when the last discovery
 * no longer listed it; such a tool cannot be enabled.
 */
export const mcpServerTools = pgTable('mcp_server_tools', {
  id: id(),
  tenantId: tenantId(),
  serverId: uuid('server_id').notNull(),
  name: text('name').notNull(),
  description: text('description'),
  inputSchema: jsonb('input_schema').$type<Record<string, unknown>>(),
  mode: mcpToolModeEnum('mode').notNull().default('action'),
  enabled: boolean('enabled').notNull().default(false),
  available: boolean('available').notNull().default(true),
  enabledBy: uuid('enabled_by'),
  enabledAt: tstz('enabled_at'),
  discoveredAt: tstz('discovered_at').notNull().defaultNow(),
  ...timestamps(),
}, (t) => [
  unique('mcp_server_tools_tenant_id_id_key').on(t.tenantId, t.id),
  foreignKey({
    name: 'mcp_server_tools_server_fk',
    columns: [t.tenantId, t.serverId],
    foreignColumns: [mcpServers.tenantId, mcpServers.id],
  }).onDelete('cascade'),
  foreignKey({
    name: 'mcp_server_tools_enabled_by_fk',
    columns: [t.tenantId, t.enabledBy],
    foreignColumns: [users.tenantId, users.id],
  }),
  uniqueIndex('mcp_server_tools_server_name_key').on(t.tenantId, t.serverId, t.name),
  check('mcp_server_tools_name_format', sql`${t.name} ~ '^[a-zA-Z0-9_-]{1,64}$'`),
  check('mcp_server_tools_enabled_available', sql`not ${t.enabled} or ${t.available}`),
  check('mcp_server_tools_enabled_has_who', sql`not ${t.enabled} or (${t.enabledBy} is not null and ${t.enabledAt} is not null)`),
]).enableRLS();

// ---------------------------------------------------------------------------
// Conversions (section 10)
// ---------------------------------------------------------------------------
export const conversionEvents = pgTable('conversion_events', {
  id: id(),
  tenantId: tenantId(),
  opportunityId: uuid('opportunity_id').notNull(),
  eventName: conversionEventNameEnum('event_name').notNull(),
  platform: conversionPlatformEnum('platform').notNull(),
  status: conversionStatusEnum('status').notNull().default('pending'),
  value: numeric('value', { precision: 14, scale: 2, mode: 'number' }),
  currency: text('currency').default('BRL'),
  attempts: integer('attempts').notNull().default(0),
  sentAt: tstz('sent_at'),
  response: jsonb('response').$type<unknown>(),
  error: text('error'),
  ...timestamps(),
}, (t) => [
  foreignKey({
    name: 'conversion_events_opportunity_fk',
    columns: [t.tenantId, t.opportunityId],
    foreignColumns: [opportunities.tenantId, opportunities.id],
  }).onDelete('cascade'),
  uniqueIndex('conversion_events_opportunity_event_platform_key').on(t.opportunityId, t.eventName, t.platform),
  index('conversion_events_status_idx').on(t.status, t.createdAt),
]).enableRLS();

// ---------------------------------------------------------------------------
// Transactional outbox
// ---------------------------------------------------------------------------
/**
 * Events written in the same transaction as the state change (stage change,
 * handoff…) and published to BullMQ by a relay. `job_id` is the BullMQ jobId
 * (idempotent publish); unique per tenant when present.
 */
export const outboxEvents = pgTable('outbox_events', {
  id: id(),
  tenantId: tenantId(),
  queue: text('queue').notNull(),
  name: text('name').notNull(),
  jobId: text('job_id'),
  payload: jsonb('payload').$type<unknown>().notNull(),
  publishedAt: tstz('published_at'),
  attempts: integer('attempts').notNull().default(0),
  lastError: text('last_error'),
  ...timestamps(),
}, (t) => [
  // Partial: published rows (which grow forever) stay out of the relay's index.
  index('outbox_events_pending_idx').on(t.createdAt).where(sql`${t.publishedAt} is null`),
  check('outbox_events_queue_not_empty', sql`length(${t.queue}) > 0`),
  check('outbox_events_name_not_empty', sql`length(${t.name}) > 0`),
  check('outbox_events_attempts_non_negative', sql`${t.attempts} >= 0`),
  uniqueIndex('outbox_events_tenant_job_id_key').on(t.tenantId, t.jobId).where(sql`${t.jobId} is not null`),
]).enableRLS();

/** One anonymized exchange that shows the attendant's style. */
export interface AgentStyleExample {
  lead: string;
  reply: string;
}

/**
 * Style profile of the human attendant, mined from conversations; the active
 * one goes into the agent's turn context. Versioned per tenant, at most one
 * `active`. Examples are anonymized (same PII check as mined brain entries).
 */
export const agentStyleProfiles = pgTable('agent_style_profiles', {
  id: id(),
  tenantId: tenantId(),
  version: integer('version').notNull(),
  status: agentStyleStatusEnum('status').notNull().default('proposed'),
  summary: text('summary').notNull(),
  traits: jsonb('traits').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
  examples: jsonb('examples').$type<AgentStyleExample[]>().notNull().default(sql`'[]'::jsonb`),
  sourceConversationIds: uuid('source_conversation_ids').array().notNull().default(sql`'{}'::uuid[]`),
  approvedBy: uuid('approved_by'),
  activatedAt: tstz('activated_at'),
  ...timestamps(),
}, (t) => [
  unique('agent_style_profiles_tenant_version_key').on(t.tenantId, t.version),
  uniqueIndex('agent_style_profiles_one_active_per_tenant').on(t.tenantId).where(sql`${t.status} = 'active'`),
  foreignKey({
    name: 'agent_style_profiles_approved_by_fk',
    columns: [t.tenantId, t.approvedBy],
    foreignColumns: [users.tenantId, users.id],
  }),
  check('agent_style_profiles_version_positive', sql`${t.version} > 0`),
  check('agent_style_profiles_summary_not_empty', sql`length(btrim(${t.summary})) > 0`),
  check('agent_style_profiles_examples_array', sql`jsonb_typeof(${t.examples}) = 'array'`),
  check('agent_style_profiles_active_has_activated_at', sql`${t.status} <> 'active' or ${t.activatedAt} is not null`),
  check('agent_style_profiles_no_pii', sql`${noPii(sql`${t.summary}`)} and ${noPii(sql`${t.examples}::text`)}`),
]).enableRLS();

// ---------------------------------------------------------------------------
// platform (super admin) — not tenant-scoped
// ---------------------------------------------------------------------------
/**
 * Platform super admins (the owner only). No tenant: they enter any institution
 * through the tenant selector (as a proxy user, `users.platform_admin_id`), and
 * every entry and action goes to `audit_log`. TOTP is mandatory: `totp_secret`
 * (AES-GCM, encrypted by the API) is null until enrolled. Bootstrapped by the
 * seed from SUPER_ADMIN_EMAIL / SUPER_ADMIN_PASSWORD.
 */
export const platformAdmins = pgTable('platform_admins', {
  id: id(),
  name: text('name').notNull(),
  /** Lower-cased, unique. */
  email: text('email').notNull(),
  passwordHash: text('password_hash').notNull(),
  totpSecret: text('totp_secret'),
  /** When the first TOTP code was confirmed. */
  totpEnabledAt: tstz('totp_enabled_at'),
  /** Last accepted TOTP time step (unix / 30): a code is never accepted twice. */
  totpLastStep: integer('totp_last_step'),
  mustChangePassword: boolean('must_change_password').notNull().default(true),
  active: boolean('active').notNull().default(true),
  lastLoginAt: tstz('last_login_at'),
  ...timestamps(),
}, (t) => [
  uniqueIndex('platform_admins_email_key').on(t.email),
  check('platform_admins_email_lowercase', sql`${t.email} = lower(${t.email})`),
  check('platform_admins_totp_enabled_has_secret', sql`${t.totpEnabledAt} is null or ${t.totpSecret} is not null`),
]).enableRLS();

/**
 * Audit trail: super admin entries and actions, master/user administration,
 * logins. `tenant_id` = the institution acted on (null for platform-wide
 * actions); no actor for e.g. a failed login with an unknown e-mail. Survives
 * user/tenant deletion (no FK on user_id; tenant_id set null). Append-only
 * (trigger `audit_log_append_only`).
 */
export const auditLog = pgTable('audit_log', {
  id: id(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'set null' }),
  platformAdminId: uuid('platform_admin_id').references(() => platformAdmins.id, { onDelete: 'set null' }),
  userId: uuid('user_id'),
  action: text('action').$type<AuditAction | (string & {})>().notNull(),
  targetType: text('target_type'),
  targetId: text('target_id'),
  method: text('method'),
  path: text('path'),
  statusCode: integer('status_code'),
  ip: text('ip'),
  userAgent: text('user_agent'),
  /** What changed (no secrets, no message text). */
  metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
  ...timestamps(),
}, (t) => [
  check('audit_log_action_not_empty', sql`length(${t.action}) > 0`),
  index('audit_log_tenant_idx').on(t.tenantId, t.createdAt),
  index('audit_log_platform_admin_idx').on(t.platformAdminId, t.createdAt),
]).enableRLS();

// ---------------------------------------------------------------------------
// Clinical CRM + PEP (3 portals: reception / management, clinical, patient)
// ---------------------------------------------------------------------------
export const appointments = pgTable('appointments', {
  id: id(),
  tenantId: tenantId(),
  contactId: uuid('contact_id').notNull(),
  doctorUserId: uuid('doctor_user_id'),
  type: text('type').$type<ClinicalAppointmentType>().notNull(),
  specialty: text('specialty'),
  title: text('title'),
  scheduledAt: tstz('scheduled_at').notNull(),
  durationMinutes: integer('duration_minutes').notNull(),
  status: text('status').$type<AppointmentStatus>().notNull().default('scheduled'),
  notes: text('notes'),
  createdBy: uuid('created_by'),
  ...timestamps(),
}, (t) => [
  unique('appointments_tenant_id_id_key').on(t.tenantId, t.id),
  index('appointments_tenant_scheduled_idx').on(t.tenantId, t.scheduledAt),
  index('appointments_tenant_contact_idx').on(t.tenantId, t.contactId),
  index('appointments_tenant_doctor_idx').on(t.tenantId, t.doctorUserId),
  check('appointments_duration_positive', sql`${t.durationMinutes} > 0`),
]).enableRLS();

export const waitlistEntries = pgTable('waitlist_entries', {
  id: id(),
  tenantId: tenantId(),
  contactId: uuid('contact_id').notNull(),
  specialty: text('specialty'),
  priority: integer('priority').notNull().default(0),
  notes: text('notes'),
  status: text('status').$type<WaitlistStatus>().notNull().default('waiting'),
  createdBy: uuid('created_by'),
  ...timestamps(),
}, (t) => [
  unique('waitlist_entries_tenant_id_id_key').on(t.tenantId, t.id),
  index('waitlist_entries_tenant_status_idx').on(t.tenantId, t.status, t.priority),
]).enableRLS();

export const anamnesisForms = pgTable('anamnesis_forms', {
  id: id(),
  tenantId: tenantId(),
  contactId: uuid('contact_id').notNull(),
  appointmentId: uuid('appointment_id'),
  token: uuid('token').notNull().defaultRandom(),
  status: text('status').$type<AnamnesisStatus>().notNull().default('pending'),
  /** Filled answers: clinical content, never returned to the reception sector. */
  answers: jsonb('answers').$type<Record<string, unknown>>(),
  sentAt: tstz('sent_at').notNull().defaultNow(),
  filledAt: tstz('filled_at'),
  ...timestamps(),
}, (t) => [
  unique('anamnesis_forms_tenant_id_id_key').on(t.tenantId, t.id),
  uniqueIndex('anamnesis_forms_token_key').on(t.token),
  index('anamnesis_forms_tenant_contact_idx').on(t.tenantId, t.contactId),
]).enableRLS();

export const carePackages = pgTable('care_packages', {
  id: id(),
  tenantId: tenantId(),
  contactId: uuid('contact_id').notNull(),
  name: text('name').notNull(),
  totalSessions: integer('total_sessions').notNull(),
  usedSessions: integer('used_sessions').notNull().default(0),
  priceCents: integer('price_cents').notNull(),
  status: text('status').$type<PackageStatus>().notNull().default('active'),
  validUntil: tstz('valid_until'),
  ...timestamps(),
}, (t) => [
  unique('care_packages_tenant_id_id_key').on(t.tenantId, t.id),
  index('care_packages_tenant_contact_idx').on(t.tenantId, t.contactId),
  check('care_packages_sessions', sql`${t.totalSessions} > 0 and ${t.usedSessions} >= 0 and ${t.usedSessions} <= ${t.totalSessions}`),
  check('care_packages_price', sql`${t.priceCents} >= 0`),
]).enableRLS();

export const payments = pgTable('payments', {
  id: id(),
  tenantId: tenantId(),
  contactId: uuid('contact_id').notNull(),
  appointmentId: uuid('appointment_id'),
  packageId: uuid('package_id'),
  amountCents: integer('amount_cents').notNull(),
  method: text('method').$type<PaymentMethod>().notNull(),
  status: text('status').$type<PaymentStatus>().notNull().default('pending'),
  description: text('description'),
  receiptNumber: text('receipt_number'),
  paidAt: tstz('paid_at'),
  createdBy: uuid('created_by'),
  ...timestamps(),
}, (t) => [
  unique('payments_tenant_id_id_key').on(t.tenantId, t.id),
  index('payments_tenant_contact_idx').on(t.tenantId, t.contactId),
  check('payments_amount', sql`${t.amountCents} >= 0`),
]).enableRLS();

export const clinicalNotes = pgTable('clinical_notes', {
  id: id(),
  tenantId: tenantId(),
  patientContactId: uuid('patient_contact_id').notNull(),
  doctorUserId: uuid('doctor_user_id').notNull(),
  appointmentId: uuid('appointment_id'),
  subjective: text('subjective').notNull().default(''),
  objective: text('objective').notNull().default(''),
  assessment: text('assessment').notNull().default(''),
  plan: text('plan').notNull().default(''),
  physicalExam: text('physical_exam').notNull().default(''),
  hypotheses: text('hypotheses').array().notNull().default(sql`'{}'::text[]`),
  icdCodes: text('icd_codes').array().notNull().default(sql`'{}'::text[]`),
  /** Doctor's private notes: never released to the patient portal. */
  privateNotes: text('private_notes'),
  status: text('status').$type<ClinicalNoteStatus>().notNull().default('draft'),
  validatedAt: tstz('validated_at'),
  validatedBy: uuid('validated_by'),
  ...timestamps(),
}, (t) => [
  unique('clinical_notes_tenant_id_id_key').on(t.tenantId, t.id),
  index('clinical_notes_tenant_patient_idx').on(t.tenantId, t.patientContactId),
  index('clinical_notes_tenant_doctor_idx').on(t.tenantId, t.doctorUserId),
]).enableRLS();

export const bodyMeasurements = pgTable('body_measurements', {
  id: id(),
  tenantId: tenantId(),
  patientContactId: uuid('patient_contact_id').notNull(),
  doctorUserId: uuid('doctor_user_id'),
  measuredAt: tstz('measured_at').notNull(),
  weightKg: numeric('weight_kg', { precision: 8, scale: 2, mode: 'number' }),
  bodyFatPct: numeric('body_fat_pct', { precision: 6, scale: 2, mode: 'number' }),
  leanMassKg: numeric('lean_mass_kg', { precision: 8, scale: 2, mode: 'number' }),
  skeletalMuscleKg: numeric('skeletal_muscle_kg', { precision: 8, scale: 2, mode: 'number' }),
  visceralFat: numeric('visceral_fat', { precision: 6, scale: 2, mode: 'number' }),
  bmrKcal: integer('bmr_kcal'),
  circumferences: jsonb('circumferences').$type<Record<string, number>>(),
  skinfolds: jsonb('skinfolds').$type<Record<string, number>>(),
  source: text('source').$type<MeasurementSource>().notNull().default('manual'),
  notes: text('notes'),
  ...timestamps(),
}, (t) => [
  unique('body_measurements_tenant_id_id_key').on(t.tenantId, t.id),
  index('body_measurements_tenant_patient_idx').on(t.tenantId, t.patientContactId, t.measuredAt),
]).enableRLS();

export const exams = pgTable('exams', {
  id: id(),
  tenantId: tenantId(),
  patientContactId: uuid('patient_contact_id').notNull(),
  collectedAt: tstz('collected_at').notNull(),
  labName: text('lab_name'),
  source: text('source').$type<ExamSource>().notNull().default('manual'),
  status: text('status').$type<ExamStatus>().notNull().default('reviewed'),
  notes: text('notes'),
  recordedBy: uuid('recorded_by'),
  ...timestamps(),
}, (t) => [
  unique('exams_tenant_id_id_key').on(t.tenantId, t.id),
  index('exams_tenant_patient_idx').on(t.tenantId, t.patientContactId, t.collectedAt),
]).enableRLS();

export const examAnalytes = pgTable('exam_analytes', {
  id: id(),
  tenantId: tenantId(),
  examId: uuid('exam_id').notNull(),
  name: text('name').notNull(),
  label: text('label'),
  value: numeric('value', { precision: 14, scale: 4, mode: 'number' }).notNull(),
  unit: text('unit'),
  referenceMin: numeric('reference_min', { precision: 14, scale: 4, mode: 'number' }),
  referenceMax: numeric('reference_max', { precision: 14, scale: 4, mode: 'number' }),
  targetMin: numeric('target_min', { precision: 14, scale: 4, mode: 'number' }),
  targetMax: numeric('target_max', { precision: 14, scale: 4, mode: 'number' }),
  ...timestamps(),
}, (t) => [
  unique('exam_analytes_tenant_id_id_key').on(t.tenantId, t.id),
  index('exam_analytes_tenant_exam_idx').on(t.tenantId, t.examId),
]).enableRLS();

export const allergies = pgTable('allergies', {
  id: id(),
  tenantId: tenantId(),
  patientContactId: uuid('patient_contact_id').notNull(),
  substance: text('substance').notNull(),
  severity: text('severity').$type<AllergySeverity>().notNull().default('moderate'),
  notes: text('notes'),
  recordedBy: uuid('recorded_by'),
  ...timestamps(),
}, (t) => [
  unique('allergies_tenant_id_id_key').on(t.tenantId, t.id),
  index('allergies_tenant_patient_idx').on(t.tenantId, t.patientContactId),
]).enableRLS();

export const prescriptions = pgTable('prescriptions', {
  id: id(),
  tenantId: tenantId(),
  patientContactId: uuid('patient_contact_id').notNull(),
  doctorUserId: uuid('doctor_user_id').notNull(),
  appointmentId: uuid('appointment_id'),
  kind: text('kind').$type<PrescriptionKind>().notNull(),
  items: jsonb('items').$type<PrescriptionItem[]>().notNull().default(sql`'[]'::jsonb`),
  notes: text('notes'),
  status: text('status').$type<PrescriptionStatus>().notNull().default('draft'),
  safetyAlerts: jsonb('safety_alerts').$type<CdsAlert[]>().notNull().default(sql`'[]'::jsonb`),
  overrideReason: text('override_reason'),
  signedAt: tstz('signed_at'),
  /** Verification code printed as QR in the signed PDF (the ICP-Brasil signature is external). */
  verificationCode: text('verification_code'),
  ...timestamps(),
}, (t) => [
  unique('prescriptions_tenant_id_id_key').on(t.tenantId, t.id),
  uniqueIndex('prescriptions_verification_code_key').on(t.verificationCode),
  index('prescriptions_tenant_patient_idx').on(t.tenantId, t.patientContactId),
]).enableRLS();

export const checkIns = pgTable('check_ins', {
  id: id(),
  tenantId: tenantId(),
  patientContactId: uuid('patient_contact_id').notNull(),
  weekStart: tstz('week_start').notNull(),
  energy: integer('energy').notNull(),
  sleep: integer('sleep').notNull(),
  stress: integer('stress').notNull(),
  recovery: integer('recovery').notNull(),
  adherence: integer('adherence').notNull(),
  notes: text('notes'),
  alertLevel: text('alert_level').$type<CheckInAlertLevel>().notNull().default('none'),
  escalatedTo: text('escalated_to').$type<CheckInEscalationTarget>().notNull().default('none'),
  handledAt: tstz('handled_at'),
  handledBy: uuid('handled_by'),
  ...timestamps(),
}, (t) => [
  unique('check_ins_tenant_id_id_key').on(t.tenantId, t.id),
  index('check_ins_tenant_patient_idx').on(t.tenantId, t.patientContactId, t.weekStart),
  index('check_ins_tenant_alert_idx').on(t.tenantId, t.escalatedTo, t.handledAt),
  check('check_ins_scores_range', sql`${t.energy} between 1 and 5 and ${t.sleep} between 1 and 5 and ${t.stress} between 1 and 5 and ${t.recovery} between 1 and 5 and ${t.adherence} between 1 and 5`),
]).enableRLS();

export const patientReports = pgTable('patient_reports', {
  id: id(),
  tenantId: tenantId(),
  patientContactId: uuid('patient_contact_id').notNull(),
  doctorUserId: uuid('doctor_user_id').notNull(),
  title: text('title').notNull(),
  /** Plain-language summary shown to the patient once published. */
  summary: text('summary').notNull(),
  focus90Days: text('focus_90_days'),
  metrics: jsonb('metrics').$type<Record<string, unknown>>(),
  status: text('status').$type<ReportStatus>().notNull().default('draft'),
  publishedAt: tstz('published_at'),
  ...timestamps(),
}, (t) => [
  unique('patient_reports_tenant_id_id_key').on(t.tenantId, t.id),
  index('patient_reports_tenant_patient_idx').on(t.tenantId, t.patientContactId, t.status),
]).enableRLS();

export const consents = pgTable('consents', {
  id: id(),
  tenantId: tenantId(),
  contactId: uuid('contact_id').notNull(),
  kind: text('kind').$type<ConsentKind>().notNull(),
  granted: boolean('granted').notNull(),
  grantedAt: tstz('granted_at'),
  revokedAt: tstz('revoked_at'),
  source: text('source').notNull().default('portal'),
  ...timestamps(),
}, (t) => [
  unique('consents_tenant_id_id_key').on(t.tenantId, t.id),
  uniqueIndex('consents_tenant_contact_kind_key').on(t.tenantId, t.contactId, t.kind),
]).enableRLS();

/** AI clinical analyses generated over the integrated patient map (decision support, human validates). */
export const clinicalAiAnalyses = pgTable('clinical_ai_analyses', {
  id: id(),
  tenantId: tenantId(),
  patientContactId: uuid('patient_contact_id').notNull(),
  requestedBy: uuid('requested_by').notNull(),
  requestedSpecialty: text('requested_specialty').$type<ClinicalSpecialty>(),
  focus: text('focus'),
  promptVersion: text('prompt_version').notNull(),
  model: text('model').notNull(),
  analysis: jsonb('analysis').$type<ClinicalAiAnalysis>().notNull(),
  tokensIn: integer('tokens_in').notNull().default(0),
  tokensOut: integer('tokens_out').notNull().default(0),
  latencyMs: integer('latency_ms'),
  ...timestamps(),
}, (t) => [
  unique('clinical_ai_analyses_tenant_id_id_key').on(t.tenantId, t.id),
  index('clinical_ai_analyses_tenant_patient_idx').on(t.tenantId, t.patientContactId, t.createdAt),
]).enableRLS();

/** Professionals registered by each clinic; the manager (admin/manager) releases them into users. */
export const professionalRegistrations = pgTable('professional_registrations', {
  id: id(),
  tenantId: tenantId(),
  name: text('name').notNull(),
  email: text('email').notNull(),
  passwordHash: text('password_hash').notNull(),
  specialty: text('specialty').$type<ClinicalSpecialty>().notNull(),
  /** Council registration (CRM, CRN, COREN, CREFITO...). */
  registry: text('registry').notNull(),
  phone: text('phone'),
  status: text('status').$type<ProfessionalRegistrationStatus>().notNull().default('pending'),
  rejectionReason: text('rejection_reason'),
  reviewedBy: uuid('reviewed_by'),
  reviewedAt: tstz('reviewed_at'),
  createdUserId: uuid('created_user_id'),
  ...timestamps(),
}, (t) => [
  unique('professional_registrations_tenant_id_id_key').on(t.tenantId, t.id),
  uniqueIndex('professional_registrations_email_key').on(t.email),
  index('professional_registrations_tenant_status_idx').on(t.tenantId, t.status),
]).enableRLS();

/** Staff chat with the clinic database ("treinado com o banco"): message history per user. */
export const aiChatMessages = pgTable('ai_chat_messages', {
  id: id(),
  tenantId: tenantId(),
  userId: uuid('user_id').notNull(),
  role: text('role').$type<'user' | 'assistant'>().notNull(),
  content: text('content').notNull(),
  model: text('model'),
  tokensIn: integer('tokens_in').notNull().default(0),
  tokensOut: integer('tokens_out').notNull().default(0),
  ...timestamps(),
}, (t) => [
  unique('ai_chat_messages_tenant_id_id_key').on(t.tenantId, t.id),
  index('ai_chat_messages_tenant_user_idx').on(t.tenantId, t.userId, t.createdAt),
]).enableRLS();

/** Patient <-> team chat (one thread per patient contact). */
export const careMessages = pgTable('care_messages', {
  id: id(),
  tenantId: tenantId(),
  patientContactId: uuid('patient_contact_id').notNull(),
  sender: text('sender').$type<'patient' | 'team'>().notNull(),
  senderUserId: uuid('sender_user_id'),
  body: text('body').notNull(),
  /** Triage of patient messages: clinical team or reception. */
  routedTo: text('routed_to').$type<CareRouting>(),
  ...timestamps(),
}, (t) => [
  unique('care_messages_tenant_id_id_key').on(t.tenantId, t.id),
  index('care_messages_tenant_patient_idx').on(t.tenantId, t.patientContactId, t.createdAt),
]).enableRLS();

/** AI readings of the patient's evolution trail (auto after check-ins/exams, or on demand). */
export const evolutionReadings = pgTable('evolution_readings', {
  id: id(),
  tenantId: tenantId(),
  patientContactId: uuid('patient_contact_id').notNull(),
  source: text('source').$type<'check_in' | 'exam' | 'measurement' | 'manual'>().notNull(),
  triggeredBy: uuid('triggered_by'),
  promptVersion: text('prompt_version').notNull(),
  model: text('model').notNull(),
  analysis: jsonb('analysis').$type<ClinicalAiAnalysis>().notNull(),
  tokensIn: integer('tokens_in').notNull().default(0),
  tokensOut: integer('tokens_out').notNull().default(0),
  ...timestamps(),
}, (t) => [
  unique('evolution_readings_tenant_id_id_key').on(t.tenantId, t.id),
  index('evolution_readings_tenant_patient_idx').on(t.tenantId, t.patientContactId, t.createdAt),
]).enableRLS();

/** Documents/photos attached to an exam (PDF, images): stored on the server storage dir, never in the DB. */
export const examAttachments = pgTable('exam_attachments', {
  id: id(),
  tenantId: tenantId(),
  examId: uuid('exam_id').notNull(),
  patientContactId: uuid('patient_contact_id').notNull(),
  fileName: text('file_name').notNull(),
  mimeType: text('mime_type').notNull(),
  sizeBytes: integer('size_bytes').notNull(),
  /** Opaque key in the server storage directory (never a user path). */
  storageKey: text('storage_key').notNull(),
  uploadedBy: uuid('uploaded_by'),
  ...timestamps(),
}, (t) => [
  unique('exam_attachments_tenant_id_id_key').on(t.tenantId, t.id),
  index('exam_attachments_tenant_exam_idx').on(t.tenantId, t.examId),
]).enableRLS();

// ---------------------------------------------------------------------------
// Complete PEP: vital signs, clinical profile, specialty assessments,
// clinical documents and pre-consult AI summaries
// ---------------------------------------------------------------------------
export const vitalSigns = pgTable('vital_signs', {
  id: id(),
  tenantId: tenantId(),
  patientContactId: uuid('patient_contact_id').notNull(),
  measuredAt: tstz('measured_at').notNull().defaultNow(),
  systolic: integer('systolic'),
  diastolic: integer('diastolic'),
  heartRate: integer('heart_rate'),
  respiratoryRate: integer('respiratory_rate'),
  temperatureC: numeric('temperature_c', { precision: 5, scale: 2, mode: 'number' }),
  oxygenSaturation: integer('oxygen_saturation'),
  weightKg: numeric('weight_kg', { precision: 8, scale: 2, mode: 'number' }),
  heightCm: numeric('height_cm', { precision: 8, scale: 2, mode: 'number' }),
  bmi: numeric('bmi', { precision: 5, scale: 2, mode: 'number' }),
  painScale: integer('pain_scale'),
  notes: text('notes'),
  recordedBy: uuid('recorded_by').notNull(),
  ...timestamps(),
}, (t) => [
  unique('vital_signs_tenant_id_id_key').on(t.tenantId, t.id),
  foreignKey({
    name: 'vital_signs_patient_contact_fk',
    columns: [t.tenantId, t.patientContactId],
    foreignColumns: [contacts.tenantId, contacts.id],
  }).onDelete('cascade'),
  foreignKey({
    name: 'vital_signs_recorded_by_fk',
    columns: [t.tenantId, t.recordedBy],
    foreignColumns: [users.tenantId, users.id],
  }),
  index('vital_signs_tenant_patient_idx').on(t.tenantId, t.patientContactId, t.measuredAt),
  check('vital_signs_systolic_range', sql`${t.systolic} is null or ${t.systolic} between 60 and 260`),
  check('vital_signs_diastolic_range', sql`${t.diastolic} is null or ${t.diastolic} between 30 and 180`),
  check('vital_signs_heart_rate_range', sql`${t.heartRate} is null or ${t.heartRate} between 20 and 250`),
  check('vital_signs_respiratory_rate_range', sql`${t.respiratoryRate} is null or ${t.respiratoryRate} between 4 and 80`),
  check('vital_signs_temperature_range', sql`${t.temperatureC} is null or ${t.temperatureC} between 30 and 45`),
  check('vital_signs_oxygen_range', sql`${t.oxygenSaturation} is null or ${t.oxygenSaturation} between 50 and 100`),
  check('vital_signs_weight_range', sql`${t.weightKg} is null or ${t.weightKg} between 1 and 500`),
  check('vital_signs_height_range', sql`${t.heightCm} is null or ${t.heightCm} between 20 and 300`),
  check('vital_signs_bmi_range', sql`${t.bmi} is null or ${t.bmi} between 5 and 200`),
  check('vital_signs_pain_range', sql`${t.painScale} is null or ${t.painScale} between 0 and 10`),
]).enableRLS();

export const patientClinicalProfiles = pgTable('patient_clinical_profiles', {
  id: id(),
  tenantId: tenantId(),
  patientContactId: uuid('patient_contact_id').notNull(),
  bloodType: text('blood_type'),
  chronicConditions: text('chronic_conditions').array().notNull().default(sql`'{}'::text[]`),
  surgeries: text('surgeries').array().notNull().default(sql`'{}'::text[]`),
  familyHistory: text('family_history'),
  currentMedications: text('current_medications').array().notNull().default(sql`'{}'::text[]`),
  lifestyle: text('lifestyle'),
  gynecologicalObstetricHistory: text('gynecological_obstetric_history'),
  notes: text('notes'),
  updatedBy: uuid('updated_by'),
  ...timestamps(),
}, (t) => [
  unique('patient_clinical_profiles_tenant_id_id_key').on(t.tenantId, t.id),
  uniqueIndex('patient_clinical_profiles_tenant_patient_key').on(t.tenantId, t.patientContactId),
  foreignKey({
    name: 'patient_clinical_profiles_patient_contact_fk',
    columns: [t.tenantId, t.patientContactId],
    foreignColumns: [contacts.tenantId, contacts.id],
  }).onDelete('cascade'),
  foreignKey({
    name: 'patient_clinical_profiles_updated_by_fk',
    columns: [t.tenantId, t.updatedBy],
    foreignColumns: [users.tenantId, users.id],
  }),
]).enableRLS();

export const specialtyAssessments = pgTable('specialty_assessments', {
  id: id(),
  tenantId: tenantId(),
  patientContactId: uuid('patient_contact_id').notNull(),
  professionalUserId: uuid('professional_user_id').notNull(),
  specialty: text('specialty').$type<ClinicalSpecialty>().notNull(),
  assessedAt: tstz('assessed_at').notNull().defaultNow(),
  data: jsonb('data').$type<Record<string, unknown>>().notNull(),
  notes: text('notes'),
  ...timestamps(),
}, (t) => [
  unique('specialty_assessments_tenant_id_id_key').on(t.tenantId, t.id),
  foreignKey({
    name: 'specialty_assessments_patient_contact_fk',
    columns: [t.tenantId, t.patientContactId],
    foreignColumns: [contacts.tenantId, contacts.id],
  }).onDelete('cascade'),
  foreignKey({
    name: 'specialty_assessments_professional_fk',
    columns: [t.tenantId, t.professionalUserId],
    foreignColumns: [users.tenantId, users.id],
  }),
  index('specialty_assessments_tenant_patient_idx').on(t.tenantId, t.patientContactId, t.assessedAt),
  index('specialty_assessments_tenant_specialty_idx').on(t.tenantId, t.specialty),
  check('specialty_assessments_specialty_valid', sql`${t.specialty} in ('physician', 'nutritionist', 'nurse', 'physiotherapist')`),
  check('specialty_assessments_data_object', sql`jsonb_typeof(${t.data}) = 'object'`),
  // The API enforces 20,000 chars of compact JSON; jsonb::text adds spaces after ':' and ',', so the DB keeps a 2x safety margin.
  check('specialty_assessments_data_size', sql`length(${t.data}::text) <= 40000`),
]).enableRLS();

export const clinicalDocuments = pgTable('clinical_documents', {
  id: id(),
  tenantId: tenantId(),
  patientContactId: uuid('patient_contact_id').notNull(),
  doctorUserId: uuid('doctor_user_id').notNull(),
  kind: text('kind').$type<ClinicalDocumentKind>().notNull(),
  title: text('title').notNull(),
  body: jsonb('body').$type<Record<string, unknown>>().notNull(),
  status: text('status').$type<ClinicalDocumentStatus>().notNull().default('issued'),
  issuedAt: tstz('issued_at').notNull().defaultNow(),
  /** Code printed as QR for public verification. */
  verificationCode: text('verification_code').notNull(),
  ...timestamps(),
}, (t) => [
  unique('clinical_documents_tenant_id_id_key').on(t.tenantId, t.id),
  uniqueIndex('clinical_documents_verification_code_key').on(t.verificationCode),
  foreignKey({
    name: 'clinical_documents_patient_contact_fk',
    columns: [t.tenantId, t.patientContactId],
    foreignColumns: [contacts.tenantId, contacts.id],
  }).onDelete('cascade'),
  foreignKey({
    name: 'clinical_documents_doctor_fk',
    columns: [t.tenantId, t.doctorUserId],
    foreignColumns: [users.tenantId, users.id],
  }),
  index('clinical_documents_tenant_patient_idx').on(t.tenantId, t.patientContactId, t.issuedAt),
  check(
    'clinical_documents_kind_valid',
    sql`${t.kind} in ('medical_certificate', 'attendance_declaration', 'referral', 'medical_report', 'exam_request')`,
  ),
  check('clinical_documents_status_valid', sql`${t.status} in ('issued', 'cancelled')`),
  check('clinical_documents_title_not_empty', sql`length(btrim(${t.title})) > 0`),
  check('clinical_documents_body_object', sql`jsonb_typeof(${t.body}) = 'object'`),
  // The API enforces 20,000 chars of compact JSON; jsonb::text adds spaces after ':' and ',', so the DB keeps a 2x safety margin.
  check('clinical_documents_body_size', sql`length(${t.body}::text) <= 40000`),
]).enableRLS();

export const preConsultSummaries = pgTable('pre_consult_summaries', {
  id: id(),
  tenantId: tenantId(),
  patientContactId: uuid('patient_contact_id').notNull(),
  requestedBy: uuid('requested_by').notNull(),
  promptVersion: text('prompt_version').notNull(),
  model: text('model').notNull(),
  analysis: jsonb('analysis').$type<PreConsultSummary>().notNull(),
  tokensIn: integer('tokens_in').notNull().default(0),
  tokensOut: integer('tokens_out').notNull().default(0),
  latencyMs: integer('latency_ms'),
  ...timestamps(),
}, (t) => [
  unique('pre_consult_summaries_tenant_id_id_key').on(t.tenantId, t.id),
  foreignKey({
    name: 'pre_consult_summaries_patient_contact_fk',
    columns: [t.tenantId, t.patientContactId],
    foreignColumns: [contacts.tenantId, contacts.id],
  }).onDelete('cascade'),
  foreignKey({
    name: 'pre_consult_summaries_requested_by_fk',
    columns: [t.tenantId, t.requestedBy],
    foreignColumns: [users.tenantId, users.id],
  }),
  index('pre_consult_summaries_tenant_patient_idx').on(t.tenantId, t.patientContactId, t.createdAt),
]).enableRLS();

// ---------------------------------------------------------------------------
// e-mail auth: password reset and invite links
// ---------------------------------------------------------------------------
/**
 * Single-use links (password reset, invite). Only the SHA-256 hex of the token
 * is stored; the API checks expiry and sets `used_at` when it is consumed.
 */
export const authTokens = pgTable('auth_tokens', {
  id: id(),
  tenantId: tenantId(),
  userId: uuid('user_id').notNull(),
  kind: authTokenKindEnum('kind').notNull(),
  tokenHash: text('token_hash').notNull(),
  expiresAt: tstz('expires_at').notNull(),
  usedAt: tstz('used_at'),
  ...timestamps(),
}, (t) => [
  uniqueIndex('auth_tokens_token_hash_key').on(t.tokenHash),
  foreignKey({
    name: 'auth_tokens_user_fk',
    columns: [t.tenantId, t.userId],
    foreignColumns: [users.tenantId, users.id],
  }).onDelete('cascade'),
  index('auth_tokens_user_kind_idx').on(t.userId, t.kind),
  check('auth_tokens_token_hash_sha256', sql`${t.tokenHash} ~ '^[0-9a-f]{64}$'`),
  check('auth_tokens_expires_after_created', sql`${t.expiresAt} > ${t.createdAt}`),
]).enableRLS();
