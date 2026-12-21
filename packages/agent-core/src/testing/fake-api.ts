/** In-memory `AgentApi` for tests: records every call, mimics the /internal semantics (409, dedupe). */
import {
  ConversationNotWithAiError,
  conversationContextSchema,
  type AgentApi,
  type AgentRunRecord,
  type ContextMessage,
  type ConversationContext,
  type TurnContext,
  type ExampleHit,
  type HandoffRequest,
  type KnowledgeHit,
  type MemoryFact,
  type OnboardingApply,
  type OnboardingSubmission,
} from '../ports.js';

export const IDS = {
  tenant: '11111111-1111-4111-8111-111111111111',
  contact: '22222222-2222-4222-8222-222222222222',
  opportunity: '33333333-3333-4333-8333-333333333333',
  conversation: '44444444-4444-4444-8444-444444444444',
  instance: '55555555-5555-4555-8555-555555555555',
} as const;

export function msg(
  id: string,
  direction: 'inbound' | 'outbound',
  text: string,
  extra: Partial<ContextMessage> = {},
): ContextMessage {
  return {
    id,
    direction,
    author: direction === 'inbound' ? 'lead' : 'ai',
    type: 'text',
    text,
    mediaUrl: null,
    waMessageId: direction === 'inbound' ? `wa_${id}` : null,
    createdAt: '2026-12-18T12:00:00.000Z',
    ...extra,
  };
}

export function makeContext(overrides: {
  messages?: ContextMessage[];
  conversation?: Partial<ConversationContext['conversation']>;
  opportunity?: Partial<TurnContext['opportunity']>;
  contact?: Partial<ConversationContext['contact']>;
  tenant?: Partial<ConversationContext['tenant']>;
  brain?: Partial<ConversationContext['brain']>;
  signals?: Partial<ConversationContext['signals']>;
  latestInboundMessageId?: string | null;
} = {}): TurnContext {
  const messages = overrides.messages ?? [msg('m1', 'inbound', 'Oi, vi o anúncio de vocês. Quanto custa?')];
  const lastInbound = [...messages].reverse().find((m) => m.direction === 'inbound');
  return conversationContextSchema.parse({
    tenant: {
      id: IDS.tenant,
      timezone: 'America/Sao_Paulo',
      handoffThreshold: 70,
      promptRolloutPercent: 10,
      profile: {
        companyName: 'Clínica Sorriso',
        offer: 'Clareamento e implantes dentários',
        persona: { name: 'Ana', tone: 'próxima e objetiva' },
      },
      profileVersion: 1,
      ...overrides.tenant,
    },
    brain: { version: 1, playbook: [], ...overrides.brain },
    contact: { id: IDS.contact, name: 'Maria', memories: [], ...overrides.contact },
    opportunity: {
      id: IDS.opportunity,
      stage: 'NEW',
      score: 0,
      attribution: { source: 'meta', adHeadline: 'Clareamento em 1 sessão' },
      qualifications: [],
      missingFields: [],
      ...overrides.opportunity,
    },
    conversation: {
      id: IDS.conversation,
      instanceId: IDS.instance,
      status: 'ai',
      summary: null,
      summarizedUntilMessageId: null,
      aiTurns: 0,
      unsummarizedCount: messages.length,
      ...overrides.conversation,
    },
    messages,
    latestInboundMessageId: overrides.latestInboundMessageId === undefined ? (lastInbound?.id ?? null) : overrides.latestInboundMessageId,
    signals: { firstMessage: true, ...overrides.signals },
  }) as TurnContext;
}

export class FakeAgentApi implements AgentApi {
  context: ConversationContext;
  knowledge: KnowledgeHit[] = [];
  examples: ExampleHit[] = [];
  allMessages: ContextMessage[] | null = null;
  readonly sent: { conversationId: string; messages: string[]; dedupeKey: string }[] = [];
  readonly handoffs: HandoffRequest[] = [];
  readonly runs: AgentRunRecord[] = [];
  readonly qualifications: { field: string; value: string; confidence: number }[] = [];
  readonly scores: number[] = [];
  readonly memories: MemoryFact[] = [];
  readonly summaries: { summary: string; untilId: string }[] = [];
  readonly knowledgeQueries: number[][] = [];
  private readonly dedupe = new Map<string, string[]>();

  constructor(context: ConversationContext = makeContext()) {
    this.context = context;
  }

  async getContext() {
    return this.context;
  }
  async listMessages(_t: string, _c: string, limit: number) {
    return (this.allMessages ?? this.context.messages).slice(-limit);
  }
  async searchKnowledge(_t: string, embedding: number[], limit: number) {
    this.knowledgeQueries.push(embedding);
    return this.knowledge.slice(0, limit);
  }
  async searchExamples(_t: string, _e: number[], limit: number) {
    return this.examples.slice(0, limit);
  }
  async upsertQualification(_t: string, _o: string, field: string, value: string, confidence: number) {
    this.qualifications.push({ field, value, confidence });
  }
  async updateScore(_t: string, _o: string, score: number) {
    this.scores.push(score);
  }
  async createHandoff(_t: string, input: HandoffRequest) {
    this.handoffs.push(input);
    this.context = { ...this.context, conversation: { ...this.context.conversation, status: 'human' } };
  }
  async sendReplies(_t: string, conversationId: string, input: { messages: string[]; dedupeKey: string }) {
    const prev = this.dedupe.get(input.dedupeKey);
    if (prev) return { messageIds: prev, created: false };
    if (this.context.conversation.status !== 'ai') throw new ConversationNotWithAiError();
    const ids = input.messages.map((_, i) => `out_${this.sent.length}_${i}`);
    this.dedupe.set(input.dedupeKey, ids);
    this.sent.push({ conversationId, ...input });
    return { messageIds: ids, created: true };
  }
  async recordAgentRun(run: AgentRunRecord) {
    this.runs.push(run);
    return { id: `run_${this.runs.length}` };
  }
  async upsertMemories(_t: string, _c: string, memories: MemoryFact[]) {
    this.memories.push(...memories);
  }
  async updateSummary(_t: string, _c: string, summary: string, untilId: string) {
    this.summaries.push({ summary, untilId });
  }

  /** messageId -> transcription returned by transcribeMessage. */
  transcriptions = new Map<string, string | null>();
  readonly transcribed: string[] = [];
  async transcribeMessage(_t: string, messageId: string) {
    this.transcribed.push(messageId);
    return this.transcriptions.get(messageId) ?? null;
  }

  settings: unknown = { aiEnabled: true, anthropic: { keySource: 'platform' }, mcpServers: [] };
  submissions = new Map<string, OnboardingSubmission>();
  readonly applied: { submissionId: string; input: OnboardingApply }[] = [];
  async getAgentSettings() {
    return this.settings;
  }
  async getOnboardingSubmission(_t: string, id: string) {
    const s = this.submissions.get(id);
    if (!s) throw new Error(`submission ${id} not found`);
    return s;
  }
  async applyOnboarding(_t: string, submissionId: string, input: OnboardingApply) {
    this.applied.push({ submissionId, input });
    const s = this.submissions.get(submissionId);
    if (s) this.submissions.set(submissionId, { ...s, processedAt: '2026-12-19T00:00:00Z', agentProfileVersion: this.applied.length + 1 });
    return { agentProfileVersion: this.applied.length + 1 };
  }
}
