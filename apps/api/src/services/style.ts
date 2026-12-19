/**
 * Attendant style (agent_style_profiles): mined by the agent-worker from the attendants' best
 * conversations. One active per tenant; it is activated directly only in learning mode `auto`,
 * otherwise it waits as `proposed` for an admin/manager.
 */
import { isStyleSafe } from '@crm/agent-core';
import { agentStyleProfiles, and, desc, eq, sql, type AgentStyleProfile, type DbOrTx } from '@crm/db';
import { AppError, conflict, notFound } from '../errors.js';
import { PG, pgErrorCode } from '../lib/pg-errors.js';
import { getLearning, lockTenant } from './brain.js';
import type { ServiceCtx } from './context.js';

export interface StyleProfileInput {
  tenantId: string;
  summary: string;
  traits: Record<string, unknown>;
  examples: { lead: string; reply: string }[];
  sourceConversationIds: string[];
  activate: boolean;
}

export type StyleProfileView = Omit<AgentStyleProfile, 'tenantId'>;
const view = ({ tenantId: _t, ...rest }: AgentStyleProfile): StyleProfileView => rest;

async function latest(db: DbOrTx, tenantId: string, status: 'active' | 'proposed') {
  const [row] = await db
    .select()
    .from(agentStyleProfiles)
    .where(and(eq(agentStyleProfiles.tenantId, tenantId), eq(agentStyleProfiles.status, status)))
    .orderBy(desc(agentStyleProfiles.version))
    .limit(1);
  return row ?? null;
}

export async function getStyleProfiles(db: DbOrTx, tenantId: string) {
  const [active, proposed] = await Promise.all([latest(db, tenantId, 'active'), latest(db, tenantId, 'proposed')]);
  return { active: active && view(active), proposed: proposed && view(proposed) };
}

/** Active style for the turn context: summary + examples only. */
export async function activeStyleForContext(db: DbOrTx, tenantId: string) {
  const row = await latest(db, tenantId, 'active');
  return row ? { summary: row.summary, examples: row.examples.map((e) => ({ lead: e.lead, reply: e.reply })) } : null;
}

async function retireActive(tx: DbOrTx, tenantId: string) {
  await tx
    .update(agentStyleProfiles)
    .set({ status: 'retired', updatedAt: sql`now()` })
    .where(and(eq(agentStyleProfiles.tenantId, tenantId), eq(agentStyleProfiles.status, 'active')));
}

const piiRefused = (err: unknown) =>
  pgErrorCode(err) === PG.checkViolation ? new AppError('UNPROCESSABLE', 'Estilo recusado (dado pessoal ou resumo vazio)') : err;

/** Agent-worker: records a mined style; `activate` only takes effect in learning mode auto. */
export async function createStyleProfile(ctx: ServiceCtx, input: StyleProfileInput) {
  const { tenantId } = input;
  // No digits, amounts, contact or health data anywhere in the style (summary, traits, examples).
  const texts = [
    input.summary,
    ...Object.entries(input.traits).flatMap(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]),
    ...input.examples.flatMap((e) => [e.lead, e.reply]),
  ];
  if (!texts.every((t) => isStyleSafe(t))) throw new AppError('UNPROCESSABLE', 'Estilo recusado: não pode ter números, valores, dados pessoais ou de saúde');
  try {
    return await ctx.db.transaction(async (tx) => {
      await lockTenant(tx, tenantId);
      const activate = input.activate && (await getLearning(tx, tenantId)).mode === 'auto';
      const [max] = await tx
        .select({ v: sql<number>`coalesce(max(${agentStyleProfiles.version}), 0)::int` })
        .from(agentStyleProfiles)
        .where(eq(agentStyleProfiles.tenantId, tenantId));
      if (activate) await retireActive(tx, tenantId);
      const [row] = await tx
        .insert(agentStyleProfiles)
        .values({
          tenantId,
          version: Number(max?.v ?? 0) + 1,
          status: activate ? 'active' : 'proposed',
          summary: input.summary,
          traits: input.traits,
          examples: input.examples,
          sourceConversationIds: input.sourceConversationIds,
          ...(activate ? { activatedAt: sql`now()` } : {}),
        })
        .returning({ id: agentStyleProfiles.id, version: agentStyleProfiles.version, status: agentStyleProfiles.status });
      if (!row) throw new AppError('INTERNAL_ERROR', 'style profile insert failed');
      return row;
    });
  } catch (err) {
    throw piiRefused(err);
  }
}

async function lockProposed(tx: DbOrTx, tenantId: string, id: string) {
  const [row] = await tx
    .select()
    .from(agentStyleProfiles)
    .where(and(eq(agentStyleProfiles.tenantId, tenantId), eq(agentStyleProfiles.id, id)))
    .for('update');
  if (!row) throw notFound('Estilo');
  if (row.status !== 'proposed') throw conflict(`Estilo em ${row.status} não pode ser revisado`);
  return row;
}

/** Admin/manager approves a proposed style: it becomes active and the previous one is retired. */
export async function approveStyleProfile(ctx: ServiceCtx, tenantId: string, id: string, userId: string) {
  return ctx.db.transaction(async (tx) => {
    await lockTenant(tx, tenantId);
    await lockProposed(tx, tenantId, id);
    await retireActive(tx, tenantId);
    const [row] = await tx
      .update(agentStyleProfiles)
      .set({ status: 'active', approvedBy: userId, activatedAt: sql`now()`, updatedAt: sql`now()` })
      .where(eq(agentStyleProfiles.id, id))
      .returning();
    return view(row!);
  });
}

export async function rejectStyleProfile(ctx: ServiceCtx, tenantId: string, id: string) {
  return ctx.db.transaction(async (tx) => {
    await lockProposed(tx, tenantId, id);
    const [row] = await tx
      .update(agentStyleProfiles)
      .set({ status: 'rejected', updatedAt: sql`now()` })
      .where(eq(agentStyleProfiles.id, id))
      .returning();
    return view(row!);
  });
}
