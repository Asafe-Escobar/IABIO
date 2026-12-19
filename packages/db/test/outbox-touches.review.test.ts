/**
 * Review tests (Lince) for commit 37d6f09: outbox_events, lead_touches,
 * inbound wa_message_id dedupe.
 * `it.fails` = open finding (passes while the bug exists). After the fix, change it to `it`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contacts, conversations, leadTouches, messages, opportunities, outboxEvents, tenants } from '../src/schema/index.js';
import { seed } from '../src/seed.js';
import { createTestDb, type TestDb } from '../src/testing.js';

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

const phone = () => `+55119${Math.floor(10000000 + Math.random() * 8e7)}`;

async function opp(tenantId: string) {
  const [c] = await t.db.insert(contacts).values({ tenantId, phoneE164: phone() }).returning();
  const [o] = await t.db.insert(opportunities).values({ tenantId, contactId: c!.id }).returning();
  return { contactId: c!.id, opportunityId: o!.id };
}

beforeAll(async () => {
  t = await createTestDb();
  const s = await seed(t.db);
  A = s.tenantId;
  const [b] = await t.db.insert(tenants).values({ name: 'B', slug: 'b-ot' }).returning();
  B = b!.id;
}, 60_000);
afterAll(() => t?.close());

describe('outbox_events', () => {
  it('job_id is unique per tenant, but the same job_id is allowed in another tenant', async () => {
    const ev = { queue: 'q', name: 'n', jobId: 'stage:1', payload: {} };
    await t.db.insert(outboxEvents).values({ tenantId: A, ...ev });
    expect(await pgError(t.db.insert(outboxEvents).values({ tenantId: A, ...ev }))).toMatch(/outbox_events_tenant_job_id_key/);
    await t.db.insert(outboxEvents).values({ tenantId: B, ...ev });
  });

  // [m] Nothing stops attempts < 0 or empty queue/name (the relay would publish to queue '').
  it.fails('rejects empty queue/name and negative attempts', async () => {
    expect(await pgError(t.db.insert(outboxEvents).values({ tenantId: A, queue: '', name: 'n', payload: {} }))).toMatch(/check/i);
    expect(await pgError(t.db.insert(outboxEvents).values({ tenantId: A, queue: 'q', name: 'n', payload: {}, attempts: -1 }))).toMatch(/check/i);
  });
});

describe('lead_touches', () => {
  it('cannot point to an opportunity of another tenant', async () => {
    const a = await opp(A);
    const b = await opp(B);
    expect(
      await pgError(t.db.insert(leadTouches).values({ tenantId: A, opportunityId: b.opportunityId, contactId: a.contactId, source: 'meta_leadform' })),
    ).toMatch(/lead_touches_opportunity_fk/);
  });

  it('dedupes by (tenant, source, external_lead_id)', async () => {
    const a = await opp(A);
    const row = { tenantId: A, opportunityId: a.opportunityId, contactId: a.contactId, source: 'meta_leadform' as const, externalLeadId: 'L1' };
    await t.db.insert(leadTouches).values(row);
    expect(await pgError(t.db.insert(leadTouches).values(row))).toMatch(/lead_touches_tenant_source_external_lead_key/);
  });

  // [M] contact_id is not tied to the opportunity's contact: a touch can say
  // "contact X touched opportunity of contact Y" in the same tenant. Suggested fix:
  // unique (tenant_id, id, contact_id) on opportunities + composite FK
  // (tenant_id, opportunity_id, contact_id) → opportunities(tenant_id, id, contact_id), or drop contact_id.
  it.fails('contact_id must be the contact of the opportunity', async () => {
    const a1 = await opp(A);
    const a2 = await opp(A);
    expect(
      await pgError(t.db.insert(leadTouches).values({ tenantId: A, opportunityId: a1.opportunityId, contactId: a2.contactId, source: 'meta_leadform' })),
    ).toMatch(/lead_touches/);
  });
});

describe('messages inbound dedupe', () => {
  it('the same inbound wa_message_id cannot land in two conversations of a tenant', async () => {
    const a = await opp(A);
    const [c1] = await t.db.insert(conversations).values({ tenantId: A, contactId: a.contactId }).returning();
    const [c2] = await t.db.insert(conversations).values({ tenantId: A, contactId: a.contactId }).returning();
    const m = { tenantId: A, direction: 'inbound' as const, author: 'lead' as const, deliveryStatus: 'delivered' as const, text: 'oi', waMessageId: 'wamid.X' };
    await t.db.insert(messages).values({ ...m, conversationId: c1!.id });
    expect(await pgError(t.db.insert(messages).values({ ...m, conversationId: c2!.id }))).toMatch(/messages_tenant_inbound_wa_id_key/);
  });
});
