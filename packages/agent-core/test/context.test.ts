import { describe, expect, it } from 'vitest';
import { buildTurnRequest, buildTurnSystemMessage, getPrompts, parseAgentProfile, TOOL_DEFINITIONS } from '../src/index.js';
import { makeContext, msg } from '../src/testing/index.js';

const prompts = getPrompts('v1');
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const DATE = /\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}\/\d{1,2}\/\d{2,4}\b|\b\d{1,2}:\d{2}\b(?! às)/;

function build(ctx = makeContext(), now = new Date('2026-12-18T15:30:00Z'), examples: { id: string; content: string; similarity: number }[] = []) {
  const profile = parseAgentProfile(ctx.tenant.profile);
  const req = buildTurnRequest({ ctx, profile, prompts, now, examples });
  if (!req) throw new Error('expected a request');
  return req;
}

describe('turn context (fixed order, cache-safe)', () => {
  it('orders tools, system A, system B, history, then the per-turn system message', () => {
    const req = build();
    expect(req.tools.map((t) => t.name)).toEqual(['handoff_to_human', 'score_lead', 'search_knowledge', 'update_lead']);
    expect(req.system).toHaveLength(2);
    expect(req.system[0]!.text).toContain('Regras que nunca mudam');
    expect(req.system[1]!.text).toContain('Playbook');
    expect(req.system.every((b) => b.cache_control?.type === 'ephemeral')).toBe(true);
    const last = req.messages.at(-1)!;
    expect(last.role).toBe('system');
    expect(req.messages.at(-2)!.role).toBe('user');
    expect(req.messages[0]!.role).toBe('user');
  });

  it('keeps tools and system blocks byte-identical when everything volatile changes', () => {
    const a = build(makeContext(), new Date('2026-12-18T15:30:00Z'));
    const b = build(
      makeContext({
        messages: [msg('x1', 'inbound', 'oi'), msg('x2', 'outbound', 'Olá!'), msg('x3', 'inbound', 'quero saber do implante')],
        conversation: { id: '99999999-9999-4999-8999-999999999999', aiTurns: 17, summary: 'Lead quer implante.' },
        opportunity: {
          id: '88888888-8888-4888-8888-888888888888',
          stage: 'QUALIFYING',
          score: 55,
          qualifications: [{ field: 'budget', value: 'até 5 mil', confidence: 0.9 }],
        },
        contact: { name: 'João', memories: [{ key: 'preferred_name', value: 'Jão', confidence: 0.9 }] },
        signals: { firstMessage: false, daysSinceLastInbound: 12, outsideBusinessHours: true },
      }),
      new Date('2027-03-01T02:05:00Z'),
      [{ id: 'e1', content: 'Lead: tem parcelamento?\nAna: tem sim!', similarity: 0.9 }],
    );
    expect(JSON.stringify(b.tools)).toBe(JSON.stringify(a.tools));
    expect(JSON.stringify(b.system)).toBe(JSON.stringify(a.system));
    expect(JSON.stringify(TOOL_DEFINITIONS)).toBe(JSON.stringify(a.tools));
  });

  it('puts no ids, dates or times in the cached blocks', () => {
    const ctx = makeContext({ messages: [msg('m1', 'inbound', 'oi')] });
    const req = build(ctx);
    const cached = JSON.stringify(req.tools) + req.system.map((s) => s.text).join('\n');
    expect(cached).not.toMatch(UUID);
    expect(req.system.map((s) => s.text).join('\n')).not.toMatch(DATE);
    for (const id of Object.values({ t: ctx.tenant.id, c: ctx.conversation.id, o: ctx.opportunity.id, k: ctx.contact.id })) {
      expect(cached).not.toContain(id);
    }
  });

  it('moves time, stage, score, memory, attribution, examples and signals into the per-turn message', () => {
    const ctx = makeContext({
      opportunity: { stage: 'QUALIFYING', score: 40, qualifications: [{ field: 'need', value: 'clareamento', confidence: 0.9 }] },
      contact: { memories: [{ key: 'preferred_name', value: 'Mari', confidence: 0.9 }] },
      signals: { firstMessage: true, outsideBusinessHours: true, daysSinceLastInbound: 30 },
    });
    const profile = parseAgentProfile(ctx.tenant.profile);
    const text = buildTurnSystemMessage({
      ctx,
      profile,
      prompts,
      now: new Date('2026-12-18T15:30:00Z'),
      examples: [{ id: 'e', content: 'Ana: Que bom que voltou!', similarity: 0.8 }],
    });
    expect(text).toContain('12:30'); // 15:30Z in São Paulo
    expect(text).toContain('QUALIFYING');
    expect(text).toContain('Score: 40');
    expect(text).toContain('preferred_name: Mari');
    expect(text).toContain('Clareamento em 1 sessão');
    expect(text).toContain('Ana: Que bom que voltou!');
    expect(text).toContain('fora do horário');
    expect(text).toContain('voltou depois de 30 dias');
    expect(text).toContain('Ainda falta saber: budget');
    expect(text).not.toContain('Ainda falta saber: need');
  });

  it('puts the summary first, marks human messages and caches the last lead message', () => {
    const ctx = makeContext({
      conversation: { summary: 'Lead quer clareamento.' },
      messages: [
        msg('a', 'outbound', 'Oi Maria, aqui é o Paulo.', { author: 'human' }),
        msg('b', 'inbound', 'oi Paulo'),
        msg('c', 'inbound', 'é áudio', { type: 'audio', text: 'quero marcar uma avaliação' }),
      ],
    });
    const req = build(ctx);
    const [first, second, , fourth] = req.messages;
    expect(JSON.stringify(first)).toContain('Lead quer clareamento.');
    expect(second!.role).toBe('assistant');
    expect(JSON.stringify(second)).toContain('[atendente humano]');
    expect(JSON.stringify(fourth)).toContain('[áudio, transcrição] quero marcar uma avaliação');
    const lastUser = req.messages.at(-2)!;
    const blocks = lastUser.content as { cache_control?: unknown }[];
    expect(blocks.at(-1)!.cache_control).toEqual({ type: 'ephemeral' });
  });

  it('returns null when the last message is not from the lead', () => {
    const ctx = makeContext({ messages: [msg('a', 'inbound', 'oi'), msg('b', 'outbound', 'Olá!')] });
    expect(buildTurnRequest({ ctx, profile: parseAgentProfile({}), prompts, now: new Date(), examples: [] })).toBeNull();
  });

  it('falls back to the template profile field by field', () => {
    const p = parseAgentProfile({ companyName: 'X', persona: { name: '' }, qualificationCriteria: 'bad' });
    expect(p.companyName).toBe('X');
    expect(p.persona.name).toBe('Ana');
    expect(p.qualificationCriteria.length).toBeGreaterThan(0);
  });
});

describe('tool definitions', () => {
  it('are strict, closed objects with every property required', () => {
    for (const t of TOOL_DEFINITIONS) {
      expect(t.strict).toBe(true);
      const schema = t.input_schema as { additionalProperties?: boolean; required?: string[]; properties?: Record<string, unknown> };
      expect(schema.additionalProperties).toBe(false);
      expect(new Set(schema.required)).toEqual(new Set(Object.keys(schema.properties ?? {})));
    }
  });
});

describe('segment limits and profile fields in block A', () => {
  it('clinic profiles carry the fixed clinic limits; other segments do not', () => {
    const clinic = prompts.systemBlockA(parseAgentProfile({ companyName: 'Clínica X', segment: 'clinic', persona: { name: 'Ana', tone: 'calma' } }));
    expect(clinic).toContain('Nunca dar diagnóstico');
    expect(clinic).toContain('Nunca indicar remédio, dose ou tratamento.');
    expect(clinic).toContain('pronto-socorro');
    const generic = prompts.systemBlockA(parseAgentProfile({ companyName: 'Loja Y', persona: { name: 'Ana', tone: 'calma' } }));
    expect(generic).not.toContain('Nunca dar diagnóstico');
  });

  it('renders address form, emoji policy, handoff topics and connected systems', () => {
    const a = prompts.systemBlockA(
      parseAgentProfile({
        companyName: 'X',
        persona: { name: 'Bia', tone: 'formal' },
        addressForm: 'senhor',
        emojiPolicy: 'none',
        handoffTopics: ['reclamação de cobrança'],
        conversationGoal: 'agendar avaliação gratuita',
      }),
      [{ name: 'Agenda da clínica', description: 'consultar horários livres' }],
    );
    expect(a).toContain('"o senhor"');
    expect(a).toContain('Não use emojis.');
    expect(a).toContain('reclamação de cobrança');
    expect(a).toContain('Objetivo da conversa: agendar avaliação gratuita');
    expect(a).toContain('Agenda da clínica: consultar horários livres');
  });
});
