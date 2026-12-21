/**
 * Clinical CRM + PEP rules (relatório técnico, 3 portais): portal/sector mapping and the pure
 * rules shared by API, worker and panel — appointment durations, exam classification, the
 * prescription safety engine (CDS) and check-in escalation.
 */
import { z } from 'zod';
import type { UserRole } from './enums.js';

// ---------------------------------------------------------------------------
// Portals (sectors). Each role sees only its own sector; the API enforces it.
// ---------------------------------------------------------------------------
export const PORTALS = ['reception', 'management', 'clinical', 'patient'] as const;
export type Portal = (typeof PORTALS)[number];

export function portalOf(role: UserRole): Portal {
  if (role === 'doctor') return 'clinical';
  if (role === 'patient') return 'patient';
  if (role === 'agent') return 'reception';
  return 'management';
}

// ---------------------------------------------------------------------------
// Clinical team: the patient goes through every professional; the record is shared.
// ---------------------------------------------------------------------------
export const CLINICAL_SPECIALTIES = ['physician', 'nutritionist', 'nurse', 'physiotherapist'] as const;
export type ClinicalSpecialty = (typeof CLINICAL_SPECIALTIES)[number];
export const DEFAULT_CLINICAL_SPECIALTY: ClinicalSpecialty = 'physician';
export const clinicalSpecialtyOf = (v: string | null | undefined): ClinicalSpecialty =>
  (CLINICAL_SPECIALTIES as readonly string[]).includes(v ?? '') ? (v as ClinicalSpecialty) : DEFAULT_CLINICAL_SPECIALTY;
/** Same as clinicalSpecialtyOf, but preserves "not informed" as null (e.g. admin issuer without specialty). */
export const clinicalSpecialtyOrNull = (v: string | null | undefined): ClinicalSpecialty | null =>
  (CLINICAL_SPECIALTIES as readonly string[]).includes(v ?? '') ? (v as ClinicalSpecialty) : null;

// ---------------------------------------------------------------------------
// AI clinical analysis (decision support over the integrated patient map)
// ---------------------------------------------------------------------------
export const CLINICAL_AI_PROMPT_VERSION = 'clinical-analysis-v1';
export const CLINICAL_AI_ALERT_LEVELS = ['info', 'warning', 'critical'] as const;
export const clinicalAiAnalysisSchema = z.object({
  /** Short plain-language summary of the patient's integrated record. */
  summary: z.string(),
  /** Trends across visits/professionals (weight, body fat, labs, adherence, sleep...). */
  trends: z.array(z.string()),
  alerts: z.array(z.object({ level: z.enum(CLINICAL_AI_ALERT_LEVELS), text: z.string() })),
  suggestedQuestions: z.array(z.string()),
  nextSteps: z.array(z.string()),
});
export type ClinicalAiAnalysis = z.infer<typeof clinicalAiAnalysisSchema>;

// ---------------------------------------------------------------------------
// Appointments & waitlist
// ---------------------------------------------------------------------------
export const APPOINTMENT_TYPES = ['first_visit', 'return', 'bioimpedance', 'other'] as const;
export type AppointmentType = (typeof APPOINTMENT_TYPES)[number];
/** Default durations from the report: 1st visit 1h30, return 40 min, bioimpedance 20 min. */
export const APPOINTMENT_DEFAULT_MINUTES: Record<AppointmentType, number> = {
  first_visit: 90,
  return: 40,
  bioimpedance: 20,
  other: 30,
};
export const APPOINTMENT_STATUSES = ['scheduled', 'confirmed', 'attended', 'cancelled', 'no_show'] as const;
export type AppointmentStatus = (typeof APPOINTMENT_STATUSES)[number];
export const WAITLIST_STATUSES = ['waiting', 'scheduled', 'cancelled'] as const;
export type WaitlistStatus = (typeof WAITLIST_STATUSES)[number];
export const ANAMNESIS_STATUSES = ['pending', 'filled'] as const;
export type AnamnesisStatus = (typeof ANAMNESIS_STATUSES)[number];

// ---------------------------------------------------------------------------
// Payments & packages
// ---------------------------------------------------------------------------
export const PAYMENT_METHODS = ['pix', 'card'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];
export const PAYMENT_STATUSES = ['pending', 'paid', 'refunded', 'cancelled'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];
export const PACKAGE_STATUSES = ['active', 'finished', 'cancelled'] as const;
export type PackageStatus = (typeof PACKAGE_STATUSES)[number];

// ---------------------------------------------------------------------------
// Clinical record (PEP)
// ---------------------------------------------------------------------------
export const CLINICAL_NOTE_STATUSES = ['draft', 'validated'] as const;
export type ClinicalNoteStatus = (typeof CLINICAL_NOTE_STATUSES)[number];
export const MEASUREMENT_SOURCES = ['manual', 'bioimpedance_ocr', 'dexa_ocr', 'wearable'] as const;
export type MeasurementSource = (typeof MEASUREMENT_SOURCES)[number];
export const EXAM_SOURCES = ['manual', 'ocr_pdf', 'hl7_fhir', 'dicom', 'patient_upload'] as const;
export type ExamSource = (typeof EXAM_SOURCES)[number];
export const EXAM_STATUSES = ['pending_review', 'reviewed'] as const;
export type ExamStatus = (typeof EXAM_STATUSES)[number];
export const ALLERGY_SEVERITIES = ['mild', 'moderate', 'severe'] as const;
export type AllergySeverity = (typeof ALLERGY_SEVERITIES)[number];

/** CID-10 code (e.g. `E66.9`, `I10`, `F32`). CID-11/CIAP-2 can be stored as free text with a prefix. */
export function isValidIcd10(code: string): boolean {
  return /^[A-Z][0-9]{2}(\.[0-9A-Z]{1,4})?$/.test(code.trim().toUpperCase());
}

// ---------------------------------------------------------------------------
// Exam analysis: lab reference range vs. personal performance target + critical alerts
// ---------------------------------------------------------------------------
export const ANALYTE_STATUSES = [
  'in_target',
  'in_reference',
  'below_target',
  'above_target',
  'below_reference',
  'above_reference',
] as const;
export type AnalyteStatus = (typeof ANALYTE_STATUSES)[number];

export interface AnalyteRanges {
  value: number;
  referenceMin?: number | null | undefined;
  referenceMax?: number | null | undefined;
  targetMin?: number | null | undefined;
  targetMax?: number | null | undefined;
}

export interface AnalyteClassification {
  status: AnalyteStatus;
  /** Critical value: far outside the lab reference range (below 50% of the minimum or above 150% of the maximum). */
  critical: boolean;
}

/**
 * Classifies a lab value against both ranges: leaving the lab reference range wins over the
 * personal target; inside the reference range, the target decides `in_target` or below/above target.
 */
export function classifyAnalyte(a: AnalyteRanges): AnalyteClassification {
  const { value } = a;
  const refMin = a.referenceMin ?? null;
  const refMax = a.referenceMax ?? null;
  if (refMin !== null && value < refMin) return { status: 'below_reference', critical: value < refMin * 0.5 };
  if (refMax !== null && value > refMax) return { status: 'above_reference', critical: value > refMax * 1.5 };
  const tMin = a.targetMin ?? null;
  const tMax = a.targetMax ?? null;
  if (tMin !== null && value < tMin) return { status: 'below_target', critical: false };
  if (tMax !== null && value > tMax) return { status: 'above_target', critical: false };
  if (refMin !== null || refMax !== null) return { status: 'in_target', critical: false };
  return { status: 'in_target', critical: false };
}

// ---------------------------------------------------------------------------
// Prescription safety engine (CDS)
// ---------------------------------------------------------------------------
export const PRESCRIPTION_KINDS = ['simple', 'controlled', 'compounded', 'supplement'] as const;
export type PrescriptionKind = (typeof PRESCRIPTION_KINDS)[number];
export const PRESCRIPTION_STATUSES = ['draft', 'signed', 'cancelled'] as const;
export type PrescriptionStatus = (typeof PRESCRIPTION_STATUSES)[number];

export interface PrescriptionItem {
  name: string;
  dose?: string | null | undefined;
  frequency?: string | null | undefined;
  route?: string | null | undefined;
  quantity?: string | null | undefined;
  instructions?: string | null | undefined;
  /** Dose depends on weight: warn when the weight was not informed. */
  weightBased?: boolean | undefined;
}

export interface CdsAlert {
  code: 'allergy' | 'interaction' | 'renal_adjustment' | 'hepatic_adjustment' | 'weight_missing';
  severity: 'severe' | 'moderate';
  message: string;
  items: string[];
}

export interface CdsInput {
  items: readonly Pick<PrescriptionItem, 'name' | 'weightBased'>[];
  allergies?: readonly { substance: string; severity: AllergySeverity }[];
  renalImpairment?: boolean | undefined;
  hepaticImpairment?: boolean | undefined;
  weightKg?: number | null | undefined;
}

const norm = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/** Known clinically relevant pairs (normalized stems). Not a full pharmacological database. */
export const DRUG_INTERACTIONS: readonly { a: string; b: string; severity: 'severe' | 'moderate'; note: string }[] = [
  { a: 'warfarina', b: 'aas', severity: 'severe', note: 'Risco de sangramento' },
  { a: 'warfarina', b: 'ibuprofeno', severity: 'severe', note: 'Risco de sangramento' },
  { a: 'varfarina', b: 'acido acetilsalicilico', severity: 'severe', note: 'Risco de sangramento' },
  { a: 'sertralina', b: 'tramadol', severity: 'severe', note: 'Risco de síndrome serotoninérgica' },
  { a: 'fluoxetina', b: 'tramadol', severity: 'severe', note: 'Risco de síndrome serotoninérgica' },
  { a: 'sinvastatina', b: 'cetoconazol', severity: 'severe', note: 'Risco de miopatia' },
  { a: 'clopidogrel', b: 'omeprazol', severity: 'moderate', note: 'Pode reduzir a ação antiplaquetária' },
  { a: 'levotiroxina', b: 'carbonato de calcio', severity: 'moderate', note: 'Reduz a absorção da levotiroxina' },
];

const RENAL_ADJUST = ['metformina', 'gentamicina', 'ibuprofeno', 'enalapril', 'litio', 'gabapentina'];
const HEPATIC_ADJUST = ['paracetamol', 'dipirona', 'sinvastatina', 'metotrexato'];

const mentions = (itemName: string, term: string) => {
  const n = norm(itemName);
  const t = norm(term);
  return t.length >= 3 && (` ${n} `.includes(` ${t} `) || n.includes(t));
};

/**
 * Checks a prescription against the patient's allergies, known drug interactions and organ
 * function. Severe alerts block signing until the doctor explicitly overrides with a reason.
 */
export function checkPrescriptionSafety(input: CdsInput): { ok: boolean; alerts: CdsAlert[] } {
  const alerts: CdsAlert[] = [];
  const names = input.items.map((i) => i.name);
  for (const allergy of input.allergies ?? []) {
    for (const item of names) {
      if (mentions(item, allergy.substance) || mentions(allergy.substance, item)) {
        alerts.push({
          code: 'allergy',
          severity: allergy.severity === 'severe' ? 'severe' : 'moderate',
          message: `Alergia registrada a ${allergy.substance}: ${item}`,
          items: [item],
        });
      }
    }
  }
  for (const ix of DRUG_INTERACTIONS) {
    const hitA = names.filter((n) => mentions(n, ix.a));
    const hitB = names.filter((n) => mentions(n, ix.b));
    if (hitA.length && hitB.length) {
      alerts.push({ code: 'interaction', severity: ix.severity, message: `${hitA[0]} + ${hitB[0]}: ${ix.note}`, items: [...hitA, ...hitB] });
    }
  }
  if (input.renalImpairment) {
    const hits = names.filter((n) => RENAL_ADJUST.some((d) => mentions(n, d)));
    if (hits.length) alerts.push({ code: 'renal_adjustment', severity: 'moderate', message: `Ajustar dose por função renal: ${hits.join(', ')}`, items: hits });
  }
  if (input.hepaticImpairment) {
    const hits = names.filter((n) => HEPATIC_ADJUST.some((d) => mentions(n, d)));
    if (hits.length) alerts.push({ code: 'hepatic_adjustment', severity: 'moderate', message: `Cautela por função hepática: ${hits.join(', ')}`, items: hits });
  }
  if (input.weightKg == null) {
    const hits = input.items.filter((i) => i.weightBased).map((i) => i.name);
    if (hits.length) alerts.push({ code: 'weight_missing', severity: 'moderate', message: `Dose por peso sem peso informado: ${hits.join(', ')}`, items: hits });
  }
  return { ok: alerts.every((a) => a.severity !== 'severe'), alerts };
}

// ---------------------------------------------------------------------------
// Weekly check-in escalation
// ---------------------------------------------------------------------------
export const CHECK_IN_ALERT_LEVELS = ['none', 'administrative', 'clinical'] as const;
export type CheckInAlertLevel = (typeof CHECK_IN_ALERT_LEVELS)[number];
export const CHECK_IN_ESCALATION_TARGETS = ['none', 'reception', 'doctor'] as const;
export type CheckInEscalationTarget = (typeof CHECK_IN_ESCALATION_TARGETS)[number];

export interface CheckInScores {
  energy: number;
  sleep: number;
  stress: number;
  recovery: number;
  adherence: number;
  notes?: string | null | undefined;
}

const ADMIN_KEYWORDS = ['agendar', 'remarcar', 'reagendar', 'horario', 'consulta', 'atestado', 'recibo', 'pagamento', 'pix', 'nota fiscal', 'duvida'];

/**
 * Scores are 1..5 (5 = best, except stress where 5 = worst). Any red flag (very low energy,
 * recovery or adherence; maximum stress) is a clinical alert for the doctor. Otherwise a note
 * asking for scheduling/payment help is routed to the reception; the rest needs no action.
 */
export function classifyCheckIn(scores: CheckInScores): { alertLevel: CheckInAlertLevel; escalatedTo: CheckInEscalationTarget } {
  const clinical = scores.energy <= 2 || scores.recovery <= 2 || scores.adherence <= 2 || scores.stress >= 5;
  if (clinical) return { alertLevel: 'clinical', escalatedTo: 'doctor' };
  const text = norm(scores.notes ?? '');
  if (text && ADMIN_KEYWORDS.some((k) => text.includes(k))) return { alertLevel: 'administrative', escalatedTo: 'reception' };
  return { alertLevel: 'none', escalatedTo: 'none' };
}

// ---------------------------------------------------------------------------
// Patient portal
// ---------------------------------------------------------------------------
export const REPORT_STATUSES = ['draft', 'published'] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];
export const CONSENT_KINDS = ['voice_ai', 'sensitive_data', 'wearables', 'data_processing'] as const;
export type ConsentKind = (typeof CONSENT_KINDS)[number];

// ---------------------------------------------------------------------------
// Professional registration (each clinic registers its professionals; the manager releases)
// ---------------------------------------------------------------------------
export const PROFESSIONAL_REGISTRATION_STATUSES = ['pending', 'approved', 'rejected'] as const;
export type ProfessionalRegistrationStatus = (typeof PROFESSIONAL_REGISTRATION_STATUSES)[number];

// ---------------------------------------------------------------------------
// Care chat (patient <-> team) routing heuristic. Clinical terms always win.
// ---------------------------------------------------------------------------
export const CARE_ROUTINGS = ['reception', 'clinical'] as const;
export type CareRouting = (typeof CARE_ROUTINGS)[number];
const CARE_CLINICAL_TERMS = ['sintoma', 'dor', 'febre', 'remedio', 'medicacao', 'efeito', 'tontura', 'pressao', 'alergia', 'exame', 'resultado', 'receita', 'dose', 'enjoo', 'falta de ar', 'inchaço', 'inchaco', 'sangramento', 'desmaio', 'vomito', 'ansiedade'];
const CARE_ADMIN_TERMS = ['agendar', 'remarcar', 'reagendar', 'horario', 'consulta', 'atestado', 'recibo', 'pagamento', 'pix', 'nota fiscal', 'convenio', 'plano de saude', 'endereco'];
/** Routes a patient chat message to the clinical team (symptoms, meds, results) or the reception. */
export function triageCareMessage(body: string): CareRouting {
  const text = norm(body);
  if (CARE_CLINICAL_TERMS.some((t) => text.includes(t))) return 'clinical';
  void CARE_ADMIN_TERMS;
  return 'reception';
}

// ---------------------------------------------------------------------------
// Patient registration (contacts): CPF, birth date, sex, address and contacts
// ---------------------------------------------------------------------------
export const CONTACT_SEXES = ['female', 'male', 'other', 'not_informed'] as const;
export type ContactSex = (typeof CONTACT_SEXES)[number];

/** Digits only (accepts formatted CPF on input; persistence is always 11 digits). */
export function normalizeCpf(value: string): string {
  return value.replace(/\D/g, '');
}

/** Accepts only digits and CPF punctuation (dots, hyphen, spaces) before normalizing. */
export function isValidCpf(value: string): boolean {
  if (!/^[0-9.\-\s]+$/.test(value)) return false;
  const digits = normalizeCpf(value);
  if (digits.length !== 11 || /^(\d)\1{10}$/.test(digits)) return false;
  const checkDigit = (len: number): number => {
    let sum = 0;
    for (let i = 0; i < len; i++) sum += Number(digits[i]) * (len + 1 - i);
    const rest = (sum * 10) % 11;
    return rest === 10 ? 0 : rest;
  };
  return checkDigit(9) === Number(digits[9]) && checkDigit(10) === Number(digits[10]);
}

/** Timezone shared by the API validation and the database CHECK constraint for birth_date. */
export const BIRTH_DATE_TIMEZONE = 'America/Sao_Paulo';

/** Today's ISO calendar date in the same timezone used by the database birth_date CHECK. */
export function todayInBirthDateTimezone(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: BIRTH_DATE_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const pick = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? '';
  return `${pick('year')}-${pick('month')}-${pick('day')}`;
}

/** ISO calendar date (YYYY-MM-DD), real date, not in the future (America/Sao_Paulo, same as the DB). */
export function isValidBirthDate(value: string, now: Date = new Date()): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return false;
  return value <= todayInBirthDateTimezone(now);
}

export const contactAddressSchema = z.object({
  cep: z.string().trim().max(9).nullable().optional(),
  street: z.string().trim().max(200).nullable().optional(),
  number: z.string().trim().max(30).nullable().optional(),
  complement: z.string().trim().max(120).nullable().optional(),
  district: z.string().trim().max(120).nullable().optional(),
  city: z.string().trim().max(120).nullable().optional(),
  state: z.string().trim().max(2).nullable().optional(),
});
export type ContactAddress = z.infer<typeof contactAddressSchema>;

// ---------------------------------------------------------------------------
// Vital signs ranges and BMI
// ---------------------------------------------------------------------------
export const VITAL_SIGN_LIMITS = {
  systolic: { min: 60, max: 260 },
  diastolic: { min: 30, max: 180 },
  heartRate: { min: 20, max: 250 },
  respiratoryRate: { min: 4, max: 80 },
  temperatureC: { min: 30, max: 45 },
  oxygenSaturation: { min: 50, max: 100 },
  weightKg: { min: 1, max: 500 },
  heightCm: { min: 20, max: 300 },
  painScale: { min: 0, max: 10 },
} as const;

/** BMI = weight / (height in meters)^2, rounded to 2 decimals; null when either is missing. */
export function calculateBmi(weightKg: number | null | undefined, heightCm: number | null | undefined): number | null {
  if (weightKg == null || heightCm == null || !Number.isFinite(weightKg) || !Number.isFinite(heightCm) || weightKg <= 0 || heightCm <= 0) return null;
  const meters = heightCm / 100;
  return Math.round((weightKg / (meters * meters)) * 100) / 100;
}

export type BmiCategory = 'underweight' | 'normal' | 'overweight' | 'obesity_1' | 'obesity_2' | 'obesity_3';

/** WHO adult BMI bands (used by panels/reports). */
export function classifyBmi(bmi: number): BmiCategory {
  if (bmi < 18.5) return 'underweight';
  if (bmi < 25) return 'normal';
  if (bmi < 30) return 'overweight';
  if (bmi < 35) return 'obesity_1';
  if (bmi < 40) return 'obesity_2';
  return 'obesity_3';
}

// ---------------------------------------------------------------------------
// Specialty assessments (multi-professional record): validated per specialty
// ---------------------------------------------------------------------------
export const SPECIALTY_ASSESSMENT_MAX_CHARS = 20_000;
const assessmentText = z.string().max(SPECIALTY_ASSESSMENT_MAX_CHARS);
/** Each field accepts free text, a list of items or a simple key/value record (total size capped by the service). */
const assessmentValue = z.union([
  assessmentText,
  z.array(z.union([assessmentText, z.record(z.string(), assessmentText)])).max(100),
  z.record(z.string(), z.union([assessmentText, z.array(assessmentText).max(100)])).refine((obj) => Object.keys(obj).length <= 100),
]);

export const SPECIALTY_ASSESSMENT_SCHEMAS = {
  nutritionist: z
    .object({
      recordatorio24h: assessmentValue.optional(),
      plano: assessmentValue.optional(),
      metas: assessmentValue.optional(),
    })
    .strict(),
  physiotherapist: z
    .object({
      avaliacaoFuncional: assessmentValue.optional(),
      avaliacao_funcional: assessmentValue.optional(),
      testesForca: assessmentValue.optional(),
      testes_forca: assessmentValue.optional(),
      adm: assessmentValue.optional(),
    })
    .strict(),
  nurse: z
    .object({
      sae: assessmentValue.optional(),
      evolucao: assessmentValue.optional(),
      procedimentos: assessmentValue.optional(),
      vacinas: assessmentValue.optional(),
    })
    .strict(),
  physician: z
    .object({
      anamnese: assessmentValue.optional(),
    })
    .strict(),
} satisfies Record<ClinicalSpecialty, z.ZodType>;
export type SpecialtyAssessmentData = Record<string, unknown>;

// ---------------------------------------------------------------------------
// Clinical documents (certificates, declarations, referrals, reports, requests)
// ---------------------------------------------------------------------------
export const CLINICAL_DOCUMENT_KINDS = [
  'medical_certificate',
  'attendance_declaration',
  'referral',
  'medical_report',
  'exam_request',
] as const;
export type ClinicalDocumentKind = (typeof CLINICAL_DOCUMENT_KINDS)[number];
export const CLINICAL_DOCUMENT_STATUSES = ['issued', 'cancelled'] as const;
export type ClinicalDocumentStatus = (typeof CLINICAL_DOCUMENT_STATUSES)[number];
export const CLINICAL_DOCUMENT_MAX_CHARS = 20_000;
const docText = z.string().max(CLINICAL_DOCUMENT_MAX_CHARS);

export const CLINICAL_DOCUMENT_BODY_SCHEMAS = {
  medical_certificate: z
    .object({
      text: docText.optional(),
      content: docText.optional(),
      purpose: docText.optional(),
      cid: z.string().max(16).optional(),
      reason: docText.optional(),
      days: z.number().int().min(0).max(365).optional(),
      restDays: z.number().int().min(0).max(365).optional(),
      date: z.string().max(40).optional(),
      notes: docText.optional(),
      observation: docText.optional(),
      observations: docText.optional(),
    })
    .strict(),
  attendance_declaration: z
    .object({
      text: docText.optional(),
      content: docText.optional(),
      purpose: docText.optional(),
      reason: docText.optional(),
      date: z.string().max(40).optional(),
      time: z.string().max(20).optional(),
      period: z.string().max(40).optional(),
      notes: docText.optional(),
      observation: docText.optional(),
    })
    .strict(),
  referral: z
    .object({
      specialty: z.string().trim().min(1).max(120).optional(),
      reason: docText.optional(),
      diagnosis: docText.optional(),
      cid: z.string().max(16).optional(),
      summary: docText.optional(),
      content: docText.optional(),
      notes: docText.optional(),
      priority: z.enum(['routine', 'priority', 'urgent']).optional(),
    })
    .strict(),
  medical_report: z
    .object({
      summary: docText.optional(),
      content: docText.optional(),
      text: docText.optional(),
      conclusion: docText.optional(),
      findings: docText.optional(),
      diagnosis: docText.optional(),
      impression: docText.optional(),
      cid: z.string().max(16).optional(),
      notes: docText.optional(),
    })
    .strict(),
  exam_request: z
    .object({
      exams: z
        .array(
          z.union([
            z.string().trim().min(1).max(200),
            z.object({ name: z.string().trim().min(1).max(200), notes: z.string().max(1000).optional() }).strict(),
          ]),
        )
        .min(1)
        .max(100)
        .optional(),
      items: z.array(z.union([z.string().trim().min(1).max(200), z.object({ name: z.string().trim().min(1).max(200), notes: z.string().max(1000).optional() }).strict()])).min(1).max(100).optional(),
      tests: z.array(z.string().trim().min(1).max(200)).min(1).max(100).optional(),
      reason: docText.optional(),
      diagnosis: docText.optional(),
      cid: z.string().max(16).optional(),
      notes: docText.optional(),
      instructions: docText.optional(),
      text: docText.optional(),
      content: docText.optional(),
      description: docText.optional(),
    })
    .strict(),
} satisfies Record<ClinicalDocumentKind, z.ZodType>;

const substantiveText = (v: unknown): boolean => typeof v === 'string' && v.trim().length > 0;
const substantivePositive = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v) && v > 0;
const substantiveArray = (v: unknown): boolean => Array.isArray(v) && v.length > 0;

/** Each document kind has its own substantive content; metadata-only bodies (date, priority...) are refused. */
export function hasSubstantiveClinicalDocumentBody(kind: ClinicalDocumentKind, body: Record<string, unknown>): boolean {
  switch (kind) {
    case 'medical_certificate':
      return (
        substantiveText(body.text) ||
        substantiveText(body.content) ||
        substantiveText(body.purpose) ||
        substantiveText(body.reason) ||
        substantiveText(body.notes) ||
        substantiveText(body.observation) ||
        substantiveText(body.observations) ||
        substantivePositive(body.days) ||
        substantivePositive(body.restDays)
      );
    case 'attendance_declaration':
      return (
        substantiveText(body.text) ||
        substantiveText(body.content) ||
        substantiveText(body.purpose) ||
        substantiveText(body.reason) ||
        substantiveText(body.notes) ||
        substantiveText(body.observation)
      );
    case 'referral':
      return (
        substantiveText(body.specialty) ||
        substantiveText(body.reason) ||
        substantiveText(body.diagnosis) ||
        substantiveText(body.summary) ||
        substantiveText(body.content) ||
        substantiveText(body.notes)
      );
    case 'medical_report':
      return (
        substantiveText(body.summary) ||
        substantiveText(body.content) ||
        substantiveText(body.text) ||
        substantiveText(body.conclusion) ||
        substantiveText(body.findings) ||
        substantiveText(body.diagnosis) ||
        substantiveText(body.impression) ||
        substantiveText(body.notes)
      );
    case 'exam_request':
      return substantiveArray(body.exams) || substantiveArray(body.items) || substantiveArray(body.tests);
  }
}

// ---------------------------------------------------------------------------
// Pre-consultation AI summary
// ---------------------------------------------------------------------------
export const PRE_CONSULT_SUMMARY_PROMPT_VERSION = 'pre-consult-summary-v1';
export const preConsultSummarySchema = z.object({
  objective: z.string(),
  relevantHistory: z.array(z.string()),
  allergiesMedications: z.array(z.string()),
  pendingExams: z.array(z.string()),
  attentionPoints: z.array(z.string()),
});
export type PreConsultSummary = z.infer<typeof preConsultSummarySchema>;
