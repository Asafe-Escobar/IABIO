import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Meta webhook signature: `X-Hub-Signature-256: sha256=<hex HMAC-SHA256(app secret, raw body)>`.
 * Must be computed over the exact bytes received, never over re-serialized JSON.
 */
export function verifyMetaSignature(rawBody: Buffer, header: string | undefined, appSecret: string): boolean {
  if (!header || !appSecret) return false;
  const m = /^sha256=([0-9a-f]{64})$/i.exec(header.trim());
  if (!m?.[1]) return false;
  const expected = createHmac('sha256', appSecret).update(rawBody).digest();
  const received = Buffer.from(m[1], 'hex');
  return received.length === expected.length && timingSafeEqual(received, expected);
}

export function signMeta(rawBody: Buffer | string, appSecret: string): string {
  return `sha256=${createHmac('sha256', appSecret).update(rawBody).digest('hex')}`;
}

/**
 * Per-tenant Google lead-form key: HMAC(GOOGLE_LEADFORM_KEY, tenantId). Each tenant pastes its
 * own key in Google Ads, so the key of one tenant can never post leads into another.
 */
export function googleLeadFormKey(masterKey: string, tenantId: string): string {
  return createHmac('sha256', masterKey).update(`google-leadform:${tenantId}`).digest('base64url');
}

/** Resolves with the promise, or rejects after `ms` (keeps webhooks under Meta/Google's deadline). */
export async function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
