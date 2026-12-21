/**
 * Per-tenant AI settings (docs/onboarding-and-connectors.md section 2), as returned by
 * GET /internal/tenants/:tenantId/agent-settings, plus the MCP connector request parts and the
 * Anthropic connection test.
 */
import Anthropic from '@anthropic-ai/sdk';
import { DEFAULT_FAST_MODEL, DEFAULT_MAIN_MODEL, EFFORT_LEVELS, MCP_TOOL_MODES, MCP_TOOL_NAME_PATTERN } from '@crm/shared';
import type { HandoffReason } from '@crm/shared';
import { z } from 'zod';
import { OPENAI_FAST_MODEL, OPENAI_TURN_MODEL } from './ai/constants.js';
import type { ClaudeClient } from './client.js';
import type { AgentModelSettings } from './turn.js';

export const MCP_BETA = 'mcp-client-2025-11-20';

export const mcpServerSettingSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  url: z.string().startsWith('https://'),
  token: z.string().nullish(),
  description: z.string().nullish(),
  tools: z.array(z.object({ name: z.string().regex(MCP_TOOL_NAME_PATTERN), mode: z.enum(MCP_TOOL_MODES) })).default([]),
});
export type McpServerSetting = z.infer<typeof mcpServerSettingSchema>;

export const AI_PROVIDERS = ['openai', 'anthropic'] as const;
export type AiProviderName = (typeof AI_PROVIDERS)[number];

const anthropicSettingsSchema = z.object({
  keySource: z.enum(['platform', 'own']).default('platform'),
  /** Decrypted only when keySource = own. Never log it. */
  apiKey: z.string().nullish(),
  /** Any model id the endpoint accepts (no vendor lock). */
  mainModel: z.string().trim().min(1).max(200).default(DEFAULT_MAIN_MODEL),
  fastModel: z.string().trim().min(1).max(200).default(DEFAULT_FAST_MODEL),
  /** Custom Anthropic-compatible endpoint; null = official API. */
  baseUrl: z.string().url().nullish(),
  effort: z.enum(EFFORT_LEVELS).default('low'),
  monthlySpendLimitUsd: z.number().positive().nullable().default(null),
  monthSpendUsd: z.number().min(0).default(0),
});

const openaiSettingsSchema = z.object({
  keySource: z.enum(['platform', 'own']).default('platform'),
  /** Decrypted only when keySource = own. Never log it. */
  apiKey: z.string().nullish(),
  mainModel: z.string().trim().min(1).max(200).default(OPENAI_TURN_MODEL),
  fastModel: z.string().trim().min(1).max(200).default(OPENAI_FAST_MODEL),
  /** Custom OpenAI-compatible endpoint; null = official API. */
  baseUrl: z.string().url().nullish(),
  effort: z.enum(EFFORT_LEVELS).default('low'),
});

export const agentSettingsSchema = z.object({
  aiEnabled: z.boolean(),
  /** null = the worker default (env AI_PROVIDER, openai if unset). */
  provider: z.enum(AI_PROVIDERS).nullish(),
  anthropic: z.preprocess((v) => v ?? {}, anthropicSettingsSchema),
  openai: z.preprocess((v) => v ?? {}, openaiSettingsSchema),
  /** Monthly cap for whichever provider; falls back to the anthropic fields. */
  monthlySpendLimitUsd: z.number().positive().nullish(),
  monthSpendUsd: z.number().min(0).nullish(),
  voyage: z.object({ apiKey: z.string().nullish(), model: z.string().default('voyage-3') }).nullish(),
  mcpServers: z.array(mcpServerSettingSchema).default([]),
  /** false = the agent must not hand off for that reason (the score threshold still applies). */
  handoffTriggers: z
    .object({
      lead_requested_human: z.boolean().default(true),
      out_of_policy_negotiation: z.boolean().default(true),
      complaint_or_sensitive: z.boolean().default(true),
      knowledge_gap: z.boolean().default(true),
    })
    .partial()
    .nullish(),
  /** Scheduling by the AI; null = the AI does not schedule. Google needs the tenant's OAuth connection. */
  calendar: z
    .object({
      provider: z.enum(['google', 'internal']).default('internal'),
      durationMinutes: z.number().int().min(10).max(480).default(30),
      minNoticeMinutes: z.number().int().min(0).max(10_080).default(120),
      horizonDays: z.number().int().min(1).max(60).default(14),
      appointmentType: z.string().default('first_visit'),
    })
    .nullish(),
  /** Appointment reminders 24h and 2h before, with attendance confirmation. */
  reminders: z.object({ enabled: z.boolean().default(true) }).nullish(),
  /** Follow-ups of a stalled lead or an abandoned scheduling (max 2 in 72h, 08-20h). */
  followups: z.object({ enabled: z.boolean().default(true) }).nullish(),
});
export type AgentSettings = z.infer<typeof agentSettingsSchema>;

/** Models that accept the server-side refusal fallback (`fallbacks: "default"`). Haiku has none. */
const FALLBACK_MODELS = new Set(['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-opus-5', 'claude-fable-5-1', 'claude-fable-5-2']);

/** Handoff reasons the tenant turned off. */
export function disabledHandoffReasons(s: AgentSettings): Set<HandoffReason> {
  return new Set(Object.entries(s.handoffTriggers ?? {}).filter(([, on]) => on === false).map(([k]) => k as HandoffReason));
}

export function resolveProvider(s: AgentSettings, envDefault: AiProviderName = 'openai'): AiProviderName {
  return s.provider ?? envDefault;
}

export function modelSettingsFrom(s: AgentSettings, provider: AiProviderName = 'anthropic'): Partial<AgentModelSettings> {
  if (provider === 'openai') {
    return { turnModel: s.openai.mainModel, fastModel: s.openai.fastModel, turnEffort: s.openai.effort, refusalFallback: false };
  }
  return {
    turnModel: s.anthropic.mainModel,
    fastModel: s.anthropic.fastModel,
    turnEffort: s.anthropic.effort,
    refusalFallback: FALLBACK_MODELS.has(s.anthropic.mainModel),
  };
}

export type SpendDecision = { ok: true } | { ok: false; reason: 'ai_disabled' | 'spend_limit_reached' };

/** Whether the agent may run a turn for this tenant now. */
export function canRunAgent(s: AgentSettings): SpendDecision {
  if (!s.aiEnabled) return { ok: false, reason: 'ai_disabled' };
  const limit = s.monthlySpendLimitUsd ?? s.anthropic.monthlySpendLimitUsd;
  const spent = s.monthSpendUsd ?? s.anthropic.monthSpendUsd;
  if (limit != null && spent >= limit) return { ok: false, reason: 'spend_limit_reached' };
  return { ok: true };
}

/** MCP server name as the API sees it: stable per server, [a-zA-Z0-9_-]. */
export function mcpServerName(server: Pick<McpServerSetting, 'id' | 'name'>): string {
  const slug = server.name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 40);
  return `${slug || 'mcp'}_${server.id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8)}`;
}

export interface McpRequestParts {
  servers: Anthropic.Beta.BetaRequestMCPServerURLDefinition[];
  toolsets: Anthropic.Beta.BetaMCPToolset[];
  /** server name -> tool name -> mode (to log calls and send actions to the reviewer). */
  modes: Map<string, Map<string, 'read' | 'action'>>;
}

/**
 * MCP connector parts: only servers with at least one enabled tool, allowlist mode
 * (`default_config.enabled = false`, each enabled tool turned on). Sorted, so the tool list (the
 * start of the cached prefix) is byte-stable between turns.
 */
export function buildMcpParts(servers: readonly McpServerSetting[]): McpRequestParts | null {
  const usable = servers
    .filter((s) => s.tools.length > 0)
    .map((s) => ({ ...s, apiName: mcpServerName(s) }))
    .sort((a, b) => a.apiName.localeCompare(b.apiName));
  if (usable.length === 0) return null;
  const modes = new Map<string, Map<string, 'read' | 'action'>>();
  return {
    servers: usable.map((s) => ({
      type: 'url' as const,
      url: s.url,
      name: s.apiName,
      ...(s.token ? { authorization_token: s.token } : {}),
    })),
    toolsets: usable.map((s) => {
      const tools = [...s.tools].sort((a, b) => a.name.localeCompare(b.name));
      modes.set(s.apiName, new Map(tools.map((t) => [t.name, t.mode])));
      return {
        type: 'mcp_toolset' as const,
        mcp_server_name: s.apiName,
        default_config: { enabled: false },
        configs: Object.fromEntries(tools.map((t) => [t.name, { enabled: true }])),
      };
    }),
    modes,
  };
}

export type ConnectionTestResult =
  | { ok: true; model: string; latencyMs: number }
  | { ok: false; error: 'invalid_key' | 'permission_denied' | 'model_not_found' | 'rate_limited' | 'network' | 'api_error'; message: string };

/**
 * "Testar conexão" for the Anthropic connector: one minimal call to the fast model.
 * Pass `client` in tests; otherwise a client is built from `apiKey` (or the platform credentials).
 * The returned message never contains the key.
 */
export async function testAnthropicConnection(opts: { model: string; apiKey?: string | null; client?: ClaudeClient }): Promise<ConnectionTestResult> {
  const client: ClaudeClient = opts.client ?? new Anthropic(opts.apiKey ? { apiKey: opts.apiKey, maxRetries: 0 } : { maxRetries: 0 });
  const started = Date.now();
  try {
    const res = await client.messages.create(
      { model: opts.model, max_tokens: 64, output_config: { effort: 'low' }, messages: [{ role: 'user', content: 'Responda apenas: ok' }] },
      { timeout: 20_000 },
    );
    return { ok: true, model: res.model, latencyMs: Date.now() - started };
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) return { ok: false, error: 'invalid_key', message: 'Chave inválida ou revogada.' };
    if (err instanceof Anthropic.PermissionDeniedError) return { ok: false, error: 'permission_denied', message: 'A chave não tem permissão para este modelo.' };
    if (err instanceof Anthropic.NotFoundError) return { ok: false, error: 'model_not_found', message: `Modelo não encontrado: ${opts.model}.` };
    if (err instanceof Anthropic.RateLimitError) return { ok: false, error: 'rate_limited', message: 'Limite de uso atingido; tente de novo em instantes.' };
    if (err instanceof Anthropic.APIConnectionError) return { ok: false, error: 'network', message: 'Não foi possível conectar à API da Anthropic.' };
    if (err instanceof Anthropic.APIError) return { ok: false, error: 'api_error', message: `Erro da API (${err.status ?? 'sem status'}).` };
    return { ok: false, error: 'api_error', message: 'Erro inesperado ao testar a conexão.' };
  }
}
