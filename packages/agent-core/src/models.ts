/**
 * Models and prices (USD per million tokens) used by the agent.
 * Turn: Sonnet 5.5. Reviewer, extractor, summarizer and learning: Haiku 5.5.
 */
export const TURN_MODEL = 'claude-sonnet-5-5';
export const FAST_MODEL = 'claude-haiku-5-5';

/** Server-side refusal fallback (Sonnet 5.5 only; Haiku 5.5 has no server-side fallback). */
export const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

interface Price {
  input: number;
  output: number;
  cacheRead: number;
  /** 5-minute cache write = 1.25x input. */
  cacheWrite: number;
}

const PRICES: Record<string, Price> = {
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  // Fallback target of Sonnet 5.5 refusals.
  'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  // OpenAI standard tier (openai.com/api/pricing, checked 2026-12): no cache-write surcharge.
  'gpt-5.5': { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 5 },
  'gpt-5.4-mini': { input: 0.75, output: 4.5, cacheRead: 0.075, cacheWrite: 0.75 },
};

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export const emptyUsage = (): TokenUsage => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });

export function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
  };
}

/** Reads the SDK usage object (Message or BetaMessage) by field. */
export function usageFrom(u: {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}): TokenUsage {
  return {
    inputTokens: u.input_tokens,
    outputTokens: u.output_tokens,
    cacheReadTokens: u.cache_read_input_tokens ?? 0,
    cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
  };
}

/** Exact id, or a dated snapshot of it (`gpt-5.5-2026-05-01`); never a variant like `gpt-5.5-pro`. */
function priceOf(model: string): Price | undefined {
  if (PRICES[model]) return PRICES[model];
  const snap = /^(.+)-\d{4}-\d{2}-\d{2}$/.exec(model);
  return snap ? PRICES[snap[1]!] : undefined;
}

export const isPricedModel = (model: string): boolean => priceOf(model) !== undefined;

/** The most expensive known price: unknown models are never under-counted against the spend cap. */
const MAX_PRICE: Price = Object.values(PRICES).reduce((a, b) => (b.output > a.output ? b : a));

/** Cost in USD; unknown models are priced at the most expensive known model. */
export function costUsd(model: string, u: TokenUsage): number {
  const p = priceOf(model) ?? MAX_PRICE;
  const total =
    u.inputTokens * p.input + u.outputTokens * p.output + u.cacheReadTokens * p.cacheRead + u.cacheWriteTokens * p.cacheWrite;
  return Math.round((total / 1_000_000) * 1e6) / 1e6;
}
