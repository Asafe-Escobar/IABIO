/**
 * Account flows by e-mail: forgot/reset password (30 min, single use, never says whether the
 * e-mail exists) and invites (7 days, the invited user sets its own password).
 */
import { randomBytes } from 'node:crypto';
import { and, eq, hashPassword, isNull, sql, tenants, users, type DbOrTx, type User } from '@crm/db';
import { AppError } from '../errors.js';
import type { Mailer } from '../lib/mailer.js';
import { inviteMail, resetPasswordMail } from './account-mail.js';
import { consumeAuthToken, INVITE_TTL_MS, issueAuthToken, peekAuthToken, RESET_TTL_MS, tokenInvalid } from './auth-tokens.js';
import { assertStrongPassword } from './passwords.js';

export interface MailCtx {
  db: DbOrTx;
  mailer: Mailer;
  appUrl: string;
  log: { error: (obj: object, msg: string) => void };
}

/** Unusable password of an invited user until it accepts (nobody knows it). */
export const unusablePasswordHash = () => hashPassword(randomBytes(32).toString('base64url'));

/**
 * Always resolves (the route answers 202 either way). Only an active, already-onboarded user of
 * an active institution gets a link; the e-mail goes out in the background so the response
 * time does not reveal whether the address exists.
 */
export async function requestPasswordReset(m: MailCtx, email: string): Promise<{ userId: string; tenantId: string } | null> {
  const [row] = await m.db
    .select({ user: users, tenantStatus: tenants.status })
    .from(users)
    .innerJoin(tenants, eq(tenants.id, users.tenantId))
    .where(and(eq(users.email, email.trim().toLowerCase()), isNull(users.platformAdminId)));
  if (!row || !row.user.active || row.user.invitationPending || row.tenantStatus !== 'active') return null;
  const { token } = await issueAuthToken(m.db, { tenantId: row.user.tenantId, userId: row.user.id, kind: 'password_reset', ttlMs: RESET_TTL_MS });
  void m.mailer.send(resetPasswordMail(m.appUrl, row.user, token)).catch((err: unknown) => m.log.error({ err: String(err) }, 'password reset e-mail failed'));
  return { userId: row.user.id, tenantId: row.user.tenantId };
}

/** New password from the link; revokes every session issued before it. */
export async function resetPassword(db: DbOrTx, token: string, newPassword: string): Promise<User> {
  return db.transaction(async (tx) => {
    const { user } = await consumeAuthToken(tx, token, 'password_reset');
    assertStrongPassword(newPassword, user.email, 'newPassword');
    const [row] = await tx
      .update(users)
      .set({
        passwordHash: await hashPassword(newPassword),
        mustChangePassword: false,
        passwordChangedAt: sql`now()`,
        sessionsValidAfter: sql`date_trunc('second', now())`,
        updatedAt: sql`now()`,
      })
      .where(and(eq(users.tenantId, user.tenantId), eq(users.id, user.id)))
      .returning();
    return row!;
  });
}

/** Sends (or re-sends) the invite e-mail; earlier invite links stop working. False if the mail failed. */
export async function sendInvite(m: MailCtx, user: Pick<User, 'id' | 'tenantId' | 'email' | 'name' | 'invitationPending'>): Promise<boolean> {
  if (!user.invitationPending) throw new AppError('CONFLICT', 'Este usuário já aceitou o convite');
  const [tenant] = await m.db.select({ name: tenants.name }).from(tenants).where(eq(tenants.id, user.tenantId));
  const { token } = await issueAuthToken(m.db, { tenantId: user.tenantId, userId: user.id, kind: 'invite', ttlMs: INVITE_TTL_MS });
  try {
    await m.mailer.send(inviteMail(m.appUrl, user, tenant?.name ?? 'IABIO', token));
    return true;
  } catch (err) {
    m.log.error({ err: String(err) }, 'invite e-mail failed');
    return false;
  }
}

export async function getInvite(db: DbOrTx, token: string) {
  const row = await peekAuthToken(db, token, 'invite');
  if (!row.user.invitationPending) throw tokenInvalid();
  return { email: row.user.email, name: row.user.name, tenantName: row.tenantName, role: row.user.role, expiresAt: row.expiresAt };
}

/** The invited user sets its password (and may fix its name); logs in right away. */
export async function acceptInvite(db: DbOrTx, token: string, password: string, name?: string): Promise<User> {
  return db.transaction(async (tx) => {
    const { user } = await consumeAuthToken(tx, token, 'invite');
    if (!user.invitationPending) throw tokenInvalid();
    assertStrongPassword(password, user.email, 'password');
    const [row] = await tx
      .update(users)
      .set({
        passwordHash: await hashPassword(password),
        invitationPending: false,
        mustChangePassword: false,
        passwordChangedAt: sql`now()`,
        ...(name ? { name: name.trim() } : {}),
        updatedAt: sql`now()`,
      })
      .where(and(eq(users.tenantId, user.tenantId), eq(users.id, user.id)))
      .returning();
    return row!;
  });
}
