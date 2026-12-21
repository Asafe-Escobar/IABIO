/**
 * Reports (per tenant, per period): volume of conversations and messages, lead acquisition and
 * opt-outs, pipeline stages, handoffs and AI usage/cost. Every query is scoped by tenant_id.
 */
import { sql } from '@crm/db';
import { z } from 'zod';
import type { Db } from '../db.js';
import { AppError } from '../errors.js';
import { rowsOf } from '../lib/db-rows.js';

export const MAX_REPORT_RANGE_DAYS = 366;

export interface ReportRange {
  from: Date;
  to: Date;
}

/** Default: last 30 days ending at `to` (now). Validates order and caps the range at 366 days. */
export function parseReportRange(q: { from?: string | undefined; to?: string | undefined }, now: Date = new Date()): ReportRange {
  const to = q.to ? new Date(q.to) : now;
  const from = q.from ? new Date(q.from) : new Date(to.getTime() - 30 * 86_400_000);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw new AppError('UNPROCESSABLE', 'Período inválido: use datas ISO 8601 em from/to');
  if (from >= to) throw new AppError('UNPROCESSABLE', 'from deve ser anterior a to');
  if (to.getTime() - from.getTime() > MAX_REPORT_RANGE_DAYS * 86_400_000) throw new AppError('UNPROCESSABLE', `Período máximo de ${MAX_REPORT_RANGE_DAYS} dias`);
  return { from, to };
}

const outboundDeltaSchema = z.object({
  total: z.number().int(),
  queued: z.number().int(),
  sent: z.number().int(),
  delivered: z.number().int(),
  read: z.number().int(),
  failed: z.number().int(),
  blocked: z.number().int(),
});

export const reportOverviewSchema = z.object({
  period: z.object({ from: z.iso.datetime(), to: z.iso.datetime() }),
  conversations: z.object({
    total: z.number().int(),
    byStatus: z.object({ ai: z.number().int(), human: z.number().int(), closed: z.number().int() }),
  }),
  messages: z.object({
    inbound: z.number().int(),
    outbound: outboundDeltaSchema,
  }),
  contacts: z.object({
    new: z.number().int(),
    optedOutInPeriod: z.number().int(),
  }),
  opportunities: z.object({
    total: z.number().int(),
    byStage: z.record(z.string(), z.number().int()),
    qualified: z.number().int(),
    won: z.number().int(),
    lost: z.number().int(),
    disqualified: z.number().int(),
  }),
  handoffs: z.object({ total: z.number().int(), accepted: z.number().int(), pending: z.number().int() }),
  ai: z.object({
    runs: z.number().int(),
    errors: z.number().int(),
    costUsd: z.number(),
    tokensIn: z.number().int(),
    tokensOut: z.number().int(),
  }),
});
export type ReportOverview = z.infer<typeof reportOverviewSchema>;

/** Stages that mean the lead passed qualification. */
const QUALIFIED_STAGES = new Set(['QUALIFIED', 'WITH_HUMAN', 'PROPOSAL_OR_SCHEDULED', 'WON']);

export async function reportOverview(db: Db, tenantId: string, range: ReportRange): Promise<ReportOverview> {
  const from = range.from.toISOString();
  const to = range.to.toISOString();
  const window = sql`created_at >= ${from}::timestamptz and created_at < ${to}::timestamptz`;
  const [convRows, msgRows, contactRows, oppRows, handoffRows, runRows] = await Promise.all([
    db.execute(sql`select status, count(*)::int as n from conversations where tenant_id = ${tenantId} and ${window} group by status`),
    db.execute(sql`select direction, delivery_status as status, count(*)::int as n from messages where tenant_id = ${tenantId} and ${window} group by direction, delivery_status`),
    db.execute(
      sql`select count(*)::int as total,
                 count(*) filter (where opted_out_at >= ${from}::timestamptz and opted_out_at < ${to}::timestamptz)::int as opted_out
          from contacts where tenant_id = ${tenantId} and ${window}`,
    ),
    db.execute(sql`select stage, count(*)::int as n from opportunities where tenant_id = ${tenantId} and ${window} group by stage`),
    db.execute(
      sql`select count(*)::int as total, count(*) filter (where accepted_at is not null)::int as accepted
          from handoffs where tenant_id = ${tenantId} and ${window}`,
    ),
    db.execute(
      sql`select count(*)::int as runs,
                 count(*) filter (where status = 'error')::int as errors,
                 coalesce(sum(cost_usd), 0)::float8 as cost_usd,
                 coalesce(sum(tokens_in), 0)::int as tokens_in,
                 coalesce(sum(tokens_out), 0)::int as tokens_out
          from agent_runs where tenant_id = ${tenantId} and ${window}`,
    ),
  ]);

  const byStatus = { ai: 0, human: 0, closed: 0 };
  let conversationsTotal = 0;
  for (const r of rowsOf<{ status: string; n: number }>(convRows)) {
    conversationsTotal += r.n;
    if (r.status === 'ai' || r.status === 'human' || r.status === 'closed') byStatus[r.status] += r.n;
  }

  const outbound = { total: 0, queued: 0, sent: 0, delivered: 0, read: 0, failed: 0, blocked: 0 };
  let inbound = 0;
  for (const r of rowsOf<{ direction: string; status: string; n: number }>(msgRows)) {
    if (r.direction === 'inbound') {
      inbound += r.n;
      continue;
    }
    outbound.total += r.n;
    if (r.status === 'queued' || r.status === 'sent' || r.status === 'delivered' || r.status === 'read' || r.status === 'failed' || r.status === 'blocked') {
      outbound[r.status] += r.n;
    }
  }

  const c = rowsOf<{ total: number; opted_out: number }>(contactRows)[0] ?? { total: 0, opted_out: 0 };

  const byStage: Record<string, number> = {};
  let opportunitiesTotal = 0;
  let qualified = 0;
  for (const r of rowsOf<{ stage: string; n: number }>(oppRows)) {
    byStage[r.stage] = r.n;
    opportunitiesTotal += r.n;
    if (QUALIFIED_STAGES.has(r.stage)) qualified += r.n;
  }

  const h = rowsOf<{ total: number; accepted: number }>(handoffRows)[0] ?? { total: 0, accepted: 0 };
  const a = rowsOf<{ runs: number; errors: number; cost_usd: number; tokens_in: number; tokens_out: number }>(runRows)[0] ?? {
    runs: 0,
    errors: 0,
    cost_usd: 0,
    tokens_in: 0,
    tokens_out: 0,
  };

  return {
    period: { from: range.from.toISOString(), to: range.to.toISOString() },
    conversations: { total: conversationsTotal, byStatus },
    messages: { inbound, outbound },
    contacts: { new: c.total, optedOutInPeriod: c.opted_out },
    opportunities: {
      total: opportunitiesTotal,
      byStage,
      qualified,
      won: byStage.WON ?? 0,
      lost: byStage.LOST ?? 0,
      disqualified: byStage.DISQUALIFIED ?? 0,
    },
    handoffs: { total: h.total, accepted: h.accepted, pending: h.total - h.accepted },
    ai: { runs: a.runs, errors: a.errors, costUsd: a.cost_usd, tokensIn: a.tokens_in, tokensOut: a.tokens_out },
  };
}
