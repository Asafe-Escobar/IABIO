/**
 * AES-256-GCM for connector credentials (docs/onboarding-and-connectors.md 2).
 *
 * Key: `INTEGRATIONS_ENCRYPTION_KEY`, 32 random bytes as base64 (44 chars) or
 * hex (64 chars), e.g. `openssl rand -base64 32`. Rotation: put the old key in
 * `INTEGRATIONS_ENCRYPTION_KEY_PREVIOUS`; decrypt tries the key named by the
 * envelope, then re-encrypt with the current one.
 *
 * Envelope: `v1.<kid>.<iv>.<tag>.<ciphertext>` (base64url), `kid` = first 8 hex
 * chars of sha256(key). Always pass `aad` (e.g. `integrationAad(tenantId,
 * provider)`): the ciphertext then only decrypts for that row, so copying it to
 * another tenant fails. Never log plaintext or ciphertext.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

export const INTEGRATIONS_ENCRYPTION_KEY_ENV = 'INTEGRATIONS_ENCRYPTION_KEY';
export const INTEGRATIONS_ENCRYPTION_KEY_PREVIOUS_ENV = 'INTEGRATIONS_ENCRYPTION_KEY_PREVIOUS';

const VERSION = 'v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** `v1.<8 hex>.<iv>.<tag>.<ct>`; ciphertext may be empty only for an empty plaintext. */
export const ENCRYPTED_SECRET_PATTERN = /^v1\.[0-9a-f]{8}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]*$/;

export interface EncryptionKey {
  id: string;
  key: Buffer;
}

/** Parses a 32-byte key given as base64 / base64url (44/43 chars) or hex (64 chars). Throws otherwise. */
export function parseEncryptionKey(raw: string | undefined, envName = INTEGRATIONS_ENCRYPTION_KEY_ENV): EncryptionKey {
  const value = raw?.trim();
  if (!value) throw new Error(`${envName} must be set (32 bytes, base64 or hex)`);
  let key: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(value)) key = Buffer.from(value, 'hex');
  else if (/^[A-Za-z0-9+/_-]{43}=?$/.test(value)) key = Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  else throw new Error(`${envName} must be 32 bytes encoded as base64 (44 chars) or hex (64 chars)`);
  if (key.length !== 32) throw new Error(`${envName} must decode to 32 bytes`);
  return { id: createHash('sha256').update(key).digest('hex').slice(0, 8), key };
}

/** Current key (+ previous, if set) from the environment. Call at startup to fail fast. */
export function loadEncryptionKeys(env: Record<string, string | undefined> = process.env): EncryptionKey[] {
  const keys = [parseEncryptionKey(env[INTEGRATIONS_ENCRYPTION_KEY_ENV])];
  const prev = env[INTEGRATIONS_ENCRYPTION_KEY_PREVIOUS_ENV];
  if (prev?.trim()) keys.push(parseEncryptionKey(prev, INTEGRATIONS_ENCRYPTION_KEY_PREVIOUS_ENV));
  return keys;
}

/** Additional authenticated data binding a credential to its row. */
export const integrationAad = (tenantId: string, scope: string): string => `${tenantId}:${scope}`;

/** Encrypts with the first (current) key. */
export function encryptSecret(plaintext: string, aad: string, keys: EncryptionKey[] = loadEncryptionKeys()): string {
  const current = keys[0];
  if (!current) throw new Error('no encryption key');
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', current.key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, current.id, iv.toString('base64url'), tag.toString('base64url'), ct.toString('base64url')].join('.');
}

/** Decrypts an envelope; throws on unknown key, wrong AAD or tampering (message never includes the secret). */
export function decryptSecret(envelope: string, aad: string, keys: EncryptionKey[] = loadEncryptionKeys()): string {
  if (!ENCRYPTED_SECRET_PATTERN.test(envelope)) throw new Error('invalid encrypted secret format');
  const [, kid, iv, tag, ct] = envelope.split('.') as [string, string, string, string, string];
  const k = keys.find((x) => x.id === kid);
  if (!k) throw new Error(`encrypted secret uses unknown key ${kid}`);
  try {
    const decipher = createDecipheriv('aes-256-gcm', k.key, Buffer.from(iv, 'base64url'), { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(ct, 'base64url')), decipher.final()]).toString('utf8');
  } catch {
    throw new Error('could not decrypt secret (wrong key, wrong row or tampered data)');
  }
}

/** True when the envelope was not made with the current key (re-encrypt it). */
export const needsReencryption = (envelope: string, keys: EncryptionKey[] = loadEncryptionKeys()): boolean =>
  envelope.split('.')[1] !== keys[0]?.id;

/** JSON object of several secrets in one envelope (e.g. Meta app secret + tokens). */
export function encryptSecrets(secrets: Record<string, string>, aad: string, keys?: EncryptionKey[]): string {
  return encryptSecret(JSON.stringify(secrets), aad, keys);
}

export function decryptSecrets(envelope: string, aad: string, keys?: EncryptionKey[]): Record<string, string> {
  const parsed: unknown = JSON.parse(decryptSecret(envelope, aad, keys));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('encrypted secrets are not an object');
  return parsed as Record<string, string>;
}

/**
 * The only part of a secret the API may return: its last 4 chars. Secrets
 * shorter than 12 chars reveal nothing (`null`), so a short token is not leaked.
 */
export function secretLast4(secret: string): string | null {
  return secret.length >= 12 ? secret.slice(-4) : null;
}

/** Display form, e.g. `••••abcd` (or `••••` when nothing may be shown). */
export const maskSecret = (last4: string | null | undefined): string => `••••${last4 ?? ''}`;
