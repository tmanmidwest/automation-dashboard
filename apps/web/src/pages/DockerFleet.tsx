import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Loader2, RefreshCw, Server, ChevronRight, ChevronDown, Play, Square, RotateCw,
  Boxes, Terminal, ScrollText, ArrowUpCircle, Search, X, Rocket, History, GitCompare, Pencil, Hammer, GitBranch, ExternalLink, SearchCheck, ShieldCheck,
} from 'lucide-react';
import type { DockerFleet, FleetHost, FleetStack, FleetMember, FleetImageUpdate, ConnectorManifest, ConnectorOperation, ConnectorJobStatus } from '@cerebro/shared';
import { api, ApiError } from '@/lib/api';
import { useAuth } from '@/auth/AuthContext';
import { PageHeader } from '@/components/PageHeader';
import { OperationDialog } from '@/components/OperationDialog';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { CerebroPlumbing } from '@/components/CerebroPlumbing';
import { cn } from '@/lib/utils';
import { statusBadgeColor } from '@/lib/utils';

type Focus = 'unhealthy' | 'updates' | 'stopped' | 'running' | null;
const REFRESH_MS = 30_000;
const RUNNING_LIKE = new Set(['running', 'restarting', 'unhealthy']);
const STOPPED_LIKE = new Set(['exited', 'created', 'dead', 'stopped', 'paused']);
// A stack is "stopped" (offer Start) when nothing is running; else offer Stop/Restart.
const STACK_STOPPED = new Set(['stopped', 'error', 'never']);

function matchesFocus(m: FleetMember, focus: Focus): boolean {
  if (!focus) return true;
  if (focus === 'unhealthy') return m.status === 'unhealthy';
  if (focus === 'updates') return m.hasUpdate;
  if (focus === 'running') return m.status === 'running';
  if (focus === 'stopped') return STOPPED_LIKE.has(m.status);
  return true;
}

// ── Live-event patching (no server round-trip for a status flip) ──
type LiveResource = { id: string; status?: string; details?: { stack?: string; image?: string; service?: string } };

/** Recompute a host's stack rollups + metric counts from its (possibly-patched) members. */
function recomputeHost(h: FleetHost): FleetHost {
  const stacks = h.stacks.map((s): FleetStack => {
    const running = s.members.filter((m) => m.status === 'running').length;
    const unhealthy = s.members.filter((m) => m.status === 'unhealthy').length;
    const status = s.members.length === 0 ? s.status
      : unhealthy > 0 ? 'unhealthy' : running === 0 ? 'stopped' : running < s.members.length ? 'degraded' : 'running';
    return { ...s, running, containers: s.members.length, updates: s.members.filter((m) => m.hasUpdate).length, status };
  });
  const members = stacks.flatMap((s) => s.members);
  return {
    ...h, stacks,
    metrics: {
      ...h.metrics,
      running: members.filter((m) => m.status === 'running').length,
      stopped: members.filter((m) => STOPPED_LIKE.has(m.status)).length,
      unhealthy: members.filter((m) => m.status === 'unhealthy').length,
      restarting: members.filter((m) => m.status === 'restarting').length,
    },
  };
}

function recomputeTotals(hosts: FleetHost[]): DockerFleet['totals'] {
  const sum = (pick: (m: FleetHost['metrics']) => number) => hosts.reduce((n, h) => n + (pick(h.metrics) || 0), 0);
  return {
    hosts: hosts.length,
    online: hosts.filter((h) => h.online).length,
    running: sum((m) => m.running),
    stopped: sum((m) => m.stopped),
    unhealthy: sum((m) => m.unhealthy),
    stacks: hosts.reduce((n, h) => n + h.stacks.length, 0),
    updates: sum((m) => m.updates),
    diskUsedGb: Math.round(sum((m) => m.diskUsedGb ?? 0) * 10) / 10,
  };
}

/** Apply one live container event in place. Returns the new fleet + whether a structural refresh is still needed. */
function applyLiveEvent(fleet: DockerFleet, instanceId: string, r: LiveResource): { fleet: DockerFleet; needsRefresh: boolean } {
  const hostIdx = fleet.hosts.findIndex((h) => h.instanceId === instanceId);
  if (hostIdx < 0) return { fleet, needsRefresh: true };
  const status = r.status ?? 'unknown';
  const removed = status === 'removed';
  let found = false;
  const stacks = fleet.hosts[hostIdx].stacks.map((s) => {
    const mi = s.members.findIndex((m) => m.id === r.id);
    if (mi < 0) return s;
    found = true;
    const members = s.members.slice();
    if (removed) members.splice(mi, 1);
    else members[mi] = { ...members[mi], status, image: r.details?.image || members[mi].image };
    return { ...s, members };
  });
  if (!found) return { fleet, needsRefresh: true }; // new container (or moved) → reconcile via a refresh
  const hosts = fleet.hosts.slice();
  hosts[hostIdx] = recomputeHost({ ...fleet.hosts[hostIdx], stacks });
  return { fleet: { hosts, totals: recomputeTotals(hosts) }, needsRefresh: false };
}

export function DockerFleet() {
  const { can } = useAuth();
  const canAct = can('connectors:action');
  const navigate = useNavigate();

  const [fleet, setFleet] = useState<DockerFleet | null>(null);
  const [err, setErr] = useState<string | null>(null);
  /** Result of the last Update run — kept until dismissed (the background poll clears `err`). */
  const [updateReport, setUpdateReport] = useState<{ summary: string; failures: { name: string; message: string }[] } | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [loadedAt, setLoadedAt] = useState<Date | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [live, setLive] = useState(false);

  const [view, setView] = useState<'stacks' | 'containers'>('stacks');
  const [focus, setFocus] = useState<Focus>(null);
  const [q, setQ] = useState('');
  const [collapsedHosts, setCollapsedHosts] = useState<Set<string>>(new Set());
  const [expandedStacks, setExpandedStacks] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<Set<string>>(new Set());
  // Docker manifest operations (same for every host) + the currently-open operation dialog.
  const [ops, setOps] = useState<ConnectorOperation[]>([]);
  const [activeOp, setActiveOp] = useState<{ operation: ConnectorOperation; instanceId: string; resourceId?: string; seed?: Record<string, unknown> } | null>(null);
  useEffect(() => {
    api.get<ConnectorManifest>('/api/connectors/available/docker').then((m) => setOps(m.operations ?? [])).catch(() => {});
  }, []);
  const openOp = (opId: string, instanceId: string, resourceId?: string, seed?: Record<string, unknown>) => {
    const operation = ops.find((o) => o.id === opId);
    if (operation) setActiveOp({ operation, instanceId, resourceId, seed });
  };

  async function load(manual = false) {
    if (manual) setRefreshing(true);
    try {
      // Manual refresh forces a fresh compute; the background poll serves the warm cache (instant).
      const data = await api.get<DockerFleet>(`/api/docker/fleet${manual ? '?force=1' : ''}`);
      setFleet(data); setLoadedAt(new Date()); setErr(null);
    } catch (e) { setErr(e instanceof ApiError ? e.message : 'Failed to load the fleet.'); }
    finally { if (manual) setRefreshing(false); }
  }
  useEffect(() => { load(); const t = setInterval(() => load(), REFRESH_MS); return () => clearInterval(t); }, []);

  // Per-host refresh: recompute just one host server-side and patch it into local state,
  // instead of re-polling every host like the top-level Refresh does.
  const [hostBusy, setHostBusy] = useState<Set<string>>(new Set());
  async function refreshHost(instanceId: string) {
    setHostBusy((prev) => new Set(prev).add(instanceId));
    try {
      const host = await api.post<FleetHost>(`/api/docker/fleet/hosts/${instanceId}/refresh`, {});
      setFleet((prev) => {
        if (!prev) return prev;
        const hosts = prev.hosts.map((h) => (h.instanceId === instanceId ? host : h));
        return { hosts, totals: recomputeTotals(hosts) };
      });
      setLoadedAt(new Date());
    } catch (e) { setErr(e instanceof ApiError ? e.message : 'Failed to refresh host.'); }
    finally { setHostBusy((prev) => { const n = new Set(prev); n.delete(instanceId); return n; }); }
  }

  // Live container updates merged across all hosts — patch state in place (no server round-trip),
  // and debounce a reconciling refresh for structural changes (new/removed containers).
  const fleetRef = useRef<DockerFleet | null>(null);
  useEffect(() => { fleetRef.current = fleet; }, [fleet]);
  const structuralTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const es = new EventSource('/api/docker/fleet/live');
    es.onopen = () => setLive(true);
    es.onerror = () => setLive(false); // EventSource reconnects on its own
    es.onmessage = (e) => {
      const cur = fleetRef.current;
      if (!cur) return;
      let evt: { instanceId?: string; resource?: LiveResource };
      try { evt = JSON.parse(e.data); } catch { return; }
      if (!evt?.instanceId || !evt.resource) return; // heartbeat / non-event → ignore
      const { fleet: next, needsRefresh } = applyLiveEvent(cur, evt.instanceId, evt.resource);
      fleetRef.current = next;
      setFleet(next);
      setLoadedAt(new Date());
      if (needsRefresh && !structuralTimer.current) {
        structuralTimer.current = setTimeout(() => { structuralTimer.current = null; load(true); }, 1200);
      }
    };
    return () => { es.close(); if (structuralTimer.current) clearTimeout(structuralTimer.current); };
  }, []);

  const memberKey = (m: FleetMember) => `${m.instanceId}::${m.id}`;
  const allMembers = useMemo(
    () => (fleet?.hosts ?? []).flatMap((h) => h.stacks.flatMap((s) => s.members.map((m) => ({ m, host: h, stack: s })))),
    [fleet],
  );
  const query = q.trim().toLowerCase();
  const memberVisible = (m: FleetMember, stack: FleetStack) =>
    matchesFocus(m, focus) &&
    (!query || m.name.toLowerCase().includes(query) || m.image.toLowerCase().includes(query) || stack.name.toLowerCase().includes(query));

  // Cerebro's own plumbing never goes through the bulk update: the socket proxy has its
  // guarded update (Cerebro plumbing panel), and Cerebro can't replace its own stack.
  const outdated = allMembers.filter((x) => x.m.hasUpdate && !x.m.plumbing);
  const unhealthy = allMembers.filter((x) => x.m.status === 'unhealthy');
  const selectedMembers = allMembers.filter((x) => selected.has(memberKey(x.m)));
  // Stopping the socket proxy would cut Cerebro off from that host with no way to start it again.
  const stoppable = selectedMembers.filter((x) => x.m.plumbing !== 'socket-proxy');
  const selectedOutdated = selectedMembers.filter((x) => x.m.hasUpdate && !x.m.plumbing);

  // ── actions ──────────────────────────────────────────────────────
  const withBusy = async (keys: string[], fn: () => Promise<void>, okMsg?: string) => {
    setBusy((b) => new Set([...b, ...keys])); setMsg(null); setErr(null);
    try { await fn(); if (okMsg) setMsg(okMsg); await load(); }
    catch (e) { setErr(e instanceof ApiError ? e.message : 'Action failed.'); }
    finally { setBusy((b) => { const n = new Set(b); keys.forEach((k) => n.delete(k)); return n; }); }
  };
  const containerAction = (m: FleetMember, actionId: string) =>
    withBusy([memberKey(m)], () => api.post(`/api/connectors/instances/${m.instanceId}/resources/container/${encodeURIComponent(m.id)}/actions/${actionId}`, {}), `${actionId} ${m.name}`);
  // Updates run as background jobs (one at a time per host, server-side). Wait for each
  // to finish and report what actually happened — a failed update says why, and whether
  // the previous container was restored.
  const waitForJob = async (instanceId: string, jobId: string): Promise<ConnectorJobStatus | null> => {
    const until = Date.now() + 60 * 60_000;
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, 2000));
      try {
        const j = await api.get<ConnectorJobStatus>(`/api/connectors/instances/${instanceId}/jobs/${jobId}`);
        if (j.status !== 'running') return j;
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) return null;
      }
    }
    return null;
  };
  const runUpdates = async (items: FleetMember[], label: string) => {
    // Never pull over an image built on the host (compose `build:` / App Replicator from git):
    // the registry tag under the same name is upstream's image, not this build.
    if (!items.length) return;
    const keys = items.map(memberKey);
    setBusy((b) => new Set([...b, ...keys])); setMsg(null); setErr(null); setUpdateReport(null);
    try {
      setMsg(`${label}: updating ${items.length} container${items.length === 1 ? '' : 's'} (one at a time per host)…`);
      const results = await Promise.all(items.map(async (m) => {
        try {
          const { jobId } = await api.post<{ jobId: string }>(`/api/connectors/instances/${m.instanceId}/operations/recreate-container`, { resourceId: m.id, values: { pullLatest: shouldPull(m), confirm: true } });
          const job = await waitForJob(m.instanceId, jobId);
          setBusy((b) => { const n = new Set(b); n.delete(memberKey(m)); return n; });
          if (!job) return { m, ok: true, message: 'started (result not available)' };
          return { m, ok: job.status === 'success', message: job.message ?? '' };
        } catch (e) {
          return { m, ok: false, message: e instanceof ApiError ? e.message : 'Could not start the update.' };
        }
      }));
      const failed = results.filter((r) => !r.ok);
      setMsg(null);
      setUpdateReport({
        summary: `${label}: ${results.length - failed.length} of ${results.length} updated${failed.length ? `, ${failed.length} failed` : ''}.`,
        failures: failed.map((r) => ({ name: r.m.name, message: r.message })),
      });
      await load();
    } finally {
      setBusy((b) => { const n = new Set(b); keys.forEach((k) => n.delete(k)); return n; });
    }
  };
  const containerRecreate = (m: FleetMember) => runUpdates([m], m.hasUpdate ? `Pull & recreate ${m.name}` : `Recreate ${m.name}`);
  // Check every online host's images against their registries now (instead of the 6h cache).
  const [checking, setChecking] = useState(false);
  const checkUpdates = async () => {
    const hosts = (fleet?.hosts ?? []).filter((h) => h.online);
    if (!hosts.length) return;
    setChecking(true); setErr(null); setUpdateReport(null);
    setMsg(`Checking images on ${hosts.length} host${hosts.length === 1 ? '' : 's'}…`);
    try {
      const results = await Promise.all(hosts.map(async (h) => {
        try {
          const { jobId } = await api.post<{ jobId: string }>(`/api/connectors/instances/${h.instanceId}/operations/check-image-updates`, { values: {} });
          const job = await waitForJob(h.instanceId, jobId);
          return { name: h.name, ok: job?.status === 'success', message: job?.message ?? 'No result.' };
        } catch (e) {
          return { name: h.name, ok: false, message: e instanceof ApiError ? e.message : 'Could not check.' };
        }
      }));
      setMsg(null);
      const failed = results.filter((r) => !r.ok);
      setUpdateReport({
        summary: `Checked ${results.length - failed.length} of ${results.length} hosts against their registries.`,
        failures: failed.map((r) => ({ name: r.name, message: r.message })),
      });
      await load(true);
    } finally { setChecking(false); }
  };
  // App Replicator builds whose git repo moved: rebuild from the new commit (not a registry pull).
  const canReplicate = can('replicator:write');
  const redeployFromGit = (s: FleetStack, rebuild = false) => {
    const r = s.replicator;
    if (!r) return;
    const what = rebuild
      ? `Rebuild "${r.name}"?\nPulls the repo and the newer base image, rebuilds without cache and recreates the stack.`
      : `Redeploy "${r.name}" from git${r.availableCommit ? ` (${r.deployedCommit ?? '?'} → ${r.availableCommit})` : ''}?\nPulls the repo, rebuilds the image and recreates the stack.`;
    if (!confirm(what)) return;
    return withBusy(
      [`${s.instanceId}::${s.id}`],
      () => api.post(`/api/replicator/deployments/${r.deploymentId}/redeploy`, rebuild ? { forceRebuild: true } : {}),
      `${rebuild ? 'Rebuilding' : 'Redeploying'} "${r.name}" from git — follow it on App Replicator.`,
    );
  };
  // Stack-level lifecycle (start/stop/restart the whole stack) — works on ANY stack, managed or not.
  const stackAction = (s: FleetStack, actionId: string) => {
    if (actionId === 'stop' && !confirm(`Stop all containers in stack "${s.name}"?`)) return;
    return withBusy(
      [`${s.instanceId}::${s.id}`],
      () => api.post(`/api/connectors/instances/${s.instanceId}/resources/stack/${encodeURIComponent(s.id)}/actions/${actionId}`, {}),
      `${actionId} ${s.name}`,
    );
  };
  // One-click "update the whole stack": pull the latest image + recreate every member.
  // Works on ANY stack (no compose needed) — the fit for externally-deployed stacks.
  const stackUpdate = (s: FleetStack) => {
    // Cerebro's own plumbing is skipped: the socket proxy has its guarded update.
    const members = s.members.filter((m) => !m.plumbing);
    if (!members.length) return;
    const local = members.filter((m) => !shouldPull(m)).length;
    const note = local
      ? `\nPulls the latest image for ${members.length - local} and recreates each. ${local} built on this host ${local === 1 ? 'is' : 'are'} recreated without pulling.`
      : '\nPulls the latest image and recreates each.';
    if (!confirm(`Update all ${members.length} container${members.length === 1 ? '' : 's'} in "${s.name}"?${note}`)) return;
    return runUpdates(members, `Update "${s.name}"`);
  };
  // One-click force-rebuild (managed stacks): git pull + `build --no-cache --pull` + recreate.
  const stackForceRebuild = (s: FleetStack) => {
    if (!confirm(`Force-rebuild "${s.name}"?\nPulls the source and rebuilds images with --no-cache, then recreates.`)) return;
    return withBusy(
      [`${s.instanceId}::${s.id}`],
      () => api.post(`/api/connectors/instances/${s.instanceId}/operations/redeploy-stack`, { resourceId: s.id, values: { forceRebuild: true, pull: true } }),
      `Force-rebuilding "${s.name}"…`,
    );
  };
  const openConsole = (m: FleetMember, mode: 'shell' | 'logs') =>
    navigate(`/connectors/${m.instanceId}/console/container/${encodeURIComponent(m.id)}?mode=${mode}`);

  async function bulk(items: { m: FleetMember }[], run: (m: FleetMember) => Promise<unknown>, label: string) {
    if (!items.length) return;
    if (!confirm(`${label} ${items.length} container${items.length === 1 ? '' : 's'} across the fleet?`)) return;
    const keys = items.map((x) => memberKey(x.m));
    await withBusy(keys, async () => {
      const res = await Promise.allSettled(items.map((x) => run(x.m)));
      const failed = res.filter((r) => r.status === 'rejected').length;
      setMsg(`${label}: ${items.length - failed} ok${failed ? `, ${failed} failed` : ''}.`);
    });
    setSelected(new Set());
  }

  if (!fleet && !err) return <div className="py-20 text-center text-muted-foreground"><Loader2 className="h-6 w-6 animate-spin inline" /></div>;

  const t = fleet?.totals;
  const tiles: { key: Focus; label: string; value: number; tone?: 'warn' | 'bad' | 'good'; view?: 'stacks' }[] = [
    { key: null, label: 'Hosts', value: t ? t.online : 0 },
    { key: 'running', label: 'Running', value: t?.running ?? 0, tone: 'good' },
    { key: 'unhealthy', label: 'Unhealthy', value: t?.unhealthy ?? 0, tone: 'bad' },
    { key: 'stopped', label: 'Stopped', value: t?.stopped ?? 0 },
    { key: null, label: 'Stacks', value: t?.stacks ?? 0, view: 'stacks' },
    { key: 'updates', label: 'To pull', value: t?.updates ?? 0, tone: 'warn' },
    { key: null, label: 'Disk', value: t?.diskUsedGb ?? 0 },
  ];

  return (
    <>
      <PageHeader title="Docker Fleet" description="Every Docker host, stack, and container in one place."
        actions={
          <div className="flex items-center gap-2">
            {live && <span className="flex items-center gap-1.5 text-xs text-emerald-400"><span className="h-2 w-2 rounded-full bg-emerald-400 animate-pulse" />Live</span>}
            {loadedAt && <span className="text-xs text-muted-foreground hidden sm:inline">Updated {loadedAt.toLocaleTimeString()}</span>}
            {canAct && (
              <Button variant="outline" onClick={() => void checkUpdates()} disabled={checking} title="Ask every registry now instead of waiting for the 6-hour cache">
                <SearchCheck className={cn('h-4 w-4', checking && 'animate-pulse')} /> Check for updates
              </Button>
            )}
            <Button variant="outline" onClick={() => load(true)} disabled={refreshing}>
              <RefreshCw className={cn('h-4 w-4', refreshing && 'animate-spin')} /> Refresh
            </Button>
          </div>
        } />

      {err && <div className="mb-4 text-sm rounded-md px-3 py-2 border border-destructive/40 bg-destructive/10 text-destructive">{err}</div>}
      {msg && <div className="mb-4 text-sm rounded-md px-3 py-2 border border-primary/30 bg-primary/10 text-foreground">{msg}</div>}
      {updateReport && (
        <div className={cn('mb-4 text-sm rounded-md px-3 py-2 border', updateReport.failures.length ? 'border-destructive/40 bg-destructive/10' : 'border-emerald-500/40 bg-emerald-500/10')}>
          <div className="flex items-start justify-between gap-2">
            <span className={updateReport.failures.length ? 'text-destructive' : 'text-emerald-400'}>{updateReport.summary}</span>
            <button type="button" className="text-muted-foreground hover:text-foreground" title="Dismiss" onClick={() => setUpdateReport(null)}><X className="h-4 w-4" /></button>
          </div>
          {updateReport.failures.length > 0 && (
            <ul className="mt-2 space-y-1.5">
              {updateReport.failures.map((f) => (
                <li key={f.name}><span className="font-medium">{f.name}</span>: <span className="whitespace-pre-wrap text-muted-foreground">{f.message}</span></li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Summary strip */}
      <div className="grid grid-cols-3 sm:grid-cols-4 lg:grid-cols-7 gap-2 mb-4">
        {tiles.map((tile, i) => {
          const active = (tile.key !== null && focus === tile.key) || (tile.view === 'stacks' && view === 'stacks' && !focus);
          const clickable = tile.key !== null || !!tile.view;
          const onTile = () => {
            if (tile.view) { setView(tile.view); setFocus(null); }
            else if (tile.key !== null) setFocus(active ? null : tile.key);
          };
          return (
            <button key={i} disabled={!clickable}
              onClick={onTile}
              className={cn('rounded-lg border px-3 py-2 text-left transition-colors',
                active ? 'border-primary bg-primary/10'
                  : clickable ? 'border-border bg-card hover:border-primary/40' : 'border-border bg-card',
                !clickable && 'cursor-default')}>
              <p className="text-[11px] uppercase tracking-wider text-muted-foreground">{tile.label}{tile.key === null && tile.label === 'Hosts' && t ? ` / ${t.hosts}` : ''}</p>
              <p className={cn('text-xl font-semibold tabular-nums',
                tile.tone === 'bad' && tile.value > 0 && 'text-destructive',
                tile.tone === 'warn' && tile.value > 0 && 'text-amber-400',
                tile.tone === 'good' && 'text-emerald-400')}>
                {tile.value}{tile.label === 'Disk' ? ' GB' : ''}
              </p>
            </button>
          );
        })}
      </div>

      {/* Control bar */}
      <div className="flex flex-wrap items-center gap-2 mb-4">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="h-4 w-4 absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" />
          <Input className="pl-8" placeholder="Search containers, images, stacks…" value={q} onChange={(e) => setQ(e.target.value)} />
          {q && <button onClick={() => setQ('')} className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"><X className="h-4 w-4" /></button>}
        </div>
        <div className="inline-flex rounded-md border border-border overflow-hidden text-sm">
          {(['stacks', 'containers'] as const).map((v) => (
            <button key={v} onClick={() => setView(v)}
              className={cn('px-3 py-1.5 capitalize', view === v ? 'bg-primary text-primary-foreground' : 'text-muted-foreground')}>{v}</button>
          ))}
        </div>
        {focus && <Button variant="ghost" size="sm" onClick={() => setFocus(null)}>Clear filter: {focus} <X className="h-3.5 w-3.5" /></Button>}
      </div>

      <CerebroPlumbing canAct={canAct} canWrite={can('connectors:write')} onChanged={() => void load(true)} />

      {/* Fleet bulk actions */}
      {canAct && (
        <div className="flex flex-wrap items-center gap-2 mb-4">
          <Button variant="outline" size="sm" disabled={!unhealthy.length} onClick={() => bulk(unhealthy, (m) => containerAction(m, 'restart'), 'Restart')}>
            <RotateCw className="h-4 w-4" /> Restart unhealthy ({unhealthy.length})
          </Button>
          <Button variant="outline" size="sm" disabled={!outdated.length}
            title="Pull & recreate every container whose tag has a newer published image. Images built on a host are never included. To try one first, use Update on its row, or tick some and use Pull updates in the selection bar."
            onClick={() => { if (confirm(`Pull the new image and recreate ${outdated.length} container${outdated.length === 1 ? '' : 's'} across the fleet?`)) void runUpdates(outdated.map((x) => x.m), 'Pull updates'); }}>
            <ArrowUpCircle className="h-4 w-4 text-amber-400" /> Pull updates ({outdated.length})
          </Button>
          {selected.size > 0 && (
            <div className="flex items-center gap-1 ml-auto rounded-md border border-primary/40 bg-primary/5 px-2 py-1">
              <span className="text-xs text-muted-foreground mr-1">{selected.size} selected</span>
              <Button variant="ghost" size="sm" disabled={!selectedOutdated.length}
                title={selectedOutdated.length ? 'Pull the new image and recreate only the selected containers that have one' : 'None of the selected containers has a newer image'}
                onClick={() => { if (confirm(`Pull the new image and recreate ${selectedOutdated.map((x) => x.m.name).join(', ')}?`)) void runUpdates(selectedOutdated.map((x) => x.m), 'Pull updates (selected)'); }}>
                <ArrowUpCircle className="h-4 w-4 text-amber-400" /> Pull updates ({selectedOutdated.length})
              </Button>
              <Button variant="ghost" size="sm" onClick={() => bulk(selectedMembers, (m) => containerAction(m, 'start'), 'Start')}><Play className="h-4 w-4" /></Button>
              <Button variant="ghost" size="sm" onClick={() => bulk(stoppable, (m) => containerAction(m, 'stop'), 'Stop')}><Square className="h-4 w-4" /></Button>
              <Button variant="ghost" size="sm" onClick={() => bulk(selectedMembers, (m) => containerAction(m, 'restart'), 'Restart')}><RotateCw className="h-4 w-4" /></Button>
              <Button variant="ghost" size="sm" onClick={() => setSelected(new Set())}><X className="h-4 w-4" /></Button>
            </div>
          )}
        </div>
      )}

      {view === 'stacks'
        ? <StacksView fleet={fleet!} {...{ query, focus, memberVisible, collapsedHosts, setCollapsedHosts, expandedStacks, setExpandedStacks, selected, setSelected, busy, canAct, containerAction, containerRecreate, openOp, stackAction, stackUpdate, stackForceRebuild, openConsole, memberKey, refreshHost, hostBusy, canReplicate, redeployFromGit }} />
        : <ContainersView members={allMembers.filter((x) => memberVisible(x.m, x.stack))} {...{ selected, setSelected, busy, canAct, containerAction, containerRecreate, openConsole, memberKey }} />}

      {activeOp && (
        <OperationDialog
          operation={activeOp.operation}
          instanceId={activeOp.instanceId}
          resourceId={activeOp.resourceId}
          seed={activeOp.seed}
          open={!!activeOp}
          onClose={() => setActiveOp(null)}
          onDone={() => { setActiveOp(null); load(true); }}
        />
      )}
    </>
  );
}

// ── Stacks (host accordion) ───────────────────────────────────────

function StacksView(p: {
  fleet: DockerFleet; query: string; focus: Focus;
  memberVisible: (m: FleetMember, s: FleetStack) => boolean;
  collapsedHosts: Set<string>; setCollapsedHosts: (s: Set<string>) => void;
  expandedStacks: Set<string>; setExpandedStacks: (s: Set<string>) => void;
  selected: Set<string>; setSelected: (s: Set<string>) => void; busy: Set<string>; canAct: boolean;
  containerAction: (m: FleetMember, a: string) => void; containerRecreate: (m: FleetMember) => void;
  openOp: (opId: string, instanceId: string, resourceId?: string, seed?: Record<string, unknown>) => void;
  stackAction: (s: FleetStack, actionId: string) => void; stackUpdate: (s: FleetStack) => void; stackForceRebuild: (s: FleetStack) => void;
  openConsole: (m: FleetMember, mode: 'shell' | 'logs') => void;
  memberKey: (m: FleetMember) => string;
  refreshHost: (instanceId: string) => void; hostBusy: Set<string>;
  canReplicate: boolean; redeployFromGit: (s: FleetStack, rebuild?: boolean) => void;
}) {
  const toggle = (set: Set<string>, setter: (s: Set<string>) => void, id: string) => {
    const n = new Set(set); n.has(id) ? n.delete(id) : n.add(id); setter(n);
  };
  return (
    <div className="space-y-3">
      {p.fleet.hosts.map((h) => {
        const stacks = h.stacks
          .map((s) => ({ s, members: s.members.filter((m) => p.memberVisible(m, s)) }))
          .filter((x) => (p.query || p.focus) ? x.members.length > 0 : true);
        if ((p.query || p.focus) && stacks.length === 0) return null;
        const collapsed = p.collapsedHosts.has(h.instanceId);
        return (
          <Card key={h.instanceId}>
            <div className="w-full flex items-center gap-3 px-4 py-3">
              <button onClick={() => toggle(p.collapsedHosts, p.setCollapsedHosts, h.instanceId)}
                className="flex items-center gap-3 min-w-0 flex-1 text-left">
                {collapsed ? <ChevronRight className="h-4 w-4 shrink-0" /> : <ChevronDown className="h-4 w-4 shrink-0" />}
                <Server className="h-4 w-4 shrink-0 text-muted-foreground" />
                <span className="font-semibold">{h.name}</span>
                {h.address && <span className="font-mono text-xs text-muted-foreground shrink-0">{h.address}</span>}
                <span className={cn('h-2 w-2 rounded-full shrink-0', h.online ? 'bg-emerald-400' : 'bg-destructive')} title={h.online ? 'Online' : (h.error ?? 'Offline')} />
                <div className="ml-auto flex items-center gap-2 text-xs text-muted-foreground flex-wrap justify-end">
                  {!h.online ? <span className="text-destructive">{h.error ?? 'offline'}</span> : <>
                    <span className="text-emerald-400">{h.metrics.running} up</span>
                    {h.metrics.unhealthy > 0 && <span className="text-destructive">{h.metrics.unhealthy} unhealthy</span>}
                    {h.metrics.stopped > 0 && <span>{h.metrics.stopped} stopped</span>}
                    {(() => {
                      // The socket proxy is updated from Cerebro plumbing, not pulled here: count it apart.
                      const proxyUpd = h.stacks.flatMap((s) => s.members).filter((m) => m.plumbing && m.hasUpdate).length;
                      const pull = Math.max(0, h.metrics.updates - proxyUpd);
                      return <>
                        {pull > 0 && <span className="text-amber-400" title="Containers whose tag has a newer published image">{pull} to pull</span>}
                        {proxyUpd > 0 && <PlumbingUpdateLink />}
                      </>;
                    })()}
                    <span className="opacity-50">·</span>
                    {h.metrics.hostLoadPct != null && <span>CPU {h.metrics.hostLoadPct}%</span>}
                    {h.metrics.hostMemUsedPct != null && <span>MEM {h.metrics.hostMemUsedPct}%</span>}
                    {h.metrics.hostRootDiskPct != null && <span>DISK {h.metrics.hostRootDiskPct}%</span>}
                  </>}
                </div>
              </button>
              <button
                onClick={() => p.refreshHost(h.instanceId)}
                disabled={p.hostBusy.has(h.instanceId)}
                title="Refresh this host"
                aria-label={`Refresh ${h.name}`}
                className="shrink-0 rounded-md p-1.5 text-muted-foreground hover:text-foreground hover:bg-muted/50 disabled:opacity-50"
              >
                <RefreshCw className={cn('h-4 w-4', p.hostBusy.has(h.instanceId) && 'animate-spin')} />
              </button>
            </div>
            {!collapsed && (
              <CardContent className="pt-0 pb-2">
                {stacks.length === 0 ? <p className="text-sm text-muted-foreground py-3">No stacks.</p> : (
                  <div className="divide-y divide-border/50">
                    {stacks.map(({ s, members }) => {
                      const open = p.expandedStacks.has(`${h.instanceId}::${s.id}`);
                      return (
                        <div key={s.id} className="py-1">
                          <div className="flex items-center gap-2 py-1.5">
                            <button onClick={() => toggle(p.expandedStacks, p.setExpandedStacks, `${h.instanceId}::${s.id}`)} className="flex items-center gap-2 min-w-0 flex-1 text-left">
                              {open ? <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" /> : <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />}
                              <Boxes className="h-4 w-4 shrink-0 text-muted-foreground" />
                              <span className="font-medium truncate">{s.name}</span>
                              <span className={cn('text-[11px] rounded-full px-2 py-0.5 capitalize shrink-0', statusBadgeColor(s.status))}>{s.status}</span>
                              <span className="text-xs text-muted-foreground shrink-0">{s.running}/{s.containers}</span>
                              {(() => {
                                const proxyUpd = s.members.filter((m) => m.plumbing && m.hasUpdate).length;
                                const pull = Math.max(0, s.updates - proxyUpd);
                                return <>
                                  {pull > 0 && <span title="Containers whose tag has a newer published image — open the stack to see what changed" className="text-[11px] rounded-md border border-amber-500/50 bg-amber-500/15 text-amber-400 px-1.5 py-0.5 shrink-0">{pull} to pull</span>}
                                  {proxyUpd > 0 && <PlumbingUpdateLink />}
                                </>;
                              })()}
                              {(() => {
                                const based = s.members.filter((m) => m.update?.kind === 'base');
                                if (!based.length) return null;
                                const refs = [...new Set(based.map((m) => m.update?.base?.ref).filter(Boolean))].join(', ');
                                return <span title={`Built on this host from ${refs}, which has a newer image. Rebuild to pick up its fixes — pulling wouldn't.`} className="text-[11px] rounded-md border border-sky-500/50 bg-sky-500/15 text-sky-400 px-1.5 py-0.5 shrink-0">base updated</span>;
                              })()}
                              {s.replicator?.sourceUpdate && <span title={`App Replicator: the git repo moved${s.replicator.availableCommit ? ` (${s.replicator.deployedCommit ?? '?'} → ${s.replicator.availableCommit})` : ''}. Redeploy from git to rebuild.`} className="text-[11px] rounded-md border border-sky-500/50 bg-sky-500/15 text-sky-400 px-1.5 py-0.5 shrink-0">source changed</span>}
                            </button>
                            {p.canAct && (
                              <div className="flex items-center gap-0.5 shrink-0">
                                {s.replicator?.sourceUpdate && p.canReplicate && (
                                  <IconBtn title={`Redeploy from git${s.replicator.availableCommit ? ` (${s.replicator.deployedCommit ?? '?'} → ${s.replicator.availableCommit})` : ''}`} onClick={() => p.redeployFromGit(s)}><GitBranch className="h-4 w-4 text-sky-400" /></IconBtn>
                                )}
                                {s.members.some((m) => m.update?.kind === 'base') && (
                                  s.replicator && p.canReplicate
                                    ? <IconBtn title="Rebuild from git with the newer base image (build --no-cache --pull)" onClick={() => p.redeployFromGit(s, true)}><Hammer className="h-4 w-4 text-sky-400" /></IconBtn>
                                    : s.managed
                                      ? null /* the stack's own Force rebuild button lights up below */
                                      : <span title="Cerebro doesn't hold this stack's compose. Rebuild on the host: docker compose build --pull && docker compose up -d" className="h-7 w-7 inline-flex items-center justify-center text-sky-400/60"><Hammer className="h-4 w-4" /></span>
                                )}
                                {/* Compose management — only for Cerebro-managed stacks (we hold their compose). */}
                                {s.managed && <>
                                  <IconBtn title={editTitle(s)} onClick={() => p.openOp('edit-stack', s.instanceId, s.id)}><Pencil className="h-4 w-4" /></IconBtn>
                                  <IconBtn title="Redeploy (pull / recreate options)" onClick={() => p.openOp('redeploy-stack', s.instanceId, s.id)}><Rocket className="h-4 w-4" /></IconBtn>
                                  <IconBtn title={s.members.some((m) => m.update?.kind === 'base') && !s.replicator ? 'Rebuild with the newer base image (build --no-cache --pull + recreate)' : 'Force rebuild (pull + build --no-cache + recreate)'} onClick={() => p.stackForceRebuild(s)}><Hammer className={cn('h-4 w-4', s.members.some((m) => m.update?.kind === 'base') && !s.replicator && 'text-sky-400')} /></IconBtn>
                                  <IconBtn title="Roll back to previous" onClick={() => p.openOp('rollback-stack', s.instanceId, s.id)}><History className="h-4 w-4" /></IconBtn>
                                  <IconBtn title="Check drift" onClick={() => p.openOp('stack-check-drift', s.instanceId, s.id)}><GitCompare className="h-4 w-4" /></IconBtn>
                                </>}
                                {/* Unmanaged stacks: one-click update (pull+recreate every member) + import path. */}
                                {!s.managed && <>
                                  {s.members.some((m) => !m.plumbing) && <IconBtn title="Update stack (pull latest image + recreate every container)" onClick={() => p.stackUpdate(s)}><ArrowUpCircle className={cn('h-4 w-4', s.updates > 0 && 'text-amber-400')} /></IconBtn>}
                                  <IconBtn title="Import to manage (paste compose or point at a git repo)" onClick={() => p.openOp('deploy-stack', s.instanceId, undefined, { name: s.id })}><Rocket className="h-4 w-4" /></IconBtn>
                                </>}
                                {/* Whole-stack lifecycle — works on ANY stack (acts on its containers). */}
                                {STACK_STOPPED.has(s.status)
                                  ? <IconBtn title="Start stack" onClick={() => p.stackAction(s, 'start')}><Play className="h-4 w-4" /></IconBtn>
                                  : <>
                                    <IconBtn title="Restart stack" onClick={() => p.stackAction(s, 'restart')}><RotateCw className="h-4 w-4" /></IconBtn>
                                    {/* Stopping the stack that holds the socket proxy would cut Cerebro off from this host. */}
                                    {!s.members.some((m) => m.plumbing === 'socket-proxy') && <IconBtn title="Stop stack" onClick={() => p.stackAction(s, 'stop')}><Square className="h-4 w-4" /></IconBtn>}
                                  </>}
                              </div>
                            )}
                          </div>
                          {open && (
                            <div className="ml-6 border-l border-border/50 pl-3 pb-1">
                              {members.map((m) => <MemberRow key={m.id} m={m} {...p} />)}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </CardContent>
            )}
          </Card>
        );
      })}
    </div>
  );
}

// ── Containers (flat table) ───────────────────────────────────────

function ContainersView(p: {
  members: { m: FleetMember; host: FleetHost; stack: FleetStack }[];
  selected: Set<string>; setSelected: (s: Set<string>) => void; busy: Set<string>; canAct: boolean;
  containerAction: (m: FleetMember, a: string) => void; containerRecreate: (m: FleetMember) => void;
  openConsole: (m: FleetMember, mode: 'shell' | 'logs') => void; memberKey: (m: FleetMember) => string;
}) {
  return (
    <Card>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-xs uppercase tracking-wider text-muted-foreground border-b border-border">
            <tr>
              <th className="px-3 py-2 text-left w-8"></th>
              <th className="px-3 py-2 text-left">Container</th>
              <th className="px-3 py-2 text-left">Host</th>
              <th className="px-3 py-2 text-left">Stack</th>
              <th className="px-3 py-2 text-left">Image</th>
              <th className="px-3 py-2 text-left">Ports</th>
              <th className="px-3 py-2 text-left">Status</th>
              <th className="px-3 py-2 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/50">
            {p.members.length === 0 && <tr><td colSpan={8} className="px-3 py-8 text-center text-muted-foreground">No containers match.</td></tr>}
            {p.members.map(({ m, host, stack }) => (
              <tr key={p.memberKey(m)} className="hover:bg-muted/20">
                <td className="px-3 py-2">
                  {p.canAct && <input type="checkbox" checked={p.selected.has(p.memberKey(m))} onChange={() => {
                    const n = new Set(p.selected); const k = p.memberKey(m); n.has(k) ? n.delete(k) : n.add(k); p.setSelected(n);
                  }} />}
                </td>
                <td className="px-3 py-2 font-medium">{m.name}</td>
                <td className="px-3 py-2 text-muted-foreground">{host.name}</td>
                <td className="px-3 py-2 text-muted-foreground">{stack.name}</td>
                <td className="px-3 py-2 font-mono text-xs text-muted-foreground">{m.image}{m.update && <UpdateChip u={m.update} className="ml-2" />}{m.update && <UpdateLine u={m.update} />}</td>
                <td className="px-3 py-2 font-mono text-xs text-muted-foreground whitespace-nowrap">{m.ports || '—'}</td>
                <td className="px-3 py-2"><span className={cn('text-[11px] rounded-full px-2 py-0.5 capitalize', statusBadgeColor(m.status))}>{m.status}</span></td>
                <td className="px-3 py-2"><div className="flex items-center justify-end gap-0.5"><MemberActions m={m} {...p} /></div></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

// ── Shared row bits ───────────────────────────────────────────────

function MemberRow(p: {
  m: FleetMember; selected: Set<string>; setSelected: (s: Set<string>) => void; busy: Set<string>; canAct: boolean;
  containerAction: (m: FleetMember, a: string) => void; containerRecreate: (m: FleetMember) => void;
  openConsole: (m: FleetMember, mode: 'shell' | 'logs') => void; memberKey: (m: FleetMember) => string;
}) {
  const { m } = p; const k = p.memberKey(m);
  return (
    <div className="py-1">
    <div className="flex items-center gap-2">
      {p.canAct && <input type="checkbox" className="shrink-0" checked={p.selected.has(k)} onChange={() => {
        const n = new Set(p.selected); n.has(k) ? n.delete(k) : n.add(k); p.setSelected(n);
      }} />}
      <span className={cn('h-2 w-2 rounded-full shrink-0', statusDot(m.status))} title={m.status} />
      <span className="text-sm truncate">{m.service || m.name}</span>
      <span className="font-mono text-xs text-muted-foreground truncate hidden sm:inline">{m.image}</span>
      {m.ports && (
        <span title={`Published ports: ${m.ports}`}
          className="font-mono text-[11px] rounded-md border border-border bg-muted/40 text-muted-foreground px-1.5 py-0.5 shrink-0 hidden md:inline">
          {m.ports}
        </span>
      )}
      {m.update && (m.plumbing && m.hasUpdate ? <PlumbingUpdateLink /> : <UpdateChip u={m.update} />)}
      <div className="ml-auto flex items-center gap-0.5 shrink-0"><MemberActions {...p} /></div>
    </div>
    {m.update && <UpdateLine u={m.update} className="ml-6" />}
    </div>
  );
}

function MemberActions(p: {
  m: FleetMember; busy: Set<string>; canAct: boolean;
  containerAction: (m: FleetMember, a: string) => void; containerRecreate: (m: FleetMember) => void;
  openConsole: (m: FleetMember, mode: 'shell' | 'logs') => void; memberKey: (m: FleetMember) => string;
}) {
  const { m } = p;
  if (!p.canAct) return null;
  const isBusy = p.busy.has(p.memberKey(m));
  if (isBusy) return <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />;
  const running = RUNNING_LIKE.has(m.status);
  const isProxy = m.plumbing === 'socket-proxy';
  return (
    <>
      {m.plumbing && (
        <button title={PLUMBING_TITLE[m.plumbing]} onClick={() => document.getElementById('cerebro-plumbing')?.scrollIntoView({ behavior: 'smooth' })}
          className="inline-flex items-center gap-1 rounded-md border border-primary/40 bg-primary/10 px-1.5 py-0.5 text-[11px] text-primary mr-1">
          <ShieldCheck className="h-3 w-3" />{m.plumbing === 'canary' ? 'test proxy' : 'Cerebro'}
        </button>
      )}
      {running
        ? !isProxy && <IconBtn title="Stop" onClick={() => p.containerAction(m, 'stop')}><Square className="h-4 w-4" /></IconBtn>
        : <IconBtn title="Start" onClick={() => p.containerAction(m, 'start')}><Play className="h-4 w-4" /></IconBtn>}
      <IconBtn title="Restart" onClick={() => p.containerAction(m, 'restart')}><RotateCw className="h-4 w-4" /></IconBtn>
      {!m.plumbing && (m.hasUpdate
        ? (
          <button title={recreateTitle(m)} onClick={() => p.containerRecreate(m)}
            className="mr-1 inline-flex items-center gap-1 rounded-md border border-amber-500/50 bg-amber-500/10 px-1.5 py-0.5 text-[11px] text-amber-400 hover:bg-amber-500/20">
            <ArrowUpCircle className="h-3.5 w-3.5" /> Update
          </button>
        )
        : (
          <IconBtn title={recreateTitle(m)} onClick={() => p.containerRecreate(m)}>
            <ArrowUpCircle className="h-4 w-4" />
          </IconBtn>
        ))}
      <IconBtn title="Shell" onClick={() => p.openConsole(m, 'shell')}><Terminal className="h-4 w-4" /></IconBtn>
      <IconBtn title="Logs" onClick={() => p.openConsole(m, 'logs')}><ScrollText className="h-4 w-4" /></IconBtn>
    </>
  );
}

const PLUMBING_TITLE: Record<string, string> = {
  'socket-proxy': 'The socket proxy Cerebro reaches this host through. Update it from Cerebro plumbing (tested first, rolled back on failure); stopping it here is disabled.',
  'cerebro-core': 'Part of Cerebro itself. Update it on its host with docker compose; Cerebro can\'t replace its own containers.',
  canary: 'A guarded update\'s temporary test proxy. Removed automatically when the update finishes.',
};

function IconBtn({ title, onClick, children }: { title: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button title={title} onClick={onClick}
      className="h-7 w-7 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground transition-colors">
      {children}
    </button>
  );
}

function statusDot(status: string): string {
  if (status === 'unhealthy' || STOPPED_LIKE.has(status)) return status === 'unhealthy' ? 'bg-destructive' : 'bg-muted-foreground';
  if (status === 'running') return 'bg-emerald-400';
  return 'bg-amber-400';
}

// ── Image update states (see FleetUpdateKind in @cerebro/shared) ──

/** Pull before recreating — except images built on the host, where the tag is upstream's image. */
function shouldPull(m: FleetMember): boolean {
  const k = m.update?.kind;
  return k !== 'local' && k !== 'source' && k !== 'base';
}

function recreateTitle(m: FleetMember): string {
  if (m.hasUpdate) return `Pull & recreate — ${describeUpdate(m.update) ?? 'a newer image is published'}`;
  if (!shouldPull(m)) return 'Recreate (no pull — this image was built on the host)';
  return 'Recreate (pulls the tag first; already up to date if nothing changed)';
}

function ago(iso?: string): string | null {
  if (!iso) return null;
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return null;
  const m = Math.round(ms / 60_000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

function shortDate(iso?: string): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/**
 * "1.4.2 (Nov 12)" — version label when it tells the two images apart, else short digest; plus
 * build date. Base images leak their own version label (ollama says "24.04"), so a version that's
 * the same on both sides is ignored.
 */
function imageLabel(x?: { digest?: string; created?: string; version?: string }, other?: { version?: string }): string | null {
  if (!x) return null;
  const useVersion = !!x.version && !!other?.version && x.version !== other.version;
  const id = (useVersion ? x.version : undefined) ?? x.digest;
  const when = shortDate(x.created);
  if (!id && !when) return null;
  return [id, when && (id ? `(${when})` : when)].filter(Boolean).join(' ');
}

function describeUpdate(u?: FleetImageUpdate): string | null {
  if (!u) return null;
  const checked = ago(u.checkedAt);
  const tail = checked ? ` Checked ${checked}.` : '';
  switch (u.kind) {
    case 'pull': {
      const from = imageLabel(u.current, u.available); const to = imageLabel(u.available, u.current);
      return `New image published${u.registry ? ` on ${u.registry}` : ''}${from || to ? `: ${from ?? 'running'} → ${to ?? 'newer'}` : ''}.${newerNote(u)}${tail}`;
    }
    case 'source':
      return `Built from git by App Replicator and the repo moved${u.commits?.to ? ` (${u.commits.from ?? '?'} → ${u.commits.to})` : ''}. Redeploy from git to rebuild — pulling would replace the build with upstream's image.${tail}`;
    case 'base':
      return `Built on this host from ${u.base?.ref ?? 'a base image'}, which ${u.base?.how === 'pulled' ? 'has a newer copy on this host' : 'has a newer published image'}. Rebuild to pick up its fixes — pulling wouldn't.${tail}`;
    case 'local':
      return `Built on this host${u.base ? ` from ${u.base.ref} (still current)` : ''}. Nothing to pull — rebuild to update.${tail}`;
    case 'current':
      return `Up to date with ${u.registry ?? 'its registry'}.${newerNote(u)}${tail}`;
    case 'unknown':
      return `Couldn't check the registry${u.reason ? ` (${u.reason})` : ' (private, offline or rate-limited)'}.${newerNote(u)}${tail}`;
    default:
      return 'Not checked yet.';
  }
}

/** One quiet chip for the states that need a decision; nothing for up-to-date / unknown. */
/** A socket-proxy update: done from the Cerebro plumbing panel (tested first, rolled back on failure). */
function PlumbingUpdateLink() {
  return (
    <button type="button"
      title="Cerebro's socket proxy has a new image. Update it from Cerebro plumbing at the top of this page: Check tests it as a second proxy first, Update swaps it and rolls back on failure."
      onClick={(e) => { e.stopPropagation(); document.getElementById('cerebro-plumbing')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); }}
      className="text-[11px] rounded-md border border-primary/50 bg-primary/10 text-primary px-1.5 py-0.5 shrink-0 hover:bg-primary/20">
      proxy update · open Cerebro plumbing
    </button>
  );
}

function UpdateChip({ u, className }: { u: FleetImageUpdate; className?: string }) {
  const title = describeUpdate(u) ?? undefined;
  if (u.kind === 'pull') return <span title={title} className={cn('text-[11px] rounded-md border border-amber-500/50 bg-amber-500/15 text-amber-400 px-1.5 py-0.5 shrink-0', className)}>new image</span>;
  if (u.kind === 'source') return <span title={title} className={cn('text-[11px] rounded-md border border-sky-500/50 bg-sky-500/15 text-sky-400 px-1.5 py-0.5 shrink-0', className)}>source changed</span>;
  if (u.kind === 'base') return <span title={title} className={cn('text-[11px] rounded-md border border-sky-500/50 bg-sky-500/15 text-sky-400 px-1.5 py-0.5 shrink-0', className)}>base updated</span>;
  if (u.kind === 'local') return <span title={title} className={cn('text-[11px] text-muted-foreground/70 shrink-0', className)}>built here</span>;
  if (u.newer && (u.kind === 'current' || u.kind === 'unknown' || u.kind === 'checking')) {
    return <span title={title} className={cn('text-[11px] rounded-md border border-border bg-muted/40 text-muted-foreground px-1.5 py-0.5 shrink-0', className)}>newer version</span>;
  }
  return null;
}

/** What the update actually is — only for states with something to do. */
function UpdateLine({ u, className }: { u: FleetImageUpdate; className?: string }) {
  const newerOnly = !!u.newer && (u.kind === 'current' || u.kind === 'unknown' || u.kind === 'checking');
  if (u.kind !== 'pull' && u.kind !== 'source' && u.kind !== 'base' && !newerOnly) return null;
  const checked = ago(u.checkedAt);
  const when = shortDate(u.base?.usedCreated);
  return (
    <div className={cn('flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground font-sans', className)}>
      {u.kind === 'pull' && <>
        <span><span className="font-mono">{imageLabel(u.current, u.available) ?? 'running'}</span> → <span className="font-mono text-amber-400">{imageLabel(u.available, u.current) ?? 'newer image'}</span></span>
        {u.registry && <span>· {u.registry}</span>}
      </>}
      {u.kind === 'source' && <>
        <span>git <span className="font-mono">{u.commits?.from ?? '?'}</span> → <span className="font-mono text-sky-400">{u.commits?.to ?? 'newer'}</span></span>
        <span>· redeploy from git to rebuild</span>
      </>}
      {u.kind === 'base' && <>
        <span>built from <span className="font-mono">{u.base?.ref}</span>{when ? ` (${when})` : ''} → <span className="text-sky-400">{u.base?.how === 'pulled' ? 'newer copy on host' : 'newer image published'}</span></span>
        <span>· rebuild to pick it up</span>
      </>}
      {u.newer && (
        <span title="Pinned tag — never changed automatically. Edit the compose to move to it.">
          {u.kind === 'pull' ? '· ' : ''}newer version <span className="font-mono text-foreground/80">{u.newer.tag}</span> ({u.newer.kind}){u.nextMajor ? <> · next major <span className="font-mono">{u.nextMajor}</span></> : null}
          {newerOnly ? ' · change the tag to move' : ''}
        </span>
      )}
      {u.notesUrl && (
        <a href={u.notesUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 hover:text-foreground underline-offset-2 hover:underline">
          · release notes <ExternalLink className="h-3 w-3" />
        </a>
      )}
      {checked && <span className="opacity-70">· checked {checked}</span>}
    </div>
  );
}

function newerNote(u: FleetImageUpdate): string {
  if (!u.newer) return '';
  return ` A newer ${u.newer.kind} release is out: ${u.newer.tag}${u.nextMajor ? ` (next major: ${u.nextMajor})` : ''} — change the tag to move to it.`;
}

/** Edit button title — mentions newer pinned versions so the edit is the obvious next step. */
function editTitle(s: FleetStack): string {
  const newer = s.members.filter((m) => m.update?.newer).map((m) => `${m.service || m.name} → ${m.update!.newer!.tag}`);
  return newer.length ? `Edit & redeploy — newer version${newer.length === 1 ? '' : 's'}: ${newer.join(', ')}` : 'Edit & redeploy';
}
