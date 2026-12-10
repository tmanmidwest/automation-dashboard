/**
 * Pure pieces of notification delivery: the burst guard's window, when held
 * rows are released, and the roll-up message they go out in. No I/O here.
 */
import { severityRank } from '@cerebro/shared';
import type { NotificationMessage, NotificationSeverity } from '@cerebro/shared';

/** Burst guard: more than this many sends on one channel inside the window → hold the rest. */
export const STORM_LIMIT = 5;
export const STORM_WINDOW_MS = 10 * 60_000;
/** A burst's held alerts go out once it has been quiet this long… */
export const STORM_SETTLE_MS = 2 * 60_000;
/** …or once the oldest has waited this long, whichever comes first. */
export const STORM_MAX_WAIT_MS = 10 * 60_000;

/** Drop timestamps older than the window; true if another send would exceed the limit. */
export function stormActive(sends: number[], now: number): boolean {
  while (sends.length && now - sends[0] >= STORM_WINDOW_MS) sends.shift();
  return sends.length >= STORM_LIMIT;
}

export interface HeldRow {
  title: string;
  body: string | null;
  severity: string;
  heldFor: string | null;
  createdAt: Date;
}

/**
 * Should this channel's held rows go out now?
 * quiet: once quiet hours are over. storm: once the burst has settled or the oldest has waited long enough.
 */
export function releaseDue(rows: HeldRow[], now: number, quietNow: boolean): HeldRow[] {
  const quiet = quietNow ? [] : rows.filter((r) => r.heldFor === 'quiet');
  const storm = rows.filter((r) => r.heldFor === 'storm');
  let stormDue: HeldRow[] = [];
  if (storm.length) {
    const oldest = Math.min(...storm.map((r) => r.createdAt.getTime()));
    const newest = Math.max(...storm.map((r) => r.createdAt.getTime()));
    if (now - newest >= STORM_SETTLE_MS || now - oldest >= STORM_MAX_WAIT_MS) stormDue = storm;
  }
  return [...quiet, ...stormDue];
}

function worst(rows: HeldRow[]): NotificationSeverity {
  let best: NotificationSeverity = 'info';
  for (const r of rows) {
    const s = (r.severity as NotificationSeverity) || 'info';
    if (severityRank(s) > severityRank(best)) best = s;
  }
  return best;
}

/** One message for many held alerts, worst first, one short line each. */
export function rollUp(rows: HeldRow[]): NotificationMessage {
  const sorted = [...rows].sort(
    (a, b) =>
      severityRank((b.severity as NotificationSeverity) || 'info') - severityRank((a.severity as NotificationSeverity) || 'info') ||
      a.createdAt.getTime() - b.createdAt.getTime(),
  );
  const quiet = rows.every((r) => r.heldFor === 'quiet');
  const n = rows.length;
  const title = quiet
    ? `${n} alert${n === 1 ? '' : 's'} while quiet hours were on`
    : `${n} alert${n === 1 ? '' : 's'} at once`;
  const lines = sorted.map((r) => {
    const first = (r.body ?? '').split('\n').map((l) => l.trim()).find(Boolean);
    const short = first && first.length > 160 ? `${first.slice(0, 157)}…` : first;
    return `• [${r.severity}] ${r.title}${short ? ` — ${short}` : ''}`;
  });
  const intro = quiet
    ? 'These came in during quiet hours. Each was held instead of sent on its own:'
    : `More than ${STORM_LIMIT} alerts arrived within ${STORM_WINDOW_MS / 60_000} minutes, so the rest are rolled up here:`;
  return {
    title,
    body: `${intro}\n\n${lines.join('\n')}`,
    severity: worst(rows),
    source: 'roll-up',
    dedupeKey: `rollup:${Date.now()}`,
  };
}
