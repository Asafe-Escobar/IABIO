/**
 * InstanceManager (5.2, 3.4, 3.6): one socket per instance.
 * - transient close → reconnect with exponential backoff (1 s → 5 min, max 10 tries), then PAUSED
 * - logged out / 401 / 403 → BLOCKED_OR_LOGGED_OUT, session dropped, never reconnect
 * - any other unexpected close → PAUSED + alert, no automatic reconnect
 * - pairing only by an explicit call (admin route); a QR is shown once, never in a loop
 */
import { and, eq, instanceHealthEvents, whatsappInstances, whatsappSessions, type Database } from '@crm/db';
import type { EncryptionKey, HealthAction, HealthSignal, InstanceStatus, Logger, PairingPayload } from '@crm/shared';
import {
  normalizeInbound,
  type BrowserIdentity,
  type ConnectionUpdate,
  type DriverSocket,
  type NormalizedInbound,
  type WaMessageKey,
  type WhatsAppDriver,
} from '@crm/whatsapp-provider';
import type { InternalApi } from './api-client.js';
import { deleteSession, pgAuthKV } from './session-store.js';

export const BACKOFF_BASE_MS = 1_000;
export const BACKOFF_MAX_MS = 300_000;
export const MAX_RECONNECTS = 10;
const PAIRING_TIMEOUT_MS = 30_000;
const QR_TTL_MS = 20_000;
const CODE_TTL_MS = 60_000;

export const backoffMs = (attempt: number): number => Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (attempt - 1));

export interface InstanceManagerDeps {
  db: Database;
  driver: WhatsAppDriver;
  sessionKeys: EncryptionKey[];
  api: InternalApi;
  log: Logger;
  /** Inbound messages, already normalized (deliver to the API with retries). */
  onInbound(tenantId: string, msg: NormalizedInbound): Promise<void>;
  /** Instance reached CONNECTED (start its outbound worker). */
  onConnected?(instanceId: string): void;
  setTimer?: (fn: () => void, ms: number) => unknown;
}

interface Pairing {
  method: 'qr' | 'code';
  phoneDigits?: string;
  qrSeen: number;
  resolve(p: PairingPayload): void;
  reject(e: Error): void;
}

interface Entry {
  tenantId: string;
  socket?: DriverSocket;
  /** Resolves with the socket: events can arrive before open() returns. */
  ready?: Promise<DriverSocket>;
  attempts: number;
  pairing?: Pairing;
  /** Last inbound per reply JID: read receipt + minimum reply delay (3.3). */
  lastInbound: Map<string, { key: WaMessageKey; at: number }>;
}

export class InstanceManager {
  private readonly entries = new Map<string, Entry>();
  private readonly setTimer: (fn: () => void, ms: number) => unknown;

  constructor(private readonly deps: InstanceManagerDeps) {
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms).unref());
  }

  socket(instanceId: string): DriverSocket | undefined {
    return this.entries.get(instanceId)?.socket;
  }

  lastInbound(instanceId: string, jid: string) {
    return this.entries.get(instanceId)?.lastInbound.get(jid);
  }

  /** Reply JID for a phone (LID chats answer on the JID they wrote from). */
  replyJidFor(instanceId: string, phoneJid: string): string {
    const e = this.entries.get(instanceId);
    if (!e) return phoneJid;
    return e.lastInbound.has(phoneJid) ? phoneJid : ([...e.lastInbound.entries()].find(([, v]) => v.key.remoteJid === phoneJid)?.[0] ?? phoneJid);
  }

  private async load(instanceId: string) {
    const [inst] = await this.deps.db.select().from(whatsappInstances).where(eq(whatsappInstances.id, instanceId));
    if (!inst) throw new Error(`instance ${instanceId} not found`);
    return inst;
  }

  /** Reconnects instances that were CONNECTED when the gateway stopped. */
  async restoreAll(): Promise<void> {
    const rows = await this.deps.db.select({ id: whatsappInstances.id }).from(whatsappInstances).where(eq(whatsappInstances.status, 'CONNECTED'));
    for (const r of rows) await this.connect(r.id).catch((err) => this.deps.log.error({ err, instanceId: r.id }, 'restore failed'));
  }

  async connect(instanceId: string): Promise<void> {
    const inst = await this.load(instanceId);
    if (inst.status === 'BLOCKED_OR_LOGGED_OUT' || inst.status === 'PAUSED') throw new Error(`instance is ${inst.status}`);
    // Only reconnect an already paired instance; pairing is a separate, manual step.
    const [session] = await this.deps.db
      .select({ id: whatsappSessions.id })
      .from(whatsappSessions)
      .where(and(eq(whatsappSessions.tenantId, inst.tenantId), eq(whatsappSessions.instanceId, inst.id)));
    if (!session) throw new Error('instance is not paired');
    await this.open(inst.id, inst.tenantId, this.browserOf(inst.deviceIdentity));
  }

  private browserOf(identity: { browser?: BrowserIdentity } | null): BrowserIdentity {
    if (!identity?.browser) throw new Error('instance has no device identity');
    return identity.browser;
  }

  private async open(instanceId: string, tenantId: string, browser: BrowserIdentity, pairing?: Pairing): Promise<void> {
    const prev = this.entries.get(instanceId);
    const entry: Entry = { tenantId, attempts: prev?.attempts ?? 0, lastInbound: prev?.lastInbound ?? new Map(), ...(pairing ? { pairing } : {}) };
    this.entries.set(instanceId, entry);
    entry.ready = this.deps.driver.open({
      instanceId,
      browser,
      auth: pgAuthKV(this.deps.db, this.deps.sessionKeys, tenantId, instanceId),
      events: {
        onConnection: (u) => void this.handleConnection(instanceId, u).catch((err) => this.deps.log.error({ err, instanceId }, 'connection update failed')),
        onMessages: (raw) => void this.handleMessages(instanceId, raw),
      },
    });
    entry.socket = await entry.ready;
  }

  private async handleMessages(instanceId: string, raw: unknown[]): Promise<void> {
    const e = this.entries.get(instanceId);
    if (!e) return;
    for (const r of raw) {
      const n = normalizeInbound(instanceId, r);
      if (!n) continue;
      e.lastInbound.set(n.replyJid, { key: n.key, at: Date.now() });
      await this.deps.onInbound(e.tenantId, n).catch((err) => this.deps.log.error({ err, instanceId }, 'inbound enqueue failed'));
    }
  }

  private async handleConnection(instanceId: string, u: ConnectionUpdate): Promise<void> {
    const e = this.entries.get(instanceId);
    if (!e) return;
    if (u.qr && e.pairing) {
      const p = e.pairing;
      p.qrSeen += 1;
      if (p.qrSeen > 1) {
        // QR expired without a scan: stop, never loop (3.4).
        e.pairing = undefined;
        await (e.socket ?? (await e.ready))?.end();
        await this.setStatus(instanceId, 'DISCONNECTED');
        return;
      }
      if (p.method === 'qr') {
        await this.setStatus(instanceId, 'PAIRING', { qr: u.qr });
        p.resolve({ method: 'qr', qr: u.qr, expiresAt: new Date(Date.now() + QR_TTL_MS).toISOString() });
      } else {
        const sock = e.socket ?? (await e.ready!);
        const code = await sock.requestPairingCode(p.phoneDigits!);
        p.resolve({ method: 'code', code, expiresAt: new Date(Date.now() + CODE_TTL_MS).toISOString() });
      }
      return;
    }
    if (u.state === 'open') {
      e.attempts = 0;
      e.pairing = undefined;
      const inst = await this.load(instanceId);
      await this.deps.db
        .update(whatsappInstances)
        .set({ status: 'CONNECTED', ...(u.ownPhone ? { phone: u.ownPhone } : {}), connectedSince: inst.connectedSince ?? new Date(), updatedAt: new Date() })
        .where(eq(whatsappInstances.id, instanceId));
      await this.publish(instanceId);
      this.deps.onConnected?.(instanceId);
      return;
    }
    if (u.state !== 'close' || !u.close) return;
    e.socket = undefined;
    const kind = u.close.kind;
    if (e.pairing && kind !== 'transient') {
      e.pairing.reject(new Error(`pairing closed: ${u.close.code ?? kind}`));
      e.pairing = undefined;
      if (kind !== 'logged_out') return this.setStatus(instanceId, 'DISCONNECTED');
    }
    if (kind === 'local') return;
    if (kind === 'logged_out') {
      await deleteSession(this.deps.db, e.tenantId, instanceId);
      await this.health(instanceId, 'auth_error', 'pause_instance', { code: u.close.code });
      return this.setStatus(instanceId, 'BLOCKED_OR_LOGGED_OUT');
    }
    if (kind === 'unexpected') {
      await this.health(instanceId, 'unexpected_disconnect', 'pause_instance', { code: u.close.code });
      return this.setStatus(instanceId, 'PAUSED');
    }
    // transient
    e.attempts += 1;
    if (e.attempts > MAX_RECONNECTS) {
      await this.health(instanceId, 'unexpected_disconnect', 'pause_instance', { reason: 'max reconnect attempts', code: u.close.code });
      return this.setStatus(instanceId, 'PAUSED');
    }
    await this.setStatus(instanceId, 'DISCONNECTED');
    this.setTimer(() => {
      void this.connect(instanceId).catch((err) => this.deps.log.warn({ err, instanceId }, 'reconnect failed'));
    }, backoffMs(e.attempts));
  }

  /** Manual pairing (admin route only). Resolves with the QR or the pairing code. */
  async requestPairing(instanceId: string, method: 'qr' | 'code', phone?: string): Promise<PairingPayload> {
    const inst = await this.load(instanceId);
    if (inst.status === 'CONNECTED' || inst.status === 'PAIRING') throw new Error(`instance is ${inst.status}`);
    if (method === 'code' && !phone) throw new Error('phone is required for a pairing code');
    let browser = inst.deviceIdentity?.browser;
    if (!browser) {
      // Identity is created once and never changes after pairing (3.4).
      browser = this.deps.driver.newBrowserIdentity();
      await this.deps.db.update(whatsappInstances).set({ deviceIdentity: { browser } }).where(eq(whatsappInstances.id, instanceId));
    }
    if (inst.status === 'BLOCKED_OR_LOGGED_OUT') await deleteSession(this.deps.db, inst.tenantId, instanceId);
    await this.setStatus(instanceId, 'PAIRING');
    return new Promise<PairingPayload>((resolve, reject) => {
      const pairing: Pairing = { method, qrSeen: 0, resolve, reject, ...(phone ? { phoneDigits: phone.replace(/\D/g, '') } : {}) };
      // Not the injected timer: this one only matters if no QR/code ever arrives.
      setTimeout(() => reject(new Error('pairing timed out')), PAIRING_TIMEOUT_MS).unref();
      this.open(instanceId, inst.tenantId, browser, pairing).catch(reject);
    });
  }

  async pause(instanceId: string): Promise<void> {
    await this.entries.get(instanceId)?.socket?.end();
    await this.setStatus(instanceId, 'PAUSED');
  }

  /** PAUSED → reconnect. A logged-out/blocked number must be paired again instead. */
  async resume(instanceId: string): Promise<void> {
    const inst = await this.load(instanceId);
    if (inst.status === 'BLOCKED_OR_LOGGED_OUT') throw new Error('instance must be paired again');
    const e = this.entries.get(instanceId);
    if (e) e.attempts = 0;
    await this.setStatus(instanceId, 'DISCONNECTED');
    await this.connect(instanceId);
  }

  async disconnect(instanceId: string): Promise<void> {
    await this.entries.get(instanceId)?.socket?.end();
    await this.setStatus(instanceId, 'DISCONNECTED');
  }

  async getStatus(instanceId: string): Promise<InstanceStatus> {
    return (await this.load(instanceId)).status;
  }

  private async setStatus(instanceId: string, status: InstanceStatus, extra: { qr?: string } = {}): Promise<void> {
    await this.deps.db.update(whatsappInstances).set({ status, updatedAt: new Date() }).where(eq(whatsappInstances.id, instanceId));
    await this.publish(instanceId, extra);
  }

  private async publish(instanceId: string, extra: { qr?: string } = {}): Promise<void> {
    const inst = await this.load(instanceId);
    await this.deps.api
      .instanceUpdated(inst.tenantId, {
        id: inst.id,
        status: inst.status,
        ...(inst.label ? { label: inst.label } : {}),
        ...(inst.phone ? { phone: inst.phone } : {}),
        ...extra,
      })
      .catch((err) => this.deps.log.warn({ err, instanceId }, 'realtime publish failed'));
  }

  private async health(instanceId: string, signal: HealthSignal, actionTaken: HealthAction, details: Record<string, unknown>): Promise<void> {
    const e = this.entries.get(instanceId);
    if (!e) return;
    await this.deps.db.insert(instanceHealthEvents).values({ tenantId: e.tenantId, instanceId, signal, actionTaken, details });
    this.deps.log.warn({ instanceId, signal, actionTaken }, 'number guard alert');
  }
}

