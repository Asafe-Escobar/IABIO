import { describe, expect, it } from 'vitest';
import { base32Decode, base32Encode, newTotpSecret, totpCode, verifyTotp } from '../src/lib/totp.js';

describe('TOTP (RFC 6238)', () => {
  // RFC 6238 appendix B, SHA1 seed "12345678901234567890" (8-digit codes end with these 6).
  const secret = base32Encode(Buffer.from('12345678901234567890'));
  it('matches the RFC test vectors', () => {
    expect(totpCode(secret, 59_000)).toBe('287082');
    expect(totpCode(secret, 1_111_111_109_000)).toBe('081804');
    expect(totpCode(secret, 2_000_000_000_000)).toBe('279037');
  });
  it('base32 round trip; verify accepts ±1 step only', () => {
    const s = newTotpSecret();
    expect(base32Encode(base32Decode(s))).toBe(s);
    const now = 1_700_000_000_000;
    const step = Math.floor(now / 30_000);
    expect(verifyTotp(s, totpCode(s, now - 30_000), now)).toBe(step - 1);
    expect(verifyTotp(s, totpCode(s, now - 90_000), now)).toBeNull();
    expect(verifyTotp(s, 'abcdef', now)).toBeNull();
    // a code already used (step <= last accepted) is refused
    expect(verifyTotp(s, totpCode(s, now), now, step)).toBeNull();
    expect(verifyTotp(s, totpCode(s, now + 30_000), now, step)).toBe(step + 1);
  });
});
