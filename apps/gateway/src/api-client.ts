/** Calls to apps/api /internal (token INTERNAL_API_TOKEN). Bodies carry PII: never log them. */
import type { DeliveryStatus, InboundMessage, InstanceStatus } from '@crm/shared';

export interface InboundResult {
  messageId: string;
  conversationId: string;
  created: boolean;
  optedOut: boolean;
}

export interface InternalApi {
  postInbound(tenantId: string, message: InboundMessage): Promise<InboundResult>;
  patchDelivery(tenantId: string, messageId: string, deliveryStatus: DeliveryStatus, waMessageId?: string): Promise<void>;
  instanceUpdated(tenantId: string, payload: { id: string; status: InstanceStatus; label?: string; phone?: string; qr?: string }): Promise<void>;
}

export class HttpInternalApi implements InternalApi {
  constructor(private readonly baseUrl: string, private readonly token: string) {}

  private async call<T>(method: string, path: string, body: unknown): Promise<T> {
    const res = await fetch(new URL(`/internal${path}`, this.baseUrl), {
      method,
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`api ${method} ${path} -> ${res.status}`);
    return (await res.json()) as T;
  }

  postInbound(tenantId: string, message: InboundMessage) {
    return this.call<InboundResult>('POST', '/inbound-messages', { tenantId, message });
  }

  async patchDelivery(tenantId: string, messageId: string, deliveryStatus: DeliveryStatus, waMessageId?: string) {
    await this.call('PATCH', `/messages/${messageId}/delivery`, { tenantId, deliveryStatus, ...(waMessageId ? { waMessageId } : {}) });
  }

  async instanceUpdated(tenantId: string, payload: Parameters<InternalApi['instanceUpdated']>[1]) {
    await this.call('POST', '/realtime', { tenantId, event: 'instance.updated', payload });
  }
}
