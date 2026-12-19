/**
 * HTTP client of the WhatsApp gateway (separate service, own database and Redis).
 * Bearer token per service; the gateway enforces every sending rule and answers 409 with the reason.
 */
import { z } from 'zod';
import {
  healthEventSchema,
  instanceSchema,
  sendMessageAcceptedSchema,
  sendMessageRejectedSchema,
  type HealthEvent,
  type Instance,
  type SendMessageRequest,
  type SendRejectReason,
} from './contract/index.js';

export type SendResult = { ok: true; jobId: string; instanceId: string } | { ok: false; reason: SendRejectReason | 'rejected'; retryAt?: string | undefined };

export interface GatewayClient {
  sendMessage(req: SendMessageRequest): Promise<SendResult>;
  listInstances(tenantId: string): Promise<Instance[]>;
  healthEvents(tenantId: string, instanceId: string, since: Date): Promise<HealthEvent[]>;
  pause(tenantId: string, instanceId: string): Promise<void>;
  resume(tenantId: string, instanceId: string): Promise<void>;
  optOut(tenantId: string, phone: string): Promise<void>;
}

/** Network/5xx/429: the caller retries (outbox) or serves its cache. */
export class GatewayUnavailableError extends Error {}
/** 404 from the gateway (unknown instance in this tenant). */
export class GatewayNotFoundError extends Error {}

export function createGatewayClient(opts: { baseUrl: string; token: string; timeoutMs?: number; fetch?: typeof fetch }): GatewayClient {
  const f = opts.fetch ?? fetch;
  const base = opts.baseUrl.replace(/\/+$/, '');

  async function call(method: string, path: string, body?: unknown): Promise<{ status: number; json: unknown }> {
    let res: Response;
    try {
      res = await f(`${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${opts.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
        redirect: 'error',
      });
    } catch (err) {
      throw new GatewayUnavailableError(`gateway ${method} ${path}: ${err instanceof Error ? err.message : String(err)}`);
    }
    const json = res.status === 204 ? null : await res.json().catch(() => null);
    if (res.status >= 500 || res.status === 429) throw new GatewayUnavailableError(`gateway ${method} ${path}: HTTP ${res.status}`);
    if (res.status === 404) throw new GatewayNotFoundError(`gateway ${method} ${path}: not found`);
    return { status: res.status, json };
  }
  const expectOk = (r: { status: number }, what: string) => {
    if (r.status >= 300) throw new Error(`gateway ${what}: HTTP ${r.status}`);
  };
  const id = encodeURIComponent;

  return {
    async sendMessage(req) {
      const r = await call('POST', '/v1/messages', req);
      if (r.status === 409) {
        const rej = sendMessageRejectedSchema.safeParse(r.json);
        return rej.success ? { ok: false, reason: rej.data.reason, retryAt: rej.data.retryAt } : { ok: false, reason: 'rejected' };
      }
      expectOk(r, 'send');
      return { ok: true, ...sendMessageAcceptedSchema.parse(r.json) };
    },
    async listInstances(tenantId) {
      const r = await call('GET', `/v1/instances?tenantId=${id(tenantId)}`);
      expectOk(r, 'instances');
      return z.array(instanceSchema).parse(r.json);
    },
    async healthEvents(tenantId, instanceId, since) {
      const r = await call('GET', `/v1/instances/${id(instanceId)}/health-events?tenantId=${id(tenantId)}&since=${id(since.toISOString())}`);
      expectOk(r, 'health-events');
      return z.array(healthEventSchema).parse(r.json);
    },
    async pause(tenantId, instanceId) {
      expectOk(await call('POST', `/v1/instances/${id(instanceId)}/pause`, { tenantId }), 'pause');
    },
    async resume(tenantId, instanceId) {
      expectOk(await call('POST', `/v1/instances/${id(instanceId)}/resume`, { tenantId }), 'resume');
    },
    async optOut(tenantId, phone) {
      expectOk(await call('POST', '/v1/contacts/opt-out', { tenantId, phone }), 'opt-out');
    },
  };
}
