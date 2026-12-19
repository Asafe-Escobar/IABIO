import { describe, expect, it } from 'vitest';
import { criterionKey, getPrompts, mapOnboardingAnswers, processOnboarding, type OnboardingSubmission } from '../src/index.js';
import { FakeAgentApi, FakeAnthropic, FakeEmbedder, jsonResponse } from '../src/testing/index.js';

const clinicAnswers = {
  company: {
    name: 'Clínica Sorriso',
    segment: 'clinic',
    city: 'Campinas',
    address: 'Av. Brasil, 100',
    businessHours: 'seg a sex das 8h às 18h',
    timezone: 'America/Sao_Paulo',
  },
  offer: {
    items: [
      { name: 'Clareamento', description: 'Clareamento a laser', duration: '1h', price: 'R$ 800', priceDisclosure: 'yes' },
      { name: 'Implante', description: 'Implante unitário', price: 'R$ 3.000 a R$ 5.000', priceDisclosure: 'range_only' },
      { name: 'Ortodontia', price: 'R$ 250/mês', priceDisclosure: 'no' },
    ],
    paymentMethods: ['Pix', 'cartão em até 10x'],
  },
  ideal_customer: {
    profile: 'Adultos de 25 a 55 anos na região',
    criteria: [
      { label: 'Orçamento', weight: 40, required: true },
      { label: 'Urgência' },
      { label: 'Região', description: 'mora em Campinas ou perto' },
    ],
    disqualifiers: ['mora em outro estado'],
    handoffMinScore: 65,
  },
  service: { goal: 'schedule_evaluation', goalDetails: 'avaliação de 30 min', leadReceivers: ['recepção'], afterHours: 'Dizer que retornamos às 8h' },
  persona: { name: 'Bia', tone: 'casual', addressForm: 'voce', emojis: 'none', sampleLines: ['Oi! Tudo bem?', 'Claro, te explico', 'Bora marcar?'] },
  rules: { neverSay: ['garantia de resultado'], handoffTopics: ['reclamação'], cancellationPolicy: 'Cancelamento com 24h de antecedência.' },
  faq: {
    questions: [{ question: 'Tem estacionamento?', answer: 'Sim, gratuito no local.' }],
    objections: [{ objection: 'Está caro', response: 'Explique o parcelamento e o que está incluso.' }],
    differentiators: ['Atendimento aos sábados'],
    competitors: ['Clínica Z'],
  },
  clinic: {
    kind: 'dental',
    professionals: [{ name: 'Dra. Ana', specialty: 'Implantodontia', registry: 'CRO 123' }],
    insurances: ['Amil Dental'],
    privatePay: true,
    procedures: [{ name: 'Clareamento', preparation: 'Evitar café 48h antes' }],
    evaluation: 'free',
  },
};

describe('onboarding form -> profile and knowledge', () => {
  it('maps the form into a clinic profile with the manager settings', () => {
    const brain = mapOnboardingAnswers(clinicAnswers);
    const p = brain.profile;
    expect(p.companyName).toBe('Clínica Sorriso');
    expect(p.segment).toBe('clinic');
    expect(p.persona).toMatchObject({ name: 'Bia', speechExamples: ['Oi! Tudo bem?', 'Claro, te explico', 'Bora marcar?'] });
    expect(p.emojiPolicy).toBe('none');
    expect(p.conversationGoal).toBe('agendar uma avaliação. avaliação de 30 min');
    expect(p.qualificationCriteria).toEqual([
      { field: 'orcamento', label: 'Orçamento', weight: 40, required: true },
      { field: 'urgencia', label: 'Urgência', weight: 30 },
      { field: 'regiao', label: 'Região', weight: 30, description: 'mora em Campinas ou perto' },
    ]);
    expect(brain.handoffThreshold).toBe(65);
    expect(brain.timezone).toBe('America/Sao_Paulo');
    // Clinic limits reach block A.
    expect(getPrompts('v1').systemBlockA(p)).toContain('Nunca dar diagnóstico');
  });

  it("keeps the manager's words in facts and follows the price disclosure per service", () => {
    const { facts, playbook } = mapOnboardingAnswers(clinicAnswers);
    const byTitle = new Map(facts.map((f) => [f.title, f.content]));
    expect(byTitle.get('Serviço: Clareamento')).toContain('Preço: R$ 800');
    expect(byTitle.get('Serviço: Implante')).toContain('Faixa de preço: R$ 3.000 a R$ 5.000. Informe só a faixa');
    expect(byTitle.get('Serviço: Ortodontia')).toContain('não deve ser informado');
    expect(byTitle.get('Serviço: Ortodontia')).not.toContain('250');
    expect(byTitle.get('Tem estacionamento?')).toContain('Sim, gratuito no local.');
    expect(byTitle.get('Convênios e particular')).toContain('Amil Dental');
    expect(byTitle.get('Avaliação')).toBe('A avaliação é gratuita.');
    expect(byTitle.get('Procedimento: Clareamento')).toContain('Evitar café 48h antes');
    expect(byTitle.get('Política de cancelamento e reembolso')).toBe('Cancelamento com 24h de antecedência.');
    expect(playbook.map((p) => p.title)).toEqual(['Objeção: Está caro', 'Concorrentes']);
  });

  it('falls back to the template criteria and generic segment on a minimal form', () => {
    const brain = mapOnboardingAnswers({ company: { name: 'Loja', segment: 'nope', timezone: 'Mars/Base' }, persona: { name: 'Leo', tone: 'formal' } });
    expect(brain.profile.segment).toBe('generic');
    expect(brain.profile.qualificationCriteria.map((c) => c.field)).toEqual(['budget', 'timeline', 'need', 'decision_maker']);
    expect(brain.profile.persona.tone).toBe('formal e cordial');
    expect(brain.timezone).toBeUndefined();
  });

  it('criterion keys are snake_case and start with a letter', () => {
    expect(criterionKey('Orçamento disponível')).toBe('orcamento_disponivel');
    expect(criterionKey('3 meses')).toBe('c_3_meses');
  });
});

describe('processOnboarding', () => {
  const submission: OnboardingSubmission = { id: 'sub1', tenantId: 't', version: 2, answers: clinicAnswers, submittedBy: 'u1', processedAt: null };

  it('summarizes with Haiku (form as data), embeds and applies the new profile', async () => {
    const api = new FakeAgentApi();
    api.submissions.set('sub1', submission);
    const client = new FakeAnthropic().queueFast(
      jsonResponse({
        offer: 'Clínica odontológica com clareamento, implantes e ortodontia.',
        audience: 'Adultos da região de Campinas.',
        tone: 'próxima, leve e objetiva',
        businessHours: { start: '08:00', end: '18:00', weekdays: [5, 1, 2, 3, 4] },
      }),
    );
    const embedder = new FakeEmbedder(8);
    const out = await processOnboarding({ client, api, embedder }, { tenantId: 't', submissionId: 'sub1' });

    expect(out.status).toBe('applied');
    const applied = api.applied[0]!.input;
    expect(applied.profile).toMatchObject({
      offer: 'Clínica odontológica com clareamento, implantes e ortodontia.',
      persona: { tone: 'próxima, leve e objetiva' },
      businessHours: { start: '08:00', end: '18:00', weekdays: [1, 2, 3, 4, 5] },
    });
    expect(applied.facts.length).toBeGreaterThan(5);
    expect(applied.facts.every((f) => f.embedding.length === 8)).toBe(true);
    expect(embedder.calls[0]!.length).toBe(applied.facts.length + applied.playbook.length);
    const req = client.requests[0]!;
    expect(req.model).toBe('claude-haiku-5-5');
    expect(JSON.stringify(req.messages)).toContain('<respostas_do_formulario>');
    // Prices never go to the model that writes the summaries.
    expect(JSON.stringify(req.messages)).not.toContain('R$ 800');

    // Re-delivery of the event does nothing.
    const again = await processOnboarding({ client, api, embedder }, { tenantId: 't', submissionId: 'sub1' });
    expect(again.status).toBe('already_processed');
    expect(api.applied).toHaveLength(1);
  });

  it('uses the deterministic profile when the summary is unusable', async () => {
    const api = new FakeAgentApi();
    api.submissions.set('sub1', submission);
    const client = new FakeAnthropic().queueFast(jsonResponse({ nope: true }));
    await processOnboarding({ client, api, embedder: new FakeEmbedder(8) }, { tenantId: 't', submissionId: 'sub1' });
    expect(api.applied[0]!.input.profile).toMatchObject({ offer: 'Clareamento, Implante, Ortodontia', audience: 'Adultos de 25 a 55 anos na região' });
  });
});
