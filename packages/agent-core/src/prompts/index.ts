/**
 * Versioned prompts (AGENTS.md 7.6). Each version is a module; the version id is stored in every
 * agent_run. A new version is rolled out to `promptRolloutPercent` of conversations first.
 */
import { createHash } from 'node:crypto';
import * as v1 from './v1.js';
import * as v2 from './v2.js';

export interface PromptSet {
  VERSION: string;
  systemBlockA: typeof v1.systemBlockA;
  systemBlockB: typeof v1.systemBlockB;
  REVIEWER_SYSTEM: string;
  EXTRACTOR_SYSTEM: string;
  SUMMARIZER_SYSTEM: string;
}

export const PROMPTS: Record<string, PromptSet> = { v1, v2 };
/** v2 adds clinical safety: not rolled out gradually, safety applies to every conversation. */
export const STABLE_PROMPT_VERSION = 'v2';
/** Version under rollout; equal to the stable one when nothing is being tested. */
export const CANDIDATE_PROMPT_VERSION = 'v2';

/**
 * Picks the prompt version for a conversation: deterministic per conversation (a conversation never
 * flips between versions, which would also break the prompt cache).
 */
export function selectPromptVersion(conversationId: string, rolloutPercent: number): string {
  if (CANDIDATE_PROMPT_VERSION === STABLE_PROMPT_VERSION) return STABLE_PROMPT_VERSION;
  const bucket = createHash('sha256').update(conversationId).digest().readUInt16BE(0) % 100;
  return bucket < rolloutPercent ? CANDIDATE_PROMPT_VERSION : STABLE_PROMPT_VERSION;
}

export function getPrompts(version: string): PromptSet {
  const set = PROMPTS[version];
  if (!set) throw new Error(`unknown prompt version: ${version}`);
  return set;
}
