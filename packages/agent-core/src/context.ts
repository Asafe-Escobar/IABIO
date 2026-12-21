/**
 * Turn context, in the fixed order of docs/agent-brain.md section 4 (prompt cache is a prefix match):
 *   1. tools (fixed list, fixed order)
 *   2. system block A (cached): conduct rules + business profile + persona
 *   3. system block B (cached): approved playbook
 *   4. messages: previous summary + recent history
 *   5. a mid-conversation `role: "system"` message after the lead's last message with everything
 *      that changes per turn (time, stage, score, memory, attribution, examples, signals).
 * Nothing volatile goes into 1–3.
 */
import type Anthropic from '@anthropic-ai/sdk';
import { messageText, type ContextMessage, type ConversationContext, type ExampleHit, type TurnContext } from './ports.js';
import type { AgentProfile } from './profile.js';
import type { PromptSet } from './prompts/index.js';
import type { ConnectedSystem, StyleProfile } from './prompts/v1.js';
import { formatSlot } from './scheduling/calendar.js';
import { SCHEDULING_TOOL_DEFINITIONS } from './scheduling/tools.js';
import { TOOL_DEFINITIONS } from './tools.js';

export const MAX_AI_TURNS = 40;

type MessageParam = Anthropic.Beta.BetaMessageParam;
type ContentBlock = Anthropic.Beta.BetaContentBlockParam;

export interface TurnRequestParts {
  tools: Anthropic.Beta.BetaTool[];
  system: Anthropic.Beta.BetaTextBlockParam[];
  messages: MessageParam[];
}

export interface BuildContextInput {
  ctx: TurnContext;
  profile: AgentProfile;
  prompts: PromptSet;
  now: Date;
  examples: ExampleHit[];
  /** Send lead images to the model by URL (only for public https URLs the API can download). */
  includeImages?: boolean;
  /** MCP servers with enabled tools (named in block A, so stable per tenant). */
  connectedSystems?: readonly ConnectedSystem[];
  /** The AI can schedule (calendar tools on). */
  scheduling?: boolean;
}

const EPHEMERAL = { type: 'ephemeral' } as const;

export function buildSystemBlocks(
  profile: AgentProfile,
  prompts: PromptSet,
  playbook: readonly { content: string }[],
  connectedSystems: readonly ConnectedSystem[] = [],
  style: StyleProfile | null = null,
) {
  return [
    { type: 'text', text: prompts.systemBlockA(profile, connectedSystems), cache_control: EPHEMERAL },
    { type: 'text', text: prompts.systemBlockB(playbook, style), cache_control: EPHEMERAL },
  ] satisfies Anthropic.Beta.BetaTextBlockParam[];
}

function leadContent(m: ContextMessage, includeImage: boolean): ContentBlock[] {
  const text = messageText(m);
  switch (m.type) {
    case 'text':
      return [{ type: 'text', text: text || '(mensagem vazia)' }];
    case 'audio':
      return [{ type: 'text', text: text ? `[áudio, transcrição] ${text}` : '[áudio sem transcrição]' }];
    case 'image': {
      const blocks: ContentBlock[] = [];
      if (includeImage && m.mediaUrl?.startsWith('https://')) {
        blocks.push({ type: 'image', source: { type: 'url', url: m.mediaUrl } });
      }
      blocks.push({ type: 'text', text: text ? `[imagem] ${text}` : '[imagem sem legenda]' });
      return blocks;
    }
    default:
      return [{ type: 'text', text: `[${m.type}]${text ? ` ${text}` : ''}` }];
  }
}

/** History as Messages API turns. Returns null when the last message is not from the lead (nothing to answer). */
export function buildHistory(ctx: ConversationContext, includeImages = false): MessageParam[] | null {
  const msgs = ctx.messages;
  const last = msgs.at(-1);
  if (!last || last.direction !== 'inbound') return null;
  // Images only from the lead's latest burst (older media URLs may have expired).
  let burstStart = msgs.length - 1;
  while (burstStart > 0 && msgs[burstStart - 1]!.direction === 'inbound') burstStart--;

  const out: MessageParam[] = [];
  const opener: ContentBlock[] = [];
  if (ctx.conversation.summary?.trim()) {
    opener.push({
      type: 'text',
      text: `<resumo_da_conversa_ate_aqui>\n${ctx.conversation.summary.trim()}\n</resumo_da_conversa_ate_aqui>`,
    });
  }
  if (msgs[0]!.direction === 'outbound' && opener.length === 0) {
    opener.push({ type: 'text', text: '(a conversa foi iniciada pela empresa)' });
  }
  if (opener.length) out.push({ role: 'user', content: opener });

  msgs.forEach((m, i) => {
    if (m.direction === 'inbound') {
      out.push({ role: 'user', content: leadContent(m, includeImages && i >= burstStart) });
    } else if (m.text?.trim()) {
      const text = m.author === 'human' ? `[atendente humano] ${m.text.trim()}` : m.text.trim();
      out.push({ role: 'assistant', content: [{ type: 'text', text }] });
    }
  });

  // Cache breakpoint on the lead's last message: the tool loop re-sends this prefix every iteration.
  const lastMsg = out.at(-1)!;
  const blocks = lastMsg.content as ContentBlock[];
  const lastBlock = blocks.at(-1)!;
  blocks[blocks.length - 1] = { ...lastBlock, cache_control: EPHEMERAL } as ContentBlock;
  return out;
}

function formatNow(now: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('pt-BR', { timeZone, dateStyle: 'full', timeStyle: 'short' }).format(now);
  } catch {
    return new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'full', timeStyle: 'short' }).format(now);
  }
}

/** The per-turn system message: everything that changes between turns lives here. */
export function buildTurnSystemMessage(input: BuildContextInput): string {
  const { ctx, profile, now, examples } = input;
  const opp = ctx.opportunity;
  const labels = new Map(profile.qualificationCriteria.map((c) => [c.field, c.label]));
  const lines: string[] = ['<contexto_do_turno>'];
  lines.push(`Agora: ${formatNow(now, ctx.tenant.timezone)} (${ctx.tenant.timezone}).`);
  lines.push(`Etapa do funil: ${opp.stage}. Score: ${opp.score ?? 'sem score'} (handoff a partir de ${ctx.tenant.handoffThreshold}).`);
  lines.push(`Turnos da assistente nesta conversa: ${ctx.conversation.aiTurns} de ${MAX_AI_TURNS}.`);

  if (ctx.contact.name) lines.push(`Nome do contato no cadastro: ${ctx.contact.name}.`);
  if (opp.qualifications.length) {
    lines.push('Qualificação já registrada:');
    for (const q of opp.qualifications) lines.push(`- ${q.field} (${labels.get(q.field) ?? q.field}): ${q.value} [confiança ${q.confidence}]`);
  }
  const missing = opp.missingFields.length
    ? opp.missingFields
    : profile.qualificationCriteria.map((c) => c.field).filter((f) => !opp.qualifications.some((q) => q.field === f));
  if (missing.length) lines.push(`Ainda falta saber: ${missing.map((f) => `${f} (${labels.get(f) ?? f})`).join(', ')}.`);

  if (input.scheduling) {
    if (ctx.appointments.length) {
      lines.push('Consultas marcadas do lead (use o id para remarcar, cancelar ou confirmar presença):');
      for (const a of ctx.appointments) lines.push(`- id ${a.id}: ${formatSlot(new Date(a.start), ctx.tenant.timezone)} (${a.status})`);
    } else {
      lines.push('O lead não tem consulta marcada.');
    }
  }

  if (ctx.contact.memories.length) {
    lines.push('Memória do lead (de conversas anteriores; não pergunte de novo):', '<memoria_do_lead>');
    for (const m of ctx.contact.memories) lines.push(`- ${m.key}: ${m.value}`);
    lines.push('</memoria_do_lead>');
  }

  const a = opp.attribution;
  if (a && (a.source || a.campaign || a.adHeadline || a.adBody)) {
    lines.push(`Origem: ${[a.source, a.campaign && `campanha ${a.campaign}`].filter(Boolean).join('; ') || 'anúncio'}.`);
    if (a.adHeadline || a.adBody) {
      lines.push('O lead chegou por este anúncio:', '<anuncio>', [a.adHeadline, a.adBody].filter(Boolean).join('\n'), '</anuncio>');
    }
  }

  const signals: string[] = [];
  if (ctx.signals.firstMessage) signals.push('primeira mensagem do lead: apresente-se como assistente virtual');
  if (ctx.signals.outsideBusinessHours) signals.push('fora do horário de atendimento humano');
  if (ctx.signals.daysSinceLastInbound != null && ctx.signals.daysSinceLastInbound >= 3) {
    signals.push(`o lead voltou depois de ${Math.round(ctx.signals.daysSinceLastInbound)} dias`);
  }
  if (ctx.conversation.aiTurns >= MAX_AI_TURNS - 3) signals.push('perto do limite de turnos: encaminhe para um humano se não fechar logo');
  if (signals.length) lines.push(`Sinais: ${signals.join('; ')}.`);

  if (examples.length) {
    lines.push('Trechos de conversas parecidas que deram certo (inspire-se, não copie):');
    examples.forEach((e, i) => lines.push(`<exemplo ${i + 1}>\n${e.content.trim()}\n</exemplo>`));
  }
  lines.push('</contexto_do_turno>');
  return lines.join('\n');
}

/** Builds the full request parts for a turn, or null when there is no lead message to answer. */
export function buildTurnRequest(input: BuildContextInput): TurnRequestParts | null {
  const history = buildHistory(input.ctx, input.includeImages);
  if (!history) return null;
  return {
    tools: input.scheduling ? [...TOOL_DEFINITIONS, ...SCHEDULING_TOOL_DEFINITIONS] : TOOL_DEFINITIONS,
    system: buildSystemBlocks(input.profile, input.prompts, input.ctx.brain.playbook, input.connectedSystems ?? [], input.ctx.style ?? null),
    messages: [...history, { role: 'system', content: buildTurnSystemMessage(input) }],
  };
}
