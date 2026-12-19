/**
 * Production driver on the official `baileys` package, pinned to an exact 7.x
 * version (3.5). One socket per open(); a closed socket is not reused: the
 * gateway decides whether to reconnect (backoff) or stop (3.4 / 3.6).
 */
import makeWASocket, { Browsers, DisconnectReason, jidNormalizedUser, type WASocket } from 'baileys';
import { createAuthState } from './auth-state.js';
import { jidToE164 } from './normalize.js';
import type { CloseKind, DriverSocket, OpenOptions, WhatsAppDriver } from './types.js';

export function classifyClose(code: number | undefined): CloseKind {
  switch (code) {
    case DisconnectReason.loggedOut:
    case DisconnectReason.forbidden:
      return 'logged_out';
    case DisconnectReason.connectionLost: // also timedOut (408)
    case DisconnectReason.connectionClosed:
    case DisconnectReason.restartRequired:
    case DisconnectReason.unavailableService:
      return 'transient';
    default:
      return 'unexpected'; // connectionReplaced, badSession, multideviceMismatch, unknown
  }
}

/** Minimal logger: Baileys logs can contain message content, keep them quiet. */
const silentLogger = {
  level: 'silent',
  child: () => silentLogger,
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
};

export class BaileysDriver implements WhatsAppDriver {
  newBrowserIdentity() {
    return Browsers.ubuntu('Chrome');
  }

  async open(opts: OpenOptions): Promise<DriverSocket> {
    const { state, saveCreds } = await createAuthState(opts.auth);
    let closedLocally = false;
    const sock: WASocket = makeWASocket({
      auth: state,
      browser: opts.browser,
      logger: silentLogger as never,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      // Groups, broadcasts and newsletters are never handled (3.1.5).
      shouldIgnoreJid: (jid) => !/@(s\.whatsapp\.net|lid)$/.test(jid),
    });
    sock.ev.on('creds.update', () => void saveCreds());
    sock.ev.on('connection.update', (u) => {
      if (u.qr) opts.events.onConnection({ state: 'connecting', qr: u.qr });
      if (u.connection === 'open') {
        const own = sock.user?.id ? jidToE164(jidNormalizedUser(sock.user.id)) : null;
        opts.events.onConnection({ state: 'open', ...(own ? { ownPhone: own } : {}) });
      } else if (u.connection === 'close') {
        const err = u.lastDisconnect?.error as { output?: { statusCode?: number }; message?: string } | undefined;
        const code = err?.output?.statusCode;
        opts.events.onConnection({
          state: 'close',
          close: { kind: closedLocally ? 'local' : classifyClose(code), ...(code ? { code } : {}), ...(err?.message ? { reason: err.message } : {}) },
        });
      }
    });
    sock.ev.on('messages.upsert', ({ messages, type }) => {
      if (type === 'notify') opts.events.onMessages(messages);
    });

    return {
      sendText: async (toJid, text) => {
        const sent = await sock.sendMessage(toJid, { text });
        if (!sent?.key.id) throw new Error('send returned no message id');
        return { waMessageId: sent.key.id };
      },
      sendPresence: (type, toJid) => sock.sendPresenceUpdate(type, toJid),
      readMessages: (keys) => sock.readMessages(keys),
      requestPairingCode: (digits) => sock.requestPairingCode(digits),
      end: async () => {
        closedLocally = true;
        sock.end(undefined);
      },
      logout: async () => {
        closedLocally = true;
        await sock.logout();
      },
    };
  }
}
