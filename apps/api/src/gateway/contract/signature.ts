/**
 * Webhook signature: HMAC-SHA256 over `<t>.<raw body>` with the shared secret.
 *   X-Gateway-Signature: t=<unix seconds>,v1=<hex>
 * The receiver must verify against the raw body bytes, reject stale timestamps
 * (replay) and dedupe by `eventId` (retries resend the same event).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export const SIGNATURE_HEADER = 'x-gateway-signature';
export const SIGNATURE_TOLERANCE_SEC = 300;

const hmac = (secret: string, t: number, body: string) => createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');

export function signWebhook(body: string, secret: string, now: Date = new Date()): string {
  const t = Math.floor(now.getTime() / 1000);
  return `t=${t},v1=${hmac(secret, t, body)}`;
}

export function verifyWebhook(
  body: string,
  header: string | undefined,
  secret: string,
  now: Date = new Date(),
  toleranceSec = SIGNATURE_TOLERANCE_SEC,
): boolean {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(',').map((p) => p.trim().split('=', 2) as [string, string]));
  const t = Number(parts.t);
  const v1 = parts.v1;
  if (!Number.isInteger(t) || !v1 || !/^[0-9a-f]{64}$/.test(v1)) return false;
  if (Math.abs(now.getTime() / 1000 - t) > toleranceSec) return false;
  return timingSafeEqual(Buffer.from(hmac(secret, t, body), 'hex'), Buffer.from(v1, 'hex'));
}
