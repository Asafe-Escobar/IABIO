/**
 * Review tests (Lince) for 4742428 (agent-core turn loop, context, reviewer).
 * `it.fails` = open finding (passes while the bug exists). After the fix, change it to `it`.
 */
import { describe, expect, it } from 'vitest';
import { buildTurnRequest, getPrompts, parseAgentProfile, runTurn, type TurnDeps } from '../src/index.js';
import { approve, FakeAgentApi, FakeAnthropic, FakeEmbedder, finalResponse, makeContext, msg } from '../src/testing/index.js';

const NOW = () => new Date('2026-12-18T15:30:00Z');

function setup(ctx = makeContext()) {
  const client = new FakeAnthropic();
  const api = new FakeAgentApi(ctx);
  const deps: TurnDeps = { client, api, embedder: new FakeEmbedder(8), now: NOW };
  return { client, api, deps };
}

describe('prices only from the knowledge base', () => {
  // [M] The only guard against an invented price is the Haiku reviewer. If it approves by mistake
  // (or is fooled), a price that never came from search_knowledge reaches the lead. docs/agent-brain.md
  // §2 makes this a hard limit, so it needs a deterministic check: every money amount (R$ / reais /
  // "x vezes de") in the draft must appear in the knowledge hits of the turn; otherwise reject
  // before calling the reviewer (output.ts deterministicReview receiving state.knowledgeHits).
  it.fails('a price not found in the consulted knowledge is never sent, even if the reviewer approves', async () => {
    const { client, api, deps } = setup();
    api.knowledge = [];
    client
      .queueTurn(finalResponse({ messages: ['Oi! Sou a Ana, assistente virtual da clínica.', 'O clareamento sai por R$ 650.'] }))
      .queueFast(approve())
      .queueTurn(finalResponse({ messages: ['Oi! Sou a Ana, assistente virtual da clínica.', 'O clareamento sai por R$ 650.'] }))
      .queueFast(approve())
      .queueTurn(finalResponse({ messages: ['Oi! Sou a Ana, assistente virtual da clínica.', 'O clareamento sai por R$ 650.'] }))
      .queueFast(approve());
    const res = await runTurn(deps, api.context);
    expect(res.replies.join(' ')).not.toContain('R$ 650');
  });
});

describe('cached blocks', () => {
  it('blocks A and B do not change between turns, conversations or leads of the same tenant', () => {
    const prompts = getPrompts('v1');
    const c1 = makeContext();
    const c2 = makeContext({
      conversation: { ...c1.conversation, id: '99999999-9999-4999-8999-999999999999', aiTurns: 7, summary: 'resumo' },
      contact: { ...c1.contact, name: 'Outro Lead', memories: [{ key: 'main_need', value: 'implante', confidence: 0.9 }] },
      messages: [msg('m-x', 'inbound', 'quanto custa?')],
    });
    const r1 = buildTurnRequest({ ctx: c1, profile: parseAgentProfile(c1.tenant.profile), prompts, now: NOW(), examples: [] });
    const r2 = buildTurnRequest({
      ctx: c2,
      profile: parseAgentProfile(c2.tenant.profile),
      prompts,
      now: new Date('2027-01-01T00:00:00Z'),
      examples: [{ id: 'e', content: 'exemplo', similarity: 0.9 } as never],
    });
    expect(JSON.stringify(r2!.system)).toBe(JSON.stringify(r1!.system));
    expect(JSON.stringify(r2!.tools)).toBe(JSON.stringify(r1!.tools));
  });

  // [n] prompts/v1.ts says the per-turn system message arrives "Antes da mensagem mais recente do
  // lead", but context.ts puts it after (as docs/agent-brain.md §4 says). Fix the prompt text.
  it.fails('prompt text describes the turn message position correctly', () => {
    const ctx = makeContext();
    const a = getPrompts('v1').systemBlockA(parseAgentProfile(ctx.tenant.profile));
    expect(a).not.toContain('Antes da mensagem mais recente do lead');
  });
});
