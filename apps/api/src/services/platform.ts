/**
 * Platform administration (super admin): login with mandatory TOTP, institutions (tenants),
 * their master (tenant admin), entering a tenant through a hidden proxy user, metrics and audit.
 */
import { verify } from 'argon2';
import { randomBytes } from 'node:crypto';
import {
  agentRuns,
  and,
  auditLog,
  conversations,
  count,
  desc,
  eq,
  gte,
  hashPassword,
  isNull,
  lt,
  messages,
  or,
  platformAdmins,
  sql,
  tenants,
  users,
  whatsappInstances,
  type DbOrTx,
  type Tenant,
} from '@crm/db';
import { decryptSecrets, encryptSecrets, type EncryptionKey } from '@crm/shared';
import { AppError, conflict, notFound, unauthorized } from '../errors.js';
import { PG, pgErrorCode } from '../lib/pg-errors.js';
import { newTotpSecret, otpauthUrl, verifyTotp } from '../lib/totp.js';
import { audit } from './audit.js';
import { assertStrongPassword } from './passwords.js';
import { unusablePasswordHash } from './account.js';

let dummy: Promise<string> | undefined;
const dummyHash = () => (dummy ??= hashPassword('dummy-password-for-timing'));
const totpAad = (adminId: string) => `platform_admin:${adminId}:totp`;

export type PlatformAdminRow = typeof platformAdmins.$inferSelect;

export async function findPlatformAdminByEmail(db: DbOrTx, email: string) {
  const [row] = await db.select().from(platformAdmins).where(eq(platformAdmins.email, email.trim().toLowerCase()));
  return row ?? null;
}

export async function checkPassword(hash: string | undefined, password: string): Promise<boolean> {
  try {
    return await verify(hash ?? (await dummyHash()), password);
  } catch {
    return false;
  }
}

/** Password ok: the TOTP step (setup on first login: a new secret until a code confirms it). */
export async function startTotp(db: DbOrTx, keys: EncryptionKey[], admin: PlatformAdminRow) {
  if (admin.totpEnabledAt) return { setup: null };
  const secret = newTotpSecret();
  await db
    .update(platformAdmins)
    .set({ totpSecret: encryptSecrets({ totp: secret }, totpAad(admin.id), keys), updatedAt: sql`now()` })
    .where(eq(platformAdmins.id, admin.id));
  return { setup: { secret, otpauthUrl: otpauthUrl(secret, admin.email) } };
}

/** Verifies the code; the first valid code enables TOTP. */
export async function finishTotp(db: DbOrTx, keys: EncryptionKey[], adminId: string, code: string) {
  const [admin] = await db.select().from(platformAdmins).where(eq(platformAdmins.id, adminId));
  if (!admin?.active || !admin.totpSecret) throw unauthorized('Código inválido');
  const secret = decryptSecrets(admin.totpSecret, totpAad(admin.id), keys).totp;
  const step = secret ? verifyTotp(secret, code, Date.now(), admin.totpLastStep) : null;
  if (step === null) throw unauthorized('Código inválido');
  // Conditional update: two concurrent logins with the same code cannot both pass.
  const [row] = await db
    .update(platformAdmins)
    .set({ ...(admin.totpEnabledAt ? {} : { totpEnabledAt: sql`now()` }), totpLastStep: step, lastLoginAt: sql`now()`, updatedAt: sql`now()` })
    .where(and(eq(platformAdmins.id, admin.id), or(isNull(platformAdmins.totpLastStep), lt(platformAdmins.totpLastStep, step))))
    .returning();
  if (!row) throw unauthorized('Código inválido');
  return row;
}

export async function getPlatformAdmin(db: DbOrTx, id: string) {
  const [row] = await db.select().from(platformAdmins).where(eq(platformAdmins.id, id));
  if (!row) throw notFound('Administrador');
  return row;
}

export async function changePlatformAdminPassword(db: DbOrTx, id: string, current: string, next: string) {
  const admin = await getPlatformAdmin(db, id);
  if (!(await checkPassword(admin.passwordHash, current))) throw unauthorized('Senha atual incorreta');
  assertStrongPassword(next, admin.email);
  if (await checkPassword(admin.passwordHash, next)) throw new AppError('UNPROCESSABLE', 'A nova senha precisa ser diferente da atual', [{ path: 'newPassword', message: 'same as current' }]);
  await db.update(platformAdmins).set({ passwordHash: await hashPassword(next), mustChangePassword: false, updatedAt: sql`now()` }).where(eq(platformAdmins.id, id));
}

// ---------------------------------------------------------------------------
// institutions
// ---------------------------------------------------------------------------
export async function listTenants(db: DbOrTx) {
  const [rows, userCounts, instanceCounts] = await Promise.all([
    db.select().from(tenants).orderBy(tenants.name),
    db.select({ tenantId: users.tenantId, n: count() }).from(users).where(isNull(users.platformAdminId)).groupBy(users.tenantId),
    db.select({ tenantId: whatsappInstances.tenantId, n: count() }).from(whatsappInstances).groupBy(whatsappInstances.tenantId),
  ]);
  const u = new Map(userCounts.map((r) => [r.tenantId, r.n]));
  const i = new Map(instanceCounts.map((r) => [r.tenantId, r.n]));
  return rows.map((t) => ({ ...tenantView(t), usersCount: u.get(t.id) ?? 0, instancesCount: i.get(t.id) ?? 0 }));
}

export const tenantView = (t: Tenant) => ({
  id: t.id,
  name: t.name,
  slug: t.slug,
  timezone: t.timezone,
  status: t.status,
  suspendedAt: t.suspendedAt,
  suspendedReason: t.suspendedReason,
  createdAt: t.createdAt,
});

export async function getTenant(db: DbOrTx, id: string) {
  const [row] = await db.select().from(tenants).where(eq(tenants.id, id));
  if (!row) throw notFound('Instituição');
  return row;
}

export async function createTenant(db: DbOrTx, input: { name: string; slug: string; timezone?: string | undefined }) {
  try {
    const [row] = await db
      .insert(tenants)
      .values({ name: input.name.trim(), slug: input.slug, ...(input.timezone ? { timezone: input.timezone } : {}) })
      .returning();
    return row!;
  } catch (err) {
    if (pgErrorCode(err) === PG.uniqueViolation) throw conflict('Slug já usado por outra instituição');
    throw err;
  }
}

export async function updateTenant(
  db: DbOrTx,
  id: string,
  input: { name?: string | undefined; timezone?: string | undefined; status?: 'active' | 'suspended' | undefined; suspendedReason?: string | undefined },
) {
  const [row] = await db
    .update(tenants)
    .set({
      ...(input.name !== undefined ? { name: input.name.trim() } : {}),
      ...(input.timezone !== undefined ? { timezone: input.timezone } : {}),
      ...(input.status === 'suspended'
        ? { status: 'suspended' as const, suspendedAt: sql`coalesce(${tenants.suspendedAt}, now())`, suspendedReason: input.suspendedReason ?? null }
        : input.status === 'active'
          ? { status: 'active' as const, suspendedAt: null, suspendedReason: null }
          : {}),
      updatedAt: sql`now()`,
    })
    .where(eq(tenants.id, id))
    .returning();
  if (!row) throw notFound('Instituição');
  return row;
}

/** The master (tenant admin), created with a temporary password shown once. */
export async function createMaster(db: DbOrTx, tenantId: string, input: { name: string; email: string }) {
  await getTenant(db, tenantId);
  try {
    // Invite: the master sets its own password from the e-mail (sendInvite).
    const [user] = await db
      .insert(users)
      .values({ tenantId, name: input.name.trim(), email: input.email.trim().toLowerCase(), passwordHash: await unusablePasswordHash(), role: 'admin', invitationPending: true, mustChangePassword: false })
      .returning();
    return { user: user! };
  } catch (err) {
    if (pgErrorCode(err) === PG.uniqueViolation) throw conflict('E-mail já cadastrado');
    throw err;
  }
}

/** The super admin's hidden admin user inside a tenant (FKs such as approved_by point to it). */
export async function ensureProxyUser(db: DbOrTx, tenantId: string, admin: { id: string; name: string }) {
  const [existing] = await db.select({ id: users.id }).from(users).where(and(eq(users.tenantId, tenantId), eq(users.platformAdminId, admin.id)));
  if (existing) return existing.id;
  const [row] = await db
    .insert(users)
    .values({
      tenantId,
      platformAdminId: admin.id,
      name: `${admin.name} (plataforma)`,
      email: `platform+${admin.id}.${tenantId}@platform.invalid`,
      passwordHash: await hashPassword(randomBytes(32).toString('hex')),
      role: 'admin',
    })
    .onConflictDoNothing()
    .returning({ id: users.id });
  if (row) return row.id;
  const [again] = await db.select({ id: users.id }).from(users).where(and(eq(users.tenantId, tenantId), eq(users.platformAdminId, admin.id)));
  return again!.id;
}

// ---------------------------------------------------------------------------
// metrics and audit
// ---------------------------------------------------------------------------
export async function platformMetrics(db: DbOrTx) {
  const day = sql`now() - interval '24 hours'`;
  const month = sql`now() - interval '30 days'`;
  const monthStart = sql`date_trunc('month', now())`;
  const [ts, us, inst, conv24, perTenantRows, sent, spend] = await Promise.all([
    db.select({ status: tenants.status, n: count() }).from(tenants).groupBy(tenants.status),
    db.select({ active: users.active, n: count() }).from(users).where(isNull(users.platformAdminId)).groupBy(users.active),
    db.select({ connected: sql<boolean>`${whatsappInstances.status} = 'CONNECTED'`, n: count() }).from(whatsappInstances).groupBy(sql`1`),
    db.select({ n: count() }).from(conversations).where(gte(conversations.createdAt, day)),
    db
      .select({ tenantId: conversations.tenantId, n: count() })
      .from(conversations)
      .where(gte(conversations.createdAt, month))
      .groupBy(conversations.tenantId),
    db
      .select({ tenantId: messages.tenantId, n: count() })
      .from(messages)
      .where(and(eq(messages.direction, 'outbound'), gte(messages.createdAt, sql`date_trunc('day', now())`)))
      .groupBy(messages.tenantId),
    db
      .select({ tenantId: agentRuns.tenantId, usd: sql<string>`coalesce(sum(${agentRuns.costUsd}), 0)` })
      .from(agentRuns)
      .where(gte(agentRuns.createdAt, monthStart))
      .groupBy(agentRuns.tenantId),
  ]);
  const tenantRows = await listTenants(db);
  const conv30 = new Map(perTenantRows.map((r) => [r.tenantId, r.n]));
  const sentToday = new Map(sent.map((r) => [r.tenantId, r.n]));
  const usd = new Map(spend.map((r) => [r.tenantId, Number(r.usd)]));
  const sum = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);
  return {
    tenants: {
      total: ts.reduce((a, r) => a + r.n, 0),
      active: ts.find((r) => r.status === 'active')?.n ?? 0,
      suspended: ts.find((r) => r.status === 'suspended')?.n ?? 0,
    },
    users: { total: us.reduce((a, r) => a + r.n, 0), active: us.find((r) => r.active)?.n ?? 0 },
    instances: { total: inst.reduce((a, r) => a + r.n, 0), connected: inst.find((r) => r.connected)?.n ?? 0 },
    conversations: { last24h: conv24[0]?.n ?? 0, last30d: sum(conv30) },
    messages: { sentToday: sum(sentToday) },
    aiSpendUsdMonth: Math.round(sum(usd) * 1e6) / 1e6,
    perTenant: tenantRows.map((t) => ({
      tenantId: t.id,
      name: t.name,
      status: t.status,
      users: t.usersCount,
      conversations30d: conv30.get(t.id) ?? 0,
      messagesSentToday: sentToday.get(t.id) ?? 0,
      aiSpendUsdMonth: usd.get(t.id) ?? 0,
    })),
  };
}

export async function listAudit(db: DbOrTx, f: { tenantId?: string | undefined; limit: number; offset: number }) {
  const where = f.tenantId ? eq(auditLog.tenantId, f.tenantId) : undefined;
  const [items, [total]] = await Promise.all([
    db
      .select({
        id: auditLog.id,
        platformAdminId: auditLog.platformAdminId,
        adminName: platformAdmins.name,
        userId: auditLog.userId,
        tenantId: auditLog.tenantId,
        tenantName: tenants.name,
        action: auditLog.action,
        targetType: auditLog.targetType,
        targetId: auditLog.targetId,
        method: auditLog.method,
        path: auditLog.path,
        statusCode: auditLog.statusCode,
        ip: auditLog.ip,
        createdAt: auditLog.createdAt,
      })
      .from(auditLog)
      .leftJoin(platformAdmins, eq(platformAdmins.id, auditLog.platformAdminId))
      .leftJoin(tenants, eq(tenants.id, auditLog.tenantId))
      .where(where)
      .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
      .limit(f.limit)
      .offset(f.offset),
    db.select({ n: count() }).from(auditLog).where(where),
  ]);
  return { items, total: total?.n ?? 0 };
}

export { audit };
