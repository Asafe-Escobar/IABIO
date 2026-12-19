import { and, conversations, count, desc, eq, handoffs, isNotNull, isNull, opportunities, or, sql, type Handoff } from '@crm/db';
import { EVENTS, EVENT_QUEUE, type HandoffCreatedEvent, type HandoffReason, type UserRole } from '@crm/shared';
import { AppError, conflict, forbidden, notFound } from '../errors.js';
import { addOutboxEvent } from '../lib/outbox.js';
import type { ServiceCtx } from './context.js';
import { getConversation, openOpportunityOf } from './conversations.js';
import { addStageChangedEvent, getOpportunity } from './opportunities.js';

export type HandoffScope = 'pending' | 'mine' | 'accepted' | 'all';

export async function listHandoffs(
  ctx: ServiceCtx,
  tenantId: string,
  userId: string,
  f: { scope: HandoffScope; limit: number; offset: number },
) {
  const conds = [eq(handoffs.tenantId, tenantId)];
  if (f.scope === 'pending') conds.push(isNull(handoffs.acceptedAt));
  if (f.scope === 'accepted') conds.push(isNotNull(handoffs.acceptedAt));
  if (f.scope === 'mine') conds.push(eq(handoffs.assignedUserId, userId));
  const where = and(...conds);
  const [items, [total]] = await Promise.all([
    ctx.db.select().from(handoffs).where(where).orderBy(desc(handoffs.createdAt)).limit(f.limit).offset(f.offset),
    ctx.db.select({ n: count() }).from(handoffs).where(where),
  ]);
  return { items, total: total?.n ?? 0 };
}

export interface CreateHandoffInput {
  opportunityId: string;
  conversationId?: string | undefined;
  reason: HandoffReason;
  summary: string;
}

/**
 * Called by the agent-worker (`handoff_to_human` tool, §7.3). Silences the AI at once
 * (conversation → human) and publishes `handoff.created` for round-robin assignment (§9).
 * An open handoff for the same opportunity is reused instead of duplicated.
 */
export async function createHandoff(ctx: ServiceCtx, tenantId: string, input: CreateHandoffInput): Promise<{ handoff: Handoff; created: boolean }> {
  const opp = await getOpportunity(ctx, tenantId, input.opportunityId);
  if (input.conversationId) {
    const conv = await getConversation(ctx, tenantId, input.conversationId);
    if (conv.contactId !== opp.contactId) throw new AppError('UNPROCESSABLE', 'Conversa não pertence ao contato da oportunidade');
  }

  const result = await ctx.db.transaction(async (tx) => {
    // Serialize handoff creation per opportunity.
    await tx
      .select({ id: opportunities.id })
      .from(opportunities)
      .where(and(eq(opportunities.tenantId, tenantId), eq(opportunities.id, opp.id)))
      .for('update');
    const [open] = await tx
      .select()
      .from(handoffs)
      .where(and(eq(handoffs.tenantId, tenantId), eq(handoffs.opportunityId, opp.id), isNull(handoffs.acceptedAt)))
      .limit(1);
    if (open) return { handoff: open, created: false, outboxId: null };

    const [handoff] = await tx
      .insert(handoffs)
      .values({
        tenantId,
        opportunityId: opp.id,
        conversationId: input.conversationId ?? null,
        reason: input.reason,
        summary: input.summary,
      })
      .returning();
    if (!handoff) throw new AppError('INTERNAL_ERROR', 'handoff insert failed');

    // The AI goes silent: every open conversation of the contact moves to `human`.
    await tx
      .update(conversations)
      .set({ status: 'human', updatedAt: sql`now()` })
      .where(
        and(
          eq(conversations.tenantId, tenantId),
          input.conversationId ? eq(conversations.id, input.conversationId) : eq(conversations.contactId, opp.contactId),
          eq(conversations.status, 'ai'),
        ),
      );

    const event: HandoffCreatedEvent = {
      type: EVENTS.handoffCreated,
      tenantId,
      occurredAt: new Date().toISOString(),
      handoffId: handoff.id,
      opportunityId: opp.id,
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      reason: input.reason,
      summary: input.summary,
    };
    const outboxId = await addOutboxEvent(tx, { tenantId, queue: EVENT_QUEUE[event.type], name: event.type, payload: event, jobId: handoff.id });
    return { handoff, created: true, outboxId };
  });

  if (result.created) {
    await ctx.outbox.flush([result.outboxId]);
    ctx.realtime.emitToTenant(tenantId, 'handoff.created', result.handoff);
  }
  return { handoff: result.handoff, created: result.created };
}

/**
 * An attendant accepts a handoff: becomes owner of the opportunity, the conversation stays
 * with humans and the stage moves to WITH_HUMAN (if it was still in the AI part of the funnel).
 * Agents can only accept handoffs that are unassigned or assigned to them; managers/admins any.
 */
export async function acceptHandoff(
  ctx: ServiceCtx,
  tenantId: string,
  id: string,
  user: { id: string; role: UserRole },
): Promise<Handoff> {
  const result = await ctx.db.transaction(async (tx) => {
    const [h] = await tx
      .select()
      .from(handoffs)
      .where(and(eq(handoffs.tenantId, tenantId), eq(handoffs.id, id)))
      .for('update');
    if (!h) throw notFound('Handoff');
    if (h.acceptedAt) {
      if (h.assignedUserId === user.id) return { handoff: h, changed: false };
      throw conflict('Handoff já aceito por outro atendente', { assignedUserId: h.assignedUserId });
    }
    if (h.assignedUserId && h.assignedUserId !== user.id && user.role === 'agent') {
      throw forbidden('Handoff atribuído a outro atendente');
    }

    const [accepted] = await tx
      .update(handoffs)
      .set({
        assignedUserId: user.id,
        assignedAt: sql`coalesce(${handoffs.assignedAt}, now())`,
        acceptedAt: sql`now()`,
        updatedAt: sql`now()`,
      })
      .where(and(eq(handoffs.tenantId, tenantId), eq(handoffs.id, id)))
      .returning();
    if (!accepted) throw notFound('Handoff');

    const [before] = await tx
      .select({ stage: opportunities.stage })
      .from(opportunities)
      .where(and(eq(opportunities.tenantId, tenantId), eq(opportunities.id, h.opportunityId)))
      .for('update');
    const [opp] = await tx
      .update(opportunities)
      .set({
        ownerType: 'human',
        ownerUserId: user.id,
        stage: sql`case when ${opportunities.stage} in ('NEW', 'AI_ENGAGED', 'QUALIFIED') then 'WITH_HUMAN'::pipeline_stage else ${opportunities.stage} end`,
        stageChangedAt: sql`case when ${opportunities.stage} in ('NEW', 'AI_ENGAGED', 'QUALIFIED') then now() else ${opportunities.stageChangedAt} end`,
        updatedAt: sql`now()`,
      })
      .where(and(eq(opportunities.tenantId, tenantId), eq(opportunities.id, h.opportunityId)))
      .returning();

    const convs = await tx
      .update(conversations)
      .set({ status: 'human', updatedAt: sql`now()` })
      .where(
        and(
          eq(conversations.tenantId, tenantId),
          h.conversationId ? eq(conversations.id, h.conversationId) : sql`${conversations.contactId} = (select contact_id from opportunities where id = ${h.opportunityId} and tenant_id = ${tenantId})`,
          or(eq(conversations.status, 'ai'), eq(conversations.status, 'human')),
        ),
      )
      .returning();
    // NEW/AI_ENGAGED/QUALIFIED → WITH_HUMAN is a stage change: the conversions worker must see it.
    const outboxId = before && opp ? await addStageChangedEvent(tx, before, opp, { type: 'human', userId: user.id, role: user.role }) : null;
    return { handoff: accepted, changed: true, opp, convs, outboxId };
  });

  if (result.changed) {
    if ('outboxId' in result) await ctx.outbox.flush([result.outboxId ?? null]);
    ctx.realtime.emitToTenant(tenantId, 'handoff.accepted', result.handoff);
    if ('opp' in result && result.opp) ctx.realtime.emitToTenant(tenantId, 'opportunity.updated', result.opp);
    if ('convs' in result) for (const c of result.convs ?? []) ctx.realtime.emitToTenant(tenantId, 'conversation.updated', c);
  }
  return result.handoff;
}

/** "Transferir para atendente" from the inbox: a handoff of the conversation's open opportunity. */
export async function manualHandoff(ctx: ServiceCtx, tenantId: string, conversationId: string, summary?: string) {
  const conv = await getConversation(ctx, tenantId, conversationId);
  if (conv.status === 'closed') throw conflict('Conversa encerrada');
  const opp = await openOpportunityOf(ctx.db, tenantId, conv.contactId);
  if (!opp) throw conflict('O contato não tem oportunidade aberta');
  return createHandoff(ctx, tenantId, {
    opportunityId: opp.id,
    conversationId,
    reason: 'manual_takeover',
    summary: summary?.trim() || conv.summary || 'Transferido manualmente pela equipe',
  });
}
