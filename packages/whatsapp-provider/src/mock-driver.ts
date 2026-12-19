/** In-memory driver for tests: never touches the network or a real number. */
import type { BrowserIdentity, ConnectionUpdate, DriverEvents, DriverSocket, OpenOptions, WaMessageKey, WhatsAppDriver } from './types.js';

export interface MockCall {
  instanceId: string;
  op: 'sendText' | 'presence' | 'read' | 'pairingCode' | 'end' | 'logout';
  args: unknown[];
  at: number;
}

export class MockDriver implements WhatsAppDriver {
  readonly calls: MockCall[] = [];
  readonly opened: OpenOptions[] = [];
  private readonly events = new Map<string, DriverEvents>();
  private seq = 0;
  /** Make the next sendText fail. */
  failNextSend = false;
  /** Called on open; default emits 'open' right away. */
  onOpen: (opts: OpenOptions) => void = (o) => queueMicrotask(() => o.events.onConnection({ state: 'open', ownPhone: '+5511900000000' }));

  newBrowserIdentity(): BrowserIdentity {
    return ['Ubuntu', 'Chrome', '22.04.4'];
  }

  async open(opts: OpenOptions): Promise<DriverSocket> {
    this.opened.push(opts);
    // Like the real driver: fresh creds are persisted right away.
    if ((await opts.auth.readCreds()) === null) await opts.auth.writeCreds(JSON.stringify({ mock: true, noiseKey: 'secret' }));
    this.events.set(opts.instanceId, opts.events);
    const rec = (op: MockCall['op'], ...args: unknown[]) => this.calls.push({ instanceId: opts.instanceId, op, args, at: Date.now() });
    const sock: DriverSocket = {
      sendText: async (toJid: string, text: string) => {
        rec('sendText', toJid, text);
        if (this.failNextSend) {
          this.failNextSend = false;
          throw new Error('mock send failure');
        }
        return { waMessageId: `MOCK${++this.seq}` };
      },
      sendPresence: async (type: string, toJid?: string) => void rec('presence', type, toJid),
      readMessages: async (keys: WaMessageKey[]) => void rec('read', keys),
      requestPairingCode: async (digits: string) => (rec('pairingCode', digits), 'ABCD-1234'),
      end: async () => void rec('end'),
      logout: async () => void rec('logout'),
    };
    this.onOpen(opts);
    return sock;
  }

  /** Simulate a connection event for an instance. */
  emit(instanceId: string, update: ConnectionUpdate): void {
    this.events.get(instanceId)?.onConnection(update);
  }

  /** Simulate incoming raw messages. */
  receive(instanceId: string, messages: unknown[]): void {
    this.events.get(instanceId)?.onMessages(messages);
  }
}
