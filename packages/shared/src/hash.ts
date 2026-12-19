import { createHash } from 'node:crypto';

export const sha256Hex = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

/**
 * SHA-256 of an E.164 phone as digits only ("+5511987654321" → sha256("5511987654321")),
 * the format Meta CAPI / Google Enhanced Conversions expect, also used to keep a
 * non-reversible reference to an erased contact (data_subject_requests.phone_hash).
 */
export function hashPhoneE164(e164: string): string {
  if (!/^\+[1-9]\d{7,14}$/.test(e164)) throw new Error('hashPhoneE164 expects an E.164 phone');
  return sha256Hex(e164.slice(1));
}

/** SHA-256 of a trimmed, lower-cased e-mail (Meta/Google advanced matching). */
export const hashEmail = (email: string): string => sha256Hex(email.trim().toLowerCase());
