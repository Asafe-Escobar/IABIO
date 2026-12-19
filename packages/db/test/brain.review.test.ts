/**
 * Review tests (Lince) for 07a50d2 (agent brain tables and vector helpers).
 * `it.fails` = open finding (passes while the bug exists). After the fix, change it to `it`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../src/orm.js';
import { brainEntries, brainExamples, contacts, conversations, tenants } from '../src/schema/index.js';
import { EMBEDDING_DIMENSIONS } from '../src/schema/tables.js';
import { seed } from '../src/seed.js';
import { createTestDb, type TestDb } from '../src/testing.js';
import { similarBrainEntries } from '../src/vector.js';

let t: TestDb;
let A: string;
let B: string;

async function pgError(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    const e = err as { message?: string; cause?: { message?: string } };
    return `${e.message ?? ''} ${e.cause?.message ?? ''}`;
  }
  throw new Error('expected query to fail');
}

const vec = (i: number, j?: number, w = 0.5): number[] => {
  const v = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  v[i] = 1;
  if (j !== undefined) v[j] = w;
  return v;
};

beforeAll(async () => {
  t = await createTestDb();
  A = (await seed(t.db)).tenantId;
  const [b] = await t.db.insert(tenants).values({ name: 'B', slug: 'b-br' }).returning();
  B = b!.id;
}, 60_000);
afterAll(() => t?.close());

describe('vector search with many tenants (global HNSW index)', () => {
  // The HNSW index is global and the tenant filter runs after the ANN scan. When another tenant
  // owns many vectors closer to the query, tenant A can get fewer hits than it has (or none) unless
  // iterativeScan is on. This must hold with the defaults the agent-core will use.
  it('tenant A still gets its own nearest entries when tenant B floods the neighbourhood', async () => {
    const rowsB = Array.from({ length: 300 }, (_, i) => ({
      tenantId: B,
      type: 'fact' as const,
      source: 'manual' as const,
      content: `b${i}`,
      embedding: vec(0, 1 + (i % 50), 0.01 * (i % 7)),
    }));
    await t.db.insert(brainEntries).values(rowsB);
    await t.db.insert(brainEntries).values(
      [2, 3, 4].map((k) => ({ tenantId: A, type: 'fact' as const, source: 'manual' as const, content: `a${k}`, embedding: vec(k, 0, 0.3) })),
    );
    await t.db.execute(sql`analyze brain_entries`);
    const hits = await similarBrainEntries(t.db, { tenantId: A, embedding: vec(0), limit: 5 });
    expect(hits.map((h) => h.content).sort()).toEqual(['a2', 'a3', 'a4']);
  });
});

describe('LGPD safety net on mined text', () => {
  // [m] brain_examples / brain_entries hold mined conversation text that must be anonymized
  // (docs/agent-brain.md 7: no phone, name, e-mail). Only the miner enforces it today; a bug
  // there stores PII forever in the brain (and it reaches every future prompt). Suggested
  // defense in depth: CHECK content !~ '\+?\d[\d\s().-]{9,}\d' and !~ '[^\s@]+@[^\s@]+\.[a-z]{2,}'
  // on brain_examples.content and brain_entries.content where source = 'mined'.
  it.fails('a mined example with a phone or e-mail is rejected', async () => {
    const [c] = await t.db.insert(contacts).values({ tenantId: A, phoneE164: '+5511900001111' }).returning();
    const [cv] = await t.db.insert(conversations).values({ tenantId: A, contactId: c!.id }).returning();
    expect(
      await pgError(
        t.db.insert(brainExamples).values({
          tenantId: A,
          sourceConversationId: cv!.id,
          content: 'Lead: me chama no 11 98888-7777 ou joao@mail.com',
          outcome: 'won',
        }),
      ),
    ).toMatch(/check/i);
  });
});
