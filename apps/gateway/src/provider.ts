/** WhatsAppProvider (5.1) as seen by the rest of the gateway: enqueue never sends right away. */
import { outboundQueueName, type InboundMessage, type InstanceStatus, type OutboundMedia, type OutboundText, type PairingPayload } from '@crm/shared';
import type { WhatsAppProvider } from '@crm/whatsapp-provider';
import type { Queue } from 'bullmq';
import type { InstanceManager } from './instance-manager.js';
import { RETENTION } from './runtime.js';

export class GatewayProvider implements WhatsAppProvider {
  private handlers: ((m: InboundMessage) => Promise<void>)[] = [];

  constructor(private readonly manager: InstanceManager, private readonly queueFor: (name: string) => Queue) {}

  connect(id: string) {
    return this.manager.connect(id);
  }
  disconnect(id: string) {
    return this.manager.disconnect(id);
  }
  getStatus(id: string): Promise<InstanceStatus> {
    return this.manager.getStatus(id);
  }
  requestPairing(id: string, method: 'qr' | 'code', phone?: string): Promise<PairingPayload> {
    return this.manager.requestPairing(id, method, phone);
  }

  async enqueueText(msg: OutboundText & { messageId?: string }): Promise<{ jobId: string }> {
    const jobId = (msg.messageId ?? msg.dedupeKey ?? crypto.randomUUID()).replace(/:/g, '_');
    await this.queueFor(outboundQueueName(msg.instanceId)).add('outbound.text', msg, { jobId, attempts: 3, backoff: { type: 'exponential', delay: 5_000 }, ...RETENTION });
    return { jobId };
  }

  /** Media sending (and MediaService) is not in the MVP yet. */
  async enqueueMedia(_msg: OutboundMedia): Promise<{ jobId: string }> {
    throw new Error('media sending is not supported yet');
  }

  onMessage(handler: (msg: InboundMessage) => Promise<void>): void {
    this.handlers.push(handler);
  }

  async emitInbound(msg: InboundMessage): Promise<void> {
    for (const h of this.handlers) await h(msg);
  }
}
