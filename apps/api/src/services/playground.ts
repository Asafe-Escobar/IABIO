/**
 * "Testar o agente": one real turn (prompt, tools, reviewer) from `@crm/agent-core`
 * on a typed history. Nothing is sent to WhatsApp and nothing is written to the CRM
 * (agent-core's sandbox simulates handoff/side effects and offers only read MCP tools).
 */
import Anthropic from '@anthropic-ai/sdk';
import { AnthropicProvider, agentSettingsSchema, OpenAIProvider, runSandboxTurn, type AiClient, type ClaudeClient } from '@crm/agent-core';
import OpenAI from 'openai';
import { agentProfiles, and, desc, eq, messages, searchKnowledge, similarBrainExamples, tenants } from '@crm/db';
import { AppError, notFound } from '../errors.js';
import { brainVersionFor, getActiveProfile, playbookOf, profileFor } from './brain.js';
import { getConversation } from './conversations.js';
import { addSandboxSpend, getAgentSettings, type ConnectorDeps } from './connectors.js';
import type { ServiceCtx } from './context.js';
import { checkedBaseUrl, noRedirectFetch } from '../lib/ai-endpoint.js';
import type { EmbedderFor } from './embeddings.js';

export type SandboxRunner = typeof runSandboxTurn;

export interface PlaygroundDeps {
  connectors: ConnectorDeps;
  /** Same embedder as the knowledge index (queries must use the indexing model). */
  embedderFor: EmbedderFor;
  runner?: SandboxRunner | undefined;
}

export interface PlaygroundInput {
  history: { role: 'lead' | 'ai'; text: string }[];
  /** Profile version to test (e.g. the canary); default the active one. */
  profileVersion?: number | undefined;
}

export async function runPlayground(ctx: ServiceCtx, deps: PlaygroundDeps, tenantId: string, input: PlaygroundInput) {
  const profileRow = input.profileVersion
    ? (await ctx.db.select().from(agentProfiles).where(and(eq(agentProfiles.tenantId, tenantId), eq(agentProfiles.version, input.profileVersion))))[0]
    : await getActiveProfile(ctx.db, tenantId);
  if (!profileRow) throw notFound('Versão do perfil');
  return sandboxTurn(ctx, deps, tenantId, profileRow, input.history);
}

/**
 * Copilot "Sugestão da IA": the same sandbox turn on the conversation's recent history
 * (profile the conversation uses). Returns the text; nothing is sent or written.
 */
export async function suggestReply(ctx: ServiceCtx, deps: PlaygroundDeps, tenantId: string, conversationId: string) {
  const conv = await getConversation(ctx, tenantId, conversationId);
  const rows = await ctx.db
    .select({ author: messages.author, direction: messages.direction, text: messages.text, transcription: messages.transcription })
    .from(messages)
    .where(and(eq(messages.tenantId, tenantId), eq(messages.conversationId, conv.id)))
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(20);
  const history = rows
    .reverse()
    .map((m) => ({ role: m.direction === 'inbound' ? ('lead' as const) : ('ai' as const), text: (m.transcription ?? m.text ?? '').trim() }))
    .filter((m) => m.text);
  if (history.at(-1)?.role !== 'lead') return { suggestion: null, status: 'skipped' as const, skipReason: 'no_lead_message_to_answer' };
  const profileRow = await profileFor(ctx.db, tenantId, conv.id);
  if (!profileRow) throw notFound('Perfil do agente');
  const r = await sandboxTurn(ctx, deps, tenantId, profileRow, history);
  return { suggestion: r.replies.length ? r.replies.join('\n') : null, status: r.status, ...(r.skipReason ? { skipReason: r.skipReason } : {}) };
}

async function sandboxTurn(
  ctx: ServiceCtx,
  deps: PlaygroundDeps,
  tenantId: string,
  profileRow: { profile: unknown; version: number },
  history: PlaygroundInput['history'],
) {
  const [[tenant], raw] = await Promise.all([
    ctx.db.select({ tz: tenants.timezone, threshold: tenants.handoffThreshold }).from(tenants).where(eq(tenants.id, tenantId)),
    getAgentSettings(ctx, deps.connectors, tenantId),
  ]);
  if (!tenant) throw notFound('Tenant');

  const settings = agentSettingsSchema.parse(raw);
  const client = await aiClientFor(raw.provider, settings, deps.connectors.platform);
  const embedder = await deps.embedderFor(tenantId);

  // Playbook of the active brain version (the sandbox has no conversation for the canary bucket).
  const brain = await brainVersionFor(ctx.db, tenantId, '00000000-0000-4000-8000-000000000000');
  const playbook = brain ? await playbookOf(ctx.db, tenantId, brain.version) : [];

  const run = deps.runner ?? runSandboxTurn;
  const result = await run(
    {
      client,
      embedder,
      searchKnowledge: async (embedding, limit) =>
        (await searchKnowledge(ctx.db, { tenantId, embedding, limit })).map((h) => ({ id: h.id, title: h.title, content: h.content, similarity: h.similarity })),
      searchExamples: async (embedding, limit) =>
        (await similarBrainExamples(ctx.db, { tenantId, embedding, limit })).map((h) => ({ id: h.id, content: h.content, similarity: h.similarity })),
    },
    {
      tenantId,
      timezone: tenant.tz,
      handoffThreshold: tenant.threshold,
      profile: profileRow.profile,
      profileVersion: profileRow.version,
      playbook: playbook.map((p) => ({ content: p.content })),
      settings,
      history,
    },
  );
  await addSandboxSpend(ctx.db, tenantId, result.costUsd);
  return result;
}

/** Turn client of the tenant's provider: its own key (keySource own) or the platform's. */
async function aiClientFor(
  provider: 'openai' | 'anthropic',
  s: ReturnType<typeof agentSettingsSchema.parse>,
  platform: ConnectorDeps['platform'],
): Promise<AiClient> {
  if (provider === 'openai') {
    const apiKey = s.openai.keySource === 'own' ? s.openai.apiKey : platform.openaiApiKey;
    if (!apiKey) throw new AppError('UNPROCESSABLE', 'Sem chave da OpenAI: configure o conector ou a chave da plataforma');
    const baseURL = await checkedBaseUrl(s.openai);
    return new OpenAIProvider(new OpenAI({ apiKey, maxRetries: 0, ...(baseURL ? { baseURL, fetch: noRedirectFetch } : {}) }));
  }
  const apiKey = s.anthropic.keySource === 'own' ? s.anthropic.apiKey : platform.anthropicApiKey;
  if (!apiKey) throw new AppError('UNPROCESSABLE', 'Sem chave da Anthropic: configure o conector ou a chave da plataforma');
  const baseURL = await checkedBaseUrl(s.anthropic);
  return new AnthropicProvider(new Anthropic({ apiKey, maxRetries: 0, ...(baseURL ? { baseURL, fetch: noRedirectFetch } : {}) }) as unknown as ClaudeClient);
}
