/**
 * Optional TOTP second factor for institution masters (role admin). Secret encrypted with
 * AES-GCM (AAD bound to the user); a code is never accepted twice (last accepted step).
 */
import { verify } from 'argon2';
import { and, eq, isNull, lt, or, sql, users, type DbOrTx, type User } from '@crm/db';
import { decryptSecrets, encryptSecrets, type EncryptionKey } from '@crm/shared';
import { AppError, conflict, unauthorized } from '../errors.js';
import { newTotpSecret, otpauthUrl, verifyTotp } from '../lib/totp.js';

const aad = (userId: string) => `user:${userId}:totp`;
const where = (u: Pick<User, 'tenantId' | 'id'>) => and(eq(users.tenantId, u.tenantId), eq(users.id, u.id));

/** New secret (replaces an unconfirmed one); 409 if 2FA is already on. */
export async function setupUserTotp(db: DbOrTx, keys: EncryptionKey[], user: User) {
  if (user.totpEnabledAt) throw conflict('A verificação em duas etapas já está ativa');
  const secret = newTotpSecret();
  await db.update(users).set({ totpSecret: encryptSecrets({ totp: secret }, aad(user.id), keys), totpLastStep: null, updatedAt: sql`now()` }).where(where(user));
  return { secret, otpauthUrl: otpauthUrl(secret, user.email) };
}

/** Checks a code against the stored secret and records its step (atomic: no reuse). */
export async function checkUserTotp(db: DbOrTx, keys: EncryptionKey[], user: User, code: string, extra: { totpEnabledAt?: ReturnType<typeof sql>; lastLoginAt?: ReturnType<typeof sql> } = {}) {
  const secret = user.totpSecret ? decryptSecrets(user.totpSecret, aad(user.id), keys).totp : undefined;
  const step = secret ? verifyTotp(secret, code, Date.now(), user.totpLastStep) : null;
  if (step === null) throw unauthorized('Código inválido');
  const [row] = await db
    .update(users)
    .set({ totpLastStep: step, updatedAt: sql`now()`, ...extra })
    .where(and(where(user), or(isNull(users.totpLastStep), lt(users.totpLastStep, step))))
    .returning();
  if (!row) throw unauthorized('Código inválido');
  return row;
}

export async function enableUserTotp(db: DbOrTx, keys: EncryptionKey[], user: User, code: string) {
  if (user.totpEnabledAt) throw conflict('A verificação em duas etapas já está ativa');
  if (!user.totpSecret) throw new AppError('UNPROCESSABLE', 'Comece pela configuração (POST /auth/2fa/setup)');
  await checkUserTotp(db, keys, user, code, { totpEnabledAt: sql`now()` });
}

/** Turning it off needs the password and a current code. */
export async function disableUserTotp(db: DbOrTx, keys: EncryptionKey[], user: User, password: string, code: string) {
  if (!user.totpEnabledAt) throw conflict('A verificação em duas etapas não está ativa');
  if (!(await verify(user.passwordHash, password).catch(() => false))) throw unauthorized('Senha incorreta');
  await checkUserTotp(db, keys, user, code);
  await clearUserTotp(db, user);
}

export async function clearUserTotp(db: DbOrTx, user: Pick<User, 'tenantId' | 'id'>) {
  await db.update(users).set({ totpSecret: null, totpEnabledAt: null, totpLastStep: null, updatedAt: sql`now()` }).where(where(user));
}
