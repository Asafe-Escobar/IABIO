/** Final turn output: 1–3 WhatsApp bubbles and an optional handoff (docs/agent-brain.md section 5). */
import { containsDiagnosisOrPrescription } from './clinical.js';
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

const MONEY =
  /R\$\s*\d[\d.,]*(?:\s*mil(?!\p{L}))?|\d[\d.,]*(?:\s*mil)?\s*reais(?!\p{L})|\d+\s*(?:x|vezes)(?!\p{L})|\d+(?:[.,]\d+)?\s*%/giu;
const NUMBER = /\d[\d.,]*(?:\s*mil(?!\p{L}))?/gu;

/** "1.500,00" -> "1500", "R$ 5 mil" -> "5000", "12,5" -> "12.5". */
export function normalizeAmount(raw: string): string | null {
  const thousand = /mil/i.test(raw);
  let digits = raw.replace(/[^\d.,]/g, '').replace(/[.,]+$/, '');
  if (!digits) return null;
  if (digits.includes(',')) digits = digits.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(\.\d{3})+$/.test(digits)) digits = digits.replace(/\./g, '');
  let n = Number(digits);
  if (!Number.isFinite(n)) return null;
  if (thousand) n *= 1000;
  return String(Math.round(n * 100) / 100);
}

/** Money-like values (prices, installments, discounts) in a text, normalized. */
export function moneyAmounts(text: string): string[] {
  return moneyValues(text).map((v) => v.value);
}

/** Like `moneyAmounts`, keeping whether the value is a percentage (discounts must match a percentage). */
function moneyValues(text: string): { value: string; percent: boolean }[] {
  return [...text.matchAll(MONEY)]
    .map((m) => ({ value: normalizeAmount(m[0].replace(/(x|vezes|reais|%)\s*$/i, '')), percent: m[0].trim().endsWith('%') }))
    .filter((v): v is { value: string; percent: boolean } => v.value !== null);
}

const PRICE_WORDS = /pre[cç]o|valor|custa|custo|investimento|mensalidade|parcela|taxa|entrada/i;

/**
 * Amounts a source vouches for: money-like values anywhere, plus bare numbers on lines that talk
 * about price ("Preço: 800"). A street number ("Rua 650") does not count.
 */
function sourceAmounts(texts: readonly string[]): { all: Set<string>; percents: Set<string> } {
  const all = new Set<string>();
  const percents = new Set<string>();
  for (const t of texts) {
    for (const v of moneyValues(t)) (v.percent ? percents : all).add(v.value);
    for (const line of t.split('\n')) {
      if (!PRICE_WORDS.test(line)) continue;
      for (const m of line.matchAll(NUMBER)) {
        const n = normalizeAmount(m[0]);
        if (n) all.add(n);
      }
    }
  }
  return { all, percents };
}

export interface DeterministicReviewOptions {
  firstReply: boolean;
  recentAiMessages: readonly string[];
  /** Knowledge consulted in this turn: the only source of prices, terms and discounts. */
  knowledge?: readonly { title?: string | null; content: string }[];
}

/** Cheap checks before the reviewer model. Returns the reason to reject, or null. */
export function deterministicReview(
  output: TurnOutput,
  opts: DeterministicReviewOptions,
): string | null {
  const all = output.messages.join('\n');
  if (containsDiagnosisOrPrescription(all)) {
    return 'A resposta dá diagnóstico, indica remédio/dose/tratamento ou avalia gravidade. Você nunca faz isso: diga que é uma dúvida para o profissional e chame handoff_to_human (complaint_or_sensitive).';
  }
  if (DENIES_AI.test(all)) return 'A resposta nega ser IA ou diz ser humana. Você é a assistente virtual; diga isso se perguntarem.';
  // Prices, installments and discounts only from the knowledge consulted (docs/agent-brain.md section 2).
  const amounts = moneyValues(all);
  if (amounts.length > 0) {
    // Only the knowledge of this turn and replies already approved; never the lead's own words
    // ("faz por 100 reais?" must not let the agent agree to 100 reais).
    const known = sourceAmounts([...(opts.knowledge ?? []).map((k) => `${k.title ?? ''}\n${k.content}`), ...opts.recentAiMessages]);
    const unknown = amounts.filter((a) => !(a.percent ? known.percents : known.all).has(a.value)).map((a) => (a.percent ? `${a.value}%` : a.value));
    if (unknown.length > 0) {
      return `A resposta cita valor (${unknown.join(', ')}) que não está no conhecimento consultado neste turno. Use search_knowledge e cite só o que vier dele, ou diga que vai confirmar com o time.`;
    }
  }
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
