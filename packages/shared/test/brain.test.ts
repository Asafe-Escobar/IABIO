import { describe, expect, it } from 'vitest';
import {
  AGENT_RUN_STATUSES,
  BRAIN_ENTRY_STATUSES,
  CONTACT_MEMORY_KEY_PATTERN,
  BRAIN_ENTRY_TYPES,
  BRAIN_VERSION_STATUSES,
  DEFAULT_AGENT_PROFILE,
  DEFAULT_LEARNING_MODE,
  DEFAULT_LEARNING_SETTINGS,
  EVENTS,
  EVENT_QUEUE,
  HUMAN_APPROVAL_ONLY_ENTRY_TYPES,
  LEARNING_MODES,
  QUEUES,
  agentProfileSchema,
  brainEntryEvidenceSchema,
  canAutoApprove,
  domainEventSchema,
  learningMineJobId,
  learningSettingsSchema,
  memoryExtractJobId,
  onboardingSubmittedJobId,
} from '../src/index.js';

const T = '0b1f7f0e-6f5f-4a1e-9a59-0a3f8f6f1a10';
const C = '1c2f7f0e-6f5f-4a1e-9a59-0a3f8f6f1a11';
const M = '2d3f7f0e-6f5f-4a1e-9a59-0a3f8f6f1a12';

describe('brain enums', () => {
  it('match docs/agent-brain.md section 8', () => {
    expect(BRAIN_ENTRY_TYPES).toEqual(['fact', 'playbook', 'gap', 'example']);
    expect(BRAIN_ENTRY_STATUSES).toEqual(['proposed', 'approved', 'rejected', 'retired']);
    expect(LEARNING_MODES).toEqual(['manual', 'auto']);
    expect(DEFAULT_LEARNING_MODE).toBe('manual');
    expect(BRAIN_VERSION_STATUSES).toContain('canary');
    expect(AGENT_RUN_STATUSES).toEqual(['replied', 'handoff', 'skipped', 'error']);
  });

  it('contact memory keys are snake_case slugs up to 64 chars', () => {
    expect(CONTACT_MEMORY_KEY_PATTERN.test('preferred_name')).toBe(true);
    expect(CONTACT_MEMORY_KEY_PATTERN.test('a'.repeat(64))).toBe(true);
    expect(CONTACT_MEMORY_KEY_PATTERN.test('a'.repeat(65))).toBe(false);
    expect(CONTACT_MEMORY_KEY_PATTERN.test('Nome')).toBe(false);
    expect(CONTACT_MEMORY_KEY_PATTERN.test('')).toBe(false);
  });

  it('fact and gap always need a human, even in auto mode', () => {
    expect(HUMAN_APPROVAL_ONLY_ENTRY_TYPES).toEqual(['fact', 'gap']);
    for (const type of BRAIN_ENTRY_TYPES) expect(canAutoApprove(type, 'manual')).toBe(false);
    expect(canAutoApprove('fact', 'auto')).toBe(false);
    expect(canAutoApprove('gap', 'auto')).toBe(false);
    expect(canAutoApprove('playbook', 'auto')).toBe(true);
    expect(canAutoApprove('example', 'auto')).toBe(true);
  });
});

describe('agent profile', () => {
  it('default profile is valid and has a persona and criteria', () => {
    const p = agentProfileSchema.parse(DEFAULT_AGENT_PROFILE);
    expect(p.persona.name).toBeTruthy();
    expect(p.qualificationCriteria.map((c) => c.field)).toContain('budget');
  });

  it('fills defaults and rejects bad shapes', () => {
    const p = agentProfileSchema.parse({ companyName: 'X', persona: { name: 'Ana', tone: 'leve' } });
    expect(p.neverSay).toEqual([]);
    // Fields added for the onboarding job default so older stored profiles still parse.
    expect(p.segment).toBe('generic');
    expect(p.addressForm).toBe('voce');
    expect(p.emojiPolicy).toBe('few');
    expect([p.forbiddenWords, p.handoffTopics, p.disqualifiers]).toEqual([[], [], []]);
    expect([p.conversationGoal, p.afterHours]).toEqual(['', '']);
    expect(agentProfileSchema.safeParse({ companyName: 'X', persona: { name: 'A', tone: 't' }, segment: 'bakery' }).success).toBe(false);
    expect(p.persona.speechExamples).toEqual([]);
    expect(agentProfileSchema.safeParse({ companyName: '', persona: { name: 'Ana', tone: 'x' } }).success).toBe(false);
    expect(agentProfileSchema.safeParse({ companyName: 'X' }).success).toBe(false);
    expect(
      agentProfileSchema.safeParse({
        companyName: 'X',
        persona: { name: 'Ana', tone: 'x' },
        businessHours: { start: '25:00', end: '20:00', weekdays: [1] },
      }).success,
    ).toBe(false);
    expect(
      agentProfileSchema.safeParse({
        companyName: 'X',
        persona: { name: 'Ana', tone: 'x' },
        qualificationCriteria: [{ field: 'Budget!', label: 'b', weight: 10 }],
      }).success,
    ).toBe(false);
  });

  it('learning settings default to manual', () => {
    expect(learningSettingsSchema.parse({})).toEqual(DEFAULT_LEARNING_SETTINGS);
    expect(learningSettingsSchema.safeParse({ mode: 'yolo' }).success).toBe(false);
  });

  it('evidence fills defaults', () => {
    expect(brainEntryEvidenceSchema.parse({})).toEqual({ conversationIds: [], counts: {}, metrics: {} });
  });
});

describe('learning / memory events', () => {
  it('validate and map to their queues', () => {
    const base = { tenantId: T, occurredAt: '2026-12-18T03:00:00-03:00' };
    expect(domainEventSchema.parse({ ...base, type: 'learning.mine', day: '2026-12-17' }).type).toBe(EVENTS.learningMine);
    expect(domainEventSchema.safeParse({ ...base, type: 'learning.mine', day: '17/12/2026' }).success).toBe(false);
    expect(
      domainEventSchema.safeParse({ ...base, type: 'memory.extract', conversationId: C, contactId: C, upToMessageId: M }).success,
    ).toBe(true);
    expect(domainEventSchema.safeParse({ ...base, type: 'memory.extract', conversationId: C, contactId: C }).success).toBe(false);
    expect(EVENT_QUEUE['learning.mine']).toBe(QUEUES.learning);
    expect(EVENT_QUEUE['memory.extract']).toBe(QUEUES.memory);
    expect(domainEventSchema.safeParse({ ...base, type: 'onboarding.submitted', submissionId: M, version: 2 }).success).toBe(true);
    expect(domainEventSchema.safeParse({ ...base, type: 'onboarding.submitted', submissionId: M, version: 0 }).success).toBe(false);
    expect(EVENT_QUEUE['onboarding.submitted']).toBe(QUEUES.onboarding);
  });

  it('job ids are deterministic and BullMQ-safe (no ":")', () => {
    const a = learningMineJobId(T, '2026-12-17');
    expect(a).toBe(learningMineJobId(T, '2026-12-17'));
    expect(a).not.toContain(':');
    expect(memoryExtractJobId(T, M)).not.toContain(':');
    expect(onboardingSubmittedJobId(T, M)).not.toContain(':');
    expect(memoryExtractJobId(T, M)).not.toBe(memoryExtractJobId(T, C));
  });
});
