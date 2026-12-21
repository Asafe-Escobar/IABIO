import type { AddressInfo } from 'node:net';
import { io as ioClient } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildApp, type App } from '../src/app.js';
import type { Db } from '../src/db.js';
import { createMemoryPublisher } from '../src/lib/queue.js';
import { TEST_INTERNAL_TOKEN, testConfig } from './helpers/config.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';

let app: App;
let dbUp = true;

beforeAll(async () => {
  app = await buildApp({
    config: testConfig(),
    db: {} as Db,
    userLookup: async (u) => u, // skeleton routes below never touch the db
    publisher: createMemoryPublisher(),
    healthChecks: { db: async () => dbUp },
  });
  app.get('/t/agent', { preHandler: app.authenticate }, async (req) => ({ user: req.user }));
  app.get('/t/admin', { preHandler: app.requireRole('admin') }, async () => ({ ok: true }));
  app.get('/t/internal', { preHandler: app.requireInternal }, async () => ({ ok: true }));
  app.post('/t/validate', { schema: { body: z.object({ n: z.number().int() }) } }, async () => ({ ok: true }));
  app.get('/t/boom', async () => {
    throw new Error('secret internal detail');
  });
  await app.ready();
});
afterAll(() => app.close());

// One user per role: the auth cache is keyed by user, as roles come from the database.
const USERS = { agent: USER, manager: '33333333-3333-4333-8333-333333333333', admin: '44444444-4444-4444-8444-444444444444' } as const;
const tokenFor = (role: 'admin' | 'manager' | 'agent') => app.signAccessToken({ id: USERS[role], tenantId: TENANT, role });

describe('health', () => {
  it('reports ok when all checks pass', async () => {
    const res = await app.inject('/health');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'ok', checks: { db: 'ok', redis: 'ok' } });
  });
  it('returns 503 when a dependency fails', async () => {
    dbUp = false;
    const res = await app.inject('/health');
    dbUp = true;
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ status: 'degraded', checks: { db: 'fail' } });
  });
  it('liveness is always ok', async () => {
    expect((await app.inject('/health/live')).json()).toEqual({ status: 'ok' });
  });
});

describe('errors', () => {
  it('404 uses the standard shape', async () => {
    const res = await app.inject('/nope?x=1');
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: { code: 'NOT_FOUND', requestId: expect.any(String) } });
  });
  it('validation errors are 400 VALIDATION_ERROR with issues', async () => {
    const res = await app.inject({ method: 'POST', url: '/t/validate', payload: { n: 'x' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
    expect(res.json().error.details.issues.length).toBeGreaterThan(0);
  });
  it('malformed JSON is a 400', async () => {
    const res = await app.inject({ method: 'POST', url: '/t/validate', headers: { 'content-type': 'application/json' }, payload: '{bad' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('BAD_REQUEST');
  });
  it('unexpected errors are a generic 500 without leaking details', async () => {
    const res = await app.inject('/t/boom');
    expect(res.statusCode).toBe(500);
    expect(res.json().error).toMatchObject({ code: 'INTERNAL_ERROR', message: 'Erro interno' });
    expect(res.body).not.toContain('secret internal detail');
  });
  it('echoes a sane x-request-id', async () => {
    const res = await app.inject({ url: '/nope', headers: { 'x-request-id': 'req-12345678' } });
    expect(res.json().error.requestId).toBe('req-12345678');
  });
});

describe('auth guards', () => {
  it('401 without token, with garbage, or with a token signed by another secret', async () => {
    expect((await app.inject('/t/agent')).statusCode).toBe(401);
    expect((await app.inject({ url: '/t/agent', headers: { authorization: 'Bearer garbage' } })).statusCode).toBe(401);
    const forged = (await buildForeignToken());
    expect((await app.inject({ url: '/t/agent', headers: { authorization: `Bearer ${forged}` } })).statusCode).toBe(401);
  });
  it('exposes the tenant from the token', async () => {
    const res = await app.inject({ url: '/t/agent', headers: { authorization: `Bearer ${tokenFor('agent')}` } });
    expect(res.statusCode).toBe(200);
    expect(res.json().user).toEqual({ id: USER, tenantId: TENANT, role: 'agent', issuedAt: expect.any(Number) });
  });
  it('RBAC: agent/manager get 403 on admin route, admin passes', async () => {
    for (const role of ['agent', 'manager'] as const) {
      const res = await app.inject({ url: '/t/admin', headers: { authorization: `Bearer ${tokenFor(role)}` } });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('FORBIDDEN');
    }
    expect((await app.inject({ url: '/t/admin', headers: { authorization: `Bearer ${tokenFor('admin')}` } })).statusCode).toBe(200);
  });
  it('internal token: bearer or x-internal-token; user JWT is not accepted', async () => {
    expect((await app.inject('/t/internal')).statusCode).toBe(401);
    expect((await app.inject({ url: '/t/internal', headers: { authorization: `Bearer ${tokenFor('admin')}` } })).statusCode).toBe(401);
    expect((await app.inject({ url: '/t/internal', headers: { authorization: `Bearer ${TEST_INTERNAL_TOKEN}` } })).statusCode).toBe(200);
    expect((await app.inject({ url: '/t/internal', headers: { 'x-internal-token': TEST_INTERNAL_TOKEN } })).statusCode).toBe(200);
  });
});

describe('openapi', () => {
  it('serves the generated spec', async () => {
    const res = await app.inject('/docs/json');
    expect(res.statusCode).toBe(200);
    expect(res.json().openapi).toBe('3.1.0');
    expect(res.json().paths['/health']).toBeDefined();
  });
});

describe('socket.io', () => {
  it('rejects without token and joins the tenant room with one', async () => {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as AddressInfo;
    const url = `http://127.0.0.1:${port}`;

    const bad = ioClient(url, { transports: ['websocket'], auth: { token: 'nope' }, reconnection: false });
    const err = await new Promise<Error>((resolve) => bad.on('connect_error', resolve));
    expect(err.message).toBe('UNAUTHORIZED');
    bad.close();

    const good = ioClient(url, { transports: ['websocket'], auth: { token: tokenFor('agent') }, reconnection: false });
    await new Promise<void>((resolve, reject) => {
      good.on('connect', resolve);
      good.on('connect_error', reject);
    });
    const received = new Promise<unknown>((resolve) => good.on('instance.updated', resolve));
    // other tenant must not receive it
    app.realtime.emitToTenant('99999999-9999-4999-8999-999999999999', 'instance.updated', { id: '0000000b-0000-4000-8000-00000000000b', status: 'PAUSED' });
    app.realtime.emitToTenant(TENANT, 'instance.updated', { ...{ id: '0000000a-0000-4000-8000-00000000000a', status: 'CONNECTED' }, proxyIp: '10.0.0.9' });
    expect(await received).toEqual({ id: '0000000a-0000-4000-8000-00000000000a', status: 'CONNECTED' }); // proxyIp stripped

    // DTO events carry exactly the REST DTO: internal columns (messages.raw) never reach the panel
    const msg = new Promise<Record<string, unknown>>((resolve) => good.on('message.created', resolve));
    const row = {
      id: '11111111-1111-4111-8111-111111111111',
      tenantId: TENANT,
      conversationId: '22222222-2222-4222-8222-222222222222',
      direction: 'inbound',
      author: 'lead',
      authorUserId: null,
      type: 'text',
      text: 'oi',
      mediaUrl: null,
      transcription: null,
      deliveryStatus: 'received',
      waMessageId: 'wa-1',
      raw: { secret: 'gateway payload' },
      createdAt: new Date('2026-01-02T03:04:05.000Z'),
      updatedAt: new Date(),
    };
    app.realtime.emitToTenant(TENANT, 'message.created', { invalid: true }); // dropped, not sent
    app.realtime.emitToTenant(TENANT, 'message.created', row);
    const got = await msg;
    expect(got).toMatchObject({ id: row.id, text: 'oi', createdAt: '2026-01-02T03:04:05.000Z' });
    expect(got).not.toHaveProperty('raw');
    expect(got).not.toHaveProperty('tenantId');
    good.close();

    // a socket is dropped when its token expires
    const shortLived = app.jwt.sign({ sub: USER, tid: TENANT, role: 'agent' }, { expiresIn: '2s' });
    const brief = ioClient(url, { transports: ['websocket'], auth: { token: shortLived }, reconnection: false });
    const reason = await new Promise<string>((resolve) => brief.on('disconnect', resolve));
    expect(reason).toBe('io server disconnect');
    brief.close();
  });
});

async function buildForeignToken() {
  const other = await buildApp({ config: testConfig({ JWT_SECRET: 'another-secret-another-secret-xx' }), db: {} as Db,
    userLookup: async (u) => u, publisher: createMemoryPublisher() });
  const t = other.signAccessToken({ id: USER, tenantId: TENANT, role: 'admin' });
  await other.close();
  return t;
}
