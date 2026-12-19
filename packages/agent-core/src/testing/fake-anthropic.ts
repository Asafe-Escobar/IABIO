/**
 * Fake Anthropic client with recorded responses. Tests never call the real API.
 * Queue responses per endpoint (`beta` = main turn on Sonnet, `messages` = Haiku helpers);
 * every request body is captured for assertions.
 */
import type Anthropic from '@anthropic-ai/sdk';
import type { ClaudeClient } from '../client.js';

type BetaMessage = Anthropic.Beta.BetaMessage;
type Message = Anthropic.Message;

let seq = 0;
const nextId = (p: string) => `${p}_${String(++seq).padStart(6, '0')}`;

export interface UsageOverrides {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

function usage(u: UsageOverrides = {}) {
  return {
    input_tokens: u.input_tokens ?? 1000,
    output_tokens: u.output_tokens ?? 100,
    cache_read_input_tokens: u.cache_read_input_tokens ?? 0,
    cache_creation_input_tokens: u.cache_creation_input_tokens ?? 0,
  };
}

/** Recorded Sonnet response that calls tools. */
export function toolUseResponse(
  calls: { name: string; input: unknown }[],
  opts: { thinking?: string; model?: string; usage?: UsageOverrides } = {},
): BetaMessage {
  return {
    id: nextId('msg'),
    type: 'message',
    role: 'assistant',
    model: opts.model ?? 'claude-sonnet-5-5',
    stop_reason: 'tool_use',
    stop_sequence: null,
    content: [
      ...(opts.thinking ? [{ type: 'thinking', thinking: opts.thinking, signature: 'sig' }] : []),
      ...calls.map((c) => ({ type: 'tool_use', id: nextId('toolu'), name: c.name, input: c.input })),
    ],
    usage: usage(opts.usage),
  } as unknown as BetaMessage;
}

/** Recorded Sonnet final answer (structured output text). */
export function finalResponse(
  output: { messages: string[]; handoff?: { reason: string; summary: string } } | string,
  opts: { thinking?: string; model?: string; usage?: UsageOverrides; stopReason?: string } = {},
): BetaMessage {
  return {
    id: nextId('msg'),
    type: 'message',
    role: 'assistant',
    model: opts.model ?? 'claude-sonnet-5-5',
    stop_reason: opts.stopReason ?? 'end_turn',
    stop_sequence: null,
    content: [
      ...(opts.thinking ? [{ type: 'thinking', thinking: opts.thinking, signature: 'sig' }] : []),
      { type: 'text', text: typeof output === 'string' ? output : JSON.stringify(output) },
    ],
    usage: usage(opts.usage),
  } as unknown as BetaMessage;
}

/** Recorded Haiku structured-output response. */
export function jsonResponse(value: unknown, opts: { model?: string; usage?: UsageOverrides; stopReason?: string } = {}): Message {
  return {
    id: nextId('msg'),
    type: 'message',
    role: 'assistant',
    model: opts.model ?? 'claude-haiku-5-5',
    stop_reason: opts.stopReason ?? 'end_turn',
    stop_sequence: null,
    content: [{ type: 'text', text: JSON.stringify(value), citations: null }],
    usage: usage(opts.usage ?? { input_tokens: 500, output_tokens: 50 }),
  } as unknown as Message;
}

export const approve = () => jsonResponse({ approved: true, category: 'none', reason: '' });
export const reject = (reason: string, category = 'tone') => jsonResponse({ approved: false, category, reason });

export class FakeAnthropic implements ClaudeClient {
  readonly betaRequests: Anthropic.Beta.MessageCreateParamsNonStreaming[] = [];
  readonly requests: Anthropic.MessageCreateParamsNonStreaming[] = [];
  private readonly betaQueue: BetaMessage[] = [];
  private readonly queue: Message[] = [];

  /** Responses for the main turn (client.beta.messages.create), in order. */
  queueTurn(...responses: BetaMessage[]): this {
    this.betaQueue.push(...responses);
    return this;
  }

  /** Responses for Haiku helpers (client.messages.create), in order. */
  queueFast(...responses: Message[]): this {
    this.queue.push(...responses);
    return this;
  }

  get pending() {
    return { turn: this.betaQueue.length, fast: this.queue.length };
  }

  readonly messages = {
    create: async (body: Anthropic.MessageCreateParamsNonStreaming): Promise<Message> => {
      this.requests.push(structuredClone(body));
      const next = this.queue.shift();
      if (!next) throw new Error('FakeAnthropic: no recorded response for messages.create');
      return next;
    },
  };

  readonly beta = {
    messages: {
      create: async (body: Anthropic.Beta.MessageCreateParamsNonStreaming): Promise<BetaMessage> => {
        this.betaRequests.push(structuredClone(body));
        const next = this.betaQueue.shift();
        if (!next) throw new Error('FakeAnthropic: no recorded response for beta.messages.create');
        return next;
      },
    },
  };
}
