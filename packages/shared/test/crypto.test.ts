import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  ENCRYPTED_SECRET_PATTERN,
  decryptSecret,
  decryptSecrets,
  encryptSecret,
  encryptSecrets,
  integrationAad,
  loadEncryptionKeys,
  maskSecret,
  needsReencryption,
  parseEncryptionKey,
  secretLast4,
} from '../src/crypto.js';

const K1 = randomBytes(32).toString('base64');
const K2 = randomBytes(32).toString('hex');
const keys = loadEncryptionKeys({ INTEGRATIONS_ENCRYPTION_KEY: K1 });
const aad = integrationAad('tenant-a', 'anthropic');

describe('integration secret encryption (AES-256-GCM)', () => {
  it('round-trips and never contains the plaintext; random IV per call', () => {
    const secret = 'sk-ant-api03-supersecret-1234';
    const a = encryptSecret(secret, aad, keys);
    const b = encryptSecret(secret, aad, keys);
    expect(a).toMatch(ENCRYPTED_SECRET_PATTERN);
    expect(a).not.toContain('supersecret');
    expect(a).not.toBe(b);
    expect(decryptSecret(a, aad, keys)).toBe(secret);
    expect(decryptSecret(encryptSecret('', aad, keys), aad, keys)).toBe('');
  });

  it('is bound to its row (AAD) and detects tampering, without echoing the secret', () => {
    const env = encryptSecret('top-secret-value', aad, keys);
    expect(() => decryptSecret(env, integrationAad('tenant-b', 'anthropic'), keys)).toThrow(/could not decrypt/);
    const parts = env.split('.');
    const ct = Buffer.from(parts[4]!, 'base64url');
    ct[0] = ct[0]! ^ 1;
    parts[4] = ct.toString('base64url');
    let msg = '';
    try {
      decryptSecret(parts.join('.'), aad, keys);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/could not decrypt/);
    expect(msg).not.toContain('top-secret');
    expect(() => decryptSecret('plain', aad, keys)).toThrow(/format/);
  });

  it('rotation: decrypts with the previous key and flags re-encryption', () => {
    const old = loadEncryptionKeys({ INTEGRATIONS_ENCRYPTION_KEY: K2 });
    const env = encryptSecret('s', aad, old);
    const rotated = loadEncryptionKeys({ INTEGRATIONS_ENCRYPTION_KEY: K1, INTEGRATIONS_ENCRYPTION_KEY_PREVIOUS: K2 });
    expect(decryptSecret(env, aad, rotated)).toBe('s');
    expect(needsReencryption(env, rotated)).toBe(true);
    expect(needsReencryption(encryptSecret('s', aad, rotated), rotated)).toBe(false);
    expect(() => decryptSecret(env, aad, keys)).toThrow(/unknown key/);
  });

  it('validates the key (fail-fast at startup)', () => {
    expect(() => loadEncryptionKeys({})).toThrow(/INTEGRATIONS_ENCRYPTION_KEY must be set/);
    expect(() => parseEncryptionKey('short')).toThrow(/32 bytes/);
    expect(() => parseEncryptionKey(randomBytes(16).toString('hex'))).toThrow(/32 bytes/);
    expect(parseEncryptionKey(K2).key).toHaveLength(32);
    expect(parseEncryptionKey(randomBytes(32).toString('base64url')).key).toHaveLength(32);
  });

  it('secrets object round-trip', () => {
    const env = encryptSecrets({ appSecret: 'a', verifyToken: 'b' }, aad, keys);
    expect(decryptSecrets(env, aad, keys)).toEqual({ appSecret: 'a', verifyToken: 'b' });
  });

  it('only last 4 chars of long secrets are revealed', () => {
    expect(secretLast4('sk-ant-api03-abcdWXYZ')).toBe('WXYZ');
    expect(secretLast4('short-token')).toBeNull();
    expect(maskSecret('WXYZ')).toBe('••••WXYZ');
    expect(maskSecret(null)).toBe('••••');
  });
});
