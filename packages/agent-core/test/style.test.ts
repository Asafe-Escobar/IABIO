import { DEFAULT_LEARNING_SETTINGS } from '@crm/shared';
import { describe, expect, it } from 'vitest';
import {
  buildTurnRequest,
  getPrompts,
  humanReplyPairs,
  OpenAIProvider,
  isStyleSafe,
  parseAgentProfile,
  sanitizeStyleText,
  updateStyleFromDay,
  type LearningConversation,
  type StyleApi,
} from '../src/index.js';
import { FakeOpenAI, makeContext, oaJson } from '../src/testing/index.js';

const lead = (text: string) => ({ direction: 'inbound' as const, author: 'lead', text });
const human = (text: string) => ({ direction: 'outbound' as const, author: 'human', text });
const ai = (text: string) => ({ direction: 'outbound' as const, author: 'ai', text });

const conv = (id: string, messages: LearningConversation['messages']): LearningConversation => ({ id, outcome: 'scheduled', hadHandoff: true, messages });

const day: LearningConversation[] = [
  conv('c1', [lead('oi, quanto custa?'), ai('Vou chamar alguém do time.'), lead('ok'), human('Oii! Tudo bem? 😊 Sai por R$ 800, parcelo em 10x'), lead('caro'), human('Entendo! Dá pra parcelar sem juros, quer que eu veja um horário?')]),
  conv('c2', [lead('bom dia, meu cel é 11 98888-7777'), human('Bom diaa! Já te chamo por aqui mesmo 😉'), lead('tem sábado?'), human('Tem sim! Sábado de manhã, quer reservar?')]),
  conv('c4', [lead('oi'), human('Oii, tudo certo?'), lead('tô com dor de dente'), human('Poxa, sinto muito! Vamos ver um horário pra avaliação?')]),
  conv('c3', [lead('vou pensar'), human('Claro, sem pressa! Qualquer dúvida me chama 💬'), lead('obrigada'), human('Imagina! Até mais 🙂')]),
];

class FakeStyleApi implements StyleApi {
  saved: Parameters<StyleApi['saveStyleProfile']>[1][] = [];
  async getStyleProfile() {
    return { active: { id: 's1', version: 1, summary: 'Seja próxima.', examples: [{ lead: 'oi', reply: 'Oii! Tudo bem?' }] }, proposed: null };
  }
  async saveStyleProfile(_t: string, input: Parameters<StyleApi['saveStyleProfile']>[1]) {
    this.saved.push(input);
    return { id: 's2', version: 2, status: input.activate ? 'active' : 'proposed' };
  }
}

const styleOut = (indexes: number[]) =>
  oaJson({
    summary: 'Escreva curto e caloroso. Use emojis leves. Em objeção, acolha e ofereça um próximo passo.',
    traits: { tone: 'caloroso', length: 'curto', emojis: 'poucos', greetings: 'Oii!', objections: 'acolhe e propõe horário', price: 'fala de parcelamento' },
    exampleIndexes: indexes,
  });

describe('attendant style profile', () => {
  it('pairs each human reply with the lead messages before it, anonymized, ignoring AI replies', () => {
    const pairs = humanReplyPairs(day);
    // Pairs with amounts, contact or health data never reach the model.
    expect(pairs).toHaveLength(5);
    expect(pairs.some((p) => /dor/.test(p.lead))).toBe(false);
    expect(pairs[0]).toEqual({ lead: 'caro', reply: 'Entendo! Dá pra parcelar sem juros, quer que eu veja um horário?', conversationId: 'c1' });
    expect(pairs[1]!.lead).toBe('tem sábado?');
  });

  it('proposes in manual mode, activates in auto mode, examples are verbatim and never carry prices', async () => {
    const api = new FakeStyleApi();
    const oa = new FakeOpenAI().queue_(styleOut([0, 1, 99, 1]), styleOut([2]));
    const ai_ = new OpenAIProvider(oa);
    const manual = await updateStyleFromDay({ client: ai_, api, model: 'gpt-5.4-mini' }, { tenantId: 't', conversations: day, settings: DEFAULT_LEARNING_SETTINGS });
    expect(manual).toMatchObject({ status: 'saved', styleStatus: 'proposed' });
    const saved = api.saved[0]!;
    expect(saved.activate).toBe(false);
    // Pool = current example (0) + fresh pairs without amounts; 99 is out of range.
    expect(saved.examples).toEqual([
      { lead: 'oi', reply: 'Oii! Tudo bem?' },
      { lead: 'caro', reply: 'Entendo! Dá pra parcelar sem juros, quer que eu veja um horário?' },
    ]);
    expect(saved.sourceConversationIds).toEqual(['c1', 'c2', 'c4', 'c3']);
    expect(JSON.stringify(oa.requests[0])).not.toContain('98888');
    expect(JSON.stringify(oa.requests[0])).not.toContain('R$ 800');

    await updateStyleFromDay({ client: ai_, api, model: 'gpt-5.4-mini' }, { tenantId: 't', conversations: day, settings: { ...DEFAULT_LEARNING_SETTINGS, mode: 'auto' } });
    expect(api.saved[1]!.activate).toBe(true);
  });

  it('skips quiet days and summaries with amounts', async () => {
    const api = new FakeStyleApi();
    const few = await updateStyleFromDay({ client: new OpenAIProvider(new FakeOpenAI()), api, model: 'm' }, { tenantId: 't', conversations: [day[2]!], settings: DEFAULT_LEARNING_SETTINGS });
    expect(few.status).toBe('not_enough_replies');
    const oa = new FakeOpenAI().queue_(oaJson({ summary: 'Diga que custa R$ 800.', traits: { tone: '', length: '', emojis: '', greetings: '', objections: '', price: '' }, exampleIndexes: [] }));
    const sanitized = await updateStyleFromDay({ client: new OpenAIProvider(oa), api, model: 'm' }, { tenantId: 't', conversations: day, settings: DEFAULT_LEARNING_SETTINGS });
    expect(sanitized.status).toBe('unusable');
    const oa2 = new FakeOpenAI().queue_(oaJson({ summary: 'Seja leve.', traits: { tone: '', length: '', emojis: '', greetings: '', objections: '', price: 'avaliação por R$ 99' }, exampleIndexes: [] }));
    await updateStyleFromDay({ client: new OpenAIProvider(oa2), api, model: 'm' }, { tenantId: 't', conversations: day, settings: DEFAULT_LEARNING_SETTINGS });
    // Only the unsafe trait is cleared; the profile is kept.
    expect(api.saved.at(-1)!.traits.price).toBe('');
    expect(api.saved.at(-1)!.summary).toBe('Seja leve.');
  });

  it('sanitizes the summary: no numbers, amounts, contact or patient data', () => {
    expect(sanitizeStyleText('Escreva curto. Diga que a avaliação custa R$ 99. Atenda em 2 dias. Pergunte o diagnóstico. Use emojis leves!')).toBe(
      'Escreva curto. Use emojis leves!',
    );
    expect(isStyleSafe('Tem dor de dente?')).toBe(false);
  });

  it('the active style enters cached block B as data, with few-shot examples', () => {
    const ctx = makeContext();
    ctx.style = { summary: 'Escreva curto e caloroso.', examples: [{ lead: 'caro', reply: 'Entendo! Dá pra parcelar.' }] };
    const req = buildTurnRequest({ ctx, profile: parseAgentProfile(ctx.tenant.profile), prompts: getPrompts('v1'), now: new Date(), examples: [] })!;
    const blockB = req.system[1]!.text;
    expect(blockB).toContain('Escreva curto e caloroso.');
    expect(blockB).toContain('<exemplo_de_estilo>\nLead: caro\nAtendente: Entendo! Dá pra parcelar.\n</exemplo_de_estilo>');
    expect(blockB).toContain('nunca copie deles preço');
  });
});
