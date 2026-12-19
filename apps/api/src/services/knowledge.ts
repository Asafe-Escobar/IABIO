import { and, count, desc, eq, ilike, knowledgeDocs, sql, type KnowledgeDoc } from '@crm/db';
import { notFound } from '../errors.js';
import { safeJobId } from '../lib/queue.js';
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

async function notify(ctx: ServiceCtx, job: KnowledgeDocChangedJob, version: Date) {
  await ctx.publisher.publish(KNOWLEDGE_QUEUE, KNOWLEDGE_JOB, job, {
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
  const [row] = await ctx.db
    .insert(knowledgeDocs)
    .values({ tenantId, title: input.title, content: input.content, sourceUrl: input.sourceUrl ?? null, active: input.active ?? true })
    .returning();
  if (!row) throw new Error('knowledge doc insert failed');
  await notify(ctx, { tenantId, docId: row.id, action: 'upsert' }, row.updatedAt);
  return row;
}

export async function updateDoc(ctx: ServiceCtx, tenantId: string, id: string, input: Partial<DocInput>): Promise<KnowledgeDoc> {
  const [row] = await ctx.db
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
  await notify(ctx, { tenantId, docId: row.id, action: 'upsert' }, row.updatedAt);
  return row;
}

export async function deleteDoc(ctx: ServiceCtx, tenantId: string, id: string): Promise<void> {
  const [row] = await ctx.db
    .delete(knowledgeDocs)
    .where(and(eq(knowledgeDocs.tenantId, tenantId), eq(knowledgeDocs.id, id)))
    .returning({ id: knowledgeDocs.id });
  if (!row) throw notFound('Documento');
  // chunks go with the doc (FK cascade); the worker only needs to drop caches
  await notify(ctx, { tenantId, docId: id, action: 'delete' }, new Date());
}
