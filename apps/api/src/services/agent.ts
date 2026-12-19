/**
 * What the agent-worker needs from the API (docs/agent-brain.md sections 4–5): the context of a
 * turn, recording runs, the rolling summary and queueing the AI's replies. The worker has no
 * database access; every call is scoped by the tenant it passes.
 */
import {
  agentRuns,
  and,
  attributions,
  contacts,
  conversations,
  count,
  desc,
  eq,
  gt,
  messages,
  opportunities,
  qualifications,
  sql,
  tenants,
  type Message,
  type ToolCallRecord,
} from '@crm/db';
import {
  TERMINAL_STAGES,
  agentProfileSchema,
  type AgentRunStatus,
  type ReviewerVerdict,
} from '@crm/shared';
import { AppError, conflict, notFound } from '../errors.js';
import { addOutboxEvent } from '../lib/outbox.js';
import { PG, pgErrorCode } from '../lib/pg-errors.js';
import { assertTenantActive, gatewaySendEvent } from './conversations.js';
import { brainVersionFor, profileFor, listMemories, playbookOf } from './brain.js';
import type { ServiceCtx } from './context.js';
import { getConversation } from './conversations.js';
import { activeStyleForContext } from './style.js';

/** Conversation limit of AI turns (section 7.1); at the limit the worker must hand off. */
export const MAX_AI_TURNS = 40;
const HISTORY_LIMIT = 20;

// ---------------------------------------------------------------------------
// context
// ---------------------------------------------------------------------------
/** Weekday (0 = Sunday) and HH:MM of `at` in `timeZone`. */
export function localClock(at: Date, timeZone: string): { weekday: number; hhmm: string } {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'));
  return { weekday, hhmm: `${get('hour')}:${get('minute')}` };
}

export function isOutsideHours(at: Date, timeZone: string, hours: { start: string; end: string; weekdays: number[] } | undefined): boolean | null {
  if (!hours) return null;
  const { weekday, hhmm } = localClock(at, timeZone);
  return !hours.weekdays.includes(weekday) || hhmm < hours.start || hhmm >= hours.end;
}

const contextMessage = (m: Message) => ({
  id: m.id,
  direction: m.direction,
  author: m.author,
  type: m.type,
  text: m.text,
  mediaUrl: m.mediaUrl,
  transcription: m.transcription,
  waMessageId: m.waMessageId,
  createdAt: m.createdAt,
});

export async function getConversationContext(ctx: ServiceCtx, tenantId: string, conversationId: string, now = new Date()) {
  const conv = await getConversation(ctx, tenantId, conversationId);
  const [[tenant], profileRow, brain, [contact]] = await Promise.all([
    ctx.db
      .select({ id: tenants.id, timezone: tenants.timezone, handoffThreshold: tenants.handoffThreshold, agentConfig: tenants.agentConfig, aiEnabled: tenants.aiEnabled })
      .from(tenants)
      .where(eq(tenants.id, tenantId)),
    profileFor(ctx.db, tenantId, conversationId),
    brainVersionFor(ctx.db, tenantId, conversationId),
    ctx.db.select().from(contacts).where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, conv.contactId))),
  ]);
  if (!tenant || !contact) throw notFound('Conversa');

  // The open opportunity of the contact (the latest one if all are closed).
  const [opp] = await ctx.db
    .select()
    .from(opportunities)
    .where(and(eq(opportunities.tenantId, tenantId), eq(opportunities.contactId, contact.id)))
    .orderBy(sql`${opportunities.stage} in (${sql.join(TERMINAL_STAGES.map((s) => sql`${s}`), sql`, `)})`, desc(opportunities.createdAt))
    .limit(1);

  // History: what comes after the summary cursor, last HISTORY_LIMIT, chronological.
  let after: Date | undefined;
  if (conv.summarizedUntilMessageId) {
    const [cursor] = await ctx.db
      .select({ createdAt: messages.createdAt })
      .from(messages)
      .where(and(eq(messages.tenantId, tenantId), eq(messages.id, conv.summarizedUntilMessageId)));
    after = cursor?.createdAt;
  }
  const msgConds = [eq(messages.tenantId, tenantId), eq(messages.conversationId, conversationId)];
  if (after) msgConds.push(gt(messages.createdAt, after));
  const [recent, [unsummarized], inbound, [outbound], memories, playbook, oppExtras] = await Promise.all([
    ctx.db.select().from(messages).where(and(...msgConds)).orderBy(desc(messages.createdAt), desc(messages.id)).limit(HISTORY_LIMIT),
    ctx.db.select({ n: count() }).from(messages).where(and(...msgConds)),
    ctx.db
      .select({ id: messages.id, createdAt: messages.createdAt })
      .from(messages)
      .where(and(eq(messages.tenantId, tenantId), eq(messages.conversationId, conversationId), eq(messages.direction, 'inbound')))
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(2),
    ctx.db
      .select({ n: count() })
      .from(messages)
      .where(and(eq(messages.tenantId, tenantId), eq(messages.conversationId, conversationId), eq(messages.direction, 'outbound'))),
    listMemories(ctx.db, tenantId, contact.id),
    brain ? playbookOf(ctx.db, tenantId, brain.version) : Promise.resolve([]),
    opp
      ? Promise.all([
          ctx.db.select().from(attributions).where(and(eq(attributions.tenantId, tenantId), eq(attributions.opportunityId, opp.id))),
          ctx.db.select().from(qualifications).where(and(eq(qualifications.tenantId, tenantId), eq(qualifications.opportunityId, opp.id))),
        ])
      : Promise.resolve(null),
  ]);

  const profile = profileRow ? agentProfileSchema.safeParse(profileRow.profile) : null;
  const criteria = profile?.success ? profile.data.qualificationCriteria : [];
  const quals = oppExtras?.[1] ?? [];
  const filled = new Set(quals.map((q) => q.field));
  const [latest, previous] = inbound;

  const attribution = oppExtras?.[0][0];
  // Shape validated by the agent-worker (packages/agent-core/src/ports.ts, conversationContextSchema).
  return {
    tenant: {
      id: tenant.id,
      timezone: tenant.timezone,
      handoffThreshold: tenant.handoffThreshold,
      promptRolloutPercent: tenant.agentConfig.promptRolloutPercent ?? 10,
      profile: profileRow?.profile ?? null,
      profileVersion: profileRow?.version ?? null,
      agentConfig: tenant.agentConfig,
      aiEnabled: tenant.aiEnabled,
    },
    brain: { version: brain?.version ?? null, status: brain?.status ?? null, playbook: playbook.map((p) => ({ id: p.id, title: p.title, content: p.content })) },
    /** Active attendant style (agent_style_profiles), or null. */
    style: await activeStyleForContext(ctx.db, tenantId),
    contact: {
      id: contact.id,
      name: contact.name,
      city: contact.city,
      tags: contact.tags,
      optedOut: contact.optedOut,
      consentContact: contact.consentContact,
      memories: memories.map((m) => ({ key: m.key, value: m.value, confidence: m.confidence, source: m.source })),
    },
    opportunity: opp
      ? {
          id: opp.id,
          stage: opp.stage,
          score: opp.score,
          ownerType: opp.ownerType,
          attribution: attribution
            ? {
                source: attribution.source,
                campaign: attribution.utmCampaign ?? attribution.campaignId,
                adHeadline: attribution.headline,
                adBody: attribution.body,
                formId: attribution.formId,
                ctwaClid: attribution.ctwaClid,
              }
            : null,
          qualifications: quals.map((q) => ({ field: q.field, value: q.value, confidence: q.confidence })),
          missingFields: criteria.filter((c) => c.required && !filled.has(c.field)).map((c) => c.field),
        }
      : null,
    conversation: {
      id: conv.id,
      instanceId: conv.instanceId,
      status: conv.status,
      summary: conv.summary,
      summarizedUntilMessageId: conv.summarizedUntilMessageId,
      aiTurns: conv.aiTurnCount,
      maxAiTurns: MAX_AI_TURNS,
      unsummarizedCount: unsummarized?.n ?? 0,
      lastInboundAt: conv.lastInboundAt,
    },
    messages: recent.reverse().map(contextMessage),
    latestInboundMessageId: latest?.id ?? null,
    signals: {
      firstMessage: (outbound?.n ?? 0) === 0,
      daysSinceLastInbound: latest && previous ? Math.floor((latest.createdAt.getTime() - previous.createdAt.getTime()) / 86_400_000) : null,
      outsideBusinessHours: isOutsideHours(now, tenant.timezone, profile?.success ? profile.data.businessHours : undefined),
      now: now.toISOString(),
    },
  };
}

// ---------------------------------------------------------------------------
// agent runs
// ---------------------------------------------------------------------------
export interface AgentRunInput {
  conversationId: string;
  opportunityId?: string | undefined;
  triggerMessageId?: string | undefined;
  status: AgentRunStatus;
  model?: string | undefined;
  promptVersion: string;
  brainVersion?: number | null | undefined;
  agentProfileVersion?: number | null | undefined;
  toolCalls: ToolCallRecord[];
  output?: string | undefined;
  thinking?: string | undefined;
  reviewerVerdict?: ReviewerVerdict | undefined;
  reviewerReason?: string | undefined;
  attempts: number;
  error?: string | undefined;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  latencyMs?: number | undefined;
}

export async function recordAgentRun(ctx: ServiceCtx, tenantId: string, input: AgentRunInput): Promise<{ id: string }> {
  await getConversation(ctx, tenantId, input.conversationId);
  const [row] = await ctx.db
    .insert(agentRuns)
    .values({
      tenantId,
      conversationId: input.conversationId,
      opportunityId: input.opportunityId ?? null,
      triggerMessageId: input.triggerMessageId ?? null,
      status: input.status,
      model: input.model ?? null,
      promptVersion: input.promptVersion,
      brainVersion: input.brainVersion ?? null,
      agentProfileVersion: input.agentProfileVersion ?? null,
      toolCalls: input.toolCalls,
      output: input.output ?? null,
      thinking: input.thinking ?? null,
      reviewerVerdict: input.reviewerVerdict ?? null,
      reviewerNotes: input.reviewerReason ?? null,
      attempts: input.attempts,
      error: input.error ?? null,
      tokensIn: input.inputTokens,
      tokensOut: input.outputTokens,
      cacheReadTokens: input.cacheReadTokens,
      cacheWriteTokens: input.cacheWriteTokens,
      costUsd: input.costUsd,
      latencyMs: input.latencyMs ?? null,
    })
    .returning({ id: agentRuns.id })
    .catch(rethrowFk('opportunityId, triggerMessageId (mensagem desta conversa), brainVersion ou agentProfileVersion inexistente'));
  if (!row) throw new AppError('INTERNAL_ERROR', 'agent run insert failed');
  return row;
}

const rethrowFk = (what: string) => (err: unknown): never => {
  if (pgErrorCode(err) === PG.foreignKeyViolation) throw new AppError('UNPROCESSABLE', `Referência inválida: ${what}`);
  if (pgErrorCode(err) === PG.checkViolation) throw new AppError('VALIDATION_ERROR', 'Valores fora do permitido');
  throw err;
};

// ---------------------------------------------------------------------------
// summary
// ---------------------------------------------------------------------------
export async function updateSummary(ctx: ServiceCtx, tenantId: string, conversationId: string, input: { summary: string; summarizedUntilMessageId: string }) {
  await getConversation(ctx, tenantId, conversationId);
  const [row] = await ctx.db
    .update(conversations)
    .set({ summary: input.summary, summarizedUntilMessageId: input.summarizedUntilMessageId, updatedAt: sql`now()` })
    .where(and(eq(conversations.tenantId, tenantId), eq(conversations.id, conversationId)))
    .returning()
    .catch(rethrowFk('summarizedUntilMessageId precisa ser mensagem desta conversa'));
  if (!row) throw notFound('Conversa');
  return row;
}

// ---------------------------------------------------------------------------
// replies
// ---------------------------------------------------------------------------
export interface ReplyInput {
  messages: string[];
  /** Idempotency of the whole turn, e.g. `<agentRunId>:<attempt>`. */
  dedupeKey: string;
  agentRunId?: string | undefined;
  /** Inbound message being answered (our id); the gateway gets its WhatsApp id. */
  triggerMessageId?: string | undefined;
  /** followup: the gateway applies the follow-up rules (consent, pause_followups). Default reply. */
  kind?: 'reply' | 'followup' | undefined;
}

/**
 * Stores the AI's bubbles (1–3) as queued outbound messages and their gateway jobs (outbox),
 * counting one AI turn. Same dedupeKey again → the same messages, nothing new.
 */
export async function enqueueReplies(ctx: ServiceCtx, tenantId: string, conversationId: string, input: ReplyInput) {
  await assertTenantActive(ctx.db, tenantId);
  const result = await ctx.db.transaction(async (tx) => {
    const [row] = await tx
      .select({ conversation: conversations, contact: contacts })
      .from(conversations)
      .innerJoin(contacts, and(eq(contacts.tenantId, conversations.tenantId), eq(contacts.id, conversations.contactId)))
      .where(and(eq(conversations.tenantId, tenantId), eq(conversations.id, conversationId)))
      .for('update', { of: conversations });
    if (!row) throw notFound('Conversa');
    const { conversation, contact } = row;

    const existing = await tx
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.tenantId, tenantId),
          eq(messages.conversationId, conversationId),
          eq(messages.author, 'ai'),
          sql`${messages.raw}->>'dedupeKey' = ${input.dedupeKey}`,
        ),
      )
      .orderBy(messages.createdAt, sql`(${messages.raw}->>'part')::int`);
    if (existing.length > 0) return { messageIds: existing.map((m) => m.id), created: false as const };

    if (conversation.status !== 'ai') throw conflict('Conversa não está com a IA', { status: conversation.status });
    const [t] = await tx.select({ on: tenants.aiEnabled }).from(tenants).where(eq(tenants.id, tenantId));
    if (!t?.on) throw conflict('A IA deste tenant está desligada');
    if (contact.optedOut) throw new AppError('UNPROCESSABLE', 'Contato pediu para não receber mensagens (opt-out)');
    const { instanceId } = conversation;
    if (!instanceId) throw new AppError('UNPROCESSABLE', 'Conversa sem número de WhatsApp vinculado');
    if (conversation.aiTurnCount >= MAX_AI_TURNS) throw conflict(`Limite de ${MAX_AI_TURNS} turnos da IA atingido: faça o handoff`, { aiTurnCount: conversation.aiTurnCount });

    let replyTo: string | undefined;
    if (input.triggerMessageId) {
      const [t] = await tx
        .select({ wa: messages.waMessageId })
        .from(messages)
        .where(and(eq(messages.tenantId, tenantId), eq(messages.conversationId, conversationId), eq(messages.id, input.triggerMessageId)));
      if (!t) throw new AppError('UNPROCESSABLE', 'triggerMessageId não é mensagem desta conversa', { field: 'triggerMessageId' });
      replyTo = t.wa ?? undefined;
    }

    const base = Date.now();
    const created: Message[] = [];
    const outboxIds: (string | null)[] = [];
    for (const [part, text] of input.messages.entries()) {
      const [message] = await tx
        .insert(messages)
        .values({
          tenantId,
          conversationId,
          direction: 'outbound',
          author: 'ai',
          type: 'text',
          text,
          deliveryStatus: 'queued',
          raw: { dedupeKey: input.dedupeKey, part, ...(input.agentRunId ? { agentRunId: input.agentRunId } : {}) },
          // keeps bubble order stable (now() is the same for the whole transaction)
          createdAt: new Date(base + part),
        })
        .returning();
      if (!message) throw new AppError('INTERNAL_ERROR', 'message insert failed');
      outboxIds.push(
        await addOutboxEvent(
          tx,
          gatewaySendEvent({ tenantId, instanceId, contact, conversation, text, kind: input.kind ?? 'reply', crmMessageId: message.id, replyToMessageId: replyTo }),
        ),
      );
      created.push(message);
    }
    const [updated] = await tx
      .update(conversations)
      .set({ aiTurnCount: sql`${conversations.aiTurnCount} + 1`, lastOutboundAt: sql`now()`, updatedAt: sql`now()` })
      .where(and(eq(conversations.tenantId, tenantId), eq(conversations.id, conversationId)))
      .returning();
    return { messageIds: created.map((m) => m.id), created: true as const, rows: created, outboxIds, conversation: updated };
  });

  if (result.created) {
    await ctx.outbox.flush(result.outboxIds);
    for (const m of result.rows) ctx.realtime.emitToTenant(tenantId, 'message.created', m);
    if (result.conversation) ctx.realtime.emitToTenant(tenantId, 'conversation.updated', result.conversation);
  }
  return { messageIds: result.messageIds, created: result.created };
}
