/**
 * pgvector similarity queries (cosine) for the agent brain. All of them filter
 * by tenant. The HNSW indexes are global, so the tenant filter runs after the
 * ANN scan; with many tenants a small tenant could get fewer than `limit` rows.
 * So by default each search runs in its own transaction (a savepoint when the
 * caller is already in one) with `SET LOCAL hnsw.iterative_scan = relaxed_order`
 * (pgvector >= 0.8; dev uses 1.0). Pass `iterativeScan: false` to skip it.
 */
import { and, asc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import type { BrainEntryStatus, BrainEntryType } from '@crm/shared';
import type { DbOrTx } from './client.js';
import { brainEntries, brainExamples, EMBEDDING_DIMENSIONS, knowledgeChunks, knowledgeDocs } from './schema/tables.js';

export interface VectorQuery {
  tenantId: string;
  embedding: number[];
  limit?: number;
  /** Drop hits below this cosine similarity (−1..1). */
  minSimilarity?: number;
  /** Default true: run with `SET LOCAL hnsw.iterative_scan = relaxed_order` (pgvector >= 0.8). */
  iterativeScan?: boolean;
}

export interface KnowledgeHit {
  kind: 'chunk' | 'fact';
  id: string;
  /** knowledge_docs.id for chunks, null for facts. */
  docId: string | null;
  title: string | null;
  content: string;
  similarity: number;
}

function checkEmbedding(embedding: number[]): string {
  if (embedding.length !== EMBEDDING_DIMENSIONS) {
    throw new Error(`embedding must have ${EMBEDDING_DIMENSIONS} dimensions, got ${embedding.length}`);
  }
  if (!embedding.every(Number.isFinite)) throw new Error('embedding has non-finite values');
  return `[${embedding.join(',')}]`;
}

/** Runs `fn` with iterative HNSW scan enabled for its own transaction/savepoint only. */
async function withScan<T>(db: DbOrTx, q: VectorQuery, fn: (db: DbOrTx) => Promise<T>): Promise<T> {
  if (q.iterativeScan === false) return fn(db);
  return db.transaction(async (tx) => {
    await tx.execute(sql`set local hnsw.iterative_scan = relaxed_order`);
    return fn(tx);
  });
}

const distance = (column: unknown, literal: string) => sql<number>`(${column} <=> ${literal}::vector)`;

/**
 * `search_knowledge`: active knowledge chunks + approved `fact` entries, merged
 * by similarity (default top 5).
 */
export async function searchKnowledge(db: DbOrTx, q: VectorQuery & { includeFacts?: boolean }): Promise<KnowledgeHit[]> {
  const literal = checkEmbedding(q.embedding);
  return withScan(db, q, (db) => knowledgeQuery(db, q, literal));
}

async function knowledgeQuery(db: DbOrTx, q: VectorQuery & { includeFacts?: boolean }, literal: string): Promise<KnowledgeHit[]> {
  const limit = q.limit ?? 5;

  const chunkDist = distance(knowledgeChunks.embedding, literal);
  const chunks = await db
    .select({
      id: knowledgeChunks.id,
      docId: knowledgeChunks.docId,
      title: knowledgeDocs.title,
      content: knowledgeChunks.chunk,
      distance: chunkDist,
    })
    .from(knowledgeChunks)
    .innerJoin(
      knowledgeDocs,
      and(eq(knowledgeDocs.tenantId, knowledgeChunks.tenantId), eq(knowledgeDocs.id, knowledgeChunks.docId)),
    )
    .where(and(eq(knowledgeChunks.tenantId, q.tenantId), eq(knowledgeDocs.active, true), isNotNull(knowledgeChunks.embedding)))
    .orderBy(asc(chunkDist))
    .limit(limit);

  const facts =
    q.includeFacts === false
      ? []
      : await brainEntriesQuery(db, { ...q, types: ['fact'], statuses: ['approved'], limit }, literal);

  const hits: KnowledgeHit[] = [
    ...chunks.map((c) => ({
      kind: 'chunk' as const,
      id: c.id,
      docId: c.docId,
      title: c.title,
      content: c.content,
      similarity: 1 - Number(c.distance),
    })),
    ...facts.map((f) => ({ kind: 'fact' as const, id: f.id, docId: null, title: f.title, content: f.content, similarity: f.similarity })),
  ];
  return hits
    .filter((h) => q.minSimilarity === undefined || h.similarity >= q.minSimilarity)
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, limit);
}

export interface BrainEntryHit {
  id: string;
  type: BrainEntryType;
  status: BrainEntryStatus;
  title: string | null;
  content: string;
  evidenceCount: number;
  similarity: number;
}

/** Nearest brain entries (mining dedupe, fact search). Defaults: any type/status, top 5. */
export async function similarBrainEntries(
  db: DbOrTx,
  q: VectorQuery & { types?: BrainEntryType[]; statuses?: BrainEntryStatus[] },
): Promise<BrainEntryHit[]> {
  const literal = checkEmbedding(q.embedding);
  return withScan(db, q, (db) => brainEntriesQuery(db, q, literal));
}

async function brainEntriesQuery(
  db: DbOrTx,
  q: VectorQuery & { types?: BrainEntryType[]; statuses?: BrainEntryStatus[] },
  literal: string,
): Promise<BrainEntryHit[]> {
  const dist = distance(brainEntries.embedding, literal);
  const rows = await db
    .select({
      id: brainEntries.id,
      type: brainEntries.type,
      status: brainEntries.status,
      title: brainEntries.title,
      content: brainEntries.content,
      evidenceCount: brainEntries.evidenceCount,
      distance: dist,
    })
    .from(brainEntries)
    .where(
      and(
        eq(brainEntries.tenantId, q.tenantId),
        isNotNull(brainEntries.embedding),
        q.types?.length ? inArray(brainEntries.type, q.types) : undefined,
        q.statuses?.length ? inArray(brainEntries.status, q.statuses) : undefined,
      ),
    )
    .orderBy(asc(dist))
    .limit(q.limit ?? 5);
  return rows
    .map(({ distance: d, ...r }) => ({ ...r, similarity: 1 - Number(d) }))
    .filter((h) => q.minSimilarity === undefined || h.similarity >= q.minSimilarity);
}

export interface BrainExampleHit {
  id: string;
  entryId: string | null;
  content: string;
  outcome: (typeof brainExamples.$inferSelect)['outcome'];
  similarity: number;
}

/** 2–3 active examples closest to the current conversation (default 3). */
export async function similarBrainExamples(db: DbOrTx, q: VectorQuery): Promise<BrainExampleHit[]> {
  const literal = checkEmbedding(q.embedding);
  return withScan(db, q, (db) => brainExamplesQuery(db, q, literal));
}

async function brainExamplesQuery(db: DbOrTx, q: VectorQuery, literal: string): Promise<BrainExampleHit[]> {
  const dist = distance(brainExamples.embedding, literal);
  const rows = await db
    .select({
      id: brainExamples.id,
      entryId: brainExamples.entryId,
      content: brainExamples.content,
      outcome: brainExamples.outcome,
      distance: dist,
    })
    .from(brainExamples)
    .where(
      and(
        eq(brainExamples.tenantId, q.tenantId),
        eq(brainExamples.active, true),
        isNotNull(brainExamples.embedding),
        // Examples tied to an entry only count while that entry is approved.
        sql`(${brainExamples.entryId} is null or exists (
          select 1 from ${brainEntries}
          where ${brainEntries.tenantId} = ${brainExamples.tenantId}
            and ${brainEntries.id} = ${brainExamples.entryId}
            and ${brainEntries.status} = 'approved'))`,
      ),
    )
    .orderBy(asc(dist))
    .limit(q.limit ?? 3);
  return rows
    .map(({ distance: d, ...r }) => ({ ...r, similarity: 1 - Number(d) }))
    .filter((h) => q.minSimilarity === undefined || h.similarity >= q.minSimilarity);
}
