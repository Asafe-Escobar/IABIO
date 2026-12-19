/**
 * Knowledge index inside the API: the outbox jobs of queue `knowledge` are handled here, in the
 * relay's transaction (no worker consumes that queue). Documents are chunked and embedded with
 * OpenAI text-embedding-3-small at 1024 dimensions, the same model the agent-worker uses for
 * queries (`OpenAIEmbedder` from @crm/agent-core); facts without an embedding get one.
 * Errors throw, so the outbox retries with backoff. A model change (EMBEDDING_MODEL_ID) is
 * caught at start: tenants indexed with another model are re-embedded (reindexEmbeddings).
 */
import { EMBEDDING_MODEL_ID, OpenAIEmbedder, type Embedder } from '@crm/agent-core';
import { and, brainEntries, brainExamples, eq, isNull, knowledgeChunks, knowledgeDocs, sql, tenants, type Database, type DbOrTx } from '@crm/db';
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
 * Re-embeds everything with the current model (EMBEDDING_MODEL_ID, e.g. after the switch from
 * Voyage): every doc's chunks, brain entry and example, tenant by tenant. The model id is then
 * recorded in tenants.agent_config.embeddingModel; `staleOnly` skips tenants already on it.
 */
export async function reindexEmbeddings(
  db: Database,
  embedderFor: EmbedderFor,
  opts: { tenantId?: string; staleOnly?: boolean; log?: (msg: string) => void } = {},
) {
  const log = opts.log ?? (() => {});
  const counts = { tenants: 0, docs: 0, chunks: 0, entries: 0, examples: 0 };
  const all = await db.select({ id: tenants.id, cfg: tenants.agentConfig }).from(tenants);
  const targets = all.filter(
    (t) => (!opts.tenantId || t.id === opts.tenantId) && !(opts.staleOnly && (t.cfg as { embeddingModel?: string }).embeddingModel === EMBEDDING_MODEL_ID),
  );
  for (const { id: tenantId } of targets) {
    for (const d of await db.select({ id: knowledgeDocs.id }).from(knowledgeDocs).where(eq(knowledgeDocs.tenantId, tenantId))) {
      counts.chunks += await db.transaction((tx) => indexKnowledgeDoc(tx, embedderFor, tenantId, d.id));
      counts.docs++;
    }
    const entries = await db.select({ id: brainEntries.id, title: brainEntries.title, content: brainEntries.content }).from(brainEntries).where(eq(brainEntries.tenantId, tenantId));
    for (let i = 0; i < entries.length; i += 64) {
      const batch = entries.slice(i, i + 64);
      const vectors = await (await embedderFor(tenantId)).embed(batch.map(entryText), 'document');
      for (const [j, e] of batch.entries()) await db.update(brainEntries).set({ embedding: vectors[j]! }).where(eq(brainEntries.id, e.id));
      counts.entries += batch.length;
    }
    const examples = await db.select({ id: brainExamples.id, content: brainExamples.content }).from(brainExamples).where(eq(brainExamples.tenantId, tenantId));
    for (let i = 0; i < examples.length; i += 64) {
      const batch = examples.slice(i, i + 64);
      const vectors = await (await embedderFor(tenantId)).embed(batch.map((e) => e.content), 'document');
      for (const [j, e] of batch.entries()) await db.update(brainExamples).set({ embedding: vectors[j]! }).where(eq(brainExamples.id, e.id));
      counts.examples += batch.length;
    }
    await db
      .update(tenants)
      .set({ agentConfig: sql`jsonb_set(${tenants.agentConfig}, '{embeddingModel}', ${JSON.stringify(EMBEDDING_MODEL_ID)}::jsonb)` })
      .where(eq(tenants.id, tenantId));
    counts.tenants++;
    log(`tenant ${tenantId} reindexed (${EMBEDDING_MODEL_ID})`);
  }
  return counts;
}
