/**
 * Allowed sending window (AGENTS.md section 3.1 item 3): automatic outbound
 * (follow-ups, scheduled returns) only between 08:00 and 20:00 in the
 * tenant's timezone. The window is [start, end): 08:00:00 allowed, 20:00:00 not.
 */
import { DEFAULT_TIMEZONE } from '../types.js';
import { getLocalParts, parseHHMM, zonedTimeToUtc } from './time.js';

export interface AllowedWindow {
  /** "HH:MM", inclusive. */
  start: string;
  /** "HH:MM", exclusive. */
  end: string;
  /** Allowed weekdays (0 = Sunday … 6 = Saturday). Default: every day. */
  weekdays?: readonly number[];
}

export const DEFAULT_ALLOWED_WINDOW: AllowedWindow = { start: '08:00', end: '20:00' };

function validate(window: AllowedWindow): { start: number; end: number } {
  const start = parseHHMM(window.start);
  const end = parseHHMM(window.end);
  if (start >= end) throw new Error(`Invalid window ${window.start}–${window.end}: start must be before end`);
  return { start, end };
}

/** True if `at` falls inside the window in `timeZone`. */
export function isWithinAllowedHours(
  at: Date,
  timeZone: string = DEFAULT_TIMEZONE,
  window: AllowedWindow = DEFAULT_ALLOWED_WINDOW,
): boolean {
  const { start, end } = validate(window);
  const p = getLocalParts(at, timeZone);
  if (window.weekdays && !window.weekdays.includes(p.weekday)) return false;
  const minutes = p.hour * 60 + p.minute + p.second / 60;
  return minutes >= start && minutes < end;
}

/**
 * Earliest instant >= `from` inside the window (returns `from` itself when it
 * is already allowed). Looks ahead up to 8 days.
 */
export function nextAllowedTime(
  from: Date,
  timeZone: string = DEFAULT_TIMEZONE,
  window: AllowedWindow = DEFAULT_ALLOWED_WINDOW,
): Date {
  if (isWithinAllowedHours(from, timeZone, window)) return from;
  const { start } = validate(window);
  const p = getLocalParts(from, timeZone);
  for (let addDays = 0; addDays <= 8; addDays++) {
    // Noon UTC of the candidate local date avoids day-boundary surprises.
    const day = new Date(Date.UTC(p.year, p.month - 1, p.day + addDays, 12));
    const candidate = zonedTimeToUtc(
      {
        year: day.getUTCFullYear(),
        month: day.getUTCMonth() + 1,
        day: day.getUTCDate(),
        hour: Math.floor(start / 60),
        minute: start % 60,
      },
      timeZone,
    );
    if (candidate.getTime() >= from.getTime() && isWithinAllowedHours(candidate, timeZone, window)) return candidate;
  }
  throw new Error('No allowed time found in the next 8 days: check window.weekdays');
}
