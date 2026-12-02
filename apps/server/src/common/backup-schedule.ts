/**
 * Structured backup schedules — dropdowns, never cron. The operator picks a
 * frequency, an optional day, and a time; these helpers decide when that is due,
 * when it next fires, and how to say it in a sentence.
 *
 * Shared by the Backblaze connector's own schedule and by stack backup policies,
 * so "weekly on Sunday at 04:00" means the same thing in both places. All times
 * are wall-clock times in Cerebro's time zone (Settings → General, default
 * America/Chicago) — see common/timezone.ts.
 */

import { wallTimeLabel } from './timezone';

export type BackupFrequency = 'off' | 'daily' | 'weekly' | 'monthly';

export interface BackupSchedule {
  frequency: BackupFrequency;
  /** 0=Sunday … 6=Saturday (weekly). */
  dayOfWeek: number;
  /** 1–28 (monthly) — capped at 28 so every month has the day. */
  dayOfMonth: number;
  hour: number;
  minute: number;
}

export const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/**
 * True when the schedule fires inside the minute `now` falls in.
 *
 * Asks "when is the next run after the end of the previous minute?" rather than
 * comparing clock fields, so daylight saving is handled once, in nextRunAt: a
 * 02:30 run on the spring-forward night (02:30 never happens) fires at 03:30, and
 * a 01:30 run on the fall-back night (01:30 happens twice) fires only the first time.
 */
export function isDue(s: BackupSchedule, now: Date): boolean {
  if (s.frequency === 'off') return false;
  const minuteStart = Math.floor(now.getTime() / 60_000) * 60_000;
  const next = nextRunAt(s, new Date(minuteStart - 1));
  return !!next && next.getTime() >= minuteStart && next.getTime() < minuteStart + 60_000;
}

/** e.g. "Weekly on Sunday at 04:00 CST" — for detail views and run logs. */
export function describeSchedule(s: BackupSchedule, at: Date = new Date()): string {
  if (s.frequency === 'off') return 'off (manual backups only)';
  const time = wallTimeLabel(s.hour, s.minute, nextRunAt(s, at) ?? at);
  if (s.frequency === 'daily') return `Daily at ${time}`;
  if (s.frequency === 'weekly') return `Weekly on ${DAY_NAMES[s.dayOfWeek]} at ${time}`;
  return `Monthly on day ${s.dayOfMonth} at ${time}`;
}

/**
 * The next time this schedule fires after `from`, or null when it is off.
 *
 * Built from calendar fields (year, month, day + n) in Cerebro's time zone, never
 * by adding 24h of milliseconds — days are 23 or 25 hours long around DST. A
 * wall time that doesn't exist (spring forward) resolves to the hour after; one
 * that happens twice (fall back) resolves to the first.
 */
export function nextRunAt(s: BackupSchedule, from: Date = new Date()): Date | null {
  if (s.frequency === 'off') return null;
  const day = (offset: number) => new Date(from.getFullYear(), from.getMonth(), from.getDate() + offset, s.hour, s.minute, 0, 0);

  if (s.frequency === 'daily') {
    for (let i = 0; i < 3; i += 1) {
      const d = day(i);
      if (d > from) return d;
    }
    return null;
  }

  if (s.frequency === 'weekly') {
    for (let i = 0; i < 9; i += 1) {
      const d = day(i);
      if (d > from && new Date(from.getFullYear(), from.getMonth(), from.getDate() + i).getDay() === s.dayOfWeek) return d;
    }
    return null;
  }

  // Monthly: this month's day if it is still ahead, otherwise next month's.
  for (let m = 0; m < 3; m += 1) {
    const d = new Date(from.getFullYear(), from.getMonth() + m, s.dayOfMonth, s.hour, s.minute, 0, 0);
    if (d > from) return d;
  }
  return null;
}

/**
 * How long a schedule leaves between runs, in ms. Used to judge staleness — a
 * daily backup that has not succeeded in three days is a problem, whereas a
 * monthly one is not.
 */
export function intervalMs(s: BackupSchedule): number {
  if (s.frequency === 'daily') return 86_400_000;
  if (s.frequency === 'weekly') return 7 * 86_400_000;
  if (s.frequency === 'monthly') return 31 * 86_400_000;
  return 0;
}
