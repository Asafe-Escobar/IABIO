import { OPT_OUT_KEYWORDS } from './enums.js';

/** Lower-case, strip accents and punctuation, collapse spaces. */
export function normalizeText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const KEYWORD_PATTERNS = OPT_OUT_KEYWORDS.map((k) => new RegExp(`(^|\\s)${normalizeText(k)}(\\s|$)`));

/**
 * True if the message contains an opt-out keyword of section 3.1 item 4
 * ("parar", "sair", "não quero", "pare", "remover"), as whole words, ignoring
 * case, accents and punctuation. Irritation detection is the classifier's job.
 *
 * Deliberately conservative (any occurrence counts): a false positive only
 * stops automatic messages, a false negative risks a block.
 */
export function isOptOutMessage(text: string | null | undefined): boolean {
  if (!text) return false;
  const normalized = normalizeText(text);
  return KEYWORD_PATTERNS.some((re) => re.test(normalized));
}
