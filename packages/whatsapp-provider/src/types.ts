/**
 * WhatsApp provider contracts (AGENTS.md 5.1). `WhatsAppProvider` is what the
 * rest of the system sees; `WhatsAppDriver` is the low-level socket the gateway
 * drives (Baileys in production, `MockDriver` in tests). Nothing outside
 * apps/gateway may use a driver: sending only goes through the OutboundQueue.
 */
import type { InboundMessage, InstanceStatus, OutboundMedia, OutboundText, PairingPayload } from '@crm/shared';

export type { InboundMessage, InstanceStatus, OutboundMedia, OutboundText, PairingPayload };

export interface WhatsAppProvider {
  connect(instanceId: string): Promise<void>;
  disconnect(instanceId: string): Promise<void>;
  getStatus(instanceId: string): Promise<InstanceStatus>;
  requestPairing(instanceId: string, method: 'qr' | 'code', phone?: string): Promise<PairingPayload>;
  /** Never sends now: puts the message in the OutboundQueue (section 3). */
  enqueueText(msg: OutboundText): Promise<{ jobId: string }>;
  enqueueMedia(msg: OutboundMedia): Promise<{ jobId: string }>;
  onMessage(handler: (msg: InboundMessage) => Promise<void>): void;
}

/** Baileys `browser` tuple, fixed per instance after pairing (section 3.4). */
export type BrowserIdentity = [string, string, string];

/** Message key needed to mark an inbound message as read. */
export interface WaMessageKey {
  remoteJid: string;
  id: string;
  fromMe?: boolean;
  participant?: string;
}

/** Why a connection closed, already classified for the reconnect policy. */
export type CloseKind =
  /** Network drop or restart request: reconnect with backoff. */
  | 'transient'
  /** Logged out / 401 / 403: never reconnect; BLOCKED_OR_LOGGED_OUT. */
  | 'logged_out'
  /** Session replaced, bad session or other unexpected error: PAUSED, no auto reconnect (3.6). */
  | 'unexpected'
  /** We closed it. */
  | 'local';

export interface ConnectionUpdate {
  state: 'connecting' | 'open' | 'close';
  /** QR string while pairing by QR. */
  qr?: string;
  close?: { kind: CloseKind; code?: number; reason?: string };
  /** Own number (E.164) once open. */
  ownPhone?: string;
}

export interface DriverEvents {
  onConnection(update: ConnectionUpdate): void;
  /** Raw incoming messages (`messages.upsert` type `notify`); normalize with `normalizeInbound`. */
  onMessages(messages: unknown[]): void;
}

/**
 * Persistence for the Signal auth state, values already serialized as JSON
 * strings. The gateway implementation encrypts them in Postgres.
 */
export interface AuthKV {
  readCreds(): Promise<string | null>;
  writeCreds(json: string): Promise<void>;
  /** Keys are "<type>:<id>". */
  readKeys(keys: string[]): Promise<Record<string, string | undefined>>;
  /** `null` deletes. */
  writeKeys(entries: Record<string, string | null>): Promise<void>;
}

export interface OpenOptions {
  instanceId: string;
  auth: AuthKV;
  browser: BrowserIdentity;
  events: DriverEvents;
}

export interface DriverSocket {
  sendText(toJid: string, text: string): Promise<{ waMessageId: string }>;
  sendPresence(type: 'composing' | 'paused' | 'available', toJid?: string): Promise<void>;
  readMessages(keys: WaMessageKey[]): Promise<void>;
  /** Phone digits only (country code included). Only for an unpaired socket. */
  requestPairingCode(phoneDigits: string): Promise<string>;
  /** Close without logging out. */
  end(): Promise<void>;
  /** Unlink the device. */
  logout(): Promise<void>;
}

export interface WhatsAppDriver {
  open(opts: OpenOptions): Promise<DriverSocket>;
  /** A fresh browser identity for a new instance (saved and reused forever). */
  newBrowserIdentity(): BrowserIdentity;
}
