import { accessLogs, eq, sql } from '@crm/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordInbound } from '../src/services/conversations.js';
import { createTestEnv, type TestEnv } from './helpers/app.js';

let env: TestEnv;
const instanceId = '00000000-0000-4000-8000-0000000000f2';
const at = (min: number) => new Date(Date.UTC(2026, 11, 10, 12, min)).toISOString();
const inbound = (from: string, id: string, text: string, min: number) => ({ instanceId: 'i', messageId: id, fromPhone: from, timestamp: at(min), type: 'text' as const, text, raw: {} });

beforeAll(async () => {
  env = await createTestEnv();
  await env.db.execute(sql`insert into whatsapp_instances (id, tenant_id, status) values (${instanceId}, ${env.tenantId}, 'CONNECTED')`);
});
afterAll(() => env.close());

describe('inbox list (GET /v1/conversations)', () => {
  it('embeds contact and last message, newest activity first, without access logs per item', async () => {
    const a = await recordInbound(env.ctx, env.tenantId, inbound('+5511987650001', 'ia-1', 'primeira', 1), instanceId);
    await recordInbound(env.ctx, env.tenantId, inbound('+5511987650001', 'ia-2', 'segunda', 3), instanceId);
    const b = await recordInbound(env.ctx, env.tenantId, inbound('+5521912340002', 'ib-1', 'oi', 2), instanceId);
    await env.app.inject({ method: 'PATCH', url: `/v1/contacts/${b.contactId}`, headers: env.admin.auth, payload: { name: 'Joana Prado' } });

    const res = await env.app.inject({ url: '/v1/conversations', headers: env.admin.auth });
    expect(res.statusCode).toBe(200);
    const items = res.json().items;
    expect(items.map((i: { id: string }) => i.id)).toEqual([a.conversationId, b.conversationId]);
    expect(items[0]).toMatchObject({
      contact: { id: a.contactId, name: null, phoneE164: '+5511987650001', optedOut: false },
      lastMessage: { text: 'segunda', direction: 'inbound', author: 'lead', deliveryStatus: 'received', createdAt: at(3) },
    });
    expect(items[1].contact.name).toBe('Joana Prado');
    const logs = await env.db.select().from(accessLogs).where(eq(accessLogs.tenantId, env.tenantId));
    expect(logs.filter((l) => l.action === 'view')).toHaveLength(0);
  });

  it('q finds by contact name or phone digits', async () => {
    const byName = (await env.app.inject({ url: '/v1/conversations?q=joana', headers: env.admin.auth })).json();
    expect(byName.items.map((i: { contact: { name: string } }) => i.contact.name)).toEqual(['Joana Prado']);
    expect(byName.total).toBe(1);
    const byPhone = (await env.app.inject({ url: '/v1/conversations?q=98765-0001', headers: env.admin.auth })).json();
    expect(byPhone.items.map((i: { contact: { phoneE164: string } }) => i.contact.phoneE164)).toEqual(['+5511987650001']);
    expect((await env.app.inject({ url: '/v1/conversations?q=%25', headers: env.admin.auth })).json().items).toEqual([]);
  });
});
