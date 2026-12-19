/**
 * Knowledge index inside the API: the outbox jobs of queue `knowledge` are handled here, in the
 * relay's transaction (no worker consumes that queue). Documents are chunked and embedded with
 * OpenAI text-embedding-3-small at 1024 dimensions, the same model the agent-worker uses for
 * queries (`OpenAIEmbedder` from @crm/agent-core); facts without an embedding get one.
 * Errors throw, so the outbox retries with backoff.
 */
import { OpenAIEmbedder, type Embedder } from '@crm/agent-core';
import { and, brainEntries, brainExamples, eq, isNull, knowledgeChunks, knowledgeDocs, type Database, type DbOrTx } from '@crm/db';
import type { EncryptionKey } from '@crm/shared';
import { QUEUES } from '@crm/shared';
import { addOutboxEvent } from '../lib/outbox.js';
import type { JobPublisher } from '../lib/queue.js';
import { safeJobId } from '../lib/queue.js';
import { openaiKeyFor } from './connectors.js';

/** Embedder of a tenant (its own OpenAI key or the platform's). */
export type EmbedderFor = (tenantId: string) => Promise<Embedder>;

/** Production embedder: OpenAI with the tenant's own key, else the platform's (OPENAI_API_KEY). */
export function openaiEmbedderFor(db: DbOrTx, keys: EncryptionKey[], platformKey: string | undefined): EmbedderFor {
  return async (tenantId) => {
    const apiKey = await openaiKeyFor(db, keys, tenantId, platformKey);
    if (!apiKey) throw new Error('no OpenAI key for embeddings: set OPENAI_API_KEY or the tenant connector');
    return new OpenAIEmbedder({ apiKey });
  };
}

export const BRAIN_ENTRY_EMBED_JOB = 'brain.entry_embed';
const CHUNK_CHARS = 1_500;
const CHUNK_OVERLAP = 200;

/** Splits on paragraph/sentence boundaries into ~1500-char chunks with a small overlap. */
export function chunkText(text: string): string[] {
  const clean = text.replace(/\r\n/g, '\n').trim();
  if (!clean) return [];
  const chunks: string[] = [];
  let start = 0;
  while (start < clean.length) {
    let end = Math.min(start + CHUNK_CHARS, clean.length);
    if (end < clean.length) {
      const window = clean.slice(start, end);
      const cut = Math.max(window.lastIndexOf('\n\n'), window.lastIndexOf('. '), window.lastIndexOf('\n'));
      if (cut > CHUNK_CHARS / 2) end = start + cut + 1;
    }
    const piece = clean.slice(start, end).trim();
    if (piece) chunks.push(piece);
    if (end >= clean.length) break;
    start = Math.max(end - CHUNK_OVERLAP, start + 1);
  }
  return chunks;
}

/** Re-chunks and re-embeds one doc (inactive or deleted: its chunks are removed). */
export async function indexKnowledgeDoc(db: DbOrTx, embedderFor: EmbedderFor, tenantId: string, docId: string) {
  const [doc] = await db.select().from(knowledgeDocs).where(and(eq(knowledgeDocs.tenantId, tenantId), eq(knowledgeDocs.id, docId)));
  const pieces = doc?.active ? chunkText(`${doc.title}\n\n${doc.content}`) : [];
  const vectors = pieces.length ? await (await embedderFor(tenantId)).embed(pieces, 'document') : [];
  await db.delete(knowledgeChunks).where(and(eq(knowledgeChunks.tenantId, tenantId), eq(knowledgeChunks.docId, docId)));
  if (pieces.length) {
    await db.insert(knowledgeChunks).values(pieces.map((chunk, i) => ({ tenantId, docId, chunkIndex: i, chunk, embedding: vectors[i]! })));
  }
  return pieces.length;
}

const entryText = (e: { title: string | null; content: string }) => (e.title ? `${e.title}\n${e.content}` : e.content);

/** Embeds a brain entry that has none (a fact written by a manager). */
export async function embedBrainEntry(db: DbOrTx, embedderFor: EmbedderFor, tenantId: string, entryId: string) {
  const [e] = await db
    .select({ title: brainEntries.title, content: brainEntries.content })
    .from(brainEntries)
    .where(and(eq(brainEntries.tenantId, tenantId), eq(brainEntries.id, entryId), isNull(brainEntries.embedding)));
  if (!e) return;
  const [v] = await (await embedderFor(tenantId)).embed([entryText(e)], 'document');
  await db.update(brainEntries).set({ embedding: v! }).where(and(eq(brainEntries.tenantId, tenantId), eq(brainEntries.id, entryId)));
}

/** Outbox write (caller's transaction): embed this entry after commit. */
export function brainEntryEmbedEvent(tx: DbOrTx, tenantId: string, entryId: string) {
  return addOutboxEvent(tx, { tenantId, queue: QUEUES.knowledge, name: BRAIN_ENTRY_EMBED_JOB, payload: { tenantId, entryId }, jobId: safeJobId('bemb', entryId) });
}

/** Publisher wrapper: queue `knowledge` is handled in-process (in the relay's transaction). */
export function knowledgeIndexPublisher(inner: JobPublisher, db: Database, embedderFor: EmbedderFor): JobPublisher {
  return {
    async publish(queue, name, data, opts) {
      if (queue !== QUEUES.knowledge) return inner.publish(queue, name, data, opts);
      const d = data as { tenantId: string; docId?: string; entryId?: string };
      const tx = opts?.tx ?? db;
      if (name === BRAIN_ENTRY_EMBED_JOB && d.entryId) await embedBrainEntry(tx, embedderFor, d.tenantId, d.entryId);
      else if (d.docId) await indexKnowledgeDoc(tx, embedderFor, d.tenantId, d.docId);
      return { jobId: opts?.jobId ?? '' };
    },
    ping: () => inner.ping(),
    close: () => inner.close(),
  };
}

/**
 * Re-embeds everything with the current model (switch from Voyage to OpenAI): every doc's chunks,
 * every brain entry and every example. Per tenant, in small batches; returns the counts.
 */
export async function reindexEmbeddings(db: Database, embedderFor: EmbedderFor, opts: { tenantId?: string; log?: (msg: string) => void } = {}) {
  const log = opts.log ?? (() => {});
  const byTenant = <T extends { tenantId: string }>(rows: T[]) => rows.filter((r) => !opts.tenantId || r.tenantId === opts.tenantId);
  const counts = { docs: 0, chunks: 0, entries: 0, examples: 0 };

  for (const d of byTenant(await db.select({ id: knowledgeDocs.id, tenantId: knowledgeDocs.tenantId }).from(knowledgeDocs))) {
    counts.chunks += await db.transaction((tx) => indexKnowledgeDoc(tx, embedderFor, d.tenantId, d.id));
    counts.docs++;
  }
  log(`docs: ${counts.docs}, chunks: ${counts.chunks}`);

  const entries = byTenant(await db.select({ id: brainEntries.id, tenantId: brainEntries.tenantId, title: brainEntries.title, content: brainEntries.content }).from(brainEntries));
  for (const batch of batches(entries, 64)) {
    const vectors = await (await embedderFor(batch[0]!.tenantId)).embed(batch.map(entryText), 'document');
    for (const [i, e] of batch.entries()) await db.update(brainEntries).set({ embedding: vectors[i]! }).where(eq(brainEntries.id, e.id));
    counts.entries += batch.length;
  }
  log(`brain entries: ${counts.entries}`);

  const examples = byTenant(await db.select({ id: brainExamples.id, tenantId: brainExamples.tenantId, content: brainExamples.content }).from(brainExamples));
  for (const batch of batches(examples, 64)) {
    const vectors = await (await embedderFor(batch[0]!.tenantId)).embed(batch.map((e) => e.content), 'document');
    for (const [i, e] of batch.entries()) await db.update(brainExamples).set({ embedding: vectors[i]! }).where(eq(brainExamples.id, e.id));
    counts.examples += batch.length;
  }
  log(`brain examples: ${counts.examples}`);
  return counts;
}

/** Batches of one tenant each (a tenant may use its own key). */
function batches<T extends { tenantId: string }>(rows: T[], size: number): T[][] {
  const out: T[][] = [];
  const sorted = [...rows].sort((a, b) => a.tenantId.localeCompare(b.tenantId));
  for (const r of sorted) {
    const last = out.at(-1);
    if (last && last.length < size && last[0]!.tenantId === r.tenantId) last.push(r);
    else out.push([r]);
  }
  return out;
}

