/**
 * Per-tenant AI runtime: settings from GET /internal/tenants/:id/agent-settings (AI on/off, provider
 * OpenAI or Anthropic with own or platform key, models, effort, spend cap, Voyage key, MCP servers), cached briefly.
 * Keys never reach logs: clients are cached by a hash of the key.
 */
import Anthropic from '@anthropic-ai/sdk';
import {
  agentSettingsSchema,
  AnthropicProvider,
  modelSettingsFrom,
  OpenAIEmbedder,
  OpenAIProvider,
  resolveProvider,
  type AgentApi,
  type AgentModelSettings,
  type AgentSettings,
  type AiProvider,
  type AiProviderName,
  type Embedder,
} from '@crm/agent-core';
import OpenAI from 'openai';
import { createHash } from 'node:crypto';

export interface TenantRuntime {
  settings: AgentSettings;
  provider: AiProviderName;
  client: AiProvider;
  embedder: Embedder;
  modelSettings: Partial<AgentModelSettings>;
}

export interface TenantRuntimes {
  get(tenantId: string): Promise<TenantRuntime>;
}

const keyHash = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 16);

export class CachedTenantRuntimes implements TenantRuntimes {
  private readonly cache = new Map<string, { at: number; runtime: TenantRuntime }>();
  private readonly clients = new Map<string, AiProvider>();
  private readonly embedders = new Map<string, Embedder>();

  constructor(
    private readonly opts: {
      api: AgentApi;
      /** Provider when the tenant has none (env AI_PROVIDER). */
      defaultProvider?: AiProviderName;
      /** Platform OpenAI key (env), used when the tenant has none; also for embeddings. */
      platformOpenAIKey?: string;
      ttlMs?: number;
      now?: () => number;
      makeClient?: (provider: AiProviderName, apiKey: string | null) => AiProvider;
      makeEmbedder?: (apiKey: string | null) => Embedder;
    },
  ) {}

  async get(tenantId: string): Promise<TenantRuntime> {
    const now = this.opts.now?.() ?? Date.now();
    const hit = this.cache.get(tenantId);
    if (hit && now - hit.at < (this.opts.ttlMs ?? 60_000)) return hit.runtime;
    const settings = agentSettingsSchema.parse(await this.opts.api.getAgentSettings(tenantId));
    const provider = resolveProvider(settings, this.opts.defaultProvider ?? 'openai');
    const runtime: TenantRuntime = {
      settings,
      provider,
      client: this.client(provider, settings),
      embedder: this.embedder(settings),
      modelSettings: modelSettingsFrom(settings, provider),
    };
    this.cache.set(tenantId, { at: now, runtime });
    return runtime;
  }

  private client(provider: AiProviderName, s: AgentSettings): AiProvider {
    const cfg = provider === 'openai' ? s.openai : s.anthropic;
    const own = cfg.keySource === 'own' ? (cfg.apiKey ?? null) : null;
    if (cfg.keySource === 'own' && !own) throw new Error(`tenant uses its own ${provider} key but none is configured`);
    const key = own ?? (provider === 'openai' ? (this.opts.platformOpenAIKey ?? null) : null);
    const id = `${provider}:${key ? keyHash(key) : 'platform'}`;
    let c = this.clients.get(id);
    if (!c) {
      c = this.opts.makeClient
        ? this.opts.makeClient(provider, key)
        : provider === 'openai'
          ? new OpenAIProvider(new OpenAI(key ? { apiKey: key } : {}))
          : new AnthropicProvider(key ? new Anthropic({ apiKey: key }) : new Anthropic());
      this.clients.set(id, c);
    }
    return c;
  }

  /** Embeddings must match the stored vectors: always OpenAI text-embedding-3-small (1024). */
  private embedder(s: AgentSettings): Embedder {
    const key = (s.openai.keySource === 'own' ? s.openai.apiKey : null) ?? this.opts.platformOpenAIKey ?? null;
    const id = key ? keyHash(key) : 'none';
    let e = this.embedders.get(id);
    if (!e) {
      e = this.opts.makeEmbedder
        ? this.opts.makeEmbedder(key)
        : key
          ? new OpenAIEmbedder({ apiKey: key })
          : // Turns degrade (no RAG, so no prices), onboarding/mining fail and retry; never crash.
            { embed: async () => Promise.reject(new Error('no OpenAI key for embeddings: set OPENAI_API_KEY or the tenant key')) };
      this.embedders.set(id, e);
    }
    return e;
  }
}
