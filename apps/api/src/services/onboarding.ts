/**
 * Onboarding form (docs/onboarding-and-connectors.md 1): versioned definition from
 * `@crm/shared`, one autosaved draft per tenant, immutable submitted versions, the
 * AI switch (only after a submission; the DB trigger enforces it too) and the
 * agent-worker side: read a submission and apply what it produced.
 */
import {
  and,
  brainEntries,
  desc,
  eq,
  inArray,
  max,
  onboardingSubmissions,
  sql,
  tenants,
  type DbOrTx,
} from '@crm/db';
import {
  answeredSegment,
  EVENTS,
  getOnboardingForm,
  missingRequiredAnswers,
  ONBOARDING_FORM_VERSION,
  onboardingAnswersSchema,
  onboardingProgress,
  onboardingSubmittedJobId,
  QUEUES,
  type AgentProfile,
  type BusinessSegment,
  type OnboardingAnswers,
  type OnboardingSubmittedEvent,
} from '@crm/shared';
import { AppError, conflict, notFound } from '../errors.js';
import { addOutboxEvent } from '../lib/outbox.js';
import { PG, pgErrorCode } from '../lib/pg-errors.js';
import { logAccess, type AccessClient } from './access-logs.js';
import { cutBrainVersion, insertProfileVersion, lockTenant } from './brain.js';
import type { ServiceCtx } from './context.js';

type Submission = typeof onboardingSubmissions.$inferSelect;

const segmentOf = (answers: OnboardingAnswers | undefined): BusinessSegment => answeredSegment(answers) ?? 'generic';

function answersError(issues: { path: PropertyKey[]; message: string }[]): AppError {
  return new AppError(
    'VALIDATION_ERROR',
    'Respostas inválidas',
    issues.map((i) => ({ path: ['answers', ...i.path.map(String)].join('.'), message: i.message })),
  );
}

function validateDraft(answers: OnboardingAnswers) {
  const parsed = onboardingAnswersSchema(getOnboardingForm(segmentOf(answers)), 'draft').safeParse(answers);
  if (!parsed.success) throw answersError(parsed.error.issues);
}

export const submissionSummary = (s: Submission) => ({
  id: s.id,
  status: s.status,
  version: s.version,
  formVersion: s.formVersion,
  segment: s.segment,
  submittedBy: s.submittedBy,
  submittedAt: s.submittedAt,
  processedAt: s.processedAt,
  processingError: s.processingError,
  agentProfileVersion: s.agentProfileVersion,
  createdAt: s.createdAt,
  updatedAt: s.updatedAt,
});

export const submissionView = (s: Submission) => ({ ...submissionSummary(s), answers: s.answers });

async function draftOf(db: DbOrTx, tenantId: string, lock = false) {
  const q = db
    .select()
    .from(onboardingSubmissions)
    .where(and(eq(onboardingSubmissions.tenantId, tenantId), eq(onboardingSubmissions.status, 'draft')));
  const [row] = lock ? await q.for('update') : await q;
  return row;
}

async function latestSubmitted(db: DbOrTx, tenantId: string) {
  const [row] = await db
    .select()
    .from(onboardingSubmissions)
    .where(and(eq(onboardingSubmissions.tenantId, tenantId), eq(onboardingSubmissions.status, 'submitted')))
    .orderBy(desc(onboardingSubmissions.version))
    .limit(1);
  return row;
}

/** State for the wizard: draft (or the last submitted answers), progress and what is missing. */
export async function getOnboardingState(db: DbOrTx, tenantId: string) {
  const [draft, latest, [tenant]] = await Promise.all([
    draftOf(db, tenantId),
    latestSubmitted(db, tenantId),
    db.select({ aiEnabled: tenants.aiEnabled }).from(tenants).where(eq(tenants.id, tenantId)),
  ]);
  const answers = draft?.answers ?? latest?.answers;
  const def = getOnboardingForm(segmentOf(answers));
  return {
    formVersion: ONBOARDING_FORM_VERSION,
    segment: def.segment,
    draft: draft ? submissionView(draft) : null,
    latest: latest ? submissionView(latest) : null,
    progress: onboardingProgress(def, answers),
    missing: missingRequiredAnswers(def, answers),
    submitted: !!latest,
    aiEnabled: tenant?.aiEnabled ?? false,
  };
}

async function upsertDraft(tx: DbOrTx, tenantId: string, answers: OnboardingAnswers, userId: string): Promise<Submission> {
  validateDraft(answers);
  const values = { answers, segment: answeredSegment(answers) ?? null, formVersion: ONBOARDING_FORM_VERSION, updatedAt: sql`now()` };
  const cur = await draftOf(tx, tenantId, true);
  if (cur) {
    const [row] = await tx.update(onboardingSubmissions).set(values).where(eq(onboardingSubmissions.id, cur.id)).returning();
    if (!row) throw new AppError('INTERNAL_ERROR', 'draft update failed');
    return row;
  }
  const [row] = await tx
    .insert(onboardingSubmissions)
    .values({ tenantId, status: 'draft', createdBy: userId, ...values })
    .returning();
  if (!row) throw new AppError('INTERNAL_ERROR', 'draft insert failed');
  return row;
}

/** Autosave: replaces the tenant's draft answers (partial answers allowed, shapes checked). */
export async function saveDraft(ctx: ServiceCtx, tenantId: string, answers: OnboardingAnswers, client: AccessClient) {
  const run = () =>
    ctx.db.transaction(async (tx) => {
      await lockTenant(tx, tenantId);
      return upsertDraft(tx, tenantId, answers, client.userId);
    });
  try {
    return submissionView(await run());
  } catch (err) {
    // Two first autosaves at once: the partial unique index lets one win; retry as an update.
    if (pgErrorCode(err) === PG.uniqueViolation) return submissionView(await run());
    throw err;
  }
}

/**
 * Submits the draft (optionally replacing its answers first): checks required answers,
 * turns it into version n+1 and publishes `onboarding.submitted` in the same transaction.
 */
export async function submitOnboarding(ctx: ServiceCtx, tenantId: string, client: AccessClient, answers?: OnboardingAnswers) {
  const out = await ctx.db.transaction(async (tx) => {
    await lockTenant(tx, tenantId);
    const draft = answers ? await upsertDraft(tx, tenantId, answers, client.userId) : await draftOf(tx, tenantId, true);
    if (!draft) throw conflict('Nenhum rascunho para enviar: preencha o formulário');
    const segment = answeredSegment(draft.answers);
    if (!segment) throw new AppError('VALIDATION_ERROR', 'Escolha o segmento da empresa', [{ path: 'answers.company.segment', message: 'required' }]);
    const def = getOnboardingForm(segment);
    const missing = missingRequiredAnswers(def, draft.answers);
    if (missing.length) {
      throw new AppError('VALIDATION_ERROR', 'Faltam respostas obrigatórias', missing.map((m) => ({ path: `answers.${m}`, message: 'required' })));
    }
    const parsed = onboardingAnswersSchema(def, 'submit').safeParse(draft.answers);
    if (!parsed.success) throw answersError(parsed.error.issues);
    const [last] = await tx
      .select({ v: max(onboardingSubmissions.version) })
      .from(onboardingSubmissions)
      .where(eq(onboardingSubmissions.tenantId, tenantId));
    const version = (last?.v ?? 0) + 1;
    const [row] = await tx
      .update(onboardingSubmissions)
      .set({
        status: 'submitted',
        version,
        segment,
        formVersion: def.version,
        submittedBy: client.userId,
        submittedAt: sql`now()`,
        updatedAt: sql`now()`,
      })
      .where(eq(onboardingSubmissions.id, draft.id))
      .returning();
    if (!row) throw new AppError('INTERNAL_ERROR', 'submit failed');
    const event: OnboardingSubmittedEvent = {
      tenantId,
      occurredAt: new Date().toISOString(),
      type: EVENTS.onboardingSubmitted,
      submissionId: row.id,
      version,
    };
    const outboxId = await addOutboxEvent(tx, {
      tenantId,
      queue: QUEUES.onboarding,
      name: EVENTS.onboardingSubmitted,
      payload: event,
      jobId: onboardingSubmittedJobId(tenantId, row.id),
    });
    await logAccess(tx, tenantId, client, 'update', 'onboarding_submission', row.id);
    return { row, outboxId };
  });
  await ctx.outbox.flush([out.outboxId]);
  return submissionView(out.row);
}

export async function listSubmissions(db: DbOrTx, tenantId: string) {
  const rows = await db
    .select()
    .from(onboardingSubmissions)
    .where(and(eq(onboardingSubmissions.tenantId, tenantId), eq(onboardingSubmissions.status, 'submitted')))
    .orderBy(desc(onboardingSubmissions.version));
  return rows.map(submissionSummary);
}

export async function getSubmissionByVersion(db: DbOrTx, tenantId: string, version: number) {
  const [row] = await db
    .select()
    .from(onboardingSubmissions)
    .where(and(eq(onboardingSubmissions.tenantId, tenantId), eq(onboardingSubmissions.version, version)));
  if (!row) throw notFound('Envio do formulário');
  return submissionView(row);
}

// ---------------------------------------------------------------------------
// AI switch
// ---------------------------------------------------------------------------
/**
 * "Quando passar para o atendente" (besides the score): which situations make the AI hand off.
 * Stored in tenants.agent_config.handoffTriggers; missing keys = on.
 */
export const HANDOFF_TRIGGERS = ['lead_requested_human', 'out_of_policy_negotiation', 'complaint_or_sensitive', 'knowledge_gap'] as const;
export type HandoffTriggers = Record<(typeof HANDOFF_TRIGGERS)[number], boolean>;

export function handoffTriggersOf(agentConfig: unknown): HandoffTriggers {
  const saved = ((agentConfig ?? {}) as { handoffTriggers?: Partial<HandoffTriggers> }).handoffTriggers ?? {};
  return Object.fromEntries(HANDOFF_TRIGGERS.map((k) => [k, saved[k] !== false])) as HandoffTriggers;
}

/** AI provider of the tenant's agent (tenants.agent_config.aiProvider); null = env AI_PROVIDER. */
export const AI_PROVIDERS = ['openai', 'anthropic'] as const;
export type AiProvider = (typeof AI_PROVIDERS)[number];

export function aiProviderOf(agentConfig: unknown): AiProvider | null {
  const v = ((agentConfig ?? {}) as { aiProvider?: unknown }).aiProvider;
  return (AI_PROVIDERS as readonly unknown[]).includes(v) ? (v as AiProvider) : null;
}

export async function getAiSettings(db: DbOrTx, tenantId: string) {
  const [[tenant], latest] = await Promise.all([
    db
      .select({ aiEnabled: tenants.aiEnabled, handoffThreshold: tenants.handoffThreshold, agentConfig: tenants.agentConfig })
      .from(tenants)
      .where(eq(tenants.id, tenantId)),
    latestSubmitted(db, tenantId),
  ]);
  if (!tenant) throw notFound('Tenant');
  return {
    enabled: tenant.aiEnabled,
    handoffThreshold: tenant.handoffThreshold,
    handoffTriggers: handoffTriggersOf(tenant.agentConfig),
    aiProvider: aiProviderOf(tenant.agentConfig),
    onboardingSubmitted: !!latest,
    canEnable: !!latest,
  };
}

function agentConfigPatch(triggers: Partial<HandoffTriggers> | undefined, provider: AiProvider | null | undefined) {
  let expr = sql`${tenants.agentConfig}`;
  if (triggers) {
    expr = sql`jsonb_set(${expr}, '{handoffTriggers}', coalesce(${tenants.agentConfig}->'handoffTriggers', '{}'::jsonb) || ${JSON.stringify(triggers)}::jsonb)`;
  }
  if (provider === null) expr = sql`(${expr}) - 'aiProvider'`;
  else if (provider) expr = sql`jsonb_set(${expr}, '{aiProvider}', ${JSON.stringify(provider)}::jsonb)`;
  return expr;
}

const AI_NEEDS_FORM = 'Envie o formulário do cérebro antes de ligar a IA';

/** Turns the AI on/off. On requires a submitted onboarding form (409 otherwise). */
export async function setAiEnabled(
  ctx: ServiceCtx,
  tenantId: string,
  input: {
    enabled?: boolean | undefined;
    handoffThreshold?: number | undefined;
    handoffTriggers?: Partial<HandoffTriggers> | undefined;
    aiProvider?: AiProvider | null | undefined;
  },
  client: AccessClient,
) {
  const { enabled, handoffThreshold, handoffTriggers, aiProvider } = input;
  try {
    await ctx.db.transaction(async (tx) => {
      await lockTenant(tx, tenantId);
      if (enabled && !(await latestSubmitted(tx, tenantId))) throw conflict(AI_NEEDS_FORM);
      await tx
        .update(tenants)
        .set({
          ...(enabled !== undefined ? { aiEnabled: enabled } : {}),
          ...(handoffThreshold !== undefined ? { handoffThreshold } : {}),
          ...(handoffTriggers || aiProvider !== undefined
            ? { agentConfig: agentConfigPatch(handoffTriggers, aiProvider) }
            : {}),
          updatedAt: sql`now()`,
        })
        .where(eq(tenants.id, tenantId));
      await logAccess(tx, tenantId, client, 'update', 'onboarding_submission', null);
    });
  } catch (err) {
    if (pgErrorCode(err) === PG.checkViolation) throw conflict(AI_NEEDS_FORM);
    throw err;
  }
  return getAiSettings(ctx.db, tenantId);
}

// ---------------------------------------------------------------------------
// agent-worker: read and apply a submission
// ---------------------------------------------------------------------------
export async function getSubmissionForWorker(db: DbOrTx, tenantId: string, id: string) {
  const [row] = await db
    .select()
    .from(onboardingSubmissions)
    .where(and(eq(onboardingSubmissions.tenantId, tenantId), eq(onboardingSubmissions.id, id)));
  if (!row || row.status !== 'submitted') throw notFound('Envio do formulário');
  return {
    id: row.id,
    tenantId: row.tenantId,
    version: row.version as number,
    formVersion: row.formVersion,
    segment: row.segment as BusinessSegment,
    answers: row.answers,
    submittedBy: row.submittedBy as string,
    submittedAt: row.submittedAt as Date,
    processedAt: row.processedAt,
    agentProfileVersion: row.agentProfileVersion,
  };
}

export interface ApplyEntry {
  title: string;
  content: string;
  embedding: number[];
}

export interface ApplySubmissionInput {
  profile: AgentProfile;
  handoffThreshold?: number | undefined;
  timezone?: string | undefined;
  facts: ApplyEntry[];
  playbook: ApplyEntry[];
}

/**
 * In one transaction: profile version n+1 (active), tenant settings, retires the
 * approved manual entries from earlier submissions, inserts the new ones approved
 * by the person who submitted, cuts an active brain version and marks the
 * submission processed. Idempotent: a processed submission returns its version.
 */
export async function applySubmission(ctx: ServiceCtx, tenantId: string, id: string, input: ApplySubmissionInput) {
  return ctx.db.transaction(async (tx) => {
    await lockTenant(tx, tenantId);
    const [sub] = await tx
      .select()
      .from(onboardingSubmissions)
      .where(and(eq(onboardingSubmissions.tenantId, tenantId), eq(onboardingSubmissions.id, id)))
      .for('update');
    if (!sub || sub.status !== 'submitted') throw notFound('Envio do formulário');
    if (sub.processedAt && sub.agentProfileVersion !== null) return { agentProfileVersion: sub.agentProfileVersion, created: false };
    const [newer] = await tx
      .select({ v: max(onboardingSubmissions.version) })
      .from(onboardingSubmissions)
      .where(and(eq(onboardingSubmissions.tenantId, tenantId), eq(onboardingSubmissions.status, 'submitted')));
    if ((newer?.v ?? 0) > (sub.version ?? 0)) throw conflict('Há um envio mais recente do formulário; este não é mais aplicado');

    const userId = sub.submittedBy;
    const label = `onboarding v${sub.version}`;
    const profile = await insertProfileVersion(tx, tenantId, userId, input.profile, label);
    if (input.handoffThreshold !== undefined || input.timezone !== undefined) {
      await tx
        .update(tenants)
        .set({
          ...(input.handoffThreshold !== undefined ? { handoffThreshold: input.handoffThreshold } : {}),
          ...(input.timezone !== undefined ? { timezone: input.timezone } : {}),
          updatedAt: sql`now()`,
        })
        .where(eq(tenants.id, tenantId));
    }
    await tx
      .update(brainEntries)
      .set({ status: 'retired', retiredAt: sql`now()`, retiredReason: `replaced by ${label}`, updatedAt: sql`now()` })
      .where(
        and(
          eq(brainEntries.tenantId, tenantId),
          eq(brainEntries.source, 'manual'),
          eq(brainEntries.status, 'approved'),
          sql`${brainEntries.evidence} ? 'onboardingSubmissionId'`,
          sql`${brainEntries.evidence}->>'onboardingSubmissionId' <> ${id}`,
        ),
      );
    const evidence = { conversationIds: [], counts: {}, metrics: {}, notes: label, onboardingSubmissionId: id };
    const rows = [
      ...input.facts.map((e) => ({ ...e, type: 'fact' as const })),
      ...input.playbook.map((e) => ({ ...e, type: 'playbook' as const })),
    ];
    let inserted: { id: string }[] = [];
    if (rows.length) {
      inserted = await tx
        .insert(brainEntries)
        .values(
          rows.map((e) => ({
            tenantId,
            type: e.type,
            status: 'approved' as const,
            source: 'manual' as const,
            title: e.title,
            content: e.content,
            embedding: e.embedding,
            evidence,
            approvedBy: userId,
            approvedAt: sql`now()`,
          })),
        )
        .returning({ id: brainEntries.id });
    }
    const v = await cutBrainVersion(tx, tenantId, userId, label, { activate: true });
    if (inserted.length) {
      await tx
        .update(brainEntries)
        .set({ brainVersion: v.version })
        .where(and(eq(brainEntries.tenantId, tenantId), inArray(brainEntries.id, inserted.map((r) => r.id))));
    }
    await tx
      .update(onboardingSubmissions)
      .set({ processedAt: sql`now()`, processingError: null, agentProfileVersion: profile.version, updatedAt: sql`now()` })
      .where(eq(onboardingSubmissions.id, id));
    return { agentProfileVersion: profile.version, brainVersion: v.version, created: true };
  });
}
