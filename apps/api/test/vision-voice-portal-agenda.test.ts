import { grantAiConsents } from './helpers/consents.js';
import { accessLogs, and, appointments, contacts, eq, examAnalytes, exams, users } from '@crm/db';
import type { UserRole } from '@crm/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestEnv, type TestEnv } from './helpers/app.js';

let env: TestEnv;
let seq = 0;

async function mkContactIn(e: TestEnv, name: string) {
  const [c] = await e.db
    .insert(contacts)
    .values({ tenantId: e.tenantId, name, phoneE164: `+55219${String(60_000_000 + ++seq).padStart(8, '0')}` })
    .returning();
  await grantAiConsents(e.db, e.tenantId, c!.id);
  return c!;
}

async function mkUserIn(e: TestEnv, role: UserRole, extra: Partial<typeof users.$inferInsert> = {}) {
  const [u] = await e.db
    .insert(users)
    .values({ tenantId: e.tenantId, name: `${role} ${++seq}`, email: `${role}${seq}@clinic.test`, passwordHash: 'x', role, active: true, mustChangePassword: false, ...extra })
    .returning();
  const token = e.app.signAccessToken({ id: u!.id, tenantId: e.tenantId, role });
  return { id: u!.id, token, auth: { authorization: `Bearer ${token}` } };
}

const reqIn = (e: TestEnv, method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, who: { auth: Record<string, string> } | null, payload?: unknown) =>
  e.app.inject({ method, url, ...(who ? { headers: who.auth } : {}), ...(payload !== undefined ? { payload } : {}) } as never);

const mkContact = (name: string) => mkContactIn(env, name);
const mkUser = (role: UserRole, extra: Partial<typeof users.$inferInsert> = {}) => mkUserIn(env, role, extra);
const req = (method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, who: { auth: Record<string, string> } | null, payload?: unknown) =>
  reqIn(env, method, url, who, payload);

function multipart(filename: string, mime: string, data: Buffer) {
  const boundary = `----crmtest${Date.now()}${Math.random().toString(16).slice(2)}`;
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { payload, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

async function setupPatientIn(e: TestEnv, suffix = '') {
  const reception = await mkUserIn(e, 'agent');
  const doctor = await mkUserIn(e, 'doctor', { clinicalSpecialty: 'physician' });
  const patientContact = await mkContactIn(e, `Paciente${suffix}`);
  const patient = await mkUserIn(e, 'patient', { patientContactId: patientContact.id });
  const appt = await reqIn(e, 'POST', '/v1/appointments', reception, {
    contactId: patientContact.id,
    doctorUserId: doctor.id,
    type: 'first_visit',
    scheduledAt: new Date(Date.now() + 3_600_000 + seq * 60_000).toISOString(),
  });
  expect(appt.statusCode).toBe(201);
  return { reception, doctor, patientContact, patient };
}

const setupPatient = (suffix = '') => setupPatientIn(env, suffix);

beforeAll(async () => {
  env = await createTestEnv();
});
afterAll(() => env.close());

describe('exam AI vision/OCR extraction', () => {
  it('extracts analytes from the latest/selected attachment and applies them when asked', async () => {
    const { reception, doctor, patient, patientContact } = await setupPatient(' Vision');
    const exam = await req('POST', `/v1/clinical/patients/${patientContact.id}/exams`, doctor, {
      collectedAt: new Date().toISOString(),
      labName: 'Lab Central',
      analytes: [],
    });
    expect(exam.statusCode).toBe(201);
    const examId = exam.json().id as string;

    // no attachment yet -> 422
    const noAttachment = await req('POST', `/v1/clinical/exams/${examId}/ai-extract`, doctor, {});
    expect(noAttachment.statusCode).toBe(422);

    // exam attachment per-call limit is still 10 MB
    const hugeExam = multipart('grande.pdf', 'application/pdf', Buffer.alloc(10 * 1024 * 1024 + 1));
    const hugeUp = await env.app.inject({ method: 'POST', url: `/v1/clinical/exams/${examId}/attachments`, headers: { ...doctor.auth, ...hugeExam.headers }, payload: hugeExam.payload });
    expect(hugeUp.statusCode).toBe(413);

    const pdf = Buffer.from('%PDF-1.4 fake exam pdf for vision test');
    const mp = multipart('hemograma.pdf', 'application/pdf', pdf);
    const up = await env.app.inject({ method: 'POST', url: `/v1/clinical/exams/${examId}/attachments`, headers: { ...doctor.auth, ...mp.headers }, payload: mp.payload });
    expect(up.statusCode).toBe(201);
    const firstAttachmentId = up.json().id as string;

    await env.db.update(exams).set({ status: 'pending_review' }).where(and(eq(exams.tenantId, env.tenantId), eq(exams.id, examId)));

    const extracted = await req('POST', `/v1/clinical/exams/${examId}/ai-extract`, doctor, {});
    expect(extracted.statusCode).toBe(200);
    const body = extracted.json();
    expect(body).toMatchObject({
      attachmentId: firstAttachmentId,
      applied: false,
      notes: 'Extração simulada de teste',
    });
    expect(body.analytes).toEqual([
      { name: 'ferritina', label: 'Ferritina', value: 45, unit: 'ng/mL', referenceMin: 15, referenceMax: 150, targetMin: 50, targetMax: 200, confidence: 0.92 },
      { name: 'vitamina_d', label: 'Vitamina D', value: 35, unit: 'ng/mL', referenceMin: 30, referenceMax: 100, targetMin: 40, targetMax: 60, confidence: 0.88 },
    ]);
    const call = env.examVisionCalls.at(-1)!;
    expect(call).toMatchObject({ tenantId: env.tenantId, examId, attachmentId: firstAttachmentId, fileName: 'hemograma.pdf', mimeType: 'application/pdf' });
    expect(call.data.equals(pdf)).toBe(true);

    // not applied yet: exam remains pending_review without analytes
    const beforeApply = await req('GET', `/v1/clinical/patients/${patientContact.id}/exams`, doctor);
    expect(beforeApply.json().items.find((e: { id: string }) => e.id === examId)).toMatchObject({ status: 'pending_review', analytes: [] });

    // second attachment (image, newer) becomes the default; explicit attachmentId picks the first
    const image = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
    const mp2 = multipart('foto.jpg', 'image/jpeg', image);
    const up2 = await env.app.inject({ method: 'POST', url: `/v1/clinical/exams/${examId}/attachments`, headers: { ...doctor.auth, ...mp2.headers }, payload: mp2.payload });
    expect(up2.statusCode).toBe(201);
    const secondAttachmentId = up2.json().id as string;
    const selected = await req('POST', `/v1/clinical/exams/${examId}/ai-extract`, doctor, { attachmentId: firstAttachmentId });
    expect(selected.statusCode).toBe(200);
    expect(selected.json().attachmentId).toBe(firstAttachmentId);
    const latest = await req('POST', `/v1/clinical/exams/${examId}/ai-extract`, doctor, { apply: true });
    expect(latest.statusCode).toBe(200);
    expect(latest.json()).toMatchObject({ attachmentId: secondAttachmentId, applied: true });
    expect(env.examVisionCalls.at(-1)!.mimeType).toBe('image/jpeg');
    expect(env.examVisionCalls.at(-1)!.data.equals(image)).toBe(true);

    // applied: analytes persisted, pending_review -> reviewed, access log written
    const afterApply = await req('GET', `/v1/clinical/patients/${patientContact.id}/exams`, doctor);
    const appliedExam = afterApply.json().items.find((e: { id: string }) => e.id === examId);
    expect(appliedExam.status).toBe('reviewed');
    expect(appliedExam.analytes).toHaveLength(2);
    expect(appliedExam.analytes[0]).toMatchObject({ name: 'ferritina', label: 'Ferritina', value: 45, unit: 'ng/mL', referenceMin: 15, referenceMax: 150, targetMin: 50, targetMax: 200 });
    const stored = await env.db.select().from(examAnalytes).where(and(eq(examAnalytes.tenantId, env.tenantId), eq(examAnalytes.examId, examId)));
    expect(stored).toHaveLength(2);
    const audit = await env.db
      .select()
      .from(accessLogs)
      .where(and(eq(accessLogs.tenantId, env.tenantId), eq(accessLogs.resourceId, examId), eq(accessLogs.resourceType, 'exam'), eq(accessLogs.action, 'update')));
    expect(audit.length).toBeGreaterThanOrEqual(2);
    // applying again is refused and never duplicates analytes
    const repeated = await req('POST', `/v1/clinical/exams/${examId}/ai-extract`, doctor, { apply: true });
    expect(repeated.statusCode).toBe(409);
    expect(repeated.json().error.message).toBe('Exame já possui analitos; descarte a extração ou use um exame novo');
    const afterRepeat = await env.db.select().from(examAnalytes).where(and(eq(examAnalytes.tenantId, env.tenantId), eq(examAnalytes.examId, examId)));
    expect(afterRepeat).toHaveLength(2);

    // sector/cross-tenant guards
    expect((await req('POST', `/v1/clinical/exams/${examId}/ai-extract`, reception, {})).statusCode).toBe(403);
    expect((await req('POST', `/v1/clinical/exams/${examId}/ai-extract`, patient, {})).statusCode).toBe(403);
    const otherTenantId = await env.newTenant(`vision-other-${++seq}`);
    const otherAdmin = await env.user('admin', { tenantId: otherTenantId });
    expect((await req('POST', `/v1/clinical/exams/${examId}/ai-extract`, otherAdmin, {})).statusCode).toBe(404);
    expect((await req('POST', `/v1/clinical/exams/${crypto.randomUUID()}/ai-extract`, doctor, {})).statusCode).toBe(404);
  });

  it('maps provider failures to a friendly 503 without leaking details', async () => {
    const failEnv = await createTestEnv({}, {
      examVision: async () => {
        throw new Error('provider exploded with key sk-secret-12345');
      },
    });
    try {
      const { doctor, patientContact } = await setupPatientIn(failEnv, ' Fail');
      const exam = await reqIn(failEnv, 'POST', `/v1/clinical/patients/${patientContact.id}/exams`, doctor, {
        collectedAt: new Date().toISOString(),
        analytes: [],
      });
      expect(exam.statusCode).toBe(201);
      const examId = exam.json().id as string;
      const mp = multipart('exame.pdf', 'application/pdf', Buffer.from('%PDF-1.4 fail'));
      const up = await failEnv.app.inject({ method: 'POST', url: `/v1/clinical/exams/${examId}/attachments`, headers: { ...doctor.auth, ...mp.headers }, payload: mp.payload });
      expect(up.statusCode).toBe(201);
      const res = await reqIn(failEnv, 'POST', `/v1/clinical/exams/${examId}/ai-extract`, doctor, {});
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe('SERVICE_UNAVAILABLE');
      expect(res.json().error.message).toContain('Não foi possível extrair');
      expect(res.body).not.toContain('sk-secret');
      expect(res.body).not.toContain('provider exploded');
      const stored = await failEnv.db.select().from(examAnalytes).where(eq(examAnalytes.examId, examId));
      expect(stored).toHaveLength(0);
    } finally {
      await failEnv.close();
    }
  });
});

describe('exam AI extraction limits and default runner', () => {
  it('refuses apply with 0 analytes and caps 50 extracted analytes to 30', async () => {
    let mode: 'empty' | 'many' = 'empty';
    const customEnv = await createTestEnv({}, {
      examVision: async () => {
        if (mode === 'empty') return { analytes: [], notes: 'Nada extraído' };
        return {
          analytes: Array.from({ length: 50 }, (_, i) => ({ name: `Analito ${i + 1}`, value: i + 1, unit: 'mg/dL', confidence: 0.9 })),
          notes: 'Muitos analitos',
        };
      },
    });
    try {
      const { doctor, patientContact } = await setupPatientIn(customEnv, ' Limits');
      const examEmpty = await reqIn(customEnv, 'POST', `/v1/clinical/patients/${patientContact.id}/exams`, doctor, { collectedAt: new Date().toISOString(), analytes: [] });
      const examMany = await reqIn(customEnv, 'POST', `/v1/clinical/patients/${patientContact.id}/exams`, doctor, { collectedAt: new Date().toISOString(), analytes: [] });
      expect(examEmpty.statusCode).toBe(201);
      expect(examMany.statusCode).toBe(201);
      for (const [examId, name] of [[examEmpty.json().id as string, 'a.pdf'], [examMany.json().id as string, 'b.pdf']] as const) {
        await customEnv.db.update(exams).set({ status: 'pending_review' }).where(and(eq(exams.tenantId, customEnv.tenantId), eq(exams.id, examId)));
        const mp = multipart(name, 'application/pdf', Buffer.from('%PDF-1.4'));
        const up = await customEnv.app.inject({ method: 'POST', url: `/v1/clinical/exams/${examId}/attachments`, headers: { ...doctor.auth, ...mp.headers }, payload: mp.payload });
        expect(up.statusCode).toBe(201);
      }
      const emptyId = examEmpty.json().id as string;
      const notApplied = await reqIn(customEnv, 'POST', `/v1/clinical/exams/${emptyId}/ai-extract`, doctor, { apply: false });
      expect(notApplied.statusCode).toBe(200);
      expect(notApplied.json()).toMatchObject({ analytes: [], applied: false, notes: 'Nada extraído' });

      const emptyApply = await reqIn(customEnv, 'POST', `/v1/clinical/exams/${emptyId}/ai-extract`, doctor, { apply: true });
      expect(emptyApply.statusCode).toBe(422);
      expect(emptyApply.json().error.message).toBe('Nenhum analito extraído');
      const afterEmpty = await reqIn(customEnv, 'GET', `/v1/clinical/patients/${patientContact.id}/exams`, doctor);
      expect(afterEmpty.json().items.find((e: { id: string }) => e.id === emptyId)).toMatchObject({ status: 'pending_review', analytes: [] });

      mode = 'many';
      const manyId = examMany.json().id as string;
      const manyApply = await reqIn(customEnv, 'POST', `/v1/clinical/exams/${manyId}/ai-extract`, doctor, { apply: true });
      expect(manyApply.statusCode).toBe(200);
      expect(manyApply.json().analytes).toHaveLength(30);
      expect(manyApply.json().analytes[0]).toMatchObject({ name: 'analito 1', value: 1, unit: 'mg/dL' });
      expect(manyApply.json().applied).toBe(true);
      const stored = await customEnv.db.select().from(examAnalytes).where(and(eq(examAnalytes.tenantId, customEnv.tenantId), eq(examAnalytes.examId, manyId)));
      expect(stored).toHaveLength(30);
    } finally {
      await customEnv.close();
    }
  });

  it('returns 503 without network when the default vision/transcription runners have no key', async () => {
    const defaultEnv = await createTestEnv({}, { examVision: null, audioTranscription: null });
    try {
      const { doctor, patientContact } = await setupPatientIn(defaultEnv, ' NoKey');
      const exam = await reqIn(defaultEnv, 'POST', `/v1/clinical/patients/${patientContact.id}/exams`, doctor, { collectedAt: new Date().toISOString(), analytes: [] });
      expect(exam.statusCode).toBe(201);
      const examId = exam.json().id as string;
      const mp = multipart('exame.pdf', 'application/pdf', Buffer.from('%PDF-1.4 no-key'));
      const up = await defaultEnv.app.inject({ method: 'POST', url: `/v1/clinical/exams/${examId}/attachments`, headers: { ...doctor.auth, ...mp.headers }, payload: mp.payload });
      expect(up.statusCode).toBe(201);
      const visionRes = await reqIn(defaultEnv, 'POST', `/v1/clinical/exams/${examId}/ai-extract`, doctor, {});
      expect(visionRes.statusCode).toBe(503);
      expect(visionRes.json().error.code).toBe('SERVICE_UNAVAILABLE');

      const audioMp = multipart('ditado.webm', 'audio/webm', Buffer.from('audio-no-key'));
      const audioRes = await defaultEnv.app.inject({ method: 'POST', url: `/v1/clinical/patients/${patientContact.id}/transcribe`, headers: { ...doctor.auth, ...audioMp.headers }, payload: audioMp.payload });
      expect(audioRes.statusCode).toBe(503);
      expect(audioRes.json().error.code).toBe('SERVICE_UNAVAILABLE');
    } finally {
      await defaultEnv.close();
    }
  });
});

describe('voice dictation transcription (scribe)', () => {
  it('transcribes allowed audio via the injected runner without saving a clinical note', async () => {
    const { reception, doctor, patient, patientContact } = await setupPatient(' Voice');
    const audio = Buffer.from('fake-webm-audio-bytes');
    const mp = multipart('ditado.webm', 'audio/webm', audio);
    const res = await env.app.inject({ method: 'POST', url: `/v1/clinical/patients/${patientContact.id}/transcribe`, headers: { ...doctor.auth, ...mp.headers }, payload: mp.payload });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ text: 'Transcrição simulada do ditado clínico.' });
    const call = env.audioTranscriptionCalls.at(-1)!;
    expect(call).toMatchObject({ tenantId: env.tenantId, mimetype: 'audio/webm', filename: 'ditado.webm' });
    expect(call.data.equals(audio)).toBe(true);

    // no note created by transcription
    const notes = await req('GET', `/v1/clinical/patients/${patientContact.id}/notes`, doctor);
    expect(notes.json().items).toHaveLength(0);

    // browser codecs parameter is accepted and normalized
    const codec = multipart('ditado.webm', 'audio/webm;codecs=opus', Buffer.from('codec-audio'));
    const codecRes = await env.app.inject({ method: 'POST', url: `/v1/clinical/patients/${patientContact.id}/transcribe`, headers: { ...doctor.auth, ...codec.headers }, payload: codec.payload });
    expect(codecRes.statusCode).toBe(200);
    expect(env.audioTranscriptionCalls.at(-1)!.mimetype).toBe('audio/webm');

    // empty audio -> 422
    const empty = multipart('vazio.wav', 'audio/wav', Buffer.alloc(0));
    const emptyRes = await env.app.inject({ method: 'POST', url: `/v1/clinical/patients/${patientContact.id}/transcribe`, headers: { ...doctor.auth, ...empty.headers }, payload: empty.payload });
    expect(emptyRes.statusCode).toBe(422);

    // > 25 MB -> 413
    const huge = multipart('grande.wav', 'audio/wav', Buffer.alloc(25 * 1024 * 1024 + 1));
    const hugeRes = await env.app.inject({ method: 'POST', url: `/v1/clinical/patients/${patientContact.id}/transcribe`, headers: { ...doctor.auth, ...huge.headers }, payload: huge.payload });
    expect(hugeRes.statusCode).toBe(413);

    // invalid format -> 422
    const bad = multipart('ditado.txt', 'text/plain', Buffer.from('not audio'));
    const badRes = await env.app.inject({ method: 'POST', url: `/v1/clinical/patients/${patientContact.id}/transcribe`, headers: { ...doctor.auth, ...bad.headers }, payload: bad.payload });
    expect(badRes.statusCode).toBe(422);

    // guards
    expect((await req('POST', `/v1/clinical/patients/${patientContact.id}/transcribe`, reception)).statusCode).toBe(403);
    expect((await req('POST', `/v1/clinical/patients/${patientContact.id}/transcribe`, patient)).statusCode).toBe(403);
    const unrelated = await mkContact('Sem relacao voz');
    const mp2 = multipart('ditado.ogg', 'audio/ogg', Buffer.from('ogg'));
    const missing = await env.app.inject({ method: 'POST', url: `/v1/clinical/patients/${unrelated.id}/transcribe`, headers: { ...doctor.auth, ...mp2.headers }, payload: mp2.payload });
    expect(missing.statusCode).toBe(404);
    expect((await env.app.inject({ method: 'POST', url: `/v1/clinical/patients/${patientContact.id}/transcribe`, headers: mp.headers, payload: mp.payload })).statusCode).toBe(401);
  });

  it('maps transcription provider/key failures to a friendly 503', async () => {
    const failEnv = await createTestEnv({}, {
      audioTranscription: async () => {
        throw new Error('no transcription api key');
      },
    });
    try {
      const { doctor, patientContact } = await setupPatientIn(failEnv, ' VoiceFail');
      const mp = multipart('ditado.mp3', 'audio/mpeg', Buffer.from('mp3-bytes'));
      const res = await failEnv.app.inject({ method: 'POST', url: `/v1/clinical/patients/${patientContact.id}/transcribe`, headers: { ...doctor.auth, ...mp.headers }, payload: mp.payload });
      expect(res.statusCode).toBe(503);
      expect(res.json().error).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
      expect(res.body).not.toContain('no transcription api key');
    } finally {
      await failEnv.close();
    }
  });
});

describe('patient portal clinical documents', () => {
  it('lists only issued documents of the logged patient and never another patient record', async () => {
    const { doctor, patientContact: contactA, patient: patientA } = await setupPatient(' Docs A');
    const reception = await mkUser('agent');
    const contactB = await mkContact('Paciente Docs B');
    const patientB = await mkUser('patient', { patientContactId: contactB.id });
    const apptB = await req('POST', '/v1/appointments', reception, {
      contactId: contactB.id,
      doctorUserId: doctor.id,
      type: 'return',
      scheduledAt: new Date(Date.now() + 86_400_000 + seq * 60_000).toISOString(),
    });
    expect(apptB.statusCode).toBe(201);

    const docA = await req('POST', `/v1/clinical/patients/${contactA.id}/documents`, doctor, { kind: 'medical_certificate', title: 'Atestado A', body: { text: 'Atesto A' } });
    expect(docA.statusCode).toBe(201);
    const cancelledA = await req('POST', `/v1/clinical/patients/${contactA.id}/documents`, doctor, { kind: 'attendance_declaration', title: 'Declaração cancelada A', body: { text: 'Cancelada' } });
    expect(cancelledA.statusCode).toBe(201);
    expect((await req('POST', `/v1/clinical/documents/${cancelledA.json().id}/cancel`, doctor)).statusCode).toBe(200);
    const docB = await req('POST', `/v1/clinical/patients/${contactB.id}/documents`, doctor, { kind: 'referral', title: 'Encaminhamento B', body: { specialty: 'Cardiologia', reason: 'Avaliação' } });
    expect(docB.statusCode).toBe(201);

    const listA = await req('GET', '/v1/patient/documents', patientA);
    expect(listA.statusCode).toBe(200);
    expect(listA.json().items).toHaveLength(1);
    expect(listA.json().items[0]).toMatchObject({
      id: docA.json().id,
      kind: 'medical_certificate',
      title: 'Atestado A',
      body: { text: 'Atesto A' },
      issuerName: expect.any(String),
      specialty: 'physician',
      verificationCode: docA.json().verificationCode,
      status: 'issued',
    });
    expect(listA.json().items[0].issuedAt).toBeTruthy();
    expect(listA.body).not.toContain('Declaração cancelada A');
    expect(listA.body).not.toContain('Encaminhamento B');

    // admin issuer without clinical specialty keeps specialty null (same rule as public verification)
    const adminDoc = await req('POST', `/v1/clinical/patients/${contactA.id}/documents`, env.admin, { kind: 'medical_certificate', title: 'Atestado admin', body: { text: 'Atesto pelo administrativo' } });
    expect(adminDoc.statusCode).toBe(201);
    const listA2 = await req('GET', '/v1/patient/documents', patientA);
    expect(listA2.statusCode).toBe(200);
    expect(listA2.json().items).toHaveLength(2);
    expect(listA2.json().items.find((d: { id: string }) => d.id === adminDoc.json().id)).toMatchObject({ title: 'Atestado admin', specialty: null, status: 'issued' });

    const listB = await req('GET', '/v1/patient/documents', patientB);
    expect(listB.statusCode).toBe(200);
    expect(listB.json().items).toHaveLength(1);
    expect(listB.json().items[0]).toMatchObject({ id: docB.json().id, kind: 'referral', title: 'Encaminhamento B', body: { specialty: 'Cardiologia', reason: 'Avaliação' } });
    expect(listB.body).not.toContain('Atestado A');

    expect((await req('GET', '/v1/patient/documents', doctor)).statusCode).toBe(403);
    expect((await req('GET', '/v1/patient/documents', null)).statusCode).toBe(401);
  });
});

describe('appointment schedule conflict', () => {
  it('rejects overlapping appointments for the same doctor but allows touching, other doctors and ignored statuses', async () => {
    const reception = await mkUser('agent');
    const doctorA = await mkUser('doctor', { clinicalSpecialty: 'physician' });
    const doctorB = await mkUser('doctor', { clinicalSpecialty: 'physician' });
    const c1 = await mkContact('Agenda 1');
    const c2 = await mkContact('Agenda 2');
    const base = new Date('2026-12-22T13:00:00.000Z');
    const at = (minutes: number) => new Date(base.getTime() + minutes * 60_000).toISOString();
    const create = (payload: Record<string, unknown>, who = reception) =>
      req('POST', '/v1/appointments', who, { contactId: c1.id, type: 'other', durationMinutes: 30, ...payload });

    const first = await create({ doctorUserId: doctorA.id, scheduledAt: at(0) });
    expect(first.statusCode).toBe(201);

    // overlap same doctor -> 409 with conflict details
    const overlap = await create({ contactId: c2.id, doctorUserId: doctorA.id, scheduledAt: at(15) });
    expect(overlap.statusCode).toBe(409);
    expect(overlap.json().error.message).toBe('Profissional já tem consulta nesse horário');
    expect(overlap.json().error.details).toMatchObject({
      appointmentId: first.json().id,
      conflict: { id: first.json().id, durationMinutes: 30, doctorUserId: doctorA.id },
    });
    expect(overlap.json().error.details.conflict.scheduledAt).toBeTruthy();

    // touching (end == start) is allowed; another doctor and no doctor are allowed
    expect((await create({ doctorUserId: doctorA.id, scheduledAt: at(30) })).statusCode).toBe(201);
    expect((await create({ contactId: c2.id, doctorUserId: doctorB.id, scheduledAt: at(0) })).statusCode).toBe(201);
    expect((await create({ contactId: c2.id, scheduledAt: at(0) })).statusCode).toBe(201);

    // attended / cancelled / no_show appointments are ignored
    for (const [idx, status] of (['attended', 'cancelled', 'no_show'] as const).entries()) {
      const offset = 300 + idx * 120;
      const existing = await create({ doctorUserId: doctorA.id, scheduledAt: at(offset) });
      expect(existing.statusCode).toBe(201);
      expect((await req('PATCH', `/v1/appointments/${existing.json().id}`, reception, { status })).statusCode).toBe(200);
      expect((await create({ contactId: c2.id, doctorUserId: doctorA.id, scheduledAt: at(offset + 10) })).statusCode).toBe(201);
    }

    // updates: overlapping another appointment -> 409; touching -> ok; notes-only does not self-conflict
    const u1 = await create({ doctorUserId: doctorA.id, scheduledAt: at(600) });
    const u2 = await create({ doctorUserId: doctorA.id, scheduledAt: at(700) });
    expect(u1.statusCode).toBe(201);
    expect(u2.statusCode).toBe(201);
    const moveConflict = await req('PATCH', `/v1/appointments/${u2.json().id}`, reception, { scheduledAt: at(610) });
    expect(moveConflict.statusCode).toBe(409);
    expect(moveConflict.json().error.details.conflict.id).toBe(u1.json().id);
    expect((await req('PATCH', `/v1/appointments/${u2.json().id}`, reception, { scheduledAt: at(630) })).statusCode).toBe(200);
    expect((await req('PATCH', `/v1/appointments/${u1.json().id}`, reception, { notes: 'Sem conflito consigo mesma' })).statusCode).toBe(200);
    // moving to an overlapping slot with status confirmed also checks
    expect((await req('PATCH', `/v1/appointments/${u2.json().id}`, reception, { scheduledAt: at(610), status: 'confirmed' })).statusCode).toBe(409);
    // cancel u1 then the overlap is free
    expect((await req('PATCH', `/v1/appointments/${u1.json().id}`, reception, { status: 'cancelled' })).statusCode).toBe(200);
    expect((await req('PATCH', `/v1/appointments/${u2.json().id}`, reception, { scheduledAt: at(610) })).statusCode).toBe(200);

    // reassigning doctor to one with a conflict -> 409
    const dA = await create({ doctorUserId: doctorA.id, scheduledAt: at(900) });
    const dB = await create({ contactId: c2.id, doctorUserId: doctorB.id, scheduledAt: at(900) });
    expect(dA.statusCode).toBe(201);
    expect(dB.statusCode).toBe(201);
    const reassign = await req('PATCH', `/v1/appointments/${dB.json().id}`, reception, { doctorUserId: doctorA.id });
    expect(reassign.statusCode).toBe(409);
    expect(reassign.json().error.details.conflict.id).toBe(dA.json().id);
    expect((await req('PATCH', `/v1/appointments/${dB.json().id}`, reception, { doctorUserId: null })).statusCode).toBe(200);
  });

  it('serializes concurrent creates and updates for the same doctor slot (one wins, one gets 409)', async () => {
    const reception = await mkUser('agent');
    const doctor = await mkUser('doctor', { clinicalSpecialty: 'physician' });
    const c1 = await mkContact('Concorrente 1');
    const c2 = await mkContact('Concorrente 2');
    const base = new Date('2026-12-23T15:00:00.000Z');
    const at = (minutes: number) => new Date(base.getTime() + minutes * 60_000).toISOString();
    const body = (contactId: string, minutes: number) => ({ contactId, doctorUserId: doctor.id, type: 'other', durationMinutes: 30, scheduledAt: at(minutes) });

    const [r1, r2] = await Promise.all([
      req('POST', '/v1/appointments', reception, body(c1.id, 0)),
      req('POST', '/v1/appointments', reception, body(c2.id, 10)),
    ]);
    expect([r1.statusCode, r2.statusCode].sort()).toEqual([201, 409]);
    const loser = r1.statusCode === 409 ? r1 : r2;
    expect(loser.json().error.message).toBe('Profissional já tem consulta nesse horário');
    const rows = await env.db.select().from(appointments).where(and(eq(appointments.tenantId, env.tenantId), eq(appointments.doctorUserId, doctor.id)));
    expect(rows).toHaveLength(1);

    const u1 = await req('POST', '/v1/appointments', reception, body(c1.id, 300));
    const u2 = await req('POST', '/v1/appointments', reception, body(c2.id, 400));
    expect(u1.statusCode).toBe(201);
    expect(u2.statusCode).toBe(201);
    const [up1, up2] = await Promise.all([
      req('PATCH', `/v1/appointments/${u1.json().id}`, reception, { scheduledAt: at(600) }),
      req('PATCH', `/v1/appointments/${u2.json().id}`, reception, { scheduledAt: at(600) }),
    ]);
    expect([up1.statusCode, up2.statusCode].sort()).toEqual([200, 409]);
    const updateLoser = up1.statusCode === 409 ? up1 : up2;
    const updateWinner = up1.statusCode === 200 ? u1 : u2;
    expect(updateLoser.json().error.details.conflict.id).toBe(updateWinner.json().id);
    const activeAt600 = await env.db
      .select()
      .from(appointments)
      .where(and(eq(appointments.tenantId, env.tenantId), eq(appointments.doctorUserId, doctor.id)));
    expect(activeAt600.filter((a) => a.status === 'scheduled' && a.scheduledAt.getTime() === new Date(at(600)).getTime())).toHaveLength(1);
  });
});
