/**
 * Dashboard "Needs attention" dismissals and the Red Alert silence, persisted per user (in the
 * account preferences store) so they survive reloads and follow the user across devices.
 *
 * Item keys come from the Dashboard:
 *  - `ev:<timeline id>` — one occurrence of an event (a failed backup run, a delivered alert…).
 *    A new occurrence has a new id, so it shows again on its own. Events only appear in the
 *    banner for 30 minutes, so these acks are dropped after a day.
 *  - `conn:<name>` / `mon:<id>` — a connector/monitor that is currently down. The dismissal
 *    holds while it stays down and is dropped once it recovers, so the next outage shows.
 *
 * Silence remembers which criticals were showing when it was pressed. The klaxon stays quiet
 * while only those are present, re-arms as soon as a new critical appears, and re-arms anyway
 * after SILENCE_MS so a long-running problem doesn't stay quiet forever.
 */

export const ATTN_PREF_KEY = 'dashboard-attention';
export const SILENCE_MS = 24 * 60 * 60_000;
export const EVENT_ACK_TTL_MS = 24 * 60 * 60_000;
const MAX_ACKS = 500;

export type AttnState = {
  /** item key → when it was dismissed (epoch ms). */
  acks: Record<string, number>;
  /** Present while the Red Alert is silenced. */
  silence: { until: number; keys: string[] } | null;
};

export const EMPTY_ATTN: AttnState = { acks: {}, silence: null };

/** Accept whatever the server returns (old/missing/garbage) and coerce to a valid state. */
export function normalizeAttn(v: unknown): AttnState {
  if (!v || typeof v !== 'object') return EMPTY_ATTN;
  const raw = v as { acks?: unknown; silence?: unknown };
  const acks: Record<string, number> = {};
  if (raw.acks && typeof raw.acks === 'object') {
    for (const [k, t] of Object.entries(raw.acks as Record<string, unknown>)) {
      if (typeof k === 'string' && k.length <= 300 && typeof t === 'number' && Number.isFinite(t)) acks[k] = t;
    }
  }
  let silence: AttnState['silence'] = null;
  const s = raw.silence as { until?: unknown; keys?: unknown } | null | undefined;
  if (s && typeof s === 'object' && typeof s.until === 'number' && Array.isArray(s.keys)) {
    silence = { until: s.until, keys: s.keys.filter((k): k is string => typeof k === 'string') };
  }
  return { acks, silence };
}

export function ackKey(state: AttnState, key: string, now: number): AttnState {
  return { ...state, acks: { ...state.acks, [key]: now } };
}

export function silenceCriticals(state: AttnState, criticalKeys: string[], now: number): AttnState {
  return { ...state, silence: { until: now + SILENCE_MS, keys: [...new Set(criticalKeys)] } };
}

/** Is the Red Alert currently silenced, given the criticals showing right now? */
export function isSilenced(state: AttnState, criticalKeys: string[], now: number): boolean {
  const s = state.silence;
  if (!s || now >= s.until) return false;
  const quiet = new Set(s.keys);
  return criticalKeys.every((k) => quiet.has(k));
}

/**
 * Drop entries that can no longer matter. `loaded` says which feeds have real data — state
 * keys are only dropped for a feed that has loaded, so an empty list during page load (or a
 * failed fetch) never clears a dismissal. Returns the same object when nothing changed.
 */
export function pruneAttn(
  state: AttnState,
  present: { conn: Set<string>; mon: Set<string> },
  loaded: { conn: boolean; mon: boolean },
  now: number,
): AttnState {
  let changed = false;
  const acks: Record<string, number> = {};
  for (const [k, t] of Object.entries(state.acks)) {
    let keep = true;
    if (k.startsWith('conn:')) keep = !loaded.conn || present.conn.has(k);
    else if (k.startsWith('mon:')) keep = !loaded.mon || present.mon.has(k);
    else keep = now - t < EVENT_ACK_TTL_MS;
    if (keep) acks[k] = t;
    else changed = true;
  }
  // Hard cap, oldest first, so the preference blob stays small.
  const entries = Object.entries(acks);
  if (entries.length > MAX_ACKS) {
    changed = true;
    entries.sort((a, b) => b[1] - a[1]);
    for (const [k] of entries.slice(MAX_ACKS)) delete acks[k];
  }
  let silence = state.silence;
  // Expired: forget it. (A new critical re-arms the alarm without clearing the silence, so
  // dismissing that new item puts the already-silenced ones back to quiet.)
  if (silence && now >= silence.until) {
    silence = null;
    changed = true;
  }
  return changed ? { acks, silence } : state;
}
