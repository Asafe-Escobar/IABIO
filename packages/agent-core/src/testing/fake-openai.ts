/** Fake OpenAI Responses client with recorded responses (tests never call the real API). */
import type { Response, ResponseCreateParamsNonStreaming } from 'openai/resources/responses/responses';
import type { OpenAIClient } from '../ai/openai.js';

type Item = Record<string, unknown>;

export function oaResponse(output: Item[], opts: { model?: string; incomplete?: boolean; cached?: number } = {}): Response {
  return {
    id: 'resp_1',
    object: 'response',
    model: opts.model ?? 'gpt-5.5',
    status: opts.incomplete ? 'incomplete' : 'completed',
    incomplete_details: opts.incomplete ? { reason: 'max_output_tokens' } : null,
    output,
    usage: {
      input_tokens: 1000,
      input_tokens_details: { cached_tokens: opts.cached ?? 0, cache_write_tokens: 0 },
      output_tokens: 100,
      output_tokens_details: { reasoning_tokens: 10 },
      total_tokens: 1100,
    },
  } as unknown as Response;
}

export const oaMessage = (text: string): Item => ({
  type: 'message',
  id: 'msg_1',
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text, annotations: [] }],
});
export const oaJson = (value: unknown, model = 'gpt-5.4-mini') => oaResponse([oaMessage(JSON.stringify(value))], { model });
export const oaFinal = (value: unknown) =>
  oaResponse([{ type: 'reasoning', id: 'rs_2', summary: [{ type: 'summary_text', text: 'pensando na resposta' }], encrypted_content: 'enc' }, oaMessage(JSON.stringify(value))]);
export const oaToolCalls = (calls: { name: string; args: unknown }[]) =>
  oaResponse([
    { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'enc' },
    ...calls.map((c, i) => ({ type: 'function_call', id: `fc_${i}`, call_id: `call_${i}`, name: c.name, arguments: JSON.stringify(c.args), status: 'completed' })),
  ]);

export class FakeOpenAI implements OpenAIClient {
  readonly requests: ResponseCreateParamsNonStreaming[] = [];
  private readonly queue: Response[] = [];
  queue_(...r: Response[]) {
    this.queue.push(...r);
    return this;
  }
  readonly responses = {
    create: async (body: ResponseCreateParamsNonStreaming): Promise<Response> => {
      this.requests.push(structuredClone(body));
      const next = this.queue.shift();
      if (!next) throw new Error('FakeOpenAI: no queued response');
      return next;
    },
  };
}
