import { grantAiConsents } from './helpers/consents.js';
import { contacts, eq, professionalRegistrations, tenants, users } from '@crm/db';
import type { UserRole } from '@crm/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestEnv, type TestEnv } from './helpers/app.js';

let env: TestEnv;
let seq = 500;

async function mkContact(name: string) {
  const [c] = await env.db.insert(contacts).values({ tenantId: env.tenantId, name, phoneE164: `+55219${String(20_000_000 + ++seq).padStart(8, '0')}` }).returning();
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
const req = (method: 'GET' | 'POST' | 'PATCH', url: string, who: { auth: Record<string, string> }, payload?: unknown) =>
  env.app.inject({ method, url, headers: who.auth, ...(payload !== undefined ? { payload } : {}) } as never);
const pub = (url: string, payload: unknown) => env.app.inject({ method: 'POST', url, payload } as never);

beforeAll(async () => {
  env = await createTestEnv();
});
afterAll(() => env.close());

describe('professional registration per clinic (manager releases)', () => {
  it('public signup stays pending until the manager approves; login then works with the signup password', async () => {
    // Only the institution of the link (by slug); no list of tenants.
    const [t] = await env.db.select({ slug: tenants.slug }).from(tenants).where(eq(tenants.id, env.tenantId));
    const inst = await env.app.inject({ method: 'GET', url: `/v1/public/institutions?slug=${t!.slug}` });
    expect(inst.statusCode).toBe(200);
    expect(inst.json().items).toEqual([expect.objectContaining({ id: env.tenantId })]);
    expect((await env.app.inject({ method: 'GET', url: '/v1/public/institutions?slug=nao-existe' })).json().items).toEqual([]);
    expect((await env.app.inject({ method: 'GET', url: '/v1/public/institutions' })).statusCode).toBe(400);

    const email = `fisio${++seq}@clinic.test`;
    const password = 'Fisio-Pass-2026!';
    const base = { tenantId: env.tenantId, name: 'Dra. Fisio', email, specialty: 'physiotherapist', registry: 'CREFITO-12345' };
    expect((await pub('/v1/public/professional-registration', { ...base, password: 'fraca' })).statusCode).toBe(422);
    const reg = await pub('/v1/public/professional-registration', { ...base, password });
    expect(reg.statusCode).toBe(202);
    expect(reg.json()).toEqual({ status: 'pending' });
    // A known e-mail gets the very same answer (no enumeration) and changes nothing.
    const dup = await pub('/v1/public/professional-registration', { ...base, name: 'Outra', password, specialty: 'nurse' });
    expect(dup.statusCode).toBe(202);
    expect(dup.json()).toEqual({ status: 'pending' });
    const [regRow] = await env.db.select().from(professionalRegistrations).where(eq(professionalRegistrations.email, email));
    expect(regRow).toMatchObject({ name: 'Dra. Fisio', specialty: 'physiotherapist' });
    const regId = regRow!.id;

    // Before approval: login explains that the manager has not released the registration.
    const early = await env.app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password } });
    expect(early.statusCode).toBe(403);
    expect(early.json().error.message).toContain('aguardando liberação');

    // Only admin/manager see the queue; reception is refused.
    const agent = await mkUser('agent');
    const manager = await mkUser('manager');
    expect((await req('GET', '/v1/professional-registrations', agent)).statusCode).toBe(403);
    const queue = await req('GET', '/v1/professional-registrations', manager);
    expect(queue.statusCode).toBe(200);
    expect(queue.json().items.some((r: { id: string }) => r.id === regId)).toBe(true);
    expect(queue.body).not.toContain('passwordHash');

    const approved = await req('POST', `/v1/professional-registrations/${regId}/approve`, manager);
    expect(approved.statusCode).toBe(200);
    expect(approved.json()).toMatchObject({ role: 'doctor', clinicalSpecialty: 'physiotherapist', email });
    expect((await req('POST', `/v1/professional-registrations/${regId}/approve`, manager)).statusCode).toBe(409);

    // Approved professional logs in with the password chosen at signup.
    const login = await env.app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password } });
    expect(login.statusCode).toBe(200);
    expect(login.json().accessToken).toBeTruthy();

    // Rejected registration cannot log in.
    const email2 = `enferma${++seq}@clinic.test`;
    await pub('/v1/public/professional-registration', { ...base, name: 'Enf. Rejeitada', email: email2, password, specialty: 'nurse', registry: 'COREN-99' });
    const [reg2] = await env.db.select({ id: professionalRegistrations.id }).from(professionalRegistrations).where(eq(professionalRegistrations.email, email2));
    const rejected = await req('POST', `/v1/professional-registrations/${reg2!.id}/reject`, manager, { reason: 'Registro inválido' });
    expect(rejected.json()).toMatchObject({ status: 'rejected' });
    expect((await env.app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email: email2, password } })).statusCode).toBe(401);
  });
});

describe('AI chat trained on the clinic database', () => {
  it('answers managers from the live tenant snapshot and keeps the history; other roles are refused', async () => {
    const manager = await mkUser('manager');
    const agent = await mkUser('agent');
    expect((await req('POST', '/v1/ai/chat', agent, { message: 'oi' })).statusCode).toBe(403);
    const first = await req('POST', '/v1/ai/chat', manager, { message: 'Quantos profissionais ativos temos?' });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ answer: expect.stringContaining('Resposta de teste'), model: 'fake-text-ai', followUps: ['Quantas consultas esta semana?'] });
    const hist = await req('GET', '/v1/ai/chat/history', manager);
    expect(hist.json().items.map((m: { role: string }) => m.role)).toEqual(['user', 'assistant']);
    expect(hist.json().items[0].content).toBe('Quantos profissionais ativos temos?');
  });
});

describe('patient <-> team chat, AI suggestion and AI evolution trail', () => {
  it('triages patient messages, lets the team reply with AI help and generates evolution readings', async () => {
    const reception = await mkUser('agent');
    const doctor = await mkUser('doctor');
    const contact = await mkContact('Paciente Chat');
    const patient = await mkUser('patient', { patientContactId: contact.id });
    await req('POST', '/v1/appointments', reception, { contactId: contact.id, doctorUserId: doctor.id, type: 'first_visit', scheduledAt: new Date().toISOString() });

    const m1 = await req('POST', '/v1/patient/care-messages', patient, { body: 'Estou com dor de cabeça e tontura desde ontem' });
    expect(m1.statusCode).toBe(201);
    expect(m1.json().routedTo).toBe('clinical');
    const m2 = await req('POST', '/v1/patient/care-messages', patient, { body: 'Quero remarcar minha consulta' });
    expect(m2.json().routedTo).toBe('reception');

    // Another patient never sees this thread.
    const otherContact = await mkContact('Outro Paciente');
    const other = await mkUser('patient', { patientContactId: otherContact.id });
    expect((await req('GET', '/v1/patient/care-messages', other)).json().items).toHaveLength(0);
    expect((await req('GET', '/v1/patient/care-messages', patient)).json().items).toHaveLength(2);

    // Shared team inbox: the clinical team sees the whole thread; reception only the administrative part.
    const threads = await req('GET', '/v1/clinical/team-chat/threads', doctor);
    expect(threads.statusCode).toBe(200);
    expect(threads.json().items.find((t: { patientContactId: string }) => t.patientContactId === contact.id)).toMatchObject({
      patientName: 'Paciente Chat',
      clinicalCount: 1,
      total: 2,
      lastRoutedTo: 'reception',
    });
    expect((await req('GET', `/v1/clinical/team-chat/threads/${contact.id}/messages`, doctor)).json().items).toHaveLength(2);
    const recThreads = (await req('GET', '/v1/clinical/team-chat/threads', reception)).json().items;
    expect(recThreads.find((t: { patientContactId: string }) => t.patientContactId === contact.id)).toMatchObject({ clinicalCount: 0, total: 1 });
    const recMsgs = (await req('GET', `/v1/clinical/team-chat/threads/${contact.id}/messages`, reception)).json().items;
    expect(recMsgs.map((m: { body: string }) => m.body)).toEqual(['Quero remarcar minha consulta']);
    expect((await req('POST', `/v1/clinical/team-chat/threads/${contact.id}/ai-suggest`, reception)).statusCode).toBe(403);
    const reply = await req('POST', `/v1/clinical/team-chat/threads/${contact.id}/messages`, reception, { body: 'Olá! Já vamos remarcar para você.' });
    expect(reply.statusCode).toBe(201);
    expect(reply.json()).toMatchObject({ sender: 'team' });
    expect((await req('GET', '/v1/patient/care-messages', patient)).json().items).toHaveLength(3);

    // AI draft reply for the team (not sent automatically).
    const sug = await req('POST', `/v1/clinical/team-chat/threads/${contact.id}/ai-suggest`, doctor);
    expect(sug.statusCode).toBe(200);
    expect(sug.json()).toMatchObject({ suggestion: expect.stringContaining('Resposta de teste'), model: 'fake-text-ai' });
    expect((await req('GET', '/v1/clinical/team-chat/threads', patient)).statusCode).toBe(403);

    // Evolution trail: a check-in automatically triggers an AI evolution reading.
    const ci = await req('POST', '/v1/patient/check-ins', patient, { energy: 2, sleep: 3, stress: 4, recovery: 2, adherence: 3, notes: 'semana difícil' });
    expect(ci.statusCode).toBe(201);
    const evo = await req('GET', `/v1/clinical/patients/${contact.id}/evolution`, doctor);
    expect(evo.statusCode).toBe(200);
    expect(evo.json().items.length).toBeGreaterThanOrEqual(1);
    expect(evo.json().items[0]).toMatchObject({ source: 'check_in', model: 'fake-clinical-ai', analysis: { summary: expect.stringContaining('Resumo integrado') } });
    const manual = await req('POST', `/v1/clinical/patients/${contact.id}/evolution`, doctor);
    expect(manual.statusCode).toBe(201);
    expect(manual.json().source).toBe('manual');
    expect((await req('GET', `/v1/clinical/patients/${contact.id}/evolution`, reception)).statusCode).toBe(403);
  });
});
