/**
 * Lead memory extractor and conversation summarizer (Haiku 5.5, structured output).
 * docs/agent-brain.md section 3 ("Memória do lead", "Memória da conversa") and AGENTS.md 7.5.
 */
import type Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';
import type { ClaudeClient } from './client.js';
import { usageFrom, type TokenUsage } from './models.js';
import { messageText, type ContextMessage, type MemoryFact } from './ports.js';
import type { AgentProfile } from './profile.js';
import type { PromptSet } from './prompts/index.js';

/** Short-term memory size (AGENTS.md 7.5). */
export const RECENT_MESSAGES = 20;
/** Summarize only when this many messages are past the recent window (avoids a call every turn). */
export const SUMMARIZE_SLACK = 10;
/** Facts below this confidence are not stored. */
export const MIN_MEMORY_CONFIDENCE = 0.5;

const KEY = /^[a-z][a-z0-9_]{0,63}$/;
const SENSITIVE = /(\+?\d[\d\s().-]{7,}\d)|([\w.+-]+@[\w-]+\.[\w.]+)|(\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b)/;

export const extractionSchema = z.object({
  memories: z.array(z.object({ key: z.string(), value: z.string(), confidence: z.number() })),
  qualifications: z.array(z.object({ field: z.string(), value: z.string(), confidence: z.number() })),
});
export type Extraction = z.infer<typeof extractionSchema>;
const extractionFormat = zodOutputFormat(extractionSchema);

const summarySchema = z.object({ summary: z.string() });
const summaryFormat = zodOutputFormat(summarySchema);

export function transcript(messages: readonly ContextMessage[]): string {
  return messages
    .filter((m) => messageText(m))
    .map((m) => {
      const who = m.direction === 'inbound' ? 'Lead' : m.author === 'human' ? 'Atendente' : 'Assistente';
      const kind = m.type === 'audio' ? ' (áudio)' : m.type === 'image' ? ' (imagem)' : '';
      return `${who}${kind}: ${messageText(m)}`;
    })
    .join('\n');
}

function textOf(res: Anthropic.Message): string | null {
  if (res.stop_reason === 'refusal' || res.stop_reason === 'max_tokens') return null;
  return res.content.find((b): b is Anthropic.TextBlock => b.type === 'text')?.text ?? null;
}

export interface ExtractInput {
  model: string;
  profile: AgentProfile;
  messages: readonly ContextMessage[];
  existingMemories: readonly { key: string; value: string }[];
}

export interface ExtractResult {
  memories: MemoryFact[];
  qualifications: { field: string; value: string; confidence: number }[];
  usage: TokenUsage;
}

/** Runs at the end of each turn; returns only facts that are new or changed, already sanitized. */
export async function extractLeadMemory(client: ClaudeClient, prompts: PromptSet, input: ExtractInput): Promise<ExtractResult> {
  const criteria = input.profile.qualificationCriteria.map((c) => `${c.field}: ${c.label}`).join('\n');
  const known = input.existingMemories.map((m) => `${m.key}: ${m.value}`).join('\n') || '(nenhuma)';
  const res = await client.messages.create({
    model: input.model,
    max_tokens: 4000,
    system: prompts.EXTRACTOR_SYSTEM,
    output_config: { effort: 'low', format: { type: 'json_schema', schema: extractionFormat.schema } },
    messages: [
      {
        role: 'user',
        content: `<criterios>\n${criteria}\n</criterios>\n\n<memorias_atuais>\n${known}\n</memorias_atuais>\n\n<conversa>\n${transcript(input.messages)}\n</conversa>`,
      },
    ],
  });
  const usage = usageFrom(res.usage);
  const text = textOf(res);
  if (!text) return { memories: [], qualifications: [], usage };
  const parsed = extractionFormat.parse(text);

  const current = new Map(input.existingMemories.map((m) => [m.key, m.value]));
  const fields = new Set(input.profile.qualificationCriteria.map((c) => c.field));
  const ok = (value: string, confidence: number) =>
    value.trim().length > 0 && value.length <= 500 && confidence >= MIN_MEMORY_CONFIDENCE && confidence <= 1 && !SENSITIVE.test(value);

  const lastInbound = [...input.messages].reverse().find((m) => m.direction === 'inbound');
  const memories = parsed.memories
    .map((m) => ({ ...m, key: m.key.trim().toLowerCase(), value: m.value.trim() }))
    .filter((m) => KEY.test(m.key) && ok(m.value, m.confidence) && current.get(m.key) !== m.value)
    .map((m) => ({ ...m, ...(lastInbound ? { sourceMessageId: lastInbound.id } : {}) }));
  const qualifications = parsed.qualifications
    .map((q) => ({ ...q, field: q.field.trim(), value: q.value.trim() }))
    .filter((q) => fields.has(q.field) && ok(q.value, q.confidence));
  return { memories, qualifications, usage };
}

export interface SummarizeInput {
  model: string;
  previousSummary: string | null | undefined;
  /** Messages to fold into the summary (older than the recent window), chronological. */
  messages: readonly ContextMessage[];
}

export async function summarizeConversation(
  client: ClaudeClient,
  prompts: PromptSet,
  input: SummarizeInput,
): Promise<{ summary: string | null; usage: TokenUsage }> {
  const res = await client.messages.create({
    model: input.model,
    max_tokens: 4000,
    system: prompts.SUMMARIZER_SYSTEM,
    output_config: { effort: 'low', format: { type: 'json_schema', schema: summaryFormat.schema } },
    messages: [
      {
        role: 'user',
        content: `<resumo_anterior>\n${input.previousSummary?.trim() || '(nenhum)'}\n</resumo_anterior>\n\n<mensagens_novas>\n${transcript(input.messages)}\n</mensagens_novas>`,
      },
    ],
  });
  const usage = usageFrom(res.usage);
  const text = textOf(res);
  if (!text) return { summary: null, usage };
  const summary = summaryFormat.parse(text).summary.trim();
  return { summary: summary || null, usage };
}

/** Which messages to fold into the summary, given the unsummarized tail (chronological). */
export function messagesToSummarize(unsummarized: readonly ContextMessage[]): ContextMessage[] {
  if (unsummarized.length <= RECENT_MESSAGES + SUMMARIZE_SLACK) return [];
  return unsummarized.slice(0, unsummarized.length - RECENT_MESSAGES);
}
