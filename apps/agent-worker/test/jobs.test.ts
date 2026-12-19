import { describe, expect, it } from 'vitest';
import { createLogger, EVENTS, QUEUES } from '@crm/shared';
import { AnthropicProvider, OpenAIProvider } from '@crm/agent-core';
import { approve, FakeAgentApi, FakeAnthropic, FakeOpenAI, FakeEmbedder, finalResponse, jsonResponse, makeContext, msg, toolUseResponse } from '@crm/agent-core/testing';
import {
  AGENT_TURN_JOB,
  agentTurnJobId,
  ConversationBusyError,
  handleAgentTurn,
  handleMemoryExtract,
  handleMessageReceived,
  type ConversationLock,
  type JobDeps,
  handleOnboardingSubmitted,
} from '../src/jobs.js';
import { CachedTenantRuntimes } from '../src/runtime.js';
import { handleLearningScan, handleLearningMine, previousDay } from '../src/jobs.js';

class WorkerFakeApi extends FakeAgentApi {
  tenants = [{ tenantId: TENANT, timezone: 'America/Sao_Paulo', learning: { mode: 'manual' } }];
  created: unknown[] = [];
  async listLearningTenants() {
    return this.tenants;
  }
  async getLearningConversations() {
    return {
      items: [{ id: 'c1', outcome: 'scheduled' as const, hadHandoff: true, messages: [{ direction: 'inbound' as const, author: 'lead', text: 'Tem estacionamento?' }] }],
      positiveRate: 0.5,
    };
  }
  async similarBrainEntries() {
    return [];
  }
  async createBrainEntry(_t: string, input: unknown) {
    this.created.push(input);
    return { id: 'e1' };
  }
  async addBrainEntryEvidence() {
    return { evidenceCount: 1, status: 'proposed' };
  }
}

const TENANT = '11111111-1111-4111-8111-111111111111';
const CONVERSATION = '44444444-4444-4444-8444-444444444444';
const INBOUND_ID = '66666666-6666-4666-8666-666666666666';

function setup() {
  const ctx = makeContext({ messages: [msg(INBOUND_ID, 'inbound', 'Oi! Quanto custa o clareamento?', { waMessageId: 'WA.1:abc' })] });
  const api = new WorkerFakeApi(ctx);
  const client = new FakeAnthropic();
  const scheduled: { queue: string; name: string; data: unknown; opts: { jobId: string; delayMs?: number } }[] = [];
  const held = new Set<string>();
  const lock: ConversationLock = {
    async acquire(id) {
      if (held.has(id)) return null;
      held.add(id);
      return 'tok';
    },
    async release(id) {
      held.delete(id);
    },
  };
  const embedder = new FakeEmbedder(8);
  const runtimes = new CachedTenantRuntimes({ api, defaultProvider: 'anthropic', makeClient: () => new AnthropicProvider(client), makeEmbedder: () => embedder });
  const deps: JobDeps = {
    api,
    runtimes,
    scheduler: { schedule: async (queue, name, data, opts) => void scheduled.push({ queue, name, data, opts }) },
    lock,
    log: createLogger('test', { level: 'silent' }),
    now: () => new Date('2026-12-18T15:30:00Z'),
  };
  return { ctx, api, client, scheduled, held, deps, runtimes };
}

const received = {
  type: EVENTS.messageReceived,
  tenantId: TENANT,
  occurredAt: '2026-12-18T15:29:50.000Z',
  conversationId: CONVERSATION,
  contactId: '22222222-2222-4222-8222-222222222222',
  message: {
    instanceId: '55555555-5555-4555-8555-555555555555',
    messageId: 'WA.1:abc',
    fromPhone: '+5511999990000',
    timestamp: '2026-12-18T15:29:50.000Z',
    type: 'text',
    text: 'Oi! Quanto custa o clareamento?',
    raw: null,
  },
};

describe('agent-worker jobs (message.received -> turn -> replies enqueued)', () => {
  it('runs the whole flow with a fake Anthropic client and a fake API', async () => {
    const { api, client, scheduled, deps } = setup();
    api.knowledge = [{ id: 'k1', content: 'Clareamento: R$ 800 à vista.', similarity: 0.9 }];

    // 1. message.received -> debounced turn job with a BullMQ-safe deterministic id.
    await handleMessageReceived(deps, received);
    expect(scheduled[0]).toMatchObject({
      queue: QUEUES.agent,
      name: AGENT_TURN_JOB,
      data: { tenantId: TENANT, conversationId: CONVERSATION, waMessageId: 'WA.1:abc' },
      opts: { jobId: agentTurnJobId(TENANT, 'WA.1:abc'), delayMs: 8000 },
    });
    expect(scheduled[0]!.opts.jobId).not.toContain(':');

    // 2. The turn answers and the replies go to the API (which enqueues on outbound-<instanceId>).
    client
      .queueTurn(
        toolUseResponse([{ name: 'search_knowledge', input: { query: 'preço clareamento' } }]),
        finalResponse({ messages: ['Oi! Sou a Ana, assistente virtual da Clínica Sorriso.', 'O clareamento sai por R$ 800 à vista.'] }),
      )
      .queueFast(approve());
    const out = await handleAgentTurn(deps, scheduled[0]!.data);
    expect(out.status).toBe('replied');
    expect(api.sent).toHaveLength(1);
    expect(api.sent[0]!.messages).toHaveLength(2);
    expect(api.runs).toHaveLength(1);

    // 3. memory.extract follows, then extracts the lead memory.
    const mem = scheduled[1]!;
    expect(mem).toMatchObject({ queue: QUEUES.memory, name: EVENTS.memoryExtract, data: { upToMessageId: INBOUND_ID } });
    client.queueFast(jsonResponse({ memories: [{ key: 'main_need', value: 'clareamento', confidence: 0.9 }], qualifications: [] }));
    const memOut = await handleMemoryExtract(deps, mem.data);
    expect(memOut?.memoriesSaved).toBe(1);
    expect(api.memories[0]).toMatchObject({ key: 'main_need', value: 'clareamento' });
  });

  it('a retried turn job never sends twice', async () => {
    const { api, client, deps } = setup();
    client
      .queueTurn(finalResponse({ messages: ['Oi! Me conta mais?'] }), finalResponse({ messages: ['Oi! Me conta mais?'] }))
      .queueFast(approve(), approve());
    const job = { tenantId: TENANT, conversationId: CONVERSATION, waMessageId: 'WA.1:abc' };
    await handleAgentTurn(deps, job);
    await handleAgentTurn(deps, job);
    expect(api.sent).toHaveLength(1);
  });

  it('refuses to run two turns of the same conversation at once', async () => {
    const { held, deps } = setup();
    held.add(CONVERSATION);
    await expect(handleAgentTurn(deps, { tenantId: TENANT, conversationId: CONVERSATION, waMessageId: 'WA.1:abc' })).rejects.toBeInstanceOf(
      ConversationBusyError,
    );
  });

  it('ignores events without a conversation and rejects malformed payloads', async () => {
    const { scheduled, deps } = setup();
    const { conversationId: _drop, ...noConversation } = received;
    expect(await handleMessageReceived(deps, noConversation)).toEqual({ scheduled: false });
    await expect(handleMessageReceived(deps, { ...received, tenantId: 'x' })).rejects.toThrow();
    expect(scheduled).toHaveLength(0);
  });

  it('does not answer when the AI is off, and hands off when the spend cap is reached', async () => {
    const off = setup();
    off.api.settings = { aiEnabled: false, anthropic: {}, mcpServers: [] };
    const job = { tenantId: TENANT, conversationId: CONVERSATION, waMessageId: 'WA.1:abc' };
    expect(await handleAgentTurn(off.deps, job)).toMatchObject({ status: 'skipped', skipReason: 'ai_disabled' });
    expect(off.client.betaRequests).toHaveLength(0);
    expect(off.api.handoffs).toHaveLength(0);

    const cap = setup();
    cap.api.settings = { aiEnabled: true, anthropic: { monthlySpendLimitUsd: 10, monthSpendUsd: 10 }, mcpServers: [] };
    expect(await handleAgentTurn(cap.deps, job)).toMatchObject({ status: 'skipped', skipReason: 'spend_limit_reached' });
    expect(cap.client.betaRequests).toHaveLength(0);
    expect(cap.api.handoffs[0]).toMatchObject({ reason: 'other' });
  });

  it('uses the tenant models and effort', async () => {
    const { api, client, deps } = setup();
    api.settings = { aiEnabled: true, anthropic: { mainModel: 'claude-opus-5-5', effort: 'medium' }, mcpServers: [] };
    client.queueTurn(finalResponse({ messages: ['Oi! Me conta mais?'] })).queueFast(approve());
    await handleAgentTurn(deps, { tenantId: TENANT, conversationId: CONVERSATION, waMessageId: 'WA.1:abc' });
    expect(client.betaRequests[0]).toMatchObject({ model: 'claude-opus-5-5', output_config: { effort: 'medium' } });
  });

  it('processes onboarding.submitted even with the AI off', async () => {
    const { api, client, deps } = setup();
    api.settings = { aiEnabled: false, anthropic: {}, mcpServers: [] };
    api.submissions.set('77777777-7777-4777-8777-777777777777', {
      id: '77777777-7777-4777-8777-777777777777',
      tenantId: TENANT,
      version: 1,
      answers: { company: { name: 'Loja' }, persona: { name: 'Leo', tone: 'casual' } },
      processedAt: null,
    });
    client.queueFast(jsonResponse({ offer: 'Loja de roupas.', audience: 'Adultos.', tone: 'leve', businessHours: null }));
    const out = await handleOnboardingSubmitted(deps, {
      type: EVENTS.onboardingSubmitted,
      tenantId: TENANT,
      occurredAt: '2026-12-19T10:00:00.000Z',
      submissionId: '77777777-7777-4777-8777-777777777777',
      version: 1,
    });
    expect(out.status).toBe('applied');
    expect(api.applied).toHaveLength(1);
  });

  it('daily scan schedules one learning.mine per tenant for its previous day, and mining proposes entries', async () => {
    const { api, client, deps, scheduled } = setup();
    deps.now = () => new Date('2026-12-19T06:00:00Z');
    expect(previousDay(new Date('2026-12-19T02:00:00Z'), 'America/Sao_Paulo')).toBe('2026-12-17');
    await handleLearningScan(deps);
    const job = scheduled.find((j) => j.queue === QUEUES.learning)!;
    expect(job.opts.jobId).toBe(`learning-mine__${TENANT}__2026-12-18`);
    client.queueFast(
      jsonResponse({ entries: [{ type: 'gap', title: 'Estacionamento', content: 'Tem estacionamento?', conversationIds: ['c1'], risky: false }] }),
    );
    expect(await handleLearningMine(deps, job.data)).toMatchObject({ created: 1 });
    expect(api.created).toHaveLength(1);
  });

  it('a tenant on OpenAI gets the OpenAI provider and its models', async () => {
    const { api } = setup();
    api.settings = { aiEnabled: true, provider: 'openai', openai: { keySource: 'own', apiKey: 'sk-test', effort: 'medium' }, mcpServers: [] };
    const made: string[] = [];
    const runtimes = new CachedTenantRuntimes({
      api,
      defaultProvider: 'anthropic',
      makeClient: (p, key) => (made.push(`${p}:${key}`), new OpenAIProvider(new FakeOpenAI())),
      makeEmbedder: () => new FakeEmbedder(8),
    });
    const rt = await runtimes.get(TENANT);
    expect(rt.provider).toBe('openai');
    expect(rt.modelSettings).toMatchObject({ turnModel: 'gpt-5.5', fastModel: 'gpt-5.4-mini', turnEffort: 'medium' });
    expect(made).toEqual(['openai:sk-test']);
  });
});
