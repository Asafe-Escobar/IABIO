import { authTokens, eq, users } from '@crm/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { maskPathTokens } from '../src/app.js';
import { totpCode } from '../src/lib/totp.js';
import { createTestEnv, type TestEnv } from './helpers/app.js';

let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv();
});
afterAll(() => env.close());

const post = (url: string, payload: unknown, headers: Record<string, string> = {}) => env.app.inject({ method: 'POST', url, payload, headers } as never);
const get = (url: string, headers: Record<string, string> = {}) => env.app.inject({ url, headers });
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
const linkToken = (text: string, path: string) => new RegExp(`${path}\\?token=([\\w-]+)`).exec(text)![1]!;
const login = (email: string, password: string) => post('/v1/auth/login', { email, password });
async function mailArrives(count: number) {
  for (let i = 0; i < 100 && env.mailer.sent.length < count; i++) await new Promise((r) => setTimeout(r, 20));
  expect(env.mailer.sent.length).toBe(count);
}

async function invited(role: 'agent' | 'manager' | 'admin', email: string) {
  const res = await post('/v1/users', { name: 'Convidado', email, role: role === 'admin' ? 'manager' : role }, env.admin.auth);
  expect(res.statusCode).toBe(201);
  const token = linkToken(env.mailer.sent.at(-1)!.text, '/accept-invite');
  const acc = await post('/v1/auth/invites/accept', { token, password: 'Senha-Do-Convite-1!' });
  expect(acc.statusCode).toBe(200);
  if (role === 'admin') await env.db.update(users).set({ role: 'admin' }).where(eq(users.id, res.json().id));
  return { id: res.json().id as string, email, password: 'Senha-Do-Convite-1!' };
}

describe('invites', () => {
  it('invite by e-mail: info, accept (logs in), single use; resend invalidates the old link', async () => {
    const res = await post('/v1/users', { name: 'Ana', email: 'ana@clinic.test', role: 'agent', password: 'Qualquer-Senha-1!' }, env.admin.auth);
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ invitationPending: true, inviteSent: true });
    const first = linkToken(env.mailer.sent.at(-1)!.text, '/accept-invite');
    // the password in the body is ignored: no login until the invite is accepted
    expect((await login('ana@clinic.test', 'Qualquer-Senha-1!')).statusCode).toBe(401);

    expect((await post(`/v1/users/${res.json().id}/invite`, {}, env.admin.auth)).json()).toEqual({ inviteSent: true });
    const second = linkToken(env.mailer.sent.at(-1)!.text, '/accept-invite');
    expect((await get(`/v1/auth/invites/${first}`)).json().error.code).toBe('TOKEN_INVALID');
    expect((await get(`/v1/auth/invites/${second}`)).json()).toMatchObject({ email: 'ana@clinic.test', name: 'Ana', role: 'agent', tenantName: expect.any(String) });

    expect((await post('/v1/auth/invites/accept', { token: second, password: 'fraca' })).json().error).toMatchObject({ code: 'UNPROCESSABLE' });
    const acc = await post('/v1/auth/invites/accept', { token: second, password: 'Clinica-Forte-2026!', name: 'Ana Souza' });
    expect(acc.statusCode).toBe(200);
    expect(acc.json().user).toMatchObject({ kind: 'user', name: 'Ana Souza', invitationPending: false, twoFactorEnabled: false });
    expect((await get('/v1/auth/me', bearer(acc.json().accessToken))).statusCode).toBe(200);
    expect((await post('/v1/auth/invites/accept', { token: second, password: 'Outra-Senha-2026!' })).statusCode).toBe(400);
    expect((await login('ana@clinic.test', 'Clinica-Forte-2026!')).statusCode).toBe(200);
    expect((await post(`/v1/users/${res.json().id}/invite`, {}, env.admin.auth)).statusCode).toBe(409);
    // only the hash is stored
    const rows = await env.db.select().from(authTokens).where(eq(authTokens.userId, res.json().id));
    expect(JSON.stringify(rows)).not.toContain(second);
  });
});

describe('forgot / reset password', () => {
  it('202 for any e-mail; the link works once, 30 min; old sessions are revoked', async () => {
    const u = await invited('agent', 'reset@clinic.test');
    const oldSession = (await login(u.email, u.password)).json().accessToken;
    const before = env.mailer.sent.length;

    const unknown = await post('/v1/auth/password/forgot', { email: 'ninguem@clinic.test' });
    expect(unknown.statusCode).toBe(202);
    expect(unknown.json()).toEqual({ status: 'sent' });
    await new Promise((r) => setTimeout(r, 200));
    expect(env.mailer.sent.length).toBe(before);

    const known = await post('/v1/auth/password/forgot', { email: 'RESET@clinic.test' });
    expect(known.json()).toEqual(unknown.json());
    await mailArrives(before + 1); // everything happens in the background
    const token = linkToken(env.mailer.sent.at(-1)!.text, '/reset-password');

    expect((await post('/v1/auth/password/reset', { token, newPassword: 'curta' })).json().error).toMatchObject({ code: 'UNPROCESSABLE', details: expect.any(Array) });
    expect((await post('/v1/auth/password/reset', { token: 'x'.repeat(43), newPassword: 'Clinica-Nova-2026!' })).json().error.code).toBe('TOKEN_INVALID');
    // same second as the token issue: wait so the old session's iat is strictly before the cutoff
    await new Promise((r) => setTimeout(r, 1100));
    expect((await post('/v1/auth/password/reset', { token, newPassword: 'Clinica-Nova-2026!' })).statusCode).toBe(204);
    expect((await post('/v1/auth/password/reset', { token, newPassword: 'Clinica-Nova-2027!' })).statusCode).toBe(400);

    expect((await get('/v1/auth/me', bearer(oldSession))).statusCode).toBe(401);
    expect((await login(u.email, u.password)).statusCode).toBe(401);
    const fresh = await login(u.email, 'Clinica-Nova-2026!');
    expect(fresh.statusCode).toBe(200);
    expect((await get('/v1/auth/me', bearer(fresh.json().accessToken))).statusCode).toBe(200);
  });

  it('an expired link is refused', async () => {
    const u = await invited('agent', 'expira@clinic.test');
    const n = env.mailer.sent.length;
    await post('/v1/auth/password/forgot', { email: u.email });
    await mailArrives(n + 1);
    const token = linkToken(env.mailer.sent.at(-1)!.text, '/reset-password');
    await env.db.update(authTokens).set({ createdAt: new Date(Date.now() - 3_600_000), expiresAt: new Date(Date.now() - 60_000) }).where(eq(authTokens.userId, u.id));
    expect((await post('/v1/auth/password/reset', { token, newPassword: 'Senha-Nova-Expira-1!' })).json().error.code).toBe('TOKEN_INVALID');
  });
});

describe('optional 2FA for masters', () => {
  it('setup → enable → login asks the code → no reuse → disable', async () => {
    const m = await invited('admin', 'master2fa@clinic.test');
    const session = (await login(m.email, m.password)).json().accessToken;
    const agent = await env.user('agent');
    expect((await post('/v1/auth/2fa/setup', {}, agent.auth)).statusCode).toBe(403);

    const setup = await post('/v1/auth/2fa/setup', {}, bearer(session));
    expect(setup.json()).toMatchObject({ otpauthUrl: expect.stringContaining('otpauth://totp/'), secret: expect.any(String) });
    const secret = setup.json().secret as string;
    expect((await post('/v1/auth/2fa/enable', { code: '000000' }, bearer(session))).statusCode).toBe(401);
    expect((await post('/v1/auth/2fa/enable', { code: totpCode(secret) }, bearer(session))).statusCode).toBe(204);
    expect((await get('/v1/auth/me', bearer(session))).json().twoFactorEnabled).toBe(true);
    const [row] = await env.db.select().from(users).where(eq(users.id, m.id));
    expect(row!.totpSecret).not.toContain(secret);

    const l = await login(m.email, m.password);
    expect(l.json()).toEqual({ totpRequired: true, challengeToken: expect.any(String) });
    expect((await get('/v1/auth/me', bearer(l.json().challengeToken))).statusCode).toBe(401);
    // the code used to enable cannot be used again
    expect((await post('/v1/auth/totp', { challengeToken: l.json().challengeToken, code: totpCode(secret) })).statusCode).toBe(401);
    const next = totpCode(secret, Date.now() + 30_000);
    const ok = await post('/v1/auth/totp', { challengeToken: l.json().challengeToken, code: next });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().user).toMatchObject({ kind: 'user', role: 'admin', twoFactorEnabled: true });

    // next 30 s step (the last two steps were used above)
    await env.db.update(users).set({ totpLastStep: null }).where(eq(users.id, m.id));
    expect((await post('/v1/auth/2fa/disable', { password: 'errada', code: totpCode(secret) }, bearer(session))).statusCode).toBe(401);
    expect((await post('/v1/auth/2fa/disable', { password: m.password, code: totpCode(secret) }, bearer(session))).statusCode).toBe(204);
    expect((await login(m.email, m.password)).json()).toMatchObject({ accessToken: expect.any(String) });
  });
});

describe('security headers and logs', () => {
  it('CSP, nosniff, frame denial on API responses (HSTS only in production)', async () => {
    const res = await get('/health');
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['strict-transport-security']).toBeUndefined();
  });
  it('capability tokens never reach the log path', () => {
    expect(maskPathTokens('/v1/auth/invites/abcDEF123_-xyz')).toBe('/v1/auth/invites/[token]');
    expect(maskPathTokens('/v1/public/anamnesis/1b2c')).toBe('/v1/public/anamnesis/[token]');
    expect(maskPathTokens('/v1/contacts/1')).toBe('/v1/contacts/1');
  });
});
