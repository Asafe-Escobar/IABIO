import { describe, expect, it } from 'vitest';
import { createLogger } from '@crm/shared';
import { AnthropicProvider } from '@crm/agent-core';
import { approve, FakeAgentApi, FakeAnthropic, FakeEmbedder, finalResponse, jsonResponse, makeContext, msg, toolUseResponse } from '@crm/agent-core/testing';
import { FOLLOWUP_JOB, handleAgentTurn, handleFollowup, handleRemindersScan, OUTREACH_QUEUE, type JobDeps } from '../src/jobs.js';
import { CachedTenantRuntimes } from '../src/runtime.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const CONVERSATION = '44444444-4444-4444-8444-444444444444';
const OPP = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2026-12-21T12:00:00Z'); // Monday 09:00 in São Paulo

class Api extends FakeAgentApi {
  async listLearningTenants() {
    return [];
  }
}

function setup(settings: Record<string, unknown>) {
  const ctx = makeContext({
    messages: [msg('m1', 'inbound', 'quero marcar uma avaliação', { waMessageId: 'wa1' })],
    tenant: { profile: { companyName: 'Clínica Sorriso', segment: 'clinic', persona: { name: 'Ana', tone: 'leve' }, businessHours: { start: '08:00', end: '20:00', weekdays: [1, 2, 3, 4, 5] } } },
  });
  const api = new Api(ctx);
  api.settings = { aiEnabled: true, anthropic: { keySource: 'platform' }, mcpServers: [], ...settings };
  const client = new FakeAnthropic();
  const scheduled: { queue: string; name: string; data: unknown; opts: { jobId: string; delayMs?: number } }[] = [];
  const deps: JobDeps = {
    api: api as unknown as JobDeps['api'],
    runtimes: new CachedTenantRuntimes({ api, defaultProvider: 'anthropic', makeClient: () => new AnthropicProvider(client), makeEmbedder: () => new FakeEmbedder(8) }),
    scheduler: { schedule: async (queue, name, data, opts) => void scheduled.push({ queue, name, data, opts }) },
    lock: { acquire: async () => 'tok', release: async () => undefined },
    log: createLogger('test', { level: 'silent' }),
    now: () => NOW,
  };
  return { api, client, scheduled, deps, ctx };
}

describe('worker: scheduling and outreach', () => {
  it('the turn gets the calendar from the tenant settings and plans the abandoned-scheduling follow-up', async () => {
    const { api, client, scheduled, deps, ctx } = setup({ calendar: { provider: 'internal' }, followups: { enabled: true } });
    client
      .queueTurn(toolUseResponse([{ name: 'get_availability', input: {} }]), finalResponse({ messages: ['Tenho segunda às 11:00 ou 11:30. Qual prefere?'] }))
      .queueFast(approve());
    const out = await handleAgentTurn(deps, { tenantId: TENANT, conversationId: CONVERSATION, waMessageId: 'wa1' });
    expect(out.status).toBe('replied');
    expect(JSON.stringify(client.betaRequests[1]!.messages)).toContain('H1: segunda, 21/12 às 11:00');
    const fu = scheduled.find((s) => s.queue === OUTREACH_QUEUE)!;
    expect(fu).toMatchObject({ name: FOLLOWUP_JOB, data: { reason: 'abandoned_scheduling', attemptNumber: 1, afterMessageId: expect.any(String) }, opts: { delayMs: 3 * 3_600_000 } });
    expect(fu.opts.jobId).not.toContain(':');
    expect(ctx.opportunity!.id).toBeTruthy();
  });

  it('no calendar and no follow-up when the tenant did not turn them on', async () => {
    const { client, scheduled, deps } = setup({});
    client.queueTurn(finalResponse({ messages: ['Oi! Vou ver os horários com o time.'] })).queueFast(approve());
    await handleAgentTurn(deps, { tenantId: TENANT, conversationId: CONVERSATION, waMessageId: 'wa1' });
    expect(client.betaRequests[0]!.tools!.map((t) => (t as { name: string }).name)).not.toContain('get_availability');
    expect(scheduled.filter((s) => s.queue === OUTREACH_QUEUE)).toHaveLength(0);
  });

  it('a follow-up due at night is moved to 08:00; a sent one plans the second attempt', async () => {
    const { api, client, scheduled, deps } = setup({ followups: { enabled: true } });
    api.followupCtx = { ...api.followupCtx, lastMessage: { id: 'ai1', direction: 'outbound', createdAt: NOW.toISOString() } };
    const job = { tenantId: TENANT, conversationId: CONVERSATION, opportunityId: OPP, afterMessageId: 'ai1', attemptNumber: 1, reason: 'stalled' };
    deps.now = () => new Date('2026-12-22T02:00:00Z'); // 23:00 local
    expect(await handleFollowup(deps, job)).toMatchObject({ status: 'reschedule' });
    expect(scheduled.at(-1)!.opts.delayMs).toBe(9 * 3_600_000);
    deps.now = () => NOW;
    client.queueFast(jsonResponse({ message: 'Oi! Ficou alguma dúvida sobre a avaliação?' }));
    expect(await handleFollowup(deps, job)).toMatchObject({ status: 'sent' });
    expect(scheduled.at(-1)).toMatchObject({ data: { attemptNumber: 2, afterMessageId: 'fu_msg_1' }, opts: { delayMs: 24 * 3_600_000 } });
  });

  it('follow-ups off: the planned job does nothing', async () => {
    const { api, deps } = setup({});
    const out = await handleFollowup(deps, { tenantId: TENANT, conversationId: CONVERSATION, opportunityId: OPP, afterMessageId: 'ai1', attemptNumber: 1, reason: 'stalled' });
    expect(out).toEqual({ status: 'skipped', reason: 'followups_off' });
    expect(api.followups).toHaveLength(0);
  });

  it('the reminders scan sends through the API with a dedupe key', async () => {
    const { api, deps } = setup({});
    api.reminders = [{ appointmentId: 'a1', tenantId: TENANT, conversationId: CONVERSATION, start: '2026-12-22T13:00:00Z', timezone: 'America/Sao_Paulo', kind: '24h', companyName: 'Clínica Sorriso' }];
    expect(await handleRemindersScan(deps)).toEqual({ sent: 1, failed: 0 });
    expect(api.remindersSent[0]).toMatchObject({ conversationId: CONVERSATION, dedupeKey: 'reminder__a1__24h' });
  });
});
