import { describe, expect, it } from 'vitest';
import { DisconnectReason } from 'baileys';
import { classifyClose, createAuthState, jidToE164, normalizeInbound, type AuthKV } from '../src/index.js';

const base = (over: Record<string, unknown> = {}, message: Record<string, unknown> = { conversation: 'Oi, quero saber o preço' }) => ({
  key: { id: 'WAID1', remoteJid: '5511987654321@s.whatsapp.net', fromMe: false },
  messageTimestamp: 1766000000,
  message,
  ...over,
});

describe('normalizeInbound', () => {
  it('text from a phone JID', () => {
    const n = normalizeInbound('inst-1', base())!;
    expect(n.message).toMatchObject({ instanceId: 'inst-1', messageId: 'WAID1', fromPhone: '+5511987654321', type: 'text', text: 'Oi, quero saber o preço' });
    expect(n.message.timestamp).toBe(new Date(1766000000 * 1000).toISOString());
    expect(n.key).toEqual({ remoteJid: '5511987654321@s.whatsapp.net', id: 'WAID1', fromMe: false });
  });

  it('LID chat uses remoteJidAlt for the phone and replies to the LID', () => {
    const n = normalizeInbound('i', base({ key: { id: 'X', remoteJid: '123456789@lid', remoteJidAlt: '5511987654321@s.whatsapp.net' } }))!;
    expect(n.message.fromPhone).toBe('+5511987654321');
    expect(n.replyJid).toBe('123456789@lid');
    expect(normalizeInbound('i', base({ key: { id: 'X', remoteJid: '123456789@lid' } }))).toBeNull();
  });

  it('ignores own messages, groups, status, broadcast lists, newsletters and protocol messages', () => {
    expect(normalizeInbound('i', base({ key: { id: 'X', remoteJid: '5511987654321@s.whatsapp.net', fromMe: true } }))).toBeNull();
    for (const remoteJid of ['120363000000@g.us', 'status@broadcast', '12345@broadcast', '1203@newsletter']) {
      expect(normalizeInbound('i', base({ key: { id: 'X', remoteJid } })), remoteJid).toBeNull();
    }
    expect(normalizeInbound('i', base({}, { protocolMessage: { type: 0 } }))).toBeNull();
    expect(normalizeInbound('i', base({}, { reactionMessage: { text: '👍' } }))).toBeNull();
  });

  it('media types, captions, location and ad context (click-to-WhatsApp)', () => {
    expect(normalizeInbound('i', base({}, { imageMessage: { caption: 'foto' } }))!.message).toMatchObject({ type: 'image', text: 'foto' });
    expect(normalizeInbound('i', base({}, { audioMessage: {} }))!.message.type).toBe('audio');
    expect(normalizeInbound('i', base({}, { ephemeralMessage: { message: { conversation: 'efêmera' } } }))!.message.text).toBe('efêmera');
    expect(normalizeInbound('i', base({}, { locationMessage: { degreesLatitude: -25.4, degreesLongitude: -49.2 } }))!.message.type).toBe('location');
    const ad = normalizeInbound(
      'i',
      base({}, {
        extendedTextMessage: {
          text: 'Olá! Tenho interesse',
          contextInfo: { externalAdReply: { sourceId: '1200', sourceUrl: 'https://fb.me/x', ctwaClid: 'CLID', title: 'Promo', body: 'Agende' } },
        },
      }),
    )!;
    expect(ad.message.adContext).toEqual({ sourceId: '1200', sourceUrl: 'https://fb.me/x', ctwaClid: 'CLID', headline: 'Promo', body: 'Agende' });
    expect(normalizeInbound('i', base())!.message.adContext).toBeUndefined();
  });

  it('jidToE164', () => {
    expect(jidToE164('5511987654321:12@s.whatsapp.net')).toBe('+5511987654321');
    expect(jidToE164('abc@s.whatsapp.net')).toBeNull();
    expect(jidToE164('5511987654321@g.us')).toBeNull();
  });
});

describe('classifyClose', () => {
  it('maps Baileys reasons to the reconnect policy (3.4 / 3.6)', () => {
    expect(classifyClose(DisconnectReason.loggedOut)).toBe('logged_out');
    expect(classifyClose(DisconnectReason.forbidden)).toBe('logged_out');
    expect(classifyClose(DisconnectReason.connectionLost)).toBe('transient');
    expect(classifyClose(DisconnectReason.restartRequired)).toBe('transient');
    expect(classifyClose(DisconnectReason.connectionReplaced)).toBe('unexpected');
    expect(classifyClose(DisconnectReason.badSession)).toBe('unexpected');
    expect(classifyClose(undefined)).toBe('unexpected');
  });
});

describe('createAuthState', () => {
  it('persists creds and keys (Buffers survive the JSON round-trip)', async () => {
    const creds: { v: string | null } = { v: null };
    const keys = new Map<string, string>();
    const kv: AuthKV = {
      readCreds: async () => creds.v,
      writeCreds: async (j) => void (creds.v = j),
      readKeys: async (ks) => Object.fromEntries(ks.map((k) => [k, keys.get(k)])),
      writeKeys: async (e) => {
        for (const [k, v] of Object.entries(e)) v === null ? keys.delete(k) : keys.set(k, v);
      },
    };
    const a = await createAuthState(kv);
    await a.saveCreds();
    await a.state.keys.set({ session: { abc: new Uint8Array([1, 2, 3]) } });
    const b = await createAuthState(kv);
    expect(Buffer.from(b.state.creds.noiseKey.private).equals(Buffer.from(a.state.creds.noiseKey.private))).toBe(true);
    const got = await b.state.keys.get('session', ['abc', 'missing']);
    expect([...(got.abc as Uint8Array)]).toEqual([1, 2, 3]);
    expect(got.missing).toBeUndefined();
    await b.state.keys.set({ session: { abc: null } });
    expect(keys.size).toBe(0);
  });
});
