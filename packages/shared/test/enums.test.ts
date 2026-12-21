import { describe, expect, it } from 'vitest';
import {
  CONVERSION_EVENT_MAP,
  CONVERSION_EVENT_NAMES,
  CONVERSION_PLATFORMS,
  CONVERSATION_STATUSES,
  HANDOFF_REASONS,
  INSTANCE_STATUSES,
  isHandoffReason,
  isInstanceStatus,
  isPipelineStage,
  isTerminalStage,
  isUserRole,
  MESSAGE_AUTHORS,
  MESSAGE_TYPES,
  OUTBOUND_MEDIA_TYPES,
  OWNER_TYPES,
  PIPELINE_STAGES,
  STAGE_CONVERSION,
  stageRequiresReason,
  USER_ROLES,
} from '../src/enums.js';

describe('pipeline stages', () => {
  it('match AGENTS.md section 8 in order', () => {
    expect(PIPELINE_STAGES).toEqual([
      'NEW',
      'AI_ENGAGED',
      'QUALIFIED',
      'WITH_HUMAN',
      'PROPOSAL_OR_SCHEDULED',
      'WON',
      'LOST',
      'DISQUALIFIED',
      'NURTURE',
    ]);
  });

  it('only LOST and DISQUALIFIED require a reason', () => {
    const requiring = PIPELINE_STAGES.filter(stageRequiresReason);
    expect(requiring).toEqual(['LOST', 'DISQUALIFIED']);
  });

  it('terminal stages', () => {
    expect(PIPELINE_STAGES.filter(isTerminalStage)).toEqual(['WON', 'LOST', 'DISQUALIFIED']);
  });

  it('type guard', () => {
    expect(isPipelineStage('WON')).toBe(true);
    expect(isPipelineStage('won')).toBe(false);
    expect(isPipelineStage(42)).toBe(false);
  });
});

describe('spec enums', () => {
  it('users.role', () => {
    expect(USER_ROLES).toEqual(['admin', 'manager', 'agent', 'doctor', 'patient']);
    expect(isUserRole('admin')).toBe(true);
    expect(isUserRole('root')).toBe(false);
  });

  it('instance statuses (section 5.1)', () => {
    expect(INSTANCE_STATUSES).toEqual(['DISCONNECTED', 'PAIRING', 'CONNECTED', 'PAUSED', 'BLOCKED_OR_LOGGED_OUT']);
    expect(isInstanceStatus('PAUSED')).toBe(true);
  });

  it('owner, conversation status, author', () => {
    expect(OWNER_TYPES).toEqual(['ai', 'human']);
    expect(CONVERSATION_STATUSES).toEqual(['ai', 'human', 'closed']);
    expect(MESSAGE_AUTHORS).toEqual(['lead', 'ai', 'human']);
  });

  it('message types match InboundMessage.type and outbound media excludes forbidden types', () => {
    expect(MESSAGE_TYPES).toEqual(['text', 'audio', 'image', 'document', 'location', 'other']);
    for (const t of OUTBOUND_MEDIA_TYPES) expect(MESSAGE_TYPES).toContain(t);
    expect(OUTBOUND_MEDIA_TYPES).not.toContain('other');
  });

  it('handoff reasons cover section 7.3 triggers', () => {
    for (const r of ['score_threshold', 'lead_requested_human', 'out_of_policy_negotiation', 'complaint_or_sensitive', 'knowledge_gap']) {
      expect(isHandoffReason(r)).toBe(true);
    }
    expect(new Set(HANDOFF_REASONS).size).toBe(HANDOFF_REASONS.length);
  });

  it('every conversion has a name on every platform (section 10)', () => {
    for (const name of CONVERSION_EVENT_NAMES) {
      for (const platform of CONVERSION_PLATFORMS) {
        expect(CONVERSION_EVENT_MAP[name][platform]).toBeTruthy();
      }
    }
    expect(CONVERSION_EVENT_MAP.purchase.meta).toBe('Purchase');
    expect(STAGE_CONVERSION.QUALIFIED).toBe('qualified_lead');
    expect(STAGE_CONVERSION.WON).toBe('purchase');
  });
});
