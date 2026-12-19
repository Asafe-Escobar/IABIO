import { and, count, desc, eq, ilike, knowledgeDocs, sql, type KnowledgeDoc } from '@crm/db';
import { notFound } from '../errors.js';
import type { DbOrTx } from '@crm/db';
import { addOutboxEvent } from '../lib/outbox.js';
import { safeJobId } from '../lib/queue.js';
import { logAccess, type AccessClient } from './access-logs.js';
import type { ServiceCtx } from './context.js';

/**
 * Queue consumed by the embedding worker: (re)chunks and embeds a doc into knowledge_chunks.
 * Not in @crm/shared QUEUES yet (asked Forja); kept here until then.
 */
export const KNOWLEDGE_QUEUE = 'knowledge';
export const KNOWLEDGE_JOB = 'knowledge.doc_changed';

export interface KnowledgeDocChangedJob {
  tenantId: string;
  docId: string;
  action: 'upsert' | 'delete';
}

/** Outbox write in the caller's transaction: the embedding worker never misses a change. */
function notify(tx: DbOrTx, job: KnowledgeDocChangedJob, version: Date) {
  return addOutboxEvent(tx, {
    tenantId: job.tenantId,
    queue: KNOWLEDGE_QUEUE,
    name: KNOWLEDGE_JOB,
    payload: job,
    jobId: safeJobId('kdoc', job.docId, job.action, String(version.getTime())),
  });
}

export async function listDocs(ctx: ServiceCtx, tenantId: string, f: { q?: string | undefined; active?: boolean | undefined; limit: number; offset: number }) {
  const conds = [eq(knowledgeDocs.tenantId, tenantId)];
  if (f.q) conds.push(ilike(knowledgeDocs.title, `%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`));
  if (f.active !== undefined) conds.push(eq(knowledgeDocs.active, f.active));
  const where = and(...conds);
  const [items, [total]] = await Promise.all([
    ctx.db.select().from(knowledgeDocs).where(where).orderBy(desc(knowledgeDocs.updatedAt)).limit(f.limit).offset(f.offset),
    ctx.db.select({ n: count() }).from(knowledgeDocs).where(where),
  ]);
  return { items, total: total?.n ?? 0 };
}

export async function getDoc(ctx: ServiceCtx, tenantId: string, id: string): Promise<KnowledgeDoc> {
  const [row] = await ctx.db.select().from(knowledgeDocs).where(and(eq(knowledgeDocs.tenantId, tenantId), eq(knowledgeDocs.id, id)));
  if (!row) throw notFound('Documento');
  return row;
}

export interface DocInput {
  title: string;
  content: string;
  sourceUrl?: string | null | undefined;
  active?: boolean | undefined;
}

export async function createDoc(ctx: ServiceCtx, tenantId: string, input: DocInput): Promise<KnowledgeDoc> {
  const { row, outboxId } = await ctx.db.transaction(async (tx) => {
    const [row] = await tx
      .insert(knowledgeDocs)
      .values({ tenantId, title: input.title, content: input.content, sourceUrl: input.sourceUrl ?? null, active: input.active ?? true })
      .returning();
    if (!row) throw new Error('knowledge doc insert failed');
    return { row, outboxId: await notify(tx, { tenantId, docId: row.id, action: 'upsert' }, row.updatedAt) };
  });
  await ctx.outbox.flush([outboxId]);
  return row;
}

export async function updateDoc(ctx: ServiceCtx, tenantId: string, id: string, input: Partial<DocInput>): Promise<KnowledgeDoc> {
  const { row, outboxId } = await ctx.db.transaction(async (tx) => {
    const [row] = await tx
      .update(knowledgeDocs)
      .set({
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.content !== undefined ? { content: input.content } : {}),
        ...(input.sourceUrl !== undefined ? { sourceUrl: input.sourceUrl } : {}),
        ...(input.active !== undefined ? { active: input.active } : {}),
        updatedAt: sql`now()`,
      })
      .where(and(eq(knowledgeDocs.tenantId, tenantId), eq(knowledgeDocs.id, id)))
      .returning();
    if (!row) throw notFound('Documento');
    return { row, outboxId: await notify(tx, { tenantId, docId: row.id, action: 'upsert' }, row.updatedAt) };
  });
  await ctx.outbox.flush([outboxId]);
  return row;
}

export async function deleteDoc(ctx: ServiceCtx, tenantId: string, id: string, client?: AccessClient): Promise<void> {
  const outboxId = await ctx.db.transaction(async (tx) => {
    const [row] = await tx
      .delete(knowledgeDocs)
      .where(and(eq(knowledgeDocs.tenantId, tenantId), eq(knowledgeDocs.id, id)))
      .returning({ id: knowledgeDocs.id });
    if (!row) throw notFound('Documento');
    if (client) await logAccess(tx, tenantId, client, 'delete', 'knowledge_doc', id);
    // chunks go with the doc (FK cascade); the worker only needs to drop caches
    return notify(tx, { tenantId, docId: id, action: 'delete' }, new Date());
  });
  await ctx.outbox.flush([outboxId]);
}
