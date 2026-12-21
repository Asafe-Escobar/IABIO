/**
 * Care chat: the patient talks to the clinic team through the portal (one thread per patient).
 * Patient messages are triaged (clinical terms -> clinical team, otherwise reception) and the
 * team can ask the AI for a reply suggestion grounded on the thread + integrated patient map.
 */
import { and, asc, eq, sql, careMessages, contacts, type DbOrTx } from '@crm/db';
import { triageCareMessage } from '@crm/shared';
import { AppError, notFound } from '../errors.js';
import { rowsOf } from '../lib/db-rows.js';
import { requirePatientContact, type PatientActor } from './patient.js';
import { buildClinicalContext, type TextAiRunner } from './clinical-ai.js';

const clip = (s: string, n = 1000) => (s.length > n ? `${s.slice(0, n)}…` : s);

export async function listPatientCareMessages(db: DbOrTx, actor: PatientActor) {
  const contactId = requirePatientContact(actor);
  return db
    .select({ id: careMessages.id, sender: careMessages.sender, body: careMessages.body, routedTo: careMessages.routedTo, createdAt: careMessages.createdAt })
    .from(careMessages)
    .where(and(eq(careMessages.tenantId, actor.tenantId), eq(careMessages.patientContactId, contactId)))
    .orderBy(asc(careMessages.createdAt))
    .limit(200);
}

export async function sendPatientCareMessage(db: DbOrTx, actor: PatientActor, body: string) {
  const contactId = requirePatientContact(actor);
  const text = body.trim();
  if (!text) throw new AppError('UNPROCESSABLE', 'Escreva uma mensagem');
  if (text.length > 4000) throw new AppError('UNPROCESSABLE', 'Mensagem muito longa (máximo 4000 caracteres)');
  const routedTo = triageCareMessage(text);
  const [row] = await db
    .insert(careMessages)
    .values({ tenantId: actor.tenantId, patientContactId: contactId, sender: 'patient', body: text, routedTo, createdAt: sql`clock_timestamp()` })
    .returning({ id: careMessages.id, sender: careMessages.sender, body: careMessages.body, routedTo: careMessages.routedTo, createdAt: careMessages.createdAt });
  return row!;
}

/** Team inbox: threads of the institution, most recent first (patient name + last message). */
/**
 * Reception (manager/agent) sees only the administrative part of the chat: patient messages
 * routed to reception and replies written by reception users. Clinical content stays with the
 * clinical team (doctor/admin).
 */
const receptionVisible = sql`(m.routed_to = 'reception' or (m.sender = 'team' and exists (
  select 1 from users u where u.tenant_id = m.tenant_id and u.id = m.sender_user_id and u.role in ('manager', 'agent'))))`;

export async function listCareThreads(db: DbOrTx, tenantId: string, opts: { receptionOnly?: boolean } = {}) {
  const rows = await db.execute(sql`
    select m.patient_contact_id as "patientContactId",
           c.name as "patientName",
           max(m.created_at) as "lastAt",
           (array_agg(m.body order by m.created_at desc, m.ctid desc))[1] as "lastBody",
           (array_agg(m.routed_to order by m.created_at desc, m.ctid desc))[1] as "lastRoutedTo",
           count(*) filter (where m.sender = 'patient' and m.routed_to = 'clinical')::int as "clinicalCount",
           count(*)::int as "total"
    from care_messages m
    left join contacts c on c.tenant_id = m.tenant_id and c.id = m.patient_contact_id
    where m.tenant_id = ${tenantId} ${opts.receptionOnly ? sql`and ${receptionVisible}` : sql``}
    group by m.patient_contact_id, c.name
    order by "lastAt" desc
    limit 100
  `);
  return rowsOf<{ patientContactId: string; patientName: string | null; lastAt: Date | string; lastBody: string; lastRoutedTo: string | null; clinicalCount: number; total: number }>(rows);
}

async function assertContactOfTenant(db: DbOrTx, tenantId: string, patientContactId: string) {
  const [c] = await db.select({ id: contacts.id, name: contacts.name }).from(contacts).where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, patientContactId)));
  if (!c) throw notFound('Paciente');
  return c;
}

export async function listCareThreadMessages(db: DbOrTx, tenantId: string, patientContactId: string, opts: { receptionOnly?: boolean } = {}) {
  await assertContactOfTenant(db, tenantId, patientContactId);
  const rows = await db.execute(sql`
    select m.id, m.sender, m.sender_user_id as "senderUserId", m.body, m.routed_to as "routedTo", m.created_at as "createdAt"
    from care_messages m
    where m.tenant_id = ${tenantId} and m.patient_contact_id = ${patientContactId}
      ${opts.receptionOnly ? sql`and ${receptionVisible}` : sql``}
    order by m.created_at asc, m.id
    limit 300
  `);
  return rowsOf<{ id: string; sender: 'patient' | 'team'; senderUserId: string | null; body: string; routedTo: 'clinical' | 'reception' | null; createdAt: Date | string }>(rows).map((r) => ({
    ...r,
    createdAt: new Date(r.createdAt),
  }));
}

export async function sendTeamCareMessage(db: DbOrTx, tenantId: string, patientContactId: string, senderUserId: string, body: string) {
  await assertContactOfTenant(db, tenantId, patientContactId);
  const text = body.trim();
  if (!text) throw new AppError('UNPROCESSABLE', 'Escreva uma resposta');
  if (text.length > 4000) throw new AppError('UNPROCESSABLE', 'Mensagem muito longa (máximo 4000 caracteres)');
  const [row] = await db
    .insert(careMessages)
    .values({ tenantId, patientContactId, sender: 'team', senderUserId, body: text, routedTo: null, createdAt: sql`clock_timestamp()` })
    .returning({ id: careMessages.id, sender: careMessages.sender, senderUserId: careMessages.senderUserId, body: careMessages.body, routedTo: careMessages.routedTo, createdAt: careMessages.createdAt });
  return row!;
}

const CARE_SUGGEST_SYSTEM_PROMPT = [
  'Você ajuda a equipe de uma clínica (recepção e profissionais clínicos) a responder mensagens de pacientes no chat do portal.',
  'Receba a conversa recente e o mapa integrado do paciente. Redija uma sugestão de resposta curta, acolhedora, em português do Brasil, sem diagnosticar, sem prescrever e sem prometer prazos ou preços que não estejam nos dados.',
  'Se a mensagem exigir avaliação clínica, oriente que o profissional responsável vai avaliar; se for administrativa, seja objetiva sobre os próximos passos.',
  'Responda apenas o JSON pedido: answer (texto sugerido), sources (o que embasou) e followUps (perguntas internas úteis para a equipe).',
].join('\n');

export async function buildCareSuggestionInput(db: DbOrTx, tenantId: string, patientContactId: string): Promise<{ id: string; system: string; user: string }> {
  await assertContactOfTenant(db, tenantId, patientContactId);
  const recent = await db
    .select({ sender: careMessages.sender, body: careMessages.body, createdAt: careMessages.createdAt })
    .from(careMessages)
    .where(and(eq(careMessages.tenantId, tenantId), eq(careMessages.patientContactId, patientContactId)))
    .orderBy(asc(careMessages.createdAt))
    .limit(30);
  const context = await buildClinicalContext(db, tenantId, patientContactId);
  const thread = recent.slice(-15).map((m) => `[${m.sender === 'patient' ? 'PACIENTE' : 'EQUIPE'}] ${clip(m.body, 600)}`).join('\n');
  return {
    id: patientContactId,
    system: CARE_SUGGEST_SYSTEM_PROMPT,
    user: `CONVERSA RECENTE:\n${thread || '(sem mensagens)'}\n\nMAPA INTEGRADO DO PACIENTE:\n${clip(context, 6000)}\n\nSugira a próxima resposta da equipe.`,
  };
}
