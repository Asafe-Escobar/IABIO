import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from '../src/orm.js';
import { agentStyleProfiles, tenants } from '../src/schema/index.js';
import { seed } from '../src/seed.js';
import { createTestDb, type TestDb } from '../src/testing.js';

let t: TestDb;
let A: string;
let admin: string;
let B: string;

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
  admin = s.adminUserId;
  const [b] = await t.db.insert(tenants).values({ name: 'B', slug: 'b-style' }).returning();
  B = b!.id;
}, 60_000);
afterAll(() => t.close());

const profile = (version: number, over: Partial<typeof agentStyleProfiles.$inferInsert> = {}) => ({
  tenantId: A,
  version,
  summary: 'Tom próximo, frases curtas, sempre termina com pergunta.',
  traits: { formality: 'informal', emojis: 'raros' },
  examples: [{ lead: 'Quanto custa?', reply: 'Oi! Depende do plano, posso te explicar rapidinho?' }],
  ...over,
});

describe('agent_style_profiles', () => {
  it('versions per tenant; at most one active; active needs activated_at', async () => {
    const [p1] = await t.db.insert(agentStyleProfiles).values(profile(1, { status: 'active', activatedAt: new Date(), approvedBy: admin })).returning();
    expect(p1!.sourceConversationIds).toEqual([]);
    expect(await pgError(t.db.insert(agentStyleProfiles).values(profile(1)))).toMatch(/agent_style_profiles_tenant_version_key/);
    expect(await pgError(t.db.insert(agentStyleProfiles).values(profile(2, { status: 'active', activatedAt: new Date() })))).toMatch(
      /agent_style_profiles_one_active_per_tenant/,
    );
    expect(await pgError(t.db.insert(agentStyleProfiles).values(profile(3, { status: 'active' })))).toMatch(/agent_style_profiles_active_has_activated_at/);
    await t.db.update(agentStyleProfiles).set({ status: 'retired' }).where(eq(agentStyleProfiles.id, p1!.id));
    await t.db.insert(agentStyleProfiles).values(profile(2, { status: 'active', activatedAt: new Date() }));
    await t.db.insert(agentStyleProfiles).values({ ...profile(1, { status: 'active', activatedAt: new Date() }), tenantId: B });
  });

  it('rejects PII in examples and summary', async () => {
    expect(await pgError(t.db.insert(agentStyleProfiles).values(profile(10, { examples: [{ lead: 'meu zap 11 98765-4321', reply: 'ok' }] })))).toMatch(
      /agent_style_profiles_no_pii/,
    );
    expect(await pgError(t.db.insert(agentStyleProfiles).values(profile(11, { summary: 'manda para ana@exemplo.com' })))).toMatch(/agent_style_profiles_no_pii/);
  });

  it('approved_by must be a user of the same tenant', async () => {
    expect(await pgError(t.db.insert(agentStyleProfiles).values({ ...profile(5, { approvedBy: admin }), tenantId: B }))).toMatch(
      /agent_style_profiles_approved_by_fk/,
    );
  });
});
