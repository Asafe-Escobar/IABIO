/**
 * One place that turns tenant settings into the AI client and the embedder, for the worker AND
 * the API (playground, suggestions), so queries and stored vectors always use the same model.
 */
import Anthropic from '@anthropic-ai/sdk';
import { checkPublicBaseUrl, defaultHostResolver, guardedFetch, type HostResolver } from './endpoint.js';
import OpenAI from 'openai';
import type { Embedder } from '../embedder.js';
import { isPricedModel } from '../models.js';
import { agentSettingsSchema, modelSettingsFrom, resolveProvider, type AgentSettings, type AiProviderName } from '../settings.js';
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
  /** Custom API base URL of the provider connector; null = official API host. */
  baseUrl: string | null;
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
  // A custom endpoint only with the tenant's own key: the platform key must never be sent to a
  // host the tenant chose (nor the SDK's env key, read when apiKey is null).
  const baseUrl = own ? cfg.baseUrl || null : null;
  const embeddingKey = (s.openai.keySource === 'own' ? s.openai.apiKey : null) ?? env.platformOpenAIKey ?? null;
  const modelSettings = modelSettingsFrom(s, provider);
  if (!own) {
    // Platform key: only priced models (the spend cap must hold); anything else falls back to the defaults.
    const defaults = modelSettingsFrom(agentSettingsSchema.parse({ aiEnabled: true }), provider);
    if (modelSettings.turnModel && !isPricedModel(modelSettings.turnModel)) modelSettings.turnModel = defaults.turnModel!;
    if (modelSettings.fastModel && !isPricedModel(modelSettings.fastModel)) modelSettings.fastModel = defaults.fastModel!;
  }
  return { provider, apiKey, baseUrl, embeddingKey, modelSettings };
}

/** Builds the provider client for any OpenAI- or Anthropic-compatible endpoint (`baseUrl`). */
export function createAiProvider(
  provider: AiProviderName,
  apiKey: string | null,
  baseUrl: string | null = null,
  resolver: HostResolver = defaultHostResolver,
): AiProvider {
  if (baseUrl && !apiKey) throw new Error('a custom AI endpoint requires the tenant own key');
  // A custom endpoint: every request re-checks the host is public and redirects are refused (SSRF).
  const base = baseUrl ? { baseURL: baseUrl, fetch: guardedFetch(resolver) } : {};
  return provider === 'openai'
    ? new OpenAIProvider(new OpenAI({ ...(apiKey ? { apiKey } : {}), ...base }))
    : new AnthropicProvider(new Anthropic({ ...(apiKey ? { apiKey } : {}), ...base }));
}

/**
 * Like createAiProvider, but first refuses a custom endpoint that is not https to a public host
 * (UnsafeEndpointError). Use this wherever the base URL comes from tenant settings.
 */
export async function createCheckedAiProvider(
  provider: AiProviderName,
  apiKey: string | null,
  baseUrl: string | null = null,
  resolver: HostResolver = defaultHostResolver,
): Promise<AiProvider> {
  const checked = baseUrl ? await checkPublicBaseUrl(baseUrl, resolver) : null;
  return createAiProvider(provider, apiKey, checked, resolver);
}

/** The only embedder the product uses (EMBEDDING_MODEL_ID). Without a key, calls fail (never crash on start). */
export function createEmbedder(apiKey: string | null): Embedder {
  return apiKey
    ? new OpenAIEmbedder({ apiKey })
    : { embed: async () => Promise.reject(new Error('no OpenAI key for embeddings: set OPENAI_API_KEY or the tenant key')) };
}
