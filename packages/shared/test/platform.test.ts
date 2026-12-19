import { describe, expect, it } from 'vitest';
import { isStrongPassword, passwordProblems } from '../src/index.js';

describe('password policy', () => {
  it('requires 12+ chars with lower, upper, digit and symbol', () => {
    expect(isStrongPassword('Senh@Forte2026')).toBe(true);
    expect(passwordProblems('admin123456')).toEqual(['at least 12 characters', 'an uppercase letter', 'a symbol']);
    expect(isStrongPassword('SEMMINUSCULA1!')).toBe(false);
  });
});
