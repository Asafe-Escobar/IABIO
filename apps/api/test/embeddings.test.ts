import { FakeEmbedder } from '@crm/agent-core';
import { brainEntries, brainExamples, eq, knowledgeChunks } from '@crm/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chunkText, reindexEmbeddings } from '../src/services/embeddings.js';
import { createTestEnv, type TestEnv } from './helpers/app.js';

let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv();
});
afterAll(() => env.close());

describe('knowledge index', () => {
  it('chunkText: ~1500-char chunks with overlap, nothing for blank text', () => {
    expect(chunkText('   ')).toEqual([]);
    const long = Array.from({ length: 40 }, (_, i) => `Frase número ${i} sobre o produto.`).join(' ');
    const chunks = chunkText(long);
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.every((c) => c.length <= 1500)).toBe(true);
    expect(chunks.join(' ')).toContain('Frase número 39');
  });

  it('reindex re-embeds chunks, entries and examples of the tenant', async () => {
    await env.app.inject({ method: 'POST', url: '/v1/knowledge-docs', headers: env.admin.auth, payload: { title: 'Prazo', content: 'Entrega em 5 dias úteis.' } });
    const [entry] = await env.db.insert(brainEntries).values({ tenantId: env.tenantId, type: 'fact', status: 'proposed', source: 'manual', title: 'Prazo', content: 'Cinco dias' }).returning();
    const [ex] = await env.db.insert(brainExamples).values({ tenantId: env.tenantId, content: 'Lead: prazo? Atendente: 5 dias', outcome: 'won' }).returning();
    const embedder = new FakeEmbedder();
    const counts = await reindexEmbeddings(env.db, async () => embedder, { tenantId: env.tenantId, staleOnly: true });
    expect(counts).toMatchObject({ tenants: 1, docs: 1, chunks: 1, entries: 1, examples: 1 });
    // recorded: a second stale-only run skips the tenant
    expect((await reindexEmbeddings(env.db, async () => embedder, { tenantId: env.tenantId, staleOnly: true })).tenants).toBe(0);
    const [e] = await env.db.select({ v: brainEntries.embedding }).from(brainEntries).where(eq(brainEntries.id, entry!.id));
    const [x] = await env.db.select({ v: brainExamples.embedding }).from(brainExamples).where(eq(brainExamples.id, ex!.id));
    expect(e?.v).toHaveLength(1024);
    expect(x?.v).toHaveLength(1024);
    expect(await env.db.select().from(knowledgeChunks).where(eq(knowledgeChunks.tenantId, env.tenantId))).toHaveLength(1);
  });
});
