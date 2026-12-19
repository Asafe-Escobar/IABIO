/**
 * Review tests (Lince) for the webhooks / lead-form worker / internal API block (commit 437f9af).
 * `it.fails` = open finding (passes while the bug exists). After the fix, change it to `it`.
 */
import { attributions, eq } from '@crm/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.js';
import { createMemoryPublisher } from '../src/lib/queue.js';
import { signMeta } from '../src/lib/signatures.js';
import { processLeadForm } from '../src/workers/lead-forms.js';
import { TEST_GOOGLE_KEY, TEST_META_SECRET, testConfig } from './helpers/config.js';
import { createTestEnv, type TestEnv } from './helpers/app.js';

let env: TestEnv;
let tenantB: string;
let seq = 0;
const phone = () => `+55319${String(60000000 + ++seq).padStart(8, '0')}`;

beforeAll(async () => {
  env = await createTestEnv();
  tenantB = await env.newTenant('wh-review-b');
});
afterAll(() => env.close());

const metaBody = (leadgenId: string, pageId: string) =>
  JSON.stringify({ object: 'page', entry: [{ id: pageId, changes: [{ field: 'leadgen', value: { leadgen_id: leadgenId, page_id: pageId } }] }] });

async function appWith(overrides: Record<string, string>): Promise<{ app: App; jobs: ReturnType<typeof createMemoryPublisher>['jobs'] }> {
  const publisher = createMemoryPublisher();
  const app = await buildApp({ config: testConfig(overrides), db: env.db, publisher });
  await app.ready();
  return { app, jobs: publisher.jobs };
}

const googleLead = (extra: Record<string, unknown> = {}) => ({
  lead_id: `G-${++seq}`,
  campaign_id: 'c1',
  gcl_id: 'gclid-1',
  user_column_data: [
    { column_id: 'FULL_NAME', string_value: 'Maria Silva' },
    { column_id: 'PHONE_NUMBER', string_value: phone() },
    { column_id: 'EMAIL', string_value: 'maria@example.com' },
  ],
  ...extra,
});

describe('meta webhook hardening', () => {
  it('signature is checked before JSON is trusted: valid JSON with forged signature → 401', async () => {
    const { app, jobs } = await appWith({ META_PAGE_TENANTS: `P1:${env.tenantId}` });
    const body = metaBody('L-forged', 'P1');
    const res = await app.inject({
      method: 'POST',
      url: '/webhooks/meta',
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': signMeta(metaBody('L-other', 'P1'), TEST_META_SECRET) },
      payload: body,
    });
    expect(res.statusCode).toBe(401);
    expect(jobs).toHaveLength(0);
    await app.close();
  });

  it('a lead for a page of tenant B never lands in tenant A', async () => {
    const { app, jobs } = await appWith({ META_PAGE_TENANTS: `PA:${env.tenantId},PB:${tenantB}` });
    const body = metaBody('L-b', 'PB');
    await app.inject({ method: 'POST', url: '/webhooks/meta', headers: { 'content-type': 'application/json', 'x-hub-signature-256': signMeta(body, TEST_META_SECRET) }, payload: body });
    expect(jobs.map((j) => (j.data as { tenantId: string }).tenantId)).toEqual([tenantB]);
    await app.close();
  });

  // [M] Single-tenant mode without DEFAULT_TENANT_ID: every lead is silently dropped with 200,
  // so Meta never retries and the leads are lost. Should fail at boot (config) or answer 503.
  it.fails('empty META_PAGE_TENANTS and no DEFAULT_TENANT_ID does not silently drop leads', async () => {
    const { app, jobs } = await appWith({});
    const body = metaBody('L-lost', 'P9');
    const res = await app.inject({ method: 'POST', url: '/webhooks/meta', headers: { 'content-type': 'application/json', 'x-hub-signature-256': signMeta(body, TEST_META_SECRET) }, payload: body });
    await app.close();
    expect(res.statusCode !== 200 || jobs.length === 1).toBe(true);
  });
});

describe('google webhook', () => {
  // [M] One global GOOGLE_LEADFORM_KEY + tenant in the URL: whoever configures the key in their
  // Google Ads account (any tenant) can inject leads into any other tenant by changing the URL.
  it.fails('the key of one tenant cannot post leads into another tenant', async () => {
    const res = await env.app.inject({
      method: 'POST',
      url: `/webhooks/google/lead-form/${tenantB}`,
      payload: { ...googleLead(), google_key: TEST_GOOGLE_KEY },
    });
    // a per-tenant key would make this 401 for tenant B (key belongs to tenant A)
    expect(res.statusCode).toBe(401);
  });
});

describe('lead-form worker', () => {
  // [m] Google sends is_test=true for the "send test data" button; test leads become real contacts.
  it.fails('Google test leads (is_test) are not ingested as real leads', async () => {
    const out = await processLeadForm(
      { ctx: env.ctx },
      { type: 'lead_form.received', tenantId: env.tenantId, occurredAt: new Date().toISOString(), platform: 'google', payload: googleLead({ is_test: true }) },
    );
    expect(out.status).toBe('skipped');
  });

  // [m] LGPD: attributions are immutable, but raw stores the form answers (name, phone, e-mail):
  // a rectification request can never be applied to them.
  it.fails('immutable attribution.raw carries no personal data', async () => {
    const lead = googleLead();
    const out = await processLeadForm(
      { ctx: env.ctx },
      { type: 'lead_form.received', tenantId: env.tenantId, occurredAt: new Date().toISOString(), platform: 'google', payload: lead },
    );
    expect(out.status).toBe('ingested');
    if (out.status !== 'ingested') return;
    const [a] = await env.db.select().from(attributions).where(eq(attributions.opportunityId, out.result.opportunity.id));
    const raw = JSON.stringify(a!.raw);
    expect(raw).not.toContain('maria@example.com');
    expect(raw).not.toContain('Maria Silva');
  });

  // [m] Consent detection is too broad: accepting the terms of use is not consent to be contacted on WhatsApp.
  it.fails('accepting terms of use does not grant consent_contact', async () => {
    const out = await processLeadForm(
      { ctx: env.ctx },
      {
        type: 'lead_form.received',
        tenantId: env.tenantId,
        occurredAt: new Date().toISOString(),
        platform: 'google',
        payload: googleLead({
          user_column_data: [
            { column_id: 'PHONE_NUMBER', string_value: phone() },
            { column_name: 'aceito_termos_de_uso', string_value: 'sim' },
          ],
        }),
      },
    );
    expect(out.status).toBe('ingested');
    if (out.status === 'ingested') expect(out.result.contact.consentContact).toBe(false);
  });
});
