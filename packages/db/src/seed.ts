import { hash } from 'argon2';
import { eq } from 'drizzle-orm';
import { DEFAULT_AGENT_CONFIG, DEFAULT_AGENT_PROFILE, DEFAULT_HANDOFF_THRESHOLD, DEFAULT_TIMEZONE, passwordProblems } from '@crm/shared';
import type { DbOrTx } from './client.js';
import { agentProfiles, platformAdmins, tenants, users } from './schema/tables.js';

export interface SeedOptions {
  tenantName?: string;
  tenantSlug?: string;
  adminName?: string;
  adminEmail?: string;
  adminPassword?: string;
}

export interface SeedResult {
  tenantId: string;
  adminUserId: string;
  created: { tenant: boolean; admin: boolean };
}

export const DEFAULT_SEED = {
  tenantName: 'Empresa Demo',
  tenantSlug: 'demo',
  adminName: 'Administrador',
  adminEmail: 'admin@example.com',
  adminPassword: 'admin123456',
} as const;

/** Hashes a password with argon2id (library defaults). */
export const hashPassword = (password: string): Promise<string> => hash(password, { type: 2 /* argon2id */ });

/**
 * Creates one tenant and one admin user. Idempotent: an existing tenant (by
 * slug) or user (by e-mail) is reused and never overwritten.
 */
export async function seed(db: DbOrTx, opts: SeedOptions = {}): Promise<SeedResult> {
  const o = { ...DEFAULT_SEED, ...opts };
  const email = o.adminEmail.trim().toLowerCase();

  const insertedTenant = await db
    .insert(tenants)
    .values({
      name: o.tenantName,
      slug: o.tenantSlug,
      timezone: DEFAULT_TIMEZONE,
      handoffThreshold: DEFAULT_HANDOFF_THRESHOLD,
      agentConfig: DEFAULT_AGENT_CONFIG,
    })
    .onConflictDoNothing({ target: tenants.slug })
    .returning({ id: tenants.id });
  const tenant =
    insertedTenant[0] ?? (await db.select({ id: tenants.id }).from(tenants).where(eq(tenants.slug, o.tenantSlug)))[0];
  if (!tenant) throw new Error('seed: tenant not found after insert');

  // Template profile v1 (active) so the agent runs before onboarding fills the real one.
  await db
    .insert(agentProfiles)
    .values({
      tenantId: tenant.id,
      version: 1,
      profile: { ...DEFAULT_AGENT_PROFILE, companyName: o.tenantName },
      isActive: true,
      activatedAt: new Date(),
      note: 'seed: modelo de exemplo',
    })
    .onConflictDoNothing({ target: [agentProfiles.tenantId, agentProfiles.version] });

  const existingUser = (await db.select({ id: users.id }).from(users).where(eq(users.email, email)))[0];
  if (existingUser) {
    return { tenantId: tenant.id, adminUserId: existingUser.id, created: { tenant: !!insertedTenant[0], admin: false } };
  }

  const [admin] = await db
    .insert(users)
    .values({
      tenantId: tenant.id,
      name: o.adminName,
      email,
      passwordHash: await hashPassword(o.adminPassword),
      role: 'admin',
    })
    .returning({ id: users.id });
  if (!admin) throw new Error('seed: admin insert failed');

  return { tenantId: tenant.id, adminUserId: admin.id, created: { tenant: !!insertedTenant[0], admin: true } };
}

export interface SuperAdminSeed {
  email?: string | undefined;
  password?: string | undefined;
  name?: string | undefined;
}

/**
 * Platform super admin from SUPER_ADMIN_EMAIL / SUPER_ADMIN_PASSWORD (never
 * hardcoded). Skipped when either is empty; an existing admin (by e-mail) is
 * never overwritten. Must change the password and enroll TOTP on first login.
 */
export async function seedSuperAdmin(db: DbOrTx, o: SuperAdminSeed): Promise<{ id: string; created: boolean } | null> {
  const email = o.email?.trim().toLowerCase();
  if (!email || !o.password) return null;
  const [existing] = await db.select({ id: platformAdmins.id }).from(platformAdmins).where(eq(platformAdmins.email, email));
  if (existing) return { id: existing.id, created: false };
  const problems = passwordProblems(o.password);
  if (problems.length) throw new Error(`SUPER_ADMIN_PASSWORD is too weak: needs ${problems.join(', ')}`);
  const [row] = await db
    .insert(platformAdmins)
    .values({ email, name: o.name ?? 'Super admin', passwordHash: await hashPassword(o.password), mustChangePassword: true })
    .onConflictDoNothing({ target: platformAdmins.email })
    .returning({ id: platformAdmins.id });
  if (row) return { id: row.id, created: true };
  const [again] = await db.select({ id: platformAdmins.id }).from(platformAdmins).where(eq(platformAdmins.email, email));
  return again ? { id: again.id, created: false } : null;
}
