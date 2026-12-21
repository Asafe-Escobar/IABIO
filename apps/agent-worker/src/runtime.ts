/**
 * Per-tenant AI runtime: settings from GET /internal/tenants/:id/agent-settings (AI on/off, provider
 * OpenAI or Anthropic with own or platform key, models, effort, spend cap, Voyage key, MCP servers), cached briefly.
 * Keys never reach logs: clients are cached by a hash of the key.
 */
import {
  agentSettingsSchema,
  createCheckedAiProvider,
  createEmbedder,
  resolveAi,
  type AgentApi,
  type AgentModelSettings,
  type AgentSettings,
  type AiProvider,
  type AiProviderName,
  type Embedder,
} from '@crm/agent-core';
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
      makeClient?: (provider: AiProviderName, apiKey: string | null, baseUrl?: string | null) => AiProvider | Promise<AiProvider>;
      makeEmbedder?: (apiKey: string | null) => Embedder;
    },
  ) {}

  async get(tenantId: string): Promise<TenantRuntime> {
    const now = this.opts.now?.() ?? Date.now();
    const hit = this.cache.get(tenantId);
    if (hit && now - hit.at < (this.opts.ttlMs ?? 60_000)) return hit.runtime;
    const settings = agentSettingsSchema.parse(await this.opts.api.getAgentSettings(tenantId));
    // Same factory as the API: one provider resolution and one embedding model everywhere.
    const ai = resolveAi(settings, {
      defaultProvider: this.opts.defaultProvider ?? 'openai',
      ...(this.opts.platformOpenAIKey ? { platformOpenAIKey: this.opts.platformOpenAIKey } : {}),
    });
    const runtime: TenantRuntime = {
      settings,
      provider: ai.provider,
      // A tenant base URL is checked (https, public host) before the client is built; the client
      // re-checks the host on every request and never follows redirects (SSRF).
      client: await this.cachedAsync(this.clients, `${ai.provider}:${ai.apiKey ? keyHash(ai.apiKey) : 'platform'}:${ai.baseUrl ?? 'default'}`, () =>
        (this.opts.makeClient ?? createCheckedAiProvider)(ai.provider, ai.apiKey, ai.baseUrl),
      ),
      embedder: this.cached(this.embedders, ai.embeddingKey ? keyHash(ai.embeddingKey) : 'none', () =>
        (this.opts.makeEmbedder ?? createEmbedder)(ai.embeddingKey),
      ),
      modelSettings: ai.modelSettings,
    };
    this.cache.set(tenantId, { at: now, runtime });
    return runtime;
  }

  private async cachedAsync<T>(map: Map<string, T>, id: string, make: () => T | Promise<T>): Promise<T> {
    let v = map.get(id);
    if (!v) map.set(id, (v = await make()));
    return v;
  }

  private cached<T>(map: Map<string, T>, id: string, make: () => T): T {
    let v = map.get(id);
    if (!v) map.set(id, (v = make()));
    return v;
  }
}
