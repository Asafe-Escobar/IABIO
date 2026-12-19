import { describe, expect, it } from 'vitest';
import { e164ToJid, InvalidPhoneError, isE164, isValidPhone, normalizePhone, toE164 } from '../src/phone.js';

describe('normalizePhone (default BR)', () => {
  it.each([
    ['(11) 98765-4321', '+5511987654321'],
    ['11 98765 4321', '+5511987654321'],
    ['11987654321', '+5511987654321'],
    ['011 98765-4321', '+5511987654321'],
    ['+55 11 98765-4321', '+5511987654321'],
    ['5511987654321', '+5511987654321'],
    ['005511987654321', '+5511987654321'],
    ['+5511987654321', '+5511987654321'],
    ['  +55 (21) 99876-5432  ', '+5521998765432'],
    ['(11) 3456-7890', '+551134567890'], // landline
  ])('%s → %s', (input, expected) => {
    expect(normalizePhone(input)).toBe(expected);
  });

  it('accepts WhatsApp JIDs (with device suffix)', () => {
    expect(normalizePhone('5511987654321@s.whatsapp.net')).toBe('+5511987654321');
    expect(normalizePhone('5511987654321:12@s.whatsapp.net')).toBe('+5511987654321');
  });

  it('inserts the 9th digit for old 8-digit BR mobiles (WhatsApp legacy JIDs)', () => {
    expect(normalizePhone('551187654321@s.whatsapp.net')).toBe('+5511987654321');
    expect(normalizePhone('+55 11 8765-4321')).toBe('+5511987654321');
  });

  it('does not insert the 9th digit into landlines', () => {
    expect(normalizePhone('+55 11 3456-7890')).toBe('+551134567890');
  });

  it('keeps foreign numbers', () => {
    expect(normalizePhone('+1 (415) 555-2671')).toBe('+14155552671');
    expect(normalizePhone('+351 912 345 678')).toBe('+351912345678');
  });

  it('uses another default country when given', () => {
    expect(normalizePhone('912 345 678', 'PT')).toBe('+351912345678');
  });

  it.each(['', '   ', 'abc', '123', '+55 11 1234', '99999999999999999', '+55 00 98765-4321'])(
    'rejects invalid input %j',
    (input) => {
      expect(normalizePhone(input)).toBeNull();
    },
  );

  it('rejects null/undefined', () => {
    expect(normalizePhone(null)).toBeNull();
    expect(normalizePhone(undefined)).toBeNull();
  });

  it('is idempotent', () => {
    const once = normalizePhone('(11) 98765-4321')!;
    expect(normalizePhone(once)).toBe(once);
  });
});

describe('toE164 / isValidPhone / isE164 / e164ToJid', () => {
  it('toE164 throws InvalidPhoneError', () => {
    expect(toE164('11 98765-4321')).toBe('+5511987654321');
    expect(() => toE164('nope')).toThrow(InvalidPhoneError);
  });

  it('isValidPhone', () => {
    expect(isValidPhone('11987654321')).toBe(true);
    expect(isValidPhone('123')).toBe(false);
  });

  it('isE164 only accepts canonical form', () => {
    expect(isE164('+5511987654321')).toBe(true);
    expect(isE164('5511987654321')).toBe(false);
    expect(isE164('+55 11 98765-4321')).toBe(false);
  });

  it('e164ToJid', () => {
    expect(e164ToJid('+5511987654321')).toBe('5511987654321@s.whatsapp.net');
    expect(() => e164ToJid('11987654321')).toThrow(InvalidPhoneError);
  });
});
