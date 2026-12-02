/**
 * Cerebro's time zone — the one every schedule runs in and every server-side
 * time string is written in.
 *
 * Every schedule in Cerebro stores a wall-clock time ("03:00", "Sundays at
 * 04:00"), and every scheduler checks it with the process's local time
 * (Date#getHours, the `cron` package's local zone). So the whole app follows one
 * setting: `process.env.TZ`. Node re-reads it whenever it is assigned, so this
 * module sets it at boot and again when an admin changes the zone in Settings.
 *
 * Precedence: the `app.timezone` setting (Settings → General) > CEREBRO_TIMEZONE
 * > TZ from the container > America/Chicago. A bare UTC from the container is
 * treated as "not chosen" — that is the Docker default, not a decision.
 */

export const DEFAULT_TIMEZONE = 'America/Chicago';
export const TIMEZONE_SETTING_KEY = 'app.timezone';

/** True when the runtime knows this IANA zone name. */
export function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz.trim() || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const isBareUtc = (tz: string) => /^(utc|etc\/utc|gmt|etc\/gmt|z|zulu|universal|etc\/universal|:?\/etc\/localtime)$/i.test(tz.trim());

/** The zone from the environment, used until (or unless) one is saved in Settings. */
export function envTimeZone(env: NodeJS.ProcessEnv = process.env): { timeZone: string; source: 'env' | 'default' } {
  const explicit = env.CEREBRO_TIMEZONE?.trim();
  if (explicit && isValidTimeZone(explicit)) return { timeZone: explicit, source: 'env' };
  const tz = env.TZ?.trim();
  if (tz && !isBareUtc(tz) && isValidTimeZone(tz)) return { timeZone: tz, source: 'env' };
  return { timeZone: DEFAULT_TIMEZONE, source: 'default' };
}

/** Make `tz` the process's local zone. Returns the zone actually in effect. */
export function applyTimeZone(tz: string): string {
  if (!isValidTimeZone(tz)) return currentTimeZone();
  process.env.TZ = tz;
  return tz;
}

/** The zone schedules run in right now. */
export function currentTimeZone(): string {
  const tz = process.env.TZ?.trim();
  return tz && isValidTimeZone(tz) ? tz : Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

/** Short zone name at `at`, e.g. "CST" in winter and "CDT" in summer. */
export function zoneAbbrev(at: Date = new Date(), tz: string = currentTimeZone()): string {
  try {
    const part = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' }).formatToParts(at).find((p) => p.type === 'timeZoneName');
    return part?.value ?? tz;
  } catch {
    return tz;
  }
}

/** UTC offset at `at` in minutes (Chicago: -360 in winter, -300 in summer). */
export function zoneOffsetMinutes(at: Date = new Date(), tz: string = currentTimeZone()): number {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return Math.round((asUtc - Math.floor(at.getTime() / 1000) * 1000) / 60_000);
}

/** "UTC−6" / "UTC+5:30". */
export function formatOffset(mins: number): string {
  const sign = mins < 0 ? '−' : '+';
  const a = Math.abs(mins);
  return `UTC${sign}${Math.floor(a / 60)}${a % 60 ? `:${String(a % 60).padStart(2, '0')}` : ''}`;
}

/** Wall-clock time label used in schedule sentences, e.g. "04:00 CST". */
export function wallTimeLabel(hour: number, minute: number, at: Date = new Date()): string {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')} ${zoneAbbrev(at)}`;
}

/** The minute `now` falls in, as an integer — a dedupe key that DST can't repeat. */
export const minuteSlot = (now: Date): number => Math.floor(now.getTime() / 60_000);

const pad2 = (n: number) => String(n).padStart(2, '0');

/** "2026-12-01" — the calendar day in Cerebro's time zone (not UTC's). */
export function localDay(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** "2026-12-01 21:00 CST" — a timestamp for messages, alerts and connector detail rows. */
export function localDateTime(d: Date): string {
  return `${localDay(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())} ${zoneAbbrev(d)}`;
}
