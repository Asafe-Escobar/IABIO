/**
 * "Saúde dos números": the gateway owns instances, ramp and Number Guard events; the CRM reads
 * them (in-memory cache per tenant, stale copy if the gateway is down), adds what only the CRM
 * knows (24 h unanswered / opt-out rates, messages sent today) and proxies pause/resume.
 * `whatsapp_instances` is a light cache fed by `instance.updated` webhooks.
 */
import { eq, sql, tenants, whatsappInstances, type DbOrTx } from '@crm/db';
import { DEFAULT_RAMP } from '@crm/shared';
import { AppError, notFound } from '../errors.js';
import { GatewayConflictError, GatewayNotFoundError, GatewayUnavailableError, type GatewayClient } from '../gateway/client.js';
import type { HealthEvent, Instance, WebhookData } from '../gateway/contract/index.js';
import { rowsOf } from '../lib/db-rows.js';

const TTL_MS = 15_000;
const LAST_TIER = DEFAULT_RAMP.tiers.length - 1;

export type ScreenStatus = 'healthy' | 'braked' | 'ramp' | 'paused' | 'reserve';

/** Label of the screen from the gateway's status and Number Guard summary. */
export function screenStatus(i: Pick<Instance, 'status' | 'healthStatus' | 'ramp'>): ScreenStatus {
  if (i.status !== 'CONNECTED') return 'reserve';
  if (i.healthStatus === 'paused' || i.healthStatus === 'sending_paused' || i.healthStatus === 'blocked') return 'paused';
  if (i.healthStatus === 'throttled' || i.healthStatus === 'followups_paused') return 'braked';
  return i.ramp.tier < LAST_TIER ? 'ramp' : 'healthy';
}

async function gatewayCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof GatewayNotFoundError) throw notFound('Número');
    if (err instanceof GatewayConflictError) throw new AppError('CONFLICT', 'Este número não pode ser pareado agora (já conectado ou pareamento em andamento)');
    if (err instanceof GatewayUnavailableError) throw new AppError('SERVICE_UNAVAILABLE', 'Gateway do WhatsApp indisponível; tente de novo em instantes');
    throw err;
  }
}

type Screen = Awaited<ReturnType<typeof buildScreen>>;
const cache = new Map<string, { at: number; value: Screen }>();

export function invalidateInstances(tenantId: string) {
  cache.delete(tenantId);
}

export async function listInstances(db: DbOrTx, gateway: GatewayClient, tenantId: string, now = Date.now()): Promise<Screen> {
  const hit = cache.get(tenantId);
  if (hit && now - hit.at < TTL_MS) return hit.value;
  try {
    const value = await buildScreen(db, gateway, tenantId);
    cache.set(tenantId, { at: now, value });
    return value;
  } catch (err) {
    if (hit && err instanceof GatewayUnavailableError) return hit.value; // stale beats an empty screen
    return gatewayCall(() => Promise.reject(err));
  }
}

async function buildScreen(db: DbOrTx, gateway: GatewayClient, tenantId: string) {
  const since90 = new Date(Date.now() - 90 * 86_400_000);
  const instances = await gateway.listInstances(tenantId);
  const [events, local] = await Promise.all([
    Promise.all(instances.map((i) => gateway.healthEvents(tenantId, i.id, since90))),
    crmStats(db, tenantId),
  ]);
  const items = instances.map((i) => {
    const s = local.byInstance.get(i.id);
    return {
      id: i.id,
      healthStatus: screenStatus(i),
      label: i.label,
      phone: i.phone,
      status: i.status,
      connectedSince: i.connectedSince ? new Date(i.connectedSince) : null,
      daysConnected: i.ramp.daysConnected,
      ramp: {
        tierIndex: i.ramp.tier,
        maxNewConversationsPerDay: i.ramp.maxNewConversationsPerDay,
        maxMessagesPerMinute: i.ramp.maxMessagesPerMinute,
        throttleFactor: i.signals.throttleFactor,
        throttledToZero: i.ramp.maxNewConversationsPerDay === 0,
      },
      newConversationsToday: i.ramp.newConversationsToday,
      unansweredRate24h: s?.active ? s.unanswered / s.active : null,
      optOutRate24h: s?.active ? s.opted_out / s.active : null,
      sendingPausedUntil: i.signals.sendingPausedUntil ? new Date(i.signals.sendingPausedUntil) : null,
      followupsPaused: i.signals.followupsPaused,
      recentAlerts: i.healthStatus !== 'ok',
    };
  });
  return {
    items,
    summary: {
      connected: instances.filter((i) => i.status === 'CONNECTED').length,
      reserves: instances.filter((i) => i.status !== 'CONNECTED').length,
      pausedByGuard90d: events.flat().filter((e) => e.action === 'pause_instance').length,
      messagesSentToday: local.messagesSentToday,
      rampTiers: DEFAULT_RAMP.tiers.map((x) => ({ fromDay: x.fromDay, maxNewConversationsPerDay: x.maxNewConversationsPerDay, maxMessagesPerMinute: x.maxMessagesPerMinute })),
    },
  };
}

/** What only the CRM knows: last-24 h reply/opt-out per number and outbound messages today. */
async function crmStats(db: DbOrTx, tenantId: string) {
  const [per, today] = await Promise.all([
    db.execute(sql`
      select c.instance_id,
             count(*)::int as active,
             count(*) filter (where c.last_inbound_at is null or c.last_inbound_at < c.last_outbound_at)::int as unanswered,
             count(*) filter (where k.opted_out_at >= now() - interval '24 hours')::int as opted_out
      from conversations c join contacts k on k.tenant_id = c.tenant_id and k.id = c.contact_id
      where c.tenant_id = ${tenantId} and c.instance_id is not null and c.last_outbound_at >= now() - interval '24 hours'
      group by c.instance_id`),
    db.execute(sql`
      select count(*)::int as n from messages m join tenants t on t.id = m.tenant_id
      where m.tenant_id = ${tenantId} and m.direction = 'outbound'
        and m.created_at >= (date_trunc('day', now() at time zone t.timezone) at time zone t.timezone)`),
  ]);
  type Row = { instance_id: string; active: number; unanswered: number; opted_out: number };
  return {
    byInstance: new Map(rowsOf<Row>(per).map((r) => [r.instance_id, r])),
    messagesSentToday: Number(rowsOf<{ n: number }>(today)[0]?.n ?? 0),
  };
}

/** Number Guard events of one number, or of every number of the tenant (merged, newest first). */
export async function listHealthEvents(
  db: DbOrTx,
  gateway: GatewayClient,
  tenantId: string,
  f: { instanceId?: string | undefined; hours: number; limit: number },
) {
  const screen = await listInstances(db, gateway, tenantId);
  const labels = new Map(screen.items.map((i) => [i.id, i.label]));
  const ids = f.instanceId ? [f.instanceId] : screen.items.map((i) => i.id);
  const since = new Date(Date.now() - f.hours * 3_600_000);
  const lists = await gatewayCall(() => Promise.all(ids.map((id) => gateway.healthEvents(tenantId, id, since))));
  return lists
    .flat()
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, f.limit)
    .map((e: HealthEvent) => ({
      id: e.id,
      instanceId: e.instanceId,
      instanceLabel: labels.get(e.instanceId) ?? null,
      signal: e.signal,
      value: e.value,
      threshold: e.threshold,
      actionTaken: e.action,
      details: e.details,
      createdAt: new Date(e.createdAt),
    }));
}

export async function setInstancePaused(gateway: GatewayClient, tenantId: string, id: string, paused: boolean) {
  await gatewayCall(() => (paused ? gateway.pause(tenantId, id) : gateway.resume(tenantId, id)));
  invalidateInstances(tenantId);
}

/** `instance.updated` webhook: refresh the local cache row (labels, last status). */
export async function upsertInstanceCache(db: DbOrTx, tenantId: string, d: WebhookData<'instance.updated'>) {
  invalidateInstances(tenantId);
  const values = { label: d.label, phone: d.phone, status: d.status, healthStatus: d.healthStatus };
  await db
    .insert(whatsappInstances)
    .values({ id: d.instanceId, tenantId, ...values, lastEventAt: sql`now()` })
    .onConflictDoUpdate({
      target: whatsappInstances.id,
      set: { ...values, lastEventAt: sql`now()`, updatedAt: sql`now()` },
      setWhere: sql`${whatsappInstances.tenantId} = ${tenantId}`,
    });
}

/** "Conectar número": creates the instance in the gateway (tenant time zone for the sending window). */
export async function createInstance(db: DbOrTx, gateway: GatewayClient, tenantId: string, label?: string) {
  const [t] = await db.select({ tz: tenants.timezone }).from(tenants).where(eq(tenants.id, tenantId));
  const inst = await gatewayCall(() => gateway.createInstance({ tenantId, label, timezone: t?.tz }));
  await upsertInstanceCache(db, tenantId, { instanceId: inst.id, status: inst.status, healthStatus: inst.healthStatus, label: inst.label, phone: inst.phone });
  return inst;
}

/** Starts pairing; the QR/code goes only to the admin who asked. Progress arrives by `instance.updated`. */
export async function pairInstance(gateway: GatewayClient, tenantId: string, instanceId: string, method: 'qr' | 'code', phone?: string) {
  const payload = await gatewayCall(() => gateway.pair({ tenantId, instanceId, method, phone }));
  invalidateInstances(tenantId);
  return payload;
}
