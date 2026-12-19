import { describe, expect, it } from 'vitest';
import {
  BUSINESS_SEGMENTS,
  COMMON_SECTIONS,
  ONBOARDING_FORM_VERSION,
  SEGMENT_GUARDRAILS,
  answeredSegment,
  getOnboardingForm,
  missingRequiredAnswers,
  onboardingAnswersSchema,
  onboardingProgress,
  type OnboardingAnswers,
} from '../src/onboarding.js';

const common: OnboardingAnswers = {
  company: { name: 'Clínica Sorriso', segment: 'clinic', city: 'Curitiba', businessHours: 'Seg a sex 8h–18h' },
  offer: { items: [{ name: 'Limpeza', priceDisclosure: 'range_only', price: 'R$ 150–250' }] },
  ideal_customer: { profile: 'Adultos da região', criteria: [{ label: 'Região', weight: 40 }] },
  service: { goal: 'schedule_evaluation', leadReceivers: ['Recepção'], afterHours: 'Avisar que retornamos às 8h' },
  persona: { name: 'Ana', tone: 'casual', addressForm: 'voce', sampleLines: ['Oi!', 'Claro, te ajudo', 'Perfeito'] },
  rules: { neverSay: ['Garantia de resultado'] },
};
const clinic = { kind: 'dental', professionals: [{ name: 'Dra. Lia', specialty: 'Ortodontia' }], evaluation: 'free' };

describe('onboarding form definition', () => {
  it('has the 8 common sections and a block per segment (generic has none)', () => {
    expect(COMMON_SECTIONS.map((s) => s.key)).toEqual([
      'company', 'offer', 'ideal_customer', 'service', 'persona', 'rules', 'faq', 'materials',
    ]);
    for (const seg of BUSINESS_SEGMENTS) {
      const def = getOnboardingForm(seg);
      expect(def.version).toBe(ONBOARDING_FORM_VERSION);
      expect(def.sections.length).toBe(COMMON_SECTIONS.length + (seg === 'generic' ? 0 : 1));
    }
  });

  it('section and field keys are unique', () => {
    for (const seg of BUSINESS_SEGMENTS) {
      const def = getOnboardingForm(seg);
      const keys = def.sections.map((s) => s.key);
      expect(new Set(keys).size).toBe(keys.length);
      for (const s of def.sections) {
        const f = s.fields.map((x) => x.key);
        expect(new Set(f).size, s.key).toBe(f.length);
      }
    }
  });

  it('clinic carries fixed guardrails (diagnosis, medication, results, emergency, LGPD)', () => {
    expect(SEGMENT_GUARDRAILS.clinic.join(' ')).toMatch(/diagnóstico/);
    expect(SEGMENT_GUARDRAILS.clinic.join(' ')).toMatch(/remédio/);
    expect(SEGMENT_GUARDRAILS.clinic.join(' ')).toMatch(/pronto-socorro/);
    expect(SEGMENT_GUARDRAILS.clinic.length).toBeGreaterThanOrEqual(5);
  });
});

describe('onboarding answers validation', () => {
  const def = getOnboardingForm('clinic');

  it('draft accepts partial answers but checks shapes and unknown keys', () => {
    const draft = onboardingAnswersSchema(def, 'draft');
    expect(draft.safeParse({}).success).toBe(true);
    expect(draft.safeParse({ company: { name: 'X' } }).success).toBe(true);
    expect(draft.safeParse({ company: { name: 123 } }).success).toBe(false);
    expect(draft.safeParse({ company: { hacked: 'x' } }).success).toBe(false);
    expect(draft.safeParse({ unknown_section: {} }).success).toBe(false);
  });

  it('submit requires required sections/fields, including the segment block', () => {
    const submit = onboardingAnswersSchema(def, 'submit');
    expect(submit.safeParse({ ...common }).success).toBe(false);
    expect(submit.safeParse({ ...common, clinic }).success).toBe(true);
    expect(submit.safeParse({ ...common, clinic, persona: { ...common.persona, sampleLines: ['só uma'] } }).success).toBe(false);
    expect(submit.safeParse({ ...common, clinic, offer: { items: [] } }).success).toBe(false);
    expect(submit.safeParse({ ...common, clinic, company: { ...common.company, name: '  ' } }).success).toBe(false);
    expect(
      submit.safeParse({ ...common, clinic, offer: { items: [{ name: 'X', priceDisclosure: 'maybe' }] } }).success,
    ).toBe(false);
  });

  it('missingRequiredAnswers / progress / segment', () => {
    expect(missingRequiredAnswers(def, { ...common, clinic })).toEqual([]);
    expect(onboardingProgress(def, { ...common, clinic })).toBe(1);
    const missing = missingRequiredAnswers(def, common);
    expect(missing).toContain('clinic.kind');
    expect(missing).not.toContain('faq.questions');
    expect(onboardingProgress(def, {})).toBe(0);
    expect(answeredSegment(common)).toBe('clinic');
    expect(answeredSegment({ company: { segment: 'x' } })).toBeUndefined();
    expect(missingRequiredAnswers(getOnboardingForm('generic'), common)).toEqual([]);
  });
});
