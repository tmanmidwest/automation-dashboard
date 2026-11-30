/**
 * Delayed-deletion hold for App Replicator deployments — the pure rules, kept
 * apart from Nest/Prisma so they're easy to reason about and test.
 *
 * A confirmed Delete doesn't tear anything down. It stamps `deleteAt` on the
 * row (now + hold); DeletionHoldService's sweep runs the real teardown once that
 * time passes. Cancel clears `deleteAt`. Because the hold lives in the database,
 * a Cerebro restart/redeploy during the hold neither loses nor skips it.
 * See docs/app-replicator.md#delayed-deletion.
 */

/** Default hold: 3 minutes. */
export const DEFAULT_DELETE_HOLD_SECONDS = 180;
/** Longest hold the env override may set (1 hour). */
export const MAX_DELETE_HOLD_SECONDS = 3600;

/**
 * The hold length in seconds. `REPLICATOR_DELETE_HOLD_SECONDS` overrides the
 * default (0 = delete immediately, the old behaviour); junk falls back to 180.
 */
export function deleteHoldSeconds(env: Record<string, string | undefined> = process.env): number {
  const raw = env.REPLICATOR_DELETE_HOLD_SECONDS;
  if (raw == null || raw.trim() === '') return DEFAULT_DELETE_HOLD_SECONDS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_DELETE_HOLD_SECONDS;
  return Math.min(Math.floor(n), MAX_DELETE_HOLD_SECONDS);
}

/** Whole seconds left on a hold (never negative), or null when none is pending. */
export function secondsLeft(deleteAt: Date | null | undefined, now: Date = new Date()): number | null {
  if (!deleteAt) return null;
  return Math.max(0, Math.ceil((deleteAt.getTime() - now.getTime()) / 1000));
}

export type HoldRow = { status: string; deleteAt: Date | null };

/**
 * What a Delete request should do with this row:
 * - `busy`: a deploy/redeploy is running — refuse, let it settle first.
 * - `deleting`: the teardown is already running — nothing to schedule or cancel.
 * - `held`: a hold is already running — keep the original timer (no reset, no double delete).
 * - `schedule`: start a fresh hold.
 */
export function deleteRequestOutcome(row: HoldRow): 'busy' | 'deleting' | 'held' | 'schedule' {
  if (row.status === 'deleting') return 'deleting';
  if (row.status === 'pending' || row.status === 'updating') return 'busy';
  if (row.deleteAt) return 'held';
  return 'schedule';
}

/** True when a held row's timer has run out and the sweep should tear it down. */
export function isDue(row: HoldRow, now: Date = new Date()): boolean {
  return row.status !== 'deleting' && !!row.deleteAt && row.deleteAt.getTime() <= now.getTime();
}

/** "2:59" style countdown label. */
export function formatCountdown(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Message used when an action is refused because the deployment is on hold. */
export function heldMessage(project: string): string {
  return `"${project}" is scheduled for deletion. Cancel the deletion first if you want to keep it.`;
}
