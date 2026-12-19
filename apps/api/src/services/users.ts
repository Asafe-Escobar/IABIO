import { verify } from 'argon2';
import { and, asc, eq, hashPassword, sql, users, type User } from '@crm/db';
import type { UserRole } from '@crm/shared';
import { conflict, notFound, unauthorized } from '../errors.js';
import { PG, pgErrorCode } from '../lib/pg-errors.js';
import type { ServiceCtx } from './context.js';

// Verified when the e-mail does not exist, so a miss costs the same as a wrong password.
let dummyHash: Promise<string> | undefined;
const getDummyHash = () => (dummyHash ??= hashPassword('dummy-password-for-timing'));

/** Login by e-mail + password (argon2). Same error for unknown e-mail, wrong password or inactive user. */
export async function authenticateUser(ctx: Pick<ServiceCtx, 'db'>, email: string, password: string): Promise<User> {
  const normalized = email.trim().toLowerCase();
  const [user] = await ctx.db.select().from(users).where(eq(users.email, normalized));
  const hash = user?.passwordHash ?? (await getDummyHash());
  let ok = false;
  try {
    ok = await verify(hash, password);
  } catch {
    ok = false;
  }
  if (!user || !ok || !user.active) throw unauthorized('E-mail ou senha inválidos');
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

export async function listUsers(ctx: Pick<ServiceCtx, 'db'>, tenantId: string): Promise<User[]> {
  return ctx.db.select().from(users).where(eq(users.tenantId, tenantId)).orderBy(asc(users.name));
}

export async function createUser(
  ctx: Pick<ServiceCtx, 'db'>,
  tenantId: string,
  input: { name: string; email: string; password: string; role: UserRole },
): Promise<User> {
  try {
    const [row] = await ctx.db
      .insert(users)
      .values({
        tenantId,
        name: input.name.trim(),
        email: input.email.trim().toLowerCase(),
        passwordHash: await hashPassword(input.password),
        role: input.role,
      })
      .returning();
    if (!row) throw new Error('user insert failed');
    return row;
  } catch (err) {
    if (pgErrorCode(err) === PG.uniqueViolation) throw conflict('E-mail já cadastrado');
    throw err;
  }
}

export async function updateUser(
  ctx: Pick<ServiceCtx, 'db'>,
  tenantId: string,
  id: string,
  input: { name?: string | undefined; role?: UserRole | undefined; active?: boolean | undefined; password?: string | undefined },
): Promise<User> {
  const passwordHash = input.password !== undefined ? await hashPassword(input.password) : undefined;
  return ctx.db.transaction(async (tx) => {
    // Lock the tenant's active admins so two concurrent demotions cannot both pass the check.
    const admins = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.tenantId, tenantId), eq(users.role, 'admin'), eq(users.active, true)))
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
        ...(passwordHash !== undefined ? { passwordHash } : {}),
        updatedAt: sql`now()`,
      })
      .where(and(eq(users.tenantId, tenantId), eq(users.id, id)))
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
