/**
 * OpenAI provider (official `openai` SDK, Responses API). store: false (LGPD): the turn is kept
 * append-only on our side, with reasoning carried as encrypted content. Function tools use strict
 * JSON schemas; MCP uses the Responses API remote `mcp` tool with only the enabled tools and no
 * approval step (same allowlist rules as the Anthropic connector).
 */
import OpenAI from 'openai';
import type {
  Response,
  ResponseCreateParamsNonStreaming,
  ResponseInputContent,
  ResponseInputItem,
  Tool,
} from 'openai/resources/responses/responses';
import type Anthropic from '@anthropic-ai/sdk';
import type { Embedder } from '../embedder.js';
import type { TokenUsage } from '../models.js';
import { mcpServerName } from '../settings.js';
import type { AiProvider, StructuredRequest, StructuredResult, TurnModelRequest, TurnSession, TurnStep } from './provider.js';

import { EMBEDDING_DIMENSIONS, OPENAI_EMBEDDING_MODEL } from './constants.js';
export { OPENAI_EMBEDDING_MODEL, OPENAI_FAST_MODEL, OPENAI_TURN_MODEL } from './constants.js';

/** The part of the SDK client the agent uses (a fake in tests). */
export interface OpenAIClient {
  responses: { create(body: ResponseCreateParamsNonStreaming): Promise<Response> };
}

type Schema = Record<string, unknown>;

/**
 * OpenAI strict mode: every property listed in `required`, no extra properties. Optional
 * properties become nullable; `dropOptionalNulls` removes those nulls again before zod parsing.
 */
export function strictSchema(schema: Schema): Schema {
  const s: Schema = { ...schema };
  if (s.type === 'object' && s.properties && typeof s.properties === 'object') {
    const props = s.properties as Record<string, Schema>;
    const required = new Set((s.required as string[] | undefined) ?? []);
    s.properties = Object.fromEntries(
      Object.entries(props).map(([k, p]) => [k, required.has(k) ? strictSchema(p) : { anyOf: [strictSchema(p), { type: 'null' }] }]),
    );
    s.required = Object.keys(props);
    s.additionalProperties = false;
  }
  if (s.items && typeof s.items === 'object') s.items = strictSchema(s.items as Schema);
  if (Array.isArray(s.anyOf)) s.anyOf = (s.anyOf as Schema[]).map(strictSchema);
  return s;
}

export function dropOptionalNulls(value: unknown, schema: Schema): unknown {
  if (Array.isArray(value)) return schema.items ? value.map((v) => dropOptionalNulls(v, schema.items as Schema)) : value;
  if (!value || typeof value !== 'object' || !schema.properties) return value;
  const props = schema.properties as Record<string, Schema>;
  const required = new Set((schema.required as string[] | undefined) ?? []);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v === null && !required.has(k)) continue;
    out[k] = props[k] ? dropOptionalNulls(v, props[k]) : v;
  }
  return out;
}

const cleanJson = (text: string, schema: Schema): string => {
  try {
    return JSON.stringify(dropOptionalNulls(JSON.parse(text), schema));
  } catch {
    return text; // the caller's parser reports it
  }
};

function usageOf(res: Response): TokenUsage {
  const u = res.usage;
  const cached = u?.input_tokens_details?.cached_tokens ?? 0;
  return { inputTokens: (u?.input_tokens ?? 0) - cached, outputTokens: u?.output_tokens ?? 0, cacheReadTokens: cached, cacheWriteTokens: 0 };
}

function outputText(res: Response): { text: string | null; refused: boolean } {
  let text: string | null = null;
  let refused = false;
  for (const item of res.output) {
    if (item.type !== 'message') continue;
    for (const c of item.content) {
      if (c.type === 'refusal') refused = true;
      if (c.type === 'output_text') text = (text ?? '') + c.text;
    }
  }
  return { text, refused };
}

const truncated = (res: Response) => res.status === 'incomplete' && res.incomplete_details?.reason === 'max_output_tokens';

/** Anthropic-shaped turn messages -> Responses API input items. */
export function toOpenAIInput(messages: readonly Anthropic.Beta.BetaMessageParam[]): ResponseInputItem[] {
  const out: ResponseInputItem[] = [];
  for (const m of messages) {
    const role = m.role as string;
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : (m.content as unknown as { type: string; text?: string; source?: { type: string; url?: string } }[]);
    if (role === 'system') {
      out.push({ role: 'developer', content: blocks.map((b) => b.text ?? '').join('\n') });
    } else if (role === 'assistant') {
      out.push({ role: 'assistant', content: blocks.map((b) => b.text ?? '').join('\n') });
    } else {
      out.push({
        role: 'user',
        content: blocks.flatMap((b): ResponseInputContent[] =>
          b.type === 'text' && b.text
            ? [{ type: 'input_text' as const, text: b.text }]
            : b.type === 'image' && b.source?.type === 'url' && b.source.url
              ? [{ type: 'input_image' as const, image_url: b.source.url, detail: 'auto' as const }]
              : [],
        ),
      });
    }
  }
  return out;
}

export class OpenAIProvider implements AiProvider {
  readonly kind = 'openai' as const;
  constructor(private readonly client: OpenAIClient) {}

  async structured(req: StructuredRequest): Promise<StructuredResult> {
    const res = await this.client.responses.create({
      model: req.model,
      instructions: req.system,
      input: req.user,
      max_output_tokens: req.maxTokens,
      reasoning: { effort: req.effort },
      text: { format: { type: 'json_schema', name: req.name, schema: strictSchema(req.schema), strict: true } },
      store: false,
    });
    const usage = usageOf(res);
    if (truncated(res)) return { text: null, stop: 'max_tokens', usage, model: res.model };
    const { text, refused } = outputText(res);
    if (refused) return { text: null, stop: 'refusal', usage, model: res.model };
    return { text: text === null ? null : cleanJson(text, req.schema), stop: 'ok', usage, model: res.model };
  }

  startTurn(req: TurnModelRequest): TurnSession {
    const client = this.client;
    const toolSchemas = new Map(req.tools.map((t) => [t.name, t.input_schema]));
    const tools: Tool[] = [
      ...req.tools.map(
        (t): Tool => ({ type: 'function', name: t.name, description: t.description ?? null, parameters: strictSchema(t.input_schema), strict: true }),
      ),
      ...req.mcpServers
        .filter((s) => s.tools.length > 0)
        .map(
          (s): Tool => ({
            type: 'mcp',
            server_label: mcpServerName(s),
            server_url: s.url,
            ...(s.token ? { authorization: s.token } : {}),
            ...(s.description ? { server_description: s.description } : {}),
            allowed_tools: s.tools.map((t) => t.name).sort(),
            require_approval: 'never',
          }),
        ),
    ];
    // Stable blocks first: they form the cached prefix (instructions + tools).
    const instructions = req.system.map((b) => b.text).join('\n\n');
    const input: ResponseInputItem[] = toOpenAIInput(req.messages);
    return {
      async next(): Promise<TurnStep> {
        const res = await client.responses.create({
          model: req.model,
          instructions,
          input,
          tools,
          tool_choice: 'auto',
          parallel_tool_calls: true,
          max_output_tokens: req.maxTokens,
          reasoning: { effort: req.effort, summary: 'auto' },
          text: { format: { type: 'json_schema', name: 'turn_output', schema: strictSchema(req.outputSchema), strict: true } },
          include: ['reasoning.encrypted_content'],
          prompt_cache_key: req.cacheKey,
          store: false,
        });
        const thinking = res.output.flatMap((i) => (i.type === 'reasoning' ? i.summary.map((s) => s.text) : []));
        const mcpCalls = res.output.flatMap((i) =>
          i.type === 'mcp_call'
            ? [
                {
                  id: i.id,
                  server: i.server_label,
                  tool: i.name,
                  input: safeJson(i.arguments),
                  output: i.error ? JSON.stringify(i.error) : (i.output ?? ''),
                  isError: !!i.error,
                },
              ]
            : [],
        );
        const base = { mcpCalls, thinking, usage: usageOf(res), model: res.model, toolCalls: [], final: null };
        if (truncated(res)) return { ...base, stop: 'max_tokens' };
        const { text, refused } = outputText(res);
        if (refused) return { ...base, stop: 'refusal' };
        input.push(...(res.output as unknown as ResponseInputItem[]));
        const calls = res.output.flatMap((i) =>
          i.type === 'function_call'
            ? [{ id: i.call_id, name: i.name, input: dropOptionalNulls(safeJson(i.arguments), toolSchemas.get(i.name) ?? {}) }]
            : [],
        );
        if (calls.length) return { ...base, stop: 'tools', toolCalls: calls };
        return { ...base, stop: 'final', final: text === null ? null : cleanJson(text, req.outputSchema) };
      },
      addToolResults(results) {
        for (const r of results) input.push({ type: 'function_call_output', call_id: r.id, output: r.isError ? `ERRO: ${r.content}` : r.content });
      },
      addNote(userNote, operatorText) {
        input.push({ role: 'user', content: userNote });
        input.push({ role: 'developer', content: operatorText });
      },
    };
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

/** text-embedding-3-small at 1024 dimensions (fits the existing pgvector columns). */
export class OpenAIEmbedder implements Embedder {
  private readonly client: { embeddings: Pick<OpenAI['embeddings'], 'create'> };
  private readonly model: string;
  private readonly dimensions: number;
  constructor(opts: { apiKey?: string; client?: { embeddings: Pick<OpenAI['embeddings'], 'create'> }; model?: string; dimensions?: number }) {
    this.dimensions = opts.dimensions ?? EMBEDDING_DIMENSIONS;
    this.client = opts.client ?? new OpenAI(opts.apiKey ? { apiKey: opts.apiKey } : {});
    this.model = opts.model ?? OPENAI_EMBEDDING_MODEL;
  }

  async embed(texts: string[]): Promise<number[][]> {
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += 256) {
      const res = await this.client.embeddings.create({ model: this.model, input: texts.slice(i, i + 256), dimensions: this.dimensions });
      out.push(...[...res.data].sort((a, b) => a.index - b.index).map((d) => d.embedding));
    }
    return out;
  }
}

export type OpenAIConnectionResult =
  | { ok: true; model: string; latencyMs: number }
  | { ok: false; error: 'invalid_key' | 'forbidden' | 'model_not_found' | 'rate_limited' | 'network' | 'api_error'; message: string };

/** Minimal call to check a key and model. The message never includes the key. */
export async function testOpenAIConnection(opts: { model: string; apiKey?: string; client?: OpenAIClient }): Promise<OpenAIConnectionResult> {
  const client = opts.client ?? new OpenAI({ ...(opts.apiKey ? { apiKey: opts.apiKey } : {}), timeout: 20_000, maxRetries: 0 });
  const t0 = Date.now();
  try {
    await client.responses.create({ model: opts.model, input: 'Responda apenas: ok', max_output_tokens: 64, reasoning: { effort: 'low' }, store: false });
    return { ok: true, model: opts.model, latencyMs: Date.now() - t0 };
  } catch (err) {
    if (err instanceof OpenAI.AuthenticationError) return { ok: false, error: 'invalid_key', message: 'Chave inválida ou revogada.' };
    if (err instanceof OpenAI.PermissionDeniedError) return { ok: false, error: 'forbidden', message: 'A chave não tem acesso a este modelo.' };
    if (err instanceof OpenAI.NotFoundError) return { ok: false, error: 'model_not_found', message: `Modelo ${opts.model} não encontrado.` };
    if (err instanceof OpenAI.RateLimitError) return { ok: false, error: 'rate_limited', message: 'Limite de uso da chave atingido.' };
    if (err instanceof OpenAI.APIConnectionError) return { ok: false, error: 'network', message: 'Não foi possível conectar à OpenAI.' };
    return { ok: false, error: 'api_error', message: 'A OpenAI devolveu um erro.' };
  }
}
