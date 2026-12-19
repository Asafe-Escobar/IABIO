import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from '../src/orm.js';
import { auditLog, platformAdmins, tenants, users } from '../src/schema/index.js';
import { hashPassword, seed, seedSuperAdmin } from '../src/seed.js';
import { createTestDb, type TestDb } from '../src/testing.js';

let t: TestDb;
let A: string;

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
  A = (await seed(t.db)).tenantId;
}, 60_000);
afterAll(() => t.close());

describe('platform admin', () => {
  it('seed: skipped without env, refuses a weak password, creates once with must_change_password', async () => {
    expect(await seedSuperAdmin(t.db, { email: '', password: '' })).toBeNull();
    await expect(seedSuperAdmin(t.db, { email: 'owner@iabio.test', password: 'fraca123' })).rejects.toThrow(/too weak/);
    const r = await seedSuperAdmin(t.db, { email: ' Owner@IABIO.test ', password: 'Senh@Forte2026!' });
    expect(r?.created).toBe(true);
    expect(await seedSuperAdmin(t.db, { email: 'owner@iabio.test', password: 'Outr@Senha2026!' })).toEqual({ id: r!.id, created: false });
    const [row] = await t.db.select().from(platformAdmins).where(eq(platformAdmins.id, r!.id));
    expect(row).toMatchObject({ email: 'owner@iabio.test', mustChangePassword: true, totpSecret: null, active: true });
    expect(row!.passwordHash).not.toContain('Senh@Forte2026!');
  });

  it('totp_enabled_at needs a secret; e-mail lower-case and unique', async () => {
    const passwordHash = await hashPassword('x');
    expect(await pgError(t.db.insert(platformAdmins).values({ name: 'x', email: 'a@b.test', passwordHash, totpEnabledAt: new Date() }))).toMatch(
      /platform_admins_totp_enabled_has_secret/,
    );
    expect(await pgError(t.db.insert(platformAdmins).values({ name: 'x', email: 'A@b.test', passwordHash }))).toMatch(/platform_admins_email_lowercase/);
    expect(await pgError(t.db.insert(platformAdmins).values({ name: 'x', email: 'owner@iabio.test', passwordHash }))).toMatch(/platform_admins_email_key/);
  });

  it('one proxy user per super admin and tenant', async () => {
    const [pa] = await t.db.select().from(platformAdmins).limit(1);
    const passwordHash = await hashPassword('no-login');
    await t.db.insert(users).values({ tenantId: A, name: 'Super admin', email: 'proxy+a@iabio.test', passwordHash, role: 'admin', platformAdminId: pa!.id });
    expect(
      await pgError(t.db.insert(users).values({ tenantId: A, name: 'x', email: 'proxy2+a@iabio.test', passwordHash, role: 'admin', platformAdminId: pa!.id })),
    ).toMatch(/users_tenant_platform_admin_key/);
  });

  it('tenants: active by default; suspended needs suspended_at', async () => {
    const [b] = await t.db.insert(tenants).values({ name: 'B', slug: 'b-plat' }).returning();
    expect(b!.status).toBe('active');
    expect(await pgError(t.db.update(tenants).set({ status: 'suspended' }).where(eq(tenants.id, b!.id)))).toMatch(/tenants_suspended_has_suspended_at/);
    await t.db.update(tenants).set({ status: 'suspended', suspendedAt: new Date(), suspendedReason: 'inadimplência' }).where(eq(tenants.id, b!.id));
  });

  it('audit_log: writes for any tenant (also suspended), append-only, survives tenant deletion', async () => {
    const [pa] = await t.db.select().from(platformAdmins).limit(1);
    const [c] = await t.db.insert(tenants).values({ name: 'C', slug: 'c-plat', status: 'suspended', suspendedAt: new Date() }).returning();
    const [e] = await t.db
      .insert(auditLog)
      .values({ tenantId: c!.id, platformAdminId: pa!.id, action: 'tenant.enter', method: 'POST', path: '/v1/platform/tenants/x/enter', statusCode: 200, metadata: { reason: 'suporte' } })
      .returning();
    await t.db.insert(auditLog).values({ action: 'platform.login_failed', ip: '127.0.0.1' });
    expect(await pgError(t.db.update(auditLog).set({ action: 'x' }).where(eq(auditLog.id, e!.id)))).toMatch(/append-only/);
    expect(await pgError(t.db.delete(auditLog).where(eq(auditLog.id, e!.id)))).toMatch(/append-only/);
    await t.db.execute(sql`delete from tenants where id = ${c!.id}`);
    const [kept] = await t.db.select().from(auditLog).where(eq(auditLog.id, e!.id));
    expect(kept).toMatchObject({ tenantId: null, platformAdminId: pa!.id, action: 'tenant.enter' });
  });
});
