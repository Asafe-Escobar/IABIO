/**
 * Review tests (Lince) for 148546d: transactional outbox relay and erasure.
 * `it.fails` = open finding (passes while the bug exists). After the fix, change it to `it`.
 */
import { eq, outboxEvents, sql } from '@crm/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOutboxRelay } from '../src/lib/outbox.js';
import { createMemoryPublisher, type JobPublisher } from '../src/lib/queue.js';
import type { ServiceCtx } from '../src/services/context.js';
import { deleteContact } from '../src/services/contacts.js';
import { recordInbound, sendHumanMessage } from '../src/services/conversations.js';
import { createTestEnv, type TestEnv, type TestUser } from './helpers/app.js';
import { rowsOf } from '../src/lib/db-rows.js';

let env: TestEnv;
let agent: TestUser;
let admin: TestUser;
const instanceId = '00000000-0000-4000-8000-0000000000ee';
const silentLog = { warn: () => {}, error: () => {}, info: () => {} } as never;

beforeAll(async () => {
  env = await createTestEnv();
  agent = await env.user('agent');
  admin = await env.user('admin');
  await env.db.execute(sql`insert into whatsapp_instances (id, tenant_id, status) values (${instanceId}, ${env.tenantId}, 'CONNECTED')`);
});
afterAll(() => env.close());

describe('outbox relay', () => {
  // [M] lib/outbox.ts: on any publish error the batch stops (`break`) and rows are taken in
  // created_at order, so one event that always fails (bad queue name, payload BullMQ rejects)
  // is retried first forever and blocks every later event of every tenant. Suggested fix:
  // order by attempts/next_attempt_at (backoff) or skip the failed row and keep going when the
  // error is not a connection error; after N attempts mark it dead (published_at stays null,
  // excluded from the pending query) and log an error.
  it('one poison event does not block the following events', async () => {
    const inner = createMemoryPublisher();
    const pub: JobPublisher = {
      ...inner,
      publish: async (queue, name, data, opts) => {
        if (queue === 'poison') throw new Error('rejected');
        return inner.publish(queue, name, data, opts);
      },
    };
    const relay = createOutboxRelay({ db: env.db, publisher: pub, log: silentLog, intervalMs: 0 });
    await env.db.insert(outboxEvents).values({ tenantId: env.tenantId, queue: 'poison', name: 'x', payload: {}, createdAt: new Date(Date.now() - 60_000) });
    const [good] = await env.db.insert(outboxEvents).values({ tenantId: env.tenantId, queue: 'ok', name: 'x', payload: {} }).returning();
    for (let i = 0; i < 3; i++) await relay.drain();
    const [row] = await env.db.select().from(outboxEvents).where(eq(outboxEvents.id, good!.id));
    expect(row!.publishedAt).not.toBeNull();
  });
});

describe('LGPD erasure', () => {
  // [M] services/contacts.ts deleteContact: the outbound job in outbox_events keeps toPhone and
  // the message text (pending, or published for 7 days) after the contact is erased; no FK.
  // Suggested fix: in the same tx, delete outbox_events whose payload->>'toPhone' = contact phone
  // (or payload->>'conversationId' in the contact's conversations), or store only message ids in
  // the payload and let the gateway worker load phone/text.
  it('erasing a contact removes its phone/text from outbox_events', async () => {
    const phone = '+5531988887777';
    const r = await recordInbound(
      env.ctx,
      env.tenantId,
      { instanceId: 'inst', messageId: 'rv-1', fromPhone: phone, timestamp: new Date().toISOString(), type: 'text', text: 'Olá', raw: {} },
      instanceId,
    );
    await env.app.inject({ method: 'PATCH', url: `/v1/conversations/${r.conversationId}/status`, headers: agent.auth, payload: { status: 'human' } });
    const down: JobPublisher = { ...createMemoryPublisher(), publish: async () => { throw new Error('redis down'); } };
    const ctx: ServiceCtx = { ...env.ctx, publisher: down, outbox: createOutboxRelay({ db: env.db, publisher: down, log: silentLog, intervalMs: 0 }) };
    await sendHumanMessage(ctx, env.tenantId, r.conversationId, { type: 'human', userId: agent.id, role: 'agent' }, 'Texto sigiloso');

    await deleteContact(env.ctx, env.tenantId, r.contactId, { userId: admin.id });
    const rows = await env.db.execute(sql`select count(*)::int as n from outbox_events where payload::text like ${'%' + phone + '%'}`);
    expect(rowsOf<{ n: number }>(rows)[0]!.n).toBe(0);
  });
});
