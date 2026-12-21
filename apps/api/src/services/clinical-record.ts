/**
 * Complete PEP records: vital signs, the single clinical profile per patient,
 * specialty assessments and clinical documents (with public QR verification).
 * Sector rules follow clinical.ts: doctors/admin only, own/integrated patients.
 */
import { randomUUID } from 'node:crypto';
import {
  and,
  clinicalDocuments,
  contacts,
  desc,
  eq,
  patientClinicalProfiles,
  specialtyAssessments,
  sql,
  users,
  vitalSigns,
  type DbOrTx,
} from '@crm/db';
import {
  CLINICAL_DOCUMENT_BODY_SCHEMAS,
  CLINICAL_DOCUMENT_MAX_CHARS,
  CLINICAL_SPECIALTIES,
  SPECIALTY_ASSESSMENT_MAX_CHARS,
  SPECIALTY_ASSESSMENT_SCHEMAS,
  calculateBmi,
  hasSubstantiveClinicalDocumentBody,
  type ClinicalDocumentKind,
  type ClinicalSpecialty,
} from '@crm/shared';
import { AppError, conflict, notFound } from '../errors.js';
import { PG, pgErrorCode } from '../lib/pg-errors.js';
import { logAccess } from './access-logs.js';
import { assertDoctorPatient } from './clinical.js';

export interface RecordDoctor {
  id: string;
  clinicalDirector?: boolean | undefined;
  specialty?: ClinicalSpecialty | undefined;
  ip?: string | undefined;
  userAgent?: string | null | undefined;
}

const clientOf = (actor: RecordDoctor) => ({ userId: actor.id, ip: actor.ip, userAgent: actor.userAgent ?? null });

/** Maps database CHECK violations (e.g. provider-specific limits) to 422 instead of 500. */
async function mapCheckViolation<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (pgErrorCode(err) === PG.checkViolation) throw new AppError('UNPROCESSABLE', 'Dados fora dos limites permitidos');
    throw err;
  }
}
const cleanText = (v: string | null | undefined): string | null => {
  const t = v?.trim();
  return t ? t : null;
};
const cleanList = (v: string[] | undefined): string[] => [...new Set((v ?? []).map((s) => s.trim()).filter(Boolean))];

// ---------------------------------------------------------------------------
// Vital signs
// ---------------------------------------------------------------------------
export interface VitalSignInput {
  measuredAt?: string | undefined;
  systolic?: number | undefined;
  diastolic?: number | undefined;
  heartRate?: number | undefined;
  respiratoryRate?: number | undefined;
  temperatureC?: number | undefined;
  oxygenSaturation?: number | undefined;
  weightKg?: number | undefined;
  heightCm?: number | undefined;
  painScale?: number | undefined;
  notes?: string | undefined;
}

export async function addVitalSign(db: DbOrTx, tenantId: string, doctor: RecordDoctor, patientContactId: string, input: VitalSignInput) {
  await assertDoctorPatient(db, tenantId, doctor, patientContactId);
  const values = [
    input.systolic,
    input.diastolic,
    input.heartRate,
    input.respiratoryRate,
    input.temperatureC,
    input.oxygenSaturation,
    input.weightKg,
    input.heightCm,
    input.painScale,
  ];
  if (values.every((v) => v === undefined)) throw new AppError('UNPROCESSABLE', 'Informe ao menos um sinal vital');
  const measuredAt = input.measuredAt ? new Date(input.measuredAt) : new Date();
  if (Number.isNaN(measuredAt.getTime())) throw new AppError('UNPROCESSABLE', 'Data da medição inválida');
  const bmi = calculateBmi(input.weightKg, input.heightCm);
  if (bmi != null && (bmi < 5 || bmi > 200)) throw new AppError('UNPROCESSABLE', 'IMC fora de faixa plausível');
  const [row] = await mapCheckViolation(() =>
    db
      .insert(vitalSigns)
      .values({
        tenantId,
        patientContactId,
        measuredAt,
        systolic: input.systolic ?? null,
        diastolic: input.diastolic ?? null,
        heartRate: input.heartRate ?? null,
        respiratoryRate: input.respiratoryRate ?? null,
        temperatureC: input.temperatureC ?? null,
        oxygenSaturation: input.oxygenSaturation ?? null,
        weightKg: input.weightKg ?? null,
        heightCm: input.heightCm ?? null,
        bmi,
        painScale: input.painScale ?? null,
        notes: input.notes?.trim() || null,
        recordedBy: doctor.id,
      })
      .returning(),
  );
  await logAccess(db, tenantId, clientOf(doctor), 'update', 'vital_sign', row!.id);
  return row!;
}

export async function listVitalSigns(db: DbOrTx, tenantId: string, doctor: RecordDoctor, patientContactId: string) {
  await assertDoctorPatient(db, tenantId, doctor, patientContactId);
  return db
    .select()
    .from(vitalSigns)
    .where(and(eq(vitalSigns.tenantId, tenantId), eq(vitalSigns.patientContactId, patientContactId)))
    .orderBy(desc(vitalSigns.measuredAt), desc(vitalSigns.createdAt))
    .limit(200);
}

// ---------------------------------------------------------------------------
// Clinical profile (one per patient/tenant, upsert)
// ---------------------------------------------------------------------------
export interface ClinicalProfileInput {
  bloodType?: string | null | undefined;
  chronicConditions?: string[] | undefined;
  surgeries?: string[] | undefined;
  familyHistory?: string | null | undefined;
  currentMedications?: string[] | undefined;
  lifestyle?: string | null | undefined;
  gynecologicalObstetricHistory?: string | null | undefined;
  notes?: string | null | undefined;
}

function normalizeProfileInput(input: ClinicalProfileInput) {
  const out: Partial<typeof patientClinicalProfiles.$inferInsert> = {};
  if (input.bloodType !== undefined) out.bloodType = cleanText(input.bloodType);
  if (input.chronicConditions !== undefined) out.chronicConditions = cleanList(input.chronicConditions);
  if (input.surgeries !== undefined) out.surgeries = cleanList(input.surgeries);
  if (input.familyHistory !== undefined) out.familyHistory = cleanText(input.familyHistory);
  if (input.currentMedications !== undefined) out.currentMedications = cleanList(input.currentMedications);
  if (input.lifestyle !== undefined) out.lifestyle = cleanText(input.lifestyle);
  if (input.gynecologicalObstetricHistory !== undefined) out.gynecologicalObstetricHistory = cleanText(input.gynecologicalObstetricHistory);
  if (input.notes !== undefined) out.notes = cleanText(input.notes);
  return out;
}

export async function getClinicalProfile(db: DbOrTx, tenantId: string, doctor: RecordDoctor, patientContactId: string) {
  await assertDoctorPatient(db, tenantId, doctor, patientContactId);
  const [row] = await db
    .select()
    .from(patientClinicalProfiles)
    .where(and(eq(patientClinicalProfiles.tenantId, tenantId), eq(patientClinicalProfiles.patientContactId, patientContactId)));
  return row ?? null;
}

export async function upsertClinicalProfile(db: DbOrTx, tenantId: string, doctor: RecordDoctor, patientContactId: string, input: ClinicalProfileInput) {
  await assertDoctorPatient(db, tenantId, doctor, patientContactId);
  const normalized = normalizeProfileInput(input);
  const set: Record<string, unknown> = { updatedBy: doctor.id, updatedAt: sql`now()` };
  for (const [k, v] of Object.entries(normalized)) if (v !== undefined) set[k] = v;
  const [row] = await db
    .insert(patientClinicalProfiles)
    .values({
      tenantId,
      patientContactId,
      bloodType: normalized.bloodType ?? null,
      chronicConditions: normalized.chronicConditions ?? [],
      surgeries: normalized.surgeries ?? [],
      familyHistory: normalized.familyHistory ?? null,
      currentMedications: normalized.currentMedications ?? [],
      lifestyle: normalized.lifestyle ?? null,
      gynecologicalObstetricHistory: normalized.gynecologicalObstetricHistory ?? null,
      notes: normalized.notes ?? null,
      updatedBy: doctor.id,
    })
    .onConflictDoUpdate({
      target: [patientClinicalProfiles.tenantId, patientClinicalProfiles.patientContactId],
      set,
    })
    .returning();
  await logAccess(db, tenantId, clientOf(doctor), 'update', 'patient_clinical_profile', row!.id);
  return row!;
}

// ---------------------------------------------------------------------------
// Specialty assessments
// ---------------------------------------------------------------------------
export interface SpecialtyAssessmentInput {
  specialty: ClinicalSpecialty;
  assessedAt?: string | undefined;
  data: unknown;
  notes?: string | undefined;
}

function meaningfulValue(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.some(meaningfulValue);
  if (value && typeof value === 'object') return Object.values(value).some(meaningfulValue);
  return false;
}

export async function createSpecialtyAssessment(
  db: DbOrTx,
  tenantId: string,
  doctor: RecordDoctor,
  patientContactId: string,
  input: SpecialtyAssessmentInput,
) {
  await assertDoctorPatient(db, tenantId, doctor, patientContactId);
  if (!doctor.clinicalDirector && doctor.specialty && input.specialty !== doctor.specialty) {
    throw new AppError('FORBIDDEN', 'O profissional só pode registrar avaliações da própria especialidade');
  }
  if (!input.data || typeof input.data !== 'object' || Array.isArray(input.data)) {
    throw new AppError('UNPROCESSABLE', 'Dados da avaliação inválidos');
  }
  const schema = SPECIALTY_ASSESSMENT_SCHEMAS[input.specialty];
  const parsed = schema.safeParse(input.data);
  if (!parsed.success) {
    throw new AppError('UNPROCESSABLE', 'Dados da avaliação incompatíveis com a especialidade', { issues: parsed.error.issues });
  }
  const data = parsed.data as Record<string, unknown>;
  if (!Object.values(data).some(meaningfulValue)) {
    throw new AppError('UNPROCESSABLE', 'Informe ao menos um campo da avaliação');
  }
  if (JSON.stringify(data).length > SPECIALTY_ASSESSMENT_MAX_CHARS) {
    throw new AppError('UNPROCESSABLE', `Avaliação excede o limite de ${SPECIALTY_ASSESSMENT_MAX_CHARS} caracteres`);
  }
  const assessedAt = input.assessedAt ? new Date(input.assessedAt) : new Date();
  if (Number.isNaN(assessedAt.getTime())) throw new AppError('UNPROCESSABLE', 'Data da avaliação inválida');
  const [row] = await mapCheckViolation(() =>
    db
      .insert(specialtyAssessments)
      .values({
        tenantId,
        patientContactId,
        professionalUserId: doctor.id,
        specialty: input.specialty,
        assessedAt,
        data,
        notes: input.notes?.trim() || null,
      })
      .returning(),
  );
  await logAccess(db, tenantId, clientOf(doctor), 'update', 'specialty_assessment', row!.id);
  return row!;
}

export async function listSpecialtyAssessments(
  db: DbOrTx,
  tenantId: string,
  doctor: RecordDoctor,
  patientContactId: string,
  filter: { specialty?: ClinicalSpecialty | undefined } = {},
) {
  await assertDoctorPatient(db, tenantId, doctor, patientContactId);
  const where = [eq(specialtyAssessments.tenantId, tenantId), eq(specialtyAssessments.patientContactId, patientContactId)];
  if (filter.specialty) where.push(eq(specialtyAssessments.specialty, filter.specialty));
  return db
    .select()
    .from(specialtyAssessments)
    .where(and(...where))
    .orderBy(desc(specialtyAssessments.assessedAt), desc(specialtyAssessments.createdAt))
    .limit(200);
}

// ---------------------------------------------------------------------------
// Clinical documents + public verification
// ---------------------------------------------------------------------------
export interface ClinicalDocumentInput {
  kind: ClinicalDocumentKind;
  title: string;
  body: unknown;
  issuedAt?: string | undefined;
}

export async function createClinicalDocument(
  db: DbOrTx,
  tenantId: string,
  doctor: RecordDoctor,
  patientContactId: string,
  input: ClinicalDocumentInput,
) {
  await assertDoctorPatient(db, tenantId, doctor, patientContactId);
  const title = input.title.trim();
  if (!title) throw new AppError('UNPROCESSABLE', 'Título do documento obrigatório');
  if (!input.body || typeof input.body !== 'object' || Array.isArray(input.body)) {
    throw new AppError('UNPROCESSABLE', 'Corpo do documento inválido');
  }
  const schema = CLINICAL_DOCUMENT_BODY_SCHEMAS[input.kind];
  const parsed = schema.safeParse(input.body);
  if (!parsed.success) {
    throw new AppError('UNPROCESSABLE', 'Corpo do documento inválido para o tipo', { issues: parsed.error.issues });
  }
  const body = parsed.data as Record<string, unknown>;
  if (!hasSubstantiveClinicalDocumentBody(input.kind, body)) {
    throw new AppError('UNPROCESSABLE', 'Documento sem conteúdo substantivo para o tipo');
  }
  if (JSON.stringify(body).length > CLINICAL_DOCUMENT_MAX_CHARS) {
    throw new AppError('UNPROCESSABLE', `Documento excede o limite de ${CLINICAL_DOCUMENT_MAX_CHARS} caracteres`);
  }
  const issuedAt = input.issuedAt ? new Date(input.issuedAt) : new Date();
  if (Number.isNaN(issuedAt.getTime())) throw new AppError('UNPROCESSABLE', 'Data de emissão inválida');
  const [row] = await mapCheckViolation(() =>
    db
      .insert(clinicalDocuments)
      .values({
        tenantId,
        patientContactId,
        doctorUserId: doctor.id,
        kind: input.kind,
        title,
        body,
        status: 'issued',
        issuedAt,
        verificationCode: randomUUID(),
      })
      .returning(),
  );
  await logAccess(db, tenantId, clientOf(doctor), 'update', 'clinical_document', row!.id);
  return row!;
}

export async function listClinicalDocuments(db: DbOrTx, tenantId: string, doctor: RecordDoctor, patientContactId: string) {
  await assertDoctorPatient(db, tenantId, doctor, patientContactId);
  return db
    .select()
    .from(clinicalDocuments)
    .where(and(eq(clinicalDocuments.tenantId, tenantId), eq(clinicalDocuments.patientContactId, patientContactId)))
    .orderBy(desc(clinicalDocuments.issuedAt), desc(clinicalDocuments.createdAt))
    .limit(200);
}

export async function cancelClinicalDocument(db: DbOrTx, tenantId: string, doctor: RecordDoctor, id: string) {
  const [doc] = await db.select().from(clinicalDocuments).where(and(eq(clinicalDocuments.tenantId, tenantId), eq(clinicalDocuments.id, id)));
  if (!doc || (!doctor.clinicalDirector && doc.doctorUserId !== doctor.id)) throw notFound('Documento');
  if (doc.status === 'cancelled') throw conflict('Documento já cancelado');
  const [row] = await db
    .update(clinicalDocuments)
    .set({ status: 'cancelled', updatedAt: sql`now()` })
    .where(and(eq(clinicalDocuments.tenantId, tenantId), eq(clinicalDocuments.id, id)))
    .returning();
  await logAccess(db, tenantId, clientOf(doctor), 'update', 'clinical_document', id);
  return row!;
}

/** Masks the patient name for public verification (initials only, never the full name). */
function maskPatientName(name: string | null | undefined): string | null {
  if (!name) return null;
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return null;
  return parts
    .slice(0, 2)
    .map((p) => `${p[0]!.toUpperCase()}***`)
    .join(' ');
}

/** Specialty of the issuer, or null when not registered (an admin without clinical specialty is not "physician"). */
function issuerSpecialty(value: string | null | undefined): ClinicalSpecialty | null {
  return value && (CLINICAL_SPECIALTIES as readonly string[]).includes(value) ? (value as ClinicalSpecialty) : null;
}

/**
 * Public QR verification: minimal non-sensitive data only. The free-text body, title
 * (certificate/report content, CID, diagnosis, reasons, exams) and identifiers are never returned.
 */
export async function getPublicClinicalDocument(db: DbOrTx, code: string) {
  const [row] = await db
    .select({
      kind: clinicalDocuments.kind,
      issuedAt: clinicalDocuments.issuedAt,
      status: clinicalDocuments.status,
      patientName: contacts.name,
      issuerName: users.name,
      issuerSpecialty: users.clinicalSpecialty,
    })
    .from(clinicalDocuments)
    .leftJoin(contacts, and(eq(contacts.tenantId, clinicalDocuments.tenantId), eq(contacts.id, clinicalDocuments.patientContactId)))
    .leftJoin(users, and(eq(users.tenantId, clinicalDocuments.tenantId), eq(users.id, clinicalDocuments.doctorUserId)))
    .where(eq(clinicalDocuments.verificationCode, code));
  if (!row) throw notFound('Documento');
  return {
    kind: row.kind,
    status: row.status,
    issuedAt: row.issuedAt,
    issuerName: row.issuerName ?? '',
    specialty: issuerSpecialty(row.issuerSpecialty),
    patientName: maskPatientName(row.patientName),
  };
}
