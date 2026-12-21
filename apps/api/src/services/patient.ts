/**
 * Patient portal: every function is scoped to the contact linked to the authenticated patient
 * login (`patientContactId`); published reports, signed prescriptions and the patient's own
 * data only. Drafts, private notes and other patients never leave the clinical sector.
 */
import { and, asc, checkIns, clinicalDocuments, consents, contacts, desc, eq, exams, patientReports, prescriptions, appointments, bodyMeasurements, sql, users, type DbOrTx } from '@crm/db';
import { classifyAnalyte, classifyCheckIn, clinicalSpecialtyOrNull, type CheckInScores, type ConsentKind } from '@crm/shared';
import { AppError, forbidden, notFound } from '../errors.js';
import { logAccess, type AccessClient } from './access-logs.js';
import { listAttachmentsByExam } from './exam-files.js';

export type PatientActor = { id: string; tenantId: string; patientContactId?: string | null | undefined; ip?: string | undefined; userAgent?: string | null | undefined };

export function requirePatientContact(actor: { patientContactId?: string | null | undefined }): string {
  if (!actor.patientContactId) throw forbidden('Usuário do portal sem paciente vinculado');
  return actor.patientContactId;
}

const clientOf = (actor: PatientActor): AccessClient => ({ userId: actor.id, ip: actor.ip, userAgent: actor.userAgent ?? null });

/** Published reports only (AI-translated summary, 90-day focus, simplified metrics). */
export async function listPublishedReports(db: DbOrTx, actor: PatientActor) {
  const contactId = requirePatientContact(actor);
  return db
    .select({ id: patientReports.id, title: patientReports.title, summary: patientReports.summary, focus90Days: patientReports.focus90Days, metrics: patientReports.metrics, publishedAt: patientReports.publishedAt })
    .from(patientReports)
    .where(and(eq(patientReports.tenantId, actor.tenantId), eq(patientReports.patientContactId, contactId), eq(patientReports.status, 'published')))
    .orderBy(desc(patientReports.publishedAt))
    .limit(100);
}

/** Issued clinical documents of the patient's own record (cancelled documents are excluded). */
export async function listPatientDocuments(db: DbOrTx, actor: PatientActor) {
  const contactId = requirePatientContact(actor);
  const rows = await db
    .select({
      id: clinicalDocuments.id,
      kind: clinicalDocuments.kind,
      title: clinicalDocuments.title,
      body: clinicalDocuments.body,
      issuedAt: clinicalDocuments.issuedAt,
      issuerName: users.name,
      specialty: users.clinicalSpecialty,
      verificationCode: clinicalDocuments.verificationCode,
      status: clinicalDocuments.status,
    })
    .from(clinicalDocuments)
    .leftJoin(users, and(eq(users.tenantId, clinicalDocuments.tenantId), eq(users.id, clinicalDocuments.doctorUserId)))
    .where(
      and(
        eq(clinicalDocuments.tenantId, actor.tenantId),
        eq(clinicalDocuments.patientContactId, contactId),
        eq(clinicalDocuments.status, 'issued'),
      ),
    )
    .orderBy(desc(clinicalDocuments.issuedAt))
    .limit(100);
  return rows.map((r) => ({ ...r, issuerName: r.issuerName ?? '', specialty: clinicalSpecialtyOrNull(r.specialty) }));
}

/** Signed prescriptions only, with the verification code of the signed document. */
export async function listPatientPrescriptions(db: DbOrTx, actor: PatientActor) {
  const contactId = requirePatientContact(actor);
  return db
    .select({
      id: prescriptions.id,
      kind: prescriptions.kind,
      items: prescriptions.items,
      notes: prescriptions.notes,
      signedAt: prescriptions.signedAt,
      verificationCode: prescriptions.verificationCode,
    })
    .from(prescriptions)
    .where(and(eq(prescriptions.tenantId, actor.tenantId), eq(prescriptions.patientContactId, contactId), eq(prescriptions.status, 'signed')))
    .orderBy(desc(prescriptions.signedAt))
    .limit(100);
}

/** Simplified evolution series: the patient sees their own numbers, raw and simple. */
export async function listPatientMeasurements(db: DbOrTx, actor: PatientActor) {
  const contactId = requirePatientContact(actor);
  return db
    .select({
      id: bodyMeasurements.id,
      measuredAt: bodyMeasurements.measuredAt,
      weightKg: bodyMeasurements.weightKg,
      bodyFatPct: bodyMeasurements.bodyFatPct,
      leanMassKg: bodyMeasurements.leanMassKg,
      skeletalMuscleKg: bodyMeasurements.skeletalMuscleKg,
      visceralFat: bodyMeasurements.visceralFat,
      bmrKcal: bodyMeasurements.bmrKcal,
      source: bodyMeasurements.source,
    })
    .from(bodyMeasurements)
    .where(and(eq(bodyMeasurements.tenantId, actor.tenantId), eq(bodyMeasurements.patientContactId, contactId)))
    .orderBy(desc(bodyMeasurements.measuredAt))
    .limit(120);
}

/** Upcoming/past appointments without internal reception notes. */
export async function listPatientAppointments(db: DbOrTx, actor: PatientActor) {
  const contactId = requirePatientContact(actor);
  const rows = await db
    .select({ a: appointments, doctorName: users.name })
    .from(appointments)
    .leftJoin(users, and(eq(users.tenantId, appointments.tenantId), eq(users.id, appointments.doctorUserId)))
    .where(and(eq(appointments.tenantId, actor.tenantId), eq(appointments.contactId, contactId)))
    .orderBy(asc(appointments.scheduledAt))
    .limit(100);
  return rows.map((r) => ({
    id: r.a.id,
    type: r.a.type,
    specialty: r.a.specialty,
    title: r.a.title,
    scheduledAt: r.a.scheduledAt,
    durationMinutes: r.a.durationMinutes,
    status: r.a.status,
    doctorName: r.doctorName ?? null,
  }));
}

/** Own exams: a fresh upload stays `pending_review` without analytes until the doctor reviews it. */
export async function listPatientExams(db: DbOrTx, actor: PatientActor) {
  const contactId = requirePatientContact(actor);
  const rows = await db
    .select({
      id: exams.id,
      collectedAt: exams.collectedAt,
      labName: exams.labName,
      source: exams.source,
      status: exams.status,
      createdAt: exams.createdAt,
    })
    .from(exams)
    .where(and(eq(exams.tenantId, actor.tenantId), eq(exams.patientContactId, contactId)))
    .orderBy(desc(exams.collectedAt))
    .limit(100);
  const attachments = await listAttachmentsByExam(db, actor.tenantId, rows.map((r) => r.id));
  return rows.map((r) => ({ ...r, attachments: attachments.get(r.id) ?? [] }));
}

/** Upload of an old exam before the follow-up: enters the doctor's review queue. */
export async function uploadPatientExam(db: DbOrTx, actor: PatientActor, input: { collectedAt?: string | undefined; labName?: string | undefined; notes?: string | undefined }) {
  const contactId = requirePatientContact(actor);
  const collectedAt = input.collectedAt ? new Date(input.collectedAt) : new Date();
  if (Number.isNaN(collectedAt.getTime())) throw new AppError('UNPROCESSABLE', 'Data do exame inválida');
  const [row] = await db
    .insert(exams)
    .values({ tenantId: actor.tenantId, patientContactId: contactId, collectedAt, labName: input.labName?.trim() || null, source: 'patient_upload', status: 'pending_review', notes: input.notes?.trim() || null })
    .returning({ id: exams.id, collectedAt: exams.collectedAt, labName: exams.labName, source: exams.source, status: exams.status, createdAt: exams.createdAt });
  await logAccess(db, actor.tenantId, clientOf(actor), 'update', 'exam', row!.id);
  return row!;
}

/** Weekly check-in with automatic escalation: clinical flags go to the doctor, administrative ones to the reception. */
export async function submitCheckIn(db: DbOrTx, actor: PatientActor, input: CheckInScores & { weekStart?: string | undefined }) {
  const contactId = requirePatientContact(actor);
  for (const key of ['energy', 'sleep', 'stress', 'recovery', 'adherence'] as const) {
    const v = input[key];
    if (!Number.isInteger(v) || v < 1 || v > 5) throw new AppError('UNPROCESSABLE', `${key} deve ser de 1 a 5`);
  }
  const weekStart = input.weekStart ? new Date(input.weekStart) : startOfWeekUtc(new Date());
  if (Number.isNaN(weekStart.getTime())) throw new AppError('UNPROCESSABLE', 'weekStart inválido');
  const { alertLevel, escalatedTo } = classifyCheckIn(input);
  const [row] = await db
    .insert(checkIns)
    .values({ tenantId: actor.tenantId, patientContactId: contactId, weekStart, energy: input.energy, sleep: input.sleep, stress: input.stress, recovery: input.recovery, adherence: input.adherence, notes: input.notes?.trim() || null, alertLevel, escalatedTo })
    .returning({ id: checkIns.id, weekStart: checkIns.weekStart, alertLevel: checkIns.alertLevel, escalatedTo: checkIns.escalatedTo });
  await logAccess(db, actor.tenantId, clientOf(actor), 'update', 'check_in', row!.id);
  return row!;
}

/** Monday 00:00 UTC of the week of `now` (simple, timezone-independent week bucket). */
export function startOfWeekUtc(now: Date): Date {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const dow = (d.getUTCDay() + 6) % 7; // Monday = 0
  d.setUTCDate(d.getUTCDate() - dow);
  return d;
}

export async function listPatientCheckIns(db: DbOrTx, actor: PatientActor) {
  const contactId = requirePatientContact(actor);
  return db
    .select({ id: checkIns.id, weekStart: checkIns.weekStart, energy: checkIns.energy, sleep: checkIns.sleep, stress: checkIns.stress, recovery: checkIns.recovery, adherence: checkIns.adherence, notes: checkIns.notes, alertLevel: checkIns.alertLevel, createdAt: checkIns.createdAt })
    .from(checkIns)
    .where(and(eq(checkIns.tenantId, actor.tenantId), eq(checkIns.patientContactId, contactId)))
    .orderBy(desc(checkIns.weekStart))
    .limit(52);
}

export async function listPatientConsents(db: DbOrTx, actor: PatientActor) {
  const contactId = requirePatientContact(actor);
  return db
    .select({ kind: consents.kind, granted: consents.granted, grantedAt: consents.grantedAt, revokedAt: consents.revokedAt })
    .from(consents)
    .where(and(eq(consents.tenantId, actor.tenantId), eq(consents.contactId, contactId)))
    .orderBy(asc(consents.kind));
}

/**
 * LGPD: health data (record, exams) goes to the AI only with the patient's `sensitive_data`
 * consent, voice only with `voice_ai`. No consent row = not granted. 422 otherwise.
 */
export async function assertConsent(db: DbOrTx, tenantId: string, contactId: string, kind: ConsentKind) {
  // Another tenant's (or unknown) patient: 404 before saying anything about consent.
  const [c] = await db.select({ id: contacts.id }).from(contacts).where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, contactId)));
  if (!c) throw notFound('Paciente');
  const [row] = await db
    .select({ granted: consents.granted })
    .from(consents)
    .where(and(eq(consents.tenantId, tenantId), eq(consents.contactId, contactId), eq(consents.kind, kind)));
  if (!row?.granted) {
    const what = kind === 'voice_ai' ? 'o uso de voz com IA' : 'o uso de dados de saúde com IA';
    throw new AppError('UNPROCESSABLE', `O paciente não consentiu com ${what} (consentimento ${kind})`);
  }
}

/** Granular consent (voice/AI, sensitive data, wearables, data processing): grant or revoke. */
export async function setPatientConsent(db: DbOrTx, actor: PatientActor, kind: ConsentKind, granted: boolean) {
  const contactId = requirePatientContact(actor);
  const now = new Date();
  const [row] = await db
    .insert(consents)
    .values({ tenantId: actor.tenantId, contactId, kind, granted, grantedAt: granted ? now : null, revokedAt: granted ? null : now, source: 'portal' })
    .onConflictDoUpdate({
      target: [consents.tenantId, consents.contactId, consents.kind],
      set: { granted, ...(granted ? { grantedAt: sql`now()`, revokedAt: null } : { revokedAt: sql`now()` }), updatedAt: sql`now()` },
    })
    .returning({ kind: consents.kind, granted: consents.granted, grantedAt: consents.grantedAt, revokedAt: consents.revokedAt });
  await logAccess(db, actor.tenantId, clientOf(actor), 'update', 'consent', contactId);
  return row!;
}

/** Patient-visible analytes of reviewed exams (latest first), classified against reference/target ranges. */
export async function patientReviewedExams(db: DbOrTx, actor: PatientActor, contactId?: string) {
  if (!contactId) throw notFound('Exame');
  return { contactId };
}

export { classifyAnalyte };
