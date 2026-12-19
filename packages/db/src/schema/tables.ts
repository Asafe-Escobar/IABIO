/**
 * All tables of AGENTS.md section 8.
 *
 * Conventions
 * - Every table has `id uuid`, `tenant_id uuid NOT NULL`, `created_at`, `updated_at`.
 *   Exception: `tenants`, whose `id` *is* the tenant id.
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
  real,
  text,
  unique,
  uniqueIndex,
  uuid,
  vector,
} from 'drizzle-orm/pg-core';
import type { AccessLogAction, AccessLogResourceType, AgentConfig } from '@crm/shared';
import { DEFAULT_HANDOFF_THRESHOLD, DEFAULT_TIMEZONE } from '@crm/shared';
import { id, timestamps, tstz } from './columns.js';
import {
  attributionSourceEnum,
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
  ...timestamps(),
}, (t) => [
  check('tenants_handoff_threshold_range', sql`${t.handoffThreshold} between 0 and 100`),
]);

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
  lastLoginAt: tstz('last_login_at'),
  ...timestamps(),
}, (t) => [
  unique('users_tenant_id_id_key').on(t.tenantId, t.id),
  uniqueIndex('users_email_key').on(t.email),
  check('users_email_lowercase', sql`${t.email} = lower(${t.email})`),
  index('users_tenant_role_idx').on(t.tenantId, t.role, t.online),
]);

// ---------------------------------------------------------------------------
// WhatsApp (sections 3 and 5)
// ---------------------------------------------------------------------------
export interface DeviceIdentity {
  /** Baileys `browser` tuple, fixed after pairing. */
  browser: [string, string, string];
  [key: string]: unknown;
}

export const whatsappInstances = pgTable('whatsapp_instances', {
  id: id(),
  tenantId: tenantId(),
  label: text('label'),
  /** E.164, null until paired. */
  phone: text('phone'),
  status: instanceStatusEnum('status').notNull().default('DISCONNECTED'),
  connectedSince: tstz('connected_since'),
  deviceIdentity: jsonb('device_identity').$type<DeviceIdentity>(),
  throttleFactor: real('throttle_factor').notNull().default(1),
  followupsPaused: boolean('followups_paused').notNull().default(false),
  sendingPausedUntil: tstz('sending_paused_until'),
  dailyNewConvoCount: integer('daily_new_convo_count').notNull().default(0),
  /** Day (tenant timezone) that `daily_new_convo_count` refers to. */
  dailyNewConvoDate: date('daily_new_convo_date', { mode: 'string' }),
  proxyIp: text('proxy_ip'),
  ...timestamps(),
}, (t) => [
  unique('whatsapp_instances_tenant_id_id_key').on(t.tenantId, t.id),
  // A WhatsApp number is paired in one place only, across all tenants (session conflict = ban risk).
  uniqueIndex('whatsapp_instances_phone_key').on(t.phone).where(sql`${t.phone} is not null`),
  check('whatsapp_instances_throttle_range', sql`${t.throttleFactor} > 0 and ${t.throttleFactor} <= 1`),
]);

export const whatsappSessions = pgTable('whatsapp_sessions', {
  id: id(),
  tenantId: tenantId(),
  instanceId: uuid('instance_id').notNull(),
  /** AES-256-GCM ciphertext of Baileys `creds` (base64). */
  encryptedCreds: text('encrypted_creds').notNull(),
  /** Map "<type>:<id>" → AES-256-GCM ciphertext of each Signal key. */
  encryptedKeys: jsonb('encrypted_keys').$type<Record<string, string>>().notNull().default(sql`'{}'::jsonb`),
  ...timestamps(),
}, (t) => [
  uniqueIndex('whatsapp_sessions_instance_key').on(t.instanceId),
  foreignKey({
    name: 'whatsapp_sessions_instance_fk',
    columns: [t.tenantId, t.instanceId],
    foreignColumns: [whatsappInstances.tenantId, whatsappInstances.id],
  }).onDelete('cascade'),
]);

export const instanceHealthEvents = pgTable('instance_health_events', {
  id: id(),
  tenantId: tenantId(),
  instanceId: uuid('instance_id').notNull(),
  signal: healthSignalEnum('signal').notNull(),
  value: numeric('value', { precision: 12, scale: 4, mode: 'number' }),
  threshold: numeric('threshold', { precision: 12, scale: 4, mode: 'number' }),
  actionTaken: healthActionEnum('action_taken').notNull(),
  details: jsonb('details').$type<Record<string, unknown>>(),
  ...timestamps(),
}, (t) => [
  foreignKey({
    name: 'instance_health_events_instance_fk',
    columns: [t.tenantId, t.instanceId],
    foreignColumns: [whatsappInstances.tenantId, whatsappInstances.id],
  }).onDelete('cascade'),
  index('instance_health_events_instance_idx').on(t.tenantId, t.instanceId, t.createdAt),
]);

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
  ...timestamps(),
}, (t) => [
  unique('contacts_tenant_id_id_key').on(t.tenantId, t.id),
  uniqueIndex('contacts_tenant_phone_key').on(t.tenantId, t.phoneE164),
  check('contacts_phone_e164_format', sql`${t.phoneE164} ~ '^\\+[1-9][0-9]{7,14}$'`),
  check('contacts_opted_out_at', sql`(not ${t.optedOut}) or ${t.optedOutAt} is not null`),
]);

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
]);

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
]);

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
]);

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
]);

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
  /** AI turns so far (limit 40 per conversation, section 7.1). */
  aiTurnCount: integer('ai_turn_count').notNull().default(0),
  ...timestamps(),
}, (t) => [
  unique('conversations_tenant_id_id_key').on(t.tenantId, t.id),
  foreignKey({
    name: 'conversations_contact_fk',
    columns: [t.tenantId, t.contactId],
    foreignColumns: [contacts.tenantId, contacts.id],
  }).onDelete('cascade'),
  foreignKey({
    name: 'conversations_instance_fk',
    columns: [t.tenantId, t.instanceId],
    foreignColumns: [whatsappInstances.tenantId, whatsappInstances.id],
  }),
  index('conversations_tenant_contact_idx').on(t.tenantId, t.contactId),
  index('conversations_tenant_status_idx').on(t.tenantId, t.status, t.lastInboundAt),
]);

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
]);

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
]);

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
]);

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
]);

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
  model: text('model'),
  promptVersion: text('prompt_version').notNull(),
  /** Extended-thinking output. Never sent to the lead. */
  thinking: text('thinking'),
  toolCalls: jsonb('tool_calls').$type<ToolCallRecord[]>().notNull().default(sql`'[]'::jsonb`),
  output: text('output'),
  reviewerVerdict: reviewerVerdictEnum('reviewer_verdict'),
  reviewerNotes: text('reviewer_notes'),
  tokensIn: integer('tokens_in').notNull().default(0),
  tokensOut: integer('tokens_out').notNull().default(0),
  costUsd: numeric('cost_usd', { precision: 12, scale: 6, mode: 'number' }).notNull().default(0),
  latencyMs: integer('latency_ms'),
  ...timestamps(),
}, (t) => [
  foreignKey({
    name: 'agent_runs_conversation_fk',
    columns: [t.tenantId, t.conversationId],
    foreignColumns: [conversations.tenantId, conversations.id],
  }).onDelete('cascade'),
  index('agent_runs_tenant_conversation_idx').on(t.tenantId, t.conversationId, t.createdAt),
]);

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
]);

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
]);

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
]);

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
]);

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
]);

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
]);
