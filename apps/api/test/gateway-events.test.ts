import { randomUUID } from 'node:crypto';
import { contacts, eq, gatewayWebhookEvents, messages, whatsappInstances } from '@crm/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { signWebhook } from '../src/gateway/contract/index.js';
import { createTestEnv, type TestEnv } from './helpers/app.js';
import { TEST_GATEWAY_SECRET } from './helpers/config.js';

let env: TestEnv;
const instanceId = '00000000-0000-4000-8000-0000000000e1';
const url = '/internal/gateway/events';

beforeAll(async () => {
  env = await createTestEnv();
});
afterAll(() => env.close());

const event = (type: string, data: unknown, eventId = randomUUID()) => ({ eventId, type, tenantId: env.tenantId, occurredAt: new Date().toISOString(), data });
const post = (body: unknown, opts: { secret?: string; at?: Date } = {}) => {
  const raw = JSON.stringify(body);
  return env.app.inject({
    method: 'POST',
    url,
    headers: { 'content-type': 'application/json', 'x-gateway-signature': signWebhook(raw, opts.secret ?? TEST_GATEWAY_SECRET, opts.at) },
    payload: raw,
  });
};
const inbound = (id: string, text = 'oi') => ({ instanceId, messageId: id, fromPhone: '+5511977776666', timestamp: new Date().toISOString(), type: 'text', text, raw: {} });

describe('POST /internal/gateway/events', () => {
  it('rejects a bad, missing or stale signature', async () => {
    const body = event('message.received', inbound('g0'));
    expect((await post(body, { secret: 'x'.repeat(40) })).statusCode).toBe(401);
    expect((await env.app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json' }, payload: JSON.stringify(body) })).statusCode).toBe(401);
    expect((await post(body, { at: new Date(Date.now() - 10 * 60_000) })).statusCode).toBe(401);
  });

  it('message.received stores the inbound once per eventId; message.status updates delivery', async () => {
    const body = event('message.received', inbound('g1'));
    const first = await post(body);
    expect(first.json()).toEqual({ ok: true, duplicate: false });
    expect((await post(body)).json()).toEqual({ ok: true, duplicate: true });
    const rows = await env.db.select().from(messages).where(eq(messages.waMessageId, 'g1'));
    expect(rows).toHaveLength(1);
    expect(await env.db.select().from(gatewayWebhookEvents).where(eq(gatewayWebhookEvents.id, body.eventId))).toHaveLength(1);

    // human reply goes out through the gateway, then its status comes back
    const conv = rows[0]!.conversationId;
    await env.app.inject({ method: 'PATCH', url: `/v1/conversations/${conv}/status`, headers: env.admin.auth, payload: { status: 'human' } });
    const sent = await env.app.inject({ method: 'POST', url: `/v1/conversations/${conv}/messages`, headers: env.admin.auth, payload: { text: 'Olá!' } });
    const id = sent.json().id;
    expect(env.gateway.sent.at(-1)).toMatchObject({ crmMessageId: id, kind: 'human', instanceId, contact: { hasReplied: true } });
    const st = await post(event('message.status', { crmMessageId: id, instanceId, status: 'delivered', waMessageId: 'wa-out-g1' }));
    expect(st.statusCode).toBe(200);
    const [m] = await env.db.select().from(messages).where(eq(messages.id, id));
    expect(m).toMatchObject({ deliveryStatus: 'delivered', waMessageId: 'wa-out-g1' });

    // failed with a reason: exposed as failureReason (raw code)
    await post(event('message.status', { crmMessageId: id, instanceId, status: 'failed', reason: 'meta_130497' }));
    const list = (await env.app.inject({ url: `/v1/conversations/${conv}/messages`, headers: env.admin.auth })).json().items;
    expect(list.find((x: { id: string }) => x.id === id)).toMatchObject({ deliveryStatus: 'failed', failureReason: 'meta_130497' });
    expect(list.find((x: { id: string }) => x.id !== id)?.failureReason).toBeNull();
  });

  it('instance.updated fills the cache; contact.opted_out flags the contact; keyword opt-out goes to the gateway', async () => {
    await post(event('instance.updated', { instanceId, status: 'CONNECTED', healthStatus: 'ok', label: 'Comercial 01', phone: '+5585999991020' }));
    const [inst] = await env.db.select().from(whatsappInstances).where(eq(whatsappInstances.id, instanceId));
    expect(inst).toMatchObject({ tenantId: env.tenantId, label: 'Comercial 01', status: 'CONNECTED', healthStatus: 'ok' });
    expect(env.emitted.some((e) => e.event === 'instance.updated')).toBe(true);

    await post(event('message.received', inbound('g2')));
    await post(event('contact.opted_out', { instanceId, phone: '+5511977776666', source: 'keyword' }));
    const [c] = await env.db.select().from(contacts).where(eq(contacts.phoneE164, '+5511977776666'));
    expect(c?.optedOut).toBe(true);

    await post(event('message.received', { ...inbound('g3', 'Parar'), fromPhone: '+5511966665555' }));
    expect(env.gateway.optOuts).toContainEqual({ tenantId: env.tenantId, phone: '+5511966665555' });
  });
});
