/**
 * NumberGuard (3.6), hourly per instance. Disconnect/auth errors are handled by
 * the InstanceManager; ramp overflow by the OutboundQueue (message stays queued).
 */
import { and, eq, instanceHealthEvents, sql, whatsappInstances, type Database } from '@crm/db';
import type { HealthAction, HealthSignal } from '@crm/shared';

export const UNANSWERED_LIMIT = 0.3;
export const OPTOUT_LIMIT = 0.02;
export const FAILURE_FACTOR = 3;
/** Below this many conversations the unanswered rate is noise. */
export const MIN_SAMPLE = 10;
/** Failures needed to act when the 7-day average is ~0. */
export const MIN_FAILURES = 3;

export interface GuardStats {
  /** Conversations with a message sent by us in the last 24 h. */
  outboundConversations: number;
  /** ...of those, where the lead did not answer after our last message. */
  unansweredConversations: number;
  /** Conversations with activity in the last 24 h. */
  activeConversations: number;
  /** Contacts of this instance that opted out in the last 24 h. */
  optOuts: number;
  failures24h: number;
  /** Average failures per day over the previous 7 days. */
  failuresDailyAvg7d: number;
}

export interface GuardAction {
  signal: HealthSignal;
  action: HealthAction;
  value: number;
  threshold: number;
}

export function evaluateGuard(s: GuardStats): GuardAction[] {
  const out: GuardAction[] = [];
  if (s.outboundConversations >= MIN_SAMPLE) {
    const rate = s.unansweredConversations / s.outboundConversations;
    if (rate > UNANSWERED_LIMIT) out.push({ signal: 'unanswered_rate', action: 'throttle', value: rate, threshold: UNANSWERED_LIMIT });
  }
  if (s.activeConversations > 0) {
    const rate = s.optOuts / s.activeConversations;
    if (rate > OPTOUT_LIMIT) out.push({ signal: 'optout_rate', action: 'pause_followups', value: rate, threshold: OPTOUT_LIMIT });
  }
  const failLimit = Math.max(MIN_FAILURES, FAILURE_FACTOR * s.failuresDailyAvg7d);
  if (s.failures24h > failLimit) out.push({ signal: 'send_failures', action: 'pause_sending_1h', value: s.failures24h, threshold: failLimit });
  return out;
}

export async function loadGuardStats(db: Database, tenantId: string, instanceId: string): Promise<GuardStats> {
  const rows = await db.execute<{
    outbound: number; unanswered: number; active: number; optouts: number; failures24h: number; failures7d: number;
  }>(sql`
    with conv as (
      select c.id, c.contact_id,
        max(m.created_at) filter (where m.direction = 'outbound' and m.delivery_status in ('sent','delivered','read')) as last_out,
        max(m.created_at) filter (where m.direction = 'inbound') as last_in,
        max(m.created_at) as last_any
      from conversations c join messages m on m.conversation_id = c.id and m.tenant_id = c.tenant_id
      where c.tenant_id = ${tenantId} and c.instance_id = ${instanceId} and m.created_at > now() - interval '8 days'
      group by c.id, c.contact_id
    )
    select
      count(*) filter (where last_out > now() - interval '24 hours')::int as outbound,
      count(*) filter (where last_out > now() - interval '24 hours' and (last_in is null or last_in < last_out))::int as unanswered,
      count(*) filter (where last_any > now() - interval '24 hours')::int as active,
      (select count(distinct ct.id) from contacts ct join conv on conv.contact_id = ct.id
         where ct.opted_out_at > now() - interval '24 hours')::int as optouts,
      (select count(*) from messages m join conversations c on c.id = m.conversation_id
         where c.tenant_id = ${tenantId} and c.instance_id = ${instanceId} and m.delivery_status = 'failed'
           and m.created_at > now() - interval '24 hours')::int as "failures24h",
      (select count(*) from messages m join conversations c on c.id = m.conversation_id
         where c.tenant_id = ${tenantId} and c.instance_id = ${instanceId} and m.delivery_status = 'failed'
           and m.created_at between now() - interval '8 days' and now() - interval '24 hours')::int as "failures7d"
    from conv
  `);
  // postgres-js returns an array, PGlite `{ rows }`.
  const list = (Array.isArray(rows) ? rows : (rows as unknown as { rows: unknown[] }).rows) as Record<string, number>[];
  const r = list[0] ?? {};
  return {
    outboundConversations: Number(r.outbound ?? 0),
    unansweredConversations: Number(r.unanswered ?? 0),
    activeConversations: Number(r.active ?? 0),
    optOuts: Number(r.optouts ?? 0),
    failures24h: Number(r.failures24h ?? 0),
    failuresDailyAvg7d: Number(r.failures7d ?? 0) / 7,
  };
}

/** Applies the actions and records each one in instance_health_events. Returns what was done. */
export async function runGuard(db: Database, tenantId: string, instanceId: string, now = new Date()): Promise<GuardAction[]> {
  const actions = evaluateGuard(await loadGuardStats(db, tenantId, instanceId));
  for (const a of actions) {
    const set =
      a.action === 'throttle'
        ? { throttleFactor: sql`least(${whatsappInstances.throttleFactor}, 0.5)` }
        : a.action === 'pause_followups'
          ? { followupsPaused: true }
          : { sendingPausedUntil: new Date(now.getTime() + 3_600_000) };
    await db.transaction(async (tx) => {
      await tx.update(whatsappInstances).set({ ...set, updatedAt: now }).where(and(eq(whatsappInstances.tenantId, tenantId), eq(whatsappInstances.id, instanceId)));
      await tx.insert(instanceHealthEvents).values({ tenantId, instanceId, signal: a.signal, actionTaken: a.action, value: a.value, threshold: a.threshold });
    });
  }
  return actions;
}
