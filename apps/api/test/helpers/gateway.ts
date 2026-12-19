import { randomUUID } from 'node:crypto';
import type { GatewayClient, SendResult } from '../../src/gateway/client.js';
import type { HealthEvent, Instance, SendMessageRequest } from '../../src/gateway/contract/index.js';

/** In-memory gateway: records sends/opt-outs/pauses; instances and events are set by the test. */
export interface FakeGateway extends GatewayClient {
  sent: SendMessageRequest[];
  optOuts: { tenantId: string; phone: string }[];
  pauses: { instanceId: string; paused: boolean }[];
  instances: Instance[];
  events: HealthEvent[];
  /** Next send result (default accepted); a function to throw for network errors. */
  nextSend: ((req: SendMessageRequest) => SendResult) | null;
  down: boolean;
}

export function createFakeGateway(): FakeGateway {
  const unavailable = async () => {
    const { GatewayUnavailableError } = await import('../../src/gateway/client.js');
    throw new GatewayUnavailableError('gateway down (fake)');
  };
  const g: FakeGateway = {
    sent: [],
    optOuts: [],
    pauses: [],
    instances: [],
    events: [],
    nextSend: null,
    down: false,
    async sendMessage(req) {
      if (g.down) return unavailable();
      const r = g.nextSend?.(req) ?? { ok: true as const, jobId: `job-${req.crmMessageId}`, instanceId: req.instanceId ?? '00000000-0000-4000-8000-000000000000' };
      g.nextSend = null;
      g.sent.push(req);
      return r;
    },
    async listInstances(tenantId) {
      if (g.down) return unavailable();
      return g.instances.filter((i) => i.tenantId === tenantId);
    },
    async healthEvents(_tenantId, instanceId, since) {
      if (g.down) return unavailable();
      return g.events.filter((e) => e.instanceId === instanceId && e.createdAt >= since.toISOString());
    },
    async pause(_t, instanceId) {
      g.pauses.push({ instanceId, paused: true });
    },
    async resume(_t, instanceId) {
      g.pauses.push({ instanceId, paused: false });
    },
    async optOut(tenantId, phone) {
      g.optOuts.push({ tenantId, phone });
    },
    async createInstance(req) {
      const inst: Instance = {
        id: randomUUID(), tenantId: req.tenantId, label: req.label ?? null, phone: null, status: 'DISCONNECTED', healthStatus: 'ok', connectedSince: null,
        ramp: { tier: 0, daysConnected: 0, maxNewConversationsPerDay: 0, maxMessagesPerMinute: 0, newConversationsToday: 0, routingThreshold: 0.6 },
        counters24h: { sent: 0, failed: 0, blocked: 0, inbound: 0 },
        signals: { throttleFactor: 1, followupsPaused: false, sendingPausedUntil: null },
        updatedAt: new Date().toISOString(),
      };
      g.instances.push(inst);
      return inst;
    },
    async pair(req) {
      const inst = g.instances.find((i) => i.id === req.instanceId && i.tenantId === req.tenantId);
      if (!inst) {
        const { GatewayNotFoundError } = await import('../../src/gateway/client.js');
        throw new GatewayNotFoundError('not found');
      }
      inst.status = 'PAIRING';
      const expiresAt = new Date(Date.now() + 60_000).toISOString();
      return req.method === 'qr' ? { method: 'qr', qr: 'qr-data-fake', expiresAt } : { method: 'code', code: 'ABCD1234', expiresAt };
    },
  };
  return g;
}
