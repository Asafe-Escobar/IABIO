import { describe, expect, it } from 'vitest';
import { hashEmail, hashPhoneE164, sha256Hex } from '../src/hash.js';

describe('hash helpers', () => {
  it('hashes phones as digits only (Meta CAPI format)', () => {
    expect(hashPhoneE164('+5511987654321')).toBe(sha256Hex('5511987654321'));
    expect(hashPhoneE164('+5511987654321')).toMatch(/^[0-9a-f]{64}$/);
    expect(() => hashPhoneE164('11987654321')).toThrow();
  });

  it('normalizes e-mails before hashing', () => {
    expect(hashEmail('  Foo@Bar.COM ')).toBe(sha256Hex('foo@bar.com'));
  });
});
