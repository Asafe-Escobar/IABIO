import { grantAiConsents } from './helpers/consents.js';
import { accessLogs, anamnesisForms, and, contacts, eq, users } from '@crm/db';
import type { UserRole } from '@crm/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestEnv, type TestEnv } from './helpers/app.js';

let env: TestEnv;
let seq = 0;

async function mkContact(name: string) {
  const [c] = await env.db
    .insert(contacts)
    .values({ tenantId: env.tenantId, name, phoneE164: `+55219${String(10_000_000 + ++seq).padStart(8, '0')}` })
    .returning();
  await grantAiConsents(env.db, env.tenantId, c!.id);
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

const req = (method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, who: { auth: Record<string, string> }, payload?: unknown) =>
  env.app.inject({ method, url, headers: who.auth, ...(payload !== undefined ? { payload } : {}) } as never);

beforeAll(async () => {
  env = await createTestEnv();
});
afterAll(() => env.close());

describe('clinical CRM + PEP: sector hierarchy', () => {
  it('reception schedules with default durations, sends the anamnesis link and never sees clinical answers', async () => {
    const reception = await mkUser('agent');
    const doctor = await mkUser('doctor');
    const patient = await mkContact('Maria Paciente');

    const docs = await req('GET', '/v1/doctors', reception);
    expect(docs.statusCode).toBe(200);
    expect(docs.json().items.some((d: { id: string }) => d.id === doctor.id)).toBe(true);

    const appt = await req('POST', '/v1/appointments', reception, { contactId: patient.id, doctorUserId: doctor.id, type: 'first_visit', scheduledAt: new Date(Date.now() + 3_600_000).toISOString() });
    expect(appt.statusCode).toBe(201);
    expect(appt.json()).toMatchObject({ durationMinutes: 90, status: 'scheduled', doctorUserId: doctor.id });
    const ret = await req('POST', '/v1/appointments', reception, { contactId: patient.id, type: 'return', scheduledAt: new Date(Date.now() + 7_200_000).toISOString() });
    expect(ret.json().durationMinutes).toBe(40);

    const form = await req('POST', '/v1/anamnesis', reception, { contactId: patient.id, appointmentId: appt.json().id });
    expect(form.statusCode).toBe(201);
    expect(form.json()).toMatchObject({ status: 'pending' });
    const token = form.json().token as string;
    expect((await env.app.inject({ method: 'GET', url: `/v1/public/anamnesis/${token}` })).json()).toEqual({ status: 'pending' });
    const filled = await env.app.inject({ method: 'POST', url: `/v1/public/anamnesis/${token}`, payload: { answers: { queixa: 'dor no joelho' } } });
    expect(filled.statusCode).toBe(200);
    expect(filled.json().status).toBe('filled');
    expect((await env.app.inject({ method: 'POST', url: `/v1/public/anamnesis/${token}`, payload: { answers: {} } })).statusCode).toBe(409);
    // An 8-day-old link no longer works (7-day validity).
    const old = await req('POST', '/v1/anamnesis', reception, { contactId: patient.id, appointmentId: appt.json().id });
    await env.db.update(anamnesisForms).set({ createdAt: new Date(Date.now() - 8 * 86_400_000) }).where(eq(anamnesisForms.id, old.json().id));
    expect((await env.app.inject({ method: 'GET', url: `/v1/public/anamnesis/${old.json().token}` })).statusCode).toBe(404);
    expect((await env.app.inject({ method: 'POST', url: `/v1/public/anamnesis/${old.json().token}`, payload: { answers: { a: 1 } } })).statusCode).toBe(404);

    const list = await req('GET', `/v1/anamnesis?contactId=${patient.id}`, reception);
    const filledItem = list.json().items.find((i: { id: string }) => i.id === filled.json().id);
    expect(filledItem).toMatchObject({ status: 'filled' });
    expect(filledItem).not.toHaveProperty('answers');
    expect(list.body).not.toContain('dor no joelho');
  });

  it('reception cannot reach the clinical sector; doctors and patients cannot reach the CRM', async () => {
    const reception = await mkUser('agent');
    const doctor = await mkUser('doctor');
    const contact = await mkContact('Paciente X');
    const patient = await mkUser('patient', { patientContactId: contact.id });
    const cid = contact.id;
    expect((await req('GET', `/v1/clinical/patients/${cid}/notes`, reception)).statusCode).toBe(403);
    expect((await req('POST', `/v1/clinical/patients/${cid}/exams`, reception, { collectedAt: new Date().toISOString(), analytes: [{ name: 'ferritina', value: 10 }] })).statusCode).toBe(403);
    expect((await req('GET', '/v1/clinical/patients', reception)).statusCode).toBe(403);
    expect((await req('GET', '/v1/conversations', doctor)).statusCode).toBe(403);
    expect((await req('GET', '/v1/contacts', doctor)).statusCode).toBe(403);
    expect((await req('GET', '/v1/users', doctor)).statusCode).toBe(403);
    expect((await req('GET', '/v1/conversations', patient)).statusCode).toBe(403);
    expect((await req('GET', '/v1/clinical/patients', patient)).statusCode).toBe(403);
    expect((await req('GET', '/v1/patient/reports', doctor)).statusCode).toBe(403);
    expect((await req('GET', '/v1/appointments', doctor)).statusCode).toBe(403);
    expect((await req('GET', '/v1/auth/me', doctor)).statusCode).toBe(200);
    expect((await req('GET', '/v1/auth/me', patient)).statusCode).toBe(200);
  });

  it('a doctor only reaches own patients; the clinical director reaches every doctor; notes need human validation', async () => {
    const reception = await mkUser('agent');
    const doctorA = await mkUser('doctor');
    const doctorB = await mkUser('doctor');
    const director = await mkUser('doctor', { clinicalDirector: true });
    const patient = await mkContact('Paciente de outro médico');

    expect((await req('POST', '/v1/appointments', reception, { contactId: patient.id, doctorUserId: doctorA.id, type: 'first_visit', scheduledAt: new Date().toISOString() })).statusCode).toBe(201);
    const note = await req('POST', `/v1/clinical/patients/${patient.id}/notes`, doctorA, { subjective: 'Dor lombar', assessment: 'Lombalgia', icdCodes: ['M54.5'] });
    expect(note.statusCode).toBe(201);
    expect(note.json()).toMatchObject({ status: 'draft', doctorUserId: doctorA.id, icdCodes: ['M54.5'] });
    expect((await req('POST', `/v1/clinical/patients/${patient.id}/notes`, doctorA, { icdCodes: ['nao-e-cid'] })).statusCode).toBe(422);

    // Integrated patient map: any clinical professional of the clinic reads the whole record...
    const seenByB = await req('GET', `/v1/clinical/patients/${patient.id}/notes`, doctorB);
    expect(seenByB.statusCode).toBe(200);
    expect(seenByB.json().items).toHaveLength(1);
    expect(seenByB.json().items[0].authorName).toBeTruthy();
    expect((await req('GET', `/v1/clinical/patients/${patient.id}/exams`, doctorB)).statusCode).toBe(200);
    // ...but editing/validating a note stays with its author (or a director/admin).
    expect((await req('PATCH', `/v1/clinical/notes/${note.json().id}`, doctorB, { subjective: 'hack' })).statusCode).toBe(404);
    expect((await req('POST', `/v1/clinical/notes/${note.json().id}/validate`, doctorB)).statusCode).toBe(404);
    expect((await req('GET', `/v1/clinical/patients/${patient.id}/notes`, doctorA)).json().items).toHaveLength(1);
    expect((await req('GET', `/v1/clinical/patients/${patient.id}/notes`, director)).json().items).toHaveLength(1);
    const patientsB = await req('GET', '/v1/clinical/patients', doctorB);
    expect(patientsB.json().items.some((p: { id: string }) => p.id === patient.id)).toBe(true);
    const patientsDir = await req('GET', '/v1/clinical/patients', director);
    expect(patientsDir.json().items.some((p: { id: string }) => p.id === patient.id)).toBe(true);

    expect((await req('PATCH', `/v1/clinical/notes/${note.json().id}`, doctorA, { plan: 'Fisioterapia' })).statusCode).toBe(200);
    const validated = await req('POST', `/v1/clinical/notes/${note.json().id}/validate`, doctorA);
    expect(validated.json()).toMatchObject({ status: 'validated', validatedBy: doctorA.id });
    expect((await req('PATCH', `/v1/clinical/notes/${note.json().id}`, doctorA, { plan: 'outro' })).statusCode).toBe(409);
    const audit = await env.db.select().from(accessLogs).where(and(eq(accessLogs.tenantId, env.tenantId), eq(accessLogs.resourceId, note.json().id), eq(accessLogs.action, 'validate')));
    expect(audit).toHaveLength(1);
  });

  it('exams compare lab reference and performance target, flagging critical values', async () => {
    const reception = await mkUser('agent');
    const doctor = await mkUser('doctor');
    const patient = await mkContact('Exames');
    await req('POST', '/v1/appointments', reception, { contactId: patient.id, doctorUserId: doctor.id, type: 'first_visit', scheduledAt: new Date().toISOString() });
    const created = await req('POST', `/v1/clinical/patients/${patient.id}/exams`, doctor, {
      collectedAt: new Date().toISOString(),
      labName: 'Lab',
      source: 'ocr_pdf',
      analytes: [
        { name: 'ferritina', value: 5, unit: 'ng/mL', referenceMin: 15, referenceMax: 150, targetMin: 50, targetMax: 200 },
        { name: 'vitamina_d', value: 45, unit: 'ng/mL', referenceMin: 30, referenceMax: 100, targetMin: 40, targetMax: 60 },
      ],
    });
    expect(created.statusCode).toBe(201);
    const a = created.json().analytes as { name: string; status: string; critical: boolean }[];
    expect(a.find((x) => x.name === 'ferritina')).toMatchObject({ status: 'below_reference', critical: true });
    expect(a.find((x) => x.name === 'vitamina_d')).toMatchObject({ status: 'in_target', critical: false });
    const alerts = await req('GET', `/v1/clinical/patients/${patient.id}/exam-alerts`, doctor);
    expect(alerts.json().items).toEqual([expect.objectContaining({ name: 'ferritina', status: 'below_reference' })]);
    expect((await req('GET', `/v1/clinical/patients/${patient.id}/exam-alerts`, reception)).statusCode).toBe(403);
  });

  it('prescription signing is blocked by severe CDS alerts until the doctor overrides with a reason', async () => {
    const reception = await mkUser('agent');
    const doctor = await mkUser('doctor');
    const patient = await mkContact('Alergia');
    await req('POST', '/v1/appointments', reception, { contactId: patient.id, doctorUserId: doctor.id, type: 'return', scheduledAt: new Date().toISOString() });
    expect((await req('POST', `/v1/clinical/patients/${patient.id}/allergies`, doctor, { substance: 'dipirona', severity: 'severe' })).statusCode).toBe(201);
    const rx = await req('POST', `/v1/clinical/patients/${patient.id}/prescriptions`, doctor, { kind: 'simple', items: [{ name: 'Dipirona 500 mg', dose: '1 comprimido' }] });
    expect(rx.statusCode).toBe(201);
    expect(rx.json().safetyAlerts).toEqual([expect.objectContaining({ code: 'allergy', severity: 'severe' })]);
    const blocked = await req('POST', `/v1/clinical/prescriptions/${rx.json().id}/sign`, doctor, {});
    expect(blocked.statusCode).toBe(422);
    expect(blocked.json().error.details.alerts[0].code).toBe('allergy');
    const signed = await req('POST', `/v1/clinical/prescriptions/${rx.json().id}/sign`, doctor, { overrideReason: 'Alergia registrada por engano' });
    expect(signed.statusCode).toBe(200);
    expect(signed.json()).toMatchObject({ status: 'signed', overrideReason: 'Alergia registrada por engano' });
    expect(signed.json().verificationCode).toBeTruthy();
    expect((await req('POST', `/v1/clinical/prescriptions/${rx.json().id}/sign`, doctor, {})).statusCode).toBe(409);

    const safe = await req('POST', `/v1/clinical/patients/${patient.id}/prescriptions`, doctor, { kind: 'supplement', items: [{ name: 'Vitamina D', dose: '2000 UI' }] });
    expect((await req('POST', `/v1/clinical/prescriptions/${safe.json().id}/sign`, doctor, {})).statusCode).toBe(200);
  });

  it('patient portal only exposes own published reports, signed prescriptions and own data', async () => {
    const reception = await mkUser('agent');
    const doctor = await mkUser('doctor');
    const c1 = await mkContact('Paciente 1');
    const c2 = await mkContact('Paciente 2');
    for (const [i, c] of [c1, c2].entries()) expect((await req('POST', '/v1/appointments', reception, { contactId: c.id, doctorUserId: doctor.id, type: 'first_visit', scheduledAt: new Date(Date.now() + i * 7_200_000).toISOString() })).statusCode).toBe(201);
    const p1 = await mkUser('patient', { patientContactId: c1.id });
    const p2 = await mkUser('patient', { patientContactId: c2.id });

    const reportInput = { title: 'Relatório 90 dias', summary: 'Foco: energia e sono.', publish: true };
    expect((await req('POST', `/v1/clinical/patients/${c1.id}/reports`, doctor, reportInput)).statusCode).toBe(422);
    const note = await req('POST', `/v1/clinical/patients/${c1.id}/notes`, doctor, { subjective: 'Cansaço', plan: 'Ajuste de sono', privateNotes: 'HIPOTESE PRIVADA' });
    await req('POST', `/v1/clinical/notes/${note.json().id}/validate`, doctor);
    const published = await req('POST', `/v1/clinical/patients/${c1.id}/reports`, doctor, reportInput);
    expect(published.statusCode).toBe(201);
    expect(published.json().status).toBe('published');
    expect((await req('POST', `/v1/clinical/patients/${c1.id}/reports`, doctor, { title: 'Rascunho', summary: 'nao publicar' })).statusCode).toBe(201);
    await req('POST', `/v1/clinical/patients/${c1.id}/prescriptions`, doctor, { kind: 'simple', items: [{ name: 'Vitamina C' }] });
    const signed = await req('POST', `/v1/clinical/patients/${c1.id}/prescriptions`, doctor, { kind: 'simple', items: [{ name: 'Vitamina D' }] });
    await req('POST', `/v1/clinical/prescriptions/${signed.json().id}/sign`, doctor, {});
    await req('POST', `/v1/clinical/patients/${c1.id}/measurements`, doctor, { measuredAt: new Date().toISOString(), weightKg: 72.5, bodyFatPct: 24, source: 'bioimpedance_ocr' });
    await req('POST', `/v1/clinical/patients/${c2.id}/prescriptions`, doctor, { kind: 'simple', items: [{ name: 'Vitamina D' }] });

    const reports = await req('GET', '/v1/patient/reports', p1);
    expect(reports.json().items).toHaveLength(1);
    expect(reports.json().items[0]).toMatchObject({ title: 'Relatório 90 dias' });
    expect(reports.body).not.toContain('nao publicar');
    expect(reports.body).not.toContain('HIPOTESE PRIVADA');
    const rx = await req('GET', '/v1/patient/prescriptions', p1);
    expect(rx.json().items).toHaveLength(1);
    expect(JSON.stringify(rx.json())).not.toContain('Vitamina C');
    expect(rx.json().items[0].items[0].name).toBe('Vitamina D');
    const meas = await req('GET', '/v1/patient/measurements', p1);
    expect(meas.json().items).toHaveLength(1);
    expect(meas.json().items[0]).toMatchObject({ weightKg: 72.5, bodyFatPct: 24, source: 'bioimpedance_ocr' });
    expect((await req('GET', '/v1/patient/reports', p2)).json().items).toHaveLength(0);
    expect((await req('GET', '/v1/patient/measurements', p2)).json().items).toHaveLength(0);
    expect((await req('GET', '/v1/patient/prescriptions', p2)).json().items).toHaveLength(0);
  });

  it('check-in escalation routes clinical scores to the doctor and administrative requests to reception only', async () => {
    const reception = await mkUser('agent');
    const doctor = await mkUser('doctor');
    const patient = await mkContact('Check-in');
    await req('POST', '/v1/appointments', reception, { contactId: patient.id, doctorUserId: doctor.id, type: 'first_visit', scheduledAt: new Date().toISOString() });
    const p = await mkUser('patient', { patientContactId: patient.id });
    const clinical = await req('POST', '/v1/patient/check-ins', p, { energy: 1, sleep: 3, stress: 5, recovery: 1, adherence: 2, notes: 'muito cansado' });
    expect(clinical.statusCode).toBe(201);
    expect(clinical.json()).toMatchObject({ alertLevel: 'clinical', escalatedTo: 'doctor' });
    const admin = await req('POST', '/v1/patient/check-ins', p, { energy: 5, sleep: 5, stress: 1, recovery: 5, adherence: 5, notes: 'Preciso reagendar a consulta' });
    expect(admin.json()).toMatchObject({ alertLevel: 'administrative', escalatedTo: 'reception' });
    const rec = await req('GET', '/v1/check-in-alerts', reception);
    expect(rec.json().items).toHaveLength(1);
    expect(rec.json().items[0].notes).toContain('reagendar');
    expect(JSON.stringify(rec.json())).not.toContain('"energy"');
    const doc = await req('GET', '/v1/clinical/check-in-alerts', doctor);
    expect(doc.json().items).toHaveLength(1);
    expect(doc.json().items[0]).toMatchObject({ patientContactId: patient.id, energy: 1, adherence: 2 });
    expect((await req('POST', `/v1/clinical/check-in-alerts/${doc.json().items[0].id}/handle`, doctor)).statusCode).toBe(200);
    expect((await req('GET', '/v1/clinical/check-in-alerts', doctor)).json().items).toHaveLength(0);
  });

  it('admin invites doctors/patients with sector links; patient users require patientContactId', async () => {
    const c = await mkContact('Novo paciente');
    const doc = await req('POST', '/v1/users', env.admin, { name: 'Dr. João', email: `joao${++seq}@clinic.test`, role: 'doctor', clinicalDirector: true });
    expect(doc.statusCode).toBe(201);
    expect(doc.json()).toMatchObject({ role: 'doctor', invitationPending: true, inviteSent: true });
    const badPatient = await req('POST', '/v1/users', env.admin, { name: 'Sem contato', email: `np${++seq}@clinic.test`, role: 'patient' });
    expect(badPatient.statusCode).toBe(422);
    const pat = await req('POST', '/v1/users', env.admin, { name: 'Paciente', email: `pac${++seq}@clinic.test`, role: 'patient', patientContactId: c.id });
    expect(pat.statusCode).toBe(201);
    expect(pat.json().role).toBe('patient');
  });

  it('admin (master) has everything the doctor and the reception have; manager stays out of the clinical sector', async () => {
    const contact = await mkContact('Paciente do Admin');
    const admin = env.admin;
    expect((await req('POST', '/v1/appointments', admin, { contactId: contact.id, type: 'first_visit', scheduledAt: new Date().toISOString() })).statusCode).toBe(201);
    // admin reaches the clinical routes (director-level: any patient), writes, validates and signs
    const note = await req('POST', `/v1/clinical/patients/${contact.id}/notes`, admin, { subjective: 'Admin no consultório', icdCodes: ['Z00'] });
    expect(note.statusCode).toBe(201);
    expect((await req('POST', `/v1/clinical/notes/${note.json().id}/validate`, admin)).json().status).toBe('validated');
    const rx = await req('POST', `/v1/clinical/patients/${contact.id}/prescriptions`, admin, { kind: 'simple', items: [{ name: 'Vitamina C' }] });
    expect((await req('POST', `/v1/clinical/prescriptions/${rx.json().id}/sign`, admin)).json().status).toBe('signed');
    const patients = await req('GET', '/v1/clinical/patients', admin);
    expect(patients.statusCode).toBe(200);
    expect(patients.json().items.some((p: { id: string }) => p.id === contact.id)).toBe(true);
    // manager (gestor) is not the master: still no clinical sector
    const manager = await mkUser('manager');
    expect((await req('GET', '/v1/clinical/patients', manager)).statusCode).toBe(403);
    expect((await req('POST', `/v1/clinical/patients/${contact.id}/notes`, manager, {})).statusCode).toBe(403);
  });

  it('multi-professional team shares the integrated patient map and AI analyses support the professionals', async () => {
    const reception = await mkUser('agent');
    const physician = await mkUser('doctor');
    const nutritionist = await mkUser('doctor', { clinicalSpecialty: 'nutritionist' });
    const nurse = await mkUser('doctor', { clinicalSpecialty: 'nurse' });
    const patient = await mkContact('Paciente Equipe');
    const docs = await req('GET', '/v1/doctors', reception);
    expect(docs.json().items.find((d: { id: string }) => d.id === nutritionist.id).specialty).toBe('nutritionist');
    const team = await req('GET', '/v1/clinical/team', physician);
    expect(team.statusCode).toBe(200);
    expect(team.json().items.find((m: { id: string }) => m.id === nurse.id)).toMatchObject({ specialty: 'nurse' });
    expect((await req('GET', '/v1/clinical/team', reception)).statusCode).toBe(403);
    for (const pro of [physician, nutritionist]) expect((await req('POST', '/v1/appointments', reception, { contactId: patient.id, doctorUserId: pro.id, type: 'first_visit', scheduledAt: new Date().toISOString() })).statusCode).toBe(201);
    const n1 = await req('POST', `/v1/clinical/patients/${patient.id}/notes`, physician, { subjective: 'Queixa médica', icdCodes: ['E66.9'] });
    expect(n1.statusCode).toBe(201);
    const n2 = await req('POST', `/v1/clinical/patients/${patient.id}/notes`, nutritionist, { subjective: 'Recordatório alimentar', plan: 'Déficit calórico leve' });
    expect(n2.statusCode).toBe(201);
    const all = await req('GET', `/v1/clinical/patients/${patient.id}/notes`, nurse);
    expect(all.json().items).toHaveLength(2);
    expect(all.json().items.map((n: { authorSpecialty: string }) => n.authorSpecialty).sort()).toEqual(['nutritionist', 'physician']);
    expect((await req('POST', `/v1/clinical/notes/${n2.json().id}/validate`, nutritionist)).json().status).toBe('validated');
    expect((await req('POST', `/v1/clinical/notes/${n1.json().id}/validate`, nutritionist)).statusCode).toBe(404);

    const ai = await req('POST', `/v1/clinical/patients/${patient.id}/ai-analysis`, physician, { focus: 'Correlacionar sono, adesão e exames' });
    expect(ai.statusCode).toBe(201);
    expect(ai.json().analysis).toMatchObject({ summary: expect.stringContaining('Resumo integrado'), alerts: [expect.objectContaining({ level: 'warning' })] });
    expect(ai.json()).toMatchObject({ model: 'fake-clinical-ai', requestedBy: physician.id, requestedSpecialty: 'physician', focus: 'Correlacionar sono, adesão e exames', promptVersion: 'clinical-analysis-v1' });
    expect((await req('GET', `/v1/clinical/patients/${patient.id}/ai-analyses`, nutritionist)).json().items).toHaveLength(1);
    expect((await req('POST', `/v1/clinical/patients/${patient.id}/ai-analysis`, reception, {})).statusCode).toBe(403);

    const nut = await req('POST', '/v1/users', env.admin, { name: 'Nutri Demo', email: `nutri${++seq}@clinic.test`, role: 'doctor', clinicalSpecialty: 'nutritionist' });
    expect(nut.statusCode).toBe(201);
    expect(nut.json()).toMatchObject({ role: 'doctor', clinicalSpecialty: 'nutritionist' });
    // admin lists users with their clinical specialty and can change it or deactivate them
    const usersList = await req('GET', '/v1/users', env.admin);
    expect(usersList.json().items.find((u: { id: string }) => u.id === nut.json().id)).toMatchObject({ clinicalSpecialty: 'nutritionist' });
    const changed = await req('PATCH', `/v1/users/${nut.json().id}`, env.admin, { clinicalSpecialty: 'nurse' });
    expect(changed.json()).toMatchObject({ clinicalSpecialty: 'nurse' });
    const off = await req('PATCH', `/v1/users/${nut.json().id}`, env.admin, { active: false });
    expect(off.json().active).toBe(false);
    const plainAgent = await req('POST', '/v1/users', env.admin, { name: 'Atendente X', email: `atx${++seq}@clinic.test`, role: 'agent' });
    expect((await req('PATCH', `/v1/users/${plainAgent.json().id}`, env.admin, { clinicalSpecialty: 'nurse' })).statusCode).toBe(422);
    expect((await req('POST', '/v1/users', env.admin, { name: 'Invalido', email: `inv${++seq}@clinic.test`, role: 'doctor', clinicalSpecialty: 'dentist' })).statusCode).toBe(400);
  });

  it('commercial flows: waitlist, packages and payments keep working for reception', async () => {
    const reception = await mkUser('agent');
    const patient = await mkContact('Financeiro');
    const pack = await req('POST', '/v1/packages', reception, { contactId: patient.id, name: 'Trimestral', totalSessions: 12, priceCents: 300000 });
    expect(pack.statusCode).toBe(201);
    const pay = await req('POST', '/v1/payments', reception, { contactId: patient.id, packageId: pack.json().id, amountCents: 300000, method: 'pix', description: 'Pacote trimestral' });
    expect(pay.statusCode).toBe(201);
    expect(pay.json()).toMatchObject({ status: 'pending' });
    const paid = await req('POST', `/v1/payments/${pay.json().id}/confirm`, reception);
    expect(paid.json()).toMatchObject({ status: 'paid', receiptNumber: expect.stringMatching(/^REC-/) });
    const w = await req('POST', '/v1/waitlist', reception, { contactId: patient.id, specialty: 'Nutrição', priority: 5 });
    expect(w.statusCode).toBe(201);
    expect((await req('GET', '/v1/waitlist?status=waiting', reception)).json().items.some((i: { id: string }) => i.id === w.json().id)).toBe(true);
  });
});
