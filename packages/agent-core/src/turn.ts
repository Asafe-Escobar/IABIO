/**
 * One AI turn (AGENTS.md 7.1, docs/agent-brain.md section 5): manual tool loop on Sonnet 5.5,
 * structured final output (1–3 bubbles), reviewer with up to 2 retries, then handoff.
 * This function does not send anything: it returns what to send; `processTurn` sends it.
 * Tool side effects (qualification, score) go through `AgentApi` while the loop runs.
 */
import type Anthropic from '@anthropic-ai/sdk';
import type { HandoffReason } from '@crm/shared';
import type { ClaudeClient } from './client.js';
import { buildTurnRequest, MAX_AI_TURNS } from './context.js';
import type { Embedder } from './embedder.js';
import { addUsage, costUsd, emptyUsage, FALLBACK_BETA, FAST_MODEL, TURN_MODEL, usageFrom, type TokenUsage } from './models.js';
import { deterministicReview, turnOutputFormat, type TurnOutput } from './output.js';
import { messageText, type AgentApi, type ContextMessage, type ConversationContext, type ExampleHit, type TurnContext } from './ports.js';
import { parseAgentProfile } from './profile.js';
import { getPrompts, selectPromptVersion } from './prompts/index.js';
import { reviewDraft } from './reviewer.js';
import { buildMcpParts, MCP_BETA, type McpServerSetting } from './settings.js';
import { executeTool, type ToolState } from './tools.js';

/** AGENTS.md 7.1: at most 8 tool calls per turn. */
export const MAX_TOOL_CALLS_PER_TURN = 8;
/** Reviewer rejections allowed before handoff (2 retries => 3 attempts). */
export const MAX_REVIEW_RETRIES = 2;
/** Safety net on model round trips within one turn. */
export const MAX_MODEL_CALLS_PER_TURN = 14;
export const EXAMPLES_K = 3;

/** Fixed, pre-approved text used when the turn ends in a handoff without an approved reply. */
export const HANDOFF_HOLDING_MESSAGE = 'Vou chamar alguém do time para continuar com você por aqui, só um instante.';

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface AgentModelSettings {
  turnModel: string;
  fastModel: string;
  turnEffort: Effort;
  /** Server-side refusal fallback (only models that support it, e.g. Sonnet 5.5). */
  refusalFallback: boolean;
  maxTokens: number;
}

export const DEFAULT_MODEL_SETTINGS: AgentModelSettings = {
  turnModel: TURN_MODEL,
  fastModel: FAST_MODEL,
  turnEffort: 'low',
  refusalFallback: true,
  maxTokens: 16000,
};

export interface TurnDeps {
  client: ClaudeClient;
  api: AgentApi;
  embedder: Embedder;
  now?: () => Date;
  settings?: Partial<AgentModelSettings>;
  includeImages?: boolean;
  /** Tenant MCP servers; only enabled tools are passed (allowlist). */
  mcpServers?: readonly McpServerSetting[];
  /** Handoff reasons the tenant turned off (`disabledHandoffReasons`). */
  disabledHandoffs?: ReadonlySet<HandoffReason>;
}

export interface ToolCallLog {
  name: string;
  ok: boolean;
  latencyMs: number;
}

export interface TurnResult {
  status: 'replied' | 'handoff' | 'skipped';
  skipReason?: string;
  /** Bubbles to send, in order. Empty when nothing should be sent. */
  replies: string[];
  handoff?: { reason: HandoffReason; summary: string };
  reviewerVerdict: 'approved' | 'rejected' | 'skipped';
  reviewerReason?: string;
  attempts: number;
  promptVersion: string;
  model: string;
  usage: TokenUsage;
  costUsd: number;
  toolCalls: ToolCallLog[];
  thinking: string;
  latencyMs: number;
}

type BetaParam = Anthropic.Beta.BetaMessageParam;

/** The lead's latest burst (consecutive inbound messages at the end). */
export function latestLeadBurst(messages: readonly ContextMessage[]): ContextMessage[] {
  const out: ContextMessage[] = [];
  for (let i = messages.length - 1; i >= 0 && messages[i]!.direction === 'inbound'; i--) out.unshift(messages[i]!);
  return out;
}

function recentAiTexts(messages: readonly ContextMessage[], n = 5): string[] {
  return messages
    .filter((m) => m.direction === 'outbound' && m.author === 'ai' && m.text?.trim())
    .slice(-n)
    .map((m) => m.text!.trim());
}

async function findExamples(deps: TurnDeps, ctx: ConversationContext): Promise<ExampleHit[]> {
  const text = latestLeadBurst(ctx.messages)
    .map((m) => messageText(m))
    .filter(Boolean)
    .join('\n');
  if (!text) return [];
  try {
    const [embedding] = await deps.embedder.embed([text], 'query');
    return embedding ? await deps.api.searchExamples(ctx.tenant.id, embedding, EXAMPLES_K) : [];
  } catch {
    return []; // examples are a nice-to-have; never fail the turn for them
  }
}

type Draft = { ok: true; output: TurnOutput } | { ok: false; reason: string };

const resultText = (content: Anthropic.Beta.BetaMCPToolResultBlock['content']): string =>
  typeof content === 'string' ? content : content.map((c) => (c.type === 'text' ? c.text : '[imagem]')).join('\n');

/**
 * MCP calls run on Anthropic's side within the response: log them (they count toward the turn's
 * tool budget), make read results a source for the price guard and the reviewer, and hand
 * side-effect calls to the reviewer so the reply never confirms an action that failed.
 */
function recordMcpCalls(
  content: readonly Anthropic.Beta.BetaContentBlock[],
  modes: Map<string, Map<string, 'read' | 'action'>>,
  toolCalls: ToolCallLog[],
  state: ToolState,
  actions: { tool: string; input: unknown; result: string; isError: boolean }[],
) {
  const uses = new Map<string, Anthropic.Beta.BetaMCPToolUseBlock>();
  for (const b of content) {
    if (b.type === 'mcp_tool_use') uses.set(b.id, b);
    if (b.type === 'mcp_tool_result') {
      const use = uses.get(b.tool_use_id);
      if (!use) continue;
      const tool = `${use.server_name}.${use.name}`;
      const text = resultText(b.content);
      toolCalls.push({ name: tool, ok: !b.is_error, latencyMs: 0 });
      if (modes.get(use.server_name)?.get(use.name) === 'action') {
        actions.push({ tool, input: use.input, result: text, isError: b.is_error });
      } else if (!b.is_error) {
        state.knowledgeHits.push({ id: use.id, title: tool, content: text.slice(0, 4000), similarity: 1 });
      }
    }
  }
}

export async function runTurn(deps: TurnDeps, context: ConversationContext): Promise<TurnResult> {
  const started = Date.now();
  const settings = { ...DEFAULT_MODEL_SETTINGS, ...deps.settings };
  const now = deps.now?.() ?? new Date();
  // Narrowed below: the opportunity is checked before anything reads it.
  const ctx = context as TurnContext;
  const profile = parseAgentProfile(ctx.tenant.profile);
  const promptVersion = selectPromptVersion(ctx.conversation.id, ctx.tenant.promptRolloutPercent);
  const prompts = getPrompts(promptVersion);

  let usage = emptyUsage();
  let cost = 0;
  const account = (model: string, u: TokenUsage) => {
    usage = addUsage(usage, u);
    cost += costUsd(model, u);
  };
  const toolCalls: ToolCallLog[] = [];
  const thinking: string[] = [];
  let servedBy = settings.turnModel;

  const result = (r: Pick<TurnResult, 'status' | 'replies' | 'reviewerVerdict' | 'attempts'> & Partial<TurnResult>): TurnResult => ({
    promptVersion,
    model: servedBy,
    usage,
    costUsd: Math.round(cost * 1e6) / 1e6,
    toolCalls,
    thinking: thinking.join('\n\n').slice(0, 20_000),
    latencyMs: Date.now() - started,
    ...r,
  });

  if (!context.opportunity) {
    return result({ status: 'skipped', skipReason: 'contact has no opportunity', replies: [], reviewerVerdict: 'skipped', attempts: 0 });
  }
  if (ctx.conversation.status !== 'ai') {
    return result({ status: 'skipped', skipReason: `conversation is ${ctx.conversation.status}`, replies: [], reviewerVerdict: 'skipped', attempts: 0 });
  }
  if (ctx.conversation.aiTurns >= MAX_AI_TURNS) {
    return result({
      status: 'handoff',
      // The API refuses AI replies at the limit (409): only the handoff goes out.
      replies: [],
      handoff: {
        reason: 'turn_limit_reached',
        summary: `Limite de ${MAX_AI_TURNS} turnos da IA atingido.${ctx.conversation.summary ? ` Resumo: ${ctx.conversation.summary}` : ''}`,
      },
      reviewerVerdict: 'skipped',
      attempts: 0,
    });
  }

  const examples = await findExamples(deps, ctx);
  const mcp = buildMcpParts(deps.mcpServers ?? []);
  const connectedSystems = (deps.mcpServers ?? []).filter((s) => s.tools.length > 0).map((s) => ({ name: s.name, description: s.description ?? null }));
  const request = buildTurnRequest({ ctx, profile, prompts, now, examples, connectedSystems, includeImages: deps.includeImages ?? false });
  if (!request) {
    return result({ status: 'skipped', skipReason: 'last message is not from the lead', replies: [], reviewerVerdict: 'skipped', attempts: 0 });
  }

  const state: ToolState = {
    knowledgeHits: [],
    consecutiveKnowledgeGaps: 0,
    qualifications: new Map(ctx.opportunity.qualifications.map((q) => [q.field, { value: q.value, confidence: q.confidence }])),
  };
  const runtime = {
    api: deps.api,
    embedder: deps.embedder,
    tenantId: ctx.tenant.id,
    opportunityId: ctx.opportunity.id,
    profile,
    handoffThreshold: ctx.tenant.handoffThreshold,
    state,
    ...(deps.disabledHandoffs ? { disabledHandoffs: deps.disabledHandoffs } : {}),
  };
  // Append-only within the turn: every response is pushed back unchanged (thinking blocks included).
  const messages: BetaParam[] = [...request.messages];
  let modelCalls = 0;
  const actions: { tool: string; input: unknown; result: string; isError: boolean }[] = [];
  const betas = [...(settings.refusalFallback ? [FALLBACK_BETA] : []), ...(mcp ? [MCP_BETA] : [])];
  const tools: Anthropic.Beta.BetaToolUnion[] = mcp ? [...request.tools, ...mcp.toolsets] : request.tools;

  const generate = async (): Promise<Draft> => {
    for (;;) {
      if (++modelCalls > MAX_MODEL_CALLS_PER_TURN) return { ok: false, reason: 'too many model calls in one turn' };
      const res = await deps.client.beta.messages.create({
        model: settings.turnModel,
        max_tokens: settings.maxTokens,
        ...(betas.length ? { betas } : {}),
        ...(settings.refusalFallback ? { fallbacks: 'default' as const } : {}),
        ...(mcp ? { mcp_servers: mcp.servers } : {}),
        thinking: { type: 'adaptive', display: 'summarized' },
        output_config: { effort: settings.turnEffort, format: { type: 'json_schema', schema: turnOutputFormat.schema } },
        tool_choice: { type: 'auto' },
        tools,
        system: request.system,
        messages,
      });
      servedBy = res.model;
      account(res.model, usageFrom(res.usage));
      for (const b of res.content) if (b.type === 'thinking' && b.thinking) thinking.push(b.thinking);
      if (mcp) recordMcpCalls(res.content, mcp.modes, toolCalls, state, actions);

      if (res.stop_reason === 'refusal') return { ok: false, reason: 'model refused' };
      if (res.stop_reason === 'max_tokens') return { ok: false, reason: 'max_tokens reached' };
      messages.push({ role: 'assistant', content: res.content });

      const toolUses = res.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use');
      if (toolUses.length > 0) {
        // Sequential (update_lead before score_lead in the same message); all results in ONE user message.
        const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
        for (const use of toolUses) {
          if (toolCalls.length >= MAX_TOOL_CALLS_PER_TURN) {
            results.push({
              type: 'tool_result',
              tool_use_id: use.id,
              is_error: true,
              content: `Limite de ${MAX_TOOL_CALLS_PER_TURN} ferramentas por turno atingido. Responda ao lead agora, sem ferramentas.`,
            });
            continue;
          }
          const t0 = Date.now();
          let outcome;
          try {
            outcome = await executeTool(runtime, use.name, use.input);
          } catch (err) {
            outcome = { content: `Falha ao executar ${use.name}. Siga sem essa informação.`, isError: true };
            void err;
          }
          toolCalls.push({ name: use.name, ok: !outcome.isError, latencyMs: Date.now() - t0 });
          results.push({ type: 'tool_result', tool_use_id: use.id, content: outcome.content, ...(outcome.isError ? { is_error: true } : {}) });
        }
        messages.push({ role: 'user', content: results });
        continue;
      }
      if (res.stop_reason === 'pause_turn') continue;

      const text = [...res.content].reverse().find((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')?.text;
      if (!text) return { ok: false, reason: 'no final text' };
      try {
        return { ok: true, output: turnOutputFormat.parse(text) };
      } catch {
        return { ok: false, reason: 'final output did not match the schema' };
      }
    }
  };

  const burst = latestLeadBurst(ctx.messages);
  const recentAi = recentAiTexts(ctx.messages);
  const firstReply = recentAi.length === 0 && !ctx.conversation.summary;
  let lastReason: string | undefined;
  let attempts = 0;

  const finishHandoff = (reason: HandoffReason, summary: string, replies: string[], verdict: TurnResult['reviewerVerdict']) =>
    result({
      status: 'handoff',
      replies,
      handoff: state.handoff ?? { reason, summary },
      reviewerVerdict: verdict,
      ...(lastReason ? { reviewerReason: lastReason } : {}),
      attempts,
    });

  for (attempts = 1; attempts <= MAX_REVIEW_RETRIES + 1; attempts++) {
    const draft = await generate();
    if (!draft.ok) {
      lastReason = draft.reason;
      return finishHandoff('other', `A IA não conseguiu responder (${draft.reason}).`, [HANDOFF_HOLDING_MESSAGE], 'skipped');
    }

    const det = deterministicReview(draft.output, {
      firstReply,
      recentAiMessages: recentAi,
      knowledge: state.knowledgeHits,
    });
    let approved = det === null;
    let reason = det ?? undefined;
    if (approved) {
      const review = await reviewDraft(deps.client, prompts, {
        model: settings.fastModel,
        draft: draft.output,
        knowledge: state.knowledgeHits,
        recentAiMessages: recentAi,
        leadMessages: burst.map((m) => messageText(m) || `[${m.type}]`),
        firstReply,
        actions,
      });
      account(review.model, review.usage);
      approved = review.approved;
      reason = review.approved ? undefined : review.reason || review.category;
    }

    if (approved) {
      const outHandoff = draft.output.handoff && !deps.disabledHandoffs?.has(draft.output.handoff.reason) ? draft.output.handoff : undefined;
      const handoff = outHandoff
        ? { reason: outHandoff.reason, summary: outHandoff.summary }
        : state.handoff;
      if (handoff) {
        // A model-written summary is better for the attendant than the automatic one.
        const merged = state.handoff && outHandoff ? { ...state.handoff, summary: outHandoff.summary } : handoff;
        return result({ status: 'handoff', replies: draft.output.messages, handoff: merged, reviewerVerdict: 'approved', attempts });
      }
      return result({ status: 'replied', replies: draft.output.messages, reviewerVerdict: 'approved', attempts });
    }

    lastReason = reason;
    if (attempts <= MAX_REVIEW_RETRIES) {
      // The rejected draft stays in history (append-only); the correction comes as an operator message.
      messages.push({ role: 'user', content: [{ type: 'text', text: '(nota interna: a resposta anterior não foi enviada ao lead)' }] });
      messages.push({
        role: 'system',
        content: `O revisor reprovou a resposta anterior, que não foi enviada: ${reason}. Escreva uma nova resposta ao lead corrigindo isso.`,
      });
    }
  }
  attempts = MAX_REVIEW_RETRIES + 1;
  return finishHandoff(
    'reviewer_rejected',
    `O revisor reprovou ${attempts} respostas seguidas. Último motivo: ${lastReason ?? 'sem motivo'}.`,
    [HANDOFF_HOLDING_MESSAGE],
    'rejected',
  );
}
