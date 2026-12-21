import type { AgentSettings } from '../settings.js';
import { GoogleCalendar, InternalCalendar, type CalendarApi, type CalendarProvider } from './calendar.js';
import { DEFAULT_SCHEDULING, type SchedulingSettings } from './tools.js';

export * from './calendar.js';
export * from './tools.js';

/** The tenant's calendar, or null when the AI does not schedule (or the API lacks the routes). */
export function createCalendar(
  settings: AgentSettings,
  api: Partial<CalendarApi>,
  tenantId: string,
  fetchFn?: (input: string, init: RequestInit) => Promise<Response>,
): { calendar: CalendarProvider; settings: SchedulingSettings } | null {
  const cfg = settings.calendar;
  if (!cfg || !api.calendarBusy || !api.createAppointment || !api.updateAppointment) return null;
  const full = api as CalendarApi;
  const calendar = cfg.provider === 'google' && full.calendarToken ? new GoogleCalendar(full, tenantId, fetchFn) : new InternalCalendar(full, tenantId);
  return { calendar, settings: { ...DEFAULT_SCHEDULING, ...cfg } };
}
