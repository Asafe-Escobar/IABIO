/**
 * Agent brain (docs/agent-brain.md): versioned business profile/persona, learning mode,
 * brain entries with human approval, brain versions (canary → active) and contact memories.
 *
 * Invariants kept here (and by the database):
 * - `fact` and `gap` are only ever approved by a human (DB check `brain_entries_human_approval`);
 *   a gap is never "approved": it is answered, which creates an approved fact + knowledge doc.
 * - every approval or retirement creates brain version n+1 listing the approved entries; it
 *   starts as `canary` (or `active` when the tenant has no active version yet).
 * - profile versions are immutable: editing inserts version n+1 and moves `is_active`.
 */
import {
  agentProfiles,
  and,
  brainEntries,
  brainExamples,
  brainVersionEntries,
  brainVersions,
  contactMemories,
  contacts,
  count,
  desc,
  eq,
  ilike,
  inArray,
  max,
  or,
  sql,
  tenants,
  notInArray,
  type DbOrTx,
} from '@crm/db';
import {
  DEFAULT_LEARNING_SETTINGS,
  learningSettingsSchema,
  type AgentProfile,
  type BrainEntrySource,
  type BrainEntryStatus,
  type BrainEntryType,
  type ContactMemorySource,
  type LearningSettings,
} from '@crm/shared';
import { AppError, conflict, notFound } from '../errors.js';
import { PG, pgErrorCode } from '../lib/pg-errors.js';
import { addKnowledgeDoc } from './knowledge.js';
import { brainEntryEmbedEvent } from './embeddings.js';
import type { ServiceCtx } from './context.js';

export type BrainEntry = typeof brainEntries.$inferSelect;
type BrainVersion = typeof brainVersions.$inferSelect;
export type ContactMemory = typeof contactMemories.$inferSelect;

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

// ---------------------------------------------------------------------------
// profile
// ---------------------------------------------------------------------------
export async function getActiveProfile(db: DbOrTx, tenantId: string) {
  const [row] = await db
    .select()
    .from(agentProfiles)
    .where(and(eq(agentProfiles.tenantId, tenantId), eq(agentProfiles.isActive, true)));
  return row ?? null;
}

export async function listProfileVersions(ctx: ServiceCtx, tenantId: string) {
  return ctx.db.select().from(agentProfiles).where(eq(agentProfiles.tenantId, tenantId)).orderBy(desc(agentProfiles.version));
}

/** Saves a new profile version and makes it the active one. */
export async function saveProfile(ctx: ServiceCtx, tenantId: string, userId: string, profile: AgentProfile, note?: string) {
  return ctx.db.transaction((tx) => insertProfileVersion(tx, tenantId, userId, profile, note));
}

/** Inside a transaction: inserts profile version n+1 as the active one. */
export async function insertProfileVersion(tx: DbOrTx, tenantId: string, userId: string | null, profile: AgentProfile, note?: string) {
  await lockTenant(tx, tenantId);
  const [last] = await tx.select({ v: max(agentProfiles.version) }).from(agentProfiles).where(eq(agentProfiles.tenantId, tenantId));
  await tx
    .update(agentProfiles)
    .set({ isActive: false, updatedAt: sql`now()` })
    .where(and(eq(agentProfiles.tenantId, tenantId), eq(agentProfiles.isActive, true)));
  const [row] = await tx
    .insert(agentProfiles)
    .values({ tenantId, version: (last?.v ?? 0) + 1, profile, isActive: true, activatedAt: sql`now()`, createdBy: userId, note: note ?? null })
    .returning();
  if (!row) throw new AppError('INTERNAL_ERROR', 'profile insert failed');
  return row;
}

/** Rollback: makes an older version the active one again (history is kept). */
export async function activateProfileVersion(ctx: ServiceCtx, tenantId: string, version: number) {
  return ctx.db.transaction(async (tx) => {
    await lockTenant(tx, tenantId);
    const [target] = await tx
      .select()
      .from(agentProfiles)
      .where(and(eq(agentProfiles.tenantId, tenantId), eq(agentProfiles.version, version)));
    if (!target) throw notFound('Versão do perfil');
    await writeProfileCanary(tx, tenantId, null);
    if (target.isActive) return target;
    await tx
      .update(agentProfiles)
      .set({ isActive: false, updatedAt: sql`now()` })
      .where(and(eq(agentProfiles.tenantId, tenantId), eq(agentProfiles.isActive, true)));
    const [row] = await tx
      .update(agentProfiles)
      .set({ isActive: true, activatedAt: sql`now()`, updatedAt: sql`now()` })
      .where(eq(agentProfiles.id, target.id))
      .returning();
    if (!row) throw notFound('Versão do perfil');
    return row;
  });
}

// ---------------------------------------------------------------------------
// profile canary ("Testar com 10%"): agent_config.profileCanary = { version, percent }
// ---------------------------------------------------------------------------
export interface ProfileCanary {
  version: number;
  percent: number;
}

export async function getProfileCanary(db: DbOrTx, tenantId: string): Promise<ProfileCanary | null> {
  const [t] = await db.select({ cfg: tenants.agentConfig }).from(tenants).where(eq(tenants.id, tenantId));
  const c = (t?.cfg as { profileCanary?: ProfileCanary } | undefined)?.profileCanary;
  return c && Number.isInteger(c.version) ? c : null;
}

async function writeProfileCanary(tx: DbOrTx, tenantId: string, canary: ProfileCanary | null) {
  await tx.execute(sql`update tenants set agent_config = ${
    canary ? sql`jsonb_set(agent_config, '{profileCanary}', ${JSON.stringify(canary)}::jsonb)` : sql`agent_config - 'profileCanary'`
  }, updated_at = now() where id = ${tenantId}`);
}

/** Saves profile version n+1 without activating it and serves it to `percent`% of conversations. */
export async function saveProfileCanary(ctx: ServiceCtx, tenantId: string, userId: string, profile: AgentProfile, percent: number, note?: string) {
  return ctx.db.transaction(async (tx) => {
    await lockTenant(tx, tenantId);
    const [last] = await tx.select({ v: max(agentProfiles.version) }).from(agentProfiles).where(eq(agentProfiles.tenantId, tenantId));
    const [row] = await tx
      .insert(agentProfiles)
      .values({ tenantId, version: (last?.v ?? 0) + 1, profile, isActive: false, createdBy: userId, note: note ?? null })
      .returning();
    if (!row) throw new AppError('INTERNAL_ERROR', 'profile insert failed');
    await writeProfileCanary(tx, tenantId, { version: row.version, percent });
    return row;
  });
}

export async function discardProfileCanary(ctx: ServiceCtx, tenantId: string) {
  await ctx.db.transaction(async (tx) => {
    await lockTenant(tx, tenantId);
    await writeProfileCanary(tx, tenantId, null);
  });
}

/** Profile a conversation uses: the canary for `percent`% (stable per conversation), else the active one. */
export async function profileFor(db: DbOrTx, tenantId: string, conversationId: string) {
  const canary = await getProfileCanary(db, tenantId);
  if (canary && bucketOf(`p:${conversationId}`) < canary.percent) {
    const [row] = await db
      .select()
      .from(agentProfiles)
      .where(and(eq(agentProfiles.tenantId, tenantId), eq(agentProfiles.version, canary.version)));
    if (row) return row;
  }
  return getActiveProfile(db, tenantId);
}

/** Serializes profile/brain version numbering per tenant. */
export async function lockTenant(tx: DbOrTx, tenantId: string) {
  const [t] = await tx.select({ id: tenants.id }).from(tenants).where(eq(tenants.id, tenantId)).for('update');
  if (!t) throw notFound('Tenant');
}

// ---------------------------------------------------------------------------
// learning settings (tenants.agent_config.learning)
// ---------------------------------------------------------------------------
export async function getLearning(db: DbOrTx, tenantId: string): Promise<LearningSettings> {
  const [t] = await db.select({ config: tenants.agentConfig }).from(tenants).where(eq(tenants.id, tenantId));
  if (!t) throw notFound('Tenant');
  const parsed = learningSettingsSchema.safeParse(t.config.learning ?? DEFAULT_LEARNING_SETTINGS);
  return parsed.success ? parsed.data : DEFAULT_LEARNING_SETTINGS;
}

export async function setLearning(ctx: ServiceCtx, tenantId: string, input: LearningSettings): Promise<LearningSettings> {
  const learning = learningSettingsSchema.parse(input);
  const [row] = await ctx.db
    .update(tenants)
    .set({ agentConfig: sql`jsonb_set(${tenants.agentConfig}, '{learning}', ${JSON.stringify(learning)}::jsonb, true)`, updatedAt: sql`now()` })
    .where(eq(tenants.id, tenantId))
    .returning({ id: tenants.id });
  if (!row) throw notFound('Tenant');
  return learning;
}

// ---------------------------------------------------------------------------
// entries
// ---------------------------------------------------------------------------
/** Columns returned to clients: never the embedding. */
const entryColumns = {
  id: brainEntries.id,
  type: brainEntries.type,
  status: brainEntries.status,
  source: brainEntries.source,
  title: brainEntries.title,
  content: brainEntries.content,
  evidence: brainEntries.evidence,
  evidenceCount: brainEntries.evidenceCount,
  approvedBy: brainEntries.approvedBy,
  approvedAt: brainEntries.approvedAt,
  brainVersion: brainEntries.brainVersion,
  retiredAt: brainEntries.retiredAt,
  retiredReason: brainEntries.retiredReason,
  createdAt: brainEntries.createdAt,
  updatedAt: brainEntries.updatedAt,
};
export type BrainEntryView = Omit<BrainEntry, 'embedding' | 'tenantId'>;

export interface EntryFilter {
  type?: BrainEntryType | undefined;
  status?: BrainEntryStatus | undefined;
  source?: BrainEntrySource | undefined;
  q?: string | undefined;
  limit: number;
  offset: number;
}

export async function listEntries(ctx: ServiceCtx, tenantId: string, f: EntryFilter) {
  const conds = [eq(brainEntries.tenantId, tenantId)];
  if (f.type) conds.push(eq(brainEntries.type, f.type));
  if (f.status) conds.push(eq(brainEntries.status, f.status));
  if (f.source) conds.push(eq(brainEntries.source, f.source));
  if (f.q) {
    const term = `%${escapeLike(f.q.trim())}%`;
    conds.push(or(ilike(brainEntries.title, term), ilike(brainEntries.content, term))!);
  }
  const where = and(...conds);
  const [items, [total]] = await Promise.all([
    ctx.db.select(entryColumns).from(brainEntries).where(where).orderBy(desc(brainEntries.evidenceCount), desc(brainEntries.createdAt)).limit(f.limit).offset(f.offset),
    ctx.db.select({ n: count() }).from(brainEntries).where(where),
  ]);
  return { items, total: total?.n ?? 0 };
}

async function lockEntry(tx: DbOrTx, tenantId: string, id: string) {
  const [e] = await tx
    .select()
    .from(brainEntries)
    .where(and(eq(brainEntries.tenantId, tenantId), eq(brainEntries.id, id)))
    .for('update');
  if (!e) throw notFound('Entrada do cérebro');
  return e;
}

async function entryView(tx: DbOrTx, tenantId: string, id: string): Promise<BrainEntryView> {
  const [e] = await tx.select(entryColumns).from(brainEntries).where(and(eq(brainEntries.tenantId, tenantId), eq(brainEntries.id, id)));
  if (!e) throw notFound('Entrada do cérebro');
  return e;
}

/**
 * Creates brain version n+1 with every approved entry. First version of the tenant goes live
 * at once; later ones start as canary (replacing a previous canary, which it already contains).
 */
/**
 * Cuts brain version n+1 with every approved entry. `activate`: goes live at once (retiring
 * the active one) instead of starting as a canary; used for content a human wrote (onboarding form).
 */
export async function cutBrainVersion(tx: DbOrTx, tenantId: string, userId: string | null, note: string, opts: { activate?: boolean } = {}): Promise<BrainVersion> {
  await lockTenant(tx, tenantId);
  const [[last], [active], [cfg]] = await Promise.all([
    tx.select({ v: max(brainVersions.version) }).from(brainVersions).where(eq(brainVersions.tenantId, tenantId)),
    tx.select({ id: brainVersions.id }).from(brainVersions).where(and(eq(brainVersions.tenantId, tenantId), eq(brainVersions.status, 'active'))),
    tx.select({ config: tenants.agentConfig }).from(tenants).where(eq(tenants.id, tenantId)),
  ]);
  await tx
    .update(brainVersions)
    .set({ status: 'retired', retiredAt: sql`now()`, updatedAt: sql`now()` })
    .where(and(eq(brainVersions.tenantId, tenantId), eq(brainVersions.status, 'canary')));
  const version = (last?.v ?? 0) + 1;
  const asCanary = !!active && !opts.activate;
  if (active && opts.activate) {
    await tx
      .update(brainVersions)
      .set({ status: 'retired', retiredAt: sql`now()`, updatedAt: sql`now()` })
      .where(eq(brainVersions.id, active.id));
  }
  const [row] = await tx
    .insert(brainVersions)
    .values({
      tenantId,
      version,
      status: asCanary ? 'canary' : 'active',
      rolloutPercent: asCanary ? (cfg?.config.promptRolloutPercent ?? 10) : 100,
      activatedAt: asCanary ? null : sql`now()`,
      createdBy: userId,
      note,
    })
    .returning();
  if (!row) throw new AppError('INTERNAL_ERROR', 'brain version insert failed');
  await tx.execute(sql`
    insert into ${brainVersionEntries} (tenant_id, brain_version, entry_id)
    select ${tenantId}, ${version}, id from ${brainEntries}
    where ${brainEntries.tenantId} = ${tenantId} and ${brainEntries.status} = 'approved'`);
  return row;
}

export async function approveEntry(ctx: ServiceCtx, tenantId: string, id: string, userId: string) {
  return ctx.db.transaction(async (tx) => {
    const e = await lockEntry(tx, tenantId, id);
    const brainVersion = await approveLocked(tx, tenantId, e, userId);
    return { entry: await entryView(tx, tenantId, id), brainVersion };
  });
}

/**
 * Approves a locked entry: new brain version (canary) and its example goes live. `userId`
 * null = automatic approval (only playbook/example; the DB refuses fact/gap without a human).
 */
export async function approveLocked(tx: DbOrTx, tenantId: string, e: BrainEntry, userId: string | null): Promise<number | null> {
  if (e.type === 'gap') throw conflict('Lacuna não se aprova: responda a pergunta (POST /v1/brain/entries/{id}/answer)');
  if (e.status === 'approved') return e.brainVersion;
  if (e.status !== 'proposed') throw conflict(`Entrada em ${e.status} não pode ser aprovada`);
  await tx
    .update(brainEntries)
    .set({ status: 'approved', approvedBy: userId, approvedAt: sql`now()`, updatedAt: sql`now()` })
    .where(eq(brainEntries.id, e.id));
  const v = await cutBrainVersion(tx, tenantId, userId, `${userId ? 'approve' : 'auto-approve'} ${e.type} ${e.id}`);
  await tx.update(brainEntries).set({ brainVersion: v.version }).where(eq(brainEntries.id, e.id));
  await tx
    .update(brainExamples)
    .set({ active: true, updatedAt: sql`now()` })
    .where(and(eq(brainExamples.tenantId, tenantId), eq(brainExamples.entryId, e.id)));
  return v.version;
}

export async function rejectEntry(ctx: ServiceCtx, tenantId: string, id: string, reason?: string) {
  return ctx.db.transaction(async (tx) => {
    const e = await lockEntry(tx, tenantId, id);
    if (e.status === 'rejected') return entryView(tx, tenantId, id);
    if (e.status !== 'proposed') throw conflict(`Entrada em ${e.status} não pode ser rejeitada (aposente se já estiver aprovada)`);
    await tx
      .update(brainEntries)
      .set({
        status: 'rejected',
        ...(reason ? { evidence: sql`${brainEntries.evidence} || jsonb_build_object('notes', ${reason}::text)` } : {}),
        updatedAt: sql`now()`,
      })
      .where(eq(brainEntries.id, id));
    return entryView(tx, tenantId, id);
  });
}

export async function retireEntry(ctx: ServiceCtx, tenantId: string, id: string, userId: string, reason: string) {
  return ctx.db.transaction(async (tx) => {
    const e = await lockEntry(tx, tenantId, id);
    if (e.status === 'retired') return { entry: await entryView(tx, tenantId, id), brainVersion: null };
    if (e.status !== 'approved') throw conflict('Só entradas aprovadas são aposentadas; rejeite as propostas');
    await tx
      .update(brainEntries)
      .set({ status: 'retired', retiredAt: sql`now()`, retiredReason: reason, updatedAt: sql`now()` })
      .where(eq(brainEntries.id, id));
    await tx
      .update(brainExamples)
      .set({ active: false, updatedAt: sql`now()` })
      .where(and(eq(brainExamples.tenantId, tenantId), eq(brainExamples.entryId, id)));
    const v = await cutBrainVersion(tx, tenantId, userId, `retire ${e.type} ${id}`);
    return { entry: await entryView(tx, tenantId, id), brainVersion: v.version };
  });
}

/**
 * The manager answers a gap: the answer becomes an approved fact (a human wrote it) and a
 * knowledge doc (indexed by the embedding worker); the gap is retired as answered.
 */
export async function answerGap(ctx: ServiceCtx, tenantId: string, id: string, userId: string, input: { question?: string | undefined; answer: string }) {
  const out = await ctx.db.transaction(async (tx) => {
    const gap = await lockEntry(tx, tenantId, id);
    if (gap.type !== 'gap') throw conflict('Só lacunas (gap) são respondidas');
    if (gap.status !== 'proposed') throw conflict(`Lacuna em ${gap.status} não pode ser respondida`);
    const question = input.question?.trim() || gap.title || gap.content;
    const [fact] = await tx
      .insert(brainEntries)
      .values({
        tenantId,
        type: 'fact',
        status: 'approved',
        source: 'manual',
        title: question,
        content: input.answer,
        evidence: { ...gap.evidence, notes: `answer to gap ${gap.id}` },
        evidenceCount: gap.evidenceCount,
        approvedBy: userId,
        approvedAt: sql`now()`,
      })
      .returning({ id: brainEntries.id });
    if (!fact) throw new AppError('INTERNAL_ERROR', 'fact insert failed');
    await tx
      .update(brainEntries)
      .set({ status: 'retired', retiredAt: sql`now()`, retiredReason: `answered:${fact.id}`, updatedAt: sql`now()` })
      .where(eq(brainEntries.id, gap.id));
    const v = await cutBrainVersion(tx, tenantId, userId, `answer gap ${gap.id}`);
    await tx.update(brainEntries).set({ brainVersion: v.version }).where(eq(brainEntries.id, fact.id));
    const { doc, outboxId } = await addKnowledgeDoc(tx, tenantId, { title: question, content: `Pergunta: ${question}\nResposta: ${input.answer}` });
    const embedId = await brainEntryEmbedEvent(tx, tenantId, fact.id);
    return { fact: await entryView(tx, tenantId, fact.id), gap: await entryView(tx, tenantId, gap.id), knowledgeDocId: doc.id, brainVersion: v.version, outboxId, embedId };
  });
  await ctx.outbox.flush([out.outboxId, out.embedId]);
  const { outboxId: _o, embedId: _e, ...rest } = out;
  return rest;
}

// ---------------------------------------------------------------------------
// brain versions
// ---------------------------------------------------------------------------
export async function listBrainVersions(ctx: ServiceCtx, tenantId: string) {
  return ctx.db.select().from(brainVersions).where(eq(brainVersions.tenantId, tenantId)).orderBy(desc(brainVersions.version));
}

/** Canary → active (the previous active is retired). */
export async function promoteBrainVersion(ctx: ServiceCtx, tenantId: string, version: number) {
  return ctx.db.transaction(async (tx) => {
    await lockTenant(tx, tenantId);
    const [v] = await tx.select().from(brainVersions).where(and(eq(brainVersions.tenantId, tenantId), eq(brainVersions.version, version)));
    if (!v) throw notFound('Versão do cérebro');
    if (v.status === 'active') return v;
    if (v.status !== 'canary') throw conflict(`Só a versão em canary pode ser promovida (esta está em ${v.status})`);
    await tx
      .update(brainVersions)
      .set({ status: 'retired', retiredAt: sql`now()`, updatedAt: sql`now()` })
      .where(and(eq(brainVersions.tenantId, tenantId), eq(brainVersions.status, 'active')));
    const [row] = await tx
      .update(brainVersions)
      .set({ status: 'active', rolloutPercent: 100, activatedAt: sql`now()`, updatedAt: sql`now()` })
      .where(eq(brainVersions.id, v.id))
      .returning();
    if (!row) throw notFound('Versão do cérebro');
    return row;
  });
}

/** Stops a canary (metrics got worse): conversations go back to the active version. */
/**
 * Discards a canary and, in the same transaction, retires the approved playbook entries it brought
 * (in the canary, not in the active version): otherwise the next cut copies them back.
 */
export async function discardBrainVersion(ctx: ServiceCtx, tenantId: string, version: number) {
  return ctx.db.transaction(async (tx) => {
    const [row] = await tx
      .update(brainVersions)
      .set({ status: 'retired', retiredAt: sql`now()`, updatedAt: sql`now()` })
      .where(and(eq(brainVersions.tenantId, tenantId), eq(brainVersions.version, version), eq(brainVersions.status, 'canary')))
      .returning();
    if (!row) throw conflict('Só uma versão em canary pode ser descartada');
    const [active] = await tx
      .select({ version: brainVersions.version })
      .from(brainVersions)
      .where(and(eq(brainVersions.tenantId, tenantId), eq(brainVersions.status, 'active')));
    const inActive = tx
      .select({ id: brainVersionEntries.entryId })
      .from(brainVersionEntries)
      .where(and(eq(brainVersionEntries.tenantId, tenantId), eq(brainVersionEntries.brainVersion, active?.version ?? -1)));
    const inCanary = tx
      .select({ id: brainVersionEntries.entryId })
      .from(brainVersionEntries)
      .where(and(eq(brainVersionEntries.tenantId, tenantId), eq(brainVersionEntries.brainVersion, version)));
    await tx
      .update(brainEntries)
      .set({ status: 'retired', retiredAt: sql`now()`, retiredReason: 'canary discarded', updatedAt: sql`now()` })
      .where(
        and(
          eq(brainEntries.tenantId, tenantId),
          eq(brainEntries.status, 'approved'),
          // Only playbook goes through the canary; facts a human approved meanwhile stay.
          eq(brainEntries.type, 'playbook'),
          inArray(brainEntries.id, inCanary),
          notInArray(brainEntries.id, inActive),
        ),
      );
    return row;
  });
}

/**
 * Brain version a conversation uses: the canary for `rollout_percent` of the conversations
 * (stable per conversation), otherwise the active one. Null before the first approval.
 */
export async function brainVersionFor(db: DbOrTx, tenantId: string, conversationId: string): Promise<BrainVersion | null> {
  const rows = await db
    .select()
    .from(brainVersions)
    .where(and(eq(brainVersions.tenantId, tenantId), inArray(brainVersions.status, ['active', 'canary'])));
  const active = rows.find((r) => r.status === 'active') ?? null;
  const canary = rows.find((r) => r.status === 'canary');
  if (canary && bucketOf(conversationId) < canary.rolloutPercent) return canary;
  return active;
}

/** 0–99, stable per conversation id. */
export function bucketOf(id: string): number {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % 100;
}

/** Playbook of a version; an entry retired after the cut leaves it at once. */
export async function playbookOf(db: DbOrTx, tenantId: string, version: number) {
  return db
    .select({ id: brainEntries.id, title: brainEntries.title, content: brainEntries.content })
    .from(brainVersionEntries)
    .innerJoin(brainEntries, and(eq(brainEntries.tenantId, brainVersionEntries.tenantId), eq(brainEntries.id, brainVersionEntries.entryId)))
    .where(and(eq(brainVersionEntries.tenantId, tenantId), eq(brainVersionEntries.brainVersion, version), eq(brainEntries.type, 'playbook'), eq(brainEntries.status, 'approved')))
    .orderBy(brainEntries.createdAt);
}

// ---------------------------------------------------------------------------
// contact memories
// ---------------------------------------------------------------------------
export async function listMemories(db: DbOrTx, tenantId: string, contactId: string): Promise<ContactMemory[]> {
  return db
    .select()
    .from(contactMemories)
    .where(and(eq(contactMemories.tenantId, tenantId), eq(contactMemories.contactId, contactId)))
    .orderBy(contactMemories.key);
}

export interface MemoryInput {
  key: string;
  value: string;
  confidence?: number | undefined;
  sourceMessageId?: string | undefined;
}

/**
 * Upserts by key. What a human wrote is never overwritten by the extractor.
 * `sourceMessageId` must be a message of the same tenant (FK); 422 otherwise.
 */
export async function upsertMemories(
  ctx: Pick<ServiceCtx, 'db'>,
  tenantId: string,
  contactId: string,
  items: MemoryInput[],
  source: ContactMemorySource,
): Promise<ContactMemory[]> {
  const [c] = await ctx.db.select({ id: contacts.id }).from(contacts).where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, contactId)));
  if (!c) throw notFound('Contato');
  await ctx.db.transaction(async (tx) => {
    for (const m of items) {
      await tx
        .insert(contactMemories)
        .values({ tenantId, contactId, key: m.key, value: m.value, confidence: m.confidence ?? 1, source, sourceMessageId: m.sourceMessageId ?? null })
        .onConflictDoUpdate({
          target: [contactMemories.tenantId, contactMemories.contactId, contactMemories.key],
          set: {
            value: m.value,
            confidence: m.confidence ?? 1,
            source,
            sourceMessageId: m.sourceMessageId ?? null,
            updatedAt: sql`now()`,
          },
          ...(source === 'extractor' ? { setWhere: sql`${contactMemories.source} <> 'human'` } : {}),
        })
        .catch((err: unknown) => {
          if (pgErrorCode(err) === PG.foreignKeyViolation) {
            throw new AppError('UNPROCESSABLE', 'sourceMessageId não pertence a este tenant', { field: 'sourceMessageId' });
          }
          throw err;
        });
    }
  });
  return listMemories(ctx.db, tenantId, contactId);
}

export async function deleteMemory(ctx: ServiceCtx, tenantId: string, contactId: string, key: string): Promise<void> {
  const rows = await ctx.db
    .delete(contactMemories)
    .where(and(eq(contactMemories.tenantId, tenantId), eq(contactMemories.contactId, contactId), eq(contactMemories.key, key)))
    .returning({ id: contactMemories.id });
  if (rows.length === 0) throw notFound('Memória');
}
