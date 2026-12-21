/**
 * Clinical CRM + PEP routes. Three sectors with real server-side segregation:
 * - commercial (/appointments, /waitlist, /anamnesis, /packages, /payments, /check-in-alerts):
 *   admin, manager, agent (reception/management). Never returns clinical content.
 * - clinical (/clinical/*): doctor only, own patients (directors see all).
 * - patient (/patient/*): patient only, own data, published/signed records only.
 * - /public/anamnesis/:token: the pre-consultation link sent to the patient (no login).
 */
import {
  APPOINTMENT_STATUSES,
  CARE_ROUTINGS,
  CLINICAL_AI_ALERT_LEVELS,
  CLINICAL_SPECIALTIES,
  APPOINTMENT_TYPES,
  ALLERGY_SEVERITIES,
  CHECK_IN_ALERT_LEVELS,
  CONSENT_KINDS,
  EXAM_SOURCES,
  MEASUREMENT_SOURCES,
  PACKAGE_STATUSES,
  PAYMENT_METHODS,
  PAYMENT_STATUSES,
  PRESCRIPTION_KINDS,
  WAITLIST_STATUSES,
  clinicalSpecialtyOf,
} from '@crm/shared';
import fastifyMultipart from '@fastify/multipart';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { idParam } from '../schemas.js';
import { AppError } from '../errors.js';
import type { ServiceCtx } from '../services/context.js';
import { generateEvolutionReading, listClinicalAiAnalyses, listEvolutionReadings, runClinicalAiAnalysis, tryGenerateEvolutionReading, type ClinicalAiRunner, type TextAiRunner } from '../services/clinical-ai.js';
import { buildCareSuggestionInput, listCareThreadMessages, listCareThreads, listPatientCareMessages, sendPatientCareMessage, sendTeamCareMessage } from '../services/care-chat.js';
import { findExamForAttachment, getExamAttachment, readAttachmentBytes, saveExamAttachment } from '../services/exam-files.js';
import { logAccess } from '../services/access-logs.js';
import {
  addAllergy,
  addMeasurement,
  assertDoctorPatient,
  cancelPrescription,
  confirmPayment,
  createAnamnesisForm,
  createAppointment,
  createClinicalNote,
  createExam,
  createPackage,
  createPatientReport,
  createPayment,
  createPrescription,
  createWaitlistEntry,
  getAnamnesisStatus,
  getPatientTimeline,
  handleAlert,
  listAllergies,
  listAnamnesisForms,
  listAppointments,
  listClinicalNotes,
  listDoctorAlerts,
  listClinicalTeam,
  listDoctorPatients,
  listDoctors,
  listExamAlerts,
  listExams,
  listMeasurements,
  listPackages,
  listPatientReports,
  listPayments,
  listPrescriptions,
  listReceptionAlerts,
  listWaitlist,
  signPrescription,
  submitAnamnesis,
  updateAppointment,
  updateClinicalNote,
  updatePackageStatus,
  updateWaitlistEntry,
  validateClinicalNote,
  type ClinicalActor,
} from '../services/clinical.js';
import {
  listPatientAppointments,
  listPatientCheckIns,
  listPatientConsents,
  listPatientExams,
  listPatientMeasurements,
  listPatientPrescriptions,
  listPublishedReports,
  setPatientConsent,
  submitCheckIn,
  uploadPatientExam,
  type PatientActor,
} from '../services/patient.js';
import { accessClient, authErrors, bearer } from './common.js';

const nullableText = z.string().nullable();
const isoDate = z.iso.datetime({ offset: true });
const COMMERCIAL = ['admin', 'manager', 'agent'] as const;

const appointmentDto = z.object({
  id: z.uuid(),
  tenantId: z.uuid(),
  contactId: z.uuid(),
  doctorUserId: z.uuid().nullable(),
  type: z.enum(APPOINTMENT_TYPES),
  specialty: nullableText,
  title: nullableText,
  scheduledAt: z.date(),
  durationMinutes: z.number().int(),
  status: z.enum(APPOINTMENT_STATUSES),
  notes: nullableText,
  createdBy: z.uuid().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
  contactName: nullableText.optional(),
  doctorName: nullableText.optional(),
});
const waitlistDto = z.object({
  id: z.uuid(),
  tenantId: z.uuid(),
  contactId: z.uuid(),
  specialty: nullableText,
  priority: z.number().int(),
  notes: nullableText,
  status: z.enum(WAITLIST_STATUSES),
  createdBy: z.uuid().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
  contactName: nullableText.optional(),
});
const anamnesisStatusDto = z.object({
  id: z.uuid(),
  contactId: z.uuid(),
  appointmentId: z.uuid().nullable(),
  status: z.enum(['pending', 'filled']),
  sentAt: z.date(),
  filledAt: z.date().nullable(),
});
const packageDto = z.object({
  id: z.uuid(),
  tenantId: z.uuid(),
  contactId: z.uuid(),
  name: z.string(),
  totalSessions: z.number().int(),
  usedSessions: z.number().int(),
  priceCents: z.number().int(),
  status: z.enum(PACKAGE_STATUSES),
  validUntil: z.date().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
const paymentDto = z.object({
  id: z.uuid(),
  tenantId: z.uuid(),
  contactId: z.uuid(),
  appointmentId: z.uuid().nullable(),
  packageId: z.uuid().nullable(),
  amountCents: z.number().int(),
  method: z.enum(PAYMENT_METHODS),
  status: z.enum(PAYMENT_STATUSES),
  description: nullableText,
  receiptNumber: nullableText,
  paidAt: z.date().nullable(),
  createdBy: z.uuid().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
const numeric = z.number().nullable();
const clinicalNoteDto = z.object({
  id: z.uuid(),
  tenantId: z.uuid(),
  patientContactId: z.uuid(),
  doctorUserId: z.uuid(),
  appointmentId: z.uuid().nullable(),
  subjective: z.string(),
  objective: z.string(),
  assessment: z.string(),
  plan: z.string(),
  icdCodes: z.array(z.string()),
  privateNotes: nullableText,
  status: z.enum(['draft', 'validated']),
  validatedAt: z.date().nullable(),
  validatedBy: z.uuid().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
  authorName: nullableText.optional(),
  authorSpecialty: z.enum(CLINICAL_SPECIALTIES).optional(),
});
const aiAnalysisDto = z.object({
  id: z.uuid(),
  tenantId: z.uuid(),
  patientContactId: z.uuid(),
  requestedBy: z.uuid(),
  requestedSpecialty: z.enum(CLINICAL_SPECIALTIES).nullable(),
  focus: nullableText,
  promptVersion: z.string(),
  model: z.string(),
  analysis: z.object({
    summary: z.string(),
    trends: z.array(z.string()),
    alerts: z.array(z.object({ level: z.enum(CLINICAL_AI_ALERT_LEVELS), text: z.string() })),
    suggestedQuestions: z.array(z.string()),
    nextSteps: z.array(z.string()),
  }),
  tokensIn: z.number().int(),
  tokensOut: z.number().int(),
  latencyMs: z.number().int().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
const measurementDto = z.object({
  id: z.uuid(),
  tenantId: z.uuid(),
  patientContactId: z.uuid(),
  doctorUserId: z.uuid().nullable(),
  measuredAt: z.date(),
  weightKg: numeric,
  bodyFatPct: numeric,
  leanMassKg: numeric,
  skeletalMuscleKg: numeric,
  visceralFat: numeric,
  bmrKcal: z.number().int().nullable(),
  circumferences: z.record(z.string(), z.number()).nullable(),
  skinfolds: z.record(z.string(), z.number()).nullable(),
  source: z.enum(MEASUREMENT_SOURCES),
  notes: nullableText,
  createdAt: z.date(),
  updatedAt: z.date(),
});
const allergyDto = z.object({
  id: z.uuid(),
  tenantId: z.uuid(),
  patientContactId: z.uuid(),
  substance: z.string(),
  severity: z.enum(ALLERGY_SEVERITIES),
  notes: nullableText,
  recordedBy: z.uuid().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
const analyteDto = z.object({
  id: z.uuid(),
  examId: z.uuid(),
  name: z.string(),
  label: nullableText,
  value: z.number(),
  unit: nullableText,
  referenceMin: numeric,
  referenceMax: numeric,
  targetMin: numeric,
  targetMax: numeric,
  status: z.enum(['in_target', 'in_reference', 'below_target', 'above_target', 'below_reference', 'above_reference']),
  critical: z.boolean(),
});
const attachmentDto = z.object({ id: z.uuid(), fileName: z.string(), mimeType: z.string(), sizeBytes: z.number().int(), createdAt: z.date() });
const examDto = z.object({
  id: z.uuid(),
  tenantId: z.uuid(),
  patientContactId: z.uuid(),
  collectedAt: z.date(),
  labName: nullableText,
  source: z.enum(EXAM_SOURCES),
  status: z.enum(['pending_review', 'reviewed']),
  notes: nullableText,
  recordedBy: z.uuid().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
  analytes: z.array(analyteDto),
  attachments: z.array(attachmentDto),
});
const prescriptionItem = z.object({
  name: z.string(),
  dose: nullableText.optional(),
  frequency: nullableText.optional(),
  route: nullableText.optional(),
  quantity: nullableText.optional(),
  instructions: nullableText.optional(),
  weightBased: z.boolean().optional(),
});
const cdsAlertDto = z.object({
  code: z.enum(['allergy', 'interaction', 'renal_adjustment', 'hepatic_adjustment', 'weight_missing']),
  severity: z.enum(['severe', 'moderate']),
  message: z.string(),
  items: z.array(z.string()),
});
const prescriptionDto = z.object({
  id: z.uuid(),
  tenantId: z.uuid(),
  patientContactId: z.uuid(),
  doctorUserId: z.uuid(),
  appointmentId: z.uuid().nullable(),
  kind: z.enum(PRESCRIPTION_KINDS),
  items: z.array(prescriptionItem),
  notes: nullableText,
  status: z.enum(['draft', 'signed', 'cancelled']),
  safetyAlerts: z.array(cdsAlertDto),
  overrideReason: nullableText,
  signedAt: z.date().nullable(),
  verificationCode: nullableText,
  createdAt: z.date(),
  updatedAt: z.date(),
  alerts: z.array(cdsAlertDto).optional(),
});
const reportDto = z.object({
  id: z.uuid(),
  tenantId: z.uuid(),
  patientContactId: z.uuid(),
  doctorUserId: z.uuid(),
  title: z.string(),
  summary: z.string(),
  focus90Days: nullableText,
  metrics: z.record(z.string(), z.unknown()).nullable(),
  status: z.enum(['draft', 'published']),
  publishedAt: z.date().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
const patientDto = z.object({ id: z.uuid(), name: z.string().nullable() });
const checkInSchema = z.object({
  energy: z.number().int().min(1).max(5),
  sleep: z.number().int().min(1).max(5),
  stress: z.number().int().min(1).max(5),
  recovery: z.number().int().min(1).max(5),
  adherence: z.number().int().min(1).max(5),
  notes: z.string().max(2000).optional(),
  weekStart: isoDate.optional(),
});

/** Admin (master) has full access to the clinical sector too, with director-level visibility. */
function doctorOf(req: { user: { id: string; role: string; clinicalDirector?: boolean | undefined; clinicalSpecialty?: string | null | undefined }; ip: string; headers: Record<string, string | string[] | undefined> }) {
  const ua = req.headers['user-agent'];
  return {
    id: req.user.id,
    clinicalDirector: req.user.role === 'admin' || req.user.clinicalDirector === true,
    specialty: req.user.role === 'admin' ? undefined : clinicalSpecialtyOf(req.user.clinicalSpecialty),
    ip: req.ip,
    userAgent: typeof ua === 'string' ? ua : null,
  };
}
function commercialActor(req: { user: { id: string; role: ClinicalActor['role'] }; ip: string; headers: Record<string, string | string[] | undefined> }): ClinicalActor {
  const ua = req.headers['user-agent'];
  return { id: req.user.id, role: req.user.role, ip: req.ip, userAgent: typeof ua === 'string' ? ua : null };
}
function patientOf(req: { user: { id: string; tenantId: string; patientContactId?: string | null | undefined }; ip: string; headers: Record<string, string | string[] | undefined> }): PatientActor {
  const ua = req.headers['user-agent'];
  return { id: req.user.id, tenantId: req.user.tenantId, patientContactId: req.user.patientContactId, ip: req.ip, userAgent: typeof ua === 'string' ? ua : null };
}

export const clinicalRoutes: FastifyPluginAsyncZod<{ ctx: ServiceCtx; clinicalAi: ClinicalAiRunner; textAi: TextAiRunner }> = async (app, { ctx, clinicalAi, textAi }) => {
  // Multipart uploads (exam documents/photos), encapsulated to this plugin.
  await app.register(fastifyMultipart, { limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 4 } });
  const commercial = { preHandler: app.requireRole(...COMMERCIAL), schema: { security: bearer } };
  // Admin (master) has access to everything the doctor and the reception have.
  const doctorOnly = { preHandler: app.requireRole('doctor', 'admin'), schema: { security: bearer } };
  const patientOnly = { preHandler: app.requireRole('patient'), schema: { security: bearer } };
  const contactIdParam = z.object({ patientContactId: z.uuid() });

  // ------------------------------------------------------------------ public: pre-consultation anamnesis link
  app.get(
    '/public/anamnesis/:token',
    {
      schema: {
        tags: ['public'],
        description: 'Status do link de anamnese enviado ao paciente (sem login; o token é a credencial).',
        params: z.object({ token: z.uuid() }),
        response: { 200: z.object({ status: z.enum(['pending', 'filled']) }), ...authErrors },
      },
    },
    async (req) => getAnamnesisStatus(ctx.db, req.params.token),
  );
  app.post(
    '/public/anamnesis/:token',
    {
      schema: {
        tags: ['public'],
        description: 'Preenche a anamnese pré-consulta pelo link. Conteúdo clínico: nunca retornado à recepção.',
        params: z.object({ token: z.uuid() }),
        body: z.object({ answers: z.record(z.string(), z.unknown()) }),
        response: { 200: z.object({ id: z.uuid(), status: z.enum(['pending', 'filled']), filledAt: z.date().nullable() }), ...authErrors },
      },
    },
    async (req) => submitAnamnesis(ctx.db, req.params.token, req.body.answers),
  );

  // ------------------------------------------------------------------ reception / management
  app.get(
    '/doctors',
    { ...commercial, schema: { ...commercial.schema, tags: ['reception'], response: { 200: z.object({ items: z.array(z.object({ id: z.uuid(), name: z.string(), clinicalDirector: z.boolean(), specialty: z.enum(CLINICAL_SPECIALTIES) })) }), ...authErrors } } },
    async (req) => ({ items: await listDoctors(ctx.db, req.user.tenantId) }),
  );

  app.post(
    '/appointments',
    {
      ...commercial,
      schema: {
        ...commercial.schema,
        tags: ['reception'],
        description: 'Agenda uma consulta (duração padrão: 1ª consulta 90 min, retorno 40 min, bioimpedância 20 min).',
        body: z.object({
          contactId: z.uuid(),
          doctorUserId: z.uuid().optional(),
          type: z.enum(APPOINTMENT_TYPES),
          specialty: z.string().trim().max(120).optional(),
          title: z.string().trim().max(200).optional(),
          scheduledAt: isoDate,
          durationMinutes: z.number().int().min(5).max(480).optional(),
          notes: z.string().max(2000).optional(),
        }),
        response: { 201: appointmentDto, ...authErrors },
      },
    },
    async (req, reply) => reply.status(201).send(await createAppointment(ctx.db, req.user.tenantId, req.user.id, req.body)),
  );

  app.get(
    '/appointments',
    {
      ...commercial,
      schema: {
        ...commercial.schema,
        tags: ['reception'],
        querystring: z.object({ contactId: z.uuid().optional(), doctorUserId: z.uuid().optional(), from: isoDate.optional(), to: isoDate.optional() }),
        response: { 200: z.object({ items: z.array(appointmentDto) }), ...authErrors },
      },
    },
    async (req) => ({ items: await listAppointments(ctx.db, req.user.tenantId, req.query) }),
  );

  app.patch(
    '/appointments/:id',
    {
      ...commercial,
      schema: {
        ...commercial.schema,
        tags: ['reception'],
        params: idParam,
        body: z.object({
          scheduledAt: isoDate.optional(),
          durationMinutes: z.number().int().min(5).max(480).optional(),
          status: z.enum(APPOINTMENT_STATUSES).optional(),
          notes: z.string().max(2000).optional(),
          doctorUserId: z.uuid().nullable().optional(),
        }),
        response: { 200: appointmentDto, ...authErrors },
      },
    },
    async (req) => updateAppointment(ctx.db, req.user.tenantId, req.params.id, req.body),
  );

  app.get(
    '/waitlist',
    {
      ...commercial,
      schema: { ...commercial.schema, tags: ['reception'], querystring: z.object({ status: z.enum(WAITLIST_STATUSES).optional() }), response: { 200: z.object({ items: z.array(waitlistDto) }), ...authErrors } },
    },
    async (req) => ({ items: await listWaitlist(ctx.db, req.user.tenantId, req.query.status) }),
  );
  app.post(
    '/waitlist',
    {
      ...commercial,
      schema: {
        ...commercial.schema,
        tags: ['reception'],
        body: z.object({ contactId: z.uuid(), specialty: z.string().trim().max(120).optional(), priority: z.number().int().min(0).max(100).optional(), notes: z.string().max(2000).optional() }),
        response: { 201: waitlistDto, ...authErrors },
      },
    },
    async (req, reply) => reply.status(201).send(await createWaitlistEntry(ctx.db, req.user.tenantId, req.user.id, req.body)),
  );
  app.patch(
    '/waitlist/:id',
    {
      ...commercial,
      schema: { ...commercial.schema, tags: ['reception'], params: idParam, body: z.object({ status: z.enum(WAITLIST_STATUSES) }), response: { 200: waitlistDto, ...authErrors } },
    },
    async (req) => updateWaitlistEntry(ctx.db, req.user.tenantId, req.params.id, req.body.status),
  );

  app.post(
    '/anamnesis',
    {
      ...commercial,
      schema: {
        ...commercial.schema,
        tags: ['reception'],
        description: 'Gera o link de anamnese pré-consulta. A recepção vê apenas Pendente/Preenchido.',
        body: z.object({ contactId: z.uuid(), appointmentId: z.uuid().optional() }),
        response: { 201: anamnesisStatusDto.extend({ token: z.uuid(), path: z.string() }), ...authErrors },
      },
    },
    async (req, reply) => reply.status(201).send(await createAnamnesisForm(ctx.db, req.user.tenantId, req.body)),
  );
  app.get(
    '/anamnesis',
    {
      ...commercial,
      schema: { ...commercial.schema, tags: ['reception'], querystring: z.object({ contactId: z.uuid().optional() }), response: { 200: z.object({ items: z.array(anamnesisStatusDto) }), ...authErrors } },
    },
    async (req) => ({ items: await listAnamnesisForms(ctx.db, req.user.tenantId, req.query.contactId) }),
  );

  app.get(
    '/packages',
    {
      ...commercial,
      schema: { ...commercial.schema, tags: ['reception'], querystring: z.object({ contactId: z.uuid().optional() }), response: { 200: z.object({ items: z.array(packageDto) }), ...authErrors } },
    },
    async (req) => ({ items: await listPackages(ctx.db, req.user.tenantId, req.query.contactId) }),
  );
  app.post(
    '/packages',
    {
      ...commercial,
      schema: {
        ...commercial.schema,
        tags: ['reception'],
        body: z.object({ contactId: z.uuid(), name: z.string().trim().min(1).max(120), totalSessions: z.number().int().min(1).max(365), priceCents: z.number().int().min(0), validUntil: isoDate.optional() }),
        response: { 201: packageDto, ...authErrors },
      },
    },
    async (req, reply) => reply.status(201).send(await createPackage(ctx.db, req.user.tenantId, req.body)),
  );
  app.patch(
    '/packages/:id',
    {
      ...commercial,
      schema: { ...commercial.schema, tags: ['reception'], params: idParam, body: z.object({ status: z.enum(PACKAGE_STATUSES) }), response: { 200: packageDto, ...authErrors } },
    },
    async (req) => updatePackageStatus(ctx.db, req.user.tenantId, req.params.id, req.body.status),
  );

  app.get(
    '/payments',
    {
      ...commercial,
      schema: { ...commercial.schema, tags: ['reception'], querystring: z.object({ contactId: z.uuid().optional() }), response: { 200: z.object({ items: z.array(paymentDto) }), ...authErrors } },
    },
    async (req) => ({ items: await listPayments(ctx.db, req.user.tenantId, req.query.contactId) }),
  );
  app.post(
    '/payments',
    {
      ...commercial,
      schema: {
        ...commercial.schema,
        tags: ['reception'],
        body: z.object({
          contactId: z.uuid(),
          appointmentId: z.uuid().optional(),
          packageId: z.uuid().optional(),
          amountCents: z.number().int().min(0),
          method: z.enum(PAYMENT_METHODS),
          description: z.string().max(300).optional(),
        }),
        response: { 201: paymentDto, ...authErrors },
      },
    },
    async (req, reply) => reply.status(201).send(await createPayment(ctx.db, req.user.tenantId, req.user.id, req.body)),
  );
  app.post(
    '/payments/:id/confirm',
    {
      ...commercial,
      schema: { ...commercial.schema, tags: ['reception'], description: 'Confirma o pagamento (Pix/cartão) e emite o recibo.', params: idParam, response: { 200: paymentDto, ...authErrors } },
    },
    async (req) => confirmPayment(ctx.db, req.user.tenantId, req.params.id),
  );

  const receptionAlertDto = z.object({ id: z.uuid(), contactId: z.uuid(), contactName: nullableText, weekStart: z.date(), notes: nullableText, handledAt: z.date().nullable() });
  app.get(
    '/check-in-alerts',
    { ...commercial, schema: { ...commercial.schema, tags: ['reception'], description: 'Somente alertas administrativos dos check-ins (dados clínicos ficam com o médico).', response: { 200: z.object({ items: z.array(receptionAlertDto) }), ...authErrors } } },
    async (req) => ({ items: await listReceptionAlerts(ctx.db, req.user.tenantId) }),
  );
  app.post(
    '/check-in-alerts/:id/handle',
    { ...commercial, schema: { ...commercial.schema, tags: ['reception'], params: idParam, response: { 200: z.object({ id: z.uuid() }), ...authErrors } } },
    async (req) => handleAlert(ctx.db, req.user.tenantId, req.params.id, 'reception', req.user.id),
  );

  // ------------------------------------------------------------------ clinical sector (doctor)
  app.get(
    '/clinical/patients',
    { ...doctorOnly, schema: { ...doctorOnly.schema, tags: ['clinical'], response: { 200: z.object({ items: z.array(patientDto) }), ...authErrors } } },
    async (req) => ({ items: await listDoctorPatients(ctx.db, req.user.tenantId, doctorOf(req)) }),
  );

  app.get(
    '/clinical/team',
    {
      ...doctorOnly,
      schema: {
        ...doctorOnly.schema,
        tags: ['clinical'],
        description: 'Equipe clínica da instituição (médicos, nutricionistas e enfermeiros), com especialidade e direção clínica.',
        response: { 200: z.object({ items: z.array(z.object({ id: z.uuid(), name: z.string(), specialty: z.enum(CLINICAL_SPECIALTIES), clinicalDirector: z.boolean() })) }), ...authErrors },
      },
    },
    async (req) => ({ items: await listClinicalTeam(ctx.db, req.user.tenantId) }),
  );

  app.get(
    '/clinical/patients/:patientContactId/notes',
    { ...doctorOnly, schema: { ...doctorOnly.schema, tags: ['clinical'], params: contactIdParam, response: { 200: z.object({ items: z.array(clinicalNoteDto) }), ...authErrors } } },
    async (req) => ({ items: await listClinicalNotes(ctx.db, req.user.tenantId, doctorOf(req), req.params.patientContactId) }),
  );
  const noteBody = z.object({
    subjective: z.string().max(20000).optional(),
    objective: z.string().max(20000).optional(),
    assessment: z.string().max(20000).optional(),
    plan: z.string().max(20000).optional(),
    icdCodes: z.array(z.string().max(16)).max(20).optional(),
    privateNotes: z.string().max(20000).optional(),
    appointmentId: z.uuid().optional(),
  });
  app.post(
    '/clinical/patients/:patientContactId/notes',
    { ...doctorOnly, schema: { ...doctorOnly.schema, tags: ['clinical'], description: 'Rascunho SOAP (subjetivo, objetivo, avaliação com CID, plano). Só vale após validação humana.', params: contactIdParam, body: noteBody, response: { 201: clinicalNoteDto, ...authErrors } } },
    async (req, reply) => reply.status(201).send(await createClinicalNote(ctx.db, req.user.tenantId, doctorOf(req), req.params.patientContactId, req.body)),
  );
  app.patch(
    '/clinical/notes/:id',
    { ...doctorOnly, schema: { ...doctorOnly.schema, tags: ['clinical'], params: idParam, body: noteBody, response: { 200: clinicalNoteDto, ...authErrors } } },
    async (req) => updateClinicalNote(ctx.db, req.user.tenantId, doctorOf(req), req.params.id, req.body),
  );
  app.post(
    '/clinical/notes/:id/validate',
    { ...doctorOnly, schema: { ...doctorOnly.schema, tags: ['clinical'], description: 'Validação humana obrigatória do prontuário (human-in-the-loop).', params: idParam, body: z.object({ icdCodes: z.array(z.string().max(16)).max(20).optional() }).nullish(), response: { 200: clinicalNoteDto, ...authErrors } } },
    async (req) => validateClinicalNote(ctx.db, req.user.tenantId, doctorOf(req), req.params.id, req.body ?? {}),
  );

  app.get(
    '/clinical/patients/:patientContactId/measurements',
    { ...doctorOnly, schema: { ...doctorOnly.schema, tags: ['clinical'], params: contactIdParam, response: { 200: z.object({ items: z.array(measurementDto) }), ...authErrors } } },
    async (req) => ({ items: await listMeasurements(ctx.db, req.user.tenantId, doctorOf(req), req.params.patientContactId) }),
  );
  app.post(
    '/clinical/patients/:patientContactId/measurements',
    {
      ...doctorOnly,
      schema: {
        ...doctorOnly.schema,
        tags: ['clinical'],
        description: 'Série histórica de composição corporal (manual ou vinda de OCR de bioimpedância/DEXA).',
        params: contactIdParam,
        body: z.object({
          measuredAt: isoDate,
          weightKg: z.number().positive().max(500).optional(),
          bodyFatPct: z.number().min(0).max(80).optional(),
          leanMassKg: z.number().min(0).max(300).optional(),
          skeletalMuscleKg: z.number().min(0).max(200).optional(),
          visceralFat: z.number().min(0).max(60).optional(),
          bmrKcal: z.number().int().min(0).max(10000).optional(),
          circumferences: z.record(z.string(), z.number()).optional(),
          skinfolds: z.record(z.string(), z.number()).optional(),
          source: z.enum(MEASUREMENT_SOURCES).optional(),
          notes: z.string().max(2000).optional(),
        }),
        response: { 201: measurementDto, ...authErrors },
      },
    },
    async (req, reply) => reply.status(201).send(await addMeasurement(ctx.db, req.user.tenantId, doctorOf(req), req.params.patientContactId, req.body)),
  );

  app.get(
    '/clinical/patients/:patientContactId/allergies',
    { ...doctorOnly, schema: { ...doctorOnly.schema, tags: ['clinical'], params: contactIdParam, response: { 200: z.object({ items: z.array(allergyDto) }), ...authErrors } } },
    async (req) => ({ items: await listAllergies(ctx.db, req.user.tenantId, doctorOf(req), req.params.patientContactId) }),
  );
  app.post(
    '/clinical/patients/:patientContactId/allergies',
    { ...doctorOnly, schema: { ...doctorOnly.schema, tags: ['clinical'], params: contactIdParam, body: z.object({ substance: z.string().trim().min(1).max(200), severity: z.enum(ALLERGY_SEVERITIES).optional(), notes: z.string().max(1000).optional() }), response: { 201: allergyDto, ...authErrors } } },
    async (req, reply) => reply.status(201).send(await addAllergy(ctx.db, req.user.tenantId, doctorOf(req), req.params.patientContactId, req.body)),
  );

  app.get(
    '/clinical/patients/:patientContactId/exams',
    { ...doctorOnly, schema: { ...doctorOnly.schema, tags: ['clinical'], description: 'Exames com analitos comparados na faixa de referência e na faixa-alvo.', params: contactIdParam, response: { 200: z.object({ items: z.array(examDto) }), ...authErrors } } },
    async (req) => ({ items: await listExams(ctx.db, req.user.tenantId, doctorOf(req), req.params.patientContactId) }),
  );
  app.post(
    '/clinical/patients/:patientContactId/exams',
    {
      ...doctorOnly,
      schema: {
        ...doctorOnly.schema,
        tags: ['clinical'],
        description: 'Ingestão de exame (manual, OCR/PDF, HL7/FHIR, DICOM) com normalização de unidades e alertas de valores críticos.',
        params: contactIdParam,
        body: z.object({
          collectedAt: isoDate,
          labName: z.string().max(200).optional(),
          source: z.enum(EXAM_SOURCES).optional(),
          notes: z.string().max(5000).optional(),
          analytes: z
            .array(
              z.object({
                name: z.string().trim().min(1).max(100),
                label: z.string().max(200).optional(),
                value: z.number(),
                unit: z.string().max(40).optional(),
                referenceMin: z.number().optional(),
                referenceMax: z.number().optional(),
                targetMin: z.number().optional(),
                targetMax: z.number().optional(),
              }),
            )
            .max(200)
            .default([]),
        }),
        response: { 201: examDto, ...authErrors },
      },
    },
    async (req, reply) => reply.status(201).send(await createExam(ctx.db, req.user.tenantId, doctorOf(req), req.params.patientContactId, req.body)),
  );
  app.get(
    '/clinical/patients/:patientContactId/exam-alerts',
    { ...doctorOnly, schema: { ...doctorOnly.schema, tags: ['clinical'], params: contactIdParam, response: { 200: z.object({ items: z.array(z.object({ examId: z.uuid(), name: z.string(), label: nullableText, value: z.number(), unit: nullableText, status: z.string() })) }), ...authErrors } } },
    async (req) => ({ items: await listExamAlerts(ctx.db, req.user.tenantId, doctorOf(req), req.params.patientContactId) }),
  );

  app.get(
    '/clinical/patients/:patientContactId/prescriptions',
    { ...doctorOnly, schema: { ...doctorOnly.schema, tags: ['clinical'], params: contactIdParam, response: { 200: z.object({ items: z.array(prescriptionDto) }), ...authErrors } } },
    async (req) => ({ items: await listPrescriptions(ctx.db, req.user.tenantId, doctorOf(req), req.params.patientContactId) }),
  );
  app.post(
    '/clinical/patients/:patientContactId/prescriptions',
    {
      ...doctorOnly,
      schema: {
        ...doctorOnly.schema,
        tags: ['clinical'],
        description: 'Cria receita (rascunho) e roda o motor de segurança (alergias, interações, função renal/hepática, peso).',
        params: contactIdParam,
        body: z.object({
          kind: z.enum(PRESCRIPTION_KINDS),
          items: z.array(prescriptionItem.extend({ name: z.string().trim().min(1).max(200) })).min(1).max(30),
          notes: z.string().max(5000).optional(),
          appointmentId: z.uuid().optional(),
          renalImpairment: z.boolean().optional(),
          hepaticImpairment: z.boolean().optional(),
          weightKg: z.number().positive().max(500).nullable().optional(),
        }),
        response: { 201: prescriptionDto, ...authErrors },
      },
    },
    async (req, reply) => reply.status(201).send(await createPrescription(ctx.db, req.user.tenantId, doctorOf(req), req.params.patientContactId, req.body)),
  );
  app.post(
    '/clinical/prescriptions/:id/sign',
    {
      ...doctorOnly,
      schema: {
        ...doctorOnly.schema,
        tags: ['clinical'],
        description: 'Assina a receita (retorno com QR de verificação). Alerta grave bloqueia até overrideReason.',
        params: idParam,
        body: z.object({ overrideReason: z.string().max(1000).optional(), renalImpairment: z.boolean().optional(), hepaticImpairment: z.boolean().optional(), weightKg: z.number().positive().max(500).nullable().optional() }).nullish(),
        response: { 200: prescriptionDto, ...authErrors },
      },
    },
    async (req) => signPrescription(ctx.db, req.user.tenantId, doctorOf(req), req.params.id, req.body ?? {}),
  );
  app.post(
    '/clinical/prescriptions/:id/cancel',
    { ...doctorOnly, schema: { ...doctorOnly.schema, tags: ['clinical'], params: idParam, response: { 200: prescriptionDto, ...authErrors } } },
    async (req) => cancelPrescription(ctx.db, req.user.tenantId, doctorOf(req), req.params.id),
  );

  app.get(
    '/clinical/check-in-alerts',
    { ...doctorOnly, schema: { ...doctorOnly.schema, tags: ['clinical'], description: 'Alertas clínicos dos check-ins semanais (com escores).', response: { 200: z.object({ items: z.array(z.object({ id: z.uuid(), patientContactId: z.uuid(), contactName: nullableText, weekStart: z.date(), energy: z.number(), sleep: z.number(), stress: z.number(), recovery: z.number(), adherence: z.number(), notes: nullableText, handledAt: z.date().nullable() })) }), ...authErrors } } },
    async (req) => ({ items: await listDoctorAlerts(ctx.db, req.user.tenantId) }),
  );
  app.post(
    '/clinical/check-in-alerts/:id/handle',
    { ...doctorOnly, schema: { ...doctorOnly.schema, tags: ['clinical'], params: idParam, response: { 200: z.object({ id: z.uuid() }), ...authErrors } } },
    async (req) => handleAlert(ctx.db, req.user.tenantId, req.params.id, 'doctor', req.user.id),
  );

  app.get(
    '/clinical/patients/:patientContactId/reports',
    { ...doctorOnly, schema: { ...doctorOnly.schema, tags: ['clinical'], params: contactIdParam, response: { 200: z.object({ items: z.array(reportDto) }), ...authErrors } } },
    async (req) => ({ items: await listPatientReports(ctx.db, req.user.tenantId, doctorOf(req), req.params.patientContactId) }),
  );
  app.post(
    '/clinical/patients/:patientContactId/reports',
    {
      ...doctorOnly,
      schema: {
        ...doctorOnly.schema,
        tags: ['clinical'],
        description: 'Cria o relatório em linguagem acessível; publish=true publica no portal do paciente (exige prontuário validado).',
        params: contactIdParam,
        body: z.object({ title: z.string().trim().min(1).max(200), summary: z.string().trim().min(1).max(20000), focus90Days: z.string().max(5000).optional(), metrics: z.record(z.string(), z.unknown()).optional(), publish: z.boolean().optional() }),
        response: { 201: reportDto, ...authErrors },
      },
    },
    async (req, reply) => reply.status(201).send(await createPatientReport(ctx.db, req.user.tenantId, doctorOf(req), req.params.patientContactId, req.body)),
  );

  // ------------------------------------------------------------------ AI clinical analysis (integrated map)
  app.get(
    '/clinical/patients/:patientContactId/ai-analyses',
    { ...doctorOnly, schema: { ...doctorOnly.schema, tags: ['clinical'], description: 'Análises de IA já geradas para este paciente (mais recentes primeiro).', params: contactIdParam, response: { 200: z.object({ items: z.array(aiAnalysisDto) }), ...authErrors } } },
    async (req) => ({ items: await listClinicalAiAnalyses(ctx.db, req.user.tenantId, doctorOf(req), req.params.patientContactId) }),
  );
  app.post(
    '/clinical/patients/:patientContactId/ai-analysis',
    {
      ...doctorOnly,
      schema: {
        ...doctorOnly.schema,
        tags: ['clinical'],
        description:
          'Análise de IA (apoio à decisão) sobre o mapa integrado do paciente: prontuários de toda a equipe, composição corporal, exames, alergias, receitas, check-ins e relatórios. Usa o provedor de IA do tenant; não envia notas privadas nem telefone/e-mail.',
        params: contactIdParam,
        body: z.object({ focus: z.string().trim().max(500).optional() }).nullish(),
        response: { 201: aiAnalysisDto, ...authErrors },
      },
    },
    async (req, reply) => reply.status(201).send(await runClinicalAiAnalysis(ctx.db, clinicalAi, req.user.tenantId, doctorOf(req), req.params.patientContactId, req.body ?? {})),
  );

  // ------------------------------------------------------------------ patient portal
  app.get(
    '/patient/reports',
    { ...patientOnly, schema: { ...patientOnly.schema, tags: ['patient'], description: 'Somente relatórios publicados pelo médico.', response: { 200: z.object({ items: z.array(z.object({ id: z.uuid(), title: z.string(), summary: z.string(), focus90Days: nullableText, metrics: z.record(z.string(), z.unknown()).nullable(), publishedAt: z.date().nullable() })) }), ...authErrors } } },
    async (req) => ({ items: await listPublishedReports(ctx.db, patientOf(req)) }),
  );
  app.get(
    '/patient/prescriptions',
    { ...patientOnly, schema: { ...patientOnly.schema, tags: ['patient'], description: 'Somente receitas assinadas, com o código de verificação.', response: { 200: z.object({ items: z.array(prescriptionDto.pick({ id: true, kind: true, items: true, notes: true, signedAt: true, verificationCode: true })) }), ...authErrors } } },
    async (req) => ({ items: await listPatientPrescriptions(ctx.db, patientOf(req)) }),
  );
  app.get(
    '/patient/measurements',
    { ...patientOnly, schema: { ...patientOnly.schema, tags: ['patient'], response: { 200: z.object({ items: z.array(measurementDto.pick({ id: true, measuredAt: true, weightKg: true, bodyFatPct: true, leanMassKg: true, skeletalMuscleKg: true, visceralFat: true, bmrKcal: true, source: true })) }), ...authErrors } } },
    async (req) => ({ items: await listPatientMeasurements(ctx.db, patientOf(req)) }),
  );
  app.get(
    '/patient/appointments',
    { ...patientOnly, schema: { ...patientOnly.schema, tags: ['patient'], response: { 200: z.object({ items: z.array(z.object({ id: z.uuid(), type: z.enum(APPOINTMENT_TYPES), specialty: nullableText, title: nullableText, scheduledAt: z.date(), durationMinutes: z.number(), status: z.enum(APPOINTMENT_STATUSES), doctorName: nullableText })) }), ...authErrors } } },
    async (req) => ({ items: await listPatientAppointments(ctx.db, patientOf(req)) }),
  );
  app.get(
    '/patient/exams',
    { ...patientOnly, schema: { ...patientOnly.schema, tags: ['patient'], response: { 200: z.object({ items: z.array(z.object({ id: z.uuid(), collectedAt: z.date(), labName: nullableText, source: z.enum(EXAM_SOURCES), status: z.enum(['pending_review', 'reviewed']), createdAt: z.date(), attachments: z.array(attachmentDto) })) }), ...authErrors } } },
    async (req) => ({ items: await listPatientExams(ctx.db, patientOf(req)) }),
  );
  app.post(
    '/patient/exams',
    {
      ...patientOnly,
      schema: {
        ...patientOnly.schema,
        tags: ['patient'],
        description: 'Envio de exame antes do retorno: entra na fila de revisão do médico.',
        body: z.object({ collectedAt: isoDate.optional(), labName: z.string().max(200).optional(), notes: z.string().max(2000).optional() }),
        response: { 201: z.object({ id: z.uuid(), collectedAt: z.date(), labName: nullableText, source: z.enum(EXAM_SOURCES), status: z.enum(['pending_review', 'reviewed']), createdAt: z.date() }), ...authErrors },
      },
    },
    async (req, reply) => reply.status(201).send(await uploadPatientExam(ctx.db, patientOf(req), req.body)),
  );
  app.get(
    '/patient/check-ins',
    { ...patientOnly, schema: { ...patientOnly.schema, tags: ['patient'], response: { 200: z.object({ items: z.array(z.object({ id: z.uuid(), weekStart: z.date(), energy: z.number(), sleep: z.number(), stress: z.number(), recovery: z.number(), adherence: z.number(), notes: nullableText, alertLevel: z.enum(CHECK_IN_ALERT_LEVELS), createdAt: z.date() })) }), ...authErrors } } },
    async (req) => ({ items: await listPatientCheckIns(ctx.db, patientOf(req)) }),
  );
  app.post(
    '/patient/check-ins',
    {
      ...patientOnly,
      schema: {
        ...patientOnly.schema,
        tags: ['patient'],
        description: 'Check-in semanal (1..5). Sinais clínicos vão para o médico; pedidos administrativos vão para a recepção.',
        body: checkInSchema,
        response: { 201: z.object({ id: z.uuid(), weekStart: z.date(), alertLevel: z.enum(CHECK_IN_ALERT_LEVELS), escalatedTo: z.enum(['none', 'reception', 'doctor']) }), ...authErrors },
      },
    },
    async (req, reply) => {
      const actor = patientOf(req);
      const row = await submitCheckIn(ctx.db, actor, req.body);
      // Evolution trail: every weekly check-in is read by AI (best effort, never blocks the check-in).
      if (actor.patientContactId) await tryGenerateEvolutionReading(ctx.db, clinicalAi, req.user.tenantId, actor.patientContactId, 'check_in');
      return reply.status(201).send(row);
    },
  );
  app.get(
    '/patient/consents',
    { ...patientOnly, schema: { ...patientOnly.schema, tags: ['patient'], response: { 200: z.object({ items: z.array(z.object({ kind: z.enum(CONSENT_KINDS), granted: z.boolean(), grantedAt: z.date().nullable(), revokedAt: z.date().nullable() })) }), ...authErrors } } },
    async (req) => ({ items: await listPatientConsents(ctx.db, patientOf(req)) }),
  );
  app.put(
    '/patient/consents/:kind',
    {
      ...patientOnly,
      schema: {
        ...patientOnly.schema,
        tags: ['patient'],
        description: 'Consentimento granular (voz/IA, dados sensíveis, wearables, tratamento de dados).',
        params: z.object({ kind: z.enum(CONSENT_KINDS) }),
        body: z.object({ granted: z.boolean() }),
        response: { 200: z.object({ kind: z.enum(CONSENT_KINDS), granted: z.boolean(), grantedAt: z.date().nullable(), revokedAt: z.date().nullable() }), ...authErrors },
      },
    },
    async (req) => setPatientConsent(ctx.db, patientOf(req), req.params.kind, req.body.granted),
  );
  // ------------------------------------------------------------------ patient <-> team chat + evolution readings
  const teamChat = { preHandler: app.requireRole('doctor', 'admin', 'manager', 'agent'), schema: { security: bearer } };
  const careMsgDto = z.object({ id: z.uuid(), sender: z.enum(['patient', 'team']), body: z.string(), routedTo: z.enum(CARE_ROUTINGS).nullable(), createdAt: z.date() });
  app.get(
    '/patient/care-messages',
    { ...patientOnly, schema: { ...patientOnly.schema, tags: ['patient'], description: 'Chat do paciente com a equipe da clínica (histórico da própria conversa).', response: { 200: z.object({ items: z.array(careMsgDto) }), ...authErrors } } },
    async (req) => ({ items: await listPatientCareMessages(ctx.db, patientOf(req)) }),
  );
  app.post(
    '/patient/care-messages',
    { ...patientOnly, schema: { ...patientOnly.schema, tags: ['patient'], description: 'Envia mensagem à equipe; sinais clínicos são encaminhados ao time clínico e pedidos administrativos à recepção.', body: z.object({ body: z.string().trim().min(1).max(4000) }), response: { 201: careMsgDto, ...authErrors } } },
    async (req, reply) => reply.status(201).send(await sendPatientCareMessage(ctx.db, patientOf(req), req.body.body)),
  );

  const teamMsgDto = careMsgDto.extend({ senderUserId: z.uuid().nullable() });
  app.get(
    '/clinical/team-chat/threads',
    {
      ...teamChat,
      schema: {
        ...teamChat.schema,
        tags: ['clinical'],
        description: 'Conversas dos pacientes com a equipe (mais recentes primeiro), com o encaminhamento da última mensagem.',
        response: {
          200: z.object({
            items: z.array(
              z.object({
                patientContactId: z.uuid(),
                patientName: nullableText,
                lastAt: z.string(),
                lastBody: z.string(),
                lastRoutedTo: z.enum(CARE_ROUTINGS).nullable(),
                clinicalCount: z.number().int(),
                total: z.number().int(),
              }),
            ),
          }),
          ...authErrors,
        },
      },
    },
    async (req) => ({
      items: (await listCareThreads(ctx.db, req.user.tenantId)).map((t) => ({
        patientContactId: t.patientContactId,
        patientName: t.patientName,
        lastAt: new Date(t.lastAt).toISOString(),
        lastBody: t.lastBody,
        lastRoutedTo: t.lastRoutedTo === 'clinical' ? ('clinical' as const) : t.lastRoutedTo === 'reception' ? ('reception' as const) : null,
        clinicalCount: t.clinicalCount,
        total: t.total,
      })),
    }),
  );
  app.get(
    '/clinical/team-chat/threads/:patientContactId/messages',
    { ...teamChat, schema: { ...teamChat.schema, tags: ['clinical'], params: contactIdParam, response: { 200: z.object({ items: z.array(teamMsgDto) }), ...authErrors } } },
    async (req) => ({ items: await listCareThreadMessages(ctx.db, req.user.tenantId, req.params.patientContactId) }),
  );
  app.post(
    '/clinical/team-chat/threads/:patientContactId/messages',
    { ...teamChat, schema: { ...teamChat.schema, tags: ['clinical'], params: contactIdParam, body: z.object({ body: z.string().trim().min(1).max(4000) }), response: { 201: teamMsgDto, ...authErrors } } },
    async (req, reply) => reply.status(201).send(await sendTeamCareMessage(ctx.db, req.user.tenantId, req.params.patientContactId, req.user.id, req.body.body)),
  );
  app.post(
    '/clinical/team-chat/threads/:patientContactId/ai-suggest',
    {
      ...teamChat,
      schema: {
        ...teamChat.schema,
        tags: ['clinical'],
        description: 'Sugestão de resposta redigida pela IA com base na conversa e no mapa integrado do paciente (não é enviada).',
        params: contactIdParam,
        response: { 200: z.object({ suggestion: z.string(), followUps: z.array(z.string()), sources: z.array(z.string()), model: z.string() }), ...authErrors },
      },
    },
    async (req) => {
      const input = await buildCareSuggestionInput(ctx.db, req.user.tenantId, req.params.patientContactId);
      try {
        const r = await textAi({ tenantId: req.user.tenantId, system: input.system, user: input.user });
        return { suggestion: r.answer, followUps: r.followUps, sources: r.sources, model: r.model };
      } catch {
        throw new AppError('SERVICE_UNAVAILABLE', 'Não foi possível gerar a sugestão com IA agora. Verifique o provedor de IA em Configuração > Conectores.');
      }
    },
  );

  const evolutionDto = z.object({
    id: z.uuid(),
    tenantId: z.uuid(),
    patientContactId: z.uuid(),
    source: z.enum(['check_in', 'exam', 'measurement', 'manual']),
    promptVersion: z.string(),
    model: z.string(),
    analysis: z.object({
      summary: z.string(),
      trends: z.array(z.string()),
      alerts: z.array(z.object({ level: z.enum(CLINICAL_AI_ALERT_LEVELS), text: z.string() })),
      suggestedQuestions: z.array(z.string()),
      nextSteps: z.array(z.string()),
    }),
    tokensIn: z.number().int(),
    tokensOut: z.number().int(),
    createdAt: z.date(),
    updatedAt: z.date(),
  });
  app.get(
    '/clinical/patients/:patientContactId/evolution',
    { ...doctorOnly, schema: { ...doctorOnly.schema, tags: ['clinical'], description: 'Leituras de evolução do paciente geradas por IA (automáticas após check-ins ou sob demanda).', params: contactIdParam, response: { 200: z.object({ items: z.array(evolutionDto) }), ...authErrors } } },
    async (req) => ({ items: await listEvolutionReadings(ctx.db, req.user.tenantId, doctorOf(req), req.params.patientContactId) }),
  );
  app.post(
    '/clinical/patients/:patientContactId/evolution',
    { ...doctorOnly, schema: { ...doctorOnly.schema, tags: ['clinical'], description: 'Gera agora uma nova leitura da trilha de evolução do paciente com IA.', params: contactIdParam, response: { 201: evolutionDto, ...authErrors } } },
    async (req, reply) => {
      await assertDoctorPatient(ctx.db, req.user.tenantId, doctorOf(req), req.params.patientContactId);
      try {
        return reply.status(201).send(await generateEvolutionReading(ctx.db, clinicalAi, req.user.tenantId, req.params.patientContactId, 'manual', req.user.id));
      } catch (err) {
        if (err instanceof AppError) throw err;
        throw new AppError('SERVICE_UNAVAILABLE', 'Não foi possível gerar a leitura de evolução com IA agora. Verifique o provedor de IA em Configuração > Conectores.');
      }
    },
  );

  // ------------------------------------------------------------------ patient timeline
  const timelineEventDto = z.object({
    id: z.string(),
    type: z.enum(['appointment', 'clinical_note', 'measurement', 'exam', 'prescription', 'check_in', 'report', 'evolution_ai', 'ai_analysis']),
    at: z.date(),
    title: z.string(),
    detail: z.string(),
    status: nullableText,
    professional: nullableText,
    specialty: z.enum(CLINICAL_SPECIALTIES).nullable(),
  });
  app.get(
    '/clinical/patients/:patientContactId/timeline',
    { ...doctorOnly, schema: { ...doctorOnly.schema, tags: ['clinical'], description: 'Trilha de evolução: todos os eventos do plano integrado (consultas, prontuários, medidas, exames, receitas, check-ins, relatórios e IA), mais recentes primeiro.', params: contactIdParam, response: { 200: z.object({ items: z.array(timelineEventDto) }), ...authErrors } } },
    async (req) => ({ items: await getPatientTimeline(ctx.db, req.user.tenantId, doctorOf(req), req.params.patientContactId) }),
  );

  // ------------------------------------------------------------------ exam documents/photos (private files)
  async function readUpload(req: { isMultipart: () => boolean; file: () => Promise<{ filename: string; mimetype: string; toBuffer: () => Promise<Buffer> } | undefined> }): Promise<{ filename: string; mimetype: string; data: Buffer }> {
    if (!req.isMultipart()) throw new AppError('BAD_REQUEST', 'Envie multipart/form-data com o campo file');
    const part = await req.file();
    if (!part) throw new AppError('BAD_REQUEST', 'Campo file ausente');
    try {
      return { filename: part.filename, mimetype: part.mimetype, data: await part.toBuffer() };
    } catch {
      throw new AppError('PAYLOAD_TOO_LARGE', 'Arquivo maior que 10 MB');
    }
  }
  app.post('/clinical/exams/:id/attachments', { ...doctorOnly, schema: { ...doctorOnly.schema, hide: true, params: idParam } }, async (req, reply) => {
    const exam = await findExamForAttachment(ctx.db, req.user.tenantId, req.params.id);
    await assertDoctorPatient(ctx.db, req.user.tenantId, doctorOf(req), exam.patientContactId);
    const file = await readUpload(req as never);
    const meta = await saveExamAttachment(ctx.db, req.user.tenantId, exam.id, exam.patientContactId, file, req.user.id);
    await logAccess(ctx.db, req.user.tenantId, accessClient(req), 'update', 'exam', exam.id);
    return reply.status(201).send(meta);
  });
  app.get('/clinical/exam-attachments/:id', { ...doctorOnly, schema: { ...doctorOnly.schema, hide: true, params: idParam } }, async (req, reply) => {
    const row = await getExamAttachment(ctx.db, req.user.tenantId, req.params.id);
    await assertDoctorPatient(ctx.db, req.user.tenantId, doctorOf(req), row.patientContactId);
    const bytes = await readAttachmentBytes(row);
    return reply.header('content-type', row.mimeType).header('content-disposition', `inline; filename="${row.fileName.replace(/["\r\n]/g, '_')}"`).header('cache-control', 'private, no-store').send(bytes);
  });
  app.post('/patient/exams/:id/attachments', { ...patientOnly, schema: { ...patientOnly.schema, hide: true, params: idParam } }, async (req, reply) => {
    const exam = await findExamForAttachment(ctx.db, req.user.tenantId, req.params.id);
    const actor = patientOf(req);
    if (!actor.patientContactId || exam.patientContactId !== actor.patientContactId) throw new AppError('NOT_FOUND', 'Exame não encontrado');
    const file = await readUpload(req as never);
    const meta = await saveExamAttachment(ctx.db, req.user.tenantId, exam.id, exam.patientContactId, file, req.user.id);
    return reply.status(201).send(meta);
  });
  app.get('/patient/exam-attachments/:id', { ...patientOnly, schema: { ...patientOnly.schema, hide: true, params: idParam } }, async (req, reply) => {
    const row = await getExamAttachment(ctx.db, req.user.tenantId, req.params.id);
    const actor = patientOf(req);
    if (!actor.patientContactId || row.patientContactId !== actor.patientContactId) throw new AppError('NOT_FOUND', 'Anexo não encontrado');
    const bytes = await readAttachmentBytes(row);
    return reply.header('content-type', row.mimeType).header('content-disposition', `inline; filename="${row.fileName.replace(/["\r\n]/g, '_')}"`).header('cache-control', 'private, no-store').send(bytes);
  });

};

