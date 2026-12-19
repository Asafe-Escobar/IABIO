/**
 * Human-like sending (AGENTS.md section 3.3):
 * - "composing" for clamp(len(text) * 40 ms, 1500 ms, 6000 ms) + random jitter 0–1500 ms;
 * - never answer less than 2 s after the lead's message;
 * - group lead messages: 8 s without a new one before calling the agent.
 */

export const TYPING_MS_PER_CHAR = 40;
export const TYPING_MIN_MS = 1500;
export const TYPING_MAX_MS = 6000;
export const TYPING_JITTER_MAX_MS = 1500;
export const MIN_REPLY_DELAY_MS = 2000;
export const INBOUND_DEBOUNCE_MS = 8000;

export const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

/** Base typing time without jitter: clamp(len * 40, 1500, 6000). */
export function baseTypingMs(text: string): number {
  return clamp([...text].length * TYPING_MS_PER_CHAR, TYPING_MIN_MS, TYPING_MAX_MS);
}

/**
 * Typing time with jitter. `random` returns [0, 1) (inject for tests).
 * Result is in [1500, 7500).
 */
export function typingDelayMs(text: string, random: () => number = Math.random): number {
  const r = clamp(random(), 0, 0.999999);
  return baseTypingMs(text) + Math.floor(r * TYPING_JITTER_MAX_MS);
}

export interface SendPlanInput {
  text: string;
  /** When the lead's message (being answered) arrived; omit for messages that answer nothing. */
  inboundAt?: Date;
  now: Date;
  random?: () => number;
}

export interface SendPlan {
  /** Wait before starting "composing" (only to honour the 2 s minimum). */
  waitBeforeTypingMs: number;
  /** Duration of "composing". */
  typingMs: number;
  /** When the message is actually sent. */
  sendAt: Date;
}

/** Full timing for one outbound message: typing + jitter, never < 2 s after the inbound. */
export function planSend(input: SendPlanInput): SendPlan {
  const typingMs = typingDelayMs(input.text, input.random);
  const now = input.now.getTime();
  const earliest = input.inboundAt ? input.inboundAt.getTime() + MIN_REPLY_DELAY_MS : now;
  const waitBeforeTypingMs = Math.max(0, earliest - (now + typingMs));
  return { waitBeforeTypingMs, typingMs, sendAt: new Date(now + waitBeforeTypingMs + typingMs) };
}

/** Debounce: true when the last lead message is at least 8 s old, so the agent can run. */
export function isInboundBurstSettled(lastInboundAt: Date, now: Date, windowMs: number = INBOUND_DEBOUNCE_MS): boolean {
  return now.getTime() - lastInboundAt.getTime() >= windowMs;
}
