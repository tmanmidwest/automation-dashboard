/** Cerebro's time zone: every schedule runs in it and every time is shown in it. */
export interface AppTimeZoneInfo {
  /** IANA name, e.g. "America/Chicago". */
  timeZone: string;
  /** Where it came from: saved in Settings, the container's CEREBRO_TIMEZONE/TZ, or the built-in default. */
  source: 'setting' | 'env' | 'default';
  /** Short name right now, e.g. "CST" (winter) or "CDT" (summer). */
  abbreviation: string;
  /** Offset right now, e.g. "UTC−6". */
  offset: string;
  /** Server clock, ISO. */
  now: string;
}

export const DEFAULT_APP_TIMEZONE = 'America/Chicago';
