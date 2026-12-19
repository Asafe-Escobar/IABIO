/**
 * OutboundQueue (5.2): one BullMQ queue per instance (`outbound-<instanceId>`),
 * processed one job at a time. Every rule of AGENTS.md section 3 is checked
 * right before sending; a message that may not go now stays in the queue
 * (delayed), one that may never go is marked `blocked`.
 */
import {
  DEFAULT_RAMP,
  MIN_REPLY_DELAY_MS,
  canSendMessage,
  canStartNewConversation,
  e164ToJid,
  getRampLimits,
  isWithinAllowedHours,
  nextAllowedTime,
  typingDelayMs,
  type InstanceStatus,
  type OutboundText,
} from '@crm/shared';
import type { DriverSocket, WaMessageKey } from '@crm/whatsapp-provider';

export type OutboundJob = OutboundText & { messageId?: string };

export interface InstanceState {
  tenantId: string;
  status: InstanceStatus;
  connectedSince: Date | null;
  throttleFactor: number;
  sendingPausedUntil: Date | null;
  hasRecentAlerts: boolean;
  dailyNewConversations: number;
  timezone: string;
  allowColdOutbound: boolean;
}

export interface ContactState {
  exists: boolean;
  optedOut: boolean;
  consentContact: boolean;
  /** Latest opportunity is LOST or DISQUALIFIED. */
  terminalStage: boolean;
  lastInboundAt: Date | null;
  /** No message was sent to this conversation yet (counts against the daily ramp). */
  newConversation: boolean;
}

export interface OutboundDeps {
  now(): Date;
  random(): number;
  sleep(ms: number): Promise<void>;
  instance(instanceId: string): Promise<InstanceState | null>;
  contact(tenantId: string, phone: string, conversationId?: string): Promise<ContactState>;
  socket(instanceId: string): DriverSocket | undefined;
  /** Reply JID (LID chats) and the lead's last message key, if it is in memory. */
  replyTarget(instanceId: string, phoneJid: string): { jid: string; last?: { key: WaMessageKey; at: number } };
  messagesThisMinute(instanceId: string): Promise<number>;
  wasSent(dedupe: string): Promise<boolean>;
  recordSent(input: { instanceId: string; dedupe?: string; newConversation: boolean; timezone: string }): Promise<void>;
  /** Ramp ceiling hit: record once a day in instance_health_events. */
  rampExceeded(instanceId: string, tenantId: string): Promise<void>;
}

export type OutboundOutcome =
  | { action: 'sent'; waMessageId: string }
  | { action: 'skipped'; reason: 'already_sent' }
  | { action: 'blocked'; reason: string }
  | { action: 'delay'; until: Date; reason: string };

/** Proactive message (no lead message in the last 24 h): only 08:00–20:00 in the tenant timezone (3.1.3). */
export const PROACTIVE_AFTER_MS = 24 * 3_600_000;
const SHORTENERS = /\b(bit\.ly|tinyurl\.com|goo\.gl|t\.co|ow\.ly|is\.gd|buff\.ly|cutt\.ly|rebrand\.ly|shorturl\.at|encurtador\.com\.br)\//i;

export async function processOutbound(job: OutboundJob, deps: OutboundDeps): Promise<OutboundOutcome> {
  const dedupe = job.messageId ?? job.dedupeKey;
  if (dedupe && (await deps.wasSent(dedupe))) return { action: 'skipped', reason: 'already_sent' };
  const now = deps.now();
  const later = (ms: number, reason: string): OutboundOutcome => ({ action: 'delay', until: new Date(now.getTime() + ms), reason });

  const inst = await deps.instance(job.instanceId);
  if (!inst || inst.tenantId !== job.tenantId) return { action: 'blocked', reason: 'unknown_instance' };
  const sock = deps.socket(job.instanceId);
  if (inst.status !== 'CONNECTED' || !sock) return later(5 * 60_000, `instance_${inst.status.toLowerCase()}`);
  if (inst.sendingPausedUntil && inst.sendingPausedUntil > now) return { action: 'delay', until: inst.sendingPausedUntil, reason: 'sending_paused' };

  // 3.1 contact policy
  const c = await deps.contact(job.tenantId, job.toPhone, job.conversationId);
  if (!c.exists) return { action: 'blocked', reason: 'unknown_contact' };
  if (c.optedOut) return { action: 'blocked', reason: 'opted_out' };
  if (c.terminalStage) return { action: 'blocked', reason: 'terminal_stage' };
  if (!c.lastInboundAt && !(inst.allowColdOutbound && c.consentContact)) return { action: 'blocked', reason: 'cold_outbound' };
  if (SHORTENERS.test(job.text)) return { action: 'blocked', reason: 'url_shortener' };
  const proactive = !c.lastInboundAt || now.getTime() - c.lastInboundAt.getTime() > PROACTIVE_AFTER_MS;
  if (proactive && !isWithinAllowedHours(now, inst.timezone)) return { action: 'delay', until: nextAllowedTime(now, inst.timezone), reason: 'outside_hours' };

  // 3.2 ramp
  const limits = getRampLimits(
    { connectedSince: inst.connectedSince, now, throttleFactor: inst.throttleFactor, hasRecentAlerts: inst.hasRecentAlerts },
    DEFAULT_RAMP,
  );
  if (limits.throttledToZero) return later(3_600_000, 'throttled_to_zero');
  if (c.newConversation && !canStartNewConversation(inst.dailyNewConversations, limits)) {
    await deps.rampExceeded(job.instanceId, job.tenantId);
    return later(3_600_000, 'ramp_daily');
  }
  if (!canSendMessage(await deps.messagesThisMinute(job.instanceId), limits)) {
    return later(60_000 - (now.getTime() % 60_000) + Math.floor(deps.random() * 5_000), 'ramp_minute');
  }

  // 3.3 human behaviour
  const target = deps.replyTarget(job.instanceId, e164ToJid(job.toPhone));
  if (target.last) {
    await sock.readMessages([target.last.key]);
    const wait = target.last.at + MIN_REPLY_DELAY_MS - deps.now().getTime();
    if (wait > 0) await deps.sleep(wait);
  }
  await sock.sendPresence('composing', target.jid);
  await deps.sleep(typingDelayMs(job.text, deps.random));
  await sock.sendPresence('paused', target.jid);
  const { waMessageId } = await sock.sendText(target.jid, job.text);
  await deps.recordSent({ instanceId: job.instanceId, ...(dedupe ? { dedupe } : {}), newConversation: c.newConversation, timezone: inst.timezone });
  return { action: 'sent', waMessageId };
}
