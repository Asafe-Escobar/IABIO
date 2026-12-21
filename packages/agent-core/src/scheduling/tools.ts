/**
 * Scheduling tools in the conversation: availability, book, reschedule, cancel and confirm.
 * The model never invents a time: it books only a slot code (H1..H6) that get_availability
 * returned in this turn, and only appointments of this contact can be changed.
 */
import type Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';
import { computeSlots, formatSlot, SlotTakenError, type CalendarProvider, type Interval, type UpcomingAppointment } from './calendar.js';

export interface SchedulingSettings {
  durationMinutes: number;
  minNoticeMinutes: number;
  horizonDays: number;
  appointmentType: string;
}

export const DEFAULT_SCHEDULING: SchedulingSettings = { durationMinutes: 30, minNoticeMinutes: 120, horizonDays: 14, appointmentType: 'first_visit' };

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const getAvailabilityInput = z.strictObject({
  from_date: date.optional().describe('Primeiro dia (AAAA-MM-DD, no fuso da empresa). Omita para a partir de hoje.'),
  to_date: date.optional().describe('Último dia (AAAA-MM-DD). Omita para os próximos dias.'),
  period: z.enum(['manha', 'tarde', 'noite', 'qualquer']).optional().describe('Preferência do lead.'),
});
const slotCode = z.string().regex(/^H\d{1,2}$/).describe('Código do horário devolvido por get_availability neste turno, ex.: H2.');
const appointmentId = z.string().min(1).describe('id da consulta, das consultas do lead no contexto.');
export const bookMeetingInput = z.strictObject({ slot: slotCode });
export const rescheduleMeetingInput = z.strictObject({ appointment_id: appointmentId, slot: slotCode });
export const cancelMeetingInput = z.strictObject({ appointment_id: appointmentId });
export const confirmAttendanceInput = z.strictObject({ appointment_id: appointmentId });

const SPECS = [
  {
    name: 'book_meeting',
    description:
      'Agenda o horário escolhido. Só chame depois de o lead confirmar exatamente esse horário, usando o código que get_availability devolveu. Diga ao lead só o que a ferramenta confirmar.',
    schema: bookMeetingInput,
  },
  {
    name: 'cancel_meeting',
    description: 'Cancela uma consulta do lead. Só chame depois de o lead pedir ou confirmar o cancelamento.',
    schema: cancelMeetingInput,
  },
  {
    name: 'confirm_attendance',
    description: 'Registra que o lead confirmou presença na consulta (ex.: respondeu "sim" ao lembrete).',
    schema: confirmAttendanceInput,
  },
  {
    name: 'get_availability',
    description:
      'Consulta horários livres na agenda da empresa e devolve até 6 opções com código (H1, H2...). Use quando o lead quiser agendar ou remarcar. Ofereça 2 ou 3 opções; nunca proponha horário que não veio daqui.',
    schema: getAvailabilityInput,
  },
  {
    name: 'reschedule_meeting',
    description: 'Remarca uma consulta do lead para um horário de get_availability. Só chame depois de o lead confirmar o novo horário.',
    schema: rescheduleMeetingInput,
  },
] as const;

export const SCHEDULING_TOOL_NAMES = new Set<string>(SPECS.map((s) => s.name));

export const SCHEDULING_TOOL_DEFINITIONS: Anthropic.Beta.BetaTool[] = SPECS.map((t) => ({
  name: t.name,
  description: t.description,
  strict: true,
  input_schema: { required: [], ...zodOutputFormat(t.schema).schema, type: 'object' as const },
}));

export interface SchedulingState {
  offered: Map<string, Interval>;
  booked: boolean;
  /** get_availability was called in this turn (abandoned-scheduling follow-up uses it). */
  askedAvailability: boolean;
}

export const newSchedulingState = (): SchedulingState => ({ offered: new Map(), booked: false, askedAvailability: false });

export interface SchedulingRuntime {
  calendar: CalendarProvider;
  settings: SchedulingSettings;
  businessHours: { start: string; end: string; weekdays: readonly number[] } | undefined;
  timezone: string;
  now: Date;
  contactId: string;
  opportunityId: string;
  companyName: string;
  appointments: readonly UpcomingAppointment[];
  state: SchedulingState;
}

const PERIODS = { manha: { fromHour: 0, toHour: 12 }, tarde: { fromHour: 12, toHour: 18 }, noite: { fromHour: 18, toHour: 24 } } as const;
const err = (content: string) => ({ content, isError: true });
const invalid = (e: z.ZodError) => err(`Entrada inválida: ${e.issues.map((i) => i.message).join('; ')}`);

function dayStart(d: string, timezone: string, end = false): Date {
  const [y, m, day] = d.split('-').map(Number) as [number, number, number];
  // Local midnight (or end of day) -> UTC.
  const base = Date.UTC(y, m - 1, day, end ? 23 : 0, end ? 59 : 0);
  const offset = new Date(new Date(base).toLocaleString('en-US', { timeZone: timezone })).getTime() - new Date(new Date(base).toLocaleString('en-US', { timeZone: 'UTC' })).getTime();
  return new Date(base - offset);
}

export async function executeSchedulingTool(rt: SchedulingRuntime, name: string, input: unknown): Promise<{ content: string; isError: boolean }> {
  const findAppt = (id: string) => rt.appointments.find((a) => a.id === id);
  const slot = (code: string) => rt.state.offered.get(code);
  try {
    switch (name) {
      case 'get_availability': {
        const p = getAvailabilityInput.safeParse(input);
        if (!p.success) return invalid(p.error);
        if (!rt.businessHours) return err('A empresa não configurou o horário de atendimento. Ofereça passar para o time agendar (handoff_to_human).');
        rt.state.askedAvailability = true;
        const from = p.data.from_date ? dayStart(p.data.from_date, rt.timezone) : rt.now;
        const horizon = new Date(rt.now.getTime() + rt.settings.horizonDays * 86_400_000);
        const to = p.data.to_date ? new Date(Math.min(dayStart(p.data.to_date, rt.timezone, true).getTime(), horizon.getTime())) : horizon;
        if (to <= from) return err(`Só consigo ver até ${rt.settings.horizonDays} dias à frente.`);
        const busy = await rt.calendar.busy(from, to);
        const period = p.data.period && p.data.period !== 'qualquer' ? PERIODS[p.data.period] : undefined;
        const slots = computeSlots({
          businessHours: rt.businessHours,
          timezone: rt.timezone,
          from,
          to,
          durationMinutes: rt.settings.durationMinutes,
          busy,
          now: rt.now,
          minNoticeMinutes: rt.settings.minNoticeMinutes,
          ...(period ? { period } : {}),
        });
        if (slots.length === 0) return { content: 'Nenhum horário livre nesse período. Pergunte outro dia ou período.', isError: false };
        rt.state.offered.clear();
        const lines = slots.map((s, i) => {
          rt.state.offered.set(`H${i + 1}`, s);
          return `H${i + 1}: ${formatSlot(s.start, rt.timezone)}`;
        });
        return { content: `Horários livres (${rt.settings.durationMinutes} min):\n${lines.join('\n')}`, isError: false };
      }
      case 'book_meeting': {
        const p = bookMeetingInput.safeParse(input);
        if (!p.success) return invalid(p.error);
        const s = slot(p.data.slot);
        if (!s) return err('Esse código não veio de get_availability neste turno. Consulte os horários de novo.');
        const booked = await rt.calendar.book({
          contactId: rt.contactId,
          opportunityId: rt.opportunityId,
          start: s.start,
          durationMinutes: rt.settings.durationMinutes,
          type: rt.settings.appointmentType,
          title: `Consulta - ${rt.companyName}`,
        });
        rt.state.booked = true;
        return { content: `Agendado: ${formatSlot(s.start, rt.timezone)} (id ${booked.id}).`, isError: false };
      }
      case 'reschedule_meeting': {
        const p = rescheduleMeetingInput.safeParse(input);
        if (!p.success) return invalid(p.error);
        const a = findAppt(p.data.appointment_id);
        if (!a) return err('Essa consulta não é deste lead.');
        const s = slot(p.data.slot);
        if (!s) return err('Esse código não veio de get_availability neste turno. Consulte os horários de novo.');
        await rt.calendar.reschedule(a, s.start, a.durationMinutes || rt.settings.durationMinutes);
        rt.state.booked = true;
        return { content: `Remarcado para ${formatSlot(s.start, rt.timezone)}.`, isError: false };
      }
      case 'cancel_meeting': {
        const p = cancelMeetingInput.safeParse(input);
        if (!p.success) return invalid(p.error);
        const a = findAppt(p.data.appointment_id);
        if (!a) return err('Essa consulta não é deste lead.');
        await rt.calendar.cancel(a);
        return { content: `Consulta de ${formatSlot(new Date(a.start), rt.timezone)} cancelada.`, isError: false };
      }
      case 'confirm_attendance': {
        const p = confirmAttendanceInput.safeParse(input);
        if (!p.success) return invalid(p.error);
        const a = findAppt(p.data.appointment_id);
        if (!a) return err('Essa consulta não é deste lead.');
        await rt.calendar.confirm(a);
        return { content: `Presença confirmada para ${formatSlot(new Date(a.start), rt.timezone)}.`, isError: false };
      }
      default:
        return err(`Ferramenta desconhecida: ${name}`);
    }
  } catch (e) {
    if (e instanceof SlotTakenError) return err('Esse horário acabou de ser ocupado. Consulte os horários de novo e ofereça outro.');
    return err('A agenda não respondeu agora. Não confirme nada ao lead; diga que vai verificar com o time.');
  }
}
