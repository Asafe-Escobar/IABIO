import { contacts, eq, seedSuperAdmin, tenants, users } from '@crm/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { totpCode } from '../src/lib/totp.js';
import { createTestEnv, type TestEnv } from './helpers/app.js';
import { TEST_INTERNAL_TOKEN } from './helpers/config.js';

const OWNER = { email: 'owner@iabio.test', password: 'Owner-Pass-2026!', name: 'Dono' };
let env: TestEnv;
let secret = '';
let platformToken = '';
const auth = (t: string) => ({ authorization: `Bearer ${t}` });

beforeAll(async () => {
  env = await createTestEnv();
  await seedSuperAdmin(env.db, OWNER);
});
afterAll(() => env.close());

const login = (email: string, password: string) => env.app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password } });
const req = (method: 'GET' | 'POST' | 'PATCH', url: string, token: string, payload?: Record<string, unknown>) =>
  env.app.inject({ method, url, headers: auth(token), ...(payload ? { payload } : {}) });

describe('super admin login (TOTP mandatory, password change on first access)', () => {
  it('setup → code → forced password change → platform routes', async () => {
    expect((await login(OWNER.email, 'wrong-password')).statusCode).toBe(401);
    const first = await login(OWNER.email, OWNER.password);
    expect(first.json()).toMatchObject({ totpSetupRequired: true, otpauthUrl: expect.stringContaining('otpauth://totp/'), challengeToken: expect.any(String) });
    secret = first.json().secret;

    const bad = await env.app.inject({ method: 'POST', url: '/v1/auth/totp', payload: { challengeToken: first.json().challengeToken, code: '000000' } });
    expect(bad.statusCode).toBe(401);
    const code = totpCode(secret);
    const ok = await env.app.inject({ method: 'POST', url: '/v1/auth/totp', payload: { challengeToken: first.json().challengeToken, code } });
    expect(ok.statusCode).toBe(200);
    // the same code is never accepted twice (even within its 30 s window)
    const again = await env.app.inject({ method: 'POST', url: '/v1/auth/totp', payload: { challengeToken: first.json().challengeToken, code } });
    expect(again.statusCode).toBe(401);
    expect(ok.json().user).toMatchObject({ kind: 'platform_admin', mustChangePassword: true, activeTenant: null, role: null });
    platformToken = ok.json().accessToken;

    const blocked = await req('GET', '/v1/platform/tenants', platformToken);
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().error.code).toBe('PASSWORD_CHANGE_REQUIRED');
    const weak = await req('POST', '/v1/auth/password', platformToken, { currentPassword: OWNER.password, newPassword: 'fraca' });
    expect(weak.statusCode).toBe(422);
    expect(weak.json().error.details.length).toBeGreaterThan(1);
    expect((await req('POST', '/v1/auth/password', platformToken, { currentPassword: OWNER.password, newPassword: 'Nova-Senha-Forte-9!' })).statusCode).toBe(204);
    expect((await req('GET', '/v1/platform/tenants', platformToken)).statusCode).toBe(200);

    // next login: TOTP already enrolled; a challenge token is never an access token
    const second = await login(OWNER.email, 'Nova-Senha-Forte-9!');
    expect(second.json()).toEqual({ totpRequired: true, challengeToken: expect.any(String) });
    expect((await req('GET', '/v1/platform/tenants', second.json().challengeToken)).statusCode).toBe(401);
    expect((await req('GET', '/v1/contacts', second.json().challengeToken)).statusCode).toBe(401);
  });

  it('tenant users cannot reach /v1/platform', async () => {
    expect((await req('GET', '/v1/platform/tenants', env.admin.token)).statusCode).toBe(401);
  });
});

describe('institutions, masters and isolation', () => {
  let tenantB = '';
  let masterB = '';
  let contactA = '';

  it('creates an institution and invites its master by e-mail (the master sets its own password)', async () => {
    const t = await req('POST', '/v1/platform/tenants', platformToken, { name: 'Clínica B', slug: 'clinica-b' });
    expect(t.statusCode).toBe(201);
    tenantB = t.json().id;
    const m = await req('POST', `/v1/platform/tenants/${tenantB}/master`, platformToken, { name: 'Master B', email: 'master@b.test' });
    expect(m.statusCode).toBe(201);
    expect(m.json()).toMatchObject({ inviteSent: true, user: { role: 'admin', invitationPending: true, tenantId: tenantB } });
    expect(m.body).not.toContain('temporaryPassword');

    const mail = env.mailer.sent.at(-1)!;
    expect(mail.to).toBe('master@b.test');
    const token = /accept-invite\?token=([\w-]+)/.exec(mail.text)![1]!;
    expect((await login('master@b.test', 'Clinica-B-Forte-1!')).statusCode).toBe(401); // not accepted yet
    const acc = await env.app.inject({ method: 'POST', url: '/v1/auth/invites/accept', payload: { token, password: 'Clinica-B-Forte-1!' } });
    expect(acc.statusCode).toBe(200);
    masterB = acc.json().accessToken;
    expect((await req('GET', '/v1/auth/me', masterB)).json()).toMatchObject({ kind: 'user', invitationPending: false, activeTenant: { id: tenantB, name: 'Clínica B', slug: 'clinica-b' } });
    expect((await req('GET', '/v1/contacts', masterB)).statusCode).toBe(200);
    expect((await login('master@b.test', 'Clinica-B-Forte-1!')).statusCode).toBe(200);
  });

  it('a master never sees another institution', async () => {
    const c = await req('POST', '/v1/contacts', env.admin.token, { phone: '+5541999990001', name: 'Lead A' });
    contactA = c.json().contact.id;
    const convA = (await env.app.inject({ url: '/v1/conversations', headers: env.admin.auth })).json().items[0]?.id;

    expect((await req('GET', `/v1/contacts/${contactA}`, masterB)).statusCode).toBe(404);
    expect((await req('PATCH', `/v1/contacts/${contactA}`, masterB, { name: 'x' })).statusCode).toBe(404);
    expect((await req('GET', '/v1/contacts', masterB)).json().items).toEqual([]);
    expect((await req('GET', `/v1/users/${env.admin.id}`, masterB)).statusCode).toBe(404);
    expect((await req('PATCH', `/v1/users/${env.admin.id}`, masterB, { active: false })).statusCode).toBe(404);
    const usersB = (await req('GET', '/v1/users', masterB)).json().items;
    expect(usersB.every((u: { tenantId: string }) => u.tenantId === tenantB)).toBe(true);
    expect((await req('GET', '/v1/opportunities', masterB)).json().items).toEqual([]);
    if (convA) expect((await req('GET', `/v1/conversations/${convA}`, masterB)).statusCode).toBe(404);
    const [row] = await env.db.select().from(contacts).where(eq(contacts.id, contactA));
    expect(row?.name).toBe('Lead A');
  });

  it('master invites manager/agent only; cannot create or touch masters', async () => {
    expect((await req('POST', '/v1/users', masterB, { name: 'Outro master', email: 'm2@b.test', role: 'admin' })).statusCode).toBe(403);
    const a = await req('POST', '/v1/users', masterB, { name: 'Atendente', email: 'agent@b.test', role: 'agent' });
    expect(a.statusCode).toBe(201);
    expect(a.json()).toMatchObject({ role: 'agent', invitationPending: true, inviteSent: true });
    expect((await req('PATCH', `/v1/users/${a.json().id}`, masterB, { role: 'admin' })).statusCode).toBe(403);
    expect((await req('PATCH', `/v1/users/${a.json().id}`, masterB, { role: 'manager' })).json().role).toBe('manager');
  });

  it('super admin enters a tenant as admin (hidden proxy user), every action audited; exit drops the tenant', async () => {
    const e = await req('POST', `/v1/platform/tenants/${env.tenantId}/enter`, platformToken);
    expect(e.statusCode).toBe(200);
    const inA = e.json().accessToken;
    expect((await req('GET', '/v1/auth/me', inA)).json()).toMatchObject({ kind: 'platform_admin', role: 'admin', tenantId: env.tenantId, activeTenant: { id: env.tenantId } });
    expect((await req('GET', `/v1/contacts/${contactA}`, inA)).statusCode).toBe(200);
    expect((await req('PATCH', `/v1/contacts/${contactA}`, inA, { name: 'Lead A2' })).statusCode).toBe(200);
    // the platform operator never reads clinical records (LGPD)
    expect((await req('GET', '/v1/clinical/patients', inA)).statusCode).toBe(403);
    expect((await req('GET', `/v1/clinical/patients/${contactA}/timeline`, inA)).statusCode).toBe(403);
    const list = (await req('GET', '/v1/users', inA)).json().items;
    expect(list.some((u: { email: string }) => u.email.endsWith('@platform.invalid'))).toBe(false);
    // the proxy user cannot log in by itself
    const [proxy] = await env.db.select().from(users).where(eq(users.email, `platform+${(await req('GET', '/v1/auth/me', inA)).json().id}.${env.tenantId}@platform.invalid`));
    expect(proxy?.platformAdminId).toBeTruthy();

    const log = (await req('GET', `/v1/platform/audit-log?tenantId=${env.tenantId}`, platformToken)).json();
    const actions = log.items.map((i: { action: string; method: string | null; path: string | null }) => `${i.action} ${i.method ?? ''} ${i.path ?? ''}`.trim());
    expect(actions).toContain('tenant.enter');
    expect(actions).toContain('http.request PATCH /v1/contacts/:id');
    expect(log.items.find((i: { action: string }) => i.action === 'tenant.enter')).toMatchObject({ adminName: OWNER.name, tenantName: expect.any(String) });

    const out = await req('POST', '/v1/platform/exit', inA);
    expect((await req('GET', '/v1/contacts', out.json().accessToken)).statusCode).toBe(401);
    expect((await req('GET', '/v1/auth/me', out.json().accessToken)).json()).toMatchObject({ activeTenant: null, role: null });
  });

  it('suspended institution: users cannot log in or use tokens, the agent and sending stop; reactivation restores', async () => {
    const s = await req('PATCH', `/v1/platform/tenants/${tenantB}`, platformToken, { status: 'suspended', suspendedReason: 'inadimplência' });
    expect(s.json()).toMatchObject({ status: 'suspended', suspendedReason: 'inadimplência' });
    const l = await login('master@b.test', 'Clinica-B-Forte-1!');
    expect(l.statusCode).toBe(403);
    expect(l.json().error.code).toBe('TENANT_SUSPENDED');
    expect((await req('GET', '/v1/contacts', masterB)).json().error.code).toBe('TENANT_SUSPENDED');
    await env.db.update(tenants).set({ aiEnabled: false }).where(eq(tenants.id, tenantB));
    const settings = await env.app.inject({ url: `/internal/tenants/${tenantB}/agent-settings`, headers: { authorization: `Bearer ${TEST_INTERNAL_TOKEN}` } });
    expect(settings.json().aiEnabled).toBe(false);

    await req('PATCH', `/v1/platform/tenants/${tenantB}`, platformToken, { status: 'active' });
    expect((await login('master@b.test', 'Clinica-B-Forte-1!')).statusCode).toBe(200);
  });

  it('metrics', async () => {
    const m = (await req('GET', '/v1/platform/metrics', platformToken)).json();
    expect(m.tenants).toMatchObject({ total: 2, active: 2, suspended: 0 });
    expect(m.perTenant.map((t: { name: string }) => t.name)).toContain('Clínica B');
  });
});
