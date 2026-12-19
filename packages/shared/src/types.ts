/**
 * Message/instance contracts between gateway, agent-worker and API
 * (AGENTS.md section 5.1). `WhatsAppProvider` itself lives in
 * packages/whatsapp-provider; only the data types are shared here.
 */
import type { LearningSettings } from './brain.js';
import type { InstanceStatus, MessageType, OutboundMediaType } from './enums.js';

export type { InstanceStatus };

export interface AdContext {
  sourceId?: string;
  sourceUrl?: string;
  ctwaClid?: string;
  headline?: string;
  body?: string;
}

export interface InboundMessage {
  instanceId: string;
  messageId: string;
  /** E.164 */
  fromPhone: string;
  /** ISO 8601 */
  timestamp: string;
  type: MessageType;
  text?: string;
  /** Already downloaded and stored. */
  mediaUrl?: string;
  /** Extracted from contextInfo when the message comes from an ad. */
  adContext?: AdContext;
  /** Original payload, for audit. */
  raw: unknown;
}

export interface OutboundText {
  tenantId: string;
  instanceId: string;
  /** E.164 */
  toPhone: string;
  text: string;
  conversationId?: string;
  /** Inbound message being answered (readMessages + minimum delay, section 3.3). */
  replyToMessageId?: string;
  author: 'ai' | 'human';
  /** Idempotency key. */
  dedupeKey?: string;
}

export interface OutboundMedia {
  tenantId: string;
  instanceId: string;
  /** E.164 */
  toPhone: string;
  type: OutboundMediaType;
  /** Storage URL of an approved asset, or `location` coordinates. */
  mediaUrl?: string;
  location?: { latitude: number; longitude: number; name?: string };
  caption?: string;
  fileName?: string;
  conversationId?: string;
  replyToMessageId?: string;
  author: 'ai' | 'human';
  dedupeKey?: string;
}

export type PairingPayload =
  | { method: 'qr'; qr: string; expiresAt: string }
  | { method: 'code'; code: string; expiresAt: string };

/** Agent configuration stored in `tenants.agent_config` (jsonb). */
export interface QualificationCriterion {
  /** Field key in `qualifications.field`, e.g. "budget". */
  field: string;
  label: string;
  /** Weight in the 0–100 score. */
  weight: number;
  required?: boolean;
  description?: string;
}

export interface AgentConfig {
  companyName?: string;
  tone?: string;
  systemPromptExtra?: string;
  qualificationCriteria: QualificationCriterion[];
  businessHours?: { start: string; end: string; weekdays: number[] };
  allowColdOutbound?: boolean;
  promptRolloutPercent?: number;
  /** Learning settings (docs/agent-brain.md section 7). Missing = `DEFAULT_LEARNING_SETTINGS` (manual). */
  learning?: LearningSettings;
}

export const DEFAULT_AGENT_CONFIG: AgentConfig = {
  qualificationCriteria: [
    { field: 'budget', label: 'Orçamento', weight: 30, required: true },
    { field: 'timeline', label: 'Prazo', weight: 25, required: true },
    { field: 'need', label: 'Necessidade', weight: 30, required: true },
    { field: 'decision_maker', label: 'Decisor', weight: 15 },
  ],
  businessHours: { start: '08:00', end: '20:00', weekdays: [1, 2, 3, 4, 5, 6] },
  allowColdOutbound: false,
  promptRolloutPercent: 10,
};

export const DEFAULT_HANDOFF_THRESHOLD = 70;
export const DEFAULT_TIMEZONE = 'America/Sao_Paulo';
