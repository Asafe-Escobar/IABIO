import { accessLogs, and, contacts, eq, users } from '@crm/db';
import type { UserRole } from '@crm/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildClinicalContext } from '../src/services/clinical-ai.js';
import { createTestEnv, type TestEnv } from './helpers/app.js';

let env: TestEnv;
let seq = 0;

async function mkContact(name: string, extra: Partial<typeof contacts.$inferInsert> = {}) {
  const [c] = await env.db
    .insert(contacts)
    .values({ tenantId: env.tenantId, name, phoneE164: `+55219${String(40_000_000 + ++seq).padStart(8, '0')}`, ...extra })
    .returning();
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

const req = (method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, who: { auth: Record<string, string> } | null, payload?: unknown) =>
  env.app.inject({ method, url, ...(who ? { headers: who.auth } : {}), ...(payload !== undefined ? { payload } : {}) } as never);

async function setupPatient() {
  const reception = await mkUser('agent');
  const doctor = await mkUser('doctor');
  const patientContact = await mkContact('Paciente PEP');
  const patient = await mkUser('patient', { patientContactId: patientContact.id });
  const appt = await req('POST', '/v1/appointments', reception, { contactId: patientContact.id, doctorUserId: doctor.id, type: 'first_visit', scheduledAt: new Date().toISOString() });
  expect(appt.statusCode).toBe(201);
  return { reception, doctor, patientContact, patient };
}

beforeAll(async () => {
  env = await createTestEnv();
});
afterAll(() => env.close());

describe('patient registration (complete contact)', () => {
  it('accepts and returns CPF, birth date, sex, address, guardian, emergency contact and insurance', async () => {
    const agent = await mkUser('agent');
    const created = await req('POST', '/v1/contacts', agent, {
      phone: '11 95555-0001',
      name: 'Ana Completa',
      cpf: '529.982.247-25',
      birthDate: '1990-05-20',
      sex: 'female',
      address: { cep: '01001-000', street: 'Praça da Sé', number: '1', complement: 'sala 2', district: 'Sé', city: 'São Paulo', state: 'SP' },
      guardianName: 'Mãe da Ana',
      guardianPhone: '11 95555-0002',
      emergencyContactName: 'João',
      emergencyContactPhone: '11 95555-0003',
      insuranceName: 'Plano Saúde',
      insuranceNumber: '123456789',
    });
    expect(created.statusCode).toBe(201);
    const contact = created.json().contact;
    expect(contact).toMatchObject({
      cpf: '52998224725',
      birthDate: '1990-05-20',
      sex: 'female',
      address: { cep: '01001-000', street: 'Praça da Sé', number: '1', complement: 'sala 2', district: 'Sé', city: 'São Paulo', state: 'SP' },
      guardianName: 'Mãe da Ana',
      guardianPhone: '11 95555-0002',
      emergencyContactName: 'João',
      emergencyContactPhone: '11 95555-0003',
      insuranceName: 'Plano Saúde',
      insuranceNumber: '123456789',
    });

    const list = await req('GET', '/v1/contacts', agent);
    expect(list.json().items.find((c: { id: string }) => c.id === contact.id)).toMatchObject({ cpf: '52998224725', birthDate: '1990-05-20', sex: 'female' });
    const detail = await req('GET', `/v1/contacts/${contact.id}`, agent);
    expect(detail.json()).toMatchObject({ cpf: '52998224725', insuranceNumber: '123456789' });

    // invalid CPF check digits and repeated digits
    expect((await req('POST', '/v1/contacts', agent, { phone: '11 95555-0010', cpf: '52998224724' })).statusCode).toBe(422);
    expect((await req('POST', '/v1/contacts', agent, { phone: '11 95555-0011', cpf: '11111111111' })).statusCode).toBe(422);
    // future birth date and invalid sex
    expect((await req('POST', '/v1/contacts', agent, { phone: '11 95555-0012', birthDate: '2999-01-01' })).statusCode).toBe(422);
    expect((await req('POST', '/v1/contacts', agent, { phone: '11 95555-0013', birthDate: '1990-02-30' })).statusCode).toBe(422);
    expect((await req('POST', '/v1/contacts', agent, { phone: '11 95555-0014', sex: 'unknown' })).statusCode).toBe(400);
  });

  it('enforces unique CPF per tenant when present and validates PATCH updates', async () => {
    const agent = await mkUser('agent');
    const first = await req('POST', '/v1/contacts', agent, { phone: '21 96666-0001', name: 'Primeiro', cpf: '12345678909' });
    expect(first.statusCode).toBe(201);
    const dup = await req('POST', '/v1/contacts', agent, { phone: '21 96666-0002', cpf: '123.456.789-09' });
    expect(dup.statusCode).toBe(409);

    // same CPF is allowed in another tenant
    const otherTenantId = await env.newTenant(`other-pep-${++seq}`);
    const otherAdmin = await env.user('admin', { tenantId: otherTenantId });
    const other = await req('POST', '/v1/contacts', otherAdmin, { phone: '21 96666-0003', cpf: '12345678909' });
    expect(other.statusCode).toBe(201);

    // PATCH validates, updates and clears fields
    const second = await req('POST', '/v1/contacts', agent, { phone: '21 96666-0004', name: 'Segundo' });
    expect(second.statusCode).toBe(201);
    const patched = await req('PATCH', `/v1/contacts/${second.json().contact.id}`, agent, {
      cpf: '111.444.777-35',
      birthDate: '1985-12-31',
      sex: 'not_informed',
      address: { cep: '20040-020', street: 'Av Rio Branco', number: '10', city: 'Rio de Janeiro', state: 'RJ' },
      guardianName: 'Responsável',
      insuranceName: 'SUS',
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({ cpf: '11144477735', birthDate: '1985-12-31', sex: 'not_informed', guardianName: 'Responsável', insuranceName: 'SUS' });

    expect((await req('PATCH', `/v1/contacts/${second.json().contact.id}`, agent, { cpf: '52998224725' })).statusCode).toBe(409);
    expect((await req('PATCH', `/v1/contacts/${second.json().contact.id}`, agent, { cpf: '12345678900' })).statusCode).toBe(422);
    expect((await req('PATCH', `/v1/contacts/${second.json().contact.id}`, agent, { birthDate: '2999-12-31' })).statusCode).toBe(422);
    const cleared = await req('PATCH', `/v1/contacts/${second.json().contact.id}`, agent, { cpf: null, address: null, guardianName: null });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toMatchObject({ cpf: null, address: null, guardianName: null });
  });
});

describe('PEP complete: vital signs, notes, clinical profile, specialty assessments and documents', () => {
  it('records vital signs with BMI and plausible range checks; notes gain physicalExam/hypotheses', async () => {
    const { reception, doctor, patient, patientContact } = await setupPatient();

    const first = await req('POST', `/v1/clinical/patients/${patientContact.id}/vital-signs`, doctor, {
      measuredAt: new Date(Date.now() - 60_000).toISOString(),
      systolic: 120,
      diastolic: 80,
      heartRate: 72,
      respiratoryRate: 16,
      temperatureC: 36.5,
      oxygenSaturation: 98,
      weightKg: 70,
      heightCm: 175,
      painScale: 3,
      notes: 'Bom estado geral',
    });
    expect(first.statusCode).toBe(201);
    expect(first.json()).toMatchObject({
      systolic: 120,
      diastolic: 80,
      heartRate: 72,
      temperatureC: 36.5,
      oxygenSaturation: 98,
      weightKg: 70,
      heightCm: 175,
      bmi: 22.86,
      painScale: 3,
      notes: 'Bom estado geral',
      recordedBy: doctor.id,
    });
    const second = await req('POST', `/v1/clinical/patients/${patientContact.id}/vital-signs`, doctor, {
      measuredAt: new Date().toISOString(),
      heartRate: 80,
      weightKg: 71,
    });
    expect(second.statusCode).toBe(201);
    expect(second.json()).toMatchObject({ heartRate: 80, bmi: null });
    const list = await req('GET', `/v1/clinical/patients/${patientContact.id}/vital-signs`, doctor);
    expect(list.statusCode).toBe(200);
    expect(list.json().items).toHaveLength(2);
    expect(list.json().items[0]).toMatchObject({ heartRate: 80 });
    expect(list.json().items[1]).toMatchObject({ heartRate: 72, bmi: 22.86 });

    // plausible ranges / empty payload
    for (const payload of [{ systolic: 300 }, { diastolic: 10 }, { heartRate: 400 }, { oxygenSaturation: 150 }, { temperatureC: 50 }, { painScale: 11 }, { heightCm: 10 }]) {
      expect((await req('POST', `/v1/clinical/patients/${patientContact.id}/vital-signs`, doctor, payload)).statusCode).toBe(400);
    }
    expect((await req('POST', `/v1/clinical/patients/${patientContact.id}/vital-signs`, doctor, { notes: 'nada' })).statusCode).toBe(422);

    // sector guards + doctor that does not follow the patient
    for (const blocked of [reception, patient]) {
      expect((await req('GET', `/v1/clinical/patients/${patientContact.id}/vital-signs`, blocked)).statusCode).toBe(403);
      expect((await req('POST', `/v1/clinical/patients/${patientContact.id}/vital-signs`, blocked, { heartRate: 70 })).statusCode).toBe(403);
    }
    const otherDoctor = await mkUser('doctor');
    const unrelated = await mkContact('Sem relação clínica');
    expect((await req('POST', `/v1/clinical/patients/${unrelated.id}/vital-signs`, otherDoctor, { heartRate: 70 })).statusCode).toBe(404);
    expect((await req('GET', `/v1/clinical/patients/${unrelated.id}/vital-signs`, otherDoctor)).statusCode).toBe(404);

    // SOAP notes with physicalExam and hypotheses
    const note = await req('POST', `/v1/clinical/patients/${patientContact.id}/notes`, doctor, {
      subjective: 'Cansaço',
      physicalExam: 'PA 120/80, sem edema',
      hypotheses: ['Anemia', 'Hipotireoidismo', 'Anemia'],
    });
    expect(note.statusCode).toBe(201);
    expect(note.json()).toMatchObject({ physicalExam: 'PA 120/80, sem edema', hypotheses: ['Anemia', 'Hipotireoidismo'] });
    const updated = await req('PATCH', `/v1/clinical/notes/${note.json().id}`, doctor, { physicalExam: 'PA 130/85', hypotheses: ['Ferropenia'] });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({ physicalExam: 'PA 130/85', hypotheses: ['Ferropenia'] });
    const notes = await req('GET', `/v1/clinical/patients/${patientContact.id}/notes`, doctor);
    expect(notes.json().items[0]).toMatchObject({ physicalExam: 'PA 130/85', hypotheses: ['Ferropenia'] });
    const validated = await req('POST', `/v1/clinical/notes/${note.json().id}/validate`, doctor);
    expect(validated.json()).toMatchObject({ status: 'validated', physicalExam: 'PA 130/85', hypotheses: ['Ferropenia'] });
  });

  it('upserts the clinical profile with audit and returns 403 to reception/patient', async () => {
    const { reception, doctor, patient, patientContact } = await setupPatient();
    const before = await req('GET', `/v1/clinical/patients/${patientContact.id}/clinical-profile`, doctor);
    expect(before.statusCode).toBe(200);
    expect(before.body === '' || before.json() === null).toBe(true);

    const created = await req('PUT', `/v1/clinical/patients/${patientContact.id}/clinical-profile`, doctor, {
      bloodType: 'O+',
      chronicConditions: ['Hipotireoidismo', 'Hipotireoidismo'],
      surgeries: ['Apendicectomia'],
      familyHistory: 'Mãe com diabetes',
      currentMedications: ['Levotiroxina 50mcg'],
      lifestyle: 'Sedentária',
      gynecologicalObstetricHistory: 'G1P1',
      notes: 'Primeira avaliação',
    });
    expect(created.statusCode).toBe(200);
    expect(created.json()).toMatchObject({
      bloodType: 'O+',
      chronicConditions: ['Hipotireoidismo'],
      surgeries: ['Apendicectomia'],
      familyHistory: 'Mãe com diabetes',
      currentMedications: ['Levotiroxina 50mcg'],
      lifestyle: 'Sedentária',
      gynecologicalObstetricHistory: 'G1P1',
      notes: 'Primeira avaliação',
      updatedBy: doctor.id,
    });
    const profileId = created.json().id as string;

    const updated = await req('PUT', `/v1/clinical/patients/${patientContact.id}/clinical-profile`, doctor, { notes: 'Atualizado', currentMedications: ['Levotiroxina 75mcg'] });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({ id: profileId, bloodType: 'O+', notes: 'Atualizado', currentMedications: ['Levotiroxina 75mcg'] });

    const fetched = await req('GET', `/v1/clinical/patients/${patientContact.id}/clinical-profile`, doctor);
    expect(fetched.statusCode).toBe(200);
    expect(fetched.json()).toMatchObject({ id: profileId, notes: 'Atualizado' });

    const auditRows = await env.db
      .select()
      .from(accessLogs)
      .where(and(eq(accessLogs.tenantId, env.tenantId), eq(accessLogs.resourceId, profileId), eq(accessLogs.action, 'update'), eq(accessLogs.resourceType, 'patient_clinical_profile')));
    expect(auditRows.length).toBeGreaterThanOrEqual(2);

    for (const blocked of [reception, patient]) {
      expect((await req('GET', `/v1/clinical/patients/${patientContact.id}/clinical-profile`, blocked)).statusCode).toBe(403);
      expect((await req('PUT', `/v1/clinical/patients/${patientContact.id}/clinical-profile`, blocked, { notes: 'x' })).statusCode).toBe(403);
    }
  });

  it('validates specialty assessments by specialty, filters by specialty and enforces sector guards', async () => {
    const { reception, doctor, patient, patientContact } = await setupPatient();
    const nutritionist = await mkUser('doctor', { clinicalSpecialty: 'nutritionist' });
    const nurse = await mkUser('doctor', { clinicalSpecialty: 'nurse' });

    const nut = await req('POST', `/v1/clinical/patients/${patientContact.id}/specialty-assessments`, nutritionist, {
      specialty: 'nutritionist',
      assessedAt: new Date(Date.now() - 1000).toISOString(),
      data: { recordatorio24h: 'Café, almoço, jantar', plano: 'Déficit calórico leve', metas: 'Perder 3 kg em 3 meses' },
      notes: 'Boa adesão inicial',
    });
    expect(nut.statusCode).toBe(201);
    expect(nut.json()).toMatchObject({ patientContactId: patientContact.id, professionalUserId: nutritionist.id, specialty: 'nutritionist', data: { recordatorio24h: 'Café, almoço, jantar', plano: 'Déficit calórico leve', metas: 'Perder 3 kg em 3 meses' } });

    const enf = await req('POST', `/v1/clinical/patients/${patientContact.id}/specialty-assessments`, nurse, {
      specialty: 'nurse',
      data: { sae: 'Diagnóstico de enfermagem', evolucao: 'Estável', procedimentos: ['Curativo'], vacinas: 'Influenza em dia' },
    });
    expect(enf.statusCode).toBe(201);

    // wrong field for specialty / empty / over 20k
    expect((await req('POST', `/v1/clinical/patients/${patientContact.id}/specialty-assessments`, doctor, { specialty: 'physician', data: { recordatorio24h: 'x' } })).statusCode).toBe(422);
    expect((await req('POST', `/v1/clinical/patients/${patientContact.id}/specialty-assessments`, nutritionist, { specialty: 'nutritionist', data: {} })).statusCode).toBe(422);
    expect((await req('POST', `/v1/clinical/patients/${patientContact.id}/specialty-assessments`, nutritionist, { specialty: 'nutritionist', data: { plano: 'a'.repeat(20_001) } })).statusCode).toBe(422);

    const all = await req('GET', `/v1/clinical/patients/${patientContact.id}/specialty-assessments`, doctor);
    expect(all.statusCode).toBe(200);
    expect(all.json().items).toHaveLength(2);
    const onlyNurse = await req('GET', `/v1/clinical/patients/${patientContact.id}/specialty-assessments?specialty=nurse`, doctor);
    expect(onlyNurse.json().items).toHaveLength(1);
    expect(onlyNurse.json().items[0]).toMatchObject({ specialty: 'nurse' });
    expect((await req('GET', `/v1/clinical/patients/${patientContact.id}/specialty-assessments?specialty=dentist`, doctor)).statusCode).toBe(400);

    for (const blocked of [reception, patient]) {
      expect((await req('GET', `/v1/clinical/patients/${patientContact.id}/specialty-assessments`, blocked)).statusCode).toBe(403);
      expect((await req('POST', `/v1/clinical/patients/${patientContact.id}/specialty-assessments`, blocked, { specialty: 'physician', data: { anamnese: 'x' } })).statusCode).toBe(403);
    }
  });

  it('issues clinical documents by kind with public verification and cancellation', async () => {
    const { reception, doctor, patient, patientContact } = await setupPatient();
    const patientWithCpf = await mkContact('Paciente Documentos', { cpf: '11144477735' });
    await req('POST', '/v1/appointments', reception, { contactId: patientWithCpf.id, doctorUserId: doctor.id, type: 'first_visit', scheduledAt: new Date().toISOString() });

    const samples: Array<{ kind: string; title: string; body: Record<string, unknown> }> = [
      { kind: 'medical_certificate', title: 'Atestado médico', body: { text: 'Atesto que o paciente necessita de repouso.', days: 3 } },
      { kind: 'attendance_declaration', title: 'Declaração de comparecimento', body: { text: 'Declaro que o paciente compareceu à consulta.', date: '2026-01-10', period: 'manhã' } },
      { kind: 'referral', title: 'Encaminhamento cardiologia', body: { specialty: 'Cardiologia', reason: 'Avaliação de palpitações', priority: 'routine' } },
      { kind: 'medical_report', title: 'Laudo médico', body: { summary: 'Paciente estável, exames revisados.' } },
      { kind: 'exam_request', title: 'Solicitação de exames', body: { exams: ['Hemograma', 'Ferritina'], reason: 'Investigação de anemia' } },
    ];
    const created: Array<{ id: string; code: string; kind: string }> = [];
    for (const sample of samples) {
      const res = await req('POST', `/v1/clinical/patients/${patientWithCpf.id}/documents`, doctor, sample);
      expect(res.statusCode, sample.kind).toBe(201);
      expect(res.json()).toMatchObject({ kind: sample.kind, title: sample.title, status: 'issued', doctorUserId: doctor.id, patientContactId: patientWithCpf.id });
      expect(res.json().verificationCode).toBeTruthy();
      created.push({ id: res.json().id, code: res.json().verificationCode, kind: sample.kind });
    }
    expect(new Set(created.map((c) => c.code)).size).toBe(5);

    // body validated per kind
    expect((await req('POST', `/v1/clinical/patients/${patientWithCpf.id}/documents`, doctor, { kind: 'referral', title: 'Inválido', body: { days: 3 } })).statusCode).toBe(422);
    expect((await req('POST', `/v1/clinical/patients/${patientWithCpf.id}/documents`, doctor, { kind: 'exam_request', title: 'Vazio', body: { exams: [] } })).statusCode).toBe(422);
    expect((await req('POST', `/v1/clinical/patients/${patientWithCpf.id}/documents`, doctor, { kind: 'medical_certificate', title: 'Tipo errado', body: { days: 'três' } })).statusCode).toBe(422);

    const list = await req('GET', `/v1/clinical/patients/${patientWithCpf.id}/documents`, doctor);
    expect(list.statusCode).toBe(200);
    expect(list.json().items).toHaveLength(5);

    // public QR verification returns minimal data only
    const cert = created.find((c) => c.kind === 'medical_certificate')!;
    const pub = await req('GET', `/v1/public/clinical-documents/${cert.code}`, null);
    expect(pub.statusCode).toBe(200);
    expect(pub.json()).toMatchObject({
      kind: 'medical_certificate',
      title: 'Atestado médico',
      patientName: 'Paciente Documentos',
      issuerName: expect.any(String),
      specialty: 'physician',
      status: 'issued',
      body: { text: 'Atesto que o paciente necessita de repouso.', days: 3 },
    });
    expect(pub.json().issuedAt).toBeTruthy();
    expect(pub.body).not.toContain(patientWithCpf.phoneE164);
    expect(pub.body).not.toContain('11144477735');
    expect(pub.body).not.toContain('tenantId');
    expect((await req('GET', '/v1/public/clinical-documents/nao-existe', null)).statusCode).toBe(404);

    // cancellation: owner/director only, idempotency conflict, public shows cancelled
    expect((await req('POST', `/v1/clinical/documents/${cert.id}/cancel`, doctor)).statusCode).toBe(200);
    const cancelled = await req('POST', `/v1/clinical/documents/${cert.id}/cancel`, doctor);
    expect(cancelled.statusCode).toBe(409);
    expect((await req('GET', `/v1/public/clinical-documents/${cert.code}`, null)).json()).toMatchObject({ status: 'cancelled' });
    const otherDoctor = await mkUser('doctor');
    const ref = created.find((c) => c.kind === 'referral')!;
    expect((await req('POST', `/v1/clinical/documents/${ref.id}/cancel`, otherDoctor)).statusCode).toBe(404);
    // director/admin can cancel someone else's document
    const director = await mkUser('doctor', { clinicalDirector: true });
    expect((await req('POST', `/v1/clinical/documents/${ref.id}/cancel`, director)).statusCode).toBe(200);

    for (const blocked of [reception, patient]) {
      expect((await req('GET', `/v1/clinical/patients/${patientWithCpf.id}/documents`, blocked)).statusCode).toBe(403);
      expect((await req('POST', `/v1/clinical/patients/${patientWithCpf.id}/documents`, blocked, samples[0])).statusCode).toBe(403);
      expect((await req('POST', `/v1/clinical/documents/${cert.id}/cancel`, blocked)).statusCode).toBe(403);
    }
  });

  it('feed the clinical context, timeline and AI pre-consult summary (last 5 persisted) with fake runner', async () => {
    const { reception, doctor, patient, patientContact } = await setupPatient();
    void patient;

    expect((await req('POST', `/v1/clinical/patients/${patientContact.id}/vital-signs`, doctor, { weightKg: 82, heightCm: 170, systolic: 130, diastolic: 85 })).statusCode).toBe(201);
    expect((await req('PUT', `/v1/clinical/patients/${patientContact.id}/clinical-profile`, doctor, { bloodType: 'A-', chronicConditions: ['Asma'], currentMedications: ['Budesonida'] })).statusCode).toBe(200);
    expect((await req('POST', `/v1/clinical/patients/${patientContact.id}/specialty-assessments`, doctor, { specialty: 'physician', data: { anamnese: 'Dispneia aos esforços' } })).statusCode).toBe(201);
    const doc = await req('POST', `/v1/clinical/patients/${patientContact.id}/documents`, doctor, { kind: 'exam_request', title: 'Solicitação espirometria', body: { exams: ['Espirometria'] } });
    expect(doc.statusCode).toBe(201);

    const context = await buildClinicalContext(env.db, env.tenantId, patientContact.id);
    expect(context).toContain('== SINAIS VITAIS ==');
    expect(context).toContain('peso=82kg');
    expect(context).toContain('IMC=');
    expect(context).toContain('== PERFIL CLÍNICO ==');
    expect(context).toContain('Asma');
    expect(context).toContain('Budesonida');
    expect(context).toContain('== AVALIAÇÕES POR ESPECIALIDADE ==');
    expect(context).toContain('Dispneia aos esforços');
    expect(context).toContain('== DOCUMENTOS CLÍNICOS ==');
    expect(context).toContain('Solicitação espirometria');

    const timeline = await req('GET', `/v1/clinical/patients/${patientContact.id}/timeline`, doctor);
    expect(timeline.statusCode).toBe(200);
    const types = new Set(timeline.json().items.map((e: { type: string }) => e.type));
    for (const t of ['vital_signs', 'specialty_assessment', 'clinical_document']) expect(types.has(t)).toBe(true);

    const first = await req('POST', `/v1/clinical/patients/${patientContact.id}/pre-consult-summary`, doctor);
    expect(first.statusCode).toBe(201);
    expect(first.json()).toMatchObject({
      patientContactId: patientContact.id,
      requestedBy: doctor.id,
      promptVersion: 'pre-consult-summary-v1',
      model: 'fake-clinical-ai',
      tokensIn: 100,
      tokensOut: 50,
      analysis: {
        objective: expect.stringContaining('Resumo pré-consulta'),
        relevantHistory: expect.any(Array),
        allergiesMedications: expect.any(Array),
        pendingExams: expect.any(Array),
        attentionPoints: expect.any(Array),
      },
    });
    // persist up to 5 latest
    for (let i = 0; i < 5; i++) expect((await req('POST', `/v1/clinical/patients/${patientContact.id}/pre-consult-summary`, doctor)).statusCode).toBe(201);
    const history = await req('GET', `/v1/clinical/patients/${patientContact.id}/pre-consult-summary`, doctor);
    expect(history.statusCode).toBe(200);
    expect(history.json().items).toHaveLength(5);
    expect(history.json().items[0].id).toBeTruthy();

    for (const blocked of [reception, patient]) {
      expect((await req('POST', `/v1/clinical/patients/${patientContact.id}/pre-consult-summary`, blocked)).statusCode).toBe(403);
      expect((await req('GET', `/v1/clinical/patients/${patientContact.id}/pre-consult-summary`, blocked)).statusCode).toBe(403);
      expect((await req('GET', `/v1/clinical/patients/${patientContact.id}/timeline`, blocked)).statusCode).toBe(403);
    }
  });
});
