import { describe, expect, it } from 'vitest';
import { agentSettingsSchema, OpenAIProvider, runSandboxTurn } from '../src/index.js';
import { approve, FakeAnthropic, FakeEmbedder, FakeOpenAI, finalResponse, oaFinal, oaJson, toolUseResponse } from '../src/testing/index.js';

const settings = agentSettingsSchema.parse({
  aiEnabled: false,
  anthropic: { keySource: 'platform' },
  mcpServers: [
    {
      id: 'aaaaaaaa-1111-4111-8111-111111111111',
      name: 'Agenda',
      url: 'https://agenda.exemplo.com/mcp',
      token: 't',
      tools: [
        { name: 'list_slots', mode: 'read' },
        { name: 'book_slot', mode: 'action' },
      ],
    },
  ],
});

const input = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  timezone: 'America/Sao_Paulo',
  handoffThreshold: 70,
  profile: { companyName: 'Clínica Sorriso', persona: { name: 'Ana', tone: 'leve' } },
  profileVersion: 3,
  playbook: [],
  settings,
  history: [{ role: 'lead' as const, text: 'Oi, quanto custa o clareamento?' }],
};

describe('runSandboxTurn', () => {
  it('runs the real turn even with the AI off, writes nothing and offers only read MCP tools', async () => {
    const client = new FakeAnthropic()
      .queueTurn(toolUseResponse([{ name: 'score_lead', input: {} }, { name: 'search_knowledge', input: { query: 'preço clareamento' } }]))
      .queueTurn(finalResponse({ messages: ['O clareamento sai por R$ 800.'] }))
      .queueFast(approve());
    const searched: number[] = [];
    const res = await runSandboxTurn(
      {
        client,
        embedder: new FakeEmbedder(8),
        searchKnowledge: async (_e, k) => (searched.push(k), [{ id: 'k1', title: 'Clareamento', content: 'Preço: R$ 800', similarity: 0.9 }]),
      },
      input,
    );
    expect(res).toMatchObject({ status: 'replied', replies: ['O clareamento sai por R$ 800.'] });
    expect(searched).toHaveLength(1);
    const toolset = client.betaRequests[0]!.tools!.find((t) => t.type === 'mcp_toolset');
    expect(JSON.stringify(toolset)).toContain('list_slots');
    expect(JSON.stringify(toolset)).not.toContain('book_slot');
  });

  it('rejects a history that does not end with the lead', async () => {
    await expect(
      runSandboxTurn({ client: new FakeAnthropic(), embedder: new FakeEmbedder(8), searchKnowledge: async () => [] }, { ...input, history: [{ role: 'ai', text: 'Oi' }] }),
    ).rejects.toThrow();
  });

  it('a tenant on OpenAI runs the sandbox with its OpenAI models', async () => {
    const oa = new FakeOpenAI().queue_(oaFinal({ messages: ['Oi! O que você procura?'], handoff: null }), oaJson({ approved: true, category: 'none', reason: '' }));
    const res = await runSandboxTurn(
      { client: new OpenAIProvider(oa), embedder: new FakeEmbedder(8), searchKnowledge: async () => [] },
      { ...input, settings: agentSettingsSchema.parse({ aiEnabled: true, provider: 'openai' }), history: [{ role: 'lead', text: 'oi' }] },
    );
    expect(res.replies).toEqual(['Oi! O que você procura?']);
    expect(oa.requests.map((r) => r.model)).toEqual(['gpt-5.5', 'gpt-5.4-mini']);
  });
});

