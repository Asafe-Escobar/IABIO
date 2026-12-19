/**
 * Deep PII/secret scrubbing for logs (LGPD, AGENTS.md section 11). pino's
 * `redact` paths only reach fixed depths, so every log object also goes
 * through this: any key below, at any depth, is censored. Keys are compared
 * case-insensitively and ignoring `_`/`-` (phone_e164 == phoneE164).
 * Originally written by Ponte in apps/api/src/lib/log-scrub.ts.
 */
function normalizeKey(k: string): string {
  return k.toLowerCase().replace(/[_-]/g, '');
}

export const PII_KEYS: readonly string[] = [
  'phone',
  'phoneE164',
  'fromPhone',
  'toPhone',
  'email',
  'text',
  'body',
  'headline',
  'transcription',
  'summary',
  'content',
  'chunk',
  'caption',
  'password',
  'passwordHash',
  'token',
  'accessToken',
  'authorization',
  'cookie',
  'x-hub-signature-256',
  'x-internal-token',
  'googleKey',
  'raw',
  'ctwaClid',
  'gclid',
  'userColumnData',
  'fieldData',
  'thinking',
  'creds',
  'encryptedCreds',
  'encryptedKeys',
  'ip',
];

const SENSITIVE_KEYS = new Set(PII_KEYS.map(normalizeKey));

export const CENSOR = '[redacted]';
const MAX_DEPTH = 8;

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEYS.has(normalizeKey(key));
}

export function scrubPii(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Error || value instanceof Date || Buffer.isBuffer(value)) return value;
  if (seen.has(value)) return '[circular]';
  if (depth >= MAX_DEPTH) return '[truncated]';
  seen.add(value);
  if (Array.isArray(value)) return value.map((v) => scrubPii(v, depth + 1, seen));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = isSensitiveKey(k) && v !== null && v !== undefined ? CENSOR : scrubPii(v, depth + 1, seen);
  }
  return out;
}
