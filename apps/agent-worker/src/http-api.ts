/**
 * `AgentApi` over the API's /internal routes (Bearer INTERNAL_API_TOKEN, tenant-scoped).
 * The worker never touches the database or Baileys: sending is POST .../replies, which records the
 * messages and enqueues them on outbound-<instanceId> through the outbox.
 */
import {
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
} from '@crm/agent-core';
import { z } from 'zod';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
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

export class HttpAgentApi implements AgentApi {
  constructor(
    private readonly opts: { baseUrl: string; token: string; fetch?: FetchLike; timeoutMs?: number },
  ) {}

  private async call<T>(method: string, path: string, schema: z.ZodType<T> | null, body?: unknown): Promise<T> {
    const doFetch = this.opts.fetch ?? fetch;
    const res = await doFetch(`${this.opts.baseUrl.replace(/\/$/, '')}/internal${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.opts.token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 15_000),
    });
    const text = await res.text();
    const json: unknown = text ? JSON.parse(text) : undefined;
    if (!res.ok) {
      const err = (json as { error?: { code?: string; message?: string } } | undefined)?.error;
      throw new ApiError(res.status, err?.code, `${method} ${path} -> ${res.status} ${err?.code ?? ''} ${err?.message ?? ''}`.trim());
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
}
