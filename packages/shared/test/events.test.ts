import { describe, expect, it } from 'vitest';
import {
  domainEventSchema,
  EVENT_QUEUE,
  EVENTS,
  messageReceivedEventSchema,
  outboundQueueName,
  QUEUES,
} from '../src/events.js';

const tenantId = '7d1f2c4e-8a6b-4c3d-9e2f-1a2b3c4d5e6f';

describe('events', () => {
  it('validates message.received', () => {
    const evt = {
      type: EVENTS.messageReceived,
      tenantId,
      occurredAt: '2026-12-18T12:00:00.000Z',
      message: {
        instanceId: 'inst-1',
        messageId: 'ABC',
        fromPhone: '+5511987654321',
        timestamp: '2026-12-18T12:00:00.000Z',
        type: 'text',
        text: 'Oi',
        adContext: { ctwaClid: 'clid' },
        raw: {},
      },
    };
    expect(messageReceivedEventSchema.parse(evt).message.text).toBe('Oi');
    expect(domainEventSchema.parse(evt).type).toBe('message.received');
  });

  it('rejects non-E.164 phones', () => {
    const r = messageReceivedEventSchema.safeParse({
      type: EVENTS.messageReceived,
      tenantId,
      occurredAt: '2026-12-18T12:00:00.000Z',
      message: { instanceId: 'i', messageId: 'm', fromPhone: '11987654321', timestamp: '2026-12-18T12:00:00Z', type: 'text', raw: null },
    });
    expect(r.success).toBe(false);
  });

  it('validates handoff.created reason', () => {
    const base = {
      type: EVENTS.handoffCreated,
      tenantId,
      occurredAt: '2026-12-18T12:00:00Z',
      handoffId: tenantId,
      opportunityId: tenantId,
      summary: 'Lead qualificado',
    };
    expect(domainEventSchema.safeParse({ ...base, reason: 'score_threshold' }).success).toBe(true);
    expect(domainEventSchema.safeParse({ ...base, reason: 'bored' }).success).toBe(false);
  });

  it('every event maps to a queue', () => {
    for (const name of Object.values(EVENTS)) {
      expect(Object.values(QUEUES)).toContain(EVENT_QUEUE[name]);
    }
    expect(outboundQueueName('abc')).toBe('outbound-abc');
  });

  it('queue names are unique and include knowledge', () => {
    const names = Object.values(QUEUES);
    expect(new Set(names).size).toBe(names.length);
    expect(QUEUES.knowledge).toBe('knowledge');
  });
});
