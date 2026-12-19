import {
  and,
  attributions,
  contacts,
  count,
  desc,
  eq,
  handoffs,
  isNull,
  leadTouches,
  or,
  tenants,
  opportunities,
  qualifications,
  sql,
  users,
  type Opportunity,
  type Qualification,
} from '@crm/db';
import {
  EVENTS,
  EVENT_QUEUE,
  isTerminalStage,
  stageRequiresReason,
  type OpportunityStageChangedEvent,
  type OwnerType,
  type PipelineStage,
} from '@crm/shared';
import { AppError, forbidden, notFound } from '../errors.js';
import { addOutboxEvent } from '../lib/outbox.js';
import { rowsOf } from '../lib/db-rows.js';
import { safeJobId } from '../lib/queue.js';
import type { DbOrTx } from '@crm/db';
import { canOverride, type Actor, type ServiceCtx } from './context.js';

export interface OpportunityFilter {
  stage?: PipelineStage | undefined;
  contactId?: string | undefined;
  ownerUserId?: string | undefined;
  ownerType?: OwnerType | undefined;
  /** Campaign id or utm_campaign of the attribution. */
  campaign?: string | undefined;
  limit: number;
  offset: number;
}

/**
 * Kanban/list: each item embeds the contact, the owner's name, a short attribution
 * and the summary of the contact's latest conversation (one query, no N+1).
 */
export async function listOpportunities(ctx: ServiceCtx, tenantId: string, f: OpportunityFilter) {
  const conds = [eq(opportunities.tenantId, tenantId)];
  if (f.stage) conds.push(eq(opportunities.stage, f.stage));
  if (f.contactId) conds.push(eq(opportunities.contactId, f.contactId));
  if (f.ownerUserId) conds.push(eq(opportunities.ownerUserId, f.ownerUserId));
  if (f.ownerType) conds.push(eq(opportunities.ownerType, f.ownerType));
  if (f.campaign) conds.push(or(eq(attributions.campaignId, f.campaign), eq(attributions.utmCampaign, f.campaign))!);
  const where = and(...conds);
  const joinContact = and(eq(contacts.tenantId, opportunities.tenantId), eq(contacts.id, opportunities.contactId));
  const joinAttr = and(eq(attributions.tenantId, opportunities.tenantId), eq(attributions.opportunityId, opportunities.id));
  const joinOwner = and(eq(users.tenantId, opportunities.tenantId), eq(users.id, opportunities.ownerUserId));
  const [rows, [total]] = await Promise.all([
    ctx.db
      .select({
        opp: opportunities,
        contact: { id: contacts.id, name: contacts.name, phoneE164: contacts.phoneE164 },
        ownerName: users.name,
        attrSource: attributions.source,
        attrCampaign: sql<string | null>`coalesce(${attributions.utmCampaign}, ${attributions.campaignId})`,
        attrHeadline: attributions.headline,
        summary: sql<string | null>`(select c.summary from conversations c where c.tenant_id = ${opportunities.tenantId}
          and c.contact_id = ${opportunities.contactId} order by c.created_at desc limit 1)`,
      })
      .from(opportunities)
      .innerJoin(contacts, joinContact)
      .leftJoin(attributions, joinAttr)
      .leftJoin(users, joinOwner)
      .where(where)
      .orderBy(desc(opportunities.updatedAt))
      .limit(f.limit)
      .offset(f.offset),
    ctx.db.select({ n: count() }).from(opportunities).leftJoin(attributions, joinAttr).where(where),
  ]);
  return {
    items: rows.map((r) => ({
      ...r.opp,
      contact: r.contact,
      owner: r.opp.ownerUserId ? { id: r.opp.ownerUserId, name: r.ownerName ?? null } : null,
      attribution: r.attrSource ? { source: r.attrSource, campaign: r.attrCampaign, adHeadline: r.attrHeadline } : null,
      summary: r.summary,
    })),
    total: total?.n ?? 0,
  };
}

/** Pipeline KPIs for the day (tenant time zone). */
export async function opportunityStats(ctx: Pick<ServiceCtx, 'db'>, tenantId: string) {
  const [t] = await ctx.db.select({ tz: tenants.timezone }).from(tenants).where(eq(tenants.id, tenantId));
  const tz = t?.tz ?? 'America/Sao_Paulo';
  const start = sql`(date_trunc('day', now() at time zone ${tz}) at time zone ${tz})`;
  const [[leads], resp, [wait]] = await Promise.all([
    ctx.db
      .select({
        today: sql<number>`count(*) filter (where ${opportunities.createdAt} >= ${start})::int`,
        qualifiedByAi: sql<number>`count(*) filter (where ${opportunities.createdAt} >= ${start} and ${opportunities.stage} not in ('NEW', 'AI_ENGAGED', 'LOST', 'DISQUALIFIED', 'NURTURE'))::int`,
      })
      .from(opportunities)
      .where(eq(opportunities.tenantId, tenantId)),
    // Median seconds between a conversation's first inbound and first outbound, conversations created today.
    ctx.db.execute(sql`
      select percentile_cont(0.5) within group (order by extract(epoch from fo - fi)) as median
      from (
        select min(m.created_at) filter (where m.direction = 'inbound') as fi,
               min(m.created_at) filter (where m.direction = 'outbound') as fo
        from messages m join conversations c on c.tenant_id = m.tenant_id and c.id = m.conversation_id
        where c.tenant_id = ${tenantId} and c.created_at >= ${start}
        group by c.id
      ) x where fi is not null and fo is not null and fo >= fi`),
    ctx.db
      .select({ n: count(), oldest: sql<string | null>`min(${handoffs.createdAt})` })
      .from(handoffs)
      .where(and(eq(handoffs.tenantId, tenantId), isNull(handoffs.acceptedAt))),
  ]);
  const median = rowsOf<{ median: number | string | null }>(resp)[0]?.median;
  const today = leads?.today ?? 0;
  return {
    leadsToday: today,
    qualifiedByAiToday: leads?.qualifiedByAi ?? 0,
    qualifiedRate: today ? (leads?.qualifiedByAi ?? 0) / today : null,
    firstResponseMedianSeconds: median === null || median === undefined ? null : Math.round(Number(median)),
    awaitingHuman: wait?.n ?? 0,
    oldestAwaitingSince: wait?.oldest ? new Date(wait.oldest) : null,
  };
}

export async function getOpportunity(ctx: Pick<ServiceCtx, 'db'>, tenantId: string, id: string): Promise<Opportunity> {
  const [row] = await ctx.db
    .select()
    .from(opportunities)
    .where(and(eq(opportunities.tenantId, tenantId), eq(opportunities.id, id)));
  if (!row) throw notFound('Oportunidade');
  return row;
}

export async function getOpportunityDetail(ctx: ServiceCtx, tenantId: string, id: string) {
  const opp = await getOpportunity(ctx, tenantId, id);
  const [[contact], [attribution], touches, quals] = await Promise.all([
    ctx.db.select().from(contacts).where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, opp.contactId))),
    ctx.db.select().from(attributions).where(and(eq(attributions.tenantId, tenantId), eq(attributions.opportunityId, id))),
    ctx.db
      .select()
      .from(leadTouches)
      .where(and(eq(leadTouches.tenantId, tenantId), eq(leadTouches.opportunityId, id)))
      .orderBy(leadTouches.createdAt),
    listQualifications(ctx, tenantId, id),
  ]);
  if (!contact) throw notFound('Contato');
  return { ...opp, contact, attribution: attribution ?? null, touches, qualifications: quals };
}

export interface ChangeStageInput {
  stage: PipelineStage;
  reason?: string | undefined;
}

/**
 * Moves an opportunity to another pipeline stage. LOST/DISQUALIFIED require a reason
 * (also enforced by a CHECK constraint). Publishes `opportunity.stage_changed` so the
 * conversions worker can report to Meta/Google (§10).
 */
export async function changeStage(
  ctx: ServiceCtx,
  tenantId: string,
  id: string,
  input: ChangeStageInput,
  actor: Actor,
): Promise<Opportunity> {
  const reason = input.reason?.trim() || undefined;
  if (stageRequiresReason(input.stage) && !reason) {
    throw new AppError('VALIDATION_ERROR', `A etapa ${input.stage} exige um motivo`, { field: 'reason' });
  }

  const { before, after, outboxId } = await ctx.db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(opportunities)
      .where(and(eq(opportunities.tenantId, tenantId), eq(opportunities.id, id)))
      .for('update');
    if (!current) throw notFound('Oportunidade');
    if (isTerminalStage(current.stage) && current.stage !== input.stage && !canOverride(actor)) {
      throw forbidden(`Oportunidade em ${current.stage}: só gestor ou admin pode reabrir`);
    }
    if (current.stage === input.stage && (current.lostReason ?? undefined) === (stageRequiresReason(input.stage) ? reason : undefined)) {
      return { before: current, after: current, outboxId: null };
    }
    const takeOwnership = input.stage === 'WITH_HUMAN' && actor.type === 'human';
    const [updated] = await tx
      .update(opportunities)
      .set({
        stage: input.stage,
        lostReason: stageRequiresReason(input.stage) ? (reason ?? null) : null,
        stageChangedAt: sql`now()`,
        updatedAt: sql`now()`,
        ...(takeOwnership ? { ownerType: 'human' as const, ownerUserId: actor.userId } : {}),
      })
      .where(and(eq(opportunities.tenantId, tenantId), eq(opportunities.id, id)))
      .returning();
    if (!updated) throw notFound('Oportunidade');
    // Same transaction as the change: the event cannot be lost if Redis is down (outbox).
    const outboxId = await addStageChangedEvent(tx, current, updated, actor, reason);
    return { before: current, after: updated, outboxId };
  });

  if (before !== after) {
    await ctx.outbox.flush([outboxId]);
    ctx.realtime.emitToTenant(tenantId, 'opportunity.updated', after);
  }
  return after;
}

/** Writes `opportunity.stage_changed` (consumed by the conversions worker, §10) to the outbox. */
export async function addStageChangedEvent(
  tx: DbOrTx,
  before: Pick<Opportunity, 'stage'>,
  after: Pick<Opportunity, 'id' | 'tenantId' | 'stage' | 'stageChangedAt'>,
  actor: Actor,
  reason?: string | undefined,
): Promise<string | null> {
  if (before.stage === after.stage) return null;
  const event: OpportunityStageChangedEvent = {
    type: EVENTS.opportunityStageChanged,
    tenantId: after.tenantId,
    occurredAt: new Date().toISOString(),
    opportunityId: after.id,
    from: before.stage,
    to: after.stage,
    ...(reason ? { reason } : {}),
    changedBy: actor.type === 'human' ? { type: 'human', userId: actor.userId } : { type: actor.type },
  };
  return addOutboxEvent(tx, {
    tenantId: after.tenantId,
    queue: EVENT_QUEUE[event.type],
    name: event.type,
    payload: event,
    jobId: safeJobId('stage', after.id, after.stage, String(after.stageChangedAt.getTime())),
  });
}

export interface UpdateOpportunityInput {
  estimatedValue?: number | null | undefined;
  ownerUserId?: string | null | undefined;
  score?: number | undefined;
}

export async function updateOpportunity(ctx: ServiceCtx, tenantId: string, id: string, input: UpdateOpportunityInput) {
  if (input.ownerUserId) await assertUserInTenant(ctx, tenantId, input.ownerUserId);
  const set: Partial<typeof opportunities.$inferInsert> = {};
  if (input.estimatedValue !== undefined) set.estimatedValue = input.estimatedValue;
  if (input.score !== undefined) set.score = input.score;
  if (input.ownerUserId !== undefined) {
    set.ownerUserId = input.ownerUserId;
    set.ownerType = input.ownerUserId ? 'human' : 'ai';
  }
  const [row] = await ctx.db
    .update(opportunities)
    .set({ ...set, updatedAt: sql`now()` })
    .where(and(eq(opportunities.tenantId, tenantId), eq(opportunities.id, id)))
    .returning();
  if (!row) throw notFound('Oportunidade');
  ctx.realtime.emitToTenant(tenantId, 'opportunity.updated', row);
  return row;
}

export async function assertUserInTenant(ctx: Pick<ServiceCtx, 'db'>, tenantId: string, userId: string) {
  const [u] = await ctx.db
    .select({ id: users.id, active: users.active })
    .from(users)
    .where(and(eq(users.tenantId, tenantId), eq(users.id, userId)));
  if (!u || !u.active) throw new AppError('UNPROCESSABLE', 'Usuário não encontrado ou inativo', { field: 'ownerUserId' });
}

// ---------------------------------------------------------------------------
// qualifications
// ---------------------------------------------------------------------------
export async function listQualifications(ctx: Pick<ServiceCtx, 'db'>, tenantId: string, opportunityId: string): Promise<Qualification[]> {
  return ctx.db
    .select()
    .from(qualifications)
    .where(and(eq(qualifications.tenantId, tenantId), eq(qualifications.opportunityId, opportunityId)))
    .orderBy(qualifications.field);
}

export async function upsertQualification(
  ctx: ServiceCtx,
  tenantId: string,
  opportunityId: string,
  input: { field: string; value: string; confidence?: number | undefined },
): Promise<Qualification> {
  await getOpportunity(ctx, tenantId, opportunityId);
  const confidence = input.confidence ?? 1;
  const [row] = await ctx.db
    .insert(qualifications)
    .values({ tenantId, opportunityId, field: input.field, value: input.value, confidence })
    .onConflictDoUpdate({
      target: [qualifications.opportunityId, qualifications.field],
      set: { value: input.value, confidence, updatedAt: sql`now()` },
      // opportunity is already tenant-checked; the composite FK also guarantees the tenant
      setWhere: eq(qualifications.tenantId, tenantId),
    })
    .returning();
  if (!row) throw notFound('Oportunidade');
  ctx.realtime.emitToTenant(tenantId, 'qualification.updated', row);
  return row;
}
