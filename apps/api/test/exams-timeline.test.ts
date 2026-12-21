import { contacts, users } from '@crm/db';
import type { UserRole } from '@crm/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestEnv, type TestEnv } from './helpers/app.js';

let env: TestEnv;
let seq = 800;

async function mkContact(name: string) {
  const [c] = await env.db.insert(contacts).values({ tenantId: env.tenantId, name, phoneE164: `+55219${String(30_000_000 + ++seq).padStart(8, '0')}` }).returning();
  return c!;
}
async function mkUser(role: UserRole, extra: Partial<typeof users.$inferInsert> = {}) {
  const [u] = await env.db
    .insert(users)
    .values({ tenantId: env.tenantId, name: `${role} ${++seq}`, email: `${role}${seq}@clinic.test`, passwordHash: 'x', role, active: true, mustChangePassword: false, ...extra })
    .returning();
  const token = env.app.signAccessToken({ id: u!.id, tenantId: env.tenantId, role });
  return { id: u!.id, token, auth: { authorization: `Bearer ${token}` } };
}
const req = (method: 'GET' | 'POST' | 'PATCH', url: string, who: { auth: Record<string, string> }, payload?: unknown) =>
  env.app.inject({ method, url, headers: who.auth, ...(payload !== undefined ? { payload } : {}) } as never);
function multipart(filename: string, mime: string, data: Buffer) {
  const boundary = `----crmtest${Date.now()}`;
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { payload, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

beforeAll(async () => {
  env = await createTestEnv();
});
afterAll(() => env.close());

describe('exam documents/photos and the patient evolution timeline', () => {
  it('attaches PDF/photo files to exams with sector-guarded downloads and builds the integrated timeline', async () => {
    const reception = await mkUser('agent');
    const doctor = await mkUser('doctor');
    const patientContact = await mkContact('Paciente Anexos');
    const patient = await mkUser('patient', { patientContactId: patientContact.id });
    const otherContact = await mkContact('Outro Paciente');
    const otherPatient = await mkUser('patient', { patientContactId: otherContact.id });
    await req('POST', '/v1/appointments', reception, { contactId: patientContact.id, doctorUserId: doctor.id, type: 'first_visit', scheduledAt: new Date().toISOString() });

    // Doctor creates a document-only exam (no analytes) directly attached to the visit.
    const created = await req('POST', `/v1/clinical/patients/${patientContact.id}/exams`, doctor, { collectedAt: new Date().toISOString(), labName: 'Lab Central', source: 'ocr_pdf', notes: 'PDF da coleta', analytes: [] });
    expect(created.statusCode).toBe(201);
    const examId = created.json().id as string;
    const pdf = Buffer.from('%PDF-1.4 fake exam pdf for tests');
    const mp = multipart('hemograma.pdf', 'application/pdf', pdf);
    const up = await env.app.inject({ method: 'POST', url: `/v1/clinical/exams/${examId}/attachments`, headers: { ...doctor.auth, ...mp.headers }, payload: mp.payload });
    expect(up.statusCode).toBe(201);
    expect(up.json()).toMatchObject({ examId, fileName: 'hemograma.pdf', mimeType: 'application/pdf', sizeBytes: pdf.length });
    const attId = up.json().id as string;

    // Unsupported type refused; reception cannot upload or download clinical documents.
    const bad = multipart('bin.exe', 'application/x-msdownload', Buffer.from('x'));
    expect((await env.app.inject({ method: 'POST', url: `/v1/clinical/exams/${examId}/attachments`, headers: { ...doctor.auth, ...bad.headers }, payload: bad.payload })).statusCode).toBe(422);
    expect((await env.app.inject({ method: 'GET', url: `/v1/clinical/exam-attachments/${attId}`, headers: reception.auth })).statusCode).toBe(403);

    // The doctor's exam list exposes the attachment; download returns the bytes.
    const exams = await req('GET', `/v1/clinical/patients/${patientContact.id}/exams`, doctor);
    expect(exams.json().items[0].attachments).toEqual([expect.objectContaining({ id: attId, fileName: 'hemograma.pdf', mimeType: 'application/pdf' })]);
    const dl = await env.app.inject({ method: 'GET', url: `/v1/clinical/exam-attachments/${attId}`, headers: doctor.auth });
    expect(dl.statusCode).toBe(200);
    expect(dl.headers['content-type']).toContain('application/pdf');
    expect(dl.rawPayload.equals(pdf)).toBe(true);

    // Patient uploads a photo of an old exam from the portal; another patient cannot read it.
    const own = await req('POST', '/v1/patient/exams', patient, { labName: 'Foto antiga' });
    expect(own.statusCode).toBe(201);
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
    const mp2 = multipart('exame-antigo.jpg', 'image/jpeg', jpg);
    const up2 = await env.app.inject({ method: 'POST', url: `/v1/patient/exams/${own.json().id}/attachments`, headers: { ...patient.auth, ...mp2.headers }, payload: mp2.payload });
    expect(up2.statusCode).toBe(201);
    expect(up2.json()).toMatchObject({ fileName: 'exame-antigo.jpg', mimeType: 'image/jpeg' });
    const pdl = await env.app.inject({ method: 'GET', url: `/v1/patient/exam-attachments/${up2.json().id}`, headers: patient.auth });
    expect(pdl.statusCode).toBe(200);
    expect(pdl.headers['content-type']).toContain('image/jpeg');
    expect((await env.app.inject({ method: 'GET', url: `/v1/patient/exam-attachments/${up2.json().id}`, headers: otherPatient.auth })).statusCode).toBe(404);
    const pExams = await req('GET', '/v1/patient/exams', patient);
    expect(pExams.json().items.find((e: { id: string }) => e.id === own.json().id).attachments).toHaveLength(1);
    // Doctor sees the patient's upload (pending review) and its attachment.
    const docExams = await req('GET', `/v1/clinical/patients/${patientContact.id}/exams`, doctor);
    expect(docExams.json().items.find((e: { id: string }) => e.id === own.json().id)).toMatchObject({ status: 'pending_review', attachments: [expect.objectContaining({ fileName: 'exame-antigo.jpg' })] });

    // Timeline: all integrated events, newest first, doctor/admin only.
    await req('POST', `/v1/clinical/patients/${patientContact.id}/notes`, doctor, { subjective: 'Queixa inicial', icdCodes: ['Z00'] });
    await req('POST', `/v1/clinical/patients/${patientContact.id}/measurements`, doctor, { measuredAt: new Date().toISOString(), weightKg: 70 });
    await req('POST', '/v1/patient/check-ins', patient, { energy: 4, sleep: 4, stress: 2, recovery: 4, adherence: 4 });
    const tl = await req('GET', `/v1/clinical/patients/${patientContact.id}/timeline`, doctor);
    expect(tl.statusCode).toBe(200);
    const types = new Set(tl.json().items.map((e: { type: string }) => e.type));
    for (const t of ['appointment', 'clinical_note', 'measurement', 'exam', 'check_in', 'evolution_ai']) expect(types.has(t)).toBe(true);
    const items = tl.json().items as { at: string; type: string }[];
    expect([...items].map((e) => e.at)).toEqual([...items.map((e) => e.at)].sort().reverse());
    expect(items.find((e) => e.type === 'exam')).toBeDefined();
    expect((await req('GET', `/v1/clinical/patients/${patientContact.id}/timeline`, reception)).statusCode).toBe(403);
  });
});
