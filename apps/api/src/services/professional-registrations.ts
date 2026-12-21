/**
 * Professional registration per clinic: a professional fills the public signup form of an
 * institution (name, e-mail, password, specialty: physician / nutritionist / nurse /
 * physiotherapist, council registry) and the request stays `pending` until the manager
 * (admin master / manager) approves or rejects it. Approval creates the clinical user.
 */
import {
  and,
  desc,
  eq,
  hashPassword,
  professionalRegistrations,
  sql,
  tenants,
  users,
  type DbOrTx,
} from '@crm/db';
import { type ClinicalSpecialty, type ProfessionalRegistrationStatus } from '@crm/shared';
import { AppError, conflict, notFound } from '../errors.js';
import { assertStrongPassword } from './passwords.js';

/** The institution of a signup link (by slug); never the whole list of tenants. */
export async function findPublicInstitution(db: DbOrTx, slug: string) {
  return db
    .select({ id: tenants.id, name: tenants.name, slug: tenants.slug })
    .from(tenants)
    .where(and(eq(tenants.slug, slug.trim().toLowerCase()), eq(tenants.status, 'active')))
    .limit(1);
}

export interface ProfessionalRegistrationInput {
  tenantId: string;
  name: string;
  email: string;
  password: string;
  specialty: ClinicalSpecialty;
  registry: string;
  phone?: string | undefined;
}

export async function registerProfessional(db: DbOrTx, input: ProfessionalRegistrationInput) {
  const [tenant] = await db.select({ id: tenants.id, status: tenants.status }).from(tenants).where(eq(tenants.id, input.tenantId));
  if (!tenant) throw notFound('Instituição');
  if (tenant.status !== 'active') throw new AppError('TENANT_SUSPENDED', 'Instituição indisponível para cadastro');
  const email = input.email.trim().toLowerCase();
  assertStrongPassword(input.password, email, 'password');
  // Same answer whether the e-mail is known or not (no enumeration): a duplicate is dropped silently.
  const [existingUser] = await db.select({ id: users.id }).from(users).where(eq(users.email, email));
  const [existingReg] = await db.select({ id: professionalRegistrations.id }).from(professionalRegistrations).where(eq(professionalRegistrations.email, email));
  if (existingUser || existingReg) {
    await hashPassword(input.password); // same timing as a new signup
    return { status: 'pending' as const };
  }
  await db
    .insert(professionalRegistrations)
    .values({
      tenantId: input.tenantId,
      name: input.name.trim(),
      email,
      passwordHash: await hashPassword(input.password),
      specialty: input.specialty,
      registry: input.registry.trim(),
      phone: input.phone?.trim() || null,
    })
    .onConflictDoNothing();
  return { status: 'pending' as const };
}

/** Manager view: requests of the institution with status filter (default pending), never the password hash. */
export async function listProfessionalRegistrations(db: DbOrTx, tenantId: string, status: ProfessionalRegistrationStatus = 'pending') {
  return db
    .select({
      id: professionalRegistrations.id,
      tenantId: professionalRegistrations.tenantId,
      name: professionalRegistrations.name,
      email: professionalRegistrations.email,
      specialty: professionalRegistrations.specialty,
      registry: professionalRegistrations.registry,
      phone: professionalRegistrations.phone,
      status: professionalRegistrations.status,
      rejectionReason: professionalRegistrations.rejectionReason,
      reviewedBy: professionalRegistrations.reviewedBy,
      reviewedAt: professionalRegistrations.reviewedAt,
      createdUserId: professionalRegistrations.createdUserId,
      createdAt: professionalRegistrations.createdAt,
      updatedAt: professionalRegistrations.updatedAt,
    })
    .from(professionalRegistrations)
    .where(and(eq(professionalRegistrations.tenantId, tenantId), eq(professionalRegistrations.status, status)))
    .orderBy(desc(professionalRegistrations.createdAt))
    .limit(200);
}

/** Approves the registration: creates the clinical user with the chosen specialty and the password set at signup. */
export async function approveProfessionalRegistration(db: DbOrTx, tenantId: string, id: string, actorId: string) {
  return db.transaction(async (tx) => {
    const [reg] = await tx.select().from(professionalRegistrations).where(and(eq(professionalRegistrations.tenantId, tenantId), eq(professionalRegistrations.id, id))).for('update');
    if (!reg) throw notFound('Cadastro de profissional');
    if (reg.status !== 'pending') throw conflict('Este cadastro já foi analisado');
    const [taken] = await tx.select({ id: users.id }).from(users).where(eq(users.email, reg.email));
    if (taken) throw conflict('E-mail já cadastrado');
    const [user] = await tx
      .insert(users)
      .values({
        tenantId,
        name: reg.name,
        email: reg.email,
        passwordHash: reg.passwordHash,
        role: 'doctor',
        clinicalSpecialty: reg.specialty,
        clinicalDirector: false,
        active: true,
        mustChangePassword: false,
      })
      .returning();
    if (!user) throw new AppError('INTERNAL_ERROR', 'user insert failed');
    await tx
      .update(professionalRegistrations)
      .set({ status: 'approved', reviewedBy: actorId, reviewedAt: sql`now()`, createdUserId: user.id, updatedAt: sql`now()` })
      .where(and(eq(professionalRegistrations.tenantId, tenantId), eq(professionalRegistrations.id, id)));
    return user;
  });
}

export async function rejectProfessionalRegistration(db: DbOrTx, tenantId: string, id: string, actorId: string, reason?: string) {
  const [row] = await db
    .update(professionalRegistrations)
    .set({ status: 'rejected', rejectionReason: reason?.trim() || null, reviewedBy: actorId, reviewedAt: sql`now()`, updatedAt: sql`now()` })
    .where(and(eq(professionalRegistrations.tenantId, tenantId), eq(professionalRegistrations.id, id), eq(professionalRegistrations.status, 'pending')))
    .returning({ id: professionalRegistrations.id, status: professionalRegistrations.status });
  if (!row) {
    const [existing] = await db.select({ id: professionalRegistrations.id }).from(professionalRegistrations).where(and(eq(professionalRegistrations.tenantId, tenantId), eq(professionalRegistrations.id, id)));
    if (existing) throw conflict('Este cadastro já foi analisado');
    throw notFound('Cadastro de profissional');
  }
  return row;
}
