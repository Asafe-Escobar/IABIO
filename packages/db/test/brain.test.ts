import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_AGENT_PROFILE } from '@crm/shared';
import { and, eq } from '../src/orm.js';
import {
  agentProfiles,
  agentRuns,
  brainEntries,
  brainExamples,
  brainVersionEntries,
  brainVersions,
  contactMemories,
  contacts,
  conversations,
  knowledgeChunks,
  knowledgeDocs,
  messages,
  tenants,
} from '../src/schema/index.js';
import { EMBEDDING_DIMENSIONS } from '../src/schema/tables.js';
import { seed } from '../src/seed.js';
import { createTestDb, type TestDb } from '../src/testing.js';
import { searchKnowledge, similarBrainEntries, similarBrainExamples } from '../src/vector.js';

let t: TestDb;
let A: string;
let B: string;
let adminA: string;
let phoneSeq = 0;

async function pgError(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    const e = err as { message?: string; cause?: { message?: string } };
    return `${e.message ?? ''} ${e.cause?.message ?? ''}`;
  }
  throw new Error('expected query to fail');
}

/** Unit vector pointing mostly at axis `i` (cosine similarity 1 with itself). */
const vec = (i: number, j?: number): number[] => {
  const v = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  v[i] = 1;
  if (j !== undefined) v[j] = 0.5;
  return v;
};

async function convo(tenantId: string) {
  const [c] = await t.db
    .insert(contacts)
    .values({ tenantId, phoneE164: `+55119${String(10_000_000 + phoneSeq++).padStart(8, '0')}` })
    .returning();
  const [cv] = await t.db.insert(conversations).values({ tenantId, contactId: c!.id }).returning();
  const [m] = await t.db
    .insert(messages)
    .values({ tenantId, conversationId: cv!.id, direction: 'inbound', author: 'lead', deliveryStatus: 'delivered', text: 'oi' })
    .returning();
  return { contactId: c!.id, conversationId: cv!.id, messageId: m!.id };
}

beforeAll(async () => {
  t = await createTestDb();
  const s = await seed(t.db);
  A = s.tenantId;
  adminA = s.adminUserId;
  const [b] = await t.db.insert(tenants).values({ name: 'B', slug: 'b' }).returning();
  B = b!.id;
}, 60_000);

afterAll(async () => {
  await t.close();
});

describe('agent_profiles', () => {
  it('seed creates an active v1 with the template profile, idempotently', async () => {
    await seed(t.db);
    const rows = await t.db.select().from(agentProfiles).where(eq(agentProfiles.tenantId, A));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.version).toBe(1);
    expect(rows[0]!.isActive).toBe(true);
    expect(rows[0]!.profile.persona.name).toBe(DEFAULT_AGENT_PROFILE.persona.name);
  });

  it('a version is immutable; only activation moves', async () => {
    const [v1] = await t.db.select().from(agentProfiles).where(and(eq(agentProfiles.tenantId, A), eq(agentProfiles.version, 1)));
    expect(
      await pgError(t.db.update(agentProfiles).set({ profile: { ...v1!.profile, companyName: 'Outra' } }).where(eq(agentProfiles.id, v1!.id))),
    ).toMatch(/immutable/);
    // Second active version is refused while v1 is active.
    expect(
      await pgError(
        t.db.insert(agentProfiles).values({ tenantId: A, version: 2, profile: v1!.profile, isActive: true, activatedAt: new Date() }),
      ),
    ).toMatch(/agent_profiles_one_active_per_tenant/);
    await t.db.transaction(async (tx) => {
      await tx.update(agentProfiles).set({ isActive: false }).where(eq(agentProfiles.id, v1!.id));
      await tx.insert(agentProfiles).values({ tenantId: A, version: 2, profile: v1!.profile, isActive: true, activatedAt: new Date(), createdBy: adminA });
    });
    const active = await t.db.select().from(agentProfiles).where(and(eq(agentProfiles.tenantId, A), eq(agentProfiles.isActive, true)));
    expect(active.map((r) => r.version)).toEqual([2]);
  });

  it('created_by must be a user of the same tenant', async () => {
    expect(
      await pgError(t.db.insert(agentProfiles).values({ tenantId: B, version: 1, profile: DEFAULT_AGENT_PROFILE, createdBy: adminA })),
    ).toMatch(/agent_profiles_created_by_fk/);
  });
});

describe('brain_versions / brain_entries', () => {
  it('one active and one canary per tenant; rollout 0..100', async () => {
    await t.db.insert(brainVersions).values({ tenantId: A, version: 1, status: 'active', activatedAt: new Date(), rolloutPercent: 100 });
    expect(
      await pgError(t.db.insert(brainVersions).values({ tenantId: A, version: 2, status: 'active', activatedAt: new Date() })),
    ).toMatch(/brain_versions_one_active_per_tenant/);
    await t.db.insert(brainVersions).values({ tenantId: A, version: 2, status: 'canary', rolloutPercent: 10 });
    expect(await pgError(t.db.insert(brainVersions).values({ tenantId: A, version: 3, status: 'canary' }))).toMatch(
      /brain_versions_one_canary_per_tenant/,
    );
    expect(await pgError(t.db.insert(brainVersions).values({ tenantId: A, version: 9, rolloutPercent: 101 }))).toMatch(
      /brain_versions_rollout_range/,
    );
    expect(await pgError(t.db.insert(brainVersions).values({ tenantId: A, version: 9, status: 'active' }))).toMatch(
      /brain_versions_active_has_activated_at/,
    );
  });

  it('fact and gap are never approved without a human; playbook may be auto-approved', async () => {
    const now = new Date();
    for (const type of ['fact', 'gap'] as const) {
      expect(
        await pgError(
          t.db.insert(brainEntries).values({ tenantId: A, type, source: 'mined', content: 'x', status: 'approved', approvedAt: now }),
        ),
      ).toMatch(/brain_entries_human_approval/);
    }
    await t.db.insert(brainEntries).values({ tenantId: A, type: 'playbook', source: 'mined', content: 'x', status: 'approved', approvedAt: now });
    await t.db
      .insert(brainEntries)
      .values({ tenantId: A, type: 'fact', source: 'mined', content: 'x', status: 'approved', approvedAt: now, approvedBy: adminA });
    expect(
      await pgError(t.db.insert(brainEntries).values({ tenantId: A, type: 'playbook', source: 'mined', content: 'x', status: 'approved' })),
    ).toMatch(/brain_entries_approved_has_approved_at/);
    expect(await pgError(t.db.insert(brainEntries).values({ tenantId: A, type: 'playbook', source: 'manual', content: '  ' }))).toMatch(
      /brain_entries_content_not_empty/,
    );
  });

  it('approved_by and brain_version stay inside the tenant', async () => {
    expect(
      await pgError(
        t.db.insert(brainEntries).values({ tenantId: B, type: 'fact', source: 'manual', content: 'x', approvedBy: adminA, approvedAt: new Date(), status: 'approved' }),
      ),
    ).toMatch(/brain_entries_approved_by_fk/);
    // Version 1 exists in A only.
    expect(
      await pgError(t.db.insert(brainEntries).values({ tenantId: B, type: 'playbook', source: 'mined', content: 'x', brainVersion: 1 })),
    ).toMatch(/brain_entries_brain_version_fk/);
  });

  it('brain_version_entries: tenant-scoped and append-only', async () => {
    const [e] = await t.db.insert(brainEntries).values({ tenantId: A, type: 'playbook', source: 'mined', content: 'y' }).returning();
    const [row] = await t.db.insert(brainVersionEntries).values({ tenantId: A, brainVersion: 2, entryId: e!.id }).returning();
    expect(await pgError(t.db.insert(brainVersionEntries).values({ tenantId: A, brainVersion: 2, entryId: e!.id }))).toMatch(
      /brain_version_entries_version_entry_key/,
    );
    expect(await pgError(t.db.insert(brainVersionEntries).values({ tenantId: B, brainVersion: 2, entryId: e!.id }))).toMatch(
      /brain_version_entries_(version|entry)_fk/,
    );
    expect(await pgError(t.db.update(brainVersionEntries).set({ brainVersion: 1 }).where(eq(brainVersionEntries.id, row!.id)))).toMatch(
      /append-only/,
    );
  });
});

describe('contact_memories', () => {
  it('one value per key per contact (upsert), key format and confidence range', async () => {
    const c = await convo(A);
    const base = { tenantId: A, contactId: c.contactId, key: 'preferred_name', value: 'Zé', sourceMessageId: c.messageId };
    await t.db.insert(contactMemories).values(base);
    await t.db
      .insert(contactMemories)
      .values({ ...base, value: 'José', confidence: 0.8 })
      .onConflictDoUpdate({
        target: [contactMemories.tenantId, contactMemories.contactId, contactMemories.key],
        set: { value: 'José', confidence: 0.8 },
      });
    const rows = await t.db.select().from(contactMemories).where(eq(contactMemories.contactId, c.contactId));
    expect(rows.map((r) => [r.value, r.confidence])).toEqual([['José', 0.8]]);

    for (const key of ['Nome', 'a b', '', 'x'.repeat(65)]) {
      expect(await pgError(t.db.insert(contactMemories).values({ ...base, key }))).toMatch(/contact_memories_key_format/);
    }
    expect(await pgError(t.db.insert(contactMemories).values({ ...base, key: 'k2', confidence: 1.5 }))).toMatch(
      /contact_memories_confidence_range/,
    );
  });

  it('cannot reference a contact or message of another tenant', async () => {
    const a = await convo(A);
    const b = await convo(B);
    expect(await pgError(t.db.insert(contactMemories).values({ tenantId: B, contactId: a.contactId, key: 'k', value: 'v' }))).toMatch(
      /contact_memories_contact_fk/,
    );
    expect(
      await pgError(t.db.insert(contactMemories).values({ tenantId: B, contactId: b.contactId, key: 'k', value: 'v', sourceMessageId: a.messageId })),
    ).toMatch(/contact_memories_source_message_fk/);
  });

  it('is erased with the contact', async () => {
    const c = await convo(A);
    await t.db.insert(contactMemories).values({ tenantId: A, contactId: c.contactId, key: 'need', value: 'casa' });
    await t.db.delete(contacts).where(eq(contacts.id, c.contactId));
    expect(await t.db.select().from(contactMemories).where(eq(contactMemories.contactId, c.contactId))).toEqual([]);
  });
});

describe('conversations.summarized_until_message_id / agent_runs', () => {
  it('summary cursor must be a message of the same conversation; deleting the conversation still works', async () => {
    const c1 = await convo(A);
    const c2 = await convo(A);
    expect(
      await pgError(t.db.update(conversations).set({ summary: 's', summarizedUntilMessageId: c2.messageId }).where(eq(conversations.id, c1.conversationId))),
    ).toMatch(/conversations_summarized_until_fk/);
    await t.db.update(conversations).set({ summary: 's', summarizedUntilMessageId: c1.messageId }).where(eq(conversations.id, c1.conversationId));
    await t.db.delete(conversations).where(eq(conversations.id, c1.conversationId));
  });

  it('agent_runs: trigger message of the same conversation, existing brain version, error needs a message', async () => {
    const c1 = await convo(A);
    const c2 = await convo(A);
    const run = { tenantId: A, conversationId: c1.conversationId, promptVersion: 'v1' };
    await t.db.insert(agentRuns).values({
      ...run,
      triggerMessageId: c1.messageId,
      status: 'replied',
      brainVersion: 1,
      agentProfileVersion: 2,
      cacheReadTokens: 1200,
      cacheWriteTokens: 300,
    });
    expect(await pgError(t.db.insert(agentRuns).values({ ...run, triggerMessageId: c2.messageId }))).toMatch(/agent_runs_trigger_message_fk/);
    expect(await pgError(t.db.insert(agentRuns).values({ ...run, brainVersion: 99 }))).toMatch(/agent_runs_brain_version_fk/);
    expect(await pgError(t.db.insert(agentRuns).values({ ...run, agentProfileVersion: 99 }))).toMatch(/agent_runs_agent_profile_version_fk/);
    expect(await pgError(t.db.insert(agentRuns).values({ ...run, status: 'error' }))).toMatch(/agent_runs_error_status/);
    expect(await pgError(t.db.insert(agentRuns).values({ ...run, cacheReadTokens: -1 }))).toMatch(/agent_runs_tokens_non_negative/);
    expect(await pgError(t.db.insert(agentRuns).values({ ...run, attempts: 0 }))).toMatch(/agent_runs_attempts_range/);
  });
});

describe('vector search', () => {
  it('searchKnowledge merges active chunks and approved facts of the tenant only', async () => {
    const [doc] = await t.db.insert(knowledgeDocs).values({ tenantId: A, title: 'FAQ', content: '...' }).returning();
    const [off] = await t.db.insert(knowledgeDocs).values({ tenantId: A, title: 'Old', content: '...', active: false }).returning();
    const [docB] = await t.db.insert(knowledgeDocs).values({ tenantId: B, title: 'B', content: '...' }).returning();
    await t.db.insert(knowledgeChunks).values([
      { tenantId: A, docId: doc!.id, chunkIndex: 0, chunk: 'horário', embedding: vec(10, 11) },
      { tenantId: A, docId: off!.id, chunkIndex: 0, chunk: 'inativo', embedding: vec(10) },
      { tenantId: B, docId: docB!.id, chunkIndex: 0, chunk: 'outro tenant', embedding: vec(10) },
    ]);
    const now = new Date();
    await t.db.insert(brainEntries).values([
      { tenantId: A, type: 'fact', source: 'manual', title: 'Q?', content: 'aprovado', embedding: vec(10), status: 'approved', approvedAt: now, approvedBy: adminA },
      { tenantId: A, type: 'fact', source: 'mined', content: 'proposto', embedding: vec(10) },
    ]);

    const hits = await searchKnowledge(t.db, { tenantId: A, embedding: vec(10) });
    expect(hits.map((h) => h.content)).toEqual(['aprovado', 'horário']);
    expect(hits[0]!.kind).toBe('fact');
    expect(hits[0]!.similarity).toBeCloseTo(1, 5);
    expect(hits[1]!.docId).toBe(doc!.id);
    expect((await searchKnowledge(t.db, { tenantId: A, embedding: vec(10), includeFacts: false })).map((h) => h.kind)).toEqual(['chunk']);
    expect(await searchKnowledge(t.db, { tenantId: A, embedding: vec(10), minSimilarity: 0.95 })).toHaveLength(1);
    await expect(searchKnowledge(t.db, { tenantId: A, embedding: [1, 2, 3] })).rejects.toThrow(/dimensions/);
  });

  it('similarBrainEntries filters by type/status for mining dedupe', async () => {
    await t.db.insert(brainEntries).values({ tenantId: A, type: 'gap', source: 'mined', content: 'sem resposta', embedding: vec(20) });
    const hits = await similarBrainEntries(t.db, { tenantId: A, embedding: vec(20), types: ['gap'], limit: 1 });
    expect(hits.map((h) => h.content)).toEqual(['sem resposta']);
    expect(await similarBrainEntries(t.db, { tenantId: B, embedding: vec(20), types: ['gap'] })).toEqual([]);
  });

  it('similarBrainExamples skips inactive examples and those of non-approved entries; erased with the conversation', async () => {
    const c = await convo(A);
    const now = new Date();
    const [ok] = await t.db
      .insert(brainEntries)
      .values({ tenantId: A, type: 'example', source: 'mined', content: 'e', status: 'approved', approvedAt: now })
      .returning();
    const [retired] = await t.db
      .insert(brainEntries)
      .values({ tenantId: A, type: 'example', source: 'mined', content: 'e', status: 'retired', retiredAt: now })
      .returning();
    await t.db.insert(brainExamples).values([
      { tenantId: A, entryId: ok!.id, sourceConversationId: c.conversationId, content: 'bom', outcome: 'won', embedding: vec(30) },
      { tenantId: A, entryId: retired!.id, content: 'aposentado', outcome: 'won', embedding: vec(30) },
      { tenantId: A, content: 'inativo', outcome: 'won', embedding: vec(30), active: false },
      { tenantId: A, content: 'solto', outcome: 'qualified', embedding: vec(31) },
    ]);
    const hits = await similarBrainExamples(t.db, { tenantId: A, embedding: vec(30) });
    expect(hits.map((h) => h.content)).toEqual(['bom', 'solto']);

    await t.db.delete(conversations).where(eq(conversations.id, c.conversationId));
    expect((await similarBrainExamples(t.db, { tenantId: A, embedding: vec(30) })).map((h) => h.content)).toEqual(['solto']);
  });
});

describe('mined text PII guard', () => {
  const mined = (content: string, title?: string) =>
    t.db.insert(brainEntries).values({ tenantId: A, type: 'playbook', source: 'mined', content, title });

  it('rejects phones, CPF and e-mails in mined entries and in examples', async () => {
    for (const content of ['ligar 11 98888-7777', '+55 (11) 98888-7777', 'CPF 123.456.789-00', 'manda pra Joao.Silva@Mail.COM']) {
      expect(await pgError(mined(content)), content).toMatch(/brain_entries_mined_no_pii/);
    }
    expect(await pgError(mined('ok', 'contato 11988887777'))).toMatch(/brain_entries_mined_no_pii/);
    expect(await pgError(t.db.insert(brainExamples).values({ tenantId: A, content: 'a@b.co', outcome: 'won' }))).toMatch(
      /brain_examples_no_pii/,
    );
  });

  it('keeps prices, dates and short numbers; manual entries are not checked', async () => {
    for (const content of ['Custa R$ 1.500,00 em 3x', 'Turma começa 18/12 às 19h', 'Avaliação de 30 min', 'Plano de 12 meses por R$ 99']) {
      await mined(content);
    }
    await t.db.insert(brainEntries).values({ tenantId: A, type: 'fact', source: 'manual', content: 'WhatsApp da recepção: (41) 3333-4444' });
  });
});

describe('vector search inside a caller transaction', () => {
  it('uses a savepoint and leaves the caller transaction usable', async () => {
    const res = await t.db.transaction(async (tx) => {
      const hits = await searchKnowledge(tx, { tenantId: A, embedding: vec(10) });
      const [row] = await tx.select({ id: tenants.id }).from(tenants).where(eq(tenants.id, A));
      return { hits, row };
    });
    expect(res.hits.length).toBeGreaterThan(0);
    expect(res.row?.id).toBe(A);
    expect((await searchKnowledge(t.db, { tenantId: A, embedding: vec(10), iterativeScan: false })).length).toBeGreaterThan(0);
  });
});
