import { onboardingSubmissions, sql, tenants, eq } from '@crm/db';
import type { TestEnv } from './app.js';

/** Submitted onboarding form + AI on (what the panel does via /v1/onboarding/submit and /v1/settings/ai). */
export async function enableAi(env: TestEnv, tenantId = env.tenantId, userId = env.admin.id): Promise<void> {
  const [has] = await env.db.select({ id: onboardingSubmissions.id }).from(onboardingSubmissions).where(eq(onboardingSubmissions.tenantId, tenantId));
  if (!has) {
    await env.db.insert(onboardingSubmissions).values({
      tenantId,
      status: 'submitted',
      version: 1,
      formVersion: 1,
      segment: 'generic',
      answers: {},
      submittedBy: userId,
      submittedAt: sql`now()`,
    });
  }
  await env.db.update(tenants).set({ aiEnabled: true }).where(eq(tenants.id, tenantId));
}
