import { describe, expect, it } from 'vitest';
import { assertPiiHashPepper, hashEmail, hashPhoneE164, hashPhoneForAudit, sha256Hex } from '../src/hash.js';

const PEPPER = 'p'.repeat(32);

describe('hash helpers', () => {
  it('hashes phones as digits only (Meta CAPI format)', () => {
    expect(hashPhoneE164('+5511987654321')).toBe(sha256Hex('5511987654321'));
    expect(hashPhoneE164('+5511987654321')).toMatch(/^[0-9a-f]{64}$/);
    expect(() => hashPhoneE164('11987654321')).toThrow();
  });

  it('normalizes e-mails before hashing', () => {
    expect(hashEmail('  Foo@Bar.COM ')).toBe(sha256Hex('foo@bar.com'));
  });

  it('audit hash is a peppered HMAC, stable per pepper and different from the plain hash', () => {
    const a = hashPhoneForAudit('+5511987654321', PEPPER);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).toBe(hashPhoneForAudit('+5511987654321', PEPPER));
    expect(a).not.toBe(hashPhoneForAudit('+5511987654321', 'q'.repeat(32)));
    expect(a).not.toBe(hashPhoneE164('+5511987654321'));
    expect(a).not.toBe(sha256Hex('+5511987654321'));
  });

  it('audit hash requires a strong pepper', () => {
    expect(() => hashPhoneForAudit('+5511987654321', undefined)).toThrow(/PII_HASH_PEPPER/);
    expect(() => hashPhoneForAudit('+5511987654321', 'short')).toThrow(/PII_HASH_PEPPER/);
    expect(() => hashPhoneForAudit('11987654321', PEPPER)).toThrow();
  });

  it('assertPiiHashPepper validates for startup fail-fast', () => {
    expect(assertPiiHashPepper(PEPPER)).toBe(PEPPER);
    expect(() => assertPiiHashPepper(undefined)).toThrow(/PII_HASH_PEPPER/);
    expect(() => assertPiiHashPepper('x'.repeat(31))).toThrow(/PII_HASH_PEPPER/);
  });
});
