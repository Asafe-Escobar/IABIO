import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verify } from 'argon2';
import { and, eq, sql } from '../src/orm.js';
import {
  attributions,
  contacts,
  conversations,
  knowledgeChunks,
  knowledgeDocs,
  messages,
  opportunities,
  tenants,
  users,
} from '../src/schema/index.js';
import { DEFAULT_SEED, seed } from '../src/seed.js';
import { createTestDb, type TestDb } from '../src/testing.js';
import { EMBEDDING_DIMENSIONS } from '../src/schema/tables.js';

let t: TestDb;
let tenantA: string;
let tenantB: string;

/** Drizzle wraps driver errors; the Postgres message is on `cause`. */
async function pgError(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    const e = err as { message?: string; cause?: { message?: string } };
    return `${e.message ?? ''} ${e.cause?.message ?? ''}`;
  }
  throw new Error('expected query to fail');
}

beforeAll(async () => {
  t = await createTestDb();
  const s = await seed(t.db);
  tenantA = s.tenantId;
  const [b] = await t.db.insert(tenants).values({ name: 'Outra', slug: 'outra' }).returning();
  tenantB = b!.id;
}, 60_000);

afterAll(async () => {
  await t?.close();
});

describe('seed', () => {
  it('creates 1 tenant + admin with argon2 hash, idempotently', async () => {
    const again = await seed(t.db);
    expect(again.tenantId).toBe(tenantA);
    expect(again.created).toEqual({ tenant: false, admin: false });

    const admins = await t.db.select().from(users).where(eq(users.email, DEFAULT_SEED.adminEmail));
    expect(admins).toHaveLength(1);
    expect(admins[0]!.role).toBe('admin');
    expect(admins[0]!.passwordHash.startsWith('$argon2id$')).toBe(true);
    expect(await verify(admins[0]!.passwordHash, DEFAULT_SEED.adminPassword)).toBe(true);
  });
});

describe('contacts', () => {
  it('phone_e164 is unique per tenant, not globally', async () => {
    const phone = '+5511987654321';
    await t.db.insert(contacts).values({ tenantId: tenantA, phoneE164: phone });
    await t.db.insert(contacts).values({ tenantId: tenantB, phoneE164: phone });
    expect(await pgError(t.db.insert(contacts).values({ tenantId: tenantA, phoneE164: phone }))).toMatch(
      /contacts_tenant_phone_key/,
    );
  });

  it('upsert by (tenant_id, phone_e164) deduplicates', async () => {
    const phone = '+5521998765432';
    for (let i = 0; i < 2; i++) {
      await t.db
        .insert(contacts)
        .values({ tenantId: tenantA, phoneE164: phone, name: `n${i}` })
        .onConflictDoUpdate({ target: [contacts.tenantId, contacts.phoneE164], set: { name: sql`excluded.name` } });
    }
    const rows = await t.db
      .select()
      .from(contacts)
      .where(and(eq(contacts.tenantId, tenantA), eq(contacts.phoneE164, phone)));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.name).toBe('n1');
  });

  it('rejects non-E.164 phones', async () => {
    expect(await pgError(t.db.insert(contacts).values({ tenantId: tenantA, phoneE164: '11987654321' }))).toMatch(
      /contacts_phone_e164_format/,
    );
  });
});

describe('tenant isolation by composite foreign keys', () => {
  it('cannot attach an opportunity of tenant B to a contact of tenant A', async () => {
    const [c] = await t.db.insert(contacts).values({ tenantId: tenantA, phoneE164: '+5531991234567' }).returning();
    expect(await pgError(t.db.insert(opportunities).values({ tenantId: tenantB, contactId: c!.id }))).toMatch(
      /opportunities_contact_fk/,
    );
  });
});

describe('opportunities', () => {
  it('LOST and DISQUALIFIED require lost_reason; score is 0–100', async () => {
    const [c] = await t.db.insert(contacts).values({ tenantId: tenantA, phoneE164: '+5541991234567' }).returning();
    const [o] = await t.db.insert(opportunities).values({ tenantId: tenantA, contactId: c!.id }).returning();
    expect(o!.stage).toBe('NEW');
    expect(o!.ownerType).toBe('ai');

    expect(await pgError(t.db.update(opportunities).set({ stage: 'LOST' }).where(eq(opportunities.id, o!.id)))).toMatch(
      /opportunities_lost_reason_required/,
    );
    await t.db.update(opportunities).set({ stage: 'DISQUALIFIED', lostReason: 'sem orçamento' }).where(eq(opportunities.id, o!.id));
    expect(await pgError(t.db.update(opportunities).set({ score: 101 }).where(eq(opportunities.id, o!.id)))).toMatch(
      /opportunities_score_range/,
    );
  });

  it('bumps updated_at on update', async () => {
    const [c] = await t.db.insert(contacts).values({ tenantId: tenantA, phoneE164: '+5551991234567' }).returning();
    const [o] = await t.db.insert(opportunities).values({ tenantId: tenantA, contactId: c!.id }).returning();
    await new Promise((r) => setTimeout(r, 5));
    const [u] = await t.db.update(opportunities).set({ score: 10 }).where(eq(opportunities.id, o!.id)).returning();
    expect(u!.updatedAt.getTime()).toBeGreaterThan(o!.updatedAt.getTime());
  });
});

describe('attributions', () => {
  it('are immutable after insert (trigger) but deletable', async () => {
    const [c] = await t.db.insert(contacts).values({ tenantId: tenantA, phoneE164: '+5561991234567' }).returning();
    const [o] = await t.db.insert(opportunities).values({ tenantId: tenantA, contactId: c!.id }).returning();
    const [a] = await t.db
      .insert(attributions)
      .values({ tenantId: tenantA, opportunityId: o!.id, source: 'meta_ctwa', ctwaClid: 'clid-1', raw: { x: 1 } })
      .returning();

    expect(await pgError(t.db.update(attributions).set({ ctwaClid: 'other' }).where(eq(attributions.id, a!.id)))).toMatch(
      /attributions are immutable/,
    );
    // one attribution per opportunity
    expect(
      await pgError(t.db.insert(attributions).values({ tenantId: tenantA, opportunityId: o!.id, source: 'organic' })),
    ).toMatch(/attributions_opportunity_key/);

    const [still] = await t.db.select().from(attributions).where(eq(attributions.id, a!.id));
    expect(still!.ctwaClid).toBe('clid-1');

    await t.db.delete(contacts).where(eq(contacts.id, c!.id)); // cascades
    expect(await t.db.select().from(attributions).where(eq(attributions.id, a!.id))).toHaveLength(0);
  });
});

describe('messages', () => {
  it('dedupes wa_message_id per conversation and enforces author/direction', async () => {
    const [c] = await t.db.insert(contacts).values({ tenantId: tenantA, phoneE164: '+5571991234567' }).returning();
    const [conv] = await t.db.insert(conversations).values({ tenantId: tenantA, contactId: c!.id }).returning();
    const base = { tenantId: tenantA, conversationId: conv!.id, deliveryStatus: 'received' as const, text: 'oi' };
    await t.db.insert(messages).values({ ...base, direction: 'inbound', author: 'lead', waMessageId: 'W1' });
    expect(
      await pgError(t.db.insert(messages).values({ ...base, direction: 'inbound', author: 'lead', waMessageId: 'W1' })),
    ).toMatch(/messages_conversation_wa_id_key/);
    expect(await pgError(t.db.insert(messages).values({ ...base, direction: 'inbound', author: 'ai' }))).toMatch(
      /messages_author_direction/,
    );
  });
});

describe('knowledge chunks (pgvector)', () => {
  it('stores embeddings and orders by cosine distance', async () => {
    const [doc] = await t.db.insert(knowledgeDocs).values({ tenantId: tenantA, title: 'Preços', content: '...' }).returning();
    const vec = (hot: number) => Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => (i === hot ? 1 : 0));
    await t.db.insert(knowledgeChunks).values([
      { tenantId: tenantA, docId: doc!.id, chunkIndex: 0, chunk: 'a', embedding: vec(0) },
      { tenantId: tenantA, docId: doc!.id, chunkIndex: 1, chunk: 'b', embedding: vec(1) },
    ]);
    const { cosineDistance, asc } = await import('../src/orm.js');
    const rows = await t.db
      .select({ chunk: knowledgeChunks.chunk })
      .from(knowledgeChunks)
      .where(eq(knowledgeChunks.tenantId, tenantA))
      .orderBy(asc(cosineDistance(knowledgeChunks.embedding, vec(1))))
      .limit(1);
    expect(rows[0]!.chunk).toBe('b');
  });
});

describe('attributions.external_lead_id', () => {
  it('is unique per (tenant, source) when present', async () => {
    const mk = async (phone: string) => {
      const [c] = await t.db.insert(contacts).values({ tenantId: tenantA, phoneE164: phone }).returning();
      const [o] = await t.db.insert(opportunities).values({ tenantId: tenantA, contactId: c!.id }).returning();
      return o!.id;
    };
    const o1 = await mk('+5581991234567');
    const o2 = await mk('+5581991234568');
    const o3 = await mk('+5581991234569');
    const o4 = await mk('+5581991234560');
    await t.db.insert(attributions).values({ tenantId: tenantA, opportunityId: o1, source: 'meta_leadform', externalLeadId: 'L1' });
    expect(
      await pgError(
        t.db.insert(attributions).values({ tenantId: tenantA, opportunityId: o2, source: 'meta_leadform', externalLeadId: 'L1' }),
      ),
    ).toMatch(/attributions_tenant_source_external_lead_key/);
    // same id on another platform is fine; nulls never collide
    await t.db.insert(attributions).values({ tenantId: tenantA, opportunityId: o3, source: 'google_leadform', externalLeadId: 'L1' });
    await t.db.insert(attributions).values({ tenantId: tenantA, opportunityId: o4, source: 'meta_ctwa' });
    await t.db.insert(attributions).values({ tenantId: tenantA, opportunityId: o2, source: 'meta_ctwa' });
  });
});

describe('opt-out permanence', () => {
  it('keeps the first opted_out_at and only reverts via reactivateOptedOutContact', async () => {
    const { reactivateOptedOutContact } = await import('../src/contacts.js');
    const first = new Date('2026-01-01T00:00:00Z');
    const [c] = await t.db
      .insert(contacts)
      .values({ tenantId: tenantA, phoneE164: '+5591991234567', optedOut: true, optedOutAt: first })
      .returning();
    const [u] = await t.db
      .update(contacts)
      .set({ optedOutAt: new Date(), city: 'Belém' })
      .where(eq(contacts.id, c!.id))
      .returning();
    expect(u!.optedOutAt!.toISOString()).toBe(first.toISOString());

    expect(await pgError(t.db.update(contacts).set({ optedOut: false }).where(eq(contacts.id, c!.id)))).toMatch(
      /opt-out is permanent/,
    );
    // wrong tenant: not found, untouched
    expect(await reactivateOptedOutContact(t.db, { tenantId: tenantB, contactId: c!.id, consentSource: 'manual' })).toBe(false);
    expect(await reactivateOptedOutContact(t.db, { tenantId: tenantA, contactId: c!.id, consentSource: 'manual' })).toBe(true);
    const [r] = await t.db.select().from(contacts).where(eq(contacts.id, c!.id));
    expect(r!.optedOut).toBe(false);
    expect(r!.consentContact).toBe(true);
    // flag is transaction-local: ordinary updates are guarded again
    await t.db.update(contacts).set({ optedOut: true, optedOutAt: new Date() }).where(eq(contacts.id, c!.id));
    expect(await pgError(t.db.update(contacts).set({ optedOut: false }).where(eq(contacts.id, c!.id)))).toMatch(
      /opt-out is permanent/,
    );
  });
});

describe('conversation_access_logs', () => {
  it('records access and rejects cross-tenant users', async () => {
    const { conversationAccessLogs } = await import('../src/schema/tables.js');
    const [admin] = await t.db.select().from(users).where(eq(users.email, DEFAULT_SEED.adminEmail));
    const [c] = await t.db.insert(contacts).values({ tenantId: tenantA, phoneE164: '+5598991234567' }).returning();
    const [conv] = await t.db.insert(conversations).values({ tenantId: tenantA, contactId: c!.id }).returning();
    const [log] = await t.db
      .insert(conversationAccessLogs)
      .values({ tenantId: tenantA, userId: admin!.id, conversationId: conv!.id, action: 'view', ip: '10.0.0.1' })
      .returning();
    expect(log!.action).toBe('view');
    expect(
      await pgError(
        t.db.insert(conversationAccessLogs).values({ tenantId: tenantB, userId: admin!.id, conversationId: conv!.id, action: 'view' }),
      ),
    ).toMatch(/conversation_access_logs_(user|conversation)_fk/);
  });
});

describe('data_subject_requests', () => {
  it('survives the erasure of the contact it refers to', async () => {
    const { dataSubjectRequests } = await import('../src/schema/tables.js');
    const { hashPhoneE164 } = await import('@crm/shared');
    const phone = '+5511912340000';
    const [c] = await t.db.insert(contacts).values({ tenantId: tenantA, phoneE164: phone }).returning();
    const [req] = await t.db
      .insert(dataSubjectRequests)
      .values({ tenantId: tenantA, contactId: c!.id, phoneHash: hashPhoneE164(phone), requestType: 'erasure' })
      .returning();
    expect(
      await pgError(t.db.update(dataSubjectRequests).set({ status: 'completed' }).where(eq(dataSubjectRequests.id, req!.id))),
    ).toMatch(/data_subject_requests_executed_at/);
    await t.db.delete(contacts).where(eq(contacts.id, c!.id));
    await t.db
      .update(dataSubjectRequests)
      .set({ status: 'completed', executedAt: new Date() })
      .where(eq(dataSubjectRequests.id, req!.id));
    const [row] = await t.db.select().from(dataSubjectRequests).where(eq(dataSubjectRequests.id, req!.id));
    expect(row!.status).toBe('completed');
    expect(row!.contactId).toBe(c!.id);
  });
});
