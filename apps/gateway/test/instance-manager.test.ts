import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, instanceHealthEvents, whatsappInstances, whatsappSessions } from '@crm/db';
import { createSeededTestDb, type TestDb } from '@crm/db/testing';
import { createLogger, loadEncryptionKeys } from '@crm/shared';
import { MockDriver, type NormalizedInbound } from '@crm/whatsapp-provider';
import type { InternalApi } from '../src/api-client.js';
import { InstanceManager, MAX_RECONNECTS, backoffMs } from '../src/instance-manager.js';

let t: TestDb & { seed: { tenantId: string } };
const keys = loadEncryptionKeys({ INTEGRATIONS_ENCRYPTION_KEY: randomBytes(32).toString('base64') });
const tick = () => new Promise((r) => setTimeout(r, 20));

let driver: MockDriver;
let timers: { ms: number; fn: () => void }[];
let published: { status: string; qr?: string }[];
let inbound: NormalizedInbound[];
let connected: string[];
let manager: InstanceManager;

beforeAll(async () => {
  t = (await createSeededTestDb()) as never;
}, 60_000);
afterAll(() => t.close());

beforeEach(() => {
  driver = new MockDriver();
  timers = [];
  published = [];
  inbound = [];
  connected = [];
  const api: InternalApi = {
    postInbound: async () => ({ messageId: 'x', conversationId: 'y', created: true, optedOut: false }),
    patchDelivery: async () => {},
    instanceUpdated: async (_t, p) => void published.push(p),
  };
  manager = new InstanceManager({
    db: t.db,
    driver,
    sessionKeys: keys,
    api,
    log: createLogger('test', { level: 'silent' }),
    onInbound: async (_tenant, n) => void inbound.push(n),
    onConnected: (id) => void connected.push(id),
    setTimer: (fn, ms) => void timers.push({ fn, ms }),
  });
});

async function newInstance() {
  const [i] = await t.db.insert(whatsappInstances).values({ tenantId: t.seed.tenantId, label: 'Recepção' }).returning();
  return i!.id;
}
const statusOf = async (id: string) => (await t.db.select().from(whatsappInstances).where(eq(whatsappInstances.id, id)))[0]!;

describe('pairing (manual only, QR never in a loop)', () => {
  it('QR: returns the first QR, fixes the device identity, stores an encrypted session', async () => {
    const id = await newInstance();
    driver.onOpen = (o) => queueMicrotask(() => o.events.onConnection({ state: 'connecting', qr: 'QR-1' }));
    const p = await manager.requestPairing(id, 'qr');
    expect(p).toMatchObject({ method: 'qr', qr: 'QR-1' });
    const inst = await statusOf(id);
    expect(inst.status).toBe('PAIRING');
    expect(inst.deviceIdentity?.browser).toEqual(['Ubuntu', 'Chrome', '22.04.4']);
    expect(published.at(-1)).toMatchObject({ status: 'PAIRING', qr: 'QR-1' });
    const [s] = await t.db.select().from(whatsappSessions).where(eq(whatsappSessions.instanceId, id));
    expect(s!.encryptedCreds).toMatch(/^v1\./);
    expect(s!.encryptedCreds).not.toContain('noiseKey');

    // QR expired without a scan: stop, do not generate another one.
    driver.emit(id, { state: 'connecting', qr: 'QR-2' });
    await tick();
    expect((await statusOf(id)).status).toBe('DISCONNECTED');
    expect(driver.calls.some((c) => c.op === 'end')).toBe(true);
    expect(published.some((x) => x.qr === 'QR-2')).toBe(false);
  });

  it('code: asks WhatsApp for a pairing code for the given phone', async () => {
    const id = await newInstance();
    driver.onOpen = (o) => queueMicrotask(() => o.events.onConnection({ state: 'connecting', qr: 'QR' }));
    const p = await manager.requestPairing(id, 'code', '+5511987654321');
    expect(p).toMatchObject({ method: 'code', code: 'ABCD-1234' });
    expect(driver.calls.find((c) => c.op === 'pairingCode')!.args).toEqual(['5511987654321']);
  });

  it('a connected instance cannot be paired again', async () => {
    const id = await newInstance();
    await t.db.update(whatsappInstances).set({ status: 'CONNECTED' }).where(eq(whatsappInstances.id, id));
    await expect(manager.requestPairing(id, 'qr')).rejects.toThrow(/CONNECTED/);
  });
});

async function pairedAndOpen() {
  const id = await newInstance();
  driver.onOpen = (o) => queueMicrotask(() => o.events.onConnection({ state: 'connecting', qr: 'QR' }));
  await manager.requestPairing(id, 'qr');
  driver.emit(id, { state: 'open', ownPhone: '+5511900000000' });
  await tick();
  driver.onOpen = (o) => queueMicrotask(() => o.events.onConnection({ state: 'open', ownPhone: '+5511900000000' }));
  return id;
}

describe('connection lifecycle (3.4 / 3.6)', () => {
  it('open → CONNECTED with phone and connected_since; outbound worker started', async () => {
    const id = await pairedAndOpen();
    const inst = await statusOf(id);
    expect(inst.status).toBe('CONNECTED');
    expect(inst.phone).toBe('+5511900000000');
    expect(inst.connectedSince).toBeInstanceOf(Date);
    expect(connected).toContain(id);
    await t.db.update(whatsappInstances).set({ phone: null }).where(eq(whatsappInstances.id, id));
  });

  it('transient drops reconnect with exponential backoff, then PAUSED after 10 tries', async () => {
    const id = await pairedAndOpen();
    await t.db.update(whatsappInstances).set({ phone: null }).where(eq(whatsappInstances.id, id));
    driver.onOpen = () => {}; // reconnects never succeed
    for (let n = 1; n <= MAX_RECONNECTS; n++) {
      driver.emit(id, { state: 'close', close: { kind: 'transient', code: 408 } });
      await tick();
      expect(timers.at(-1)!.ms).toBe(backoffMs(n));
      timers.at(-1)!.fn();
      await tick();
    }
    expect(backoffMs(1)).toBe(1000);
    expect(backoffMs(10)).toBe(300_000);
    driver.emit(id, { state: 'close', close: { kind: 'transient', code: 408 } });
    await tick();
    expect((await statusOf(id)).status).toBe('PAUSED');
    expect(timers).toHaveLength(MAX_RECONNECTS);
  });

  it('logged out → BLOCKED_OR_LOGGED_OUT, session deleted, alert, no reconnect', async () => {
    const id = await pairedAndOpen();
    await t.db.update(whatsappInstances).set({ phone: null }).where(eq(whatsappInstances.id, id));
    driver.emit(id, { state: 'close', close: { kind: 'logged_out', code: 401 } });
    await tick();
    expect((await statusOf(id)).status).toBe('BLOCKED_OR_LOGGED_OUT');
    expect(await t.db.select().from(whatsappSessions).where(eq(whatsappSessions.instanceId, id))).toEqual([]);
    const ev = await t.db.select().from(instanceHealthEvents).where(eq(instanceHealthEvents.instanceId, id));
    expect(ev.map((e) => [e.signal, e.actionTaken])).toEqual([['auth_error', 'pause_instance']]);
    expect(timers).toEqual([]);
    await expect(manager.resume(id)).rejects.toThrow(/paired again/);
  });

  it('unexpected disconnect (e.g. session replaced) → PAUSED + alert, no automatic reconnect', async () => {
    const id = await pairedAndOpen();
    await t.db.update(whatsappInstances).set({ phone: null }).where(eq(whatsappInstances.id, id));
    driver.emit(id, { state: 'close', close: { kind: 'unexpected', code: 440 } });
    await tick();
    expect((await statusOf(id)).status).toBe('PAUSED');
    expect(timers).toEqual([]);
    await expect(manager.connect(id)).rejects.toThrow(/PAUSED/);
  });

  it('inbound: normalized messages go on, groups and own messages are dropped', async () => {
    const id = await pairedAndOpen();
    await t.db.update(whatsappInstances).set({ phone: null }).where(eq(whatsappInstances.id, id));
    driver.receive(id, [
      { key: { id: 'A', remoteJid: '5511987654321@s.whatsapp.net' }, messageTimestamp: 1766000000, message: { conversation: 'oi' } },
      { key: { id: 'B', remoteJid: '1203@g.us' }, message: { conversation: 'grupo' } },
      { key: { id: 'C', remoteJid: '5511987654321@s.whatsapp.net', fromMe: true }, message: { conversation: 'eu' } },
    ]);
    await tick();
    expect(inbound.map((n) => n.message.messageId)).toEqual(['A']);
    expect(manager.lastInbound(id, '5511987654321@s.whatsapp.net')?.key.id).toBe('A');
  });
});
