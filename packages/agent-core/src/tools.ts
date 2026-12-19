/**
 * Phase 1 tools (AGENTS.md 7.2): search_knowledge, update_lead, score_lead, handoff_to_human.
 * Definitions are fixed and sorted by name (they are the first thing in the cached prefix).
 * Input is validated with Zod even with `strict: true`: the model never reaches SQL or admin routes,
 * only these handlers, which call the API's /internal routes through `AgentApi`.
 */
import type Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { HANDOFF_REASONS, type HandoffReason } from '@crm/shared';
import { z } from 'zod';
import type { Embedder } from './embedder.js';
import type { AgentApi, KnowledgeHit } from './ports.js';
import type { AgentProfile } from './profile.js';

/** Below this similarity a knowledge hit is not considered a useful answer. */
export const MIN_KNOWLEDGE_SIMILARITY = 0.45;
export const KNOWLEDGE_TOP_K = 5;

export const searchKnowledgeInput = z.strictObject({
  query: z.string().trim().min(2).max(500).describe('O que procurar, em português, com as palavras do assunto.'),
});
export const updateLeadInput = z.strictObject({
  fields: z
    .array(
      z.strictObject({
        field: z.string().describe('Chave do critério de qualificação, ex.: budget.'),
        value: z.string().trim().min(1).max(1000).describe('O que o lead disse, resumido.'),
        confidence: z.number().min(0).max(1).describe('0.9 se o lead disse explicitamente, 0.6 se é inferência.'),
      }),
    )
    .min(1)
    .max(10),
});
export const scoreLeadInput = z.strictObject({});
export const handoffInput = z.strictObject({
  reason: z.enum(HANDOFF_REASONS),
  summary: z.string().trim().min(1).max(4000).describe('Para o atendente: quem é o lead, o que quer, o que já foi combinado.'),
});

const TOOL_SPECS = [
  {
    name: 'handoff_to_human',
    description:
      'Passa a conversa para um atendente humano e silencia a assistente. Use quando o lead pedir uma pessoa, houver negociação fora da política (desconto, condição, contrato), reclamação, irritação, tema sensível, ou quando o conhecimento não tiver a resposta. Depois de chamar, ainda responda ao lead avisando que alguém do time vai continuar.',
    schema: handoffInput,
  },
  {
    name: 'score_lead',
    description:
      'Recalcula o score do lead (0 a 100) a partir dos critérios de qualificação já registrados. Use depois de update_lead.',
    schema: scoreLeadInput,
  },
  {
    name: 'search_knowledge',
    description:
      'Busca na base de conhecimento da empresa (produtos, preços, prazos, políticas, perguntas frequentes) e devolve até 5 trechos. Use antes de afirmar qualquer preço, prazo, condição ou política.',
    schema: searchKnowledgeInput,
  },
  {
    name: 'update_lead',
    description:
      'Registra o que o lead revelou sobre os critérios de qualificação (ex.: orçamento, prazo, necessidade, decisor), com a confiança.',
    schema: updateLeadInput,
  },
] as const;

export type ToolName = (typeof TOOL_SPECS)[number]['name'];

/** Tool definitions for the Messages API: strict, schemas derived from the Zod schemas by the SDK helper. */
export const TOOL_DEFINITIONS: Anthropic.Beta.BetaTool[] = TOOL_SPECS.map((t) => ({
  name: t.name,
  description: t.description,
  strict: true,
  input_schema: { required: [], ...zodOutputFormat(t.schema).schema, type: 'object' as const },
}));

export interface ToolState {
  knowledgeHits: KnowledgeHit[];
  consecutiveKnowledgeGaps: number;
  handoff?: { reason: HandoffReason; summary: string };
  score?: number;
  qualifications: Map<string, { value: string; confidence: number }>;
}

export interface ToolRuntime {
  api: AgentApi;
  embedder: Embedder;
  tenantId: string;
  opportunityId: string;
  profile: AgentProfile;
  handoffThreshold: number;
  state: ToolState;
  /** Handoff reasons turned off by the tenant. */
  disabledHandoffs?: ReadonlySet<HandoffReason>;
}

export interface ToolOutcome {
  content: string;
  isError: boolean;
}

/** Score 0–100: weighted share of criteria filled, each weighted by its confidence. */
export function computeScore(
  criteria: AgentProfile['qualificationCriteria'],
  qualifications: ReadonlyMap<string, { confidence: number }>,
): number {
  const total = criteria.reduce((s, c) => s + c.weight, 0);
  if (total <= 0) return 0;
  const got = criteria.reduce((s, c) => s + c.weight * (qualifications.get(c.field)?.confidence ?? 0), 0);
  return Math.max(0, Math.min(100, Math.round((got / total) * 100)));
}

function invalid(error: z.ZodError): ToolOutcome {
  const issues = error.issues.slice(0, 3).map((i) => `${i.path.join('.') || 'input'}: ${i.message}`);
  return { content: `Entrada inválida: ${issues.join('; ')}`, isError: true };
}

export async function executeTool(rt: ToolRuntime, name: string, input: unknown): Promise<ToolOutcome> {
  switch (name) {
    case 'search_knowledge': {
      const parsed = searchKnowledgeInput.safeParse(input);
      if (!parsed.success) return invalid(parsed.error);
      const [embedding] = await rt.embedder.embed([parsed.data.query], 'query');
      const hits = embedding ? await rt.api.searchKnowledge(rt.tenantId, embedding, KNOWLEDGE_TOP_K) : [];
      const useful = hits.filter((h) => h.similarity >= MIN_KNOWLEDGE_SIMILARITY);
      if (useful.length === 0) {
        rt.state.consecutiveKnowledgeGaps += 1;
        if (rt.state.consecutiveKnowledgeGaps >= 2 && !rt.state.handoff && !rt.disabledHandoffs?.has('knowledge_gap')) {
          rt.state.handoff = {
            reason: 'knowledge_gap',
            summary: `A base de conhecimento não respondeu: "${parsed.data.query}".`,
          };
          return {
            content:
              'Nada encontrado de novo. A conversa será passada para um atendente humano: avise o lead com naturalidade que alguém do time vai confirmar essa informação.',
            isError: false,
          };
        }
        return {
          content: 'Nada útil encontrado. Tente outros termos, ou diga ao lead que vai confirmar com o time (sem inventar).',
          isError: false,
        };
      }
      rt.state.consecutiveKnowledgeGaps = 0;
      for (const h of useful) if (!rt.state.knowledgeHits.some((k) => k.id === h.id)) rt.state.knowledgeHits.push(h);
      return {
        content: useful
          .map((h, i) => `[${i + 1}]${h.title ? ` ${h.title}` : ''}\n${h.content}`)
          .join('\n\n'),
        isError: false,
      };
    }

    case 'update_lead': {
      const parsed = updateLeadInput.safeParse(input);
      if (!parsed.success) return invalid(parsed.error);
      const known = new Set(rt.profile.qualificationCriteria.map((c) => c.field));
      const saved: string[] = [];
      const rejected: string[] = [];
      for (const f of parsed.data.fields) {
        if (!known.has(f.field)) {
          rejected.push(f.field);
          continue;
        }
        await rt.api.upsertQualification(rt.tenantId, rt.opportunityId, f.field, f.value, f.confidence);
        rt.state.qualifications.set(f.field, { value: f.value, confidence: f.confidence });
        saved.push(f.field);
      }
      const parts = [];
      if (saved.length) parts.push(`Registrado: ${saved.join(', ')}.`);
      if (rejected.length) parts.push(`Ignorado (não é critério): ${rejected.join(', ')}. Critérios: ${[...known].join(', ')}.`);
      return { content: parts.join(' '), isError: saved.length === 0 };
    }

    case 'score_lead': {
      const parsed = scoreLeadInput.safeParse(input ?? {});
      if (!parsed.success) return invalid(parsed.error);
      const score = computeScore(rt.profile.qualificationCriteria, rt.state.qualifications);
      await rt.api.updateScore(rt.tenantId, rt.opportunityId, score);
      rt.state.score = score;
      if (score >= rt.handoffThreshold && !rt.state.handoff) {
        rt.state.handoff = { reason: 'score_threshold', summary: `Lead qualificado (score ${score}).` };
        return {
          content: `Score: ${score}. O lead está qualificado e será passado para um atendente humano: avise-o com naturalidade que alguém do time vai continuar.`,
          isError: false,
        };
      }
      return { content: `Score: ${score}.`, isError: false };
    }

    case 'handoff_to_human': {
      const parsed = handoffInput.safeParse(input);
      if (!parsed.success) return invalid(parsed.error);
      if (rt.disabledHandoffs?.has(parsed.data.reason)) {
        return {
          content:
            'A empresa desativou a passagem para humano por esse motivo. Continue o atendimento você mesma, dentro das regras; se não souber algo, diga que vai verificar.',
          isError: true,
        };
      }
      // Deferred to the end of the turn: the reply goes out first, then the API silences the AI.
      rt.state.handoff = parsed.data;
      return { content: 'Handoff registrado. Responda ao lead avisando que alguém do time vai continuar.', isError: false };
    }

    default:
      return { content: `Ferramenta desconhecida: ${name}`, isError: true };
  }
}
