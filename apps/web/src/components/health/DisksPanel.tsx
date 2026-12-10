import { useState } from 'react';
import { ChevronDown, ChevronRight, EyeOff, Eye, Loader2, Undo2 } from 'lucide-react';
import { diskLabel, type DiskOverrideMode, type HealthDisk, type HealthMachine, type HealthThresholds } from '@cerebro/shared';
import { api, ApiError } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { DISK_KIND_LABEL, PctBar, diskKindReason, fmtBytes } from './health-ui';

type Group = { key: string; title: string; hint?: string; disks: HealthDisk[]; folded: boolean };

/**
 * Every disk on a machine, grouped: Watched (scores + alerts) first, fullest first;
 * then Network shares, Virtual (disk images, simulator runtimes — folded) and Ignored
 * (folded). Each row can be ignored or watched. docs/health-monitoring.md → Disks.
 */
export function DisksPanel({ m, t, canManage, onChanged }: {
  m: HealthMachine;
  t?: HealthThresholds;
  canManage: boolean;
  onChanged: (m: HealthMachine) => void;
}) {
  const disks = m.latest?.disks ?? [];
  const os = m.inventory?.os ?? m.os;
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const byPct = (a: HealthDisk, b: HealthDisk) => b.pct - a.pct || a.mount.localeCompare(b.mount);
  const groups: Group[] = [
    { key: 'watched', title: 'Watched', hint: 'These score and alert.', disks: disks.filter((d) => d.watched !== false).sort(byPct), folded: false },
    { key: 'network', title: 'Network shares', hint: 'Space belongs to the NAS. Not watched unless you choose to.', disks: disks.filter((d) => d.watched === false && d.override !== 'ignore' && d.kind === 'network').sort(byPct), folded: false },
    { key: 'virtual', title: 'Virtual, not watched', hint: 'Disk images, simulator runtimes and read-only system volumes. Full by design.', disks: disks.filter((d) => d.watched === false && d.override !== 'ignore' && d.kind !== 'network').sort(byPct), folded: true },
    { key: 'ignored', title: 'Ignored', hint: 'You chose not to watch these.', disks: disks.filter((d) => d.override === 'ignore').sort(byPct), folded: true },
  ].filter((g) => g.disks.length);

  async function setMode(d: HealthDisk, mode: DiskOverrideMode | null) {
    setBusy(d.mount); setErr(null);
    try {
      onChanged(await api.put<HealthMachine>(`/api/machine-health/${m.agentId}/disks`, { mount: d.mount, mode }));
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Could not save.');
    } finally { setBusy(null); }
  }

  return (
    <div className="rounded-lg border border-border bg-card mb-3 overflow-hidden">
      <div className="px-4 py-3 flex items-baseline justify-between gap-3">
        <p className="text-sm font-medium">Disks</p>
        <p className="text-xs text-muted-foreground">{disks.length ? `${disks.filter((d) => d.watched !== false).length} watched of ${disks.length}` : ''}</p>
      </div>
      {err && <div className="mx-4 mb-2 text-sm rounded-md px-3 py-2 border border-destructive/40 bg-destructive/10 text-destructive">{err}</div>}
      {!disks.length && <p className="px-4 pb-4 text-sm text-muted-foreground">No disks reported yet.</p>}
      {groups.map((g) => {
        const isOpen = open[g.key] ?? !g.folded;
        return (
          <div key={g.key} className="border-t border-border">
            <button
              type="button"
              onClick={() => setOpen({ ...open, [g.key]: !isOpen })}
              className="w-full flex items-center gap-2 px-4 py-2 bg-muted/40 hover:bg-muted/60 text-left"
            >
              {isOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
              <span className="text-xs uppercase tracking-wider font-medium">{g.title} ({g.disks.length})</span>
              {g.hint && <span className="text-xs text-muted-foreground truncate">· {g.hint}</span>}
            </button>
            {isOpen && (
              <div className="divide-y divide-border">
                {g.disks.map((d) => (
                  <DiskRow key={d.mount} d={d} os={os} t={t} canManage={canManage} busy={busy === d.mount} onMode={(mode) => setMode(d, mode)} />
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function DiskRow({ d, os, t, canManage, busy, onMode }: {
  d: HealthDisk;
  os?: string | null;
  t?: HealthThresholds;
  canManage: boolean;
  busy: boolean;
  onMode: (mode: DiskOverrideMode | null) => void;
}) {
  const free = Math.max(0, d.totalBytes - d.usedBytes);
  const label = diskLabel(d, os);
  const watched = d.watched !== false;
  // What the button does depends on where the disk sits now.
  const action: { label: string; mode: DiskOverrideMode | null; icon: typeof Eye; title: string } | null =
    d.override
      ? { label: 'Undo', mode: null, icon: Undo2, title: d.override === 'ignore' ? 'Watch this disk again (back to its default).' : 'Stop watching (back to its default).' }
      : watched
        ? { label: 'Ignore', mode: 'ignore', icon: EyeOff, title: 'Stop this disk scoring and alerting. You can undo it here or in Health settings.' }
        : { label: 'Watch', mode: 'watch', icon: Eye, title: 'Score and alert on this disk like a local one.' };
  return (
    <div className="px-4 py-2.5 grid grid-cols-[minmax(0,1fr)_auto] md:grid-cols-[minmax(0,2fr)_80px_minmax(0,1.4fr)_minmax(0,1fr)_auto] gap-x-4 gap-y-1 items-center text-sm">
      <div className="min-w-0">
        <div className="truncate">
          <span className="font-medium">{label}</span>
          {label !== d.mount && <span className="font-mono text-xs text-muted-foreground"> · {d.mount}</span>}
        </div>
        <div className="text-xs text-muted-foreground truncate">
          {[d.fs, d.readOnly ? 'read-only' : null, d.device].filter(Boolean).join(' · ')}
          {d.inodesPct != null && d.inodesPct >= 50 ? ` · inodes ${Math.round(d.inodesPct)}%` : ''}
        </div>
      </div>
      <span className={cn('hidden md:inline-block text-xs rounded px-1.5 py-0.5 w-fit', watched ? 'bg-primary/15 text-primary' : 'bg-muted text-muted-foreground')} title={diskKindReason(d)}>
        {d.kind ? DISK_KIND_LABEL[d.kind] : '—'}
      </span>
      <div className="hidden md:block">
        <div className="flex justify-between text-xs mb-1">
          <span className={cn('tabular-nums', !watched && 'text-muted-foreground')}>{Math.round(d.pct)}% full</span>
        </div>
        <PctBar pct={d.pct} warn={t?.diskWarnPct} crit={t?.diskCritPct} muted={!watched} />
      </div>
      <div className="hidden md:block text-xs text-muted-foreground tabular-nums">
        {fmtBytes(free)} free of {fmtBytes(d.totalBytes)}
      </div>
      <div className="flex justify-end">
        {canManage && action && (
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => onMode(action.mode)} title={action.title}>
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <action.icon className="h-3.5 w-3.5" />} {action.label}
          </Button>
        )}
      </div>
      {/* Narrow screens: bar + numbers under the name. */}
      <div className="md:hidden col-span-2">
        <PctBar pct={d.pct} warn={t?.diskWarnPct} crit={t?.diskCritPct} muted={!watched} />
        <div className="text-xs text-muted-foreground mt-1 tabular-nums">
          {Math.round(d.pct)}% · {fmtBytes(free)} free of {fmtBytes(d.totalBytes)} · {d.kind ? DISK_KIND_LABEL[d.kind] : ''}
        </div>
      </div>
    </div>
  );
}
