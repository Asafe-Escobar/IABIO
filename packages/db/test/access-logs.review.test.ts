/**
 * Review tests (Lince) for conversation_access_logs (commit 31e5914).
 * Ported by Forja to the generic access_logs (conversation_access_logs was renamed, migration 0008).
 * `it.fails` = open finding (passes while the bug exists). After the fix, change it to `it`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from '../src/orm.js';
import { accessLogs, contacts, conversations, tenants, users } from '../src/schema/index.js';
import { seed } from '../src/seed.js';
import { createTestDb, type TestDb } from '../src/testing.js';

let t: TestDb;
let A: string;
let adminA: string;
let userB: string;

async function pgError(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    const e = err as { message?: string; cause?: { message?: string } };
    return `${e.message ?? ''} ${e.cause?.message ?? ''}`;
  }
  throw new Error('expected query to fail');
}

async function conv() {
  const [c] = await t.db.insert(contacts).values({ tenantId: A, phoneE164: `+55119${Math.floor(10000000 + Math.random() * 8e7)}` }).returning();
  const [cv] = await t.db.insert(conversations).values({ tenantId: A, contactId: c!.id }).returning();
  return { contactId: c!.id, conversationId: cv!.id };
}

beforeAll(async () => {
  t = await createTestDb();
  const s = await seed(t.db);
  A = s.tenantId;
  adminA = s.adminUserId;
  const [b] = await t.db.insert(tenants).values({ name: 'B', slug: 'b-al' }).returning();
  const [u] = await t.db.insert(users).values({ tenantId: b!.id, name: 'b', email: 'b@al.test', passwordHash: 'x' }).returning();
  userB = u!.id;
}, 60_000);
afterAll(() => t?.close());

describe('access_logs (ex conversation_access_logs)', () => {
  it('a user of tenant B cannot be logged as accessing a conversation of tenant A', async () => {
    const { conversationId } = await conv();
    expect(
      await pgError(t.db.insert(accessLogs).values({ tenantId: A, userId: userB, action: 'view', resourceType: 'conversation', resourceId: conversationId })),
    ).toMatch(/access_logs_user_fk/);
  });

  // [m] Audit log should be append-only: today rows can be rewritten (user, action) silently.
  it('rows cannot be updated (append-only audit)', async () => {
    const { conversationId } = await conv();
    const [row] = await t.db.insert(accessLogs).values({ tenantId: A, userId: adminA, action: 'view', resourceType: 'conversation', resourceId: conversationId }).returning();
    expect(
      await pgError(t.db.update(accessLogs).set({ action: 'export' }).where(eq(accessLogs.id, row!.id))),
    ).toMatch(/append-only|immutable/i);
  });

  // [m] LGPD erasure of the contact cascades and wipes the log of who accessed/deleted it,
  // including the 'delete' action itself: no evidence that the erasure request was fulfilled.
  it('erasing a contact keeps an audit trail of the erasure', async () => {
    const { contactId, conversationId } = await conv();
    await t.db.insert(accessLogs).values({ tenantId: A, userId: adminA, action: 'delete', resourceType: 'conversation', resourceId: conversationId });
    await t.db.delete(contacts).where(eq(contacts.id, contactId));
    const rows = await t.db.select().from(accessLogs).where(eq(accessLogs.tenantId, A));
    expect(rows.some((r) => r.action === 'delete')).toBe(true);
  });
});
