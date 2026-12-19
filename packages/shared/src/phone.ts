import { parsePhoneNumberFromString, type CountryCode } from 'libphonenumber-js/max';

export const DEFAULT_PHONE_COUNTRY: CountryCode = 'BR';

export class InvalidPhoneError extends Error {
  /** The rejected input. Non-enumerable so it does not leak into logs/serialized errors. */
  declare readonly input: string;

  constructor(input: string) {
    super('Invalid phone number');
    this.name = 'InvalidPhoneError';
    Object.defineProperty(this, 'input', { value: input, enumerable: false });
  }
}

/** Strips a WhatsApp JID suffix/device part: "5511999999999:12@s.whatsapp.net" → "5511999999999". */
function stripJid(input: string): string {
  const at = input.indexOf('@');
  const base = at >= 0 ? input.slice(0, at) : input;
  const colon = base.indexOf(':');
  return colon >= 0 ? base.slice(0, colon) : base;
}

/**
 * Brazilian mobiles have 9 digits starting with 9 since 2016, but WhatsApp
 * JIDs of older accounts still carry the 8-digit form (e.g. 55 11 8765-4321).
 * If the number is BR, has a 2-digit area code + 8 digits and the subscriber
 * starts with 6–9 (mobile range), insert the leading 9.
 */
function fixBrazilianNinthDigit(e164: string): string {
  const m = /^\+55(\d{2})([6-9]\d{7})$/.exec(e164);
  return m ? `+55${m[1]}9${m[2]}` : e164;
}

/**
 * Normalizes a phone number to E.164 (e.g. "+5511987654321").
 * Accepts national formats ("(11) 98765-4321"), international ("+55 11 ...",
 * "0055 11 ..."), bare digits with country code ("5511987654321") and
 * WhatsApp JIDs ("5511987654321@s.whatsapp.net").
 * Returns `null` when the number is not valid.
 */
export function normalizePhone(
  input: string | null | undefined,
  defaultCountry: CountryCode = DEFAULT_PHONE_COUNTRY,
): string | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  const isJid = trimmed.includes('@');
  let candidate = stripJid(trimmed).trim();

  // "00" international prefix → "+"
  if (/^00[1-9]/.test(candidate.replace(/[^\d+]/g, ''))) {
    candidate = `+${candidate.replace(/[^\d]/g, '').slice(2)}`;
  }

  const digits = candidate.replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 15) return null;

  const attempts: string[] = [];
  if (candidate.startsWith('+') || isJid) {
    attempts.push(`+${digits}`);
  } else {
    attempts.push(candidate);
    // Bare digits that already include the country code, e.g. "5511987654321".
    attempts.push(`+${digits}`);
  }

  for (const attempt of attempts) {
    const parsed = attempt.startsWith('+')
      ? parsePhoneNumberFromString(attempt)
      : parsePhoneNumberFromString(attempt, defaultCountry);
    if (!parsed) continue;
    const e164 = fixBrazilianNinthDigit(parsed.number);
    const reparsed = e164 === parsed.number ? parsed : parsePhoneNumberFromString(e164);
    if (reparsed?.isValid()) return reparsed.number;
  }
  return null;
}

/** Like {@link normalizePhone} but throws {@link InvalidPhoneError}. */
export function toE164(input: string, defaultCountry: CountryCode = DEFAULT_PHONE_COUNTRY): string {
  const result = normalizePhone(input, defaultCountry);
  if (!result) throw new InvalidPhoneError(input);
  return result;
}

export function isValidPhone(input: string | null | undefined, defaultCountry: CountryCode = DEFAULT_PHONE_COUNTRY): boolean {
  return normalizePhone(input, defaultCountry) !== null;
}

/** True if the string is already in canonical E.164 form. */
export function isE164(input: string): boolean {
  return /^\+[1-9]\d{7,14}$/.test(input) && normalizePhone(input) === input;
}

/** E.164 → WhatsApp user JID ("+5511987654321" → "5511987654321@s.whatsapp.net"). */
export function e164ToJid(e164: string): string {
  if (!/^\+[1-9]\d{7,14}$/.test(e164)) throw new InvalidPhoneError(e164);
  return `${e164.slice(1)}@s.whatsapp.net`;
}

export type { CountryCode };
