/**
 * "Saúde dos números": WhatsApp instances with their current ramp (`@crm/shared` rules,
 * same function the gateway/Number Guard use), last-24h signals and Number Guard events.
 * Pairing/connecting stays with the gateway; the panel can only pause/resume sending.
 */
import { and, count, desc, eq, gte, instanceHealthEvents, sql, tenants, whatsappInstances, type DbOrTx } from '@crm/db';
import { DEFAULT_RAMP, getRampLimits } from '@crm/shared';
import { notFound } from '../errors.js';
import type { ServiceCtx } from './context.js';

const ALERT_LOOKBACK_DAYS = 30;

export async function listInstances(db: DbOrTx, tenantId: string, now = new Date()) {
  const [[t], rows, alerts, stats] = await Promise.all([
    db.select({ tz: tenants.timezone }).from(tenants).where(eq(tenants.id, tenantId)),
    db.select().from(whatsappInstances).where(eq(whatsappInstances.tenantId, tenantId)).orderBy(whatsappInstances.createdAt),
    db
      .select({ instanceId: instanceHealthEvents.instanceId, n: count() })
      .from(instanceHealthEvents)
      .where(
        and(
          eq(instanceHealthEvents.tenantId, tenantId),
          sql`${instanceHealthEvents.actionTaken} <> 'none'`,
          gte(instanceHealthEvents.createdAt, sql`now() - make_interval(days => ${ALERT_LOOKBACK_DAYS})`),
        ),
      )
      .groupBy(instanceHealthEvents.instanceId),
    // Last 24 h per instance: conversations we wrote to, how many got no reply, opt-outs.
    db.execute(sql`
      select c.instance_id,
             count(*)::int as active,
             count(*) filter (where c.last_inbound_at is null or c.last_inbound_at < c.last_outbound_at)::int as unanswered,
             count(*) filter (where k.opted_out_at >= now() - interval '24 hours')::int as opted_out
      from conversations c join contacts k on k.tenant_id = c.tenant_id and k.id = c.contact_id
      where c.tenant_id = ${tenantId} and c.instance_id is not null and c.last_outbound_at >= now() - interval '24 hours'
      group by c.instance_id`),
  ]);
  const tz = t?.tz ?? 'America/Sao_Paulo';
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(now);
  const byInst = new Map(
    ((stats as unknown as { rows: { instance_id: string; active: number; unanswered: number; opted_out: number }[] }).rows ?? []).map((r) => [r.instance_id, r]),
  );
  return rows.map((i) => {
    const hasRecentAlerts = alerts.some((a) => a.instanceId === i.id && a.n > 0);
    const ramp = getRampLimits({ connectedSince: i.connectedSince, now, throttleFactor: i.throttleFactor, hasRecentAlerts });
    const s = byInst.get(i.id);
    const paused = !!i.sendingPausedUntil && i.sendingPausedUntil > now;
    // Label of the screen: reserve (not on the gateway), paused, braked by the guard, still ramping, healthy.
    const healthStatus: 'healthy' | 'braked' | 'ramp' | 'paused' | 'reserve' =
      i.status !== 'CONNECTED' ? 'reserve' : paused ? 'paused' : i.throttleFactor < 1 ? 'braked' : ramp.tierIndex < DEFAULT_RAMP.tiers.length - 1 ? 'ramp' : 'healthy';
    return {
      healthStatus,
      id: i.id,
      label: i.label,
      phone: i.phone,
      status: i.status,
      connectedSince: i.connectedSince,
      daysConnected: ramp.daysConnected,
      ramp: {
        tierIndex: ramp.tierIndex,
        maxNewConversationsPerDay: ramp.maxNewConversationsPerDay,
        maxMessagesPerMinute: ramp.maxMessagesPerMinute,
        throttleFactor: i.throttleFactor,
        throttledToZero: ramp.throttledToZero,
      },
      newConversationsToday: i.dailyNewConvoDate === today ? i.dailyNewConvoCount : 0,
      unansweredRate24h: s?.active ? s.unanswered / s.active : null,
      optOutRate24h: s?.active ? s.opted_out / s.active : null,
      sendingPausedUntil: i.sendingPausedUntil,
      followupsPaused: i.followupsPaused,
      recentAlerts: hasRecentAlerts,
    };
  });
}

/** Page summary: connected numbers, pauses by the guard in 90 days, outbound messages today. */
export async function instancesSummary(db: DbOrTx, tenantId: string) {
  const [[t]] = await Promise.all([db.select({ tz: tenants.timezone }).from(tenants).where(eq(tenants.id, tenantId))]);
  const tz = t?.tz ?? 'America/Sao_Paulo';
  const res = await db.execute(sql`
    select
      (select count(*)::int from whatsapp_instances where tenant_id = ${tenantId} and status = 'CONNECTED') as connected,
      (select count(*)::int from whatsapp_instances where tenant_id = ${tenantId} and status <> 'CONNECTED') as reserves,
      (select count(*)::int from instance_health_events where tenant_id = ${tenantId} and action_taken = 'pause_instance'
         and created_at >= now() - interval '90 days') as paused_by_guard_90d,
      (select count(*)::int from messages where tenant_id = ${tenantId} and direction = 'outbound'
         and created_at >= (date_trunc('day', now() at time zone ${tz}) at time zone ${tz})) as messages_sent_today`);
  const r = (res as unknown as { rows: { connected: number; reserves: number; paused_by_guard_90d: number; messages_sent_today: number }[] }).rows[0];
  return {
    connected: r?.connected ?? 0,
    reserves: r?.reserves ?? 0,
    pausedByGuard90d: r?.paused_by_guard_90d ?? 0,
    messagesSentToday: r?.messages_sent_today ?? 0,
    rampTiers: DEFAULT_RAMP.tiers.map((x) => ({ fromDay: x.fromDay, maxNewConversationsPerDay: x.maxNewConversationsPerDay, maxMessagesPerMinute: x.maxMessagesPerMinute })),
  };
}

export async function listHealthEvents(db: DbOrTx, tenantId: string, f: { instanceId?: string | undefined; hours: number; limit: number }) {
  const rows = await db
    .select({
      id: instanceHealthEvents.id,
      instanceId: instanceHealthEvents.instanceId,
      instanceLabel: whatsappInstances.label,
      signal: instanceHealthEvents.signal,
      value: instanceHealthEvents.value,
      threshold: instanceHealthEvents.threshold,
      actionTaken: instanceHealthEvents.actionTaken,
      details: instanceHealthEvents.details,
      createdAt: instanceHealthEvents.createdAt,
    })
    .from(instanceHealthEvents)
    .innerJoin(
      whatsappInstances,
      and(eq(whatsappInstances.tenantId, instanceHealthEvents.tenantId), eq(whatsappInstances.id, instanceHealthEvents.instanceId)),
    )
    .where(
      and(
        eq(instanceHealthEvents.tenantId, tenantId),
        f.instanceId ? eq(instanceHealthEvents.instanceId, f.instanceId) : undefined,
        gte(instanceHealthEvents.createdAt, sql`now() - make_interval(hours => ${f.hours})`),
      ),
    )
    .orderBy(desc(instanceHealthEvents.createdAt))
    .limit(f.limit);
  return rows;
}

/** Pause sending until a time (null resumes). The gateway honours `sending_paused_until`. */
export async function setInstancePause(ctx: ServiceCtx, tenantId: string, id: string, until: Date | null) {
  const [row] = await ctx.db
    .update(whatsappInstances)
    .set({ sendingPausedUntil: until, updatedAt: sql`now()` })
    .where(and(eq(whatsappInstances.tenantId, tenantId), eq(whatsappInstances.id, id)))
    .returning({ id: whatsappInstances.id });
  if (!row) throw notFound('Número');
}
