/**
 * Sends to the gateway go through the transactional outbox: the message row and its send
 * request commit together, and the relay delivers them by HTTP (no shared Redis queue).
 * Network/5xx errors throw so the outbox retries with backoff; a 409 (rule of section 3:
 * opt-out, outside hours, ramp full, paused) is final and marks the message `blocked`.
 */
import type { DbOrTx } from '@crm/db';
import type { JobPublisher } from '../lib/queue.js';
import type { GatewayClient } from './client.js';
import { sendMessageRequestSchema, type SendMessageRequest } from './contract/index.js';

export const GATEWAY_QUEUES = { send: 'gateway.send', optOut: 'gateway.opt-out' } as const;

export function gatewayRoutingPublisher(
  inner: JobPublisher,
  gateway: GatewayClient,
  onRejected: (req: SendMessageRequest, reason: string, retryAt: string | undefined, tx: DbOrTx | undefined) => Promise<void>,
): JobPublisher {
  return {
    async publish(queue, name, data, opts) {
      if (queue === GATEWAY_QUEUES.send) {
        const req = sendMessageRequestSchema.parse(data);
        const r = await gateway.sendMessage(req);
        if (!r.ok) await onRejected(req, r.reason, r.retryAt, opts?.tx);
        return { jobId: r.ok ? r.jobId : (opts?.jobId ?? req.crmMessageId) };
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
