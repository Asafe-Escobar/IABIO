import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from '../src/orm.js';
import { authTokens, users } from '../src/schema/index.js';
import { seed } from '../src/seed.js';
import { createTestDb, type TestDb } from '../src/testing.js';

let t: TestDb;
let A: string;
let admin: string;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const later = () => new Date(Date.now() + 3_600_000);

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
  A = s.tenantId;
  admin = s.adminUserId;
}, 60_000);
afterAll(() => t.close());

describe('auth_tokens / users TOTP', () => {
  it('stores only a unique sha256 hex; cascades with the user', async () => {
    await t.db.insert(authTokens).values({ tenantId: A, userId: admin, kind: 'password_reset', tokenHash: sha('a'), expiresAt: later() });
    expect(await pgError(t.db.insert(authTokens).values({ tenantId: A, userId: admin, kind: 'invite', tokenHash: sha('a'), expiresAt: later() }))).toMatch(
      /auth_tokens_token_hash_key/,
    );
    expect(await pgError(t.db.insert(authTokens).values({ tenantId: A, userId: admin, kind: 'invite', tokenHash: 'plain-token', expiresAt: later() }))).toMatch(
      /auth_tokens_token_hash_sha256/,
    );
    expect(await pgError(t.db.insert(authTokens).values({ tenantId: A, userId: admin, kind: 'invite', tokenHash: sha('b'), expiresAt: new Date(0) }))).toMatch(
      /auth_tokens_expires_after_created/,
    );
    const [u] = await t.db.insert(users).values({ tenantId: A, name: 'Convidado', email: 'conv@x.test', passwordHash: 'x', invitationPending: true }).returning();
    await t.db.insert(authTokens).values({ tenantId: A, userId: u!.id, kind: 'invite', tokenHash: sha('c'), expiresAt: later() });
    await t.db.execute(sql`delete from users where id = ${u!.id}`);
    expect(await t.db.select().from(authTokens).where(eq(authTokens.userId, u!.id))).toEqual([]);
  });

  it('totp_enabled_at needs a secret', async () => {
    expect(await pgError(t.db.update(users).set({ totpEnabledAt: new Date() }).where(eq(users.id, admin)))).toMatch(/users_totp_enabled_has_secret/);
    await t.db.update(users).set({ totpSecret: 'v1.k.iv.tag.ct', totpEnabledAt: new Date(), totpLastStep: 59_000_000 }).where(eq(users.id, admin));
  });
});
