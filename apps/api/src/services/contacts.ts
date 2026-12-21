import { addOutboxEvent } from '../lib/outbox.js';
import { gatewayOptOutEvent } from './conversations.js';
import { and, arrayContains, contacts, conversations, count, dataSubjectRequests, desc, eq, ilike, ne, or, outboxEvents, sql, type Contact } from '@crm/db';
import { contactAddressSchema, hashPhoneForAudit, isValidBirthDate, isValidCpf, normalizeCpf, type ContactAddress, type ContactSex } from '@crm/shared';
import { AppError, conflict, notFound } from '../errors.js';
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
    const textMatch = or(
      ilike(contacts.name, term),
      ilike(contacts.email, term),
      ...(digits.length >= 4 ? [ilike(contacts.phoneE164, `%${digits}%`), ilike(contacts.cpf, `%${digits}%`)] : []),
    );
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
  cpf?: string | null | undefined;
  birthDate?: string | null | undefined;
  sex?: ContactSex | null | undefined;
  address?: ContactAddress | null | undefined;
  guardianName?: string | null | undefined;
  guardianPhone?: string | null | undefined;
  emergencyContactName?: string | null | undefined;
  emergencyContactPhone?: string | null | undefined;
  insuranceName?: string | null | undefined;
  insuranceNumber?: string | null | undefined;
}

export interface UpdateContactInput {
  name?: string | null | undefined;
  email?: string | null | undefined;
  city?: string | null | undefined;
  tags?: string[] | undefined;
  /** Only `true` is accepted: opt-out is permanent (§3.1.4). */
  optedOut?: true | undefined;
  cpf?: string | null | undefined;
  birthDate?: string | null | undefined;
  sex?: ContactSex | null | undefined;
  address?: ContactAddress | null | undefined;
  guardianName?: string | null | undefined;
  guardianPhone?: string | null | undefined;
  emergencyContactName?: string | null | undefined;
  emergencyContactPhone?: string | null | undefined;
  insuranceName?: string | null | undefined;
  insuranceNumber?: string | null | undefined;
}

const cleanText = (v: string | null | undefined): string | null => {
  const t = v?.trim();
  return t ? t : null;
};

type RegistrationSet = Pick<
  Partial<typeof contacts.$inferInsert>,
  | 'cpf'
  | 'birthDate'
  | 'sex'
  | 'address'
  | 'guardianName'
  | 'guardianPhone'
  | 'emergencyContactName'
  | 'emergencyContactPhone'
  | 'insuranceName'
  | 'insuranceNumber'
>;

/** Validates and normalizes the patient registration fields present in `input` (undefined = untouched). */
function normalizeRegistrationFields(input: UpdateContactInput): RegistrationSet {
  const out: RegistrationSet = {};
  if (input.cpf !== undefined) {
    const raw = input.cpf?.trim();
    if (!raw) out.cpf = null;
    else {
      if (!isValidCpf(raw)) throw new AppError('UNPROCESSABLE', 'CPF inválido', { field: 'cpf' });
      out.cpf = normalizeCpf(raw);
    }
  }
  if (input.birthDate !== undefined) {
    const raw = input.birthDate?.trim();
    if (!raw) out.birthDate = null;
    else {
      if (!isValidBirthDate(raw)) throw new AppError('UNPROCESSABLE', 'Data de nascimento inválida (use YYYY-MM-DD, não futura)', { field: 'birthDate' });
      out.birthDate = raw;
    }
  }
  if (input.sex !== undefined) out.sex = input.sex;
  if (input.address !== undefined) {
    if (input.address === null) out.address = null;
    else {
      const parsed = contactAddressSchema.safeParse(input.address);
      if (!parsed.success) throw new AppError('UNPROCESSABLE', 'Endereço inválido', { field: 'address', issues: parsed.error.issues });
      const cleaned = Object.fromEntries(Object.entries(parsed.data).filter(([, v]) => v !== undefined && v !== null && v !== ''));
      out.address = Object.keys(cleaned).length ? (cleaned as ContactAddress) : null;
    }
  }
  if (input.guardianName !== undefined) out.guardianName = cleanText(input.guardianName);
  if (input.guardianPhone !== undefined) out.guardianPhone = cleanText(input.guardianPhone);
  if (input.emergencyContactName !== undefined) out.emergencyContactName = cleanText(input.emergencyContactName);
  if (input.emergencyContactPhone !== undefined) out.emergencyContactPhone = cleanText(input.emergencyContactPhone);
  if (input.insuranceName !== undefined) out.insuranceName = cleanText(input.insuranceName);
  if (input.insuranceNumber !== undefined) out.insuranceNumber = cleanText(input.insuranceNumber);
  return out;
}

/** Manual creation from the panel: 409 if the phone already exists in the tenant (dedup). */
export async function createContact(ctx: ServiceCtx, tenantId: string, input: CreateContactInput): Promise<LeadResult> {
  const phoneE164 = normalizePhoneOrThrow(input.phone);
  const [existing] = await ctx.db
    .select({ id: contacts.id })
    .from(contacts)
    .where(and(eq(contacts.tenantId, tenantId), eq(contacts.phoneE164, phoneE164)));
  if (existing) throw conflict('Já existe um contato com este telefone', { contactId: existing.id });

  const registration = normalizeRegistrationFields(input);
  if (registration.cpf) {
    const [byCpf] = await ctx.db
      .select({ id: contacts.id })
      .from(contacts)
      .where(and(eq(contacts.tenantId, tenantId), eq(contacts.cpf, registration.cpf)));
    if (byCpf) throw conflict('Já existe um contato com este CPF', { contactId: byCpf.id });
  }

  try {
    const result = await ingestLead(ctx, {
      tenantId,
      phone: phoneE164,
      name: input.name,
      email: input.email,
      city: input.city,
      contactExtra: {
        ...registration,
        ...(input.tags?.length ? { tags: [...new Set(input.tags.map((t) => t.trim()).filter(Boolean))] } : {}),
      },
      attribution: { source: 'unknown', raw: { origin: 'manual' } },
    });
    if (!result.created.contact) throw conflict('Já existe um contato com este telefone', { contactId: result.contact.id });
    return result;
  } catch (err) {
    const code = pgErrorCode(err);
    if (code === PG.uniqueViolation) throw conflict('Já existe um contato com este CPF');
    if (code === PG.checkViolation) throw new AppError('UNPROCESSABLE', 'Dados do contato inválidos');
    throw err;
  }
}

export async function updateContact(ctx: ServiceCtx, tenantId: string, id: string, input: UpdateContactInput): Promise<Contact> {
  const set: Partial<typeof contacts.$inferInsert> = {};
  if (input.name !== undefined) set.name = input.name?.trim() || null;
  if (input.email !== undefined) set.email = input.email?.trim().toLowerCase() || null;
  if (input.city !== undefined) set.city = input.city?.trim() || null;
  if (input.tags !== undefined) set.tags = [...new Set(input.tags.map((t) => t.trim()).filter(Boolean))];
  Object.assign(set, normalizeRegistrationFields(input));

  if (typeof set.cpf === 'string') {
    const [byCpf] = await ctx.db
      .select({ id: contacts.id })
      .from(contacts)
      .where(and(eq(contacts.tenantId, tenantId), eq(contacts.cpf, set.cpf), ne(contacts.id, id)));
    if (byCpf) throw conflict('Já existe um contato com este CPF', { contactId: byCpf.id });
  }

  let row: Contact;
  let optOutId: string | null;
  try {
    const result = await ctx.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(contacts)
        .set({
          ...set,
          ...(input.optedOut ? { optedOut: true, optedOutAt: sql`coalesce(${contacts.optedOutAt}, now())` } : {}),
          updatedAt: sql`now()`,
        })
        .where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, id)))
        .returning();
      if (!updated) throw notFound('Contato');
      const idOutbox = input.optedOut ? await addOutboxEvent(tx, gatewayOptOutEvent(tenantId, updated.phoneE164)) : null;
      return { updated, idOutbox };
    });
    row = result.updated;
    optOutId = result.idOutbox;
  } catch (err) {
    const code = pgErrorCode(err);
    if (code === PG.uniqueViolation) throw conflict('Já existe um contato com este CPF');
    if (code === PG.checkViolation) throw new AppError('UNPROCESSABLE', 'Dados do contato inválidos');
    throw err;
  }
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
