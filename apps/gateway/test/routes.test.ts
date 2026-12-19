import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tenants, whatsappInstances } from '@crm/db';
import { createSeededTestDb, type TestDb } from '@crm/db/testing';
import { buildServer } from '../src/routes.js';

const TOKEN = 'x'.repeat(40);
let t: TestDb & { seed: { tenantId: string } };
let otherTenant: string;
const enqueued: unknown[] = [];
const paired: unknown[] = [];

beforeAll(async () => {
  t = (await createSeededTestDb()) as never;
  const [b] = await t.db.insert(tenants).values({ name: 'B', slug: 'b' }).returning();
  otherTenant = b!.id;
}, 60_000);
afterAll(() => t.close());

const app = () =>
  buildServer({
    db: t.db,
    token: TOKEN,
    manager: {
      requestPairing: async (...a) => (paired.push(a), { method: 'qr', qr: 'QR', expiresAt: new Date().toISOString() }),
      pause: async () => {},
      resume: async () => {},
      getStatus: async () => 'DISCONNECTED',
    },
    provider: { enqueueText: async (m) => (enqueued.push(m), { jobId: 'j1' }) },
  });
const auth = { authorization: `Bearer ${TOKEN}` };

describe('gateway routes (5.3)', () => {
  it('requires the gateway token', async () => {
    const a = app();
    expect((await a.inject({ method: 'GET', url: '/instances/x/status' })).statusCode).toBe(401);
    expect((await a.inject({ method: 'GET', url: '/instances/x/status', headers: { authorization: 'Bearer wrong' } })).statusCode).toBe(401);
  });

  it('create, pair, status; another tenant cannot touch the instance', async () => {
    const a = app();
    const created = await a.inject({ method: 'POST', url: '/instances', headers: auth, payload: { tenantId: t.seed.tenantId, label: 'Recepção' } });
    expect(created.statusCode).toBe(201);
    const { id } = created.json() as { id: string };
    const pair = await a.inject({ method: 'POST', url: `/instances/${id}/pair`, headers: auth, payload: { tenantId: t.seed.tenantId, method: 'qr' } });
    expect(pair.json()).toMatchObject({ method: 'qr', qr: 'QR' });
    expect(
      (await a.inject({ method: 'POST', url: `/instances/${id}/pair`, headers: auth, payload: { tenantId: otherTenant, method: 'qr' } })).statusCode,
    ).toBe(404);
    expect((await a.inject({ method: 'GET', url: `/instances/${id}/status?tenantId=${t.seed.tenantId}`, headers: auth })).json()).toEqual({
      id,
      status: 'DISCONNECTED',
    });
    expect((await a.inject({ method: 'POST', url: `/instances/${id}/pause`, headers: auth, payload: { tenantId: otherTenant } })).statusCode).toBe(404);
  });

  it('POST /messages validates and only enqueues (never sends)', async () => {
    const a = app();
    const [inst] = await t.db.insert(whatsappInstances).values({ tenantId: t.seed.tenantId }).returning();
    const msg = { tenantId: t.seed.tenantId, instanceId: inst!.id, toPhone: '+5511987654321', text: 'oi', author: 'human' };
    const ok = await a.inject({ method: 'POST', url: '/messages', headers: auth, payload: msg });
    expect(ok.statusCode).toBe(202);
    expect(enqueued).toHaveLength(1);
    expect((await a.inject({ method: 'POST', url: '/messages', headers: auth, payload: { ...msg, toPhone: '11987654321' } })).statusCode).toBe(400);
    expect((await a.inject({ method: 'POST', url: '/messages', headers: auth, payload: { ...msg, tenantId: otherTenant } })).statusCode).toBe(404);
  });
});
