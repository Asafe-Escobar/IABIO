/**
 * Clinical CRM + PEP: reception/management (commercial) and clinical (doctor) services.
 * Sector isolation lives here and in plugins/auth.ts: the reception side never returns
 * clinical content (note text, answers, scores); doctors only reach their own patients
 * (or every patient when clinical director).
 */
import { randomUUID } from 'node:crypto';
import {
  allergies,
  anamnesisForms,
  clinicalAiAnalyses,
  clinicalDocuments,
  and,
  appointments,
  asc,
  bodyMeasurements,
  carePackages,
  checkIns,
  clinicalNotes,
  contacts,
  desc,
  eq,
  exams,
  examAnalytes,
  evolutionReadings,
  inArray,
  isNull,
  ne,
  patientReports,
  payments,
  prescriptions,
  specialtyAssessments,
  sql,
  users,
  vitalSigns,
  waitlistEntries,
  type DbOrTx,
} from '@crm/db';
import {
  APPOINTMENT_DEFAULT_MINUTES,
  clinicalSpecialtyOf,
  classifyAnalyte,
  checkPrescriptionSafety,
  isValidIcd10,
  type AllergySeverity,
  type AppointmentStatus,
  type AppointmentType,
  type CdsAlert,
  type ClinicalNoteStatus,
  type ClinicalSpecialty,
  type ExamSource,
  type MeasurementSource,
  type PackageStatus,
  type PaymentMethod,
  type PrescriptionItem,
  type PrescriptionKind,
  type PrescriptionStatus,
  type WaitlistStatus,
} from '@crm/shared';
import type { UserRole } from '@crm/shared';
import { AppError, conflict, forbidden, notFound } from '../errors.js';
import { rowsOf } from '../lib/db-rows.js';
import { PG, pgErrorCode } from '../lib/pg-errors.js';
import { logAccess, type AccessClient } from './access-logs.js';
import { listAttachmentsByExam } from './exam-files.js';

export interface ClinicalActor {
  id: string;
  role: UserRole;
  clinicalDirector?: boolean | undefined;
  ip?: string | undefined;
  userAgent?: string | null | undefined;
}

const clientOf = (actor: Pick<ClinicalActor, 'id' | 'ip' | 'userAgent'>): AccessClient => ({ userId: actor.id, ip: actor.ip, userAgent: actor.userAgent ?? null });

// ---------------------------------------------------------------------------
// Shared guards
// ---------------------------------------------------------------------------
export async function assertContact(db: DbOrTx, tenantId: string, contactId: string) {
  const [c] = await db.select({ id: contacts.id }).from(contacts).where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, contactId)));
  if (!c) throw notFound('Contato');
  return c;
}

async function assertDoctor(db: DbOrTx, tenantId: string, doctorUserId: string) {
  const [d] = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.tenantId, tenantId), eq(users.id, doctorUserId), eq(users.role, 'doctor'), eq(users.active, true)));
  if (!d) throw new AppError('UNPROCESSABLE', 'Médico inválido para esta instituição');
  return d;
}

/** True when the doctor is the patient's physician (has an appointment or authored a note); directors see everyone. */
export async function isDoctorPatient(db: DbOrTx, tenantId: string, doctor: { id: string; clinicalDirector?: boolean | undefined }, contactId: string): Promise<boolean> {
  const [c] = await db.select({ id: contacts.id }).from(contacts).where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, contactId)));
  if (!c) return false;
  if (doctor.clinicalDirector) return true;
  // Integrated patient map: every clinical professional of the clinic reaches any patient who
  // has a clinical relation with the clinic (the patient goes through doctor, nutritionist, nurse).
  const rows = await db.execute(sql`
    select 1 from appointments where tenant_id = ${tenantId} and contact_id = ${contactId}
    union all select 1 from clinical_notes where tenant_id = ${tenantId} and patient_contact_id = ${contactId}
    union all select 1 from exams where tenant_id = ${tenantId} and patient_contact_id = ${contactId}
    union all select 1 from vital_signs where tenant_id = ${tenantId} and patient_contact_id = ${contactId}
    union all select 1 from specialty_assessments where tenant_id = ${tenantId} and patient_contact_id = ${contactId}
    union all select 1 from clinical_documents where tenant_id = ${tenantId} and patient_contact_id = ${contactId}
    limit 1
  `);
  return rowsOf(rows).length > 0;
}

export async function assertDoctorPatient(db: DbOrTx, tenantId: string, doctor: { id: string; clinicalDirector?: boolean | undefined }, contactId: string) {
  if (!(await isDoctorPatient(db, tenantId, doctor, contactId))) throw notFound('Paciente');
}

// ---------------------------------------------------------------------------
// Reception / management: appointments, waitlist, anamnesis status, packages, payments
// ---------------------------------------------------------------------------
export interface AppointmentInput {
  contactId: string;
  doctorUserId?: string | undefined;
  type: AppointmentType;
  specialty?: string | undefined;
  title?: string | undefined;
  scheduledAt: string;
  durationMinutes?: number | undefined;
  notes?: string | undefined;
}

interface ScheduleClash {
  id: string;
  scheduledAt: Date;
  durationMinutes: number;
  doctorUserId: string | null;
}

function failScheduleConflict(clash: ScheduleClash | null, fallback?: { doctorUserId?: string | null; scheduledAt?: Date; durationMinutes?: number }): never {
  if (clash) {
    throw conflict('Profissional já tem consulta nesse horário', {
      conflict: { id: clash.id, scheduledAt: clash.scheduledAt, durationMinutes: clash.durationMinutes, doctorUserId: clash.doctorUserId },
      appointmentId: clash.id,
      scheduledAt: clash.scheduledAt,
      durationMinutes: clash.durationMinutes,
    });
  }
  throw conflict('Profissional já tem consulta nesse horário', {
    conflict: null,
    ...(fallback?.doctorUserId ? { doctorUserId: fallback.doctorUserId } : {}),
    ...(fallback?.scheduledAt ? { scheduledAt: fallback.scheduledAt } : {}),
    ...(fallback?.durationMinutes !== undefined ? { durationMinutes: fallback.durationMinutes } : {}),
  });
}

async function findScheduleConflict(
  db: DbOrTx,
  tenantId: string,
  params: { doctorUserId: string; start: Date; durationMinutes: number; excludeId?: string | undefined },
): Promise<ScheduleClash | null> {
  const end = new Date(params.start.getTime() + params.durationMinutes * 60_000);
  const where = [
    eq(appointments.tenantId, tenantId),
    eq(appointments.doctorUserId, params.doctorUserId),
    inArray(appointments.status, ['scheduled', 'confirmed']),
    sql`${appointments.scheduledAt} < ${end.toISOString()}::timestamptz`,
    sql`${appointments.scheduledAt} + (${appointments.durationMinutes} * interval '1 minute') > ${params.start.toISOString()}::timestamptz`,
  ];
  if (params.excludeId) where.push(ne(appointments.id, params.excludeId));
  const [clash] = await db
    .select({
      id: appointments.id,
      scheduledAt: appointments.scheduledAt,
      durationMinutes: appointments.durationMinutes,
      doctorUserId: appointments.doctorUserId,
    })
    .from(appointments)
    .where(and(...where))
    .orderBy(asc(appointments.scheduledAt))
    .limit(1);
  return clash ?? null;
}

/** Serializes bookings of the same doctor (per tenant) inside the transaction (PGlite and Postgres). */
async function lockDoctorSchedule(tx: DbOrTx, tenantId: string, doctorUserId: string) {
  const key = `${tenantId}:${doctorUserId}`;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key}::text))`);
}

export async function createAppointment(db: DbOrTx, tenantId: string, actorId: string, input: AppointmentInput) {
  await assertContact(db, tenantId, input.contactId);
  if (input.doctorUserId) await assertDoctor(db, tenantId, input.doctorUserId);
  const scheduledAt = new Date(input.scheduledAt);
  if (Number.isNaN(scheduledAt.getTime())) throw new AppError('UNPROCESSABLE', 'Data da consulta inválida');
  const duration = input.durationMinutes ?? APPOINTMENT_DEFAULT_MINUTES[input.type];
  const doctorUserId = input.doctorUserId ?? null;
  try {
    return await db.transaction(async (tx) => {
      if (doctorUserId) {
        await lockDoctorSchedule(tx, tenantId, doctorUserId);
        const clash = await findScheduleConflict(tx, tenantId, { doctorUserId, start: scheduledAt, durationMinutes: duration });
        if (clash) failScheduleConflict(clash);
      }
      const [row] = await tx
        .insert(appointments)
        .values({
          tenantId,
          contactId: input.contactId,
          doctorUserId,
          type: input.type,
          specialty: input.specialty?.trim() || null,
          title: input.title?.trim() || null,
          scheduledAt,
          durationMinutes: duration,
          notes: input.notes?.trim() || null,
          createdBy: actorId,
        })
        .returning();
      return row!;
    });
  } catch (err) {
    if (pgErrorCode(err) === PG.exclusionViolation) {
      const clash = doctorUserId ? await findScheduleConflict(db, tenantId, { doctorUserId, start: scheduledAt, durationMinutes: duration }) : null;
      failScheduleConflict(clash, { doctorUserId, scheduledAt, durationMinutes: duration });
    }
    throw err;
  }
}

export async function listAppointments(db: DbOrTx, tenantId: string, filter: { contactId?: string | undefined; doctorUserId?: string | undefined; from?: string | undefined; to?: string | undefined } = {}) {
  const where = [eq(appointments.tenantId, tenantId)];
  if (filter.contactId) where.push(eq(appointments.contactId, filter.contactId));
  if (filter.doctorUserId) where.push(eq(appointments.doctorUserId, filter.doctorUserId));
  if (filter.from) where.push(sql`${appointments.scheduledAt} >= ${new Date(filter.from).toISOString()}::timestamptz`);
  if (filter.to) where.push(sql`${appointments.scheduledAt} < ${new Date(filter.to).toISOString()}::timestamptz`);
  const rows = await db
    .select({
      a: appointments,
      contactName: contacts.name,
      doctorName: users.name,
    })
    .from(appointments)
    .leftJoin(contacts, and(eq(contacts.tenantId, appointments.tenantId), eq(contacts.id, appointments.contactId)))
    .leftJoin(users, and(eq(users.tenantId, appointments.tenantId), eq(users.id, appointments.doctorUserId)))
    .where(and(...where))
    .orderBy(asc(appointments.scheduledAt))
    .limit(300);
  return rows.map((r) => ({ ...r.a, contactName: r.contactName ?? null, doctorName: r.doctorName ?? null }));
}

export async function updateAppointment(
  db: DbOrTx,
  tenantId: string,
  id: string,
  input: { scheduledAt?: string | undefined; durationMinutes?: number | undefined; status?: AppointmentStatus | undefined; notes?: string | undefined; doctorUserId?: string | null | undefined },
) {
  if (input.doctorUserId) await assertDoctor(db, tenantId, input.doctorUserId);
  const attempt: { current: { doctorUserId: string; start: Date; durationMinutes: number } | null } = { current: null };
  try {
    return await db.transaction(async (tx) => {
      const [existing] = await tx
        .select({ id: appointments.id, scheduledAt: appointments.scheduledAt, durationMinutes: appointments.durationMinutes, status: appointments.status, doctorUserId: appointments.doctorUserId })
        .from(appointments)
        .where(and(eq(appointments.tenantId, tenantId), eq(appointments.id, id)));
      if (!existing) throw notFound('Consulta');
      const set: Record<string, unknown> = { updatedAt: sql`now()` };
      let nextStart = existing.scheduledAt;
      if (input.scheduledAt !== undefined) {
        const d = new Date(input.scheduledAt);
        if (Number.isNaN(d.getTime())) throw new AppError('UNPROCESSABLE', 'Data da consulta inválida');
        set.scheduledAt = d;
        nextStart = d;
      }
      let nextDuration = existing.durationMinutes;
      if (input.durationMinutes !== undefined) {
        if (input.durationMinutes <= 0) throw new AppError('UNPROCESSABLE', 'Duração precisa ser positiva');
        set.durationMinutes = input.durationMinutes;
        nextDuration = input.durationMinutes;
      }
      if (input.status !== undefined) set.status = input.status;
      if (input.notes !== undefined) set.notes = input.notes.trim() || null;
      if (input.doctorUserId !== undefined) set.doctorUserId = input.doctorUserId;
      const nextStatus = input.status ?? existing.status;
      const nextDoctor = input.doctorUserId !== undefined ? input.doctorUserId : existing.doctorUserId;
      const relevantChange =
        input.scheduledAt !== undefined || input.durationMinutes !== undefined || input.doctorUserId !== undefined || input.status !== undefined;
      if (relevantChange && nextDoctor && (nextStatus === 'scheduled' || nextStatus === 'confirmed')) {
        attempt.current = { doctorUserId: nextDoctor, start: nextStart, durationMinutes: nextDuration };
        await lockDoctorSchedule(tx, tenantId, nextDoctor);
        const clash = await findScheduleConflict(tx, tenantId, {
          doctorUserId: nextDoctor,
          start: nextStart,
          durationMinutes: nextDuration,
          excludeId: id,
        });
        if (clash) failScheduleConflict(clash);
      }
      const [row] = await tx.update(appointments).set(set).where(and(eq(appointments.tenantId, tenantId), eq(appointments.id, id))).returning();
      if (!row) throw notFound('Consulta');
      return row;
    });
  } catch (err) {
    if (pgErrorCode(err) === PG.exclusionViolation) {
      const attempted = attempt.current;
      const clash = attempted ? await findScheduleConflict(db, tenantId, { ...attempted, excludeId: id }) : null;
      failScheduleConflict(clash, attempted ?? undefined);
    }
    throw err;
  }
}

export async function listDoctors(db: DbOrTx, tenantId: string) {
  const rows = await db
    .select({ id: users.id, name: users.name, clinicalDirector: users.clinicalDirector, clinicalSpecialty: users.clinicalSpecialty })
    .from(users)
    .where(and(eq(users.tenantId, tenantId), eq(users.role, 'doctor'), eq(users.active, true)))
    .orderBy(asc(users.name));
  return rows.map((r) => ({ id: r.id, name: r.name, clinicalDirector: r.clinicalDirector, specialty: clinicalSpecialtyOf(r.clinicalSpecialty) }));
}

export async function createWaitlistEntry(db: DbOrTx, tenantId: string, actorId: string, input: { contactId: string; specialty?: string | undefined; priority?: number | undefined; notes?: string | undefined }) {
  await assertContact(db, tenantId, input.contactId);
  const [row] = await db
    .insert(waitlistEntries)
    .values({
      tenantId,
      contactId: input.contactId,
      specialty: input.specialty?.trim() || null,
      priority: input.priority ?? 0,
      notes: input.notes?.trim() || null,
      createdBy: actorId,
    })
    .returning();
  return row!;
}

export async function listWaitlist(db: DbOrTx, tenantId: string, status?: WaitlistStatus | undefined) {
  const where = [eq(waitlistEntries.tenantId, tenantId)];
  if (status) where.push(eq(waitlistEntries.status, status));
  const rows = await db
    .select({ w: waitlistEntries, contactName: contacts.name })
    .from(waitlistEntries)
    .leftJoin(contacts, and(eq(contacts.tenantId, waitlistEntries.tenantId), eq(contacts.id, waitlistEntries.contactId)))
    .where(and(...where))
    .orderBy(desc(waitlistEntries.priority), asc(waitlistEntries.createdAt))
    .limit(300);
  return rows.map((r) => ({ ...r.w, contactName: r.contactName ?? null }));
}

export async function updateWaitlistEntry(db: DbOrTx, tenantId: string, id: string, status: WaitlistStatus) {
  const [row] = await db
    .update(waitlistEntries)
    .set({ status, updatedAt: sql`now()` })
    .where(and(eq(waitlistEntries.tenantId, tenantId), eq(waitlistEntries.id, id)))
    .returning();
  if (!row) throw notFound('Entrada da fila de espera');
  return row;
}

/** Issues the pre-consultation anamnesis link. Returns only status metadata (never answers). */
export async function createAnamnesisForm(db: DbOrTx, tenantId: string, input: { contactId: string; appointmentId?: string | undefined }) {
  await assertContact(db, tenantId, input.contactId);
  if (input.appointmentId) {
    const [a] = await db.select({ id: appointments.id }).from(appointments).where(and(eq(appointments.tenantId, tenantId), eq(appointments.id, input.appointmentId), eq(appointments.contactId, input.contactId)));
    if (!a) throw notFound('Consulta');
  }
  const [row] = await db
    .insert(anamnesisForms)
    .values({ tenantId, contactId: input.contactId, appointmentId: input.appointmentId ?? null })
    .returning({ id: anamnesisForms.id, contactId: anamnesisForms.contactId, appointmentId: anamnesisForms.appointmentId, token: anamnesisForms.token, status: anamnesisForms.status, sentAt: anamnesisForms.sentAt, filledAt: anamnesisForms.filledAt });
  return { ...row!, path: `/anamnese/${row!.token}` };
}

/** Reception view: status only. `answers` is deliberately never selected here. */
export async function listAnamnesisForms(db: DbOrTx, tenantId: string, contactId?: string | undefined) {
  const where = [eq(anamnesisForms.tenantId, tenantId)];
  if (contactId) where.push(eq(anamnesisForms.contactId, contactId));
  return db
    .select({
      id: anamnesisForms.id,
      contactId: anamnesisForms.contactId,
      appointmentId: anamnesisForms.appointmentId,
      status: anamnesisForms.status,
      sentAt: anamnesisForms.sentAt,
      filledAt: anamnesisForms.filledAt,
    })
    .from(anamnesisForms)
    .where(and(...where))
    .orderBy(desc(anamnesisForms.sentAt))
    .limit(200);
}

/** Public link: fills the form once. Answers are clinical content (read only by the clinical sector). */
/** The patient link works for 7 days after it is created; afterwards it is treated as unknown. */
export const ANAMNESIS_LINK_DAYS = 7;
const linkAlive = sql`${anamnesisForms.createdAt} > now() - make_interval(days => ${ANAMNESIS_LINK_DAYS})`;

export async function getAnamnesisStatus(db: DbOrTx, token: string) {
  const [row] = await db.select({ status: anamnesisForms.status }).from(anamnesisForms).where(and(eq(anamnesisForms.token, token), linkAlive));
  if (!row) throw notFound('Anamnese');
  return row;
}

/** Public capability link (secret token): fills the form once, no login. Answers go to the clinical sector only. */
export async function submitAnamnesis(db: DbOrTx, token: string, answers: Record<string, unknown>) {
  const [row] = await db
    .update(anamnesisForms)
    .set({ status: 'filled', answers, filledAt: sql`now()`, updatedAt: sql`now()` })
    .where(and(eq(anamnesisForms.token, token), eq(anamnesisForms.status, 'pending'), linkAlive))
    .returning({ id: anamnesisForms.id, status: anamnesisForms.status, filledAt: anamnesisForms.filledAt });
  if (!row) {
    const [existing] = await db.select({ id: anamnesisForms.id }).from(anamnesisForms).where(and(eq(anamnesisForms.token, token), linkAlive));
    if (existing) throw conflict('Anamnese já preenchida');
    throw notFound('Anamnese');
  }
  return row;
}

export async function createPackage(db: DbOrTx, tenantId: string, input: { contactId: string; name: string; totalSessions: number; priceCents: number; validUntil?: string | undefined }) {
  await assertContact(db, tenantId, input.contactId);
  if (input.totalSessions <= 0) throw new AppError('UNPROCESSABLE', 'Pacote precisa de ao menos uma sessão');
  if (input.priceCents < 0) throw new AppError('UNPROCESSABLE', 'Valor inválido');
  const [row] = await db
    .insert(carePackages)
    .values({ tenantId, contactId: input.contactId, name: input.name.trim(), totalSessions: input.totalSessions, priceCents: input.priceCents, validUntil: input.validUntil ? new Date(input.validUntil) : null })
    .returning();
  return row!;
}

export async function listPackages(db: DbOrTx, tenantId: string, contactId?: string | undefined) {
  const where = [eq(carePackages.tenantId, tenantId)];
  if (contactId) where.push(eq(carePackages.contactId, contactId));
  return db.select().from(carePackages).where(and(...where)).orderBy(desc(carePackages.createdAt)).limit(200);
}

export async function updatePackageStatus(db: DbOrTx, tenantId: string, id: string, status: PackageStatus) {
  const [row] = await db.update(carePackages).set({ status, updatedAt: sql`now()` }).where(and(eq(carePackages.tenantId, tenantId), eq(carePackages.id, id))).returning();
  if (!row) throw notFound('Pacote');
  return row;
}

export async function createPayment(db: DbOrTx, tenantId: string, actorId: string, input: { contactId: string; appointmentId?: string | undefined; packageId?: string | undefined; amountCents: number; method: PaymentMethod; description?: string | undefined }) {
  await assertContact(db, tenantId, input.contactId);
  if (input.amountCents < 0) throw new AppError('UNPROCESSABLE', 'Valor inválido');
  const [row] = await db
    .insert(payments)
    .values({ tenantId, contactId: input.contactId, appointmentId: input.appointmentId ?? null, packageId: input.packageId ?? null, amountCents: input.amountCents, method: input.method, description: input.description?.trim() || null, createdBy: actorId })
    .returning();
  return row!;
}

/** Marks a pending payment as paid (the real Pix/card gateway and NFS-e are external integrations). */
export async function confirmPayment(db: DbOrTx, tenantId: string, id: string) {
  const code = `REC-${randomUUID().replace(/-/g, '').slice(0, 10).toUpperCase()}`;
  const [row] = await db
    .update(payments)
    .set({ status: 'paid', paidAt: sql`now()`, receiptNumber: code, updatedAt: sql`now()` })
    .where(and(eq(payments.tenantId, tenantId), eq(payments.id, id), eq(payments.status, 'pending')))
    .returning();
  if (!row) {
    const [existing] = await db.select({ id: payments.id }).from(payments).where(and(eq(payments.tenantId, tenantId), eq(payments.id, id)));
    if (existing) throw conflict('Pagamento não está pendente');
    throw notFound('Pagamento');
  }
  await db.update(carePackages).set({ updatedAt: sql`now()` }).where(and(eq(carePackages.tenantId, tenantId), eq(carePackages.id, row.packageId ?? '00000000-0000-0000-0000-000000000000')));
  return row;
}

export async function listPayments(db: DbOrTx, tenantId: string, contactId?: string | undefined) {
  const where = [eq(payments.tenantId, tenantId)];
  if (contactId) where.push(eq(payments.contactId, contactId));
  return db.select().from(payments).where(and(...where)).orderBy(desc(payments.createdAt)).limit(200);
}

// ---------------------------------------------------------------------------
// Check-in alerts
// ---------------------------------------------------------------------------
/** Reception sees only administrative alerts (escalatedTo = 'reception'); scores and notes of clinical alerts never appear. */
export async function listReceptionAlerts(db: DbOrTx, tenantId: string) {
  const rows = await db
    .select({ c: checkIns, contactName: contacts.name })
    .from(checkIns)
    .leftJoin(contacts, and(eq(contacts.tenantId, checkIns.tenantId), eq(contacts.id, checkIns.patientContactId)))
    .where(and(eq(checkIns.tenantId, tenantId), eq(checkIns.escalatedTo, 'reception'), isNull(checkIns.handledAt)))
    .orderBy(desc(checkIns.weekStart))
    .limit(100);
  return rows.map((r) => ({ id: r.c.id, contactId: r.c.patientContactId, contactName: r.contactName ?? null, weekStart: r.c.weekStart, notes: r.c.notes, handledAt: r.c.handledAt }));
}

/** Doctor sees clinical alerts with scores. */
export async function listDoctorAlerts(db: DbOrTx, tenantId: string) {
  const rows = await db
    .select({ c: checkIns, contactName: contacts.name })
    .from(checkIns)
    .leftJoin(contacts, and(eq(contacts.tenantId, checkIns.tenantId), eq(contacts.id, checkIns.patientContactId)))
    .where(and(eq(checkIns.tenantId, tenantId), eq(checkIns.escalatedTo, 'doctor'), isNull(checkIns.handledAt)))
    .orderBy(desc(checkIns.weekStart))
    .limit(100);
  return rows.map((r) => ({ ...r.c, contactName: r.contactName ?? null }));
}

export async function handleAlert(db: DbOrTx, tenantId: string, id: string, escalatedTo: 'reception' | 'doctor', actorId: string) {
  const [row] = await db
    .update(checkIns)
    .set({ handledAt: sql`now()`, handledBy: actorId, updatedAt: sql`now()` })
    .where(and(eq(checkIns.tenantId, tenantId), eq(checkIns.id, id), eq(checkIns.escalatedTo, escalatedTo), isNull(checkIns.handledAt)))
    .returning({ id: checkIns.id });
  if (!row) throw notFound('Alerta');
  return row;
}

// ---------------------------------------------------------------------------
// Clinical sector (doctor)
// ---------------------------------------------------------------------------
export async function listDoctorPatients(db: DbOrTx, tenantId: string, _doctor: { id: string; clinicalDirector?: boolean | undefined }) {
  void _doctor;
  // The patient's map is shared by the whole clinical team (doctor, nutritionist, nurse).
  const rows = await db.execute(sql`
    select c.id, c.name from contacts c
    where c.tenant_id = ${tenantId} and (
      c.id in (select patient_contact_id from clinical_notes where tenant_id = ${tenantId})
      or c.id in (select contact_id from appointments where tenant_id = ${tenantId} and doctor_user_id is not null)
      or c.id in (select patient_contact_id from exams where tenant_id = ${tenantId})
    )
    order by c.name nulls last, c.created_at
    limit 200
  `);
  return rowsOf<{ id: string; name: string | null }>(rows);
}

export async function createClinicalNote(
  db: DbOrTx,
  tenantId: string,
  doctor: { id: string; clinicalDirector?: boolean | undefined },
  contactId: string,
  input: {
    subjective?: string | undefined;
    objective?: string | undefined;
    assessment?: string | undefined;
    plan?: string | undefined;
    physicalExam?: string | undefined;
    hypotheses?: string[] | undefined;
    icdCodes?: string[] | undefined;
    privateNotes?: string | undefined;
    appointmentId?: string | undefined;
  },
) {
  await assertDoctorPatient(db, tenantId, doctor, contactId);
  const icdCodes = normalizeIcdCodes(input.icdCodes ?? []);
  const [row] = await db
    .insert(clinicalNotes)
    .values({
      tenantId,
      patientContactId: contactId,
      doctorUserId: doctor.id,
      appointmentId: input.appointmentId ?? null,
      subjective: input.subjective ?? '',
      objective: input.objective ?? '',
      assessment: input.assessment ?? '',
      plan: input.plan ?? '',
      physicalExam: input.physicalExam ?? '',
      hypotheses: normalizeHypotheses(input.hypotheses ?? []),
      icdCodes,
      privateNotes: input.privateNotes?.trim() || null,
    })
    .returning();
  await logAccess(db, tenantId, clientOf(doctor), 'update', 'clinical_note', row!.id);
  return row!;
}

function normalizeIcdCodes(codes: string[]): string[] {
  const out = codes.map((c) => c.trim().toUpperCase()).filter(Boolean);
  const invalid = out.filter((c) => !/^(CID-?11|CIAP)/i.test(c) && !isValidIcd10(c));
  if (invalid.length) throw new AppError('UNPROCESSABLE', `Código CID inválido: ${invalid.join(', ')}`);
  return out;
}

function normalizeHypotheses(items: string[]): string[] {
  return [...new Set(items.map((h) => h.trim()).filter(Boolean))];
}

export async function listClinicalNotes(db: DbOrTx, tenantId: string, doctor: { id: string; clinicalDirector?: boolean | undefined }, contactId: string) {
  await assertDoctorPatient(db, tenantId, doctor, contactId);
  // Integrated map: every professional reads the whole team's notes; editing stays with the author.
  const rows = await db
    .select({ n: clinicalNotes, authorName: users.name, authorSpecialty: users.clinicalSpecialty })
    .from(clinicalNotes)
    .leftJoin(users, and(eq(users.tenantId, clinicalNotes.tenantId), eq(users.id, clinicalNotes.doctorUserId)))
    .where(and(eq(clinicalNotes.tenantId, tenantId), eq(clinicalNotes.patientContactId, contactId)))
    .orderBy(desc(clinicalNotes.createdAt))
    .limit(200);
  return rows.map((r) => ({ ...r.n, authorName: r.authorName ?? null, authorSpecialty: clinicalSpecialtyOf(r.authorSpecialty) }));
}

async function ownNote(db: DbOrTx, tenantId: string, doctor: { id: string; clinicalDirector?: boolean | undefined }, id: string) {
  const [note] = await db.select().from(clinicalNotes).where(and(eq(clinicalNotes.tenantId, tenantId), eq(clinicalNotes.id, id)));
  if (!note || (!doctor.clinicalDirector && note.doctorUserId !== doctor.id)) throw notFound('Prontuário');
  return note;
}

export async function updateClinicalNote(
  db: DbOrTx,
  tenantId: string,
  doctor: { id: string; clinicalDirector?: boolean | undefined },
  id: string,
  input: {
    subjective?: string | undefined;
    objective?: string | undefined;
    assessment?: string | undefined;
    plan?: string | undefined;
    physicalExam?: string | undefined;
    hypotheses?: string[] | undefined;
    icdCodes?: string[] | undefined;
    privateNotes?: string | null | undefined;
  },
) {
  const note = await ownNote(db, tenantId, doctor, id);
  if (note.status === 'validated') throw conflict('Prontuário validado não pode ser editado');
  const set: Record<string, unknown> = { updatedAt: sql`now()` };
  for (const k of ['subjective', 'objective', 'assessment', 'plan', 'physicalExam'] as const) if (input[k] !== undefined) set[k] = input[k];
  if (input.hypotheses !== undefined) set.hypotheses = normalizeHypotheses(input.hypotheses);
  if (input.icdCodes !== undefined) set.icdCodes = normalizeIcdCodes(input.icdCodes);
  if (input.privateNotes !== undefined) set.privateNotes = input.privateNotes?.trim() || null;
  const [row] = await db.update(clinicalNotes).set(set).where(and(eq(clinicalNotes.tenantId, tenantId), eq(clinicalNotes.id, id))).returning();
  await logAccess(db, tenantId, clientOf(doctor), 'update', 'clinical_note', id);
  return row!;
}

/** Human-in-the-loop validation: only a validated note counts for publishing reports. */
export async function validateClinicalNote(db: DbOrTx, tenantId: string, doctor: { id: string; clinicalDirector?: boolean | undefined }, id: string, input: { icdCodes?: string[] | undefined } = {}) {
  const note = await ownNote(db, tenantId, doctor, id);
  if (note.status === 'validated') return note;
  if (input.icdCodes !== undefined) normalizeIcdCodes(input.icdCodes);
  const [row] = await db
    .update(clinicalNotes)
    .set({ status: 'validated', validatedAt: sql`now()`, validatedBy: doctor.id, ...(input.icdCodes !== undefined ? { icdCodes: normalizeIcdCodes(input.icdCodes) } : {}), updatedAt: sql`now()` })
    .where(and(eq(clinicalNotes.tenantId, tenantId), eq(clinicalNotes.id, id)))
    .returning();
  await logAccess(db, tenantId, clientOf(doctor), 'validate', 'clinical_note', id);
  return row!;
}

export interface MeasurementInput {
  measuredAt: string;
  weightKg?: number | undefined;
  bodyFatPct?: number | undefined;
  leanMassKg?: number | undefined;
  skeletalMuscleKg?: number | undefined;
  visceralFat?: number | undefined;
  bmrKcal?: number | undefined;
  circumferences?: Record<string, number> | undefined;
  skinfolds?: Record<string, number> | undefined;
  source?: MeasurementSource | undefined;
  notes?: string | undefined;
}

export async function addMeasurement(db: DbOrTx, tenantId: string, doctor: { id: string; clinicalDirector?: boolean | undefined }, contactId: string, input: MeasurementInput) {
  await assertDoctorPatient(db, tenantId, doctor, contactId);
  const measuredAt = new Date(input.measuredAt);
  if (Number.isNaN(measuredAt.getTime())) throw new AppError('UNPROCESSABLE', 'Data da medição inválida');
  const [row] = await db
    .insert(bodyMeasurements)
    .values({
      tenantId,
      patientContactId: contactId,
      doctorUserId: doctor.id,
      measuredAt,
      weightKg: input.weightKg ?? null,
      bodyFatPct: input.bodyFatPct ?? null,
      leanMassKg: input.leanMassKg ?? null,
      skeletalMuscleKg: input.skeletalMuscleKg ?? null,
      visceralFat: input.visceralFat ?? null,
      bmrKcal: input.bmrKcal ?? null,
      circumferences: input.circumferences ?? null,
      skinfolds: input.skinfolds ?? null,
      source: input.source ?? 'manual',
      notes: input.notes?.trim() || null,
    })
    .returning();
  await logAccess(db, tenantId, clientOf(doctor), 'update', 'body_measurement', row!.id);
  return row!;
}

export async function listMeasurements(db: DbOrTx, tenantId: string, doctor: { id: string; clinicalDirector?: boolean | undefined }, contactId: string) {
  await assertDoctorPatient(db, tenantId, doctor, contactId);
  return db.select().from(bodyMeasurements).where(and(eq(bodyMeasurements.tenantId, tenantId), eq(bodyMeasurements.patientContactId, contactId))).orderBy(desc(bodyMeasurements.measuredAt)).limit(200);
}

export async function addAllergy(db: DbOrTx, tenantId: string, doctor: { id: string }, contactId: string, input: { substance: string; severity?: AllergySeverity | undefined; notes?: string | undefined }) {
  await assertDoctorPatient(db, tenantId, doctor, contactId);
  const [row] = await db
    .insert(allergies)
    .values({ tenantId, patientContactId: contactId, substance: input.substance.trim(), severity: input.severity ?? 'moderate', notes: input.notes?.trim() || null, recordedBy: doctor.id })
    .returning();
  if (!row || !row.substance) throw new AppError('UNPROCESSABLE', 'Substância obrigatória');
  return row;
}

export async function listAllergies(db: DbOrTx, tenantId: string, doctor: { id: string; clinicalDirector?: boolean | undefined }, contactId: string) {
  await assertDoctorPatient(db, tenantId, doctor, contactId);
  return db.select().from(allergies).where(and(eq(allergies.tenantId, tenantId), eq(allergies.patientContactId, contactId))).orderBy(asc(allergies.substance)).limit(200);
}

export interface ExamAnalyteInput {
  name: string;
  label?: string | undefined;
  value: number;
  unit?: string | undefined;
  referenceMin?: number | undefined;
  referenceMax?: number | undefined;
  targetMin?: number | undefined;
  targetMax?: number | undefined;
}

/** Stores an exam with its analytes. `source` covers manual entry and the OCR/HL7/FHIR/DICOM ingestion endpoints. */
export async function createExam(
  db: DbOrTx,
  tenantId: string,
  doctor: { id: string; clinicalDirector?: boolean | undefined },
  contactId: string,
  input: { collectedAt: string; labName?: string | undefined; source?: ExamSource | undefined; notes?: string | undefined; analytes: ExamAnalyteInput[] },
) {
  await assertDoctorPatient(db, tenantId, doctor, contactId);
  const collectedAt = new Date(input.collectedAt);
  if (Number.isNaN(collectedAt.getTime())) throw new AppError('UNPROCESSABLE', 'Data da coleta inválida');
  const result = await db.transaction(async (tx) => {
    const [exam] = await tx
      .insert(exams)
      .values({ tenantId, patientContactId: contactId, collectedAt, labName: input.labName?.trim() || null, source: input.source ?? 'manual', status: 'reviewed', notes: input.notes?.trim() || null, recordedBy: doctor.id })
      .returning();
    if (input.analytes.length) await tx.insert(examAnalytes).values(
      input.analytes.map((a) => ({
        tenantId,
        examId: exam!.id,
        name: a.name.trim().toLowerCase(),
        label: a.label?.trim() || null,
        value: a.value,
        unit: a.unit?.trim() || null,
        referenceMin: a.referenceMin ?? null,
        referenceMax: a.referenceMax ?? null,
        targetMin: a.targetMin ?? null,
        targetMax: a.targetMax ?? null,
      })),
    );
    await logAccess(tx, tenantId, clientOf(doctor), 'update', 'exam', exam!.id);
    return exam!;
  });
  const analytes = input.analytes.map((a) =>
    classifyRow({
      id: randomUUID(),
      examId: result.id,
      name: a.name.trim().toLowerCase(),
      label: a.label?.trim() || null,
      value: a.value,
      unit: a.unit?.trim() || null,
      referenceMin: a.referenceMin ?? null,
      referenceMax: a.referenceMax ?? null,
      targetMin: a.targetMin ?? null,
      targetMax: a.targetMax ?? null,
    }),
  );
  return { ...result, analytes, attachments: [] as { id: string; fileName: string; mimeType: string; sizeBytes: number; createdAt: Date }[] };
}

const classifyRow = <T extends { value: number; referenceMin: number | null; referenceMax: number | null; targetMin: number | null; targetMax: number | null }>(a: T) => ({
  ...a,
  ...classifyAnalyte({ value: a.value, referenceMin: a.referenceMin, referenceMax: a.referenceMax, targetMin: a.targetMin, targetMax: a.targetMax }),
});

export async function listExams(db: DbOrTx, tenantId: string, doctor: { id: string; clinicalDirector?: boolean | undefined }, contactId: string) {
  await assertDoctorPatient(db, tenantId, doctor, contactId);
  const rows = await db.select().from(exams).where(and(eq(exams.tenantId, tenantId), eq(exams.patientContactId, contactId))).orderBy(desc(exams.collectedAt)).limit(50);
  const ids = rows.map((r) => r.id);
  const analytes = ids.length ? await db.select().from(examAnalytes).where(and(eq(examAnalytes.tenantId, tenantId), inArray(examAnalytes.examId, ids))).orderBy(asc(examAnalytes.name)) : [];
  const attachments = await listAttachmentsByExam(db, tenantId, ids);
  return rows.map((e) => ({ ...e, analytes: analytes.filter((a) => a.examId === e.id).map(classifyRow), attachments: attachments.get(e.id) ?? [] }));
}

/** Critical values across the patient's latest exams (one analytes list per analyte name, latest exam wins). */
export async function listExamAlerts(db: DbOrTx, tenantId: string, doctor: { id: string; clinicalDirector?: boolean | undefined }, contactId: string) {
  const list = await listExams(db, tenantId, doctor, contactId);
  const latestByName = new Map<string, (typeof list)[number]['analytes'][number]>();
  for (const exam of list) for (const a of exam.analytes) if (!latestByName.has(a.name)) latestByName.set(a.name, a);
  return [...latestByName.values()].filter((a) => a.critical).map((a) => ({ examId: a.examId, name: a.name, label: a.label, value: a.value, unit: a.unit, status: a.status }));
}

export interface PrescriptionInput {
  kind: PrescriptionKind;
  items: PrescriptionItem[];
  notes?: string | undefined;
  appointmentId?: string | undefined;
  renalImpairment?: boolean | undefined;
  hepaticImpairment?: boolean | undefined;
  weightKg?: number | null | undefined;
}

async function allergyList(db: DbOrTx, tenantId: string, contactId: string) {
  return db.select({ substance: allergies.substance, severity: allergies.severity }).from(allergies).where(and(eq(allergies.tenantId, tenantId), eq(allergies.patientContactId, contactId)));
}

export async function createPrescription(db: DbOrTx, tenantId: string, doctor: { id: string; clinicalDirector?: boolean | undefined }, contactId: string, input: PrescriptionInput) {
  await assertDoctorPatient(db, tenantId, doctor, contactId);
  validateItems(input.items);
  const cds = checkPrescriptionSafety({ items: input.items, allergies: await allergyList(db, tenantId, contactId), renalImpairment: input.renalImpairment, hepaticImpairment: input.hepaticImpairment, weightKg: input.weightKg });
  const [row] = await db
    .insert(prescriptions)
    .values({ tenantId, patientContactId: contactId, doctorUserId: doctor.id, appointmentId: input.appointmentId ?? null, kind: input.kind, items: input.items, notes: input.notes?.trim() || null, safetyAlerts: cds.alerts })
    .returning();
  return { ...row!, safety: cds };
}

function validateItems(items: PrescriptionItem[]) {
  if (!items.length) throw new AppError('UNPROCESSABLE', 'Receita sem itens');
  for (const item of items) {
    if (!item.name?.trim()) throw new AppError('UNPROCESSABLE', 'Item da receita sem nome');
  }
}

async function ownPrescription(db: DbOrTx, tenantId: string, doctor: { id: string; clinicalDirector?: boolean | undefined }, id: string) {
  const [row] = await db.select().from(prescriptions).where(and(eq(prescriptions.tenantId, tenantId), eq(prescriptions.id, id)));
  if (!row || (!doctor.clinicalDirector && row.doctorUserId !== doctor.id)) throw notFound('Receita');
  return row;
}

export async function listPrescriptions(db: DbOrTx, tenantId: string, doctor: { id: string; clinicalDirector?: boolean | undefined }, contactId: string) {
  await assertDoctorPatient(db, tenantId, doctor, contactId);
  return db
    .select()
    .from(prescriptions)
    .where(and(eq(prescriptions.tenantId, tenantId), eq(prescriptions.patientContactId, contactId)))
    .orderBy(desc(prescriptions.createdAt))
    .limit(200);
}

/**
 * "Assinatura": re-runs the safety engine against the current allergies; severe alerts block
 * signing unless the doctor records an override reason. The ICP-Brasil certificate signature
 * itself is an external step; the row gets a verification code for the signed PDF/QR.
 */
export async function signPrescription(
  db: DbOrTx,
  tenantId: string,
  doctor: { id: string; clinicalDirector?: boolean | undefined },
  id: string,
  input: { overrideReason?: string | undefined; renalImpairment?: boolean | undefined; hepaticImpairment?: boolean | undefined; weightKg?: number | null | undefined } = {},
) {
  const row = await ownPrescription(db, tenantId, doctor, id);
  if (row.status === 'signed') throw conflict('Receita já assinada');
  if (row.status === 'cancelled') throw conflict('Receita cancelada');
  const cds = checkPrescriptionSafety({ items: row.items, allergies: await allergyList(db, tenantId, row.patientContactId), renalImpairment: input.renalImpairment, hepaticImpairment: input.hepaticImpairment, weightKg: input.weightKg });
  const overrideReason = input.overrideReason?.trim() || null;
  if (!cds.ok && !overrideReason) {
    throw new AppError('UNPROCESSABLE', 'Receita com alerta grave de segurança: informe o motivo (overrideReason) para assinar mesmo assim', { alerts: cds.alerts });
  }
  const [signed] = await db
    .update(prescriptions)
    .set({ status: 'signed', signedAt: sql`now()`, verificationCode: randomUUID(), safetyAlerts: cds.alerts, overrideReason, updatedAt: sql`now()` })
    .where(and(eq(prescriptions.tenantId, tenantId), eq(prescriptions.id, id)))
    .returning();
  await logAccess(db, tenantId, clientOf(doctor), 'sign', 'prescription', id);
  return { ...signed!, alerts: cds.alerts };
}

export async function cancelPrescription(db: DbOrTx, tenantId: string, doctor: { id: string; clinicalDirector?: boolean | undefined }, id: string) {
  const row = await ownPrescription(db, tenantId, doctor, id);
  if (row.status === 'signed') throw conflict('Receita assinada não pode ser cancelada');
  const [updated] = await db.update(prescriptions).set({ status: 'cancelled', updatedAt: sql`now()` }).where(and(eq(prescriptions.tenantId, tenantId), eq(prescriptions.id, id))).returning();
  return updated!;
}

export async function createPatientReport(
  db: DbOrTx,
  tenantId: string,
  doctor: { id: string; clinicalDirector?: boolean | undefined },
  contactId: string,
  input: { title: string; summary: string; focus90Days?: string | undefined; metrics?: Record<string, unknown> | undefined; publish?: boolean | undefined },
) {
  await assertDoctorPatient(db, tenantId, doctor, contactId);
  if (input.publish) {
    const validated = await db
      .select({ id: clinicalNotes.id })
      .from(clinicalNotes)
      .where(and(eq(clinicalNotes.tenantId, tenantId), eq(clinicalNotes.patientContactId, contactId), eq(clinicalNotes.status, 'validated')))
      .limit(1);
    if (!validated.length) throw new AppError('UNPROCESSABLE', 'Valide o prontuário (SOAP) antes de publicar o relatório para o paciente');
  }
  const [row] = await db
    .insert(patientReports)
    .values({
      tenantId,
      patientContactId: contactId,
      doctorUserId: doctor.id,
      title: input.title.trim(),
      summary: input.summary.trim(),
      focus90Days: input.focus90Days?.trim() || null,
      metrics: input.metrics ?? null,
      status: input.publish ? 'published' : 'draft',
      publishedAt: input.publish ? sql`now()` : null,
    })
    .returning();
  if (input.publish) await logAccess(db, tenantId, clientOf(doctor), 'publish', 'patient_report', row!.id);
  return row!;
}

export async function listPatientReports(db: DbOrTx, tenantId: string, doctor: { id: string; clinicalDirector?: boolean | undefined }, contactId: string) {
  await assertDoctorPatient(db, tenantId, doctor, contactId);
  return db
    .select()
    .from(patientReports)
    .where(and(eq(patientReports.tenantId, tenantId), eq(patientReports.patientContactId, contactId)))
    .orderBy(desc(patientReports.createdAt))
    .limit(200);
}

/** Clinical team of the institution (visible to every clinical professional and the admin). */
export async function listClinicalTeam(db: DbOrTx, tenantId: string) {
  const rows = await db
    .select({ id: users.id, name: users.name, clinicalDirector: users.clinicalDirector, clinicalSpecialty: users.clinicalSpecialty })
    .from(users)
    .where(and(eq(users.tenantId, tenantId), eq(users.role, 'doctor'), eq(users.active, true)))
    .orderBy(asc(users.name));
  return rows.map((r) => ({ id: r.id, name: r.name, clinicalDirector: r.clinicalDirector, specialty: clinicalSpecialtyOf(r.clinicalSpecialty) }));
}

/** Re-exported so routes share the same alert shape in OpenAPI. */
export type { CdsAlert, ClinicalNoteStatus, PrescriptionStatus };
export { forbidden };

// ---------------------------------------------------------------------------
// Patient timeline (trilha de evolução): every event of the integrated record, newest first
// ---------------------------------------------------------------------------
export type TimelineEventType =
  | 'appointment'
  | 'clinical_note'
  | 'measurement'
  | 'exam'
  | 'prescription'
  | 'check_in'
  | 'report'
  | 'evolution_ai'
  | 'ai_analysis'
  | 'vital_signs'
  | 'specialty_assessment'
  | 'clinical_document';
export interface TimelineEvent {
  id: string;
  type: TimelineEventType;
  at: Date;
  title: string;
  detail: string;
  status: string | null;
  professional: string | null;
  specialty: ClinicalSpecialty | null;
}

const APPT_LABELS: Record<string, string> = { first_visit: '1ª consulta', return: 'Retorno', bioimpedance: 'Bioimpedância', other: 'Consulta' };
const KIND_LABELS: Record<string, string> = { simple: 'simples', controlled: 'controle especial', compounded: 'manipulada', supplement: 'suplemento' };

export async function getPatientTimeline(db: DbOrTx, tenantId: string, doctor: { id: string; clinicalDirector?: boolean | undefined }, patientContactId: string): Promise<TimelineEvent[]> {
  await assertDoctorPatient(db, tenantId, doctor, patientContactId);
  const [appts, notes, meas, examRows, rxRows, checkRows, reportRows, evoRows, aiRows, vitalRows, assessmentRows, documentRows] = await Promise.all([
    db
      .select({ a: appointments, professional: users.name, specialty: users.clinicalSpecialty })
      .from(appointments)
      .leftJoin(users, and(eq(users.tenantId, appointments.tenantId), eq(users.id, appointments.doctorUserId)))
      .where(and(eq(appointments.tenantId, tenantId), eq(appointments.contactId, patientContactId))),
    db
      .select({ n: clinicalNotes, professional: users.name, specialty: users.clinicalSpecialty })
      .from(clinicalNotes)
      .leftJoin(users, and(eq(users.tenantId, clinicalNotes.tenantId), eq(users.id, clinicalNotes.doctorUserId)))
      .where(and(eq(clinicalNotes.tenantId, tenantId), eq(clinicalNotes.patientContactId, patientContactId))),
    db.select().from(bodyMeasurements).where(and(eq(bodyMeasurements.tenantId, tenantId), eq(bodyMeasurements.patientContactId, patientContactId))),
    listExams(db, tenantId, doctor, patientContactId),
    db.select().from(prescriptions).where(and(eq(prescriptions.tenantId, tenantId), eq(prescriptions.patientContactId, patientContactId))),
    db.select().from(checkIns).where(and(eq(checkIns.tenantId, tenantId), eq(checkIns.patientContactId, patientContactId))),
    db.select().from(patientReports).where(and(eq(patientReports.tenantId, tenantId), eq(patientReports.patientContactId, patientContactId))),
    db.select().from(evolutionReadings).where(and(eq(evolutionReadings.tenantId, tenantId), eq(evolutionReadings.patientContactId, patientContactId))),
    db.select().from(clinicalAiAnalyses).where(and(eq(clinicalAiAnalyses.tenantId, tenantId), eq(clinicalAiAnalyses.patientContactId, patientContactId))),
    db
      .select({ v: vitalSigns, professional: users.name, specialty: users.clinicalSpecialty })
      .from(vitalSigns)
      .leftJoin(users, and(eq(users.tenantId, vitalSigns.tenantId), eq(users.id, vitalSigns.recordedBy)))
      .where(and(eq(vitalSigns.tenantId, tenantId), eq(vitalSigns.patientContactId, patientContactId))),
    db
      .select({ a: specialtyAssessments, professional: users.name })
      .from(specialtyAssessments)
      .leftJoin(users, and(eq(users.tenantId, specialtyAssessments.tenantId), eq(users.id, specialtyAssessments.professionalUserId)))
      .where(and(eq(specialtyAssessments.tenantId, tenantId), eq(specialtyAssessments.patientContactId, patientContactId))),
    db
      .select({ d: clinicalDocuments, professional: users.name, specialty: users.clinicalSpecialty })
      .from(clinicalDocuments)
      .leftJoin(users, and(eq(users.tenantId, clinicalDocuments.tenantId), eq(users.id, clinicalDocuments.doctorUserId)))
      .where(and(eq(clinicalDocuments.tenantId, tenantId), eq(clinicalDocuments.patientContactId, patientContactId))),
  ]);
  const ev: TimelineEvent[] = [];
  for (const r of appts) ev.push({ id: r.a.id, type: 'appointment', at: r.a.scheduledAt, title: APPT_LABELS[r.a.type] ?? r.a.type, detail: [r.a.specialty, `${r.a.durationMinutes} min`].filter(Boolean).join(' · '), status: r.a.status, professional: r.professional ?? null, specialty: r.professional ? clinicalSpecialtyOf(r.specialty) : null });
  for (const r of notes) ev.push({ id: r.n.id, type: 'clinical_note', at: r.n.createdAt, title: `Prontuário SOAP (${r.n.status === 'validated' ? 'validado' : 'rascunho'})`, detail: [r.n.assessment, r.n.plan].filter(Boolean).join(' · ') || r.n.subjective || '—', status: r.n.status, professional: r.professional ?? null, specialty: r.professional ? clinicalSpecialtyOf(r.specialty) : null });
  for (const m of meas) ev.push({ id: m.id, type: 'measurement', at: m.measuredAt, title: 'Composição corporal', detail: [m.weightKg != null ? `${m.weightKg} kg` : null, m.bodyFatPct != null ? `${m.bodyFatPct}% gordura` : null, m.leanMassKg != null ? `${m.leanMassKg} kg massa magra` : null].filter(Boolean).join(' · ') || '—', status: m.source, professional: null, specialty: null });
  for (const e of examRows) ev.push({ id: e.id, type: 'exam', at: e.collectedAt, title: `Exame${e.labName ? ` · ${e.labName}` : ''}`, detail: `${e.analytes.length} analito(s)${e.attachments.length ? ` · ${e.attachments.length} anexo(s)` : ''} · ${e.status === 'pending_review' ? 'aguardando revisão' : 'revisado'}`, status: e.status, professional: null, specialty: null });
  for (const p of rxRows) ev.push({ id: p.id, type: 'prescription', at: p.createdAt, title: `Receita (${KIND_LABELS[p.kind] ?? p.kind})`, detail: p.items.map((i) => i.name).join(' · ') || '—', status: p.status, professional: null, specialty: null });
  for (const c of checkRows) ev.push({ id: c.id, type: 'check_in', at: c.createdAt, title: 'Check-in semanal', detail: `Energia ${c.energy}/5 · Sono ${c.sleep}/5 · Estresse ${c.stress}/5 · Recuperação ${c.recovery}/5 · Adesão ${c.adherence}/5`, status: c.alertLevel, professional: null, specialty: null });
  for (const r of reportRows) ev.push({ id: r.id, type: 'report', at: r.publishedAt ?? r.createdAt, title: `Relatório: ${r.title}`, detail: r.summary.slice(0, 300), status: r.status, professional: null, specialty: null });
  for (const e of evoRows) ev.push({ id: e.id, type: 'evolution_ai', at: e.createdAt, title: 'Leitura de evolução por IA', detail: e.analysis.summary, status: e.source, professional: null, specialty: null });
  for (const a of aiRows) ev.push({ id: a.id, type: 'ai_analysis', at: a.createdAt, title: 'Análise de IA do mapa integrado', detail: a.analysis.summary, status: a.model, professional: null, specialty: null });
  for (const r of vitalRows) {
    const v = r.v;
    const parts = [
      v.systolic != null || v.diastolic != null ? `PA ${v.systolic ?? '—'}/${v.diastolic ?? '—'} mmHg` : null,
      v.heartRate != null ? `FC ${v.heartRate} bpm` : null,
      v.respiratoryRate != null ? `FR ${v.respiratoryRate} rpm` : null,
      v.temperatureC != null ? `T ${v.temperatureC} °C` : null,
      v.oxygenSaturation != null ? `SpO2 ${v.oxygenSaturation}%` : null,
      v.weightKg != null ? `${v.weightKg} kg` : null,
      v.heightCm != null ? `${v.heightCm} cm` : null,
      v.bmi != null ? `IMC ${v.bmi}` : null,
      v.painScale != null ? `Dor ${v.painScale}/10` : null,
    ].filter(Boolean);
    ev.push({
      id: v.id,
      type: 'vital_signs',
      at: v.measuredAt,
      title: 'Sinais vitais',
      detail: parts.join(' · ') || v.notes || '—',
      status: null,
      professional: r.professional ?? null,
      specialty: r.professional ? clinicalSpecialtyOf(r.specialty) : null,
    });
  }
  const SPEC_LABELS: Record<string, string> = { physician: 'Médico', nutritionist: 'Nutrição', nurse: 'Enfermagem', physiotherapist: 'Fisioterapia' };
  for (const r of assessmentRows) {
    const a = r.a;
    const firstRaw = Object.values(a.data).find((v) => (typeof v === 'string' && v.trim().length > 0) || (Array.isArray(v) && v.length > 0) || (v && typeof v === 'object' && !Array.isArray(v)));
    const firstText = firstRaw === undefined ? undefined : typeof firstRaw === 'string' ? firstRaw : JSON.stringify(firstRaw);
    ev.push({
      id: a.id,
      type: 'specialty_assessment',
      at: a.assessedAt,
      title: `Avaliação (${SPEC_LABELS[a.specialty] ?? a.specialty})`,
      detail: a.notes || (firstText ? firstText.slice(0, 300) : '—'),
      status: null,
      professional: r.professional ?? null,
      specialty: a.specialty,
    });
  }
  const DOC_LABELS: Record<string, string> = {
    medical_certificate: 'Atestado médico',
    attendance_declaration: 'Declaração de comparecimento',
    referral: 'Encaminhamento',
    medical_report: 'Laudo médico',
    exam_request: 'Solicitação de exames',
  };
  for (const r of documentRows) {
    const d = r.d;
    ev.push({
      id: d.id,
      type: 'clinical_document',
      at: d.issuedAt,
      title: `${DOC_LABELS[d.kind] ?? 'Documento'}: ${d.title}`,
      detail: d.status === 'cancelled' ? 'cancelado' : 'emitido',
      status: d.status,
      professional: r.professional ?? null,
      specialty: r.professional ? clinicalSpecialtyOf(r.specialty) : null,
    });
  }
  return ev.sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, 300);
}
