/**
 * Daily mining support for the agent-worker (docs/agent-brain.md §7): which tenants to
 * mine, the day's conversations (anonymised), dedupe by similarity, proposed entries
 * and evidence. Mined entries are `proposed`; only playbook/example may be approved
 * without a human, and only when the tenant's learning mode allows it.
 */
import {
  and,
  brainEntries,
  brainExamples,
  conversations,
  contacts,
  desc,
  eq,
  handoffs,
  inArray,
  messages,
  opportunities,
  similarBrainEntries,
  sql,
  tenants,
  type DbOrTx,
} from '@crm/db';
import {
  canAutoApprove,
  learningSettingsSchema,
  type BrainEntryType,
  type BrainExampleOutcome,
  type PipelineStage,
} from '@crm/shared';
import { AppError, conflict, notFound } from '../errors.js';
import { PG, pgErrorCode } from '../lib/pg-errors.js';
import { approveLocked, lockTenant, type BrainEntry } from './brain.js';
import type { ServiceCtx } from './context.js';

const DAY_LIMIT = 50;
const MESSAGES_PER_CONVERSATION = 40;
const MAX_EVIDENCE_IDS = 100;
const POSITIVE: readonly BrainExampleOutcome[] = ['qualified', 'scheduled', 'won'];

const STAGE_OUTCOME: Partial<Record<PipelineStage, BrainExampleOutcome>> = {
  QUALIFIED: 'qualified',
  PROPOSAL_OR_SCHEDULED: 'scheduled',
  WON: 'won',
  LOST: 'lost',
  DISQUALIFIED: 'disqualified',
};

export async function learningTenants(db: DbOrTx) {
  const rows = await db
    .select({ id: tenants.id, timezone: tenants.timezone, agentConfig: tenants.agentConfig })
    .from(tenants)
    .where(eq(tenants.aiEnabled, true));
  return rows.map((t) => ({ tenantId: t.id, timezone: t.timezone, learning: learningSettingsSchema.parse(t.agentConfig.learning ?? {}) }));
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Removes the lead's name, e-mails and phone-like digit runs from a message. */
export function anonymize(text: string, name: string | null): string {
  let out = text.replace(/[^\s@]+@[^\s@]+\.[a-z]{2,}/gi, '[email]').replace(/\+?\d[\d\s().-]{7,}\d/g, '[telefone]');
  const parts = (name ?? '').split(/\s+/).filter((p) => p.length >= 3);
  if (name?.trim()) out = out.replace(new RegExp(escapeRe(name.trim()), 'gi'), '[lead]');
  for (const p of parts) out = out.replace(new RegExp(`(?<![\\p{L}])${escapeRe(p)}(?![\\p{L}])`, 'giu'), '[lead]');
  return out;
}

/**
 * Conversations closed on `day` (tenant time zone) or whose contact's opportunity changed
 * stage that day; up to 50, no phone/e-mail/name.
 */
export async function learningConversations(db: DbOrTx, tenantId: string, day: string) {
  const [tenant] = await db.select({ tz: tenants.timezone }).from(tenants).where(eq(tenants.id, tenantId));
  if (!tenant) throw notFound('Tenant');
  const start = sql`(${day}::date::timestamp at time zone ${tenant.tz})`;
  const end = sql`((${day}::date + 1)::timestamp at time zone ${tenant.tz})`;
  const convs = await db
    .select({ id: conversations.id, contactId: conversations.contactId, status: conversations.status, name: contacts.name, optedOut: contacts.optedOut })
    .from(conversations)
    .innerJoin(contacts, and(eq(contacts.tenantId, conversations.tenantId), eq(contacts.id, conversations.contactId)))
    .where(
      and(
        eq(conversations.tenantId, tenantId),
        sql`(
          (${conversations.status} = 'closed' and ${conversations.updatedAt} >= ${start} and ${conversations.updatedAt} < ${end})
          or exists (select 1 from ${opportunities} o where o.tenant_id = ${conversations.tenantId}
                     and o.contact_id = ${conversations.contactId}
                     and o.stage_changed_at >= ${start} and o.stage_changed_at < ${end})
        )`,
      ),
    )
    .orderBy(desc(conversations.updatedAt))
    .limit(DAY_LIMIT);
  if (convs.length === 0) return { items: [], positiveRate: null };

  const ids = convs.map((c) => c.id);
  const contactIds = [...new Set(convs.map((c) => c.contactId))];
  const [opps, hand, msgs] = await Promise.all([
    db
      .select({ contactId: opportunities.contactId, stage: opportunities.stage, createdAt: opportunities.createdAt })
      .from(opportunities)
      .where(and(eq(opportunities.tenantId, tenantId), inArray(opportunities.contactId, contactIds)))
      .orderBy(desc(opportunities.createdAt)),
    db
      .selectDistinct({ conversationId: handoffs.conversationId })
      .from(handoffs)
      .where(and(eq(handoffs.tenantId, tenantId), inArray(handoffs.conversationId, ids))),
    db
      .select({
        conversationId: messages.conversationId,
        direction: messages.direction,
        author: messages.author,
        type: messages.type,
        text: messages.text,
        transcription: messages.transcription,
        createdAt: messages.createdAt,
        rn: sql<number>`row_number() over (partition by ${messages.conversationId} order by ${messages.createdAt} desc, ${messages.id} desc)`.as('rn'),
      })
      .from(messages)
      .where(and(eq(messages.tenantId, tenantId), inArray(messages.conversationId, ids))),
  ]);
  const handed = new Set(hand.map((h) => h.conversationId));

  const items = convs.map((c) => {
    const stage = opps.find((o) => o.contactId === c.contactId)?.stage;
    const outcome: BrainExampleOutcome | null = c.optedOut ? 'opted_out' : ((stage && STAGE_OUTCOME[stage]) ?? null);
    const history = msgs
      .filter((m) => m.conversationId === c.id && Number(m.rn) <= MESSAGES_PER_CONVERSATION)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((m) => {
        const raw = m.type === 'audio' ? (m.transcription ?? m.text) : m.text;
        return { direction: m.direction, author: m.author, text: raw ? anonymize(raw, c.name) : null };
      });
    return { id: c.id, outcome, hadHandoff: handed.has(c.id), messages: history };
  });
  const withOutcome = items.filter((i) => i.outcome);
  const positiveRate = withOutcome.length ? withOutcome.filter((i) => POSITIVE.includes(i.outcome as BrainExampleOutcome)).length / withOutcome.length : null;
  return { items, positiveRate };
}

/** Evidence as the worker sends and reads it. */
export interface MinedEvidence {
  conversationIds: string[];
  conversations: number;
  positive: number;
}

function evidenceOf(e: Pick<BrainEntry, 'evidence'>): MinedEvidence {
  const ev = e.evidence as { conversationIds?: string[]; counts?: Record<string, number> };
  return { conversationIds: ev.conversationIds ?? [], conversations: ev.counts?.conversations ?? 0, positive: ev.counts?.positive ?? 0 };
}

export async function similarEntries(db: DbOrTx, tenantId: string, embedding: number[], types: BrainEntryType[], limit: number) {
  const hits = await similarBrainEntries(db, { tenantId, embedding, limit, types, statuses: ['proposed', 'approved'] });
  if (hits.length === 0) return [];
  const rows = await db
    .select({ id: brainEntries.id, evidence: brainEntries.evidence })
    .from(brainEntries)
    .where(and(eq(brainEntries.tenantId, tenantId), inArray(brainEntries.id, hits.map((h) => h.id))));
  return hits.map((h) => ({
    id: h.id,
    type: h.type,
    status: h.status,
    content: h.content,
    similarity: h.similarity,
    evidence: evidenceOf(rows.find((r) => r.id === h.id) ?? { evidence: {} as BrainEntry['evidence'] }),
  }));
}

export interface MinedEntryInput {
  type: BrainEntryType;
  title: string;
  content: string;
  embedding: number[];
  evidence: MinedEvidence;
  example?: { outcome: BrainExampleOutcome; sourceConversationId: string } | undefined;
}

/** New `proposed` mined entry (+ its inactive example). PII in the text → 422 (DB check). */
export async function createMinedEntry(ctx: ServiceCtx, tenantId: string, input: MinedEntryInput) {
  try {
    return await ctx.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(brainEntries)
        .values({
          tenantId,
          type: input.type,
          status: 'proposed',
          source: 'mined',
          title: input.title,
          content: input.content,
          embedding: input.embedding,
          evidence: {
            conversationIds: input.evidence.conversationIds.slice(0, MAX_EVIDENCE_IDS),
            counts: { conversations: input.evidence.conversations, positive: input.evidence.positive },
            metrics: {},
          },
          evidenceCount: Math.max(1, input.evidence.conversations),
        })
        .returning({ id: brainEntries.id });
      if (!row) throw new AppError('INTERNAL_ERROR', 'brain entry insert failed');
      if (input.example) {
        await tx.insert(brainExamples).values({
          tenantId,
          entryId: row.id,
          sourceConversationId: input.example.sourceConversationId,
          content: input.content,
          embedding: input.embedding,
          outcome: input.example.outcome,
          active: false,
        });
      }
      return { id: row.id };
    });
  } catch (err) {
    const code = pgErrorCode(err);
    if (code === PG.checkViolation) throw new AppError('UNPROCESSABLE', 'Texto minerado recusado (dado pessoal ou vazio)');
    if (code === PG.foreignKeyViolation) throw new AppError('UNPROCESSABLE', 'Conversa de origem não encontrada');
    throw err;
  }
}

/**
 * Adds evidence (conversation ids merged, counts summed). `approve` approves through the
 * same path as the panel (new canary version), only when the type and the tenant's
 * learning mode allow it; otherwise it is ignored and the entry stays proposed.
 */
export async function addEvidence(
  ctx: ServiceCtx,
  tenantId: string,
  id: string,
  input: { conversationIds: string[]; counts: { conversations: number; positive: number }; approve?: boolean | undefined },
) {
  return ctx.db.transaction(async (tx) => {
    await lockTenant(tx, tenantId);
    const [e] = await tx
      .select()
      .from(brainEntries)
      .where(and(eq(brainEntries.tenantId, tenantId), eq(brainEntries.id, id)))
      .for('update');
    if (!e) throw notFound('Entrada do cérebro');
    if (e.status === 'rejected' || e.status === 'retired') throw conflict(`Entrada em ${e.status} não recebe evidência`);
    const cur = evidenceOf(e);
    const ids = [...new Set([...cur.conversationIds, ...input.conversationIds])].slice(0, MAX_EVIDENCE_IDS);
    const added = ids.length - cur.conversationIds.length;
    const ev = e.evidence as Record<string, unknown>;
    await tx
      .update(brainEntries)
      .set({
        evidence: {
          ...(ev as BrainEntry['evidence']),
          conversationIds: ids,
          counts: { ...((ev.counts as Record<string, number>) ?? {}), conversations: cur.conversations + input.counts.conversations, positive: cur.positive + input.counts.positive },
        },
        evidenceCount: e.evidenceCount + Math.max(added, 0),
        updatedAt: sql`now()`,
      })
      .where(eq(brainEntries.id, id));
    let status = e.status;
    if (input.approve && e.status === 'proposed') {
      const [t] = await tx.select({ cfg: tenants.agentConfig }).from(tenants).where(eq(tenants.id, tenantId));
      const mode = learningSettingsSchema.parse(t?.cfg.learning ?? {}).mode;
      if (canAutoApprove(e.type, mode)) {
        await approveLocked(tx, tenantId, e, null);
        status = 'approved';
      }
    }
    const [after] = await tx.select({ n: brainEntries.evidenceCount }).from(brainEntries).where(eq(brainEntries.id, id));
    return { evidenceCount: after?.n ?? e.evidenceCount, status };
  });
}
