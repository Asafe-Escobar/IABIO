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
  CLINICAL_DOCUMENT_KINDS,
  CLINICAL_DOCUMENT_STATUSES,
  CLINICAL_SPECIALTIES,
  VITAL_SIGN_LIMITS,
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
import {
  generateEvolutionReading,
  listClinicalAiAnalyses,
  listEvolutionReadings,
  listPreConsultSummaries,
  runClinicalAiAnalysis,
  runPreConsultSummary,
  tryGenerateEvolutionReading,
  type ClinicalAiRunner,
  type TextAiRunner,
} from '../services/clinical-ai.js';
import {
  addVitalSign,
  cancelClinicalDocument,
  createClinicalDocument,
  createSpecialtyAssessment,
  getClinicalProfile,
  getPublicClinicalDocument,
  listClinicalDocuments,
  listSpecialtyAssessments,
  listVitalSigns,
  upsertClinicalProfile,
} from '../services/clinical-record.js';
import { buildCareSuggestionInput, listCareThreadMessages, listCareThreads, listPatientCareMessages, sendPatientCareMessage, sendTeamCareMessage } from '../services/care-chat.js';
import { EXAM_FILE_MAX_BYTES, findExamForAttachment, getExamAttachment, readAttachmentBytes, saveExamAttachment } from '../services/exam-files.js';
import { extractExamWithAi, type ExamVisionRunner } from '../services/exam-vision.js';
import { AUDIO_MAX_BYTES, transcribeAudio, type AudioTranscriptionRunner } from '../services/audio-transcription.js';
import { logAccess } from '../services/access-logs.js';
import type { AccessLogResourceType } from '@crm/shared';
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
  listPatientDocuments,
  listPatientExams,
  listPatientMeasurements,
  listPatientPrescriptions,
  listPublishedReports,
  setPatientConsent,
  submitCheckIn,
  uploadPatientExam,
  type PatientActor,
  assertConsent,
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
  physicalExam: z.string(),
  hypotheses: z.array(z.string()),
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
const vitalSignDto = z.object({
  id: z.uuid(),
  tenantId: z.uuid(),
  patientContactId: z.uuid(),
  measuredAt: z.date(),
  systolic: z.number().int().nullable(),
  diastolic: z.number().int().nullable(),
  heartRate: z.number().int().nullable(),
  respiratoryRate: z.number().int().nullable(),
  temperatureC: numeric,
  oxygenSaturation: z.number().int().nullable(),
  weightKg: numeric,
  heightCm: numeric,
  bmi: numeric,
  painScale: z.number().int().nullable(),
  notes: nullableText,
  recordedBy: z.uuid(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
const clinicalProfileDto = z.object({
  id: z.uuid(),
  tenantId: z.uuid(),
  patientContactId: z.uuid(),
  bloodType: nullableText,
  chronicConditions: z.array(z.string()),
  surgeries: z.array(z.string()),
  familyHistory: nullableText,
  currentMedications: z.array(z.string()),
  lifestyle: nullableText,
  gynecologicalObstetricHistory: nullableText,
  notes: nullableText,
  updatedBy: z.uuid().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
const specialtyAssessmentDto = z.object({
  id: z.uuid(),
  tenantId: z.uuid(),
  patientContactId: z.uuid(),
  professionalUserId: z.uuid(),
  specialty: z.enum(CLINICAL_SPECIALTIES),
  assessedAt: z.date(),
  data: z.record(z.string(), z.unknown()),
  notes: nullableText,
  createdAt: z.date(),
  updatedAt: z.date(),
});
const clinicalDocumentDto = z.object({
  id: z.uuid(),
  tenantId: z.uuid(),
  patientContactId: z.uuid(),
  doctorUserId: z.uuid(),
  kind: z.enum(CLINICAL_DOCUMENT_KINDS),
  title: z.string(),
  body: z.record(z.string(), z.unknown()),
  status: z.enum(CLINICAL_DOCUMENT_STATUSES),
  issuedAt: z.date(),
  verificationCode: z.string(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
const publicClinicalDocumentDto = z.object({
  kind: z.enum(CLINICAL_DOCUMENT_KINDS),
  patientName: z.string().nullable(),
  issuedAt: z.date(),
  issuerName: z.string(),
  specialty: z.enum(CLINICAL_SPECIALTIES).nullable(),
  status: z.enum(CLINICAL_DOCUMENT_STATUSES),
});
const preConsultSummaryDto = z.object({
  id: z.uuid(),
  tenantId: z.uuid(),
  patientContactId: z.uuid(),
  requestedBy: z.uuid(),
  promptVersion: z.string(),
  model: z.string(),
  analysis: z.object({
    objective: z.string(),
    relevantHistory: z.array(z.string()),
    allergiesMedications: z.array(z.string()),
    pendingExams: z.array(z.string()),
    attentionPoints: z.array(z.string()),
  }),
  tokensIn: z.number().int(),
  tokensOut: z.number().int(),
  latencyMs: z.number().int().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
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
const examExtractionAnalyteDto = z.object({
  name: z.string(),
  label: nullableText,
  value: z.number(),
  unit: nullableText,
  referenceMin: numeric,
  referenceMax: numeric,
  targetMin: numeric,
  targetMax: numeric,
  confidence: z.number().nullable(),
});
const examExtractionDto = z.object({
  analytes: z.array(examExtractionAnalyteDto),
  notes: nullableText,
  attachmentId: z.uuid(),
  applied: z.boolean(),
});
const patientDocumentDto = z.object({
  id: z.uuid(),
  kind: z.enum(CLINICAL_DOCUMENT_KINDS),
  title: z.string(),
  body: z.record(z.string(), z.unknown()),
  issuedAt: z.date(),
  issuerName: z.string(),
  specialty: z.enum(CLINICAL_SPECIALTIES).nullable(),
  verificationCode: z.string(),
  status: z.enum(CLINICAL_DOCUMENT_STATUSES),
});
const checkInSchema = z.object({
  energy: z.number().int().min(1).max(5),
  sleep: z.number().int().min(1).max(5),
  stress: z.number().int().min(1).max(5),
  recovery: z.number().int().min(1).max(5),
  adherence: z.number().int().min(1).max(5),
  notes: z.string().max(2000).optional(),
  weekStart: isoDate.optional(),
});

/** Resource behind a clinical GET route (for the read access log); null = not clinical data. */
const CLINICAL_READ_TYPES: Record<string, AccessLogResourceType> = {
  notes: 'clinical_note',
  measurements: 'body_measurement',
  allergies: 'patient_clinical_profile',
  exams: 'exam',
  'exam-alerts': 'exam',
  prescriptions: 'prescription',
  reports: 'patient_report',
  'vital-signs': 'vital_sign',
  'clinical-profile': 'patient_clinical_profile',
  'specialty-assessments': 'specialty_assessment',
  documents: 'clinical_document',
  'ai-analyses': 'clinical_ai_analysis',
  evolution: 'clinical_ai_analysis',
  'pre-consult-summary': 'pre_consult_summary',
  timeline: 'patient_clinical_profile',
};
function clinicalReadTarget(route: string, params: Record<string, string | undefined>): { type: AccessLogResourceType; id: string | null } | null {
  const m = /^\/v1\/clinical\/patients\/:patientContactId\/([\w-]+)$/.exec(route);
  if (m) {
    const type = CLINICAL_READ_TYPES[m[1]!];
    return type ? { type, id: params.patientContactId ?? null } : null;
  }
  if (route === '/v1/clinical/exam-attachments/:id') return { type: 'exam', id: params.id ?? null };
  if (route === '/v1/clinical/team-chat/threads/:patientContactId/messages') return { type: 'message', id: params.patientContactId ?? null };
  if (route === '/v1/clinical/team-chat/threads') return { type: 'message', id: null };
  return null;
}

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

export const clinicalRoutes: FastifyPluginAsyncZod<{
  ctx: ServiceCtx;
  clinicalAi: ClinicalAiRunner;
  textAi: TextAiRunner;
  examVision: ExamVisionRunner;
  audioTranscription: AudioTranscriptionRunner;
}> = async (app, { ctx, clinicalAi, textAi, examVision, audioTranscription }) => {
  // Multipart uploads (exam documents/photos up to 10 MB, voice dictation up to 25 MB), encapsulated to this plugin.
  await app.register(fastifyMultipart, { limits: { fileSize: 25 * 1024 * 1024, files: 1, fields: 4 } });
  const commercial = { preHandler: app.requireRole(...COMMERCIAL), schema: { security: bearer } };
  // Admin (master) has access to everything the doctor and the reception have.
  const doctorOnly = { preHandler: app.requireRole('doctor', 'admin'), schema: { security: bearer } };
  const patientOnly = { preHandler: app.requireRole('patient'), schema: { security: bearer } };

  // LGPD (AGENTS.md §11): every successful read of clinical data by the team is logged (ids only),
  // before the data leaves; no log, no data.
  app.addHook('onSend', async (req, reply, payload) => {
    if (req.method !== 'GET' || reply.statusCode >= 300 || !req.user || req.user.role === 'patient') return payload;
    const target = clinicalReadTarget(req.routeOptions.url ?? '', req.params as Record<string, string | undefined>);
    if (target) await logAccess(ctx.db, req.user.tenantId, accessClient(req), 'view', target.type, target.id);
    return payload;
  });
  const contactIdParam = z.object({ patientContactId: z.uuid() });

  // ------------------------------------------------------------------ public: pre-consultation anamnesis link
  // Public capability links: limited per IP (guessing tokens, spam).
  const publicLimit = { preHandler: app.rateLimit({ max: 30, timeWindow: '15 minutes', keyGenerator: (req) => `anamnesis-ip:${req.ip}` }) };
  app.get(
    '/public/anamnesis/:token',
    {
      ...publicLimit,
      schema: {
        tags: ['public'],
        description: 'Status do link de anamnese enviado ao paciente (sem login; o token é a credencial). Vale 7 dias; depois, 404.',
        params: z.object({ token: z.uuid() }),
        response: { 200: z.object({ status: z.enum(['pending', 'filled']) }), ...authErrors },
      },
    },
    async (req) => getAnamnesisStatus(ctx.db, req.params.token),
  );
  app.post(
    '/public/anamnesis/:token',
    {
      ...publicLimit,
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
    physicalExam: z.string().max(20000).optional(),
    hypotheses: z.array(z.string().trim().min(1).max(300)).max(30).optional(),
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

  app.post(
    '/clinical/exams/:examId/ai-extract',
    {
      ...doctorOnly,
      schema: {
        ...doctorOnly.schema,
        tags: ['clinical'],
        description: 'Extrai analitos de exame anexado (PDF ou imagem) com IA de visão/OCR. apply=true insere os analitos (até 30) e marca o exame como revisado.',
        params: z.object({ examId: z.uuid() }),
        body: z.object({ attachmentId: z.uuid().optional(), apply: z.boolean().optional() }).nullish(),
        response: { 200: examExtractionDto, ...authErrors },
      },
    },
    async (req) => extractExamWithAi(ctx.db, examVision, req.user.tenantId, doctorOf(req), req.params.examId, req.body ?? {}),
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

  // ------------------------------------------------------------------ PEP: vital signs, clinical profile, specialty assessments, documents
  app.get(
    '/clinical/patients/:patientContactId/vital-signs',
    { ...doctorOnly, schema: { ...doctorOnly.schema, tags: ['clinical'], description: 'Sinais vitais do paciente, mais recentes primeiro.', params: contactIdParam, response: { 200: z.object({ items: z.array(vitalSignDto) }), ...authErrors } } },
    async (req) => ({ items: await listVitalSigns(ctx.db, req.user.tenantId, doctorOf(req), req.params.patientContactId) }),
  );
  app.post(
    '/clinical/patients/:patientContactId/vital-signs',
    {
      ...doctorOnly,
      schema: {
        ...doctorOnly.schema,
        tags: ['clinical'],
        description: 'Registra sinais vitais (IMC calculado automaticamente quando peso e altura são informados).',
        params: contactIdParam,
        body: z.object({
          measuredAt: isoDate.optional(),
          systolic: z.number().int().min(VITAL_SIGN_LIMITS.systolic.min).max(VITAL_SIGN_LIMITS.systolic.max).optional(),
          diastolic: z.number().int().min(VITAL_SIGN_LIMITS.diastolic.min).max(VITAL_SIGN_LIMITS.diastolic.max).optional(),
          heartRate: z.number().int().min(VITAL_SIGN_LIMITS.heartRate.min).max(VITAL_SIGN_LIMITS.heartRate.max).optional(),
          respiratoryRate: z.number().int().min(VITAL_SIGN_LIMITS.respiratoryRate.min).max(VITAL_SIGN_LIMITS.respiratoryRate.max).optional(),
          temperatureC: z.number().min(VITAL_SIGN_LIMITS.temperatureC.min).max(VITAL_SIGN_LIMITS.temperatureC.max).optional(),
          oxygenSaturation: z.number().int().min(VITAL_SIGN_LIMITS.oxygenSaturation.min).max(VITAL_SIGN_LIMITS.oxygenSaturation.max).optional(),
          weightKg: z.number().min(VITAL_SIGN_LIMITS.weightKg.min).max(VITAL_SIGN_LIMITS.weightKg.max).optional(),
          heightCm: z.number().min(VITAL_SIGN_LIMITS.heightCm.min).max(VITAL_SIGN_LIMITS.heightCm.max).optional(),
          painScale: z.number().int().min(VITAL_SIGN_LIMITS.painScale.min).max(VITAL_SIGN_LIMITS.painScale.max).optional(),
          notes: z.string().max(2000).optional(),
        }),
        response: { 201: vitalSignDto, ...authErrors },
      },
    },
    async (req, reply) => reply.status(201).send(await addVitalSign(ctx.db, req.user.tenantId, doctorOf(req), req.params.patientContactId, req.body)),
  );

  app.get(
    '/clinical/patients/:patientContactId/clinical-profile',
    { ...doctorOnly, schema: { ...doctorOnly.schema, tags: ['clinical'], description: 'Perfil clínico do paciente (um por paciente/tenant).', params: contactIdParam, response: { 200: clinicalProfileDto.nullable(), ...authErrors } } },
    async (req) => getClinicalProfile(ctx.db, req.user.tenantId, doctorOf(req), req.params.patientContactId),
  );
  app.put(
    '/clinical/patients/:patientContactId/clinical-profile',
    {
      ...doctorOnly,
      schema: {
        ...doctorOnly.schema,
        tags: ['clinical'],
        description: 'Cria ou atualiza o perfil clínico do paciente (upsert, com auditoria).',
        params: contactIdParam,
        body: z.object({
          bloodType: z.string().trim().max(20).nullable().optional(),
          chronicConditions: z.array(z.string().trim().max(200)).max(100).optional(),
          surgeries: z.array(z.string().trim().max(200)).max(100).optional(),
          familyHistory: z.string().max(10000).nullable().optional(),
          currentMedications: z.array(z.string().trim().max(200)).max(100).optional(),
          lifestyle: z.string().max(10000).nullable().optional(),
          gynecologicalObstetricHistory: z.string().max(10000).nullable().optional(),
          notes: z.string().max(10000).nullable().optional(),
        }),
        response: { 200: clinicalProfileDto, ...authErrors },
      },
    },
    async (req) => upsertClinicalProfile(ctx.db, req.user.tenantId, doctorOf(req), req.params.patientContactId, req.body),
  );

  app.get(
    '/clinical/patients/:patientContactId/specialty-assessments',
    {
      ...doctorOnly,
      schema: {
        ...doctorOnly.schema,
        tags: ['clinical'],
        description: 'Avaliações por especialidade do paciente (filtro opcional por especialidade).',
        params: contactIdParam,
        querystring: z.object({ specialty: z.enum(CLINICAL_SPECIALTIES).optional() }),
        response: { 200: z.object({ items: z.array(specialtyAssessmentDto) }), ...authErrors },
      },
    },
    async (req) => ({ items: await listSpecialtyAssessments(ctx.db, req.user.tenantId, doctorOf(req), req.params.patientContactId, { specialty: req.query.specialty }) }),
  );
  app.post(
    '/clinical/patients/:patientContactId/specialty-assessments',
    {
      ...doctorOnly,
      schema: {
        ...doctorOnly.schema,
        tags: ['clinical'],
        description: 'Registra uma avaliação da especialidade (dados validados conforme a especialidade, até 20 mil caracteres).',
        params: contactIdParam,
        body: z.object({
          specialty: z.enum(CLINICAL_SPECIALTIES),
          assessedAt: isoDate.optional(),
          data: z.record(z.string(), z.unknown()),
          notes: z.string().max(5000).optional(),
        }),
        response: { 201: specialtyAssessmentDto, ...authErrors },
      },
    },
    async (req, reply) => reply.status(201).send(await createSpecialtyAssessment(ctx.db, req.user.tenantId, doctorOf(req), req.params.patientContactId, req.body)),
  );

  app.get(
    '/clinical/patients/:patientContactId/documents',
    { ...doctorOnly, schema: { ...doctorOnly.schema, tags: ['clinical'], description: 'Documentos clínicos do paciente (atestados, declarações, encaminhamentos, laudos e solicitações de exames).', params: contactIdParam, response: { 200: z.object({ items: z.array(clinicalDocumentDto) }), ...authErrors } } },
    async (req) => ({ items: await listClinicalDocuments(ctx.db, req.user.tenantId, doctorOf(req), req.params.patientContactId) }),
  );
  app.post(
    '/clinical/patients/:patientContactId/documents',
    {
      ...doctorOnly,
      schema: {
        ...doctorOnly.schema,
        tags: ['clinical'],
        description: 'Emite um documento clínico com código de verificação para QR e corpo validado conforme o tipo.',
        params: contactIdParam,
        body: z.object({
          kind: z.enum(CLINICAL_DOCUMENT_KINDS),
          title: z.string().trim().min(1).max(200),
          body: z.record(z.string(), z.unknown()),
          issuedAt: isoDate.optional(),
        }),
        response: { 201: clinicalDocumentDto, ...authErrors },
      },
    },
    async (req, reply) => reply.status(201).send(await createClinicalDocument(ctx.db, req.user.tenantId, doctorOf(req), req.params.patientContactId, req.body)),
  );
  app.post(
    '/clinical/documents/:id/cancel',
    { ...doctorOnly, schema: { ...doctorOnly.schema, tags: ['clinical'], description: 'Cancela um documento clínico emitido.', params: idParam, response: { 200: clinicalDocumentDto, ...authErrors } } },
    async (req) => cancelClinicalDocument(ctx.db, req.user.tenantId, doctorOf(req), req.params.id),
  );
  app.get(
    '/public/clinical-documents/:code',
    {
      preHandler: app.rateLimit({ max: 60, timeWindow: 60_000, keyGenerator: (req) => `public-clinical-document:${req.ip}` }),
      schema: {
        tags: ['public'],
        description: 'Verificação pública de documento clínico pelo código do QR (apenas dados mínimos de verificação, sem login e sem conteúdo clínico).',
        params: z.object({ code: z.string().trim().min(1).max(128) }),
        response: { 200: publicClinicalDocumentDto, ...authErrors },
      },
    },
    async (req) => getPublicClinicalDocument(ctx.db, req.params.code),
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
    async (req, reply) => {
      await assertDoctorPatient(ctx.db, req.user.tenantId, doctorOf(req), req.params.patientContactId);
      await assertConsent(ctx.db, req.user.tenantId, req.params.patientContactId, 'sensitive_data');
      return reply.status(201).send(await runClinicalAiAnalysis(ctx.db, clinicalAi, req.user.tenantId, doctorOf(req), req.params.patientContactId, req.body ?? {}));
    },
  );

  app.get(
    '/clinical/patients/:patientContactId/pre-consult-summary',
    { ...doctorOnly, schema: { ...doctorOnly.schema, tags: ['clinical'], description: 'Últimos 5 resumos pré-consulta gerados por IA para o paciente.', params: contactIdParam, response: { 200: z.object({ items: z.array(preConsultSummaryDto) }), ...authErrors } } },
    async (req) => ({ items: await listPreConsultSummaries(ctx.db, req.user.tenantId, doctorOf(req), req.params.patientContactId) }),
  );
  app.post(
    '/clinical/patients/:patientContactId/pre-consult-summary',
    {
      ...doctorOnly,
      schema: {
        ...doctorOnly.schema,
        tags: ['clinical'],
        description: 'Gera um resumo pré-consulta com IA (objetivo, histórico relevante, alergias/medicações, exames pendentes e pontos de atenção) e persiste o resultado.',
        params: contactIdParam,
        response: { 201: preConsultSummaryDto, ...authErrors },
      },
    },
    async (req, reply) => {
      await assertDoctorPatient(ctx.db, req.user.tenantId, doctorOf(req), req.params.patientContactId);
      await assertConsent(ctx.db, req.user.tenantId, req.params.patientContactId, 'sensitive_data');
      return reply.status(201).send(await runPreConsultSummary(ctx.db, clinicalAi, req.user.tenantId, doctorOf(req), req.params.patientContactId));
    },
  );

  // ------------------------------------------------------------------ patient portal
  app.get(
    '/patient/documents',
    { ...patientOnly, schema: { ...patientOnly.schema, tags: ['patient'], description: 'Documentos clínicos emitidos do próprio paciente (exclui cancelados).', response: { 200: z.object({ items: z.array(patientDocumentDto) }), ...authErrors } } },
    async (req) => ({ items: await listPatientDocuments(ctx.db, patientOf(req)) }),
  );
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
  /** Clinical-only parts of the team chat (full thread content, AI with the patient record). */
  const teamChatClinical = { preHandler: app.requireRole('doctor', 'admin'), schema: { security: bearer } };
  const receptionOnly = (role: string) => role === 'manager' || role === 'agent';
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
      items: (await listCareThreads(ctx.db, req.user.tenantId, { receptionOnly: receptionOnly(req.user.role) })).map((t) => ({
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
    async (req) => ({ items: await listCareThreadMessages(ctx.db, req.user.tenantId, req.params.patientContactId, { receptionOnly: receptionOnly(req.user.role) }) }),
  );
  app.post(
    '/clinical/team-chat/threads/:patientContactId/messages',
    { ...teamChat, schema: { ...teamChat.schema, tags: ['clinical'], params: contactIdParam, body: z.object({ body: z.string().trim().min(1).max(4000) }), response: { 201: teamMsgDto, ...authErrors } } },
    async (req, reply) => reply.status(201).send(await sendTeamCareMessage(ctx.db, req.user.tenantId, req.params.patientContactId, req.user.id, req.body.body)),
  );
  app.post(
    '/clinical/team-chat/threads/:patientContactId/ai-suggest',
    {
      ...teamChatClinical,
      schema: {
        ...teamChatClinical.schema,
        tags: ['clinical'],
        description: 'Sugestão de resposta redigida pela IA com base na conversa e no mapa integrado do paciente (não é enviada).',
        params: contactIdParam,
        response: { 200: z.object({ suggestion: z.string(), followUps: z.array(z.string()), sources: z.array(z.string()), model: z.string() }), ...authErrors },
      },
    },
    async (req) => {
      await assertConsent(ctx.db, req.user.tenantId, req.params.patientContactId, 'sensitive_data');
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
      await assertConsent(ctx.db, req.user.tenantId, req.params.patientContactId, 'sensitive_data');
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
    type: z.enum(['appointment', 'clinical_note', 'measurement', 'exam', 'prescription', 'check_in', 'report', 'evolution_ai', 'ai_analysis', 'vital_signs', 'specialty_assessment', 'clinical_document']),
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

  // ------------------------------------------------------------------ voice dictation (scribe): transcription only, never saves a note
  async function readAudioUpload(req: {
    isMultipart: () => boolean;
    file: (options?: { limits?: { fileSize?: number } }) => Promise<{ filename: string; mimetype: string; toBuffer: () => Promise<Buffer> } | undefined>;
  }): Promise<{ filename: string; mimetype: string; data: Buffer }> {
    if (!req.isMultipart()) throw new AppError('BAD_REQUEST', 'Envie multipart/form-data com o campo file');
    let part;
    try {
      part = await req.file({ limits: { fileSize: AUDIO_MAX_BYTES } });
    } catch {
      throw new AppError('PAYLOAD_TOO_LARGE', 'Áudio maior que 25 MB');
    }
    if (!part) throw new AppError('BAD_REQUEST', 'Campo file ausente');
    try {
      return { filename: part.filename, mimetype: part.mimetype, data: await part.toBuffer() };
    } catch {
      throw new AppError('PAYLOAD_TOO_LARGE', 'Áudio maior que 25 MB');
    }
  }
  app.post(
    '/clinical/patients/:patientContactId/transcribe',
    {
      ...doctorOnly,
      schema: {
        ...doctorOnly.schema,
        tags: ['clinical'],
        description: 'Transcreve um ditado em áudio (WEBM, OGG, MP3, M4A ou WAV até 25 MB) usando o conector de transcrição do tenant. Não salva prontuário.',
        params: contactIdParam,
        response: { 200: z.object({ text: z.string() }), ...authErrors },
      },
    },
    async (req) => {
      await assertDoctorPatient(ctx.db, req.user.tenantId, doctorOf(req), req.params.patientContactId);
      await assertConsent(ctx.db, req.user.tenantId, req.params.patientContactId, 'voice_ai');
      const file = await readAudioUpload(req as never);
      return transcribeAudio(audioTranscription, {
        tenantId: req.user.tenantId,
        buffer: file.data,
        mimetype: file.mimetype,
        filename: file.filename,
      });
    },
  );

  // ------------------------------------------------------------------ exam documents/photos (private files)
  async function readUpload(req: {
    isMultipart: () => boolean;
    file: (options?: { limits?: { fileSize?: number } }) => Promise<{ filename: string; mimetype: string; toBuffer: () => Promise<Buffer> } | undefined>;
  }): Promise<{ filename: string; mimetype: string; data: Buffer }> {
    if (!req.isMultipart()) throw new AppError('BAD_REQUEST', 'Envie multipart/form-data com o campo file');
    let part;
    try {
      part = await req.file({ limits: { fileSize: EXAM_FILE_MAX_BYTES } });
    } catch {
      throw new AppError('PAYLOAD_TOO_LARGE', 'Arquivo maior que 10 MB');
    }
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

