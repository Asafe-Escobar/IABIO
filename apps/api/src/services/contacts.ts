import { addOutboxEvent } from '../lib/outbox.js';
import { gatewayOptOutEvent } from './conversations.js';
import { and, arrayContains, contacts, conversations, count, dataSubjectRequests, desc, eq, ilike, or, outboxEvents, sql, type Contact } from '@crm/db';
import { hashPhoneForAudit } from '@crm/shared';
import { conflict, notFound } from '../errors.js';
import { PG, pgErrorCode } from '../lib/pg-errors.js';
import { logAccess, type AccessClient } from './access-logs.js';
import type { ServiceCtx } from './context.js';
import { ingestLead, normalizePhoneOrThrow, type LeadResult } from './leads.js';

export interface ContactFilter {
  q?: string | undefined;
  tag?: string | undefined;
  limit: number;
  offset: number;
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

export async function listContacts(ctx: ServiceCtx, tenantId: string, f: ContactFilter) {
  const conds = [eq(contacts.tenantId, tenantId)];
  if (f.q) {
    const term = `%${escapeLike(f.q.trim())}%`;
    const digits = f.q.replace(/\D/g, '');
    const textMatch = or(ilike(contacts.name, term), ilike(contacts.email, term), ...(digits.length >= 4 ? [ilike(contacts.phoneE164, `%${digits}%`)] : []));
    if (textMatch) conds.push(textMatch);
  }
  if (f.tag) conds.push(arrayContains(contacts.tags, [f.tag]));
  const where = and(...conds);
  const [items, [total]] = await Promise.all([
    ctx.db.select().from(contacts).where(where).orderBy(desc(contacts.createdAt)).limit(f.limit).offset(f.offset),
    ctx.db.select({ n: count() }).from(contacts).where(where),
  ]);
  return { items, total: total?.n ?? 0 };
}

export async function getContact(ctx: Pick<ServiceCtx, 'db'>, tenantId: string, id: string): Promise<Contact> {
  const [row] = await ctx.db.select().from(contacts).where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, id)));
  if (!row) throw notFound('Contato');
  return row;
}

export interface CreateContactInput {
  phone: string;
  name?: string | undefined;
  email?: string | undefined;
  city?: string | undefined;
  tags?: string[] | undefined;
}

/** Manual creation from the panel: 409 if the phone already exists in the tenant (dedup). */
export async function createContact(ctx: ServiceCtx, tenantId: string, input: CreateContactInput): Promise<LeadResult> {
  const phoneE164 = normalizePhoneOrThrow(input.phone);
  const [existing] = await ctx.db
    .select({ id: contacts.id })
    .from(contacts)
    .where(and(eq(contacts.tenantId, tenantId), eq(contacts.phoneE164, phoneE164)));
  if (existing) throw conflict('Já existe um contato com este telefone', { contactId: existing.id });

  const result = await ingestLead(ctx, {
    tenantId,
    phone: phoneE164,
    name: input.name,
    email: input.email,
    city: input.city,
    attribution: { source: 'unknown', raw: { origin: 'manual' } },
  });
  if (!result.created.contact) throw conflict('Já existe um contato com este telefone', { contactId: result.contact.id });
  if (input.tags?.length) {
    result.contact = await updateContact(ctx, tenantId, result.contact.id, { tags: input.tags });
  }
  return result;
}

export interface UpdateContactInput {
  name?: string | null | undefined;
  email?: string | null | undefined;
  city?: string | null | undefined;
  tags?: string[] | undefined;
  /** Only `true` is accepted: opt-out is permanent (§3.1.4). */
  optedOut?: true | undefined;
}

export async function updateContact(ctx: ServiceCtx, tenantId: string, id: string, input: UpdateContactInput): Promise<Contact> {
  const set: Partial<typeof contacts.$inferInsert> = {};
  if (input.name !== undefined) set.name = input.name?.trim() || null;
  if (input.email !== undefined) set.email = input.email?.trim().toLowerCase() || null;
  if (input.city !== undefined) set.city = input.city?.trim() || null;
  if (input.tags !== undefined) set.tags = [...new Set(input.tags.map((t) => t.trim()).filter(Boolean))];

  const { row, optOutId } = await ctx.db.transaction(async (tx) => {
    const [row] = await tx
      .update(contacts)
      .set({
        ...set,
        ...(input.optedOut ? { optedOut: true, optedOutAt: sql`coalesce(${contacts.optedOutAt}, now())` } : {}),
        updatedAt: sql`now()`,
      })
      .where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, id)))
      .returning();
    if (!row) throw notFound('Contato');
    const optOutId = input.optedOut ? await addOutboxEvent(tx, gatewayOptOutEvent(tenantId, row.phoneE164)) : null;
    return { row, optOutId };
  });
  await ctx.outbox.flush([optOutId]);
  ctx.realtime.emitToTenant(tenantId, 'contact.updated', row);
  return row;
}

/** LGPD: deletion at the data subject's request. Cascades to opportunities, conversations, messages. */
export async function deleteContact(ctx: ServiceCtx, tenantId: string, id: string, client: AccessClient): Promise<void> {
  try {
    await ctx.db.transaction(async (tx) => {
      const [contact] = await tx
        .select({ id: contacts.id, phoneE164: contacts.phoneE164 })
        .from(contacts)
        .where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, id)))
        .for('update');
      if (!contact) throw notFound('Contato');

      // Queued jobs carry phone and text and have no FK: erase them too (pending or kept for
      // retention). Jobs already in Redis expire with BullMQ's removeOnComplete/removeOnFail.
      const convIds = tx
        .select({ id: sql`${conversations.id}::text` })
        .from(conversations)
        .where(and(eq(conversations.tenantId, tenantId), eq(conversations.contactId, id)));
      await tx
        .delete(outboxEvents)
        .where(
          and(
            eq(outboxEvents.tenantId, tenantId),
            or(sql`${outboxEvents.payload}->>'toPhone' = ${contact.phoneE164}`, sql`${outboxEvents.payload}->>'conversationId' in ${convIds}`),
          ),
        );

      await tx.delete(contacts).where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, id)));

      // Audit rows have no FK to the contact: they survive the erasure they record.
      await logAccess(tx, tenantId, client, 'delete', 'contact', id);
      await tx.insert(dataSubjectRequests).values({
        tenantId,
        contactId: id,
        phoneHash: hashPhoneForAudit(contact.phoneE164, ctx.piiHashPepper),
        requestType: 'erasure',
        status: 'completed',
        requestedByUserId: client.userId,
        executedAt: sql`now()`,
      });
    });
  } catch (err) {
    if (pgErrorCode(err) === PG.foreignKeyViolation) throw conflict('Contato possui registros vinculados que impedem a exclusão');
    throw err;
  }
}
