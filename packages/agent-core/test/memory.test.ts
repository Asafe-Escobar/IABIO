import { describe, expect, it } from 'vitest';
import { computeScore, deterministicReview, messagesToSummarize, parseAgentProfile, processMemory, reviewDraft, getPrompts } from '../src/index.js';
import { FakeAgentApi, FakeAnthropic, FakeEmbedder, jsonResponse, makeContext, msg } from '../src/testing/index.js';

describe('processMemory (extractor + summarizer)', () => {
  it('stores new lead facts and qualifications, dropping sensitive or low-confidence ones', async () => {
    const ctx = makeContext({
      messages: [msg('m1', 'inbound', 'Oi, me chama de Mari. Quero clareamento, meu cel é 11 99999-8888')],
      contact: { memories: [{ key: 'city', value: 'Campinas', confidence: 0.9 }] },
    });
    const api = new FakeAgentApi(ctx);
    const client = new FakeAnthropic().queueFast(
      jsonResponse({
        memories: [
          { key: 'preferred_name', value: 'Mari', confidence: 0.95 },
          { key: 'phone', value: '11 99999-8888', confidence: 0.9 },
          { key: 'city', value: 'Campinas', confidence: 0.9 },
          { key: 'mood', value: 'animada', confidence: 0.3 },
          { key: 'Bad Key', value: 'x', confidence: 0.9 },
        ],
        qualifications: [
          { field: 'need', value: 'clareamento', confidence: 0.9 },
          { field: 'not_a_criterion', value: 'x', confidence: 0.9 },
        ],
      }),
    );

    const out = await processMemory({ client, api }, { tenantId: ctx.tenant.id, conversationId: ctx.conversation.id, contactId: ctx.contact.id });

    expect(api.memories).toEqual([{ key: 'preferred_name', value: 'Mari', confidence: 0.95, sourceMessageId: 'm1' }]);
    expect(api.qualifications).toEqual([{ field: 'need', value: 'clareamento', confidence: 0.9 }]);
    expect(out.summarized).toBe(false);
    expect(client.requests[0]!.model).toBe('claude-haiku-5-5');
    expect(client.requests[0]!.output_config?.format?.type).toBe('json_schema');
    expect(client.requests[0]!).not.toHaveProperty('fallbacks');
  });

  it('folds messages older than the last 20 into the summary', async () => {
    const all = Array.from({ length: 35 }, (_, i) => msg(`m${i}`, i % 2 ? 'outbound' : 'inbound', `mensagem ${i}`));
    const ctx = makeContext({ messages: all.slice(-20), conversation: { unsummarizedCount: 35, summary: 'Resumo antigo.' } });
    const api = new FakeAgentApi(ctx);
    api.allMessages = all;
    const client = new FakeAnthropic().queueFast(jsonResponse({ memories: [], qualifications: [] }), jsonResponse({ summary: 'Resumo novo.' }));

    const out = await processMemory({ client, api }, { tenantId: ctx.tenant.id, conversationId: ctx.conversation.id, contactId: ctx.contact.id });

    expect(out.summarized).toBe(true);
    expect(api.summaries).toEqual([{ summary: 'Resumo novo.', untilId: 'm14' }]);
    const body = JSON.stringify(client.requests[1]!.messages);
    expect(body).toContain('Resumo antigo.');
    expect(body).toContain('mensagem 14');
    expect(body).not.toContain('mensagem 15');
  });

  it('only summarizes past the slack window', () => {
    expect(messagesToSummarize(Array.from({ length: 30 }, (_, i) => msg(`m${i}`, 'inbound', 'x')))).toEqual([]);
    expect(messagesToSummarize(Array.from({ length: 31 }, (_, i) => msg(`m${i}`, 'inbound', 'x')))).toHaveLength(11);
  });
});

describe('reviewer and checks', () => {
  it('parses the structured verdict', async () => {
    const client = new FakeAnthropic().queueFast(jsonResponse({ approved: false, category: 'tone', reason: 'textão' }));
    const res = await reviewDraft(client, getPrompts('v1'), {
      model: 'claude-haiku-5-5',
      draft: { messages: ['oi'] },
      knowledge: [],
      recentAiMessages: [],
      leadMessages: ['oi'],
      firstReply: true,
    });
    expect(res).toMatchObject({ approved: false, category: 'tone', reason: 'textão' });
  });

  it('rejects markdown, robotic phrases and repeated openings', () => {
    const opts = { firstReply: false, recentAiMessages: ['Que legal saber disso, Maria! Vamos lá.'] };
    expect(deterministicReview({ messages: ['**Preço**: consulte'] }, opts)).toMatch(/negrito/);
    expect(deterministicReview({ messages: ['- item 1\n- item 2'] }, opts)).toMatch(/listas/);
    expect(deterministicReview({ messages: ['Fico à disposição!'] }, opts)).toMatch(/robóticas/);
    expect(deterministicReview({ messages: ['Que legal saber disso, Maria! E o prazo?'] }, opts)).toMatch(/abertura/);
    expect(deterministicReview({ messages: ['Boa! E pra quando você precisa?'] }, opts)).toBeNull();
    expect(deterministicReview({ messages: ['Olha o site: clinica.com.br'] }, { ...opts, firstReply: true })).toMatch(/links/);
    expect(deterministicReview({ messages: ['Olha o site: clinica.com.br'] }, opts)).toBeNull();
  });

  it('computes the weighted score', () => {
    const p = parseAgentProfile({});
    expect(computeScore(p.qualificationCriteria, new Map())).toBe(0);
    expect(computeScore(p.qualificationCriteria, new Map([['budget', { confidence: 1 }], ['need', { confidence: 0.5 }]]))).toBe(45);
  });

  it('fake embedder is deterministic and normalized', async () => {
    const e = new FakeEmbedder(16);
    const [a] = await e.embed(['oi'], 'query');
    const [b] = await e.embed(['oi'], 'query');
    expect(a).toEqual(b);
    expect(Math.hypot(...a!)).toBeCloseTo(1, 6);
  });
});

describe('price guard', () => {
  it('normalizes amounts', async () => {
    const { normalizeAmount, moneyAmounts } = await import('../src/output.js');
    expect(normalizeAmount('1.500,00')).toBe('1500');
    expect(normalizeAmount('R$ 5 mil')).toBe('5000');
    expect(moneyAmounts('Sai por R$ 800 ou 10x de R$ 80, com 5% de desconto')).toEqual(['800', '10', '80', '5']);
  });

  it('accepts amounts that came from the knowledge or from the lead, rejects the rest', () => {
    const base = { firstReply: false, recentAiMessages: [] as string[] };
    const k = [{ content: 'Clareamento: R$ 800,00 à vista ou 10x de R$ 80.' }];
    expect(deterministicReview({ messages: ['Sai por R$ 800 à vista ou 10x de R$ 80.'] }, { ...base, knowledge: k })).toBeNull();
    expect(deterministicReview({ messages: ['Sai por R$ 650.'] }, { ...base, knowledge: k })).toMatch(/650/);
    expect(deterministicReview({ messages: ['Com 10% de desconto!'] }, { ...base, knowledge: k })).toMatch(/10/);
    // A value the lead proposed is not a source.
    expect(deterministicReview({ messages: ['Fazemos por 100 reais sim.'] }, { ...base, knowledge: k })).toMatch(/100/);
    // A number that is not a price (street number) does not vouch for a price.
    expect(deterministicReview({ messages: ['Sai por R$ 650.'] }, { ...base, knowledge: [{ content: 'Endereço: Rua 650, Centro' }] })).toMatch(/650/);
    expect(deterministicReview({ messages: ['Sai por R$ 650.'] }, { ...base, knowledge: [{ content: 'Preço da avaliação: 650' }] })).toBeNull();
  });
});
