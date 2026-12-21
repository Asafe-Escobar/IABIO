/**
 * Proactive messages, always through the API (/internal) and the gateway queue (OutboundQueue):
 * - appointment reminders 24h and 2h before (fixed text, no model), only to contacts that already
 *   talked to the number; the API selects them and the gateway applies hours, ramp and opt-out;
 * - follow-ups of a stalled lead or an abandoned scheduling: at most 2 in 72h, 08-20h
 *   (evaluateFollowup here and again in the API). Text by the fast model, checked by the
 *   deterministic review (clinical guard included), with a fixed fallback.
 */
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { evaluateFollowup, type ConversationStatus, type FollowupBlockReason, type PipelineStage } from '@crm/shared';
import { z } from 'zod';
import { asProvider, type AiClient } from './ai/provider.js';
import { transcript } from './memory.js';
import { deterministicReview } from './output.js';
import type { AgentApi } from './ports.js';
import { parseAgentProfile } from './profile.js';
import { formatSlot } from './scheduling/calendar.js';

// ---------------------------------------------------------------------------
// Reminders
// ---------------------------------------------------------------------------

export interface DueReminder {
  appointmentId: string;
  tenantId: string;
  conversationId: string;
  start: string;
  timezone: string;
  kind: '24h' | '2h';
  companyName?: string | null;
}

export interface ReminderApi {
  dueReminders(from: Date, to: Date): Promise<DueReminder[]>;
  /** POST replies with kind 'reminder'; idempotent by dedupeKey. */
  sendReminder(tenantId: string, conversationId: string, input: { messages: string[]; dedupeKey: string }): Promise<{ created: boolean }>;
}

export const reminderDedupeKey = (appointmentId: string, kind: DueReminder['kind']) => `reminder__${appointmentId}__${kind}`;

export function reminderText(r: DueReminder): string {
  const at = formatSlot(new Date(r.start), r.timezone);
  const where = r.companyName ? ` na ${r.companyName}` : '';
  if (r.kind === '24h') {
    return `Oi! Passando para lembrar da sua consulta${where}: ${at}. Você confirma presença? Se precisar remarcar, é só me dizer.`;
  }
  const hour = at.slice(at.lastIndexOf(' às ') + 4);
  return `Oi! Sua consulta${where} é hoje às ${hour}. Te esperamos! Se tiver algum imprevisto, me avise por aqui.`;
}

/** Sends the reminders due in [from, to). One failure does not stop the others. */
export async function processReminders(api: ReminderApi, from: Date, to: Date): Promise<{ sent: number; failed: number }> {
  let sent = 0;
  let failed = 0;
  for (const r of await api.dueReminders(from, to)) {
    try {
      const res = await api.sendReminder(r.tenantId, r.conversationId, { messages: [reminderText(r)], dedupeKey: reminderDedupeKey(r.appointmentId, r.kind) });
      if (res.created) sent++;
    } catch {
      failed++;
    }
  }
  return { sent, failed };
}

// ---------------------------------------------------------------------------
// Follow-ups
// ---------------------------------------------------------------------------

export type FollowupReason = 'stalled' | 'abandoned_scheduling';

export interface FollowupContext {
  optedOut: boolean;
  followupsPaused: boolean;
  conversationStatus: ConversationStatus;
  leadInboundCount: number;
  otherFollowupTimes: string[];
  stage: PipelineStage;
  timezone: string;
  lastMessage: { id: string; direction: 'inbound' | 'outbound'; createdAt: string } | null;
  upcomingAppointment: boolean;
}

export class FollowupRefusedError extends Error {
  constructor(readonly reason: string) {
    super(`follow-up refused: ${reason}`);
    this.name = 'FollowupRefusedError';
  }
}

export interface FollowupApi {
  followupContext(tenantId: string, conversationId: string): Promise<FollowupContext>;
  /** 409 FOLLOWUP_REFUSED -> FollowupRefusedError(reason). */
  createFollowup(
    tenantId: string,
    input: { conversationId: string; opportunityId: string; attemptNumber: 1 | 2; dueAt: string; text: string; dedupeKey: string; reason: FollowupReason },
  ): Promise<{ id: string; messageId?: string | null }>;
}

export interface FollowupJob {
  tenantId: string;
  conversationId: string;
  opportunityId: string;
  /** The last message when the follow-up was planned: anything newer cancels it. */
  afterMessageId: string;
  attemptNumber: 1 | 2;
  reason: FollowupReason;
}

/** Delay of each attempt after the planning message (both inside the 72h window). */
export const FOLLOWUP_DELAYS_MS: Record<FollowupReason, Record<1 | 2, number>> = {
  abandoned_scheduling: { 1: 3 * 3_600_000, 2: 24 * 3_600_000 },
  stalled: { 1: 24 * 3_600_000, 2: 24 * 3_600_000 },
};

export const followupDedupeKey = (j: Pick<FollowupJob, 'conversationId' | 'afterMessageId' | 'attemptNumber'>) =>
  `followup__${j.conversationId}__${j.afterMessageId}__${j.attemptNumber}`;

export const FOLLOWUP_PROMPT_VERSION = 'f1';
const FOLLOWUP_SYSTEM = `Você escreve UMA mensagem curta de retomada no WhatsApp, em nome da assistente virtual da empresa, para um lead que parou de responder.
Regras:
- Uma ou duas frases, tom leve e natural, sem pressão, sem emojis em excesso, sem markdown e sem links.
- Retome o assunto da conversa com uma pergunta simples que facilite a resposta.
- Agendamento abandonado: ofereça ver os horários de novo; não cite horários específicos.
- Nunca cite preço, prazo, desconto ou condição. Nunca dê orientação de saúde, diagnóstico, remédio ou dose.
- Nunca diga que é humano. Não repita mensagens já enviadas.`;

const followupOutput = z.object({ message: z.string().min(1).max(400) });
const followupFormat = zodOutputFormat(followupOutput);

export const FOLLOWUP_FALLBACK: Record<FollowupReason, string> = {
  stalled: 'Oi! Ficou alguma dúvida do que conversamos? Sigo por aqui.',
  abandoned_scheduling: 'Oi! A gente não chegou a fechar o horário. Quer que eu veja as opções de novo?',
};

export type FollowupOutcome =
  | { status: 'sent'; followupId: string; messageId?: string | null; next?: FollowupJob }
  | { status: 'skipped'; reason: FollowupBlockReason | 'lead_replied' | 'conversation_moved' | 'has_appointment' | string }
  | { status: 'reschedule'; at: Date };

export interface FollowupDeps {
  client: AiClient;
  api: AgentApi & FollowupApi;
  fastModel: string;
  now?: () => Date;
}

export async function processFollowup(deps: FollowupDeps, job: FollowupJob): Promise<FollowupOutcome> {
  const now = deps.now?.() ?? new Date();
  const fc = await deps.api.followupContext(job.tenantId, job.conversationId);
  if (!fc.lastMessage || fc.lastMessage.id !== job.afterMessageId) {
    return { status: 'skipped', reason: fc.lastMessage?.direction === 'inbound' ? 'lead_replied' : 'conversation_moved' };
  }
  if (fc.upcomingAppointment) return { status: 'skipped', reason: 'has_appointment' };
  const decision = evaluateFollowup({
    dueAt: now,
    contact: { optedOut: fc.optedOut },
    instance: { followupsPaused: fc.followupsPaused },
    conversationStatus: fc.conversationStatus,
    leadInboundCount: fc.leadInboundCount,
    otherFollowupTimes: fc.otherFollowupTimes.map((t) => new Date(t)),
    stage: fc.stage,
    timezone: fc.timezone,
  });
  if (!decision.allowed) {
    if (decision.reason === 'outside_allowed_hours' && decision.nextAllowedAt) return { status: 'reschedule', at: decision.nextAllowedAt };
    return { status: 'skipped', reason: decision.reason };
  }

  const text = await writeFollowup(deps, job);
  let created: { id: string; messageId?: string | null };
  try {
    created = await deps.api.createFollowup(job.tenantId, {
      conversationId: job.conversationId,
      opportunityId: job.opportunityId,
      attemptNumber: job.attemptNumber,
      dueAt: now.toISOString(),
      text,
      dedupeKey: followupDedupeKey(job),
      reason: job.reason,
    });
  } catch (err) {
    if (err instanceof FollowupRefusedError) return { status: 'skipped', reason: err.reason };
    throw err;
  }
  const next: FollowupJob | undefined =
    job.attemptNumber === 1 && created.messageId ? { ...job, attemptNumber: 2, afterMessageId: created.messageId } : undefined;
  return { status: 'sent', followupId: created.id, messageId: created.messageId ?? null, ...(next ? { next } : {}) };
}

async function writeFollowup(deps: FollowupDeps, job: FollowupJob): Promise<string> {
  const fallback = FOLLOWUP_FALLBACK[job.reason];
  try {
    const ctx = await deps.api.getContext(job.tenantId, job.conversationId);
    const profile = parseAgentProfile(ctx.tenant.profile);
    const recentAi = ctx.messages.filter((m) => m.direction === 'outbound' && m.author === 'ai' && m.text).map((m) => m.text!).slice(-5);
    const res = await asProvider(deps.client).structured({
      model: deps.fastModel,
      maxTokens: 2000,
      effort: 'low',
      name: 'followup',
      schema: followupFormat.schema,
      system: FOLLOWUP_SYSTEM,
      user: `<empresa>${profile.companyName}</empresa>\n<assistente>${profile.persona.name}</assistente>\n<motivo>${job.reason === 'abandoned_scheduling' ? 'agendamento abandonado' : 'lead parado'}</motivo>\n<tentativa>${job.attemptNumber} de 2</tentativa>\n\n<conversa>\n${transcript(ctx.messages.slice(-12))}\n</conversa>`,
    });
    if (!res.text) return fallback;
    const message = followupFormat.parse(res.text).message.trim();
    const rejected = deterministicReview({ messages: [message] }, { firstReply: false, recentAiMessages: recentAi });
    return rejected ? fallback : message;
  } catch {
    return fallback;
  }
}

/** The follow-up to plan after an AI reply, or null (feature off, handoff, booked). */
export function planFollowup(
  input: { tenantId: string; conversationId: string; opportunityId: string; lastMessageId: string; status: string; scheduling?: { askedAvailability: boolean; booked: boolean } },
): { job: FollowupJob; delayMs: number } | null {
  if (input.status !== 'replied' || input.scheduling?.booked) return null;
  const reason: FollowupReason = input.scheduling?.askedAvailability ? 'abandoned_scheduling' : 'stalled';
  return {
    job: { tenantId: input.tenantId, conversationId: input.conversationId, opportunityId: input.opportunityId, afterMessageId: input.lastMessageId, attemptNumber: 1, reason },
    delayMs: FOLLOWUP_DELAYS_MS[reason][1],
  };
}
