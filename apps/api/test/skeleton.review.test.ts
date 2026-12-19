/**
 * Review tests (Lince) for the apps/api skeleton (commit cc81cbd).
 * `it.fails` marks a finding that is still open: it passes while the bug exists.
 * When the fix lands, the test starts failing → turn `it.fails` into `it`.
 */
import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { io as ioClient } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, LOG_REDACT_PATHS, type App } from '../src/app.js';
import type { Db } from '../src/db.js';
import { AppError } from '../src/errors.js';
import { createMemoryPublisher } from '../src/lib/queue.js';
import { safeEqual } from '../src/plugins/auth.js';
import { TEST_INTERNAL_TOKEN, TEST_JWT_SECRET, testConfig } from './helpers/config.js';

const TENANT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TENANT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const USER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const b64url = (v: string | Buffer) => Buffer.from(v).toString('base64url');
function hsToken(payload: Record<string, unknown>, alg = 'HS256', secret = TEST_JWT_SECRET): string {
  const head = b64url(JSON.stringify({ alg, typ: 'JWT' }));
  const body = b64url(JSON.stringify(payload));
  const hashAlg = { HS256: 'sha256', HS384: 'sha384', HS512: 'sha512' }[alg] ?? 'sha256';
  const sig = createHmac(hashAlg, secret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}
const now = () => Math.floor(Date.now() / 1000);

let app: App;
let url: string;

beforeAll(async () => {
  app = await buildApp({ config: testConfig(), db: {} as Db,
    userLookup: async (u) => u, publisher: createMemoryPublisher() });
  app.get('/r/me', { preHandler: app.authenticate }, async (req) => ({ user: req.user }));
  app.get('/r/internal', { preHandler: app.requireInternal }, async () => ({ ok: true }));
  app.get('/r/app-500', async () => {
    throw new AppError('INTERNAL_ERROR', 'falha', { sql: 'select * from contacts where phone = $1' });
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
});
afterAll(() => app.close());

describe('JWT hardening', () => {
  it('rejects alg=none (unsigned) tokens', async () => {
    const t = `${b64url('{"alg":"none","typ":"JWT"}')}.${b64url(JSON.stringify({ sub: USER, tid: TENANT_A, role: 'admin' }))}.`;
    expect((await app.inject({ url: '/r/me', headers: { authorization: `Bearer ${t}` } })).statusCode).toBe(401);
  });

  it('rejects expired tokens', async () => {
    const t = hsToken({ sub: USER, tid: TENANT_A, role: 'admin', iat: now() - 100, exp: now() - 10 });
    expect((await app.inject({ url: '/r/me', headers: { authorization: `Bearer ${t}` } })).statusCode).toBe(401);
  });

  it('rejects tokens with an unknown role or missing tenant (HTTP)', async () => {
    for (const claims of [{ sub: USER, tid: TENANT_A, role: 'root' }, { sub: USER, role: 'admin' }]) {
      const t = hsToken({ ...claims, iat: now(), exp: now() + 60 });
      expect((await app.inject({ url: '/r/me', headers: { authorization: `Bearer ${t}` } })).statusCode).toBe(401);
    }
  });

  it('issued tokens carry an expiration', () => {
    const t = app.signAccessToken({ id: USER, tenantId: TENANT_A, role: 'agent' });
    const payload = JSON.parse(Buffer.from(t.split('.')[1] ?? '', 'base64url').toString()) as { exp?: number };
    expect(payload.exp).toBeTypeOf('number');
  });

  // Finding: algorithm not pinned. Same secret, so not exploitable, but the spec checklist asks for a fixed alg.
  it('accepts only HS256 (algorithm pinned)', async () => {
    const t = hsToken({ sub: USER, tid: TENANT_A, role: 'agent', iat: now(), exp: now() + 60 }, 'HS512');
    expect((await app.inject({ url: '/r/me', headers: { authorization: `Bearer ${t}` } })).statusCode).toBe(401);
  });
});

describe('internal token', () => {
  it('different-length / empty tokens are a clean 401, never 500', async () => {
    for (const token of ['x', TEST_INTERNAL_TOKEN + 'x', TEST_INTERNAL_TOKEN.slice(0, -1)]) {
      expect((await app.inject({ url: '/r/internal', headers: { 'x-internal-token': token } })).statusCode).toBe(401);
    }
    expect((await app.inject({ url: '/r/internal', headers: { authorization: 'Bearer ' } })).statusCode).toBe(401);
  });
  it('safeEqual is exact', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('', 'a')).toBe(false);
  });
});

describe('error responses', () => {
  // Finding: AppError details are sent to the client even on 5xx.
  it('5xx AppError does not leak details to the client', async () => {
    const res = await app.inject('/r/app-500');
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('select * from');
  });
});

describe('socket.io tenant isolation', () => {
  const connect = (token: string) =>
    new Promise<ReturnType<typeof ioClient>>((resolve, reject) => {
      const s = ioClient(url, { transports: ['websocket'], auth: { token }, reconnection: false });
      s.on('connect', () => resolve(s));
      s.on('connect_error', (e) => {
        s.close();
        reject(e);
      });
    });

  it('a client of tenant B never receives tenant A events; user room is private', async () => {
    const a = await connect(app.signAccessToken({ id: USER, tenantId: TENANT_A, role: 'agent' }));
    const b = await connect(app.signAccessToken({ id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', tenantId: TENANT_B, role: 'agent' }));
    const leaked: unknown[] = [];
    // instance.updated is relayed as is (DTO events are shaped by their schema).
    b.on('instance.updated', (p) => leaked.push(p));
    const got = new Promise((r) => a.on('instance.updated', r));
    app.realtime.emitToTenant(TENANT_A, 'instance.updated', { id: '0000000a-0000-4000-8000-00000000000a', status: 'CONNECTED' });
    app.realtime.emitToUser(USER, 'instance.updated', { id: '0000000b-0000-4000-8000-00000000000b', status: 'PAUSED' });
    expect(await got).toEqual({ id: '0000000a-0000-4000-8000-00000000000a', status: 'CONNECTED' });
    await new Promise((r) => setTimeout(r, 100));
    expect(leaked).toEqual([]);
    a.close();
    b.close();
  });

  it('rejects expired token on handshake', async () => {
    const t = hsToken({ sub: USER, tid: TENANT_A, role: 'agent', iat: now() - 100, exp: now() - 10 });
    await expect(connect(t)).rejects.toThrow('UNAUTHORIZED');
  });

  // Finding: realtime.ts:56 uses app.jwt.verify without the claim checks of formatUser (auth.ts:63).
  it('rejects a validly signed token without tid/role (would join room "tenant:undefined")', async () => {
    const t = hsToken({ sub: USER, iat: now(), exp: now() + 60 });
    await expect(connect(t)).rejects.toThrow('UNAUTHORIZED');
  });
});

describe('log redaction (LOG_REDACT_PATHS)', () => {
  async function logged(obj: Record<string, unknown>): Promise<string> {
    let out = '';
    const stream = new Writable({
      write(chunk, _enc, cb) {
        out += String(chunk);
        cb();
      },
    });
    const logApp = await buildApp({
      config: testConfig(),
      db: {} as Db,
    userLookup: async (u) => u, // no database in these tests
      publisher: createMemoryPublisher(),
      logger: { level: 'info', stream, redact: { paths: LOG_REDACT_PATHS, censor: '[redacted]' } },
    });
    logApp.log.info(obj, 'probe');
    await logApp.close();
    return out;
  }

  it('redacts first-level PII fields', async () => {
    const out = await logged({ contact: { phone: '+5511987654321', email: 'a@b.com' } });
    expect(out).not.toContain('5511987654321');
    expect(out).not.toContain('a@b.com');
  });

  // Finding: wildcard paths only cover one level; snake_case / inbound names not covered.
  it('redacts nested and snake_case PII (phone_e164, fromPhone, nested text)', async () => {
    const out = await logged({
      job: { data: { contact: { phone: '+5511911112222' } } },
      row: { phone_e164: '+5511933334444' },
      msg: { fromPhone: '+5511955556666' },
      payload: { message: { text: 'meu cpf é 123' } },
    });
    for (const s of ['5511911112222', '5511933334444', '5511955556666', 'meu cpf']) expect(out).not.toContain(s);
  });
});
