import { verify } from 'argon2';
import { and, asc, contacts, eq, hashPassword, isNull, professionalRegistrations, sql, tenants, users, type User } from '@crm/db';
import type { ClinicalSpecialty, UserRole } from '@crm/shared';
import { AppError, conflict, notFound, unauthorized } from '../errors.js';
import { assertStrongPassword, temporaryPassword } from './passwords.js';
import { PG, pgErrorCode } from '../lib/pg-errors.js';
import type { ServiceCtx } from './context.js';

// Verified when the e-mail does not exist, so a miss costs the same as a wrong password.
let dummyHash: Promise<string> | undefined;
const getDummyHash = () => (dummyHash ??= hashPassword('dummy-password-for-timing'));

/** Login by e-mail + password (argon2). Same error for unknown e-mail, wrong password or inactive user. */
export async function authenticateUser(ctx: Pick<ServiceCtx, 'db'>, email: string, password: string): Promise<User> {
  const normalized = email.trim().toLowerCase();
  const [user] = await ctx.db.select().from(users).where(eq(users.email, normalized));
  if (!user) {
    // Professional self-registration waiting for the manager: tell them why login fails.
    const [pending] = await ctx.db
      .select({ passwordHash: professionalRegistrations.passwordHash })
      .from(professionalRegistrations)
      .where(and(eq(professionalRegistrations.email, normalized), eq(professionalRegistrations.status, 'pending')));
    if (pending && (await verify(pending.passwordHash, password).catch(() => false))) {
      throw new AppError('FORBIDDEN', 'Cadastro aguardando liberação do gestor da clínica');
    }
  }
  const hash = user?.passwordHash ?? (await getDummyHash());
  let ok = false;
  try {
    ok = await verify(hash, password);
  } catch {
    ok = false;
  }
  if (!user || !ok || !user.active || user.platformAdminId) throw unauthorized('E-mail ou senha inválidos');
  const [tenant] = await ctx.db.select({ status: tenants.status }).from(tenants).where(eq(tenants.id, user.tenantId));
  if (tenant?.status !== 'active') throw new AppError('TENANT_SUSPENDED', 'Instituição suspensa');
  await ctx.db
    .update(users)
    .set({ lastLoginAt: sql`now()` })
    .where(and(eq(users.tenantId, user.tenantId), eq(users.id, user.id)));
  return user;
}

export async function getUser(ctx: Pick<ServiceCtx, 'db'>, tenantId: string, id: string): Promise<User> {
  const [row] = await ctx.db.select().from(users).where(and(eq(users.tenantId, tenantId), eq(users.id, id)));
  if (!row) throw notFound('Usuário');
  return row;
}

/** Same, but never the super admin's hidden proxy users (user administration). */
export async function getVisibleUser(ctx: Pick<ServiceCtx, 'db'>, tenantId: string, id: string): Promise<User> {
  const row = await getUser(ctx, tenantId, id);
  if (row.platformAdminId) throw notFound('Usuário');
  return row;
}

/** The user changes its own password (required on first access). */
export async function changeOwnPassword(ctx: Pick<ServiceCtx, 'db'>, tenantId: string, id: string, current: string, next: string) {
  const user = await getUser(ctx, tenantId, id);
  if (!(await verify(user.passwordHash, current).catch(() => false))) throw unauthorized('Senha atual incorreta');
  assertStrongPassword(next, user.email);
  if (await verify(user.passwordHash, next).catch(() => false)) {
    throw new AppError('UNPROCESSABLE', 'A nova senha precisa ser diferente da atual', [{ path: 'newPassword', message: 'same as current' }]);
  }
  await ctx.db
    .update(users)
    .set({ passwordHash: await hashPassword(next), mustChangePassword: false, passwordChangedAt: sql`now()`, updatedAt: sql`now()` })
    .where(and(eq(users.tenantId, tenantId), eq(users.id, id)));
}

export async function listUsers(ctx: Pick<ServiceCtx, 'db'>, tenantId: string): Promise<User[]> {
  return ctx.db.select().from(users).where(and(eq(users.tenantId, tenantId), isNull(users.platformAdminId))).orderBy(asc(users.name));
}

export async function createUser(
  ctx: Pick<ServiceCtx, 'db'>,
  tenantId: string,
  input: { name: string; email: string; password?: string | undefined; role: UserRole; clinicalDirector?: boolean | undefined; patientContactId?: string | undefined; clinicalSpecialty?: ClinicalSpecialty | undefined },
): Promise<User & { temporaryPassword?: string }> {
  if (input.role === 'patient' && !input.patientContactId) throw new AppError('UNPROCESSABLE', 'Usuário do portal do paciente precisa de patientContactId');
  if (input.patientContactId) {
    const [contact] = await ctx.db.select({ id: contacts.id }).from(contacts).where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, input.patientContactId)));
    if (!contact) throw notFound('Contato do paciente');
  }
  // Always a temporary password: the user must change it on first access.
  if (input.password !== undefined) assertStrongPassword(input.password, input.email, 'password');
  const password = input.password ?? temporaryPassword();
  try {
    const [row] = await ctx.db
      .insert(users)
      .values({
        tenantId,
        name: input.name.trim(),
        email: input.email.trim().toLowerCase(),
        passwordHash: await hashPassword(password),
        role: input.role,
        clinicalDirector: input.role === 'doctor' && input.clinicalDirector === true,
        clinicalSpecialty: input.role === 'doctor' ? (input.clinicalSpecialty ?? 'physician') : null,
        patientContactId: input.role === 'patient' ? (input.patientContactId ?? null) : null,
        mustChangePassword: true,
      })
      .returning();
    if (!row) throw new Error('user insert failed');
    return input.password === undefined ? { ...row, temporaryPassword: password } : row;
  } catch (err) {
    if (pgErrorCode(err) === PG.uniqueViolation) throw conflict('E-mail já cadastrado');
    throw err;
  }
}

export async function updateUser(
  ctx: Pick<ServiceCtx, 'db'>,
  tenantId: string,
  id: string,
  input: { name?: string | undefined; role?: UserRole | undefined; active?: boolean | undefined; password?: string | undefined; clinicalSpecialty?: ClinicalSpecialty | undefined; clinicalDirector?: boolean | undefined },
): Promise<User> {
  const passwordHash = input.password !== undefined ? await hashPassword(input.password) : undefined;
  if (input.password !== undefined) assertStrongPassword(input.password, undefined, 'password');
  return ctx.db.transaction(async (tx) => {
    // Lock the tenant's active admins so two concurrent demotions cannot both pass the check.
    const admins = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.tenantId, tenantId), eq(users.role, 'admin'), eq(users.active, true), isNull(users.platformAdminId)))
      .for('update');
    const isActiveAdmin = admins.some((a) => a.id === id);
    const losesAdmin = (input.role !== undefined && input.role !== 'admin') || input.active === false;
    if (isActiveAdmin && losesAdmin && admins.length <= 1) {
      throw conflict('O tenant precisa de ao menos um administrador ativo');
    }
    const [row] = await tx
      .update(users)
      .set({
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        ...(input.role !== undefined ? { role: input.role } : {}),
        ...(input.active !== undefined ? { active: input.active, ...(input.active ? {} : { online: false }) } : {}),
        ...(input.clinicalSpecialty !== undefined ? { clinicalSpecialty: input.clinicalSpecialty } : {}),
        ...(input.clinicalDirector !== undefined ? { clinicalDirector: input.clinicalDirector } : {}),
        ...(input.role !== undefined && input.role !== 'doctor' ? { clinicalDirector: false, clinicalSpecialty: null } : {}),
        // A password set by an admin is temporary.
        ...(passwordHash !== undefined ? { passwordHash, mustChangePassword: true } : {}),
        updatedAt: sql`now()`,
      })
      .where(and(eq(users.tenantId, tenantId), eq(users.id, id), isNull(users.platformAdminId)))
      .returning();
    if (!row) throw notFound('Usuário');
    return row;
  });
}

/** Attendant availability, used by the round-robin of handoffs (§9). */
export async function setPresence(ctx: Pick<ServiceCtx, 'db'>, tenantId: string, id: string, online: boolean): Promise<User> {
  const [row] = await ctx.db
    .update(users)
    .set({ online, updatedAt: sql`now()` })
    .where(and(eq(users.tenantId, tenantId), eq(users.id, id)))
    .returning();
  if (!row) throw notFound('Usuário');
  return row;
}
