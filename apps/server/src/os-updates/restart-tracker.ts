import type { OsUpdateRestartPhase } from '@cerebro/shared';

/**
 * Following a machine through the restart after OS updates (docs/os-updates.md,
 * "Following a restart"). Pure decisions; OsUpdatesService does the I/O.
 *
 *   scheduled ──(connection drops)──▶ down ──(reconnects)──▶ back ──(fresh check)──▶ done
 *        │                             │                      └─ still needs restart ─▶ still-needs
 *        └─ still up 3 min past due ─▶ not-restarted           └─ same boot ─────────▶ not-restarted
 *                                      └─ 15 min offline ────▶ not-back ─(reconnects)─▶ back-late
 */

/** Agents up to 0.11 restart one minute after reporting (`shutdown -r +1`). */
export const RESTART_DELAY_DEFAULT_MS = 60_000;
/** Still connected this long after the restart was due → it didn't happen. */
export const NOT_RESTARTED_AFTER_MS = 3 * 60_000;
/** Offline this long → "didn't come back" (alerts). */
export const NOT_BACK_AFTER_MS = 15 * 60_000;
/** Back but the follow-up check hasn't reported in this long → finish without it. */
export const VERIFY_TIMEOUT_MS = 5 * 60_000;
/** Restarts that count toward "usually back in". */
export const USUAL_SAMPLES = 5;
/** A boot time this close before the machine went down still counts as the new boot (clock skew). */
export const BOOT_SKEW_MS = 2 * 60_000;

export interface RestartState {
  restartPhase: string | null;
  restartAt: Date | null;
  wentDownAt: Date | null;
  cameBackAt: Date | null;
}

/** When the restart is due, from the agent's result. */
export function restartDueAt(finishedAtMs: number | undefined, agentRestartAtMs: number | undefined, now: Date): Date {
  if (agentRestartAtMs && agentRestartAtMs > now.getTime() - 10 * 60_000 && agentRestartAtMs < now.getTime() + 60 * 60_000) return new Date(agentRestartAtMs);
  const base = finishedAtMs && Math.abs(finishedAtMs - now.getTime()) < 10 * 60_000 ? finishedAtMs : now.getTime();
  return new Date(base + RESTART_DELAY_DEFAULT_MS);
}

/** The machine's connection dropped. Returns the new phase, or null to ignore. */
export function onDisconnect(s: RestartState): OsUpdateRestartPhase | null {
  return s.restartPhase === 'scheduled' ? 'down' : null;
}

/**
 * The machine reconnected. 'blip' = the connection dropped before the restart was
 * even due (a proxy recycling the socket): go back to waiting for the restart.
 */
export function onReconnect(s: RestartState, now: Date, bootTimeSec?: number): 'back' | 'blip' | 'back-late' | null {
  if (s.restartPhase === 'not-back') return 'back-late';
  if (s.restartPhase !== 'down' && s.restartPhase !== 'scheduled') return null;
  // The agent waits until restartAt to restart, so it can't be back before then.
  if (s.restartAt && now.getTime() < s.restartAt.getTime() - 5_000) return s.restartPhase === 'down' ? 'blip' : null;
  // Agent 0.12+ says when it booted: a boot from before the restart was due means
  // it hasn't restarted (yet). Keep waiting; the "didn't restart" timeout still applies.
  const dueAt = s.restartAt ?? s.wentDownAt;
  if (bootTimeSec && dueAt && bootTimeSec * 1000 < dueAt.getTime() - BOOT_SKEW_MS) {
    return s.restartPhase === 'down' ? 'blip' : null;
  }
  // Still "scheduled" past the due time: the drop was missed (Cerebro restarted, say). Count it.
  return 'back';
}

/** 'went-down': it's offline but Cerebro never saw the drop (Cerebro itself restarted meanwhile). */
export type RestartTimeout = 'went-down' | 'not-restarted' | 'not-back' | 'unverified';

/** Run every tick for a run that's restarting. */
export function restartTimeout(s: RestartState, online: boolean, now: Date): RestartTimeout | null {
  const t = now.getTime();
  switch (s.restartPhase) {
    case 'scheduled':
      if (!s.restartAt) return null;
      if (online && t > s.restartAt.getTime() + NOT_RESTARTED_AFTER_MS) return 'not-restarted';
      if (!online && t >= s.restartAt.getTime()) return 'went-down';
      return null;
    case 'down':
      if (s.wentDownAt && t > s.wentDownAt.getTime() + NOT_BACK_AFTER_MS) return 'not-back';
      return null;
    case 'back':
      if (s.cameBackAt && t > s.cameBackAt.getTime() + VERIFY_TIMEOUT_MS) return 'unverified';
      return null;
    default:
      return null;
  }
}

/**
 * A fresh update check came in after the machine came back.
 * bootTimeSec: the agent's reported boot time (health inventory), if known.
 */
export function verify(
  s: RestartState,
  report: { checkedAtMs: number; rebootRequired: boolean },
  bootTimeSec: number | null | undefined,
): 'done' | 'still-needs' | 'not-restarted' | null {
  if (s.restartPhase !== 'back' || !s.cameBackAt) return null;
  // Only a check that ran after it came back says anything about the new boot.
  if (report.checkedAtMs < s.cameBackAt.getTime() - 5_000) return null;
  const downAt = s.wentDownAt ?? s.restartAt;
  if (bootTimeSec && downAt && bootTimeSec * 1000 < downAt.getTime() - BOOT_SKEW_MS) return 'not-restarted';
  return report.rebootRequired ? 'still-needs' : 'done';
}

/** Median offline time of recent restarts, seconds. */
export function usualRestartSec(samples: { wentDownAt: Date | null; cameBackAt: Date | null }[]): number | null {
  const secs = samples
    .filter((x) => x.wentDownAt && x.cameBackAt && x.cameBackAt > x.wentDownAt)
    .slice(0, USUAL_SAMPLES)
    .map((x) => (x.cameBackAt!.getTime() - x.wentDownAt!.getTime()) / 1000)
    .filter((x) => x < NOT_BACK_AFTER_MS / 1000 * 4)
    .sort((a, b) => a - b);
  if (!secs.length) return null;
  const mid = Math.floor(secs.length / 2);
  return Math.round(secs.length % 2 ? secs[mid] : (secs[mid - 1] + secs[mid]) / 2);
}

export function fmtDowntime(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
}
