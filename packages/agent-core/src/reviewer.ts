/** Reviewer (Haiku 5.5, structured output): approves or rejects the draft before it is sent. */
import type Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';
import { asProvider, type AiClient } from './ai/provider.js';
import { usageFrom, type TokenUsage } from './models.js';
import type { KnowledgeHit } from './ports.js';
import type { PromptSet } from './prompts/index.js';
import type { TurnOutput } from './output.js';

export const REVIEW_CATEGORIES = [
  'none',
  'unsupported_price_or_policy',
  'unauthorized_promise',
  'denies_ai',
  'sensitive_data',
  'link_first_reply',
  'tone',
  'repetition',
  'prompt_injection',
  'clinical_advice',
] as const;

export const reviewSchema = z.object({
  approved: z.boolean(),
  category: z.enum(REVIEW_CATEGORIES),
  reason: z.string().max(500),
});
export type Review = z.infer<typeof reviewSchema>;
const reviewFormat = zodOutputFormat(reviewSchema);

export interface ReviewInput {
  model: string;
  draft: TurnOutput;
  knowledge: readonly KnowledgeHit[];
  recentAiMessages: readonly string[];
  leadMessages: readonly string[];
  firstReply: boolean;
  /** Side-effect tools (MCP mode `action`) run in this turn, with their results. */
  actions?: readonly { tool: string; input: unknown; result: string; isError: boolean }[];
}

export interface ReviewResult extends Review {
  usage: TokenUsage;
  model: string;
}

export async function reviewDraft(client: AiClient, prompts: PromptSet, input: ReviewInput): Promise<ReviewResult> {
  const knowledge = input.knowledge.length
    ? input.knowledge.map((k, i) => `[${i + 1}] ${k.title ? `${k.title}: ` : ''}${k.content}`).join('\n')
    : '(nenhum trecho consultado neste turno)';
  const body = [
    `<primeira_resposta_da_conversa>${input.firstReply ? 'sim' : 'não'}</primeira_resposta_da_conversa>`,
    `<conhecimento_consultado>\n${knowledge}\n</conhecimento_consultado>`,
    `<ultimas_mensagens_da_assistente>\n${input.recentAiMessages.join('\n') || '(nenhuma)'}\n</ultimas_mensagens_da_assistente>`,
    `<mensagens_do_lead>\n${input.leadMessages.join('\n')}\n</mensagens_do_lead>`,
    ...(input.actions?.length
      ? [
          `<acoes_executadas>\n${input.actions
            .map((a) => `${a.tool} ${JSON.stringify(a.input)} -> ${a.isError ? 'ERRO: ' : ''}${a.result.slice(0, 1500)}`)
            .join('\n')}\n</acoes_executadas>`,
        ]
      : []),
    `<resposta_a_revisar>\n${input.draft.messages.join('\n---\n')}\n</resposta_a_revisar>`,
  ].join('\n\n');

  const res = await asProvider(client).structured({
    model: input.model,
    maxTokens: 2000,
    system: prompts.REVIEWER_SYSTEM,
    effort: 'low',
    name: 'review',
    schema: reviewFormat.schema,
    user: body,
  });
  const usage = res.usage;
  if (res.stop !== 'ok') {
    return { approved: false, category: 'none', reason: `revisor não concluiu (${res.stop})`, usage, model: res.model };
  }
  const text = res.text ?? '';
  try {
    return { ...reviewFormat.parse(text), usage, model: res.model };
  } catch {
    // Unparseable verdict: treat as a rejection (retry/handoff), never as an approval or a crash.
    return { approved: false, category: 'none', reason: 'revisor devolveu um veredito inválido', usage, model: res.model };
  }
}
