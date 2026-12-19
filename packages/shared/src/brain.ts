/**
 * Agent brain: business profile / persona (versioned in `agent_profiles`),
 * learning settings and the jsonb shapes of the brain tables
 * (docs/agent-brain.md sections 3, 7 and 8).
 */
import { z } from 'zod';
import {
  BRAIN_ENTRY_TYPES,
  HUMAN_APPROVAL_ONLY_ENTRY_TYPES,
  LEARNING_MODES,
  type BrainEntryType,
  type LearningMode,
} from './enums.js';
import { BUSINESS_SEGMENTS } from './onboarding.js';

const nonEmpty = z.string().trim().min(1);
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'expected HH:MM');

export const qualificationCriterionSchema = z.object({
  /** Field key in `qualifications.field`, e.g. "budget". */
  field: z.string().regex(/^[a-z][a-z0-9_]*$/, 'field must be snake_case'),
  label: nonEmpty,
  /** Weight in the 0–100 score. */
  weight: z.number().int().min(0).max(100),
  required: z.boolean().optional(),
  description: z.string().optional(),
});

/** Persona the agent speaks as. It introduces itself once as a virtual assistant and never denies being an AI. */
export const agentPersonaSchema = z.object({
  /** e.g. "Ana" → "Sou a Ana, assistente virtual da X". */
  name: nonEmpty,
  /** Free text, e.g. "próxima, informal, objetiva". */
  tone: nonEmpty,
  /** Sample lines in the persona's voice. */
  speechExamples: z.array(nonEmpty).max(20).default([]),
});
export type AgentPersona = z.infer<typeof agentPersonaSchema>;

/**
 * Business profile + persona: system prompt block A (cached). Stored versioned in
 * `agent_profiles.profile`; nothing volatile (dates, ids) belongs here.
 */
export const agentProfileSchema = z.object({
  companyName: nonEmpty,
  offer: z.string().default(''),
  audience: z.string().default(''),
  differentiators: z.array(nonEmpty).default([]),
  businessHours: z
    .object({ start: hhmm, end: hhmm, weekdays: z.array(z.number().int().min(0).max(6)).min(1) })
    .optional(),
  persona: agentPersonaSchema,
  qualificationCriteria: z.array(qualificationCriterionSchema).default([]),
  /** Things the agent must never say or promise. */
  neverSay: z.array(nonEmpty).default([]),
  /** Picks `SEGMENT_GUARDRAILS[segment]` at prompt time (not stored in the profile). */
  segment: z.enum(BUSINESS_SEGMENTS).default('generic'),
  /** Goal of the conversation + details, from the onboarding form. */
  conversationGoal: z.string().default(''),
  addressForm: z.enum(['voce', 'senhor']).default('voce'),
  emojiPolicy: z.enum(['none', 'few', 'free']).default('few'),
  forbiddenWords: z.array(nonEmpty).default([]),
  /** Topics that go straight to a human. */
  handoffTopics: z.array(nonEmpty).default([]),
  disqualifiers: z.array(nonEmpty).default([]),
  /** What to do outside business hours. */
  afterHours: z.string().default(''),
});
export type AgentProfile = z.infer<typeof agentProfileSchema>;

/** Template profile used until the product owner fills the real one (section 11). */
export const DEFAULT_AGENT_PROFILE: AgentProfile = {
  companyName: 'Empresa Demo',
  offer: '',
  audience: '',
  differentiators: [],
  businessHours: { start: '08:00', end: '20:00', weekdays: [1, 2, 3, 4, 5, 6] },
  persona: { name: 'Ana', tone: 'próxima, educada e objetiva, como no WhatsApp', speechExamples: [] },
  qualificationCriteria: [
    { field: 'budget', label: 'Orçamento', weight: 30, required: true },
    { field: 'timeline', label: 'Prazo', weight: 25, required: true },
    { field: 'need', label: 'Necessidade', weight: 30, required: true },
    { field: 'decision_maker', label: 'Decisor', weight: 15 },
  ],
  neverSay: [],
  segment: 'generic',
  conversationGoal: '',
  addressForm: 'voce',
  emojiPolicy: 'few',
  forbiddenWords: [],
  handoffTopics: [],
  disqualifiers: [],
  afterHours: '',
};

/** `agent_config.learning`. `auto` only ever auto-approves playbook/example entries. */
export const learningSettingsSchema = z.object({
  mode: z.enum(LEARNING_MODES).default('manual'),
  /** Evidence needed for auto-approval (mode `auto`). */
  autoApproval: z
    .object({
      minConversations: z.number().int().min(1).default(5),
      /**
       * Conversion rate with the pattern must be strictly greater than the average
       * plus this margin (`rate > average + minConversionLift`), so 0 still means "better".
       */
      minConversionLift: z.number().min(0).max(1).default(0),
    })
    .default({ minConversations: 5, minConversionLift: 0 }),
});
export type LearningSettings = z.infer<typeof learningSettingsSchema>;

export const DEFAULT_LEARNING_SETTINGS: LearningSettings = {
  mode: 'manual',
  autoApproval: { minConversations: 5, minConversionLift: 0 },
};

/** True when an entry of this type may be approved without a human (DB check enforces it too). */
export function canAutoApprove(type: BrainEntryType, mode: LearningMode): boolean {
  return mode === 'auto' && !(HUMAN_APPROVAL_ONLY_ENTRY_TYPES as readonly BrainEntryType[]).includes(type);
}

/** `brain_entries.evidence` (jsonb). */
export const brainEntryEvidenceSchema = z.object({
  conversationIds: z.array(z.uuid()).default([]),
  /** Conversations where the pattern showed up, by outcome. */
  counts: z.record(z.string(), z.number().int().nonnegative()).default({}),
  metrics: z.record(z.string(), z.number()).default({}),
  notes: z.string().optional(),
});
export type BrainEntryEvidence = z.infer<typeof brainEntryEvidenceSchema>;

/** `brain_versions.metrics` (jsonb): rates measured during rollout, 0–1. */
export const brainVersionMetricsSchema = z.object({
  conversations: z.number().int().nonnegative().default(0),
  leadReplyRate: z.number().min(0).max(1).optional(),
  qualificationRate: z.number().min(0).max(1).optional(),
  optOutRate: z.number().min(0).max(1).optional(),
  reviewerRejectionRate: z.number().min(0).max(1).optional(),
});
export type BrainVersionMetrics = z.infer<typeof brainVersionMetricsSchema>;

export const brainEntryTypeSchema = z.enum(BRAIN_ENTRY_TYPES);
