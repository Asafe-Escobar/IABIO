/**
 * Pluggable AI provider (OpenAI or Anthropic) behind the interface the agent already uses:
 * one structured call (reviewer, extractor, summarizer, onboarding, mining) and a turn session
 * (append-only tool loop with a JSON final output). The turn request keeps the Anthropic message
 * shape built by context.ts; other providers convert it.
 */
import type Anthropic from '@anthropic-ai/sdk';
import type { ClaudeClient } from '../client.js';
import { FALLBACK_BETA, usageFrom, type TokenUsage } from '../models.js';
import { buildMcpParts, MCP_BETA, type McpServerSetting } from '../settings.js';

import type { Effort } from '../turn.js';
export type { Effort };

export interface StructuredRequest {
  model: string;
  system: string;
  user: string;
  /** JSON schema (from zodOutputFormat(...).schema). */
  schema: Record<string, unknown>;
  name: string;
  effort: Effort;
  maxTokens: number;
}

export interface StructuredResult {
  /** JSON text matching the schema (optional fields absent, never null), or null when not finished. */
  text: string | null;
  stop: 'ok' | 'refusal' | 'max_tokens';
  usage: TokenUsage;
  model: string;
}

export interface ToolDefinitionLike {
  name: string;
  description?: string;
  input_schema: Record<string, unknown>;
}

export interface TurnModelRequest {
  model: string;
  effort: Effort;
  maxTokens: number;
  refusalFallback: boolean;
  system: Anthropic.Beta.BetaTextBlockParam[];
  messages: Anthropic.Beta.BetaMessageParam[];
  tools: ToolDefinitionLike[];
  outputSchema: Record<string, unknown>;
  /** Servers with only the enabled tools. */
  mcpServers: readonly McpServerSetting[];
  /** Stable per tenant (prompt cache routing). */
  cacheKey: string;
}

export interface McpCallRecord {
  id: string;
  /** Server name as given to the model (mcpServerName). */
  server: string;
  tool: string;
  input: unknown;
  output: string;
  isError: boolean;
}

export interface TurnStep {
  stop: 'tools' | 'final' | 'refusal' | 'max_tokens' | 'continue';
  toolCalls: { id: string; name: string; input: unknown }[];
  /** Final JSON text (stop = final). */
  final: string | null;
  mcpCalls: McpCallRecord[];
  thinking: string[];
  usage: TokenUsage;
  model: string;
}

export interface TurnSession {
  next(): Promise<TurnStep>;
  addToolResults(results: { id: string; content: string; isError: boolean }[]): void;
  /** Reviewer rejection: a user note plus an operator (system/developer) message, history kept. */
  addNote(userNote: string, operatorText: string): void;
}

export interface AiProvider {
  readonly kind: 'anthropic' | 'openai';
  structured(req: StructuredRequest): Promise<StructuredResult>;
  startTurn(req: TurnModelRequest): TurnSession;
}

/** What the agent functions accept: a provider, or a bare Anthropic client (wrapped). */
export type AiClient = AiProvider | ClaudeClient;

export function asProvider(client: AiClient): AiProvider {
  return 'startTurn' in client && typeof client.startTurn === 'function' ? client : new AnthropicProvider(client as ClaudeClient);
}

const mcpText = (content: Anthropic.Beta.BetaMCPToolResultBlock['content']): string =>
  typeof content === 'string' ? content : content.map((c) => (c.type === 'text' ? c.text : '[imagem]')).join('\n');

export class AnthropicProvider implements AiProvider {
  readonly kind = 'anthropic' as const;
  constructor(private readonly client: ClaudeClient) {}

  async structured(req: StructuredRequest): Promise<StructuredResult> {
    const res: Anthropic.Message = await this.client.messages.create({
      model: req.model,
      max_tokens: req.maxTokens,
      system: req.system,
      output_config: { effort: req.effort, format: { type: 'json_schema', schema: req.schema } },
      messages: [{ role: 'user', content: req.user }],
    });
    const usage = usageFrom(res.usage);
    if (res.stop_reason === 'refusal' || res.stop_reason === 'max_tokens') return { text: null, stop: res.stop_reason, usage, model: res.model };
    const text = res.content.find((b): b is Anthropic.TextBlock => b.type === 'text')?.text ?? null;
    return { text, stop: 'ok', usage, model: res.model };
  }

  startTurn(req: TurnModelRequest): TurnSession {
    const client = this.client;
    const mcp = buildMcpParts(req.mcpServers);
    const betas = [...(req.refusalFallback ? [FALLBACK_BETA] : []), ...(mcp ? [MCP_BETA] : [])];
    const tools: Anthropic.Beta.BetaToolUnion[] = [
      ...(req.tools as unknown as Anthropic.Beta.BetaToolUnion[]),
      ...(mcp ? mcp.toolsets : []),
    ];
    // Append-only within the turn: every response is pushed back unchanged (thinking blocks included).
    const messages: Anthropic.Beta.BetaMessageParam[] = [...req.messages];
    return {
      async next() {
        const res = await client.beta.messages.create({
          model: req.model,
          max_tokens: req.maxTokens,
          ...(betas.length ? { betas } : {}),
          ...(req.refusalFallback ? { fallbacks: 'default' as const } : {}),
          ...(mcp ? { mcp_servers: mcp.servers } : {}),
          thinking: { type: 'adaptive', display: 'summarized' },
          output_config: { effort: req.effort, format: { type: 'json_schema', schema: req.outputSchema } },
          tool_choice: { type: 'auto' },
          tools,
          system: req.system,
          messages,
        });
        const thinking = res.content.flatMap((b) => (b.type === 'thinking' && b.thinking ? [b.thinking] : []));
        const uses = new Map<string, Anthropic.Beta.BetaMCPToolUseBlock>();
        const mcpCalls: McpCallRecord[] = [];
        for (const b of res.content) {
          if (b.type === 'mcp_tool_use') uses.set(b.id, b);
          if (b.type === 'mcp_tool_result') {
            const use = uses.get(b.tool_use_id);
            if (use) mcpCalls.push({ id: use.id, server: use.server_name, tool: use.name, input: use.input, output: mcpText(b.content), isError: b.is_error });
          }
        }
        const base = { mcpCalls, thinking, usage: usageFrom(res.usage), model: res.model, toolCalls: [], final: null };
        if (res.stop_reason === 'refusal') return { ...base, stop: 'refusal' };
        if (res.stop_reason === 'max_tokens') return { ...base, stop: 'max_tokens' };
        messages.push({ role: 'assistant', content: res.content });
        const toolUses = res.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use');
        if (toolUses.length) return { ...base, stop: 'tools', toolCalls: toolUses.map((u) => ({ id: u.id, name: u.name, input: u.input })) };
        if (res.stop_reason === 'pause_turn') return { ...base, stop: 'continue' };
        const text = [...res.content].reverse().find((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')?.text ?? null;
        return { ...base, stop: 'final', final: text };
      },
      addToolResults(results) {
        // All results of one response in ONE user message.
        messages.push({
          role: 'user',
          content: results.map((r) => ({ type: 'tool_result' as const, tool_use_id: r.id, content: r.content, ...(r.isError ? { is_error: true } : {}) })),
        });
      },
      addNote(userNote, operatorText) {
        messages.push({ role: 'user', content: [{ type: 'text', text: userNote }] });
        messages.push({ role: 'system', content: operatorText });
      },
    };
  }
}
