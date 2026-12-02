/**
 * Cerebro's time zone in the browser. Every schedule runs in one zone (Settings →
 * Time zone, default America/Chicago), so every time on screen is shown in that
 * zone too — whatever zone the viewing computer happens to be in.
 *
 * loadAppTimeZone() runs once before the app renders. It makes the zone the
 * default for Date#toLocaleString / toLocaleDateString / toLocaleTimeString, so
 * the dozens of places that already format with those follow it with no change.
 */
import { useSyncExternalStore } from 'react';
import { DEFAULT_APP_TIMEZONE, type AppTimeZoneInfo } from '@cerebro/shared';

let appTz: string = DEFAULT_APP_TIMEZONE;
const listeners = new Set<() => void>();

const browserTz = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

function validTz(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

type LocaleFn = (this: Date, locales?: string | string[], options?: Intl.DateTimeFormatOptions) => string;
let shimmed = false;
function installShim() {
  if (shimmed) return;
  shimmed = true;
  const wrap = (orig: LocaleFn): LocaleFn =>
    function (this: Date, locales, options) {
      return orig.call(this, locales, options?.timeZone ? options : { ...options, timeZone: appTz });
    };
  const proto = Date.prototype as unknown as Record<'toLocaleString' | 'toLocaleDateString' | 'toLocaleTimeString', LocaleFn>;
  proto.toLocaleString = wrap(proto.toLocaleString);
  proto.toLocaleDateString = wrap(proto.toLocaleDateString);
  proto.toLocaleTimeString = wrap(proto.toLocaleTimeString);
}

export function setAppTimeZone(tz: string) {
  if (!validTz(tz) || tz === appTz) return;
  appTz = tz;
  listeners.forEach((l) => l());
}

/** Fetch the zone (public endpoint, so it works on the sign-in page too). Never throws. */
export async function loadAppTimeZone(timeoutMs = 2500): Promise<void> {
  installShim();
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    const res = await fetch('/api/settings/timezone', { credentials: 'same-origin', signal: ctl.signal });
    clearTimeout(t);
    if (res.ok) setAppTimeZone(((await res.json()) as AppTimeZoneInfo).timeZone);
  } catch {
    /* keep the default */
  }
}

export const getAppTimeZone = () => appTz;

export function useAppTimeZone(): string {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => appTz,
  );
}

/** "CST" / "CDT" at `at`. */
export function tzAbbrev(at: Date = new Date(), tz: string = appTz): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' }).formatToParts(at).find((p) => p.type === 'timeZoneName')?.value ?? tz;
}

/** True when the viewing computer is in a different zone from Cerebro. */
export const browserDiffers = () => browserTz() !== appTz;

export { browserTz };

function partsIn(at: Date, tz: string) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, x.value]));
  return { y: +p.year, mo: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second };
}

function offsetMs(at: Date, tz: string): number {
  const p = partsIn(at, tz);
  return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(at.getTime() / 1000) * 1000;
}

/** A Date → the "YYYY-MM-DDTHH:MM" value a datetime-local input shows, in Cerebro's zone. */
export function toZonedInput(at: Date, tz: string = appTz): string {
  const p = partsIn(at, tz);
  const z = (n: number) => String(n).padStart(2, '0');
  return `${p.y}-${z(p.mo)}-${z(p.d)}T${z(p.h)}:${z(p.mi)}`;
}

/** A datetime-local value, read as a wall time in Cerebro's zone → the instant it means. */
export function fromZonedInput(value: string, tz: string = appTz): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(value);
  if (!m) return null;
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  // Try the zone's offset half a day either side: one fits unless DST is changing.
  const before = offsetMs(new Date(guess - 43_200_000), tz);
  const after = offsetMs(new Date(guess + 43_200_000), tz);
  const fits = [guess - before, guess - after].filter((t) => toZonedInput(new Date(t), tz) === value.slice(0, 16));
  // Repeated hour (fall back): the first one. Skipped hour (spring forward): the
  // pre-change offset, which lands an hour later — the same rule the server uses.
  return new Date(fits.length ? Math.min(...fits) : guess - before);
}

/** "3 AM tomorrow" style default for "Later" pickers: tomorrow at `hour`:00 in Cerebro's zone. */
export function tomorrowAt(hour: number, tz: string = appTz): string {
  const p = partsIn(new Date(Date.now() + 86_400_000), tz);
  const z = (n: number) => String(n).padStart(2, '0');
  return `${p.y}-${z(p.mo)}-${z(p.d)}T${z(hour)}:00`;
}
