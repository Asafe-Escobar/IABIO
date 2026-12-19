import { createHash, createHmac } from 'node:crypto';

export const sha256Hex = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

const assertE164 = (e164: string): void => {
  if (!/^\+[1-9]\d{7,14}$/.test(e164)) throw new Error('expected an E.164 phone');
};

/**
 * Plain SHA-256 of an E.164 phone as digits only ("+5511987654321" → sha256("5511987654321")),
 * the format Meta CAPI / Google Enhanced Conversions require. Only for those integrations:
 * a plain hash of a phone number is reversible by brute force (~10^10 BR numbers), so it
 * is still personal data. For audit references use {@link hashPhoneForAudit}.
 */
export function hashPhoneE164(e164: string): string {
  assertE164(e164);
  return sha256Hex(e164.slice(1));
}

/** SHA-256 of a trimmed, lower-cased e-mail (Meta/Google advanced matching). */
export const hashEmail = (email: string): string => sha256Hex(email.trim().toLowerCase());

export const PII_HASH_PEPPER_ENV = 'PII_HASH_PEPPER';

/**
 * HMAC-SHA256(pepper, e164) for references that must outlive an erasure
 * (`data_subject_requests.phone_hash`). Without the secret pepper the phone
 * cannot be recovered by brute force; the result is still pseudonymous data.
 * The pepper comes from `PII_HASH_PEPPER` unless passed; it must be >= 32 chars
 * and must never change (existing hashes would stop matching).
 */
export function hashPhoneForAudit(e164: string, pepper: string | undefined = process.env[PII_HASH_PEPPER_ENV]): string {
  assertE164(e164);
  return createHmac('sha256', assertPiiHashPepper(pepper)).update(e164, 'utf8').digest('hex');
}

/**
 * Validates the pepper (>= 32 chars) and returns it. Call it at service startup
 * (fail-fast) so a missing secret is caught before the first LGPD erasure.
 */
export function assertPiiHashPepper(pepper: string | undefined = process.env[PII_HASH_PEPPER_ENV]): string {
  if (!pepper || pepper.length < 32) throw new Error(`${PII_HASH_PEPPER_ENV} must be set (>= 32 chars)`);
  return pepper;
}
