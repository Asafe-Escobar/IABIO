/**
 * Pluggable calendar: the CRM's own agenda (appointments) or Google Calendar (OAuth connection
 * kept encrypted by the API). The CRM appointment is always created, so reminders and the panel
 * work the same with either provider; Google adds its busy times and mirrors the event.
 */
import { getLocalParts, parseHHMM, zonedTimeToUtc } from '@crm/shared';

export interface Interval {
  start: Date;
  end: Date;
}

export interface UpcomingAppointment {
  id: string;
  start: string;
  durationMinutes: number;
  status: string;
  type?: string | null;
  title?: string | null;
  externalEventId?: string | null;
}

export class SlotTakenError extends Error {
  constructor(message = 'slot taken') {
    super(message);
    this.name = 'SlotTakenError';
  }
}

/** API routes the internal agenda uses (contract with the API, /internal). */
export interface CalendarApi {
  calendarBusy(tenantId: string, from: Date, to: Date): Promise<Interval[]>;
  /** 409 SLOT_TAKEN -> SlotTakenError. */
  createAppointment(
    tenantId: string,
    input: {
      contactId: string;
      opportunityId: string;
      start: string;
      durationMinutes: number;
      type: string;
      title: string;
      externalEventId?: string;
      source: 'ai';
    },
  ): Promise<{ id: string }>;
  /** 409 -> SlotTakenError, 404 when it is not this tenant's. */
  updateAppointment(
    tenantId: string,
    id: string,
    input: { start?: string; status?: 'confirmed' | 'cancelled'; externalEventId?: string },
  ): Promise<{ id: string; start: string; status: string }>;
  /** Google access token (the API refreshes it); null when Google is not connected. */
  calendarToken?(tenantId: string): Promise<{ accessToken: string; calendarId: string } | null>;
}

export interface CalendarProvider {
  readonly kind: 'internal' | 'google';
  busy(from: Date, to: Date): Promise<Interval[]>;
  book(input: { contactId: string; opportunityId: string; start: Date; durationMinutes: number; type: string; title: string }): Promise<{ id: string }>;
  reschedule(appointment: UpcomingAppointment, start: Date, durationMinutes: number): Promise<void>;
  cancel(appointment: UpcomingAppointment): Promise<void>;
  confirm(appointment: UpcomingAppointment): Promise<void>;
}

export class InternalCalendar implements CalendarProvider {
  readonly kind: 'internal' | 'google' = 'internal';
  constructor(
    protected readonly api: CalendarApi,
    protected readonly tenantId: string,
  ) {}

  busy(from: Date, to: Date) {
    return this.api.calendarBusy(this.tenantId, from, to);
  }

  book(input: Parameters<CalendarProvider['book']>[0], externalEventId?: string) {
    return this.api.createAppointment(this.tenantId, {
      contactId: input.contactId,
      opportunityId: input.opportunityId,
      start: input.start.toISOString(),
      durationMinutes: input.durationMinutes,
      type: input.type,
      title: input.title,
      ...(externalEventId ? { externalEventId } : {}),
      source: 'ai',
    });
  }

  async reschedule(appointment: UpcomingAppointment, start: Date, _durationMinutes: number) {
    await this.api.updateAppointment(this.tenantId, appointment.id, { start: start.toISOString() });
  }

  async cancel(appointment: UpcomingAppointment) {
    await this.api.updateAppointment(this.tenantId, appointment.id, { status: 'cancelled' });
  }

  async confirm(appointment: UpcomingAppointment) {
    await this.api.updateAppointment(this.tenantId, appointment.id, { status: 'confirmed' });
  }
}

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;
const GCAL = 'https://www.googleapis.com/calendar/v3';

/**
 * Google Calendar over its REST API with a short-lived token from the API. Event bodies carry only
 * a neutral title (no lead name, phone or health data).
 */
export class GoogleCalendar extends InternalCalendar {
  override readonly kind = 'google' as const;
  constructor(
    api: CalendarApi,
    tenantId: string,
    private readonly fetchFn: FetchLike = fetch,
  ) {
    super(api, tenantId);
  }

  private async token() {
    const t = await this.api.calendarToken?.(this.tenantId);
    if (!t) throw new Error('Google Calendar is not connected');
    return t;
  }

  private async gcal(method: string, path: string, body?: unknown): Promise<unknown> {
    const { accessToken } = await this.token();
    const res = await this.fetchFn(`${GCAL}${path}`, {
      method,
      headers: { authorization: `Bearer ${accessToken}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok && !(method === 'DELETE' && (res.status === 404 || res.status === 410))) {
      throw new Error(`Google Calendar ${method} ${path.split('?')[0]} -> ${res.status}`);
    }
    return res.status === 204 ? null : res.json().catch(() => null);
  }

  override async busy(from: Date, to: Date): Promise<Interval[]> {
    const { calendarId } = await this.token();
    const [crm, google] = await Promise.all([
      super.busy(from, to),
      this.gcal('POST', '/freeBusy', { timeMin: from.toISOString(), timeMax: to.toISOString(), items: [{ id: calendarId }] }) as Promise<{
        calendars?: Record<string, { busy?: { start: string; end: string }[]; errors?: unknown[] }>;
      }>,
    ]);
    const cal = google?.calendars?.[calendarId];
    if (!cal || cal.errors?.length) throw new Error('Google Calendar freeBusy failed');
    return [...crm, ...(cal.busy ?? []).map((b) => ({ start: new Date(b.start), end: new Date(b.end) }))];
  }

  private cal = async () => encodeURIComponent((await this.token()).calendarId);

  override async book(input: Parameters<CalendarProvider['book']>[0]): Promise<{ id: string }> {
    const end = new Date(input.start.getTime() + input.durationMinutes * 60_000);
    const event = (await this.gcal('POST', `/calendars/${await this.cal()}/events`, {
      summary: input.title,
      start: { dateTime: input.start.toISOString() },
      end: { dateTime: end.toISOString() },
    })) as { id: string };
    try {
      return await super.book(input, event.id);
    } catch (err) {
      // The CRM refused (slot taken): do not leave an orphan event in Google.
      await this.gcal('DELETE', `/calendars/${await this.cal()}/events/${encodeURIComponent(event.id)}`).catch(() => undefined);
      throw err;
    }
  }

  override async reschedule(appointment: UpcomingAppointment, start: Date, durationMinutes: number) {
    await super.reschedule(appointment, start, durationMinutes);
    if (appointment.externalEventId) {
      const end = new Date(start.getTime() + durationMinutes * 60_000);
      await this.gcal('PATCH', `/calendars/${await this.cal()}/events/${encodeURIComponent(appointment.externalEventId)}`, {
        start: { dateTime: start.toISOString() },
        end: { dateTime: end.toISOString() },
      });
    }
  }

  override async cancel(appointment: UpcomingAppointment) {
    await super.cancel(appointment);
    if (appointment.externalEventId) {
      await this.gcal('DELETE', `/calendars/${await this.cal()}/events/${encodeURIComponent(appointment.externalEventId)}`);
    }
  }
}

export interface SlotQuery {
  businessHours: { start: string; end: string; weekdays: readonly number[] };
  timezone: string;
  from: Date;
  to: Date;
  durationMinutes: number;
  busy: readonly Interval[];
  now: Date;
  minNoticeMinutes: number;
  /** Local hour range filter (morning/afternoon/evening). */
  period?: { fromHour: number; toHour: number };
  limit?: number;
  stepMinutes?: number;
}

/** Free slots inside business hours, after the minimum notice, not overlapping busy times. */
export function computeSlots(q: SlotQuery): Interval[] {
  const out: Interval[] = [];
  const step = q.stepMinutes ?? 30;
  const open = parseHHMM(q.businessHours.start);
  const close = parseHHMM(q.businessHours.end);
  const earliest = Math.max(q.from.getTime(), q.now.getTime() + q.minNoticeMinutes * 60_000);
  const limit = q.limit ?? 6;
  // Walk local days from `from` to `to`.
  const start = getLocalParts(q.from, q.timezone);
  for (let d = 0; d < 62 && out.length < limit; d++) {
    const dayUtc = zonedTimeToUtc({ year: start.year, month: start.month, day: start.day + d, hour: 12, minute: 0 }, q.timezone);
    if (dayUtc.getTime() > q.to.getTime() + 24 * 3600_000) break;
    const local = getLocalParts(dayUtc, q.timezone);
    if (!q.businessHours.weekdays.includes(local.weekday)) continue;
    for (let m = open; m + q.durationMinutes <= close && out.length < limit; m += step) {
      const hour = Math.floor(m / 60);
      if (q.period && (hour < q.period.fromHour || hour >= q.period.toHour)) continue;
      const s = zonedTimeToUtc({ year: local.year, month: local.month, day: local.day, hour, minute: m % 60 }, q.timezone);
      const e = new Date(s.getTime() + q.durationMinutes * 60_000);
      if (s.getTime() < earliest || s.getTime() > q.to.getTime()) continue;
      if (q.busy.some((b) => s < b.end && e > b.start)) continue;
      out.push({ start: s, end: e });
    }
  }
  return out;
}

const WEEKDAY_PT = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];

/** "sexta, 26/12 às 10:00" in the tenant's timezone. */
export function formatSlot(date: Date, timezone: string): string {
  const p = getLocalParts(date, timezone);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${WEEKDAY_PT[p.weekday]}, ${two(p.day)}/${two(p.month)} às ${two(p.hour)}:${two(p.minute)}`;
}
