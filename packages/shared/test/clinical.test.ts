import { describe, expect, it } from 'vitest';
import {
  APPOINTMENT_DEFAULT_MINUTES,
  checkPrescriptionSafety,
  classifyAnalyte,
  classifyCheckIn,
  CLINICAL_SPECIALTIES,
  calculateBmi,
  classifyBmi,
  isValidBirthDate,
  isValidCpf,
  isValidIcd10,
  normalizeCpf,
  portalOf,
  todayInBirthDateTimezone,
  triageCareMessage,
} from '../src/clinical.js';

describe('portals (sector hierarchy)', () => {
  it('maps every role to exactly one sector', () => {
    expect(portalOf('agent')).toBe('reception');
    expect(portalOf('admin')).toBe('management');
    expect(portalOf('manager')).toBe('management');
    expect(portalOf('doctor')).toBe('clinical');
    expect(portalOf('patient')).toBe('patient');
  });
});

describe('clinical team & care chat', () => {
  it('supports physician, nutritionist, nurse and physiotherapist', () => {
    expect(CLINICAL_SPECIALTIES).toEqual(['physician', 'nutritionist', 'nurse', 'physiotherapist']);
  });
  it('routes patient chat messages to clinical on clinical terms and to reception otherwise', () => {
    expect(triageCareMessage('Estou com dor no peito e falta de ar')).toBe('clinical');
    expect(triageCareMessage('O remédio novo me deu enjoo')).toBe('clinical');
    expect(triageCareMessage('Quero remarcar minha consulta de sexta')).toBe('reception');
    expect(triageCareMessage('Bom dia, tudo bem?')).toBe('reception');
  });
});

describe('appointments', () => {
  it('uses the report durations (1st visit 1h30, return 40 min, bioimpedance 20 min)', () => {
    expect(APPOINTMENT_DEFAULT_MINUTES).toEqual({ first_visit: 90, return: 40, bioimpedance: 20, other: 30 });
  });
});

describe('exam analysis', () => {
  it('leaves the lab reference range first, then compares with the personal target', () => {
    // ferritin: ref 15..150, target 50..200
    expect(classifyAnalyte({ value: 5, referenceMin: 15, referenceMax: 150, targetMin: 50, targetMax: 200 })).toEqual({ status: 'below_reference', critical: true });
    expect(classifyAnalyte({ value: 10, referenceMin: 15, referenceMax: 150, targetMin: 50, targetMax: 200 })).toEqual({ status: 'below_reference', critical: false });
    expect(classifyAnalyte({ value: 300, referenceMin: 15, referenceMax: 150, targetMin: 50, targetMax: 200 })).toEqual({ status: 'above_reference', critical: true });
    expect(classifyAnalyte({ value: 30, referenceMin: 15, referenceMax: 150, targetMin: 50, targetMax: 200 })).toEqual({ status: 'below_target', critical: false });
    expect(classifyAnalyte({ value: 120, referenceMin: 15, referenceMax: 150, targetMin: 50, targetMax: 180 })).toEqual({ status: 'in_target', critical: false });
    expect(classifyAnalyte({ value: 220, referenceMin: 15, referenceMax: 300, targetMin: 50, targetMax: 180 })).toEqual({ status: 'above_target', critical: false });
    expect(classifyAnalyte({ value: 70, referenceMin: 15, referenceMax: 150 })).toEqual({ status: 'in_target', critical: false });
    expect(classifyAnalyte({ value: 70, targetMin: 50, targetMax: 100 })).toEqual({ status: 'in_target', critical: false });
  });
});

describe('prescription safety engine (CDS)', () => {
  it('flags severe allergies and blocks ok=false', () => {
    const r = checkPrescriptionSafety({ items: [{ name: 'Dipirona 500 mg' }], allergies: [{ substance: 'dipirona', severity: 'severe' }] });
    expect(r.ok).toBe(false);
    expect(r.alerts).toEqual([expect.objectContaining({ code: 'allergy', severity: 'severe' })]);
  });

  it('flags known interactions, organ function adjustments and missing weight', () => {
    const interaction = checkPrescriptionSafety({ items: [{ name: 'Warfarina 5 mg' }, { name: 'AAS 100 mg' }] });
    expect(interaction.ok).toBe(false);
    expect(interaction.alerts[0]).toMatchObject({ code: 'interaction', severity: 'severe' });

    const organ = checkPrescriptionSafety({ items: [{ name: 'Metformina 850 mg' }, { name: 'Paracetamol 750 mg' }], renalImpairment: true, hepaticImpairment: true });
    expect(organ.ok).toBe(true);
    expect(organ.alerts.map((a) => a.code)).toEqual(['renal_adjustment', 'hepatic_adjustment']);

    const weight = checkPrescriptionSafety({ items: [{ name: 'Amoxicilina', weightBased: true }], weightKg: null });
    expect(weight.alerts.map((a) => a.code)).toContain('weight_missing');
    expect(checkPrescriptionSafety({ items: [{ name: 'Amoxicilina', weightBased: true }], weightKg: 70 }).alerts).toHaveLength(0);
  });

  it('is clean for a simple safe prescription', () => {
    expect(checkPrescriptionSafety({ items: [{ name: 'Vitamina D 2000 UI' }] })).toEqual({ ok: true, alerts: [] });
  });
});

describe('weekly check-in escalation', () => {
  it('sends clinical red flags to the doctor and administrative requests to the reception', () => {
    expect(classifyCheckIn({ energy: 5, sleep: 5, stress: 1, recovery: 5, adherence: 5 })).toEqual({ alertLevel: 'none', escalatedTo: 'none' });
    expect(classifyCheckIn({ energy: 1, sleep: 4, stress: 4, recovery: 4, adherence: 4 })).toEqual({ alertLevel: 'clinical', escalatedTo: 'doctor' });
    expect(classifyCheckIn({ energy: 4, sleep: 4, stress: 5, recovery: 4, adherence: 4 })).toEqual({ alertLevel: 'clinical', escalatedTo: 'doctor' });
    expect(classifyCheckIn({ energy: 4, sleep: 4, stress: 2, recovery: 4, adherence: 2 })).toEqual({ alertLevel: 'clinical', escalatedTo: 'doctor' });
    expect(classifyCheckIn({ energy: 4, sleep: 4, stress: 2, recovery: 4, adherence: 4, notes: 'Preciso remarcar a consulta' })).toEqual({ alertLevel: 'administrative', escalatedTo: 'reception' });
    // clinical wins over administrative text
    expect(classifyCheckIn({ energy: 1, sleep: 4, stress: 2, recovery: 4, adherence: 4, notes: 'quero remarcar' })).toEqual({ alertLevel: 'clinical', escalatedTo: 'doctor' });
  });
});

describe('CID-10', () => {
  it('validates codes like E66.9, I10 and F32', () => {
    expect(isValidIcd10('E66.9')).toBe(true);
    expect(isValidIcd10('i10')).toBe(true);
    expect(isValidIcd10('F32')).toBe(true);
    expect(isValidIcd10('66.9')).toBe(false);
    expect(isValidIcd10('CID-11 1A00')).toBe(false);
  });
});

describe('patient registration and vital signs helpers', () => {
  it('validates CPF check digits and normalizes formatting', () => {
    expect(isValidCpf('529.982.247-25')).toBe(true);
    expect(isValidCpf('12345678909')).toBe(true);
    expect(isValidCpf('52998224724')).toBe(false);
    expect(isValidCpf('11111111111')).toBe(false);
    expect(isValidCpf('123')).toBe(false);
    expect(isValidCpf('abc52998224725')).toBe(false);
    expect(isValidCpf('52998224725x')).toBe(false);
    expect(isValidCpf('529 982 247 25')).toBe(true);
    expect(normalizeCpf('529.982.247-25')).toBe('52998224725');
  });

  it('accepts real ISO birth dates and rejects future/invalid ones', () => {
    const now = new Date('2026-06-15T12:00:00Z');
    expect(isValidBirthDate('1990-05-20', now)).toBe(true);
    expect(isValidBirthDate('2026-06-15', now)).toBe(true);
    expect(isValidBirthDate('2026-06-16', now)).toBe(false);
    expect(isValidBirthDate('2023-02-30', now)).toBe(false);
    expect(isValidBirthDate('20/05/1990', now)).toBe(false);
    // 2026-06-16 01:30 UTC is still 2026-06-15 22:30 in America/Sao_Paulo (same clock as the DB CHECK).
    const boundary = new Date('2026-06-16T01:30:00Z');
    expect(todayInBirthDateTimezone(boundary)).toBe('2026-06-15');
    expect(isValidBirthDate('2026-06-15', boundary)).toBe(true);
    expect(isValidBirthDate('2026-06-16', boundary)).toBe(false);
  });

  it('calculates and classifies BMI', () => {
    expect(calculateBmi(70, 175)).toBe(22.86);
    expect(calculateBmi(null, 175)).toBeNull();
    expect(calculateBmi(70, 0)).toBeNull();
    expect(classifyBmi(22.86)).toBe('normal');
    expect(classifyBmi(17)).toBe('underweight');
    expect(classifyBmi(27)).toBe('overweight');
    expect(classifyBmi(41)).toBe('obesity_3');
  });
});
