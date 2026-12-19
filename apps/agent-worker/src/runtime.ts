/**
 * Per-tenant AI runtime: settings from GET /internal/tenants/:id/agent-settings (AI on/off, own or
 * platform Anthropic key, models, effort, spend cap, Voyage key, MCP servers), cached briefly.
 * Keys never reach logs: clients are cached by a hash of the key.
 */
import Anthropic from '@anthropic-ai/sdk';
import {
  agentSettingsSchema,
  modelSettingsFrom,
  VoyageEmbedder,
  type AgentApi,
  type AgentModelSettings,
  type AgentSettings,
  type ClaudeClient,
  type Embedder,
} from '@crm/agent-core';
import { createHash } from 'node:crypto';

export interface TenantRuntime {
  settings: AgentSettings;
  client: ClaudeClient;
  embedder: Embedder;
  modelSettings: Partial<AgentModelSettings>;
}

export interface TenantRuntimes {
  get(tenantId: string): Promise<TenantRuntime>;
}

const keyHash = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 16);

export class CachedTenantRuntimes implements TenantRuntimes {
  private readonly cache = new Map<string, { at: number; runtime: TenantRuntime }>();
  private readonly clients = new Map<string, ClaudeClient>();
  private readonly embedders = new Map<string, Embedder>();

  constructor(
    private readonly opts: {
      api: AgentApi;
      /** Platform Voyage key (env), used when the tenant has none. */
      platformVoyageKey?: string;
      ttlMs?: number;
      now?: () => number;
      makeClient?: (apiKey: string | null) => ClaudeClient;
      makeEmbedder?: (apiKey: string, model: string) => Embedder;
    },
  ) {}

  async get(tenantId: string): Promise<TenantRuntime> {
    const now = this.opts.now?.() ?? Date.now();
    const hit = this.cache.get(tenantId);
    if (hit && now - hit.at < (this.opts.ttlMs ?? 60_000)) return hit.runtime;
    const settings = agentSettingsSchema.parse(await this.opts.api.getAgentSettings(tenantId));
    const runtime: TenantRuntime = {
      settings,
      client: this.client(settings),
      embedder: this.embedder(settings),
      modelSettings: modelSettingsFrom(settings),
    };
    this.cache.set(tenantId, { at: now, runtime });
    return runtime;
  }

  private client(s: AgentSettings): ClaudeClient {
    const own = s.anthropic.keySource === 'own' ? (s.anthropic.apiKey ?? null) : null;
    if (s.anthropic.keySource === 'own' && !own) throw new Error('tenant uses its own Anthropic key but none is configured');
    const id = own ? keyHash(own) : 'platform';
    let c = this.clients.get(id);
    if (!c) {
      c = this.opts.makeClient ? this.opts.makeClient(own) : own ? new Anthropic({ apiKey: own }) : new Anthropic();
      this.clients.set(id, c);
    }
    return c;
  }

  private embedder(s: AgentSettings): Embedder {
    const key = s.voyage?.apiKey || this.opts.platformVoyageKey;
    if (!key) {
      // Turns degrade (no RAG, so no prices), onboarding fails and retries; never crash on startup.
      return { embed: async () => Promise.reject(new Error('no Voyage key: configure the tenant connector or VOYAGE_API_KEY')) };
    }
    const model = s.voyage?.model ?? 'voyage-3';
    const id = `${keyHash(key)}:${model}`;
    let e = this.embedders.get(id);
    if (!e) {
      e = this.opts.makeEmbedder ? this.opts.makeEmbedder(key, model) : new VoyageEmbedder({ apiKey: key, model });
      this.embedders.set(id, e);
    }
    return e;
  }
}
