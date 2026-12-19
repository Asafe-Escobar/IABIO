/**
 * One place that turns tenant settings into the AI client and the embedder, for the worker AND
 * the API (playground, suggestions), so queries and stored vectors always use the same model.
 */
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import type { Embedder } from '../embedder.js';
import { modelSettingsFrom, resolveProvider, type AgentSettings, type AiProviderName } from '../settings.js';
import type { AgentModelSettings } from '../turn.js';
import { EMBEDDING_DIMENSIONS, OPENAI_EMBEDDING_MODEL } from './constants.js';
import { OpenAIEmbedder, OpenAIProvider } from './openai.js';
import { AnthropicProvider, type AiProvider } from './provider.js';

/** Stored with each vector (or index version): a different id means the vectors must be rebuilt. */
export const EMBEDDING_MODEL_ID = `openai:${OPENAI_EMBEDDING_MODEL}:${EMBEDDING_DIMENSIONS}`;

export interface AiEnv {
  /** Provider when the tenant has none (env AI_PROVIDER). */
  defaultProvider?: AiProviderName;
  /** Platform OpenAI key (env OPENAI_API_KEY); also used for embeddings. */
  platformOpenAIKey?: string;
}

export interface ResolvedAi {
  provider: AiProviderName;
  /** Key for the chosen provider; null = platform credentials from the SDK's own env. */
  apiKey: string | null;
  /** Key for embeddings (always OpenAI). */
  embeddingKey: string | null;
  modelSettings: Partial<AgentModelSettings>;
}

export function resolveAi(s: AgentSettings, env: AiEnv = {}): ResolvedAi {
  const provider = resolveProvider(s, env.defaultProvider ?? 'openai');
  const cfg = provider === 'openai' ? s.openai : s.anthropic;
  const own = cfg.keySource === 'own' ? (cfg.apiKey ?? null) : null;
  if (cfg.keySource === 'own' && !own) throw new Error(`tenant uses its own ${provider} key but none is configured`);
  const apiKey = own ?? (provider === 'openai' ? (env.platformOpenAIKey ?? null) : null);
  const embeddingKey = (s.openai.keySource === 'own' ? s.openai.apiKey : null) ?? env.platformOpenAIKey ?? null;
  return { provider, apiKey, embeddingKey, modelSettings: modelSettingsFrom(s, provider) };
}

export function createAiProvider(provider: AiProviderName, apiKey: string | null): AiProvider {
  return provider === 'openai'
    ? new OpenAIProvider(new OpenAI(apiKey ? { apiKey } : {}))
    : new AnthropicProvider(apiKey ? new Anthropic({ apiKey }) : new Anthropic());
}

/** The only embedder the product uses (EMBEDDING_MODEL_ID). Without a key, calls fail (never crash on start). */
export function createEmbedder(apiKey: string | null): Embedder {
  return apiKey
    ? new OpenAIEmbedder({ apiKey })
    : { embed: async () => Promise.reject(new Error('no OpenAI key for embeddings: set OPENAI_API_KEY or the tenant key')) };
}
