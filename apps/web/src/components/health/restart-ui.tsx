import { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2, Power, RotateCw, XCircle } from 'lucide-react';
import type { OsUpdateRestartPhase, OsUpdateRun } from '@cerebro/shared';
import { OS_UPDATE_RESTART_ACTIVE } from '@cerebro/shared';
import { cn } from '@/lib/utils';
import { useAppTimeZone } from '@/lib/timezone';

/**
 * Following a machine through its update restart (docs/os-updates.md, "Following a
 * restart"): a status line with live timers and the steps with their times.
 */

/** Slower than this is "taking longer than usual" (no history: 5 minutes). */
const SLOW_MIN_MS = 5 * 60_000;

export function restartActive(r: OsUpdateRun | null | undefined): boolean {
  return !!r?.restartPhase && r.status === 'restarting' && OS_UPDATE_RESTART_ACTIVE.includes(r.restartPhase);
}

/** Re-render every second while on. */
export function useNow(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [on]);
  return now;
}

/** 0:52, 1:40, 12:05 */
export function clock(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** "1m 42s" */
export function span(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  return s % 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 60)}m`;
}

function timeOf(iso: string | null, tz: string): string {
  if (!iso) return '';
  return new Date(iso).toLocaleTimeString([], { timeZone: tz, hour: 'numeric', minute: '2-digit', second: '2-digit' });
}

const ms = (iso: string | null) => (iso ? new Date(iso).getTime() : null);

export interface RestartLine {
  tone: 'active' | 'ok' | 'warn' | 'bad';
  /** Short label: "Restarting 0:52". */
  short: string;
  /** Full line: "Offline since 9:42:13 PM · 0:52 · usually back in about 1m 40s". */
  text: string;
  /** 0–1 while offline and the usual time is known. */
  progress: number | null;
  slow: boolean;
}

export function restartLine(r: OsUpdateRun, now: number, tz: string): RestartLine | null {
  const phase = r.restartPhase;
  if (!phase) return null;
  const usualMs = r.restartUsualSec != null ? r.restartUsualSec * 1000 : null;
  const due = ms(r.restartAt);
  const down = ms(r.wentDownAt);
  const back = ms(r.cameBackAt);
  const offlineFor = down != null && back != null ? span(back - down) : null;
  switch (phase as OsUpdateRestartPhase) {
    case 'scheduled': {
      if (due != null && due > now) {
        return { tone: 'active', short: `Restart in ${clock(due - now)}`, text: `Restarting at ${timeOf(r.restartAt, tz)} · in ${clock(due - now)}`, progress: null, slow: false };
      }
      const late = due != null ? now - due : 0;
      return { tone: late > 90_000 ? 'warn' : 'active', short: 'Restart due', text: `Restart was due at ${timeOf(r.restartAt, tz)} · waiting for it to go offline${late > 5000 ? ` (${clock(late)})` : ''}`, progress: null, slow: late > 90_000 };
    }
    case 'down': {
      const el = down != null ? now - down : 0;
      const slow = el > Math.max(SLOW_MIN_MS, usualMs != null ? usualMs * 2 : 0);
      const usual = usualMs != null ? ` · usually back in about ${span(usualMs)}` : '';
      return {
        tone: slow ? 'warn' : 'active',
        short: `${slow ? 'Slow restart' : 'Restarting'} ${clock(el)}`,
        text: `${slow ? 'Taking longer than usual · ' : ''}Offline since ${timeOf(r.wentDownAt, tz)} · ${clock(el)}${usual}`,
        progress: usualMs ? Math.min(1, el / usualMs) : null,
        slow,
      };
    }
    case 'back':
      return { tone: 'active', short: 'Back · checking', text: `Back at ${timeOf(r.cameBackAt, tz)}${offlineFor ? ` after ${offlineFor} offline` : ''} · checking that the updates finished…`, progress: null, slow: false };
    case 'done':
      return { tone: 'ok', short: 'Restarted', text: `Restarted and checked${offlineFor ? ` · offline ${offlineFor}` : ''}${r.cameBackAt ? ` · back at ${timeOf(r.cameBackAt, tz)}` : ''}`, progress: null, slow: false };
    case 'still-needs':
      return { tone: 'warn', short: 'Still needs restart', text: `Back${offlineFor ? ` after ${offlineFor}` : ''}, but it still says a restart is needed`, progress: null, slow: false };
    case 'not-restarted':
      return { tone: 'warn', short: "Didn't restart", text: "The machine didn't restart", progress: null, slow: false };
    case 'not-back':
      return { tone: 'bad', short: 'Not back', text: `Didn't come back${r.wentDownAt ? ` · offline since ${timeOf(r.wentDownAt, tz)}` : ''}`, progress: null, slow: false };
    case 'back-late':
      return { tone: 'warn', short: 'Back late', text: `Came back late at ${timeOf(r.cameBackAt, tz)}${offlineFor ? ` after ${offlineFor} offline` : ''}`, progress: null, slow: false };
    default:
      return null;
  }
}

const TONE: Record<RestartLine['tone'], string> = {
  active: 'text-sky-300',
  ok: 'text-emerald-400',
  warn: 'text-amber-300',
  bad: 'text-red-400',
};

function ToneIcon({ tone, className }: { tone: RestartLine['tone']; className?: string }) {
  if (tone === 'active') return <Loader2 className={cn('animate-spin', className)} />;
  if (tone === 'ok') return <CheckCircle2 className={className} />;
  if (tone === 'bad') return <XCircle className={className} />;
  return <AlertTriangle className={className} />;
}

/** Compact, for table rows: "⟳ Restarting 0:52". */
export function RestartBadge({ r, className }: { r: OsUpdateRun; className?: string }) {
  const tz = useAppTimeZone();
  const now = useNow(restartActive(r));
  const l = restartLine(r, now, tz);
  if (!l) return null;
  return (
    <span className={cn('inline-flex items-center gap-1 tabular-nums', TONE[l.tone], className)} title={`Update restart: ${l.text}`}>
      <ToneIcon tone={l.tone} className="h-3 w-3" />{l.short}
    </span>
  );
}

type StepState = 'done' | 'now' | 'todo' | 'bad';

/** The status line, a progress bar while offline, and the steps with their times. */
export function RestartTracker({ r, className }: { r: OsUpdateRun; className?: string }) {
  const tz = useAppTimeZone();
  const active = restartActive(r);
  const now = useNow(active);
  const l = restartLine(r, now, tz);
  if (!l) return null;
  const p = r.restartPhase!;
  const reached = (k: 'scheduled' | 'down' | 'back' | 'checked'): StepState => {
    const order = ['scheduled', 'down', 'back', 'checked'];
    const at = p === 'done' || p === 'still-needs' ? 4 : p === 'back' || p === 'back-late' ? 2 : p === 'down' || p === 'not-back' ? 1 : 0;
    const i = order.indexOf(k);
    if (p === 'not-back' && k === 'back') return 'bad';
    if (p === 'not-restarted' && k === 'down') return 'bad';
    if (i < at) return 'done';
    if (i === at) return active ? 'now' : p === 'back-late' && k === 'checked' ? 'todo' : 'done';
    return 'todo';
  };
  const steps: { key: 'scheduled' | 'down' | 'back' | 'checked'; label: string; at: string | null }[] = [
    { key: 'scheduled', label: r.kind === 'reboot' ? 'Restart sent' : 'Installed', at: r.finishedAt },
    { key: 'down', label: 'Went offline', at: r.wentDownAt },
    { key: 'back', label: 'Back online', at: r.cameBackAt },
    { key: 'checked', label: p === 'still-needs' ? 'Still needs restart' : 'Checked', at: r.verifiedAt },
  ];
  return (
    <div className={cn('rounded-md border px-3 py-2 space-y-2', l.tone === 'bad' ? 'border-red-500/40 bg-red-500/5' : l.tone === 'warn' ? 'border-amber-500/40 bg-amber-500/5' : l.tone === 'ok' ? 'border-emerald-500/30 bg-emerald-500/5' : 'border-sky-500/30 bg-sky-500/5', className)}>
      <div className={cn('flex items-center gap-2 text-sm tabular-nums', TONE[l.tone])}>
        {p === 'down' ? <Power className="h-4 w-4 shrink-0" /> : p === 'scheduled' ? <RotateCw className="h-4 w-4 shrink-0" /> : <ToneIcon tone={l.tone} className="h-4 w-4 shrink-0" />}
        <span>{l.text}</span>
      </div>
      {p === 'down' && (
        <div className="h-1.5 rounded-full bg-muted overflow-hidden">
          {l.progress != null
            ? <div className={cn('h-full transition-all', l.slow ? 'bg-amber-400' : 'bg-sky-400')} style={{ width: `${Math.round(l.progress * 100)}%` }} />
            : <div className="h-full w-1/3 bg-sky-400/70 animate-pulse" />}
        </div>
      )}
      <ol className="flex flex-wrap gap-x-4 gap-y-1 text-[11px]">
        {steps.map((s) => {
          const st = reached(s.key);
          return (
            <li key={s.key} className={cn('flex items-center gap-1', st === 'done' ? 'text-foreground' : st === 'now' ? 'text-sky-300' : st === 'bad' ? 'text-red-400' : 'text-muted-foreground/60')}>
              <span className={cn('h-1.5 w-1.5 rounded-full', st === 'done' ? 'bg-emerald-400' : st === 'now' ? 'bg-sky-400 animate-pulse' : st === 'bad' ? 'bg-red-400' : 'bg-muted-foreground/40')} />
              {s.label}{s.at && st !== 'todo' ? <span className="text-muted-foreground tabular-nums"> {timeOf(s.at, tz)}</span> : null}
            </li>
          );
        })}
      </ol>
      {p === 'down' && l.slow && (
        <p className="text-xs text-muted-foreground">Cerebro alerts if it isn't back 15 minutes after it went offline. For a VM, check its console in Proxmox.</p>
      )}
      {p === 'not-restarted' && <p className="text-xs text-muted-foreground">Use Restart… to try again.</p>}
    </div>
  );
}
