/**
 * "Chat treinado com o banco de dados": the manager asks questions in natural language and the
 * tenant's AI answers from a live snapshot of the institution's data (users, patients,
 * appointments, pipeline, messages, payments, clinical activity). The snapshot is tenant-scoped
 * and contains only aggregates and operational labels (no phone/e-mail/clinical note text).
 * History is stored per user in ai_chat_messages.
 */
import { aiChatMessages, and, asc, desc, eq, sql } from '@crm/db';
import type { DbOrTx } from '@crm/db';
import { AppError } from '../errors.js';
import { rowsOf } from '../lib/db-rows.js';
import type { TextAiRunner } from './clinical-ai.js';

export const DATA_CHAT_SYSTEM_PROMPT = [
  'Você é o assistente de dados da clínica (gestão). Recebe um resumo atualizado extraído do banco de dados da instituição e responde a pergunta do gestor em português do Brasil.',
  'Regras obrigatórias:',
  '- Responda SOMENTE com base nos DADOS ATUAIS fornecidos; nunca invente números, nomes ou fatos.',
  '- Use os números exatos do resumo e diga quando o dado não existe no resumo.',
  '- Em "sources", liste os blocos do resumo usados (ex.: consultas, pacientes, financeiro).',
  '- Em "followUps", sugira até 3 perguntas úteis de acompanhamento.',
  '- Seja conciso, objetivo e em linguagem de gestão.',
].join('\n');

export async function buildTenantDataSnapshot(db: DbOrTx, tenantId: string): Promise<string> {
  const run = async (q: ReturnType<typeof sql>) => rowsOf<Record<string, unknown>>(await db.execute(q));
  const out: string[] = [];

  const usersRows = await run(sql`select role, coalesce(clinical_specialty, '') as spec, count(*)::int as n from users where tenant_id = ${tenantId} and platform_admin_id is null and active group by role, clinical_specialty`);
  out.push('EQUIPE ATIVA: ' + (usersRows.map((r) => `${r.role}${r.spec ? `/${r.spec}` : ''}=${r.n}`).join(', ') || 'nenhum'));
  const regs = await run(sql`select status, count(*)::int as n from professional_registrations where tenant_id = ${tenantId} group by status`);
  out.push('CADASTROS DE PROFISSIONAIS: ' + (regs.map((r) => `${r.status}=${r.n}`).join(', ') || 'nenhum'));

  const contacts = await run(sql`select count(*)::int as total, count(*) filter (where opted_out)::int as opted_out, count(*) filter (where created_at >= now() - interval '30 days')::int as new30 from contacts where tenant_id = ${tenantId}`);
  const c = contacts[0] ?? {};
  out.push(`PACIENTES/LEADS: total=${c.total ?? 0}, novos_30d=${c.new30 ?? 0}, opt_out=${c.opted_out ?? 0}`);

  const convs = await run(sql`select status, count(*)::int as n from conversations where tenant_id = ${tenantId} group by status`);
  out.push('CONVERSAS WHATSAPP: ' + (convs.map((r) => `${r.status}=${r.n}`).join(', ') || 'nenhuma'));
  const msgs = await run(sql`select direction, delivery_status as st, count(*)::int as n from messages where tenant_id = ${tenantId} and created_at >= now() - interval '30 days' group by direction, delivery_status`);
  out.push('MENSAGENS (30 dias): ' + (msgs.map((r) => `${r.direction}/${r.st}=${r.n}`).join(', ') || 'nenhuma'));

  const opps = await run(sql`select stage, count(*)::int as n from opportunities where tenant_id = ${tenantId} group by stage`);
  out.push('FUNIL: ' + (opps.map((r) => `${r.stage}=${r.n}`).join(', ') || 'vazio'));

  const apptByStatus = await run(sql`select status, count(*)::int as n from appointments where tenant_id = ${tenantId} group by status`);
  out.push('CONSULTAS POR STATUS: ' + (apptByStatus.map((r) => `${r.status}=${r.n}`).join(', ') || 'nenhuma'));
  const upcoming = await run(sql`
    select a.scheduled_at, a.type, a.specialty, a.status, ct.name as patient, u.name as professional
    from appointments a
    left join contacts ct on ct.tenant_id = a.tenant_id and ct.id = a.contact_id
    left join users u on u.tenant_id = a.tenant_id and u.id = a.doctor_user_id
    where a.tenant_id = ${tenantId} and a.scheduled_at >= now() - interval '1 day'
    order by a.scheduled_at asc limit 10`);
  out.push('PRÓXIMAS CONSULTAS: ' + (upcoming.map((r) => `${String(r.scheduled_at).slice(0, 16)} ${r.type} ${r.specialty ?? ''} paciente=${r.patient ?? '—'} profissional=${r.professional ?? '—'} (${r.status})`).join(' | ') || 'nenhuma'));

  const pay = await run(sql`select count(*) filter (where status = 'paid')::int as paid_count, coalesce(sum(amount_cents) filter (where status = 'paid'), 0)::int as paid_cents, count(*) filter (where status = 'pending')::int as pending_count from payments where tenant_id = ${tenantId}`);
  const p = pay[0] ?? {};
  out.push(`FINANCEIRO: pagos=${p.paid_count ?? 0} (total R$ ${(((p.paid_cents as number) ?? 0) / 100).toFixed(2)}), pendentes=${p.pending_count ?? 0}`);

  const clinical = await run(sql`
    select (select count(*) from clinical_notes where tenant_id = ${tenantId} and status = 'validated')::int as notes_validated,
           (select count(*) from clinical_notes where tenant_id = ${tenantId} and status = 'draft')::int as notes_draft,
           (select count(*) from exams where tenant_id = ${tenantId})::int as exams,
           (select count(*) from exams where tenant_id = ${tenantId} and status = 'pending_review')::int as exams_pending,
           (select count(*) from check_ins where tenant_id = ${tenantId} and escalated_to = 'doctor' and handled_at is null)::int as clinical_alerts_open,
           (select count(*) from check_ins where tenant_id = ${tenantId} and escalated_to = 'reception' and handled_at is null)::int as admin_alerts_open,
           (select count(*) from evolution_readings where tenant_id = ${tenantId})::int as evolution_readings,
           (select count(*) from clinical_ai_analyses where tenant_id = ${tenantId})::int as ai_analyses,
           (select count(*) from care_messages where tenant_id = ${tenantId})::int as care_messages`);
  const cl = clinical[0] ?? {};
  out.push(`CLÍNICO: prontuários_validados=${cl.notes_validated ?? 0}, rascunhos=${cl.notes_draft ?? 0}, exames=${cl.exams ?? 0} (aguardando revisão ${cl.exams_pending ?? 0}), alertas_clínicos_abertos=${cl.clinical_alerts_open ?? 0}, alertas_recepção_abertos=${cl.admin_alerts_open ?? 0}, leituras_evolução=${cl.evolution_readings ?? 0}, análises_IA=${cl.ai_analyses ?? 0}, mensagens_paciente_equipe=${cl.care_messages ?? 0}`);

  out.push(`Data/hora de referência (UTC): ${new Date().toISOString()}`);
  const text = out.join('\n');
  return text.length > 8000 ? text.slice(0, 8000) : text;
}

export interface DataChatAnswer {
  id: string;
  answer: string;
  sources: string[];
  followUps: string[];
  model: string;
  createdAt: string;
}

/** Stores the manager question, asks the AI over the live tenant snapshot and stores the answer. */
export async function askDataChat(db: DbOrTx, runner: TextAiRunner, tenantId: string, userId: string, message: string): Promise<DataChatAnswer> {
  const question = message.trim();
  if (!question) throw new AppError('UNPROCESSABLE', 'Escreva sua pergunta');
  await db.insert(aiChatMessages).values({ tenantId, userId, role: 'user', content: question });
  const snapshot = await buildTenantDataSnapshot(db, tenantId);
  let result;
  try {
    result = await runner({ tenantId, system: DATA_CHAT_SYSTEM_PROMPT, user: `DADOS ATUAIS DA CLÍNICA:\n${snapshot}\n\nPERGUNTA DO GESTOR: ${question}` });
  } catch {
    throw new AppError('SERVICE_UNAVAILABLE', 'Não foi possível consultar a IA agora. Verifique a chave e os créditos do provedor de IA em Configuração > Conectores.');
  }
  const [row] = await db
    .insert(aiChatMessages)
    .values({ tenantId, userId, role: 'assistant', content: result.answer, model: result.model, tokensIn: result.tokensIn, tokensOut: result.tokensOut })
    .returning({ id: aiChatMessages.id, createdAt: aiChatMessages.createdAt });
  return { id: row!.id, answer: result.answer, sources: result.sources, followUps: result.followUps, model: result.model, createdAt: row!.createdAt.toISOString() };
}

/** Last messages of the user's chat, oldest first (UI renders as a conversation). */
export async function dataChatHistory(db: DbOrTx, tenantId: string, userId: string) {
  const rows = await db
    .select({ id: aiChatMessages.id, role: aiChatMessages.role, content: aiChatMessages.content, createdAt: aiChatMessages.createdAt })
    .from(aiChatMessages)
    .where(and(eq(aiChatMessages.tenantId, tenantId), eq(aiChatMessages.userId, userId)))
    .orderBy(desc(aiChatMessages.createdAt))
    .limit(50);
  return rows.reverse();
}

export { asc };
