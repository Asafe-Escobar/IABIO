/**
 * Single-use e-mail tokens (password reset, invite). Only the SHA-256 of the token is stored;
 * the token itself exists only in the e-mail link. One live token per user and kind.
 */
import { createHash, randomBytes } from 'node:crypto';
import { and, authTokens, eq, gt, isNull, sql, tenants, users, type DbOrTx } from '@crm/db';
import { AppError } from '../errors.js';

export type AuthTokenKind = 'password_reset' | 'invite';
export const RESET_TTL_MS = 30 * 60_000;
export const INVITE_TTL_MS = 7 * 86_400_000;

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
export const tokenInvalid = () => new AppError('TOKEN_INVALID', 'Link inválido, expirado ou já usado');

export async function issueAuthToken(db: DbOrTx, input: { tenantId: string; userId: string; kind: AuthTokenKind; ttlMs: number }): Promise<{ token: string; expiresAt: Date }> {
  // Any earlier live token of the same kind stops working.
  await db
    .update(authTokens)
    .set({ usedAt: sql`now()`, updatedAt: sql`now()` })
    .where(and(eq(authTokens.tenantId, input.tenantId), eq(authTokens.userId, input.userId), eq(authTokens.kind, input.kind), isNull(authTokens.usedAt)));
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + input.ttlMs);
  await db.insert(authTokens).values({ tenantId: input.tenantId, userId: input.userId, kind: input.kind, tokenHash: hashToken(token), expiresAt });
  return { token, expiresAt };
}

const live = (token: string, kind: AuthTokenKind) =>
  and(eq(authTokens.tokenHash, hashToken(token)), eq(authTokens.kind, kind), isNull(authTokens.usedAt), gt(authTokens.expiresAt, sql`now()`));

/** Live token with its user and tenant (no side effect), or TOKEN_INVALID. */
export async function peekAuthToken(db: DbOrTx, token: string, kind: AuthTokenKind) {
  const [row] = await db
    .select({ tokenId: authTokens.id, expiresAt: authTokens.expiresAt, user: users, tenantName: tenants.name, tenantStatus: tenants.status })
    .from(authTokens)
    .innerJoin(users, and(eq(users.tenantId, authTokens.tenantId), eq(users.id, authTokens.userId)))
    .innerJoin(tenants, eq(tenants.id, authTokens.tenantId))
    .where(live(token, kind));
  if (!row || !row.user.active || row.user.platformAdminId || row.tenantStatus !== 'active') throw tokenInvalid();
  return row;
}

/** Marks the token used (atomically: two concurrent uses cannot both pass) and returns its user. */
export async function consumeAuthToken(tx: DbOrTx, token: string, kind: AuthTokenKind) {
  const row = await peekAuthToken(tx, token, kind);
  const [used] = await tx
    .update(authTokens)
    .set({ usedAt: sql`now()`, updatedAt: sql`now()` })
    .where(and(eq(authTokens.id, row.tokenId), live(token, kind)))
    .returning({ id: authTokens.id });
  if (!used) throw tokenInvalid();
  return row;
}
