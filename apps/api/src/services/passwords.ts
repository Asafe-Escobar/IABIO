/** Strong password rule (shared with the front) + random temporary passwords. */
import { randomBytes, randomInt } from 'node:crypto';
import { passwordProblems } from '@crm/shared';
import { AppError } from '../errors.js';

/** Throws 422 VALIDATION_ERROR listing the broken rules (also: must not contain the e-mail's local part). */
export function assertStrongPassword(password: string, email?: string, path = 'newPassword') {
  const problems = passwordProblems(password);
  const local = email?.split('@')[0]?.toLowerCase();
  if (local && local.length >= 3 && password.toLowerCase().includes(local)) problems.push('not containing your e-mail');
  if (password.length > 256) problems.push('at most 256 characters');
  if (problems.length) {
    throw new AppError('UNPROCESSABLE', `Senha fraca: precisa de ${problems.join(', ')}`, problems.map((message) => ({ path, message })));
  }
}

/** 16 chars, always meets the rule; shown once to whoever created the account. */
export function temporaryPassword(): string {
  const pick = (set: string) => set[randomInt(set.length)]!;
  const base = randomBytes(12).toString('base64url').replace(/[^A-Za-z0-9]/g, 'x').slice(0, 12);
  const chars = [...base, pick('ABCDEFGHJKLMNPQRSTUVWXYZ'), pick('abcdefghijkmnpqrstuvwxyz'), pick('23456789'), pick('!@#$%&*?')];
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }
  return chars.join('');
}
