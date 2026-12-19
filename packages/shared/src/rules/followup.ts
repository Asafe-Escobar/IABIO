/**
 * Follow-up policy (AGENTS.md section 3.1 items 3–4 and 3.6):
 * - only for contacts who replied at least once;
 * - at most 2 attempts in any 72 h window;
 * - only between 08:00 and 20:00 in the tenant's timezone;
 * - never for opted-out contacts, nor when the instance has `followups_paused`;
 * - never while a human owns the conversation (after handoff the AI stays silent, section 9);
 * - not for opportunities in terminal stages.
 */
import { isTerminalStage, MAX_FOLLOWUP_ATTEMPTS, type ConversationStatus, type PipelineStage } from '../enums.js';
import { DEFAULT_TIMEZONE } from '../types.js';
import { DEFAULT_ALLOWED_WINDOW, isWithinAllowedHours, nextAllowedTime, type AllowedWindow } from './hours.js';

export const FOLLOWUP_WINDOW_HOURS = 72;

export const FOLLOWUP_BLOCK_REASONS = [
  'opted_out',
  'followups_paused',
  'human_owned',
  'conversation_closed',
  'lead_never_replied',
  'terminal_stage',
  'max_attempts_reached',
  'outside_allowed_hours',
] as const;
export type FollowupBlockReason = (typeof FOLLOWUP_BLOCK_REASONS)[number];

export interface FollowupPolicyInput {
  /** Proposed send time. */
  dueAt: Date;
  contact: { optedOut: boolean };
  instance: { followupsPaused: boolean };
  /** `conversations.status`; 'human' and 'closed' block AI follow-ups. */
  conversationStatus?: ConversationStatus;
  /** Number of inbound messages from the lead in this conversation (>= 1 required). */
  leadInboundCount: number;
  /** Send/schedule times of other follow-ups (sent or pending, not cancelled) for this opportunity. */
  otherFollowupTimes: readonly Date[];
  stage?: PipelineStage;
  timezone?: string;
  window?: AllowedWindow;
  maxAttempts?: number;
  windowHours?: number;
}

export type FollowupDecision =
  | { allowed: true }
  | {
      allowed: false;
      reason: FollowupBlockReason;
      /** For `outside_allowed_hours`: earliest allowed time to reschedule (re-check the policy). */
      nextAllowedAt?: Date;
    };

/**
 * Largest number of follow-ups (including the new one at `due`) inside any
 * window [start, start + windowMs) that contains `due`.
 */
function maxInSlidingWindow(others: readonly number[], due: number, windowMs: number): number {
  const points = [...others, due].sort((a, b) => a - b);
  let max = 0;
  // A maximal window can always start at one of the points.
  for (const start of points) {
    if (start > due || due >= start + windowMs) continue;
    const n = points.filter((p) => p >= start && p < start + windowMs).length;
    max = Math.max(max, n);
  }
  return max;
}

/** Decides whether a follow-up may be sent at `dueAt`. Checks run in severity order. */
export function evaluateFollowup(input: FollowupPolicyInput): FollowupDecision {
  if (input.contact.optedOut) return { allowed: false, reason: 'opted_out' };
  if (input.instance.followupsPaused) return { allowed: false, reason: 'followups_paused' };
  if (input.conversationStatus === 'human') return { allowed: false, reason: 'human_owned' };
  if (input.conversationStatus === 'closed') return { allowed: false, reason: 'conversation_closed' };
  if (input.leadInboundCount < 1) return { allowed: false, reason: 'lead_never_replied' };
  if (input.stage && isTerminalStage(input.stage)) return { allowed: false, reason: 'terminal_stage' };

  const maxAttempts = input.maxAttempts ?? MAX_FOLLOWUP_ATTEMPTS;
  const windowMs = (input.windowHours ?? FOLLOWUP_WINDOW_HOURS) * 3_600_000;
  const due = input.dueAt.getTime();
  if (maxInSlidingWindow(input.otherFollowupTimes.map((t) => t.getTime()), due, windowMs) > maxAttempts) {
    return { allowed: false, reason: 'max_attempts_reached' };
  }

  const tz = input.timezone ?? DEFAULT_TIMEZONE;
  const window = input.window ?? DEFAULT_ALLOWED_WINDOW;
  if (!isWithinAllowedHours(input.dueAt, tz, window)) {
    return { allowed: false, reason: 'outside_allowed_hours', nextAllowedAt: nextAllowedTime(input.dueAt, tz, window) };
  }
  return { allowed: true };
}
