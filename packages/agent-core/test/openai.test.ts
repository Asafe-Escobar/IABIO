import { describe, expect, it } from 'vitest';
import {
  dropOptionalNulls,
  mcpServerName,
  OpenAIEmbedder,
  OpenAIProvider,
  reviewDraft,
  getPrompts,
  runTurn,
  strictSchema,
  testOpenAIConnection,
  type McpServerSetting,
} from '../src/index.js';
import { FakeAgentApi, FakeEmbedder, FakeOpenAI, makeContext, oaFinal, oaJson, oaMessage, oaResponse, oaToolCalls } from '../src/testing/index.js';

const approveOA = () => oaJson({ approved: true, category: 'none', reason: '' });

describe('OpenAI strict schemas', () => {
  it('lists every property as required, optional ones nullable, and drops those nulls back', () => {
    const schema = {
      type: 'object',
      properties: { a: { type: 'string' }, b: { type: 'object', properties: { c: { type: 'number' } }, required: [] } },
      required: ['a'],
    };
    expect(strictSchema(schema)).toEqual({
      type: 'object',
      properties: {
        a: { type: 'string' },
        b: { anyOf: [{ type: 'object', properties: { c: { anyOf: [{ type: 'number' }, { type: 'null' }] } }, required: ['c'], additionalProperties: false }, { type: 'null' }] },
      },
      required: ['a', 'b'],
      additionalProperties: false,
    });
    expect(dropOptionalNulls({ a: 'x', b: null }, schema)).toEqual({ a: 'x' });
    expect(dropOptionalNulls({ a: null }, schema)).toEqual({ a: null });
  });
});

describe('OpenAIProvider', () => {
  it('structured call: Responses API with strict json_schema, store false; refusal and truncation are not results', async () => {
    const oa = new FakeOpenAI().queue_(
      approveOA(),
      oaResponse([{ type: 'message', id: 'm', role: 'assistant', status: 'completed', content: [{ type: 'refusal', refusal: 'não' }] }], { model: 'gpt-5.4-mini' }),
      oaResponse([], { model: 'gpt-5.4-mini', incomplete: true }),
    );
    const ai = new OpenAIProvider(oa);
    const input = { model: 'gpt-5.4-mini', draft: { messages: ['Oi!'] }, knowledge: [], recentAiMessages: [], leadMessages: ['oi'], firstReply: true };
    expect(await reviewDraft(ai, getPrompts('v1'), input)).toMatchObject({ approved: true, model: 'gpt-5.4-mini' });
    expect(oa.requests[0]).toMatchObject({ model: 'gpt-5.4-mini', store: false, reasoning: { effort: 'low' }, text: { format: { type: 'json_schema', strict: true, name: 'review' } } });
    expect(await reviewDraft(ai, getPrompts('v1'), input)).toMatchObject({ approved: false, reason: 'revisor não concluiu (refusal)' });
    expect(await reviewDraft(ai, getPrompts('v1'), input)).toMatchObject({ approved: false, reason: 'revisor não concluiu (max_tokens)' });
  });

  it('runs the turn: strict function tools, append-only input with encrypted reasoning, per-turn context last, nulls dropped', async () => {
    const api = new FakeAgentApi(makeContext());
    api.knowledge = [{ id: 'k1', title: 'Clareamento', content: 'Preço: R$ 800', similarity: 0.9 }];
    const oa = new FakeOpenAI().queue_(
      oaToolCalls([{ name: 'search_knowledge', args: { query: 'preço clareamento' } }]),
      oaFinal({ messages: ['O clareamento sai por R$ 800. Quer agendar uma avaliação?'], handoff: null }),
      approveOA(),
    );
    const agenda: McpServerSetting = {
      id: 'aaaaaaaa-1111-4111-8111-111111111111',
      name: 'Agenda',
      url: 'https://agenda.exemplo.com/mcp',
      token: 'tok',
      description: 'horários',
      tools: [{ name: 'list_slots', mode: 'read' }],
    };
    const res = await runTurn(
      { client: new OpenAIProvider(oa), api, embedder: new FakeEmbedder(8), mcpServers: [agenda], settings: { turnModel: 'gpt-5.5', fastModel: 'gpt-5.4-mini', refusalFallback: false } },
      api.context,
    );
    expect(res).toMatchObject({ status: 'replied', replies: ['O clareamento sai por R$ 800. Quer agendar uma avaliação?'], model: 'gpt-5.5' });
    expect(res.thinking).toContain('pensando na resposta');
    const [first, second] = oa.requests as [Record<string, any>, Record<string, any>];
    expect(first).toMatchObject({ model: 'gpt-5.5', store: false, include: ['reasoning.encrypted_content'], tool_choice: 'auto', prompt_cache_key: expect.stringContaining('turn:') });
    expect(first.instructions).toContain('Clínica Sorriso');
    const fn = first.tools.find((t: any) => t.name === 'search_knowledge');
    expect(fn).toMatchObject({ type: 'function', strict: true, parameters: { additionalProperties: false } });
    expect(first.tools.find((t: any) => t.type === 'mcp')).toEqual({
      type: 'mcp',
      server_label: mcpServerName(agenda),
      server_url: agenda.url,
      authorization: 'tok',
      server_description: 'horários',
      allowed_tools: ['list_slots'],
      require_approval: 'never',
    });
    // Per-turn context is the last input item, as a developer message.
    expect(first.input.at(-1)).toMatchObject({ role: 'developer' });
    // Second call: same prefix + reasoning + function_call + its output.
    expect(second.input.slice(0, first.input.length)).toEqual(first.input);
    expect(second.input.slice(first.input.length).map((i: any) => i.type)).toEqual(['reasoning', 'function_call', 'function_call_output']);
    expect(second.input.at(-1)).toMatchObject({ call_id: 'call_0', output: expect.stringContaining('R$ 800') });
  });

  it('a rejected draft adds a user note and a developer message, keeping history', async () => {
    const api = new FakeAgentApi(makeContext({ messages: undefined }));
    const oa = new FakeOpenAI().queue_(
      oaFinal({ messages: ['Sou uma pessoa, não um robô.'], handoff: null }),
      oaFinal({ messages: ['Oi! Sou a assistente virtual da clínica. O que você procura?'], handoff: null }),
      approveOA(),
    );
    const res = await runTurn({ client: new OpenAIProvider(oa), api, embedder: new FakeEmbedder(8), settings: { turnModel: 'gpt-5.5', fastModel: 'gpt-5.4-mini', refusalFallback: false } }, api.context);
    expect(res.replies).toEqual(['Oi! Sou a assistente virtual da clínica. O que você procura?']);
    const last = (oa.requests[1] as any).input.slice(-2);
    expect(last[0]).toMatchObject({ role: 'user' });
    expect(last[1]).toMatchObject({ role: 'developer', content: expect.stringContaining('O revisor reprovou') });
  });
});

describe('OpenAIEmbedder and connection test', () => {
  it('embeds with text-embedding-3-small at 1024 dimensions, in input order', async () => {
    const calls: any[] = [];
    const client = {
      embeddings: {
        create: async (body: any) => (calls.push(body), { data: [{ index: 1, embedding: [2] }, { index: 0, embedding: [1] }] }),
      },
    } as any;
    expect(await new OpenAIEmbedder({ client }).embed(['a', 'b'])).toEqual([[1], [2]]);
    expect(calls[0]).toEqual({ model: 'text-embedding-3-small', input: ['a', 'b'], dimensions: 1024 });
  });

  it('connection test reports ok without leaking anything', async () => {
    const oa = new FakeOpenAI().queue_(oaResponse([oaMessage('ok')]));
    expect(await testOpenAIConnection({ model: 'gpt-5.4-mini', client: oa })).toMatchObject({ ok: true, model: 'gpt-5.4-mini' });
  });
});
