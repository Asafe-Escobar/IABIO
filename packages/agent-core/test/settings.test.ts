import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import {
  agentSettingsSchema,
  buildMcpParts,
  canRunAgent,
  disabledHandoffReasons,
  resolveProvider,
  mcpServerName,
  modelSettingsFrom,
  runTurn,
  testAnthropicConnection,
  type ClaudeClient,
  type McpServerSetting,
} from '../src/index.js';
import { approve, FakeAgentApi, FakeAnthropic, FakeEmbedder, finalResponse, jsonResponse, makeContext, toolUseResponse } from '../src/testing/index.js';

const settings = (over: Record<string, unknown> = {}) =>
  agentSettingsSchema.parse({ aiEnabled: true, anthropic: { keySource: 'platform' }, mcpServers: [], ...over });

const agenda: McpServerSetting = {
  id: 'aaaaaaaa-1111-4111-8111-111111111111',
  name: 'Agenda da Clínica',
  url: 'https://agenda.exemplo.com/mcp',
  token: 'tok_secret',
  description: 'horários livres e agendamento',
  tools: [
    { name: 'list_slots', mode: 'read' },
    { name: 'book_slot', mode: 'action' },
  ],
};

describe('tenant AI settings', () => {
  it('defaults to Sonnet 5.5 / Haiku 5.5 at low effort with refusal fallback', () => {
    const s = settings();
    expect(modelSettingsFrom(s)).toEqual({ turnModel: 'claude-sonnet-5-5', fastModel: 'claude-haiku-5-5', turnEffort: 'low', refusalFallback: true });
  });

  it('does not run with AI disabled or over the monthly spend limit', () => {
    expect(canRunAgent(settings({ aiEnabled: false }))).toEqual({ ok: false, reason: 'ai_disabled' });
    expect(canRunAgent(settings({ anthropic: { monthlySpendLimitUsd: 50, monthSpendUsd: 50 } }))).toEqual({ ok: false, reason: 'spend_limit_reached' });
    expect(canRunAgent(settings({ anthropic: { monthlySpendLimitUsd: 50, monthSpendUsd: 49.9 } }))).toEqual({ ok: true });
  });

  it('accepts any model id and a custom API base URL', () => {
    expect(settings({ anthropic: { mainModel: 'gpt-5' } }).anthropic.mainModel).toBe('gpt-5');
    expect(
      settings({ openai: { mainModel: 'openrouter/meta-llama/llama-3', fastModel: 'groq/llama-3.1-8b', baseUrl: 'https://openrouter.ai/api/v1' } }).openai,
    ).toMatchObject({ mainModel: 'openrouter/meta-llama/llama-3', fastModel: 'groq/llama-3.1-8b', baseUrl: 'https://openrouter.ai/api/v1' });
    expect(() => settings({ anthropic: { mainModel: ' ' } })).toThrow();
  });
});

describe('MCP connector', () => {
  it('passes only servers with enabled tools, in allowlist mode, sorted and stable', () => {
    const empty = { ...agenda, id: 'bbbbbbbb-2222-4222-8222-222222222222', name: 'ERP', tools: [] };
    const parts = buildMcpParts([empty, agenda])!;
    const name = mcpServerName(agenda);
    expect(name).toMatch(/^agenda_da_clinica_aaaaaaaa$/);
    expect(parts.servers).toEqual([{ type: 'url', url: agenda.url, name, authorization_token: 'tok_secret' }]);
    expect(parts.toolsets).toEqual([
      { type: 'mcp_toolset', mcp_server_name: name, default_config: { enabled: false }, configs: { book_slot: { enabled: true }, list_slots: { enabled: true } } },
    ]);
    expect(buildMcpParts([empty])).toBeNull();
    expect(JSON.stringify(buildMcpParts([agenda]))).toBe(JSON.stringify(buildMcpParts([{ ...agenda, tools: [...agenda.tools].reverse() }])));
  });

  it('sends the connector on the turn, logs MCP calls and shows actions to the reviewer', async () => {
    const client = new FakeAnthropic();
    const api = new FakeAgentApi(makeContext());
    const name = mcpServerName(agenda);
    const response = finalResponse({ messages: ['Agendei sua avaliação para amanhã às 10h, tudo certo!'] });
    (response.content as unknown[]).unshift(
      { type: 'mcp_tool_use', id: 'mcptoolu_1', name: 'book_slot', server_name: name, input: { slot: '2026-12-19T10:00' } },
      { type: 'mcp_tool_result', tool_use_id: 'mcptoolu_1', is_error: true, content: [{ type: 'text', text: 'slot indisponível' }] },
    );
    client.queueTurn(response).queueFast(jsonResponse({ approved: false, category: 'unauthorized_promise', reason: 'agendamento falhou' }));
    client.queueTurn(finalResponse({ messages: ['Esse horário acabou de ser ocupado. Pode ser às 11h?'] })).queueFast(approve());

    const res = await runTurn({ client, api, embedder: new FakeEmbedder(8), mcpServers: [agenda] }, api.context);

    const req = client.betaRequests[0]!;
    expect(req.betas).toEqual(['server-side-fallback-2026-07-01', 'mcp-client-2025-11-20']);
    expect(req.mcp_servers).toEqual([{ type: 'url', url: agenda.url, name, authorization_token: 'tok_secret' }]);
    expect(req.tools!.map((t) => ('name' in t ? t.name : t.type))).toEqual([
      'handoff_to_human',
      'score_lead',
      'search_knowledge',
      'update_lead',
      'mcp_toolset',
    ]);
    expect(JSON.stringify(req.system)).toContain('Agenda da Clínica: horários livres e agendamento');
    expect(res.toolCalls).toContainEqual({ name: `${name}.book_slot`, ok: false, latencyMs: 0 });
    expect(JSON.stringify(client.requests[0]!.messages)).toContain('slot indisponível');
    expect(res.replies).toEqual(['Esse horário acabou de ser ocupado. Pode ser às 11h?']);
  });

  it('sends no MCP beta or servers when the tenant has none', async () => {
    const client = new FakeAnthropic().queueTurn(finalResponse({ messages: ['Oi! Me conta mais?'] })).queueFast(approve());
    const api = new FakeAgentApi(makeContext());
    await runTurn({ client, api, embedder: new FakeEmbedder(8) }, api.context);
    expect(client.betaRequests[0]!.betas).toEqual(['server-side-fallback-2026-07-01']);
    expect(client.betaRequests[0]!.mcp_servers).toBeUndefined();
  });
});

describe('testAnthropicConnection', () => {
  const throwing = (err: unknown): ClaudeClient => ({
    messages: { create: async () => Promise.reject(err) },
    beta: { messages: { create: async () => Promise.reject(err) } },
  });

  it('ok on a minimal call to the fast model', async () => {
    const client = new FakeAnthropic().queueFast(jsonResponse('ok'));
    const res = await testAnthropicConnection({ model: 'claude-haiku-5-5', client });
    expect(res).toMatchObject({ ok: true, model: 'claude-haiku-5-5' });
    expect(client.requests[0]).toMatchObject({ model: 'claude-haiku-5-5', max_tokens: 64 });
  });

  it('classifies errors without echoing the key', async () => {
    const auth = new Anthropic.AuthenticationError(401, { error: { message: 'invalid x-api-key sk-ant-secret' } }, 'invalid key sk-ant-secret', new Headers());
    const res = await testAnthropicConnection({ model: 'claude-haiku-5-5', client: throwing(auth) });
    expect(res).toEqual({ ok: false, error: 'invalid_key', message: 'Chave inválida ou revogada.' });
    const nf = new Anthropic.NotFoundError(404, {}, 'model', new Headers());
    expect(await testAnthropicConnection({ model: 'claude-x', client: throwing(nf) })).toMatchObject({ error: 'model_not_found' });
    const net = new Anthropic.APIConnectionError({ message: 'down' });
    expect(await testAnthropicConnection({ model: 'claude-x', client: throwing(net) })).toMatchObject({ error: 'network' });
  });
});

describe('tenant handoff triggers', () => {
  it('a disabled reason is refused to the model and ignored in the output; the score still hands off', async () => {
    const disabled = disabledHandoffReasons(settings({ handoffTriggers: { complaint_or_sensitive: false } }));
    expect([...disabled]).toEqual(['complaint_or_sensitive']);

    const client = new FakeAnthropic()
      .queueTurn(toolUseResponse([{ name: 'handoff_to_human', input: { reason: 'complaint_or_sensitive', summary: 'reclamou' } }]))
      .queueTurn(finalResponse({ messages: ['Sinto muito! Me conta o que houve?'], handoff: { reason: 'complaint_or_sensitive', summary: 'x' } }))
      .queueFast(approve());
    const api = new FakeAgentApi(makeContext());
    const res = await runTurn({ client, api, embedder: new FakeEmbedder(8), disabledHandoffs: disabled }, api.context);
    expect(res.status).toBe('replied');
    expect(res.handoff).toBeUndefined();
    expect(JSON.stringify(client.betaRequests[1]!.messages)).toContain('desativou a passagem');
  });
});

describe('AI provider settings', () => {
  it('defaults to the env provider, OpenAI models per tenant, and a provider-wide spend cap', () => {
    const s = settings({ openai: { mainModel: 'gpt-5.5', effort: 'medium' }, monthlySpendLimitUsd: 20, monthSpendUsd: 25 });
    expect(resolveProvider(s)).toBe('openai');
    expect(resolveProvider(settings({ provider: 'anthropic' }))).toBe('anthropic');
    expect(modelSettingsFrom(s, 'openai')).toEqual({ turnModel: 'gpt-5.5', fastModel: 'gpt-5.4-mini', turnEffort: 'medium', refusalFallback: false });
    expect(canRunAgent(s)).toEqual({ ok: false, reason: 'spend_limit_reached' });
    expect(agentSettingsSchema.parse({ aiEnabled: true, anthropic: null, openai: null }).openai.mainModel).toBe('gpt-5.5');
  });
});
