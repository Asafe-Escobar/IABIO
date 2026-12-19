import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ONBOARDING_FORM_VERSION,
  decryptSecrets,
  encryptSecret,
  encryptSecrets,
  integrationAad,
  loadEncryptionKeys,
  secretLast4,
} from '@crm/shared';
import { and, eq } from '../src/orm.js';
import { mcpServerTools, mcpServers, onboardingSubmissions, tenantIntegrations, tenants, users } from '../src/schema/index.js';
import { seed } from '../src/seed.js';
import { createTestDb, type TestDb } from '../src/testing.js';

let t: TestDb;
let A: string;
let B: string;
let adminA: string;
let adminB: string;
const keys = loadEncryptionKeys({ INTEGRATIONS_ENCRYPTION_KEY: randomBytes(32).toString('base64') });

async function pgError(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    const e = err as { message?: string; cause?: { message?: string } };
    return `${e.message ?? ''} ${e.cause?.message ?? ''}`;
  }
  throw new Error('expected query to fail');
}

beforeAll(async () => {
  t = await createTestDb();
  const s = await seed(t.db);
  A = s.tenantId;
  adminA = s.adminUserId;
  const [b] = await t.db.insert(tenants).values({ name: 'B', slug: 'b' }).returning();
  B = b!.id;
  const [ub] = await t.db
    .insert(users)
    .values({ tenantId: B, name: 'Admin B', email: 'b@example.com', passwordHash: 'x', role: 'admin' })
    .returning();
  adminB = ub!.id;
}, 60_000);

afterAll(async () => {
  await t.close();
});

describe('onboarding_submissions and tenants.ai_enabled', () => {
  it('the AI is off by default and cannot be enabled before a submitted form', async () => {
    const [ten] = await t.db.select().from(tenants).where(eq(tenants.id, A));
    expect(ten!.aiEnabled).toBe(false);
    expect(await pgError(t.db.update(tenants).set({ aiEnabled: true }).where(eq(tenants.id, A)))).toMatch(
      /cannot enable the AI before submitting/,
    );
    expect(await pgError(t.db.insert(tenants).values({ name: 'C', slug: 'c', aiEnabled: true }))).toMatch(/cannot enable the AI/);
  });

  it('one draft per tenant; submitted needs version, segment, who and when', async () => {
    const [draft] = await t.db
      .insert(onboardingSubmissions)
      .values({ tenantId: A, formVersion: ONBOARDING_FORM_VERSION, createdBy: adminA, answers: { company: { name: 'X' } } })
      .returning();
    expect(await pgError(t.db.insert(onboardingSubmissions).values({ tenantId: A, formVersion: 1 }))).toMatch(
      /onboarding_submissions_one_draft_per_tenant/,
    );
    // Autosave keeps editing the draft.
    await t.db.update(onboardingSubmissions).set({ answers: { company: { name: 'Y' } } }).where(eq(onboardingSubmissions.id, draft!.id));
    expect(
      await pgError(t.db.update(onboardingSubmissions).set({ status: 'submitted', version: 1 }).where(eq(onboardingSubmissions.id, draft!.id))),
    ).toMatch(/onboarding_submissions_status_fields/);
    expect(
      await pgError(t.db.insert(onboardingSubmissions).values({ tenantId: A, formVersion: 1, status: 'draft', version: 3 })),
    ).toMatch(/onboarding_submissions_status_fields|one_draft/);
    await t.db
      .update(onboardingSubmissions)
      .set({ status: 'submitted', version: 1, segment: 'clinic', submittedBy: adminA, submittedAt: new Date() })
      .where(eq(onboardingSubmissions.id, draft!.id));
  });

  it('a submitted version is immutable except for processing columns', async () => {
    const [sub] = await t.db
      .select()
      .from(onboardingSubmissions)
      .where(and(eq(onboardingSubmissions.tenantId, A), eq(onboardingSubmissions.version, 1)));
    expect(
      await pgError(t.db.update(onboardingSubmissions).set({ answers: {} }).where(eq(onboardingSubmissions.id, sub!.id))),
    ).toMatch(/immutable/);
    expect(
      await pgError(t.db.update(onboardingSubmissions).set({ status: 'draft' }).where(eq(onboardingSubmissions.id, sub!.id))),
    ).toMatch(/immutable/);
    await t.db
      .update(onboardingSubmissions)
      .set({ processedAt: new Date(), agentProfileVersion: 1 })
      .where(eq(onboardingSubmissions.id, sub!.id));
    // A new draft can start after the submission; version 1 cannot be reused.
    await t.db.insert(onboardingSubmissions).values({ tenantId: A, formVersion: 1 });
    expect(
      await pgError(
        t.db.insert(onboardingSubmissions).values({
          tenantId: A, formVersion: 1, status: 'submitted', version: 1, segment: 'clinic', submittedBy: adminA, submittedAt: new Date(),
        }),
      ),
    ).toMatch(/onboarding_submissions_tenant_version_key/);
  });

  it('after submitting, the AI can be enabled; other tenants are unaffected', async () => {
    await t.db.update(tenants).set({ aiEnabled: true }).where(eq(tenants.id, A));
    expect(await pgError(t.db.update(tenants).set({ aiEnabled: true }).where(eq(tenants.id, B)))).toMatch(/cannot enable the AI/);
    // Other tenant columns can still be updated while the AI is on.
    await t.db.update(tenants).set({ name: 'Empresa Demo 2' }).where(eq(tenants.id, A));
  });

  it('a submitted form cannot be deleted while the tenant exists; drafts can; tenant delete still cascades', async () => {
    expect(
      await pgError(t.db.delete(onboardingSubmissions).where(and(eq(onboardingSubmissions.tenantId, A), eq(onboardingSubmissions.status, 'submitted')))),
    ).toMatch(/cannot be deleted/);
    await t.db.delete(onboardingSubmissions).where(and(eq(onboardingSubmissions.tenantId, A), eq(onboardingSubmissions.status, 'draft')));

    const [c] = await t.db.insert(tenants).values({ name: 'Temp', slug: 'temp' }).returning();
    const [u] = await t.db.insert(users).values({ tenantId: c!.id, name: 'u', email: 'temp@example.com', passwordHash: 'x', role: 'admin' }).returning();
    await t.db.insert(onboardingSubmissions).values({
      tenantId: c!.id, formVersion: 1, status: 'submitted', version: 1, segment: 'generic', submittedBy: u!.id, submittedAt: new Date(),
    });
    await t.db.update(tenants).set({ aiEnabled: true }).where(eq(tenants.id, c!.id));
    await t.db.delete(tenants).where(eq(tenants.id, c!.id));
    expect(await t.db.select().from(onboardingSubmissions).where(eq(onboardingSubmissions.tenantId, c!.id))).toEqual([]);
  });

  it('submitted_by and profile version stay in the tenant', async () => {
    expect(
      await pgError(
        t.db.insert(onboardingSubmissions).values({
          tenantId: B, formVersion: 1, status: 'submitted', version: 1, segment: 'generic', submittedBy: adminA, submittedAt: new Date(),
        }),
      ),
    ).toMatch(/onboarding_submissions_submitted_by_fk/);
    expect(
      await pgError(
        t.db.insert(onboardingSubmissions).values({
          tenantId: B, formVersion: 1, status: 'submitted', version: 1, segment: 'generic', submittedBy: adminB, submittedAt: new Date(), agentProfileVersion: 1,
        }),
      ),
    ).toMatch(/onboarding_submissions_agent_profile_version_fk/);
  });
});

describe('tenant_integrations', () => {
  it('stores only the encrypted envelope and last-4 hints; one row per provider', async () => {
    const secret = 'sk-ant-api03-very-secret-key-WXYZ';
    const env = encryptSecrets({ apiKey: secret }, integrationAad(A, 'anthropic'), keys);
    const [row] = await t.db
      .insert(tenantIntegrations)
      .values({
        tenantId: A,
        provider: 'anthropic',
        config: { keySource: 'own', mainModel: 'claude-sonnet-5-5' },
        secretsCiphertext: env,
        secretHints: { apiKey: { last4: secretLast4(secret), updatedAt: new Date().toISOString() } },
        updatedBy: adminA,
      })
      .returning();
    expect(JSON.stringify(row)).not.toContain('very-secret');
    expect(row!.secretHints.apiKey!.last4).toBe('WXYZ');
    expect(decryptSecrets(row!.secretsCiphertext!, integrationAad(A, 'anthropic'), keys)).toEqual({ apiKey: secret });
    // The envelope does not open for another tenant's row.
    expect(() => decryptSecrets(row!.secretsCiphertext!, integrationAad(B, 'anthropic'), keys)).toThrow();
    expect(await pgError(t.db.insert(tenantIntegrations).values({ tenantId: A, provider: 'anthropic' }))).toMatch(
      /tenant_integrations_tenant_provider_key/,
    );
    await t.db.insert(tenantIntegrations).values({ tenantId: B, provider: 'anthropic' });
  });

  it('rejects plaintext secrets, orphan hints, incomplete test results and foreign users', async () => {
    expect(
      await pgError(t.db.insert(tenantIntegrations).values({ tenantId: A, provider: 'voyage', secretsCiphertext: 'pa-plaintext-key' })),
    ).toMatch(/tenant_integrations_ciphertext_format/);
    expect(
      await pgError(
        t.db.insert(tenantIntegrations).values({ tenantId: A, provider: 'voyage', secretHints: { apiKey: { last4: 'abcd', updatedAt: 'x' } } }),
      ),
    ).toMatch(/tenant_integrations_hints_need_secret/);
    expect(
      await pgError(t.db.insert(tenantIntegrations).values({ tenantId: A, provider: 'voyage', lastTestStatus: 'error', lastTestedAt: new Date() })),
    ).toMatch(/tenant_integrations_test_fields/);
    expect(await pgError(t.db.insert(tenantIntegrations).values({ tenantId: A, provider: 'voyage', lastTestStatus: 'ok' }))).toMatch(
      /tenant_integrations_test_fields/,
    );
    const env = encryptSecrets({ apiKey: 'pa-0123456789abcdef' }, integrationAad(A, 'voyage'), keys);
    for (const secretHints of [
      { apiKey: { last4: 'pa-0123456789abcdef', updatedAt: 'x' } },
      { apiKey: { last4: 12345, updatedAt: 'x' } },
      { apiKey: { updatedAt: 'x' } },
    ]) {
      expect(
        await pgError(t.db.insert(tenantIntegrations).values({ tenantId: A, provider: 'voyage', secretsCiphertext: env, secretHints: secretHints as never })),
        JSON.stringify(secretHints),
      ).toMatch(/tenant_integrations_hints_last4_only/);
    }
    expect(await pgError(t.db.insert(tenantIntegrations).values({ tenantId: A, provider: 'voyage', updatedBy: adminB }))).toMatch(
      /tenant_integrations_updated_by_fk/,
    );
    await t.db
      .insert(tenantIntegrations)
      .values({ tenantId: A, provider: 'voyage', lastTestStatus: 'error', lastTestedAt: new Date(), lastTestError: '401' });
  });
});

describe('mcp_servers / mcp_server_tools', () => {
  it('server: public https only, starts disabled, token encrypted with a 4-char hint', async () => {
    for (const url of ['http://mcp.example.com', 'ftp://x', 'https://', 'https:// space']) {
      expect(await pgError(t.db.insert(mcpServers).values({ tenantId: A, name: `x-${url}`, url })), url).toMatch(/mcp_servers_url_https/);
    }
    expect(
      await pgError(t.db.insert(mcpServers).values({ tenantId: A, name: 'p', url: 'https://mcp.example.com', tokenCiphertext: 'plain' })),
    ).toMatch(/mcp_servers_token_format/);
    expect(
      await pgError(t.db.insert(mcpServers).values({ tenantId: A, name: 'p', url: 'https://mcp.example.com', tokenLast4: 'abcd' })),
    ).toMatch(/mcp_servers_token_hint_needs_token/);

    const [srv] = await t.db.insert(mcpServers).values({ tenantId: A, name: 'Agenda', url: 'https://mcp.example.com/mcp' }).returning();
    expect(srv!.enabled).toBe(false);
    const token = encryptSecret('mcp-token-123456', integrationAad(A, `mcp:${srv!.id}`), keys);
    await t.db
      .update(mcpServers)
      .set({ tokenCiphertext: token, tokenLast4: '3456', tokenUpdatedAt: new Date() })
      .where(eq(mcpServers.id, srv!.id));
    expect(await pgError(t.db.insert(mcpServers).values({ tenantId: A, name: 'Agenda', url: 'https://other.example.com' }))).toMatch(
      /mcp_servers_tenant_name_key/,
    );
  });

  it('tools start disabled in action mode; enabling needs who/when and an available tool', async () => {
    const [srv] = await t.db.select().from(mcpServers).where(and(eq(mcpServers.tenantId, A), eq(mcpServers.name, 'Agenda')));
    const [tool] = await t.db
      .insert(mcpServerTools)
      .values({ tenantId: A, serverId: srv!.id, name: 'list_slots', inputSchema: { type: 'object' } })
      .returning();
    expect(tool!.enabled).toBe(false);
    expect(tool!.mode).toBe('action');

    expect(await pgError(t.db.update(mcpServerTools).set({ enabled: true }).where(eq(mcpServerTools.id, tool!.id)))).toMatch(
      /mcp_server_tools_enabled_has_who/,
    );
    await t.db
      .update(mcpServerTools)
      .set({ enabled: true, mode: 'read', enabledBy: adminA, enabledAt: new Date() })
      .where(eq(mcpServerTools.id, tool!.id));
    expect(await pgError(t.db.update(mcpServerTools).set({ available: false }).where(eq(mcpServerTools.id, tool!.id)))).toMatch(
      /mcp_server_tools_enabled_available/,
    );
    expect(
      await pgError(t.db.insert(mcpServerTools).values({ tenantId: A, serverId: srv!.id, name: 'list_slots' })),
    ).toMatch(/mcp_server_tools_server_name_key/);
    expect(await pgError(t.db.insert(mcpServerTools).values({ tenantId: A, serverId: srv!.id, name: 'bad name!' }))).toMatch(
      /mcp_server_tools_name_format/,
    );
  });

  it('tools stay inside the tenant of their server and go away with it', async () => {
    const [srv] = await t.db.select().from(mcpServers).where(and(eq(mcpServers.tenantId, A), eq(mcpServers.name, 'Agenda')));
    expect(await pgError(t.db.insert(mcpServerTools).values({ tenantId: B, serverId: srv!.id, name: 'x' }))).toMatch(
      /mcp_server_tools_server_fk/,
    );
    await t.db.delete(mcpServers).where(eq(mcpServers.id, srv!.id));
    expect(await t.db.select().from(mcpServerTools).where(eq(mcpServerTools.serverId, srv!.id))).toEqual([]);
  });
});
