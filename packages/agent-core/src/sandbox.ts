/**
 * Sandbox turn for the "Testar o agente" screen: the real turn (prompt, tools, reviewer) on a
 * typed history, with nothing sent or written. Qualification/score/handoff stay in memory, and
 * MCP side-effect tools are not offered (read tools only).
 */
import { randomUUID } from 'node:crypto';
import { asProvider, type AiClient } from './ai/provider.js';
import type { Embedder } from './embedder.js';
import { emptyUsage } from './models.js';
import { conversationContextSchema, type AgentApi, type ExampleHit, type KnowledgeHit, type TurnContext } from './ports.js';
import { canRunAgent, disabledHandoffReasons, modelSettingsFrom, resolveProvider, type AgentSettings } from './settings.js';
import { runTurn, type TurnResult } from './turn.js';

export interface SandboxTurnInput {
  tenantId: string;
  timezone: string;
  handoffThreshold: number;
  profile: unknown;
  profileVersion: number;
  playbook: { content: string }[];
  /** Parsed with `agentSettingsSchema` (same as GET /internal/tenants/:id/agent-settings). */
  settings: AgentSettings;
  /** Oldest first; the last one must be from the lead. */
  history: { role: 'lead' | 'ai'; text: string }[];
}

export interface SandboxTurnDeps {
  client: AiClient;
  embedder: Embedder;
  searchKnowledge(embedding: number[], limit: number): Promise<KnowledgeHit[]>;
  searchExamples?(embedding: number[], limit: number): Promise<ExampleHit[]>;
  now?: () => Date;
}

export type SandboxTurnResult = Pick<
  TurnResult,
  'status' | 'skipReason' | 'replies' | 'handoff' | 'reviewerVerdict' | 'reviewerReason' | 'toolCalls' | 'usage' | 'costUsd' | 'model'
>;

const noWrite = async () => {};

export async function runSandboxTurn(deps: SandboxTurnDeps, input: SandboxTurnInput): Promise<SandboxTurnResult> {
  if (input.history.length === 0 || input.history.at(-1)!.role !== 'lead') throw new Error('the last message must be from the lead');
  // Only the spend cap blocks the sandbox: testing before turning the AI on is the point.
  const gate = canRunAgent({ ...input.settings, aiEnabled: true });
  if (!gate.ok) {
    return { status: 'skipped', skipReason: gate.reason, replies: [], reviewerVerdict: 'skipped', toolCalls: [], usage: emptyUsage(), costUsd: 0, model: '' };
  }
  const now = deps.now?.() ?? new Date();
  const messages = input.history.map((m, i) => ({
    id: randomUUID(),
    direction: m.role === 'lead' ? ('inbound' as const) : ('outbound' as const),
    author: m.role,
    type: 'text' as const,
    text: m.text,
    createdAt: new Date(now.getTime() - (input.history.length - i) * 1000).toISOString(),
  }));
  const ctx = conversationContextSchema.parse({
    tenant: {
      id: input.tenantId,
      timezone: input.timezone,
      handoffThreshold: input.handoffThreshold,
      promptRolloutPercent: 0,
      profile: input.profile,
      profileVersion: input.profileVersion,
    },
    brain: { version: 0, playbook: input.playbook },
    contact: { id: randomUUID(), name: null, memories: [] },
    opportunity: { id: randomUUID(), stage: 'NEW', score: 0, attribution: null, qualifications: [], missingFields: [] },
    conversation: {
      id: randomUUID(),
      instanceId: randomUUID(),
      status: 'ai',
      summary: null,
      summarizedUntilMessageId: null,
      aiTurns: messages.filter((m) => m.direction === 'outbound').length,
      unsummarizedCount: messages.length,
    },
    messages,
    latestInboundMessageId: messages.at(-1)!.id,
    signals: { firstMessage: messages.length === 1 },
  }) as TurnContext;

  const api = {
    searchKnowledge: (_t: string, e: number[], k: number) => deps.searchKnowledge(e, k),
    searchExamples: (_t: string, e: number[], k: number) => (deps.searchExamples ? deps.searchExamples(e, k) : Promise.resolve([])),
    upsertQualification: noWrite,
    updateScore: noWrite,
  } as unknown as AgentApi;
  const mcpServers = input.settings.mcpServers
    .map((s) => ({ ...s, tools: s.tools.filter((t) => t.mode === 'read') }))
    .filter((s) => s.tools.length > 0);

  const res = await runTurn(
    { client: deps.client, api, embedder: deps.embedder, settings: modelSettingsFrom(input.settings, resolveProvider(input.settings)), mcpServers, disabledHandoffs: disabledHandoffReasons(input.settings), now: () => now },
    ctx,
  );
  const { status, skipReason, replies, handoff, reviewerVerdict, reviewerReason, toolCalls, usage, costUsd, model } = res;
  return {
    status,
    replies,
    reviewerVerdict,
    toolCalls,
    usage,
    costUsd,
    model,
    ...(skipReason ? { skipReason } : {}),
    ...(handoff ? { handoff } : {}),
    ...(reviewerReason ? { reviewerReason } : {}),
  };
}
