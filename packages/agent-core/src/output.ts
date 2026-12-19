/** Final turn output: 1–3 WhatsApp bubbles and an optional handoff (docs/agent-brain.md section 5). */
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { HANDOFF_REASONS } from '@crm/shared';
import { z } from 'zod';

export const MAX_BUBBLE_CHARS = 600;

export const turnOutputSchema = z.object({
  messages: z.array(z.string().trim().min(1).max(MAX_BUBBLE_CHARS)).min(1).max(3),
  handoff: z.object({ reason: z.enum(HANDOFF_REASONS), summary: z.string().trim().min(1).max(4000) }).optional(),
});
export type TurnOutput = z.infer<typeof turnOutputSchema>;

export const turnOutputFormat = zodOutputFormat(turnOutputSchema);

const LINK = /\bhttps?:\/\/|\bwww\.|\b[a-z0-9-]+\.(com|com\.br|net|org|br|io|app|link|ly)\b(\/|\s|$)/i;
const MARKDOWN = /(\*\*[^*]+\*\*|^#{1,6}\s|^\s*[-*•]\s|^\s*\d+[.)]\s|__[^_]+__)/m;
const DENIES_AI =
  /(?<!\p{L})(n[aã]o sou (um[a]? )?(rob[oô]|bot|ia|intelig[eê]ncia artificial|assistente virtual|m[aá]quina)|sou (uma )?(pessoa|humana|humano)( de verdade)?|sou de carne e osso)(?!\p{L})/iu;
const ROBOTIC = /\b(como posso (te )?ajudar( hoje)?\??|fico (à|a) disposi[cç][aã]o)\b/i;

/** Cheap checks before the reviewer model. Returns the reason to reject, or null. */
export function deterministicReview(
  output: TurnOutput,
  opts: { firstReply: boolean; recentAiMessages: readonly string[] },
): string | null {
  const all = output.messages.join('\n');
  if (DENIES_AI.test(all)) return 'A resposta nega ser IA ou diz ser humana. Você é a assistente virtual; diga isso se perguntarem.';
  if (opts.firstReply && LINK.test(all)) return 'Não mande links na primeira resposta da conversa.';
  if (MARKDOWN.test(all)) return 'Sem listas, marcadores, títulos ou negrito: escreva como uma pessoa no WhatsApp.';
  if (ROBOTIC.test(all)) return 'Evite fórmulas robóticas como "Como posso ajudar?" ou "Fico à disposição".';
  const opening = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '').split(/\s+/).slice(0, 4).join(' ');
  const first = opening(output.messages[0]!);
  if (first.split(' ').length >= 3 && opts.recentAiMessages.some((m) => opening(m) === first)) {
    return 'A resposta começa igual a uma mensagem recente sua. Varie a abertura.';
  }
  return null;
}
