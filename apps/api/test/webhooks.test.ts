import { attributions, contacts, eq, sql } from '@crm/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMemoryPublisher } from '../src/lib/queue.js';
import { googleLeadFormKey, signMeta } from '../src/lib/signatures.js';
import { buildApp } from '../src/app.js';
import { processLeadForm, PermanentJobError, type MetaLeadFetcher } from '../src/workers/lead-forms.js';
import { TEST_GOOGLE_KEY, TEST_INTERNAL_TOKEN, TEST_META_SECRET, TEST_META_VERIFY, testConfig } from './helpers/config.js';
import { createTestEnv, type TestEnv } from './helpers/app.js';

const PAGE = '1234567890';
let env: TestEnv;

beforeAll(async () => {
  // single-tenant mode resolved by the page map below
  env = await createTestEnv();
  await env.app.close();
  const publisher = createMemoryPublisher();
  const app = await buildApp({
    config: testConfig({ META_PAGE_TENANTS: `${PAGE}:${env.tenantId}` }),
    db: env.db,
    publisher,
  });
  await app.ready();
  env.app = app;
  env.jobs = publisher.jobs;
  env.ctx = { ...env.ctx, publisher, outbox: app.outbox, realtime: app.realtime };
});
afterAll(() => env.close());

const metaBody = (leadgenId: string, pageId = PAGE) =>
  JSON.stringify({
    object: 'page',
    entry: [{ id: pageId, time: 1, changes: [{ field: 'leadgen', value: { leadgen_id: leadgenId, page_id: pageId, form_id: 'f1', ad_id: 'ad1', adgroup_id: 'as1', created_time: 1 } }] }],
  });

const postMeta = (body: string, signature?: string) =>
  env.app.inject({
    method: 'POST',
    url: '/webhooks/meta',
    headers: { 'content-type': 'application/json', ...(signature ? { 'x-hub-signature-256': signature } : {}) },
    payload: body,
  });

describe('meta webhook', () => {
  it('GET verification echoes the challenge only with the right token', async () => {
    const ok = await env.app.inject(`/webhooks/meta?hub.mode=subscribe&hub.verify_token=${TEST_META_VERIFY}&hub.challenge=abc123`);
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toBe('abc123');
    expect(ok.headers['content-type']).toMatch(/text\/plain/);
    expect((await env.app.inject('/webhooks/meta?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=x')).statusCode).toBe(403);
    expect((await env.app.inject('/webhooks/meta?hub.challenge=x')).statusCode).toBe(403);
  });

  it('valid signature over the raw body → 200 and one job per lead', async () => {
    // non-canonical spacing: re-serializing would break the signature
    const body = metaBody('L-1').replace('{', '{  ');
    const res = await postMeta(body, signMeta(body, TEST_META_SECRET));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ received: 1, ignored: 0 });
    const job = env.jobs.find((j) => (j.data as { payload: { leadgen_id: string } }).payload.leadgen_id === 'L-1');
    expect(job).toMatchObject({ queue: 'webhooks', name: 'lead_form.received', data: { tenantId: env.tenantId, platform: 'meta' } });
  });

  it('missing, malformed or wrong signature → 401, nothing enqueued', async () => {
    const body = metaBody('L-bad');
    const before = env.jobs.length;
    for (const sig of [undefined, 'sha256=xyz', 'sha1=abc', signMeta(body, 'other-secret'), signMeta(`${body} `, TEST_META_SECRET)]) {
      expect((await postMeta(body, sig)).statusCode).toBe(401);
    }
    expect(env.jobs.length).toBe(before);
  });

  it('redelivery of the same leadgen is enqueued once', async () => {
    const body = metaBody('L-dup');
    await postMeta(body, signMeta(body, TEST_META_SECRET));
    await postMeta(body, signMeta(body, TEST_META_SECRET));
    expect(env.jobs.filter((j) => (j.data as { payload: { leadgen_id: string } }).payload.leadgen_id === 'L-dup')).toHaveLength(1);
  });

  it('unmapped page is dropped (never sent to a default tenant)', async () => {
    const body = metaBody('L-x', '999');
    const res = await postMeta(body, signMeta(body, TEST_META_SECRET));
    expect(res.json()).toEqual({ received: 0, ignored: 1 });
  });

  it('fails closed with 503 when secrets are not configured', async () => {
    const app = await buildApp({
      config: testConfig({ META_APP_SECRET: '', META_VERIFY_TOKEN: '', GOOGLE_LEADFORM_KEY: '' }),
      db: env.db,
      publisher: createMemoryPublisher(),
    });
    const body = metaBody('L-1');
    expect((await app.inject({ method: 'POST', url: '/webhooks/meta', headers: { 'content-type': 'application/json', 'x-hub-signature-256': signMeta(body, '') }, payload: body })).statusCode).toBe(503);
    expect((await app.inject('/webhooks/meta?hub.mode=subscribe&hub.verify_token=&hub.challenge=x')).statusCode).toBe(503);
    expect((await app.inject({ method: 'POST', url: `/webhooks/google/lead-form/${env.tenantId}`, payload: { google_key: '', lead_id: '1' } })).statusCode).toBe(503);
    await app.close();
  });

  it('answers 503 fast when the queue hangs', async () => {
    const hanging = { ...createMemoryPublisher(), publish: () => new Promise<never>(() => {}) };
    const app = await buildApp({ config: testConfig({ META_PAGE_TENANTS: `${PAGE}:${env.tenantId}` }), db: env.db, publisher: hanging });
    const body = metaBody('L-slow');
    const t0 = Date.now();
    const res = await app.inject({ method: 'POST', url: '/webhooks/meta', headers: { 'content-type': 'application/json', 'x-hub-signature-256': signMeta(body, TEST_META_SECRET) }, payload: body });
    expect(res.statusCode).toBe(503);
    expect(Date.now() - t0).toBeLessThan(2_000);
    await app.close();
  });
});

describe('google lead form webhook', () => {
  const tenantKey = () => googleLeadFormKey(TEST_GOOGLE_KEY, env.tenantId);
  const payload = (leadId: string, key = tenantKey()) => ({
    lead_id: leadId,
    google_key: key,
    api_version: '1.0',
    form_id: 111,
    campaign_id: 222,
    adgroup_id: 333,
    gcl_id: 'gclid-abc',
    user_column_data: [
      { column_id: 'FULL_NAME', string_value: 'Carla Souza' },
      { column_id: 'PHONE_NUMBER', string_value: '+55 21 97777-1234' },
      { column_id: 'EMAIL', string_value: 'carla@example.com' },
    ],
  });

  it('valid key → 200, job without the secret', async () => {
    const res = await env.app.inject({ method: 'POST', url: `/webhooks/google/lead-form/${env.tenantId}`, payload: payload('G-1') });
    expect(res.statusCode).toBe(200);
    const job = env.jobs.find((j) => (j.data as { payload: { lead_id: string } }).payload.lead_id === 'G-1');
    expect(job?.data).toMatchObject({ tenantId: env.tenantId, platform: 'google' });
    expect(JSON.stringify(job?.data)).not.toContain(tenantKey());
  });

  it('wrong or missing key → 401; unknown tenant → 404', async () => {
    expect((await env.app.inject({ method: 'POST', url: `/webhooks/google/lead-form/${env.tenantId}`, payload: payload('G-2', 'nope') })).statusCode).toBe(401);
    expect((await env.app.inject({ method: 'POST', url: `/webhooks/google/lead-form/${env.tenantId}`, payload: { lead_id: 'G-3' } })).statusCode).toBe(401);
    expect((await env.app.inject({ method: 'POST', url: '/webhooks/google/lead-form/00000000-0000-4000-8000-000000000000', payload: payload('G-4', googleLeadFormKey(TEST_GOOGLE_KEY, '00000000-0000-4000-8000-000000000000')) })).statusCode).toBe(404);
  });

  it('worker ingests the lead with Google attribution; redelivery is a duplicate', async () => {
    const job = env.jobs.find((j) => (j.data as { payload: { lead_id: string } }).payload.lead_id === 'G-1');
    const out = await processLeadForm({ ctx: env.ctx }, job?.data);
    expect(out.status).toBe('ingested');
    if (out.status !== 'ingested') return;
    expect(out.result.contact).toMatchObject({ phoneE164: '+5521977771234', name: 'Carla Souza', email: 'carla@example.com', consentContact: false });
    expect(out.result.attribution).toMatchObject({ source: 'google_leadform', gclid: 'gclid-abc', campaignId: '222', adgroupId: '333', formId: '111', externalLeadId: 'G-1' });
    expect(JSON.stringify(out.result.attribution?.raw)).not.toContain(tenantKey());
    expect(JSON.stringify(out.result.attribution?.raw)).not.toContain('carla@example.com');

    const again = await processLeadForm({ ctx: env.ctx }, job?.data);
    expect(again.status === 'ingested' && again.result.duplicate).toBe(true);
  });
});

describe('google lead form integration settings', () => {
  it('admin gets the per-tenant key; other roles are refused', async () => {
    const res = await env.app.inject({ url: '/v1/integrations/google-lead-form', headers: env.admin.auth });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ webhookPath: `/webhooks/google/lead-form/${env.tenantId}`, key: googleLeadFormKey(TEST_GOOGLE_KEY, env.tenantId) });
    expect(res.body).not.toContain(TEST_GOOGLE_KEY + '"');
    const agent = await env.user('agent');
    expect((await env.app.inject({ url: '/v1/integrations/google-lead-form', headers: agent.auth })).statusCode).toBe(403);
  });
});

describe('meta lead worker', () => {
  const fetcher = (fields: { name: string; values: string[] }[]): MetaLeadFetcher => ({
    fetchLead: async (id) => ({ id, ad_id: 'ad1', adset_id: 'as1', campaign_id: 'camp1', form_id: 'f1', field_data: fields }),
  });
  const event = (leadgenId: string) => ({
    type: 'lead_form.received',
    tenantId: env.tenantId,
    occurredAt: new Date().toISOString(),
    platform: 'meta',
    payload: { leadgen_id: leadgenId, page_id: PAGE, form_id: 'f1', ad_id: 'ad1', adgroup_id: 'as1' },
  });

  it('fetches answers and stores Meta attribution; explicit consent sets consent_contact', async () => {
    const out = await processLeadForm(
      {
        ctx: env.ctx,
        meta: fetcher([
          { name: 'full_name', values: ['Davi'] },
          { name: 'phone_number', values: ['(48) 99876-5432'] },
          { name: 'aceito_contato_whatsapp', values: ['Sim'] },
        ]),
      },
      event('M-1'),
    );
    expect(out.status).toBe('ingested');
    if (out.status !== 'ingested') return;
    expect(out.result.contact).toMatchObject({ phoneE164: '+5548998765432', consentContact: true, consentSource: 'meta_leadform' });
    expect(out.result.attribution).toMatchObject({ source: 'meta_leadform', adId: 'ad1', adsetId: 'as1', campaignId: 'camp1', formId: 'f1', externalLeadId: 'M-1' });
  });

  it('no phone → skipped; invalid phone → permanent error; missing token → retryable error', async () => {
    expect(await processLeadForm({ ctx: env.ctx, meta: fetcher([{ name: 'email', values: ['x@y.com'] }]) }, event('M-2'))).toEqual({ status: 'skipped', reason: 'no_phone' });
    await expect(processLeadForm({ ctx: env.ctx, meta: fetcher([{ name: 'phone_number', values: ['123'] }]) }, event('M-3'))).rejects.toBeInstanceOf(PermanentJobError);
    await expect(processLeadForm({ ctx: env.ctx }, event('M-4'))).rejects.not.toBeInstanceOf(PermanentJobError);
    await expect(processLeadForm({ ctx: env.ctx }, { type: 'garbage' })).rejects.toBeInstanceOf(PermanentJobError);
  });
});

describe('internal routes', () => {
  const instanceId = '00000000-0000-4000-8000-0000000000bb';
  const auth = { authorization: `Bearer ${TEST_INTERNAL_TOKEN}` };

  beforeAll(async () => {
    await env.db.execute(sql`insert into whatsapp_instances (id, tenant_id, status) values (${instanceId}, ${env.tenantId}, 'CONNECTED')`);
  });

  const msg = (id: string, extra: Record<string, unknown> = {}) => ({
    tenantId: env.tenantId,
    message: { instanceId, messageId: id, fromPhone: '+5511933332222', timestamp: new Date().toISOString(), type: 'text', text: 'oi', raw: {}, ...extra },
  });

  it('requires the internal token (a user JWT is not enough)', async () => {
    expect((await env.app.inject({ method: 'POST', url: '/internal/inbound-messages', payload: msg('w0') })).statusCode).toBe(401);
    expect((await env.app.inject({ method: 'POST', url: '/internal/inbound-messages', headers: env.admin.auth, payload: msg('w0') })).statusCode).toBe(401);
  });

  it('full agent-worker flow: inbound → context → qualification → score → outbound → handoff', async () => {
    const inb = await env.app.inject({
      method: 'POST',
      url: '/internal/inbound-messages',
      headers: auth,
      payload: msg('w1', { adContext: { ctwaClid: 'clid-int', sourceId: 'src' } }),
    });
    expect(inb.statusCode).toBe(200);
    const r = inb.json();
    expect(r).toMatchObject({ created: true, optedOut: false, conversationStatus: 'ai' });

    const ctxMsgs = await env.app.inject({ url: `/internal/conversations/${r.conversationId}/messages?tenantId=${env.tenantId}`, headers: auth });
    expect(ctxMsgs.json().items).toHaveLength(1);
    const opp = await env.app.inject({ url: `/internal/opportunities/${r.opportunityId}?tenantId=${env.tenantId}`, headers: auth });
    expect(opp.json().attribution.ctwaClid).toBe('clid-int');

    const q = await env.app.inject({ method: 'PUT', url: `/internal/opportunities/${r.opportunityId}/qualifications/budget`, headers: auth, payload: { tenantId: env.tenantId, value: '10k', confidence: 0.7 } });
    expect(q.json()).toMatchObject({ field: 'budget', confidence: 0.7 });
    const s = await env.app.inject({ method: 'PATCH', url: `/internal/opportunities/${r.opportunityId}/score`, headers: auth, payload: { tenantId: env.tenantId, score: 75 } });
    expect(s.json().score).toBe(75);

    const out = await env.app.inject({ method: 'POST', url: '/internal/messages', headers: auth, payload: { tenantId: env.tenantId, conversationId: r.conversationId, author: 'ai', text: 'Olá! Sou a assistente virtual.' } });
    expect(out.statusCode).toBe(201);
    const del = await env.app.inject({ method: 'PATCH', url: `/internal/messages/${out.json().id}/delivery`, headers: auth, payload: { tenantId: env.tenantId, deliveryStatus: 'delivered', waMessageId: 'wa-out-1' } });
    expect(del.json()).toMatchObject({ deliveryStatus: 'delivered', waMessageId: 'wa-out-1' });

    const h = await env.app.inject({
      method: 'POST',
      url: '/internal/handoffs',
      headers: auth,
      payload: { tenantId: env.tenantId, opportunityId: r.opportunityId, conversationId: r.conversationId, reason: 'score_threshold', summary: 'Orçamento 10k, prazo 30 dias.' },
    });
    expect(h.json()).toMatchObject({ created: true, handoff: { reason: 'score_threshold' } });
    const conv = await env.app.inject({ url: `/internal/conversations/${r.conversationId}?tenantId=${env.tenantId}`, headers: auth });
    expect(conv.json().status).toBe('human');

    // after the handoff the AI must stay silent
    const late = await env.app.inject({ method: 'POST', url: '/internal/messages', headers: auth, payload: { tenantId: env.tenantId, conversationId: r.conversationId, author: 'ai', text: 'ainda aqui' } });
    expect(late.statusCode).toBe(409);
  });

  it('INTERNAL_ALLOWED_CIDRS: other addresses get 404 even with the token', async () => {
    const app = await buildApp({ config: testConfig({ INTERNAL_ALLOWED_CIDRS: '10.0.0.0/8' }), db: env.db, publisher: createMemoryPublisher() });
    const res = await app.inject({ method: 'POST', url: '/internal/realtime', headers: auth, remoteAddress: '192.168.1.5', payload: { tenantId: env.tenantId, event: 'instance.updated', payload: { id: instanceId, status: 'CONNECTED' } } });
    expect(res.statusCode).toBe(404);
    const ok = await app.inject({ method: 'POST', url: '/internal/realtime', headers: auth, remoteAddress: '10.1.2.3', payload: { tenantId: env.tenantId, event: 'instance.updated', payload: { id: instanceId, status: 'CONNECTED' } } });
    expect(ok.statusCode).toBe(202);
    await app.close();
  });

  it('outbound with a repeated waMessageId is a 409, not a 500', async () => {
    const r = (await env.app.inject({ method: 'POST', url: '/internal/inbound-messages', headers: auth, payload: { ...msg('w7'), message: { ...msg('w7').message, fromPhone: '+5511911110000' } } })).json();
    const body = { tenantId: env.tenantId, conversationId: r.conversationId, author: 'ai', text: 'oi', waMessageId: 'dup-out' };
    expect((await env.app.inject({ method: 'POST', url: '/internal/messages', headers: auth, payload: body })).statusCode).toBe(201);
    expect((await env.app.inject({ method: 'POST', url: '/internal/messages', headers: auth, payload: body })).statusCode).toBe(409);
  });

  it('stage by the AI: disqualify needs a reason', async () => {
    const r = (await env.app.inject({ method: 'POST', url: '/internal/inbound-messages', headers: auth, payload: { ...msg('w9'), message: { ...msg('w9').message, fromPhone: '+5511922221111' } } })).json();
    const bad = await env.app.inject({ method: 'PATCH', url: `/internal/opportunities/${r.opportunityId}/stage`, headers: auth, payload: { tenantId: env.tenantId, stage: 'DISQUALIFIED' } });
    expect(bad.statusCode).toBe(400);
    const ok = await env.app.inject({ method: 'PATCH', url: `/internal/opportunities/${r.opportunityId}/stage`, headers: auth, payload: { tenantId: env.tenantId, stage: 'DISQUALIFIED', reason: 'Fora do perfil' } });
    expect(ok.json()).toMatchObject({ stage: 'DISQUALIFIED', lostReason: 'Fora do perfil' });
    const job = env.jobs.find((j) => j.name === 'opportunity.stage_changed' && (j.data as { opportunityId: string }).opportunityId === r.opportunityId);
    expect(job?.data).toMatchObject({ changedBy: { type: 'ai' } });
  });

  it('unknown instance or other tenant data → 422/404', async () => {
    const bad = await env.app.inject({ method: 'POST', url: '/internal/inbound-messages', headers: auth, payload: { ...msg('w2'), message: { ...msg('w2').message, instanceId: '00000000-0000-4000-8000-0000000000cc' } } });
    expect(bad.statusCode).toBe(422);
    const other = await env.newTenant('t-int');
    const r = (await env.app.inject({ method: 'POST', url: '/internal/inbound-messages', headers: auth, payload: msg('w3') })).json();
    expect((await env.app.inject({ url: `/internal/conversations/${r.conversationId}?tenantId=${other}`, headers: auth })).statusCode).toBe(404);
  });

  it('realtime relay reaches only the target tenant room', async () => {
    const res = await env.app.inject({ method: 'POST', url: '/internal/realtime', headers: auth, payload: { tenantId: env.tenantId, event: 'instance.updated', payload: { id: instanceId, status: 'PAUSED' } } });
    expect(res.statusCode).toBe(202);
    const bad = await env.app.inject({ method: 'POST', url: '/internal/realtime', headers: auth, payload: { tenantId: env.tenantId, event: 'instance.updated', payload: { status: 'PAUSED' } } });
    expect(bad.statusCode).toBe(400);
  });
});

describe('database guarantees used by ingestion', () => {
  it('contacts keep E.164 and attributions stay untouched', async () => {
    const rows = await env.db.select({ p: contacts.phoneE164 }).from(contacts).where(eq(contacts.tenantId, env.tenantId));
    expect(rows.every((r) => /^\+[1-9]\d{7,14}$/.test(r.p))).toBe(true);
    const [a] = await env.db.select().from(attributions).limit(1);
    if (a) await expect(env.db.update(attributions).set({ gclid: 'x' }).where(eq(attributions.id, a.id))).rejects.toThrow();
  });
});
