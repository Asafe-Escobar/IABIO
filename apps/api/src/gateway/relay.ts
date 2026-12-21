/**
 * Sends to the gateway go through the transactional outbox: the message row and its send
 * request commit together, and the relay delivers them by HTTP (no shared Redis queue).
 * Network/5xx errors throw so the outbox retries with backoff. A 409 is either temporary
 * (outside hours, ramp full, number paused/unavailable): the message stays `queued` and the
 * outbox tries again at `retryAt` (or in 5 min); or final (opt-out, cold outbound, follow-up
 * rules, links, media): the message becomes `blocked` and the panel is told (message.updated).
 */
import type { DbOrTx } from '@crm/db';
import { RetryLaterError } from '../lib/outbox.js';
import type { JobPublisher } from '../lib/queue.js';
import type { GatewayClient } from './client.js';
import { sendMessageRequestSchema, type SendMessageRequest } from './contract/index.js';

export const GATEWAY_QUEUES = { send: 'gateway.send', optOut: 'gateway.opt-out' } as const;

export const TEMPORARY_REJECTIONS: readonly string[] = ['outside_hours', 'ramp_full', 'instance_paused', 'instance_unavailable'];
const DEFAULT_RETRY_MS = 5 * 60_000;

export interface RejectionHandlers {
  /** Final refusal: mark the message blocked. */
  blocked(req: SendMessageRequest, reason: string, tx: DbOrTx | undefined): Promise<void>;
  /** Temporary refusal: note why it waits (message stays queued). */
  deferred(req: SendMessageRequest, reason: string, retryAt: Date, tx: DbOrTx | undefined): Promise<void>;
  /**
   * Live re-check of the queued request before handing it to the gateway (opt-out, handoff,
   * suspended tenant...). Returns the refreshed request, or a reason to block it without sending.
   */
  recheck?(req: SendMessageRequest, tx: DbOrTx | undefined): Promise<{ req: SendMessageRequest } | { block: string }>;
}

export function gatewayRoutingPublisher(
  inner: JobPublisher,
  gateway: GatewayClient,
  on: RejectionHandlers,
): JobPublisher {
  return {
    async publish(queue, name, data, opts) {
      if (queue === GATEWAY_QUEUES.send) {
        let req = sendMessageRequestSchema.parse(data);
        if (on.recheck) {
          const checked = await on.recheck(req, opts?.tx);
          if ('block' in checked) {
            // Stale snapshot: the lead opted out, a human took over or the tenant was suspended.
            await on.blocked(req, checked.block, opts?.tx);
            return { jobId: opts?.jobId ?? req.crmMessageId };
          }
          req = checked.req;
        }
        const r = await gateway.sendMessage(req);
        if (r.ok) return { jobId: r.jobId };
        if (TEMPORARY_REJECTIONS.includes(r.reason)) {
          const at = r.retryAt ? new Date(r.retryAt) : new Date(Date.now() + DEFAULT_RETRY_MS);
          await on.deferred(req, r.reason, at, opts?.tx);
          throw new RetryLaterError(`gateway: ${r.reason}`, at);
        }
        await on.blocked(req, r.reason, opts?.tx);
        return { jobId: opts?.jobId ?? req.crmMessageId };
      }
      if (queue === GATEWAY_QUEUES.optOut) {
        const { tenantId, phone } = data as { tenantId: string; phone: string };
        await gateway.optOut(tenantId, phone);
        return { jobId: opts?.jobId ?? '' };
      }
      const { tx: _tx, ...rest } = opts ?? {};
      return inner.publish(queue, name, data, rest);
    },
    ping: () => inner.ping(),
    close: () => inner.close(),
  };
}
