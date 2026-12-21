/**
 * `AgentApi` over the API's /internal routes (Bearer INTERNAL_API_TOKEN, tenant-scoped).
 * The worker never touches the database or Baileys: sending is POST .../replies, which records the
 * messages and enqueues them on outbound-<instanceId> through the outbox.
 */
import {
  FollowupRefusedError,
  SlotTakenError,
  type DueReminder,
  type FollowupContext,
  type FollowupReason,
  type Interval,
  ConversationNotWithAiError,
  contextMessageSchema,
  conversationContextSchema,
  LeadOptedOutError,
  type AgentApi,
  type AgentRunRecord,
  type ContextMessage,
  type ConversationContext,
  type ExampleHit,
  type HandoffRequest,
  type KnowledgeHit,
  type MemoryFact,
  type OnboardingApply,
  onboardingSubmissionSchema,
  learningDaySchema,
  type LearningApi,
  type LearningDay,
  type SimilarEntry,
  type StoredStyle,
  type StyleApi,
} from '@crm/agent-core';
import { BRAIN_ENTRY_TYPES, type BrainEntryType } from '@crm/shared';
import { z } from 'zod';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
    /** The `error` object of the response body (code, message, reason...). */
    readonly body?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

const knowledgeItems = z.object({
  items: z.array(
    z.object({
      chunkId: z.string().optional(),
      id: z.string().optional(),
      title: z.string().nullish(),
      content: z.string(),
      similarity: z.number(),
    }),
  ),
});
const exampleItems = z.object({ items: z.array(z.object({ id: z.string(), content: z.string(), similarity: z.number() })) });
const messageItems = z.object({ items: z.array(contextMessageSchema) });
const replies = z.object({ messageIds: z.array(z.string()), created: z.boolean() });
const created = z.object({ id: z.string() });

export class HttpAgentApi implements AgentApi, LearningApi, StyleApi {
  constructor(
    private readonly opts: { baseUrl: string; token: string; fetch?: FetchLike; timeoutMs?: number },
  ) {}

  private async call<T>(method: string, path: string, schema: z.ZodType<T> | null, body?: unknown): Promise<T> {
    const doFetch = this.opts.fetch ?? fetch;
    const url = `${this.opts.baseUrl.replace(/\/$/, '')}/internal${path}`;
    const res = await doFetch(url, {
      method,
      headers: {
        authorization: `Bearer ${this.opts.token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 15_000),
    });
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      // Usually API_URL pointing at the web panel (HTML) instead of the API.
      throw new ApiError(
        res.status,
        'NOT_JSON',
        `${method} ${url} -> ${res.status}: the response is not JSON (${(res.headers?.get?.('content-type') ?? 'no content-type')}). Check API_URL (the API listens on API_PORT, 3001 by default).`,
      );
    }
    if (!res.ok) {
      const err = (json as { error?: { code?: string; message?: string } & Record<string, unknown> } | undefined)?.error;
      throw new ApiError(res.status, err?.code, `${method} ${path} -> ${res.status} ${err?.code ?? ''} ${err?.message ?? ''}`.trim(), err);
    }
    return schema ? schema.parse(json) : (undefined as T);
  }

  private q(tenantId: string) {
    return `tenantId=${encodeURIComponent(tenantId)}`;
  }

  getContext(tenantId: string, conversationId: string): Promise<ConversationContext> {
    return this.call('GET', `/conversations/${conversationId}/context?${this.q(tenantId)}`, conversationContextSchema);
  }

  async listMessages(tenantId: string, conversationId: string, limit: number): Promise<ContextMessage[]> {
    const res = await this.call('GET', `/conversations/${conversationId}/messages?${this.q(tenantId)}&limit=${limit}`, messageItems);
    return res.items;
  }

  async searchKnowledge(tenantId: string, embedding: number[], limit: number): Promise<KnowledgeHit[]> {
    const res = await this.call('POST', '/knowledge/search', knowledgeItems, { tenantId, embedding, limit });
    return res.items.map((i) => ({ id: i.chunkId ?? i.id ?? '', title: i.title ?? null, content: i.content, similarity: i.similarity }));
  }

  async searchExamples(tenantId: string, embedding: number[], limit: number): Promise<ExampleHit[]> {
    return (await this.call('POST', '/brain/examples/search', exampleItems, { tenantId, embedding, limit })).items;
  }

  async upsertQualification(tenantId: string, opportunityId: string, field: string, value: string, confidence: number) {
    await this.call('PUT', `/opportunities/${opportunityId}/qualifications/${field}`, null, { tenantId, value, confidence });
  }

  async updateScore(tenantId: string, opportunityId: string, score: number) {
    await this.call('PATCH', `/opportunities/${opportunityId}/score`, null, { tenantId, score });
  }

  async createHandoff(tenantId: string, input: HandoffRequest) {
    await this.call('POST', '/handoffs', null, { tenantId, ...input });
  }

  async sendReplies(tenantId: string, conversationId: string, input: { messages: string[]; dedupeKey: string; agentRunId?: string }) {
    try {
      return await this.call('POST', `/conversations/${conversationId}/replies`, replies, { tenantId, ...input });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) throw new ConversationNotWithAiError(err.message);
      if (err instanceof ApiError && err.status === 422) throw new LeadOptedOutError(err.message);
      throw err;
    }
  }

  recordAgentRun(run: AgentRunRecord): Promise<{ id: string }> {
    return this.call('POST', '/agent-runs', created, run);
  }

  async upsertMemories(tenantId: string, contactId: string, memories: MemoryFact[]) {
    await this.call('PUT', `/contacts/${contactId}/memories`, null, { tenantId, memories });
  }

  async updateSummary(tenantId: string, conversationId: string, summary: string, summarizedUntilMessageId: string) {
    await this.call('PATCH', `/conversations/${conversationId}/summary`, null, { tenantId, summary, summarizedUntilMessageId });
  }

  getAgentSettings(tenantId: string): Promise<unknown> {
    return this.call('GET', `/tenants/${tenantId}/agent-settings`, z.unknown());
  }

  getOnboardingSubmission(tenantId: string, submissionId: string) {
    return this.call('GET', `/onboarding/submissions/${submissionId}?${this.q(tenantId)}`, onboardingSubmissionSchema);
  }

  applyOnboarding(tenantId: string, submissionId: string, input: OnboardingApply): Promise<{ agentProfileVersion: number }> {
    return this.call('POST', `/onboarding/submissions/${submissionId}/apply`, z.object({ agentProfileVersion: z.number().int() }), {
      tenantId,
      ...input,
    });
  }

  listLearningTenants(): Promise<LearningTenant[]> {
    return this.call('GET', '/learning/tenants', z.object({ items: z.array(learningTenantSchema) })).then((r) => r.items);
  }

  getLearningConversations(tenantId: string, day: string): Promise<LearningDay> {
    return this.call('GET', `/learning/conversations?${this.q(tenantId)}&day=${day}`, learningDaySchema);
  }

  similarBrainEntries(tenantId: string, embedding: number[], types: BrainEntryType[]): Promise<SimilarEntry[]> {
    const item = z.object({ id: z.string(), type: z.enum(BRAIN_ENTRY_TYPES), status: z.string(), similarity: z.number(), evidence: z.unknown() });
    return this.call('POST', '/brain/entries/similar', z.object({ items: z.array(item) }), { tenantId, embedding, types, limit: 5 }).then((r) =>
      r.items.map((i) => ({ ...i, evidence: i.evidence ?? null })),
    );
  }

  createBrainEntry(tenantId: string, input: Parameters<LearningApi['createBrainEntry']>[1]): Promise<{ id: string }> {
    return this.call('POST', '/brain/entries', z.object({ id: z.string() }), { tenantId, ...input });
  }

  addBrainEntryEvidence(tenantId: string, entryId: string, input: Parameters<LearningApi['addBrainEntryEvidence']>[2]) {
    return this.call('POST', `/brain/entries/${entryId}/evidence`, z.object({ evidenceCount: z.number(), status: z.string() }), { tenantId, ...input });
  }

  getStyleProfile(tenantId: string): Promise<{ active: StoredStyle | null; proposed: StoredStyle | null }> {
    const style = z
      .object({
        id: z.string(),
        version: z.number().int(),
        summary: z.string(),
        examples: z.array(z.object({ lead: z.string(), reply: z.string() })).default([]),
      })
      .nullable();
    return this.call('GET', `/brain/style-profile?${this.q(tenantId)}`, z.object({ active: style.default(null), proposed: style.default(null) }));
  }

  saveStyleProfile(tenantId: string, input: Parameters<StyleApi['saveStyleProfile']>[1]) {
    return this.call('POST', '/brain/style-profile', z.object({ id: z.string(), version: z.number().int(), status: z.string() }), { tenantId, ...input });
  }

  async transcribeMessage(tenantId: string, messageId: string): Promise<string | null> {
    const res = await this.call('POST', `/messages/${messageId}/transcribe`, z.object({ transcription: z.string().nullable() }), { tenantId });
    return res.transcription;
  }

  // --- calendar (internal agenda + Google token) ---
  async calendarBusy(tenantId: string, from: Date, to: Date): Promise<Interval[]> {
    const res = await this.call(
      'GET',
      `/calendar/busy?${this.q(tenantId)}&from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`,
      z.object({ items: z.array(z.object({ start: z.string(), end: z.string() })) }),
    );
    return res.items.map((b) => ({ start: new Date(b.start), end: new Date(b.end) }));
  }

  async createAppointment(
    tenantId: string,
    input: { contactId: string; opportunityId: string; start: string; durationMinutes: number; type: string; title: string; externalEventId?: string; source: 'ai' },
  ) {
    try {
      return await this.call('POST', '/appointments', created, { tenantId, ...input });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) throw new SlotTakenError(err.message);
      throw err;
    }
  }

  async updateAppointment(tenantId: string, id: string, input: { start?: string; status?: 'confirmed' | 'cancelled'; externalEventId?: string }) {
    try {
      return await this.call('PATCH', `/appointments/${id}`, z.object({ id: z.string(), start: z.string(), status: z.string() }), { tenantId, ...input });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) throw new SlotTakenError(err.message);
      throw err;
    }
  }

  async calendarToken(tenantId: string): Promise<{ accessToken: string; calendarId: string } | null> {
    try {
      return await this.call('GET', `/tenants/${tenantId}/calendar-token`, z.object({ accessToken: z.string(), calendarId: z.string() }));
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return null;
      throw err;
    }
  }

  // --- reminders and follow-ups ---
  async dueReminders(from: Date, to: Date): Promise<DueReminder[]> {
    const item = z.object({
      appointmentId: z.string(),
      tenantId: z.string(),
      conversationId: z.string(),
      start: z.string(),
      timezone: z.string(),
      kind: z.enum(['24h', '2h']),
      companyName: z.string().nullish(),
    });
    const res = await this.call(
      'GET',
      `/reminders/due?from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`,
      z.object({ items: z.array(item) }),
    );
    return res.items;
  }

  async sendReminder(tenantId: string, conversationId: string, input: { messages: string[]; dedupeKey: string }) {
    return this.call('POST', `/conversations/${conversationId}/replies`, replies, { tenantId, kind: 'reminder', ...input });
  }

  async followupContext(tenantId: string, conversationId: string): Promise<FollowupContext> {
    return this.call(
      'GET',
      `/followups/context?${this.q(tenantId)}&conversationId=${encodeURIComponent(conversationId)}`,
      z.object({
        optedOut: z.boolean(),
        followupsPaused: z.boolean(),
        conversationStatus: z.enum(['ai', 'human', 'closed']),
        leadInboundCount: z.number().int(),
        otherFollowupTimes: z.array(z.string()),
        stage: z.string(),
        timezone: z.string(),
        lastMessage: z.object({ id: z.string(), direction: z.enum(['inbound', 'outbound']), createdAt: z.string() }).nullable(),
        upcomingAppointment: z.boolean(),
      }),
    ) as Promise<FollowupContext>;
  }

  async createFollowup(
    tenantId: string,
    input: { conversationId: string; opportunityId: string; attemptNumber: 1 | 2; dueAt: string; text: string; dedupeKey: string; reason: FollowupReason },
  ) {
    try {
      return await this.call('POST', '/followups', z.object({ id: z.string(), messageId: z.string().nullish() }), { tenantId, ...input });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === 'FOLLOWUP_REFUSED') {
        const b = err.body as { reason?: unknown; details?: { reason?: unknown } } | undefined;
        const reason = b?.reason ?? b?.details?.reason;
        throw new FollowupRefusedError(typeof reason === 'string' ? reason : 'refused');
      }
      throw err;
    }
  }
}

export const learningTenantSchema = z.object({ tenantId: z.string(), timezone: z.string(), learning: z.unknown() });
export type LearningTenant = z.infer<typeof learningTenantSchema>;
