/**
 * Lead ingestion (AGENTS.md §6): the single path by which contacts, opportunities and
 * attributions are created from any source (click-to-WhatsApp, Meta form, Google form, manual).
 *
 * Rules enforced here:
 * - phone normalized to E.164 before anything is read or written;
 * - dedup by (tenant_id, phone_e164) with ON CONFLICT, then the contact row is locked;
 * - an open (non-terminal) opportunity is reused, so its attribution is never replaced;
 * - attribution is written only together with a new opportunity, never updated
 *   (the database also rejects UPDATE via trigger);
 * - opt-out is never reverted and consent is never downgraded.
 */
import {
  and,
  attributions,
  contacts,
  desc,
  eq,
  notInArray,
  opportunities,
  sql,
  type Attribution,
  type Contact,
  type NewAttribution,
  type Opportunity,
} from '@crm/db';
import { InvalidPhoneError, TERMINAL_STAGES, toE164, type ConsentSource } from '@crm/shared';
import type { DbOrTx } from '@crm/db';
import { AppError } from '../errors.js';
import { PG, pgErrorCode } from '../lib/pg-errors.js';
import type { ServiceCtx } from './context.js';

export type AttributionInput = Omit<NewAttribution, 'id' | 'tenantId' | 'opportunityId' | 'createdAt' | 'updatedAt'>;

export interface LeadInput {
  tenantId: string;
  phone: string;
  name?: string | null | undefined;
  email?: string | null | undefined;
  city?: string | null | undefined;
  /** Only pass `granted: true` when the source carries explicit consent (§6.4). */
  consent?: { granted: boolean; source: ConsentSource; legalBasis?: string | undefined } | undefined;
  attribution: AttributionInput;
}

export interface LeadResult {
  contact: Contact;
  opportunity: Opportunity;
  /** Attribution of the opportunity (the original one when the opportunity was reused). */
  attribution: Attribution | null;
  created: { contact: boolean; opportunity: boolean };
  /** True when `attribution.externalLeadId` was already ingested (webhook redelivery). */
  duplicate: boolean;
}

export function normalizePhoneOrThrow(phone: string): string {
  try {
    return toE164(phone);
  } catch (err) {
    if (err instanceof InvalidPhoneError) throw new AppError('UNPROCESSABLE', 'Telefone inválido', { field: 'phone' });
    throw err;
  }
}

const clean = (v: string | null | undefined) => {
  const t = v?.trim();
  return t ? t : null;
};

type LeadCtx = Pick<ServiceCtx, 'db'> & Partial<Pick<ServiceCtx, 'realtime'>>;

export async function ingestLead(ctx: LeadCtx, input: LeadInput): Promise<LeadResult> {
  try {
    return await ingestLeadOnce(ctx, input);
  } catch (err) {
    // A concurrent ingest of the same phone/externalLeadId won the race: the retry sees its rows.
    if (pgErrorCode(err) === PG.uniqueViolation) return ingestLeadOnce(ctx, input);
    throw err;
  }
}

async function ingestLeadOnce(ctx: LeadCtx, input: LeadInput): Promise<LeadResult> {
  const phoneE164 = normalizePhoneOrThrow(input.phone);
  const { tenantId } = input;
  const name = clean(input.name);
  const email = clean(input.email)?.toLowerCase() ?? null;
  const city = clean(input.city);
  const consentGranted = input.consent?.granted === true;

  const result = await ctx.db.transaction(async (tx): Promise<LeadResult> => {
    const externalLeadId = input.attribution.externalLeadId;
    if (externalLeadId) {
      const dup = await findByExternalLead(tx, tenantId, input.attribution.source, externalLeadId);
      if (dup) return dup;
    }

    const inserted = await tx
      .insert(contacts)
      .values({
        tenantId,
        phoneE164,
        name,
        email,
        city,
        consentContact: consentGranted,
        consentSource: input.consent?.source ?? null,
        legalBasis: input.consent?.legalBasis ?? null,
      })
      .onConflictDoNothing({ target: [contacts.tenantId, contacts.phoneE164] })
      .returning();

    let contact: Contact;
    const createdContact = inserted.length > 0;
    if (inserted[0]) {
      contact = inserted[0];
    } else {
      // Lock the contact so concurrent leads for the same phone serialize on the opportunity check.
      const [existing] = await tx
        .select()
        .from(contacts)
        .where(and(eq(contacts.tenantId, tenantId), eq(contacts.phoneE164, phoneE164)))
        .for('update');
      if (!existing) throw new AppError('INTERNAL_ERROR', 'contact vanished during upsert');
      contact = await fillContactGaps(tx, existing, { name, email, city, consent: consentGranted ? input.consent : undefined });
    }

    const [open] = await tx
      .select()
      .from(opportunities)
      .where(
        and(
          eq(opportunities.tenantId, tenantId),
          eq(opportunities.contactId, contact.id),
          notInArray(opportunities.stage, [...TERMINAL_STAGES]),
        ),
      )
      .orderBy(desc(opportunities.createdAt))
      .limit(1);

    if (open) {
      const [attr] = await tx
        .select()
        .from(attributions)
        .where(and(eq(attributions.tenantId, tenantId), eq(attributions.opportunityId, open.id)));
      return { contact, opportunity: open, attribution: attr ?? null, created: { contact: createdContact, opportunity: false }, duplicate: false };
    }

    const [opportunity] = await tx.insert(opportunities).values({ tenantId, contactId: contact.id, stage: 'NEW' }).returning();
    if (!opportunity) throw new AppError('INTERNAL_ERROR', 'opportunity insert failed');
    const [attribution] = await tx
      .insert(attributions)
      .values({ ...input.attribution, tenantId, opportunityId: opportunity.id })
      .returning();
    return { contact, opportunity, attribution: attribution ?? null, created: { contact: createdContact, opportunity: true }, duplicate: false };
  });

  if (ctx.realtime && !result.duplicate) {
    ctx.realtime.emitToTenant(tenantId, 'contact.updated', result.contact);
    if (result.created.opportunity) ctx.realtime.emitToTenant(tenantId, 'opportunity.updated', result.opportunity);
  }
  return result;
}

async function findByExternalLead(
  tx: DbOrTx,
  tenantId: string,
  source: AttributionInput['source'],
  externalLeadId: string,
): Promise<LeadResult | null> {
  const [row] = await tx
    .select({ attribution: attributions, opportunity: opportunities, contact: contacts })
    .from(attributions)
    .innerJoin(opportunities, and(eq(opportunities.tenantId, attributions.tenantId), eq(opportunities.id, attributions.opportunityId)))
    .innerJoin(contacts, and(eq(contacts.tenantId, opportunities.tenantId), eq(contacts.id, opportunities.contactId)))
    .where(
      and(eq(attributions.tenantId, tenantId), eq(attributions.source, source), eq(attributions.externalLeadId, externalLeadId)),
    );
  if (!row) return null;
  return { ...row, created: { contact: false, opportunity: false }, duplicate: true };
}

/** Fills empty fields only; upgrades consent but never downgrades it; never touches opt-out. */
async function fillContactGaps(
  tx: DbOrTx,
  existing: Contact,
  patch: { name: string | null; email: string | null; city: string | null; consent: LeadInput['consent'] },
): Promise<Contact> {
  const set: Partial<typeof contacts.$inferInsert> = {};
  if (!existing.name && patch.name) set.name = patch.name;
  if (!existing.email && patch.email) set.email = patch.email;
  if (!existing.city && patch.city) set.city = patch.city;
  if (patch.consent?.granted && !existing.consentContact) {
    set.consentContact = true;
    set.consentSource = patch.consent.source;
    if (patch.consent.legalBasis) set.legalBasis = patch.consent.legalBasis;
  }
  if (Object.keys(set).length === 0) return existing;
  const [updated] = await tx
    .update(contacts)
    .set({ ...set, updatedAt: sql`now()` })
    .where(and(eq(contacts.tenantId, existing.tenantId), eq(contacts.id, existing.id)))
    .returning();
  return updated ?? existing;
}
