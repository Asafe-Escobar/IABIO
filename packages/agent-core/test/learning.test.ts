import { DEFAULT_LEARNING_SETTINGS } from '@crm/shared';
import { describe, expect, it } from 'vitest';
import {
  anonymize,
  hasPii,
  processLearning,
  shouldAutoApprove,
  type LearningApi,
  type LearningConversation,
  type SimilarEntry,
} from '../src/index.js';
import { FakeAnthropic, FakeEmbedder, jsonResponse } from '../src/testing/index.js';

const conv = (id: string, outcome: LearningConversation['outcome'], lines: [string, string][]): LearningConversation => ({
  id,
  outcome,
  hadHandoff: false,
  messages: lines.map(([who, text]) => ({
    direction: who === 'lead' ? ('inbound' as const) : ('outbound' as const),
    author: who === 'lead' ? 'lead' : who,
    text,
  })),
});

class FakeLearningApi implements LearningApi {
  similar: SimilarEntry[] = [];
  created: Parameters<LearningApi['createBrainEntry']>[1][] = [];
  evidence: { id: string; input: Parameters<LearningApi['addBrainEntryEvidence']>[2] }[] = [];
  constructor(private readonly day: { items: LearningConversation[]; positiveRate: number | null }) {}
  async getLearningConversations() {
    return this.day;
  }
  async similarBrainEntries() {
    return this.similar;
  }
  async createBrainEntry(_t: string, input: Parameters<LearningApi['createBrainEntry']>[1]) {
    this.created.push(input);
    return { id: `e${this.created.length}` };
  }
  async addBrainEntryEvidence(_t: string, id: string, input: Parameters<LearningApi['addBrainEntryEvidence']>[2]) {
    this.evidence.push({ id, input });
    return { evidenceCount: 1, status: input.approve ? 'approved' : 'proposed' };
  }
}

const day = {
  items: [
    conv('c1', 'scheduled', [
      ['lead', 'Oi, meu nome é Joana, meu tel é (11) 98888-7777. Tem estacionamento?'],
      ['human', 'Temos sim, gratuito no local.'],
    ]),
    conv('c2', 'lost', [['lead', 'Vocês atendem domingo?'], ['ai', 'Vou confirmar com o time.']]),
  ],
  positiveRate: 0.4,
};

describe('learning mining', () => {
  it('anonymizes conversations before Haiku and proposes entries as proposed', async () => {
    const client = new FakeAnthropic().queueFast(
      jsonResponse({
        entries: [
          { type: 'fact', title: 'Estacionamento', content: 'Pergunta: Tem estacionamento?\nResposta: Sim, gratuito no local.', conversationIds: ['c1'], risky: false },
          { type: 'gap', title: 'Atendimento aos domingos', content: 'Vocês atendem domingo?', conversationIds: ['c2', 'cX'], risky: false },
          { type: 'example', title: 'Bom atendimento', content: 'Lead: ...\nIA: ...', conversationIds: ['c2'], risky: false },
          { type: 'fact', title: 'Contato', content: 'Ligue 11 98888-7777', conversationIds: ['c1'], risky: false },
        ],
      }),
    );
    const api = new FakeLearningApi(day);
    const out = await processLearning({ client, api, embedder: new FakeEmbedder(8) }, { tenantId: 't', day: '2026-12-18' });

    const sent = JSON.stringify(client.requests[0]!.messages);
    expect(sent).not.toContain('98888');
    expect(sent).toContain('[humano]: Temos sim');
    expect(client.requests[0]!.model).toBe('claude-haiku-5-5');
    // Phone in content is anonymized; example from a lost conversation is dropped; unknown ids removed.
    expect(api.created.map((e) => e.type)).toEqual(['fact', 'gap', 'fact']);
    expect(api.created[1]!.evidence).toEqual({ conversationIds: ['c2'], conversations: 1, positive: 0 });
    expect(api.created.every((e) => !hasPii(e.content))).toBe(true);
    expect(out).toMatchObject({ conversations: 2, created: 3, reinforced: 0 });
  });

  it('a near-duplicate only adds evidence and auto-approves a strong playbook in auto mode', async () => {
    const client = new FakeAnthropic().queueFast(
      jsonResponse({
        entries: [{ type: 'playbook', title: 'Parcelamento', content: 'Quando o lead achar caro, explique o parcelamento.', conversationIds: ['c1'], risky: false }],
      }),
    );
    const api = new FakeLearningApi(day);
    api.similar = [{ id: 'p1', type: 'playbook', status: 'proposed', similarity: 0.95, evidence: { conversations: 4, positive: 3 } }];
    const out = await processLearning(
      { client, api, embedder: new FakeEmbedder(8) },
      { tenantId: 't', day: '2026-12-18', learning: { mode: 'auto' } },
    );
    expect(api.created).toHaveLength(0);
    expect(api.evidence[0]).toEqual({ id: 'p1', input: { conversationIds: ['c1'], counts: { conversations: 1, positive: 1 }, approve: true } });
    expect(out).toMatchObject({ reinforced: 1, autoApproved: 1 });
  });

  it('never auto-approves facts, gaps, risky or priced entries, or in manual mode', () => {
    const auto = { ...DEFAULT_LEARNING_SETTINGS, mode: 'auto' as const };
    const strong = { conversations: 10, positive: 9 };
    const ok = { type: 'playbook' as const, risky: false, content: 'Pergunte o melhor horário.' };
    expect(shouldAutoApprove(ok, strong, 0.4, auto)).toBe(true);
    expect(shouldAutoApprove(ok, strong, 0.4, DEFAULT_LEARNING_SETTINGS)).toBe(false);
    expect(shouldAutoApprove({ ...ok, type: 'fact' }, strong, 0.4, auto)).toBe(false);
    expect(shouldAutoApprove({ ...ok, type: 'gap' }, strong, 0.4, auto)).toBe(false);
    expect(shouldAutoApprove({ ...ok, risky: true }, strong, 0.4, auto)).toBe(false);
    expect(shouldAutoApprove({ ...ok, content: 'Ofereça por R$ 99.' }, strong, 0.4, auto)).toBe(false);
    expect(shouldAutoApprove(ok, { conversations: 4, positive: 4 }, 0.4, auto)).toBe(false);
    expect(shouldAutoApprove(ok, { conversations: 10, positive: 4 }, 0.4, auto)).toBe(false);
  });

  it('anonymize removes phones, e-mails and CPF', () => {
    expect(anonymize('ana@x.com, 123.456.789-09, +55 11 91234-5678')).toBe('[email], [documento], [telefone]');
  });
});
