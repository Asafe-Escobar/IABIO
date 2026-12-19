/**
 * Review tests (Lince) for packages/db (commits 0fed39a, bf3e658).
 * `it.fails` = open finding (passes while the bug exists). After the fix, change it to `it`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from '../src/orm.js';
import {
  attributions,
  contacts,
  conversations,
  handoffs,
  messages,
  opportunities,
  qualifications,
  tenants,
  trackingCodes,
  users,
  whatsappInstances,
  whatsappSessions,
} from '../src/schema/index.js';
import { seed } from '../src/seed.js';
import { createTestDb, type TestDb } from '../src/testing.js';

let t: TestDb;
let A: string;
let B: string;
let userB: string;
let phoneSeq = 0;
const nextPhone = () => `+55119${String(80000000 + ++phoneSeq).padStart(8, '0')}`;

async function pgError(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    const e = err as { message?: string; cause?: { message?: string } };
    return `${e.message ?? ''} ${e.cause?.message ?? ''}`;
  }
  throw new Error('expected query to fail');
}

async function opp(tenantId: string) {
  const [c] = await t.db.insert(contacts).values({ tenantId, phoneE164: nextPhone() }).returning();
  const [o] = await t.db.insert(opportunities).values({ tenantId, contactId: c!.id }).returning();
  const [conv] = await t.db.insert(conversations).values({ tenantId, contactId: c!.id }).returning();
  return { contact: c!, opp: o!, conv: conv! };
}

beforeAll(async () => {
  t = await createTestDb();
  A = (await seed(t.db)).tenantId;
  const [b] = await t.db.insert(tenants).values({ name: 'B', slug: 'b-review' }).returning();
  B = b!.id;
  const [u] = await t.db
    .insert(users)
    .values({ tenantId: B, name: 'Bob', email: 'bob@b.test', passwordHash: 'x', role: 'agent' })
    .returning();
  userB = u!.id;
}, 60_000);
afterAll(() => t?.close());

describe('cross-tenant links are refused by composite FKs', () => {
  it('message of tenant B in a conversation of tenant A', async () => {
    const { conv } = await opp(A);
    expect(
      await pgError(
        t.db.insert(messages).values({
          tenantId: B,
          conversationId: conv.id,
          direction: 'inbound',
          author: 'lead',
          deliveryStatus: 'received',
        }),
      ),
    ).toMatch(/messages_conversation_fk/);
  });

  it('handoff of tenant A assigned to a user of tenant B', async () => {
    const { opp: o } = await opp(A);
    expect(
      await pgError(
        t.db.insert(handoffs).values({ tenantId: A, opportunityId: o.id, reason: 'other', summary: 's', assignedUserId: userB }),
      ),
    ).toMatch(/handoffs_assigned_user_fk/);
  });

  it('opportunity of tenant A owned by a user of tenant B', async () => {
    const { contact } = await opp(A);
    expect(
      await pgError(t.db.insert(opportunities).values({ tenantId: A, contactId: contact.id, ownerType: 'human', ownerUserId: userB })),
    ).toMatch(/opportunities_owner_user_fk/);
  });

  it('cannot move a child to another tenant by UPDATE tenant_id', async () => {
    const { opp: o } = await opp(A);
    await t.db.insert(qualifications).values({ tenantId: A, opportunityId: o.id, field: 'budget', value: '10k' });
    expect(await pgError(t.db.update(qualifications).set({ tenantId: B }).where(eq(qualifications.opportunityId, o.id)))).toMatch(
      /qualifications_opportunity_fk/,
    );
  });

  it('whatsapp session of tenant B for an instance of tenant A', async () => {
    const [inst] = await t.db.insert(whatsappInstances).values({ tenantId: A }).returning();
    expect(
      await pgError(t.db.insert(whatsappSessions).values({ tenantId: B, instanceId: inst!.id, encryptedCreds: 'c' })),
    ).toMatch(/whatsapp_sessions_instance_fk/);
  });
});

describe('attribution immutability', () => {
  it('ON CONFLICT DO UPDATE (upsert) on attributions is also blocked', async () => {
    const { opp: o } = await opp(A);
    await t.db.insert(attributions).values({ tenantId: A, opportunityId: o.id, source: 'meta_ctwa', ctwaClid: 'first' });
    expect(
      await pgError(
        t.db
          .insert(attributions)
          .values({ tenantId: A, opportunityId: o.id, source: 'meta_ctwa', ctwaClid: 'second' })
          .onConflictDoUpdate({ target: attributions.opportunityId, set: { ctwaClid: 'second' } }),
      ),
    ).toMatch(/attributions are immutable/);
    const [row] = await t.db.select().from(attributions).where(eq(attributions.opportunityId, o.id));
    expect(row!.ctwaClid).toBe('first');
  });

  it('raw SQL UPDATE is blocked too (not only via Drizzle)', async () => {
    const { opp: o } = await opp(A);
    await t.db.insert(attributions).values({ tenantId: A, opportunityId: o.id, source: 'organic' });
    expect(await pgError(t.db.execute(sql`update attributions set source = 'meta_ctwa' where opportunity_id = ${o.id}`))).toMatch(
      /attributions are immutable/,
    );
  });
});

describe('opt-out is permanent (§3.1.4)', () => {
  it('opted_out = true requires opted_out_at', async () => {
    expect(
      await pgError(t.db.insert(contacts).values({ tenantId: A, phoneE164: nextPhone(), optedOut: true })),
    ).toMatch(/contacts_opted_out_at/);
  });

  // Finding: nothing stops opted_out from going back to false (e.g. a webhook upsert with default values).
  it.fails('opted_out cannot be reverted to false', async () => {
    const [c] = await t.db
      .insert(contacts)
      .values({ tenantId: A, phoneE164: nextPhone(), optedOut: true, optedOutAt: new Date() })
      .returning();
    expect(
      await pgError(t.db.update(contacts).set({ optedOut: false, optedOutAt: null }).where(eq(contacts.id, c!.id))),
    ).toMatch(/opt/i);
  });
});

describe('uniqueness scopes', () => {
  // Finding: tracking_codes.code is unique globally and has no (tenant_id, id) key; lookups by code
  // would be a query without tenant_id. Tenant B can "burn" a code that tenant A will generate.
  it.fails('tracking code is unique per tenant (two tenants may use the same code)', async () => {
    await t.db.insert(trackingCodes).values({ tenantId: A, code: 'ABC123' });
    await t.db.insert(trackingCodes).values({ tenantId: B, code: 'ABC123' });
  });

  // Finding: the same WhatsApp number can be registered as an instance in two tenants
  // (two gateways pairing the same number = session conflict / ban risk).
  it.fails('a WhatsApp number belongs to a single instance across all tenants', async () => {
    await t.db.insert(whatsappInstances).values({ tenantId: A, phone: '+5511900001111' });
    expect(await pgError(t.db.insert(whatsappInstances).values({ tenantId: B, phone: '+5511900001111' }))).toMatch(/phone/);
  });

  it('users.email is unique globally and must be lower-case', async () => {
    expect(
      await pgError(t.db.insert(users).values({ tenantId: A, name: 'x', email: 'bob@b.test', passwordHash: 'x' })),
    ).toMatch(/users_email_key/);
    expect(
      await pgError(t.db.insert(users).values({ tenantId: A, name: 'x', email: 'Upper@x.test', passwordHash: 'x' })),
    ).toMatch(/users_email_lowercase/);
  });
});

describe('updated_at', () => {
  // Finding (minor): only bumped by Drizzle $onUpdate; raw SQL / other clients leave it stale.
  it.fails('is bumped by the database even on raw SQL updates', async () => {
    const { contact } = await opp(A);
    await new Promise((r) => setTimeout(r, 10));
    await t.db.execute(sql`update contacts set city = 'Recife' where id = ${contact.id}`);
    const [row] = await t.db.select().from(contacts).where(eq(contacts.id, contact.id));
    expect(row!.updatedAt.getTime()).toBeGreaterThan(contact.updatedAt.getTime());
  });
});
