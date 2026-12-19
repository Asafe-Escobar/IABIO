/**
 * InboundNormalizer (5.2): Baileys `WAMessage` → `InboundMessage`. Ignores our own
 * messages, status broadcasts, groups, broadcast lists, newsletters and
 * protocol/reaction-only messages. Baileys 7 may address the chat by LID: the
 * phone comes from `remoteJidAlt` then.
 */
import { isE164, normalizePhone } from '@crm/shared';
import type { InboundMessage, WaMessageKey } from './types.js';

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface NormalizedInbound {
  message: InboundMessage;
  /** Key to mark it as read before answering (3.3.1). */
  key: WaMessageKey;
  /** JID to reply to. */
  replyJid: string;
}

const USER_SUFFIX = '@s.whatsapp.net';

/** "5511987654321@s.whatsapp.net" (or ":device") → "+5511987654321"; null if not a phone JID. */
export function jidToE164(jid: string | undefined | null): string | null {
  if (!jid || !jid.endsWith(USER_SUFFIX)) return null;
  const digits = jid.slice(0, -USER_SUFFIX.length).split(':')[0]!;
  if (!/^\d{8,15}$/.test(digits)) return null;
  const e164 = normalizePhone(`+${digits}`);
  return e164 && isE164(e164) ? e164 : null;
}

function unwrap(m: Any | undefined | null): Any | undefined {
  let msg = m ?? undefined;
  for (let i = 0; i < 5 && msg; i++) {
    const inner =
      msg.ephemeralMessage?.message ??
      msg.viewOnceMessage?.message ??
      msg.viewOnceMessageV2?.message ??
      msg.viewOnceMessageV2Extension?.message ??
      msg.documentWithCaptionMessage?.message ??
      msg.editedMessage?.message;
    if (!inner) break;
    msg = inner;
  }
  return msg;
}

function contextInfoOf(m: Any): Any | undefined {
  for (const k of ['extendedTextMessage', 'imageMessage', 'videoMessage', 'audioMessage', 'documentMessage', 'locationMessage']) {
    if (m[k]?.contextInfo) return m[k].contextInfo;
  }
  return m.messageContextInfo ?? undefined;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);

export function normalizeInbound(instanceId: string, raw: unknown): NormalizedInbound | null {
  const wa = raw as Any;
  const key = wa?.key as Any | undefined;
  if (!key?.id || key.fromMe) return null;
  const remoteJid: string | undefined = key.remoteJid;
  if (!remoteJid || remoteJid === 'status@broadcast' || !/@(s\.whatsapp\.net|lid)$/.test(remoteJid)) return null; // groups, broadcast, newsletter
  const phoneJid = remoteJid.endsWith(USER_SUFFIX) ? remoteJid : key.remoteJidAlt;
  const fromPhone = jidToE164(phoneJid);
  if (!fromPhone) return null;

  const m = unwrap(wa.message);
  if (!m || m.protocolMessage || m.reactionMessage || m.pollUpdateMessage) return null;

  let type: InboundMessage['type'] = 'other';
  let text: string | undefined;
  if (m.conversation || m.extendedTextMessage) {
    type = 'text';
    text = str(m.conversation) ?? str(m.extendedTextMessage?.text);
  } else if (m.imageMessage) {
    type = 'image';
    text = str(m.imageMessage.caption);
  } else if (m.audioMessage) {
    type = 'audio';
  } else if (m.documentMessage) {
    type = 'document';
    text = str(m.documentMessage.caption);
  } else if (m.locationMessage) {
    type = 'location';
    const l = m.locationMessage;
    text = [str(l.name), str(l.address), `${l.degreesLatitude},${l.degreesLongitude}`].filter(Boolean).join(' - ');
  } else if (m.videoMessage) {
    text = str(m.videoMessage.caption);
  }

  const ad = contextInfoOf(m)?.externalAdReply as Any | undefined;
  const adContext = ad
    ? {
        ...(str(ad.sourceId) ? { sourceId: ad.sourceId } : {}),
        ...(str(ad.sourceUrl) ? { sourceUrl: ad.sourceUrl } : {}),
        ...(str(ad.ctwaClid) ? { ctwaClid: ad.ctwaClid } : {}),
        ...(str(ad.title) ? { headline: ad.title } : {}),
        ...(str(ad.body) ? { body: ad.body } : {}),
      }
    : undefined;

  const ts = Number(wa.messageTimestamp ?? 0);
  const message: InboundMessage = {
    instanceId,
    messageId: key.id,
    fromPhone,
    timestamp: new Date((ts > 0 ? ts : Date.now() / 1000) * 1000).toISOString(),
    type,
    ...(text ? { text } : {}),
    ...(adContext && Object.keys(adContext).length ? { adContext } : {}),
    raw: { key: { id: key.id, remoteJid }, messageTimestamp: ts, ...(ad ? { externalAdReply: adContext } : {}) },
  };
  return {
    message,
    key: { remoteJid, id: key.id, fromMe: false, ...(key.participant ? { participant: key.participant } : {}) },
    replyJid: remoteJid,
  };
}
