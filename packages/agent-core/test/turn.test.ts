import { describe, expect, it } from 'vitest';
import {
  HANDOFF_HOLDING_MESSAGE,
  MAX_TOOL_CALLS_PER_TURN,
  processTurn,
  replyDedupeKey,
  runTurn,
  type TurnDeps,
} from '../src/index.js';
import {
  approve,
  FakeAgentApi,
  FakeAnthropic,
  FakeEmbedder,
  finalResponse,
  makeContext,
  msg,
  reject,
  toolUseResponse,
} from '../src/testing/index.js';

const NOW = () => new Date('2026-12-18T15:30:00Z');

function setup(ctx = makeContext()) {
  const client = new FakeAnthropic();
  const api = new FakeAgentApi(ctx);
  const embedder = new FakeEmbedder(8);
  const deps: TurnDeps = { client, api, embedder, now: NOW };
  return { client, api, embedder, deps };
}

describe('runTurn', () => {
  it('searches knowledge, answers in bubbles and passes the reviewer', async () => {
    const { client, api, deps } = setup();
    api.knowledge = [{ id: 'k1', title: 'Preços', content: 'Clareamento: R$ 800 à vista.', similarity: 0.82 }];
    client
      .queueTurn(
        toolUseResponse([{ name: 'search_knowledge', input: { query: 'preço clareamento' } }], { thinking: 'preciso do preço' }),
        finalResponse({ messages: ['Oi Maria! Sou a Ana, assistente virtual da Clínica Sorriso.', 'O clareamento sai por R$ 800 à vista.'] }),
      )
      .queueFast(approve());

    const res = await runTurn(deps, api.context);

    expect(res.status).toBe('replied');
    expect(res.replies).toHaveLength(2);
    expect(res.reviewerVerdict).toBe('approved');
    expect(res.toolCalls).toEqual([expect.objectContaining({ name: 'search_knowledge', ok: true })]);
    expect(res.thinking).toContain('preciso do preço');
    expect(res.costUsd).toBeGreaterThan(0);

    // Request shape: Sonnet 5.5, adaptive summarized thinking, explicit effort, fallbacks, auto tool choice, structured output.
    const req = client.betaRequests[0]!;
    expect(req.model).toBe('claude-sonnet-5-5');
    expect(req.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(req.output_config?.effort).toBe('low');
    expect(req.output_config?.format?.type).toBe('json_schema');
    expect(req.betas).toEqual(['server-side-fallback-2026-07-01']);
    expect(req.fallbacks).toBe('default');
    expect(req.tool_choice).toEqual({ type: 'auto' });

    // Append-only: the second request starts with the first one, then assistant (thinking kept) + tool results.
    const second = client.betaRequests[1]!;
    expect(second.messages.slice(0, req.messages.length)).toEqual(req.messages);
    const assistant = second.messages[req.messages.length]!;
    expect(assistant.role).toBe('assistant');
    expect(JSON.stringify(assistant.content)).toContain('"type":"thinking"');
    const results = second.messages[req.messages.length + 1]!;
    expect(results.role).toBe('user');
    expect(JSON.stringify(results.content)).toContain('R$ 800');

    // Reviewer runs on Haiku and sees the knowledge consulted in the turn.
    expect(client.requests[0]!.model).toBe('claude-haiku-5-5');
    expect(JSON.stringify(client.requests[0]!.messages)).toContain('R$ 800');
  });

  it('returns all parallel tool results in a single user message', async () => {
    const { client, api, deps } = setup();
    client
      .queueTurn(
        toolUseResponse([
          { name: 'update_lead', input: { fields: [{ field: 'need', value: 'clareamento', confidence: 0.9 }] } },
          { name: 'score_lead', input: {} },
        ]),
        finalResponse({ messages: ['Show! Clareamento é com a gente mesmo.'] }),
      )
      .queueFast(approve());
    await runTurn(deps, api.context);
    const second = client.betaRequests[1]!;
    const toolMsg = second.messages.at(-1)!;
    expect(toolMsg.role).toBe('user');
    expect((toolMsg.content as { type: string }[]).map((b) => b.type)).toEqual(['tool_result', 'tool_result']);
    expect(api.qualifications).toEqual([{ field: 'need', value: 'clareamento', confidence: 0.9 }]);
    expect(api.scores).toEqual([27]); // need (weight 30) x confidence 0.9
  });

  it('retries with the reviewer reason and hands off after 2 retries', async () => {
    const { client, api, deps } = setup();
    client
      .queueTurn(
        finalResponse({ messages: ['Esse é o melhor tratamento do mercado.'] }),
        finalResponse({ messages: ['Garanto que o resultado fica perfeito.'] }),
        finalResponse({ messages: ['Resultado garantido, pode confiar.'] }),
      )
      .queueFast(reject('preço não está no conhecimento', 'unsupported_price_or_policy'), reject('ainda inventando preço'), reject('de novo'));

    const res = await runTurn(deps, api.context);

    expect(res.status).toBe('handoff');
    expect(res.attempts).toBe(3);
    expect(res.reviewerVerdict).toBe('rejected');
    expect(res.handoff?.reason).toBe('reviewer_rejected');
    expect(res.replies).toEqual([HANDOFF_HOLDING_MESSAGE]);
    // The retry carries the reason as an operator (system) message, appended after the rejected draft.
    const retry = client.betaRequests[1]!;
    const last = retry.messages.at(-1)!;
    expect(last.role).toBe('system');
    expect(JSON.stringify(last.content)).toContain('preço não está no conhecimento');
    expect(retry.messages.slice(0, client.betaRequests[0]!.messages.length)).toEqual(client.betaRequests[0]!.messages);
  });

  it('approves on the second attempt', async () => {
    const { client, api, deps } = setup();
    client
      .queueTurn(finalResponse({ messages: ['Como posso ajudar?'] }), finalResponse({ messages: ['Oi Maria! Me conta o que você procura?'] }))
      .queueFast(approve());
    const res = await runTurn(deps, api.context);
    expect(res.status).toBe('replied');
    expect(res.attempts).toBe(2);
    // The first draft was rejected by the deterministic check, without a reviewer call.
    expect(client.requests).toHaveLength(1);
  });

  it('rejects denying being an AI and links in the first reply', async () => {
    const { client, api, deps } = setup();
    client
      .queueTurn(
        finalResponse({ messages: ['Não sou robô não, sou da equipe!'] }),
        finalResponse({ messages: ['Dá uma olhada em https://exemplo.com.br'] }),
        finalResponse({ messages: ['Sou a Ana, assistente virtual. Me conta o que você procura?'] }),
      )
      .queueFast(approve());
    const res = await runTurn(deps, api.context);
    expect(res.status).toBe('replied');
    expect(res.attempts).toBe(3);
  });

  it('caps tool calls at 8 per turn', async () => {
    const { client, api, deps } = setup();
    api.knowledge = [{ id: 'k', content: 'x', similarity: 0.9 }];
    const calls = Array.from({ length: MAX_TOOL_CALLS_PER_TURN + 2 }, (_, i) => ({ name: 'search_knowledge', input: { query: `busca ${i}` } }));
    client.queueTurn(toolUseResponse(calls), finalResponse({ messages: ['Certo!'] })).queueFast(approve());
    const res = await runTurn(deps, api.context);
    expect(res.toolCalls).toHaveLength(MAX_TOOL_CALLS_PER_TURN);
    const results = client.betaRequests[1]!.messages.at(-1)!.content as { is_error?: boolean }[];
    expect(results).toHaveLength(MAX_TOOL_CALLS_PER_TURN + 2);
    expect(results.filter((r) => r.is_error)).toHaveLength(2);
  });

  it('hands off at 40 AI turns without calling the model', async () => {
    const { client, api, deps } = setup(makeContext({ conversation: { aiTurns: 40, summary: 'Quer implante.' } }));
    const res = await runTurn(deps, api.context);
    expect(res.status).toBe('handoff');
    expect(res.handoff?.reason).toBe('turn_limit_reached');
    expect(client.betaRequests).toHaveLength(0);
  });

  it('records the handoff tool and still replies', async () => {
    const { client, api, deps } = setup();
    client
      .queueTurn(
        toolUseResponse([{ name: 'handoff_to_human', input: { reason: 'lead_requested_human', summary: 'Maria quer falar com alguém.' } }]),
        finalResponse({ messages: ['Claro! Já chamo alguém do time pra falar com você.'] }),
      )
      .queueFast(approve());
    const res = await runTurn(deps, api.context);
    expect(res.status).toBe('handoff');
    expect(res.handoff).toEqual({ reason: 'lead_requested_human', summary: 'Maria quer falar com alguém.' });
    expect(api.handoffs).toHaveLength(0); // deferred: processTurn sends first, then hands off
  });

  it('hands off when the score reaches the threshold', async () => {
    const { client, api, deps } = setup(
      makeContext({
        opportunity: {
          qualifications: [
            { field: 'budget', value: '5 mil', confidence: 1 },
            { field: 'timeline', value: 'este mês', confidence: 1 },
          ],
        },
      }),
    );
    client
      .queueTurn(
        toolUseResponse([{ name: 'update_lead', input: { fields: [{ field: 'need', value: 'implante', confidence: 1 }] } }]),
        toolUseResponse([{ name: 'score_lead', input: {} }]),
        finalResponse({ messages: ['Perfeito, vou te passar pra nossa equipe agendar.'] }),
      )
      .queueFast(approve());
    const res = await runTurn(deps, api.context);
    expect(api.scores).toEqual([85]);
    expect(res.handoff?.reason).toBe('score_threshold');
  });

  it('hands off after two knowledge searches without a useful result', async () => {
    const { client, api, deps } = setup();
    api.knowledge = [{ id: 'k', content: 'irrelevante', similarity: 0.1 }];
    client
      .queueTurn(
        toolUseResponse([{ name: 'search_knowledge', input: { query: 'aceita convênio' } }]),
        toolUseResponse([{ name: 'search_knowledge', input: { query: 'plano odontológico' } }]),
        finalResponse({ messages: ['Vou confirmar isso com o time e já te falo.'] }),
      )
      .queueFast(approve());
    const res = await runTurn(deps, api.context);
    expect(res.handoff?.reason).toBe('knowledge_gap');
  });

  it('hands off on refusal and on output that does not match the schema', async () => {
    for (const bad of [finalResponse('', { stopReason: 'refusal' }), finalResponse('{"messages": []}')]) {
      const { client, api, deps } = setup();
      client.queueTurn(bad);
      const res = await runTurn(deps, api.context);
      expect(res.status).toBe('handoff');
      expect(res.handoff?.reason).toBe('other');
      expect(res.replies).toEqual([HANDOFF_HOLDING_MESSAGE]);
    }
  });

  it('uses tenant model settings', async () => {
    const { client, api, deps } = setup();
    client.queueTurn(finalResponse({ messages: ['Oi! Me conta mais?'] })).queueFast(approve());
    await runTurn({ ...deps, settings: { turnEffort: 'medium', fastModel: 'claude-haiku-5-5', refusalFallback: false } }, api.context);
    expect(client.betaRequests[0]!.output_config?.effort).toBe('medium');
    expect(client.betaRequests[0]!.fallbacks).toBeUndefined();
  });
});

describe('processTurn (message.received -> turn -> enqueued replies)', () => {
  it('sends replies through the API, records the run and asks for memory extraction', async () => {
    const { client, api, deps } = setup();
    client.queueTurn(finalResponse({ messages: ['Oi Maria! Sou a Ana, assistente virtual da Clínica Sorriso.', 'Me conta o que você procura?'] })).queueFast(approve());

    const out = await processTurn(deps, { tenantId: api.context.tenant.id, conversationId: api.context.conversation.id, waMessageId: 'wa_m1' });

    expect(out.status).toBe('replied');
    expect(api.sent).toEqual([
      {
        conversationId: api.context.conversation.id,
        messages: ['Oi Maria! Sou a Ana, assistente virtual da Clínica Sorriso.', 'Me conta o que você procura?'],
        dedupeKey: replyDedupeKey("wa_m1"),
        triggerMessageId: "m1",
      },
    ]);
    expect(api.runs).toHaveLength(1);
    expect(api.runs[0]).toMatchObject({ status: 'replied', promptVersion: 'v1', brainVersion: 1, agentProfileVersion: 1, reviewerVerdict: 'approved', triggerMessageId: 'm1' });
    expect(api.runs[0]!.inputTokens).toBeGreaterThan(0);
    expect(out.memory).toEqual({ contactId: api.context.contact.id, opportunityId: api.context.opportunity!.id, upToMessageId: 'm1' });
  });

  it('skips when a newer lead message arrived (debounce)', async () => {
    const ctx = makeContext({ messages: [msg('m1', 'inbound', 'oi'), msg('m2', 'inbound', 'tudo bem?')] });
    const { client, api, deps } = setup(ctx);
    const out = await processTurn(deps, { tenantId: ctx.tenant.id, conversationId: ctx.conversation.id, waMessageId: 'wa_m1' });
    expect(out).toMatchObject({ status: 'skipped' });
    expect(client.betaRequests).toHaveLength(0);
    expect(api.sent).toHaveLength(0);
  });

  it('skips when the conversation is with a human', async () => {
    const { client, deps, api } = setup(makeContext({ conversation: { status: 'human' } }));
    const out = await processTurn(deps, { tenantId: api.context.tenant.id, conversationId: api.context.conversation.id, waMessageId: 'wa_m1' });
    expect(out.status).toBe('skipped');
    expect(client.betaRequests).toHaveLength(0);
  });

  it('sends the reply before creating the handoff', async () => {
    const { client, api, deps } = setup();
    client
      .queueTurn(
        toolUseResponse([{ name: 'handoff_to_human', input: { reason: 'complaint_or_sensitive', summary: 'Reclamação.' } }]),
        finalResponse({ messages: ['Poxa, sinto muito. Já chamo alguém do time.'] }),
      )
      .queueFast(approve());
    const out = await processTurn(deps, { tenantId: api.context.tenant.id, conversationId: api.context.conversation.id, waMessageId: 'wa_m1' });
    expect(out.status).toBe('handoff');
    expect(api.sent).toHaveLength(1);
    expect(api.handoffs).toEqual([
      { opportunityId: api.context.opportunity!.id, conversationId: api.context.conversation.id, reason: 'complaint_or_sensitive', summary: 'Reclamação.' },
    ]);
    expect(api.runs[0]!.status).toBe('handoff');
  });

  it('records a skipped run when the API answers 409 (handoff during the turn)', async () => {
    const { client, api, deps } = setup();
    client.queueTurn(finalResponse({ messages: ['Oi! Me conta mais?'] })).queueFast(approve());
    const realGet = api.getContext.bind(api);
    api.getContext = async () => {
      const ctx = await realGet();
      api.context = { ...ctx, conversation: { ...ctx.conversation, status: 'human' } };
      return ctx;
    };
    const out = await processTurn(deps, { tenantId: api.context.tenant.id, conversationId: api.context.conversation.id, waMessageId: 'wa_m1' });
    expect(out.status).toBe('skipped');
    expect(api.runs[0]!.status).toBe('skipped');
  });
});
