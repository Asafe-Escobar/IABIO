import { accessLogs, and, consents, contacts, eq, users } from '@crm/db';
import type { UserRole } from '@crm/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkedBaseUrl } from '../src/lib/ai-endpoint.js';
import { createTestEnv, type TestEnv } from './helpers/app.js';
import { grantAiConsents } from './helpers/consents.js';

let env: TestEnv;
let seq = 0;
beforeAll(async () => {
  env = await createTestEnv();
});
afterAll(() => env.close());

async function mkUser(role: UserRole) {
  const [u] = await env.db
    .insert(users)
    .values({ tenantId: env.tenantId, name: `${role} ${++seq}`, email: `lgpd-${role}${seq}@clinic.test`, passwordHash: 'x', role, active: true, mustChangePassword: false })
    .returning();
  return { id: u!.id, auth: { authorization: `Bearer ${env.app.signAccessToken({ id: u!.id, tenantId: env.tenantId, role })}` } };
}
const mkContact = async (name: string) =>
  (await env.db.insert(contacts).values({ tenantId: env.tenantId, name, phoneE164: `+55219${String(70_000_000 + ++seq).padStart(8, '0')}` }).returning())[0]!;

describe('clinical AI needs the patient consent; clinical reads are logged', () => {
  it('422 without sensitive_data consent, 201 once granted; revoked again → 422', async () => {
    const admin = await mkUser('admin');
    const patient = await mkContact('Sem consentimento');
    const url = `/v1/clinical/patients/${patient.id}/pre-consult-summary`;
    const no = await env.app.inject({ method: 'POST', url, headers: admin.auth });
    expect(no.statusCode).toBe(422);
    expect(no.json().error.message).toContain('sensitive_data');
    await grantAiConsents(env.db, env.tenantId, patient.id);
    expect((await env.app.inject({ method: 'POST', url, headers: admin.auth })).statusCode).toBe(201);
    await env.db.update(consents).set({ granted: false }).where(and(eq(consents.contactId, patient.id), eq(consents.kind, 'sensitive_data')));
    expect((await env.app.inject({ method: 'POST', url, headers: admin.auth })).statusCode).toBe(422);
  });

  it('a GET of clinical data writes a view access log (ids only)', async () => {
    const doctor = await mkUser('admin');
    const patient = await mkContact('Leitura');
    const res = await env.app.inject({ method: 'GET', url: `/v1/clinical/patients/${patient.id}/timeline`, headers: doctor.auth });
    expect(res.statusCode).toBe(200);
    const logs = await env.db.select().from(accessLogs).where(and(eq(accessLogs.userId, doctor.id), eq(accessLogs.action, 'view')));
    expect(logs).toEqual([expect.objectContaining({ resourceType: 'patient_clinical_profile', resourceId: patient.id, tenantId: env.tenantId })]);
  });
});

describe('custom AI base URL', () => {
  const publicDns = async () => [{ address: '104.18.0.1', family: 4 }];
  it('ignored with the platform key; only https to a public host with the own key', async () => {
    expect(await checkedBaseUrl({ keySource: 'platform', baseUrl: 'https://evil.example' }, publicDns)).toBeNull();
    expect(await checkedBaseUrl({ keySource: 'own', baseUrl: 'https://llm.example/v1/' }, publicDns)).toBe('https://llm.example/v1');
    await expect(checkedBaseUrl({ keySource: 'own', baseUrl: 'http://llm.example' }, publicDns)).rejects.toThrow(/https/);
    await expect(checkedBaseUrl({ keySource: 'own', baseUrl: 'https://u:p@llm.example' }, publicDns)).rejects.toThrow(/https/);
    await expect(checkedBaseUrl({ keySource: 'own', baseUrl: 'https://metadata.internal' }, async () => [{ address: '169.254.169.254', family: 4 }])).rejects.toThrow(/privada/);
  });
});
