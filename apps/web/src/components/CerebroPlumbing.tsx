import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, Loader2, ShieldCheck, ShieldAlert, ShieldX, ArrowUpCircle, FlaskConical, History, LifeBuoy, X } from 'lucide-react';
import type { ConnectorJobStatus, PlumbingHost, PlumbingOverview, PlumbingRun, PlumbingVerdict } from '@cerebro/shared';
import { api, ApiError } from '@/lib/api';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/**
 * Docker Fleet → Cerebro plumbing: the socket proxy Cerebro reaches each host
 * through, kept apart from ordinary containers. "Check" runs the new image as a
 * test proxy and probes it without changing anything; "Update" does the canary
 * handoff with automatic rollback. "Rescue" asks the health agent on a host's
 * machine to bring the proxy back when Cerebro can't reach the host.
 * See docs/cerebro-plumbing.md.
 */
export function CerebroPlumbing({ canAct, canWrite, onChanged }: { canAct: boolean; canWrite: boolean; onChanged?: () => void }) {
  const [data, setData] = useState<PlumbingOverview | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<Record<string, string>>({});
  const [notes, setNotes] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [history, setHistory] = useState<{ instanceId: string; runs: PlumbingRun[] } | null>(null);

  async function load() {
    try {
      const d = await api.get<PlumbingOverview>('/api/docker/plumbing');
      setData(d);
      setErr(null);
      // Open by default when something needs attention.
      if (d.hosts.some((h) => h.proxy?.updateAvailable || h.running || h.canaries.length || (!h.online && h.rescue?.proxyName))) setOpen(true);
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Could not load Cerebro plumbing.');
    }
  }
  useEffect(() => { void load(); }, []);

  const waitForJob = async (instanceId: string, jobId: string): Promise<ConnectorJobStatus | null> => {
    const until = Date.now() + 15 * 60_000;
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

  async function run(h: PlumbingHost, kind: 'check' | 'update', acceptReview = false) {
    const name = h.proxy?.name ?? 'the proxy';
    if (kind === 'update' && !acceptReview && !confirm(
      `Update ${name} on ${h.hostName}?\n\nCerebro first runs the new image as a test proxy on port ${data?.canaryPort ?? 23750} and checks every call it needs. ` +
      'It then updates the real proxy through the test proxy and rolls back automatically if the real one fails its checks.',
    )) return;
    setBusy((b) => ({ ...b, [h.instanceId]: kind === 'check' ? 'Checking with a test proxy…' : 'Updating through a test proxy…' }));
    setNotes((n) => { const x = { ...n }; delete x[h.instanceId]; return x; });
    try {
      const { jobId } = await api.post<{ jobId: string }>(`/api/docker/plumbing/hosts/${h.instanceId}/${kind}`, kind === 'update' ? { acceptReview } : {});
      const job = await waitForJob(h.instanceId, jobId);
      await load();
      const fresh = (await api.get<PlumbingRun[]>(`/api/docker/plumbing/history?instanceId=${h.instanceId}&limit=1`).catch(() => []))[0];
      // A Needs-review verdict on update: show the reasons and ask once more.
      if (kind === 'update' && fresh?.status === 'needs-confirm') {
        if (confirm(`The new image needs review before updating ${name}:\n\n- ${(fresh.reasons ?? []).join('\n- ')}\n\nUpdate anyway? It is still tested and rolled back on failure.`)) {
          return run(h, 'update', true);
        }
      }
      setNotes((n) => ({ ...n, [h.instanceId]: { ok: job?.status === 'success', text: job?.message ?? fresh?.message ?? 'Finished.' } }));
      if (kind === 'update') onChanged?.();
    } catch (e) {
      setNotes((n) => ({ ...n, [h.instanceId]: { ok: false, text: e instanceof ApiError ? e.message : 'Could not start.' } }));
    } finally {
      setBusy((b) => { const x = { ...b }; delete x[h.instanceId]; return x; });
    }
  }

  async function rescue(h: PlumbingHost) {
    const r = h.rescue;
    if (!r?.agentId || !r.proxyName) return;
    if (!confirm(
      `Rescue ${r.proxyName} on ${h.hostName}?\n\nThe health agent ${r.agentName} on that machine will, through its own local Docker socket, ` +
      'put back the previous proxy if an update left one aside, otherwise start the proxy if it is stopped, or restart it. It touches nothing else.',
    )) return;
    setBusy((b) => ({ ...b, [h.instanceId]: `Rescuing via ${r.agentName}…` }));
    setNotes((n) => { const x = { ...n }; delete x[h.instanceId]; return x; });
    try {
      const { jobId } = await api.post<{ jobId: string }>(`/api/docker/plumbing/hosts/${h.instanceId}/rescue`, {});
      const job = await waitForJob(h.instanceId, jobId);
      await load();
      setNotes((n) => ({ ...n, [h.instanceId]: { ok: job?.status === 'success', text: job?.message ?? 'Finished.' } }));
      onChanged?.();
    } catch (e) {
      setNotes((n) => ({ ...n, [h.instanceId]: { ok: false, text: e instanceof ApiError ? e.message : 'Could not start the rescue.' } }));
    } finally {
      setBusy((b) => { const x = { ...b }; delete x[h.instanceId]; return x; });
    }
  }

  async function setRescueAgent(h: PlumbingHost, agentId: string) {
    try {
      await api.put(`/api/docker/plumbing/hosts/${h.instanceId}/rescue-agent`, { agentId: agentId || null });
      await load();
    } catch (e) {
      setNotes((n) => ({ ...n, [h.instanceId]: { ok: false, text: e instanceof ApiError ? e.message : 'Could not save the rescue agent.' } }));
    }
  }

  async function setPolicy(policy: string) {
    try {
      await api.put('/api/docker/plumbing/policy', { policy });
      await load();
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Could not save the policy.');
    }
  }

  async function showHistory(instanceId: string) {
    if (history?.instanceId === instanceId) return setHistory(null);
    const runs = await api.get<PlumbingRun[]>(`/api/docker/plumbing/history?instanceId=${instanceId}&limit=10`).catch(() => []);
    setHistory({ instanceId, runs });
  }

  const proxies = data?.hosts.filter((h) => h.proxy) ?? [];
  const updates = proxies.filter((h) => h.proxy?.updateAvailable).length;

  return (
    <Card id="cerebro-plumbing" className="mb-4 border-primary/30">
      <CardContent className="p-3">
        <button className="flex w-full items-center gap-2 text-left" onClick={() => setOpen(!open)}>
          {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
          <ShieldCheck className="h-4 w-4 text-primary" />
          <span className="font-medium">Cerebro plumbing</span>
          <span className="text-xs text-muted-foreground">
            {data ? `${proxies.length} socket prox${proxies.length === 1 ? 'y' : 'ies'}` : 'Loading…'}
            {updates > 0 && <span className="ml-2 text-amber-400">{updates} update{updates === 1 ? '' : 's'} available</span>}
          </span>
          {data && <span className="ml-auto text-xs text-muted-foreground">Policy: {data.policy === 'notify' ? 'Notify' : 'Manual only'}</span>}
        </button>

        {open && (
          <div className="mt-3 space-y-3">
            <p className="text-xs text-muted-foreground">
              The proxies Cerebro reaches each Docker host through. They're updated here, never by plain Recreate or Update outdated:
              Cerebro tests the new image as a second proxy on port {data?.canaryPort ?? 23750}, swaps through it, and rolls back if the real one fails.
            </p>
            {err && <p className="text-sm text-destructive">{err}</p>}

            {data && (
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="text-muted-foreground">When a new proxy image appears:</span>
                <select
                  className="rounded-md border border-border bg-background px-2 py-1"
                  value={data.policy}
                  disabled={!canWrite}
                  onChange={(e) => void setPolicy(e.target.value)}
                >
                  <option value="notify">Notify me (alert, update with one click)</option>
                  <option value="manual">Manual only (no alert)</option>
                  <option value="auto" disabled>Auto-update if safe (later; {Math.min(data.successfulUpdates, 3)}/3 guarded updates done)</option>
                </select>
              </div>
            )}

            {data && (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="text-xs text-muted-foreground">
                    <tr className="text-left">
                      <th className="px-2 py-1 font-normal">Host</th>
                      <th className="px-2 py-1 font-normal">Proxy</th>
                      <th className="px-2 py-1 font-normal">Image</th>
                      <th className="px-2 py-1 font-normal">Last check</th>
                      <th className="px-2 py-1 font-normal" />
                    </tr>
                  </thead>
                  <tbody>
                    {data.hosts.map((h) => (
                      <HostRow key={h.instanceId} h={h} canAct={canAct} canWrite={canWrite} agents={data.agents ?? []}
                        onRescue={rescue} onSetAgent={setRescueAgent} busy={busy[h.instanceId]} note={notes[h.instanceId]}
                        onRun={run} onHistory={showHistory} history={history?.instanceId === h.instanceId ? history.runs : null}
                        onCloseHistory={() => setHistory(null)} />
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {data?.core && (
              <div className="rounded-md border border-border p-2 text-xs">
                <div className="mb-1 font-medium">Cerebro itself · {data.core.hostName}{data.core.stack ? ` · stack ${data.core.stack}` : ''}</div>
                <div className="flex flex-wrap gap-2">
                  {data.core.members.map((m) => (
                    <span key={m.name} className="rounded-md border border-border bg-muted/40 px-1.5 py-0.5 font-mono">
                      {m.name} <span className="text-muted-foreground">{m.image}</span>
                      {m.updateAvailable && <span className="ml-1 text-amber-400">update</span>}
                    </span>
                  ))}
                </div>
                <p className="mt-1 text-muted-foreground">Cerebro can't replace its own containers while running in them. Update this stack on its host: docker compose pull && docker compose up -d (or rebuild for locally built images).</p>
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function VerdictChip({ v }: { v?: PlumbingVerdict | null }) {
  if (!v) return null;
  const map = {
    safe: { cls: 'border-emerald-500/50 bg-emerald-500/15 text-emerald-400', icon: <ShieldCheck className="h-3 w-3" />, label: 'Safe' },
    review: { cls: 'border-amber-500/50 bg-amber-500/15 text-amber-400', icon: <ShieldAlert className="h-3 w-3" />, label: 'Needs review' },
    blocked: { cls: 'border-destructive/50 bg-destructive/15 text-destructive', icon: <ShieldX className="h-3 w-3" />, label: 'Blocked' },
  }[v];
  return <span className={cn('inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px]', map.cls)}>{map.icon}{map.label}</span>;
}

const when = (iso?: string | null) => (iso ? new Date(iso).toLocaleString() : '');

function HostRow(p: {
  h: PlumbingHost; canAct: boolean; canWrite: boolean; busy?: string; note?: { ok: boolean; text: string };
  agents: { id: string; name: string; online: boolean; kind: 'agent' | 'waypoint'; version: string | null }[];
  onRescue: (h: PlumbingHost) => void; onSetAgent: (h: PlumbingHost, agentId: string) => void;
  onRun: (h: PlumbingHost, kind: 'check' | 'update') => void;
  onHistory: (instanceId: string) => void; history: PlumbingRun[] | null; onCloseHistory: () => void;
}) {
  const { h } = p;
  const check = h.lastCheck;
  const lastUpdate = h.lastUpdate;
  const running = p.busy || (h.running ? (h.running.kind === 'check' ? 'Checking…' : 'Updating…') : null);
  const r = h.rescue;
  const rescueWhyNot = !r?.proxyName ? 'Cerebro has not seen a proxy on this host yet, so it does not know what to bring back.'
    : !r.agentId ? (r.ambiguous.length ? 'Several agents could be on this machine. Pick one under the host name.' : 'No health agent found on this machine. Install the Cerebro agent there, or pick one under the host name.')
    : !r.agentOnline ? `The agent ${r.agentName} is offline.`
    : !r.agentSupports ? `The agent ${r.agentName} runs ${r.agentVersion ?? 'an old version'}; rescue needs 0.11.0 or newer (agents update themselves after Cerebro is redeployed).`
    : null;
  const showRescue = !!r && !h.unsupported && (!h.online || (h.proxy && h.proxy.status !== 'running') || h.canaries.length > 0);
  return (
    <>
      <tr className="border-t border-border align-top">
        <td className="px-2 py-1.5">
          <div>{h.hostName}</div>
          {!h.online && <div className="text-xs text-destructive">{h.error ?? 'offline'}</div>}
          {r && r.port != null && (
            <div className="mt-0.5 flex items-center gap-1 whitespace-nowrap text-[11px] text-muted-foreground" title="The health agent that can bring this host's proxy back if Cerebro can't reach it">
              <LifeBuoy className="h-3 w-3 shrink-0" />
              {p.canWrite
                ? (
                  <select className="bg-transparent text-[11px] text-muted-foreground" value={r.match === 'chosen' ? r.agentId ?? '' : ''}
                    onChange={(e) => p.onSetAgent(h, e.target.value)} aria-label={`Rescue agent for ${h.hostName}`}>
                    <option value="">{r.agentId && r.match !== 'chosen' ? `${r.agentName} · ${r.agentKind === 'waypoint' ? 'Waypoint' : 'health agent'} (matched by ${r.match})` : r.ambiguous.length ? 'several match: pick one' : 'no agent found: pick one'}</option>
                    {(['agent', 'waypoint'] as const).map((kind) => {
                      const list = p.agents.filter((a) => a.kind === kind);
                      if (!list.length) return null;
                      return (
                        <optgroup key={kind} label={kind === 'agent' ? 'Health agents (one per machine)' : 'Fabric Waypoints (network gateways)'}>
                          {list.map((a) => <option key={a.id} value={a.id}>{a.name}{a.version ? ` · v${a.version}` : ''}{a.online ? '' : ' · offline'}</option>)}
                        </optgroup>
                      );
                    })}
                  </select>
                )
                : <span>{r.agentName ?? 'no rescue agent'}</span>}
              {r.agentId && !r.agentOnline && <span className="ml-1 text-amber-400">offline</span>}
              {r.agentId && r.agentOnline && !r.agentSupports && <span className="ml-1 text-amber-400">needs agent 0.11+</span>}
            </div>
          )}
        </td>
        <td className="px-2 py-1.5">
          {h.proxy
            ? <><div className="font-mono text-xs">{h.proxy.name}</div>
              <div className="text-[11px] text-muted-foreground">{h.proxy.stack ?? 'no stack'}{h.proxy.labelled ? ' · labelled' : ''}</div></>
            : !h.online && r?.proxyName
              ? <><div className="font-mono text-xs text-muted-foreground">{r.proxyName}</div><div className="text-[11px] text-muted-foreground">last seen; not reachable now</div></>
              : <span className="text-xs text-muted-foreground">{h.unsupported ?? '—'}</span>}
          {h.canaries.length > 0 && <div className="text-[11px] text-amber-400">Test proxy still running: {h.canaries.join(', ')}</div>}
        </td>
        <td className="px-2 py-1.5">
          {h.proxy && (
            <>
              <div className="font-mono text-xs text-muted-foreground">{h.proxy.image}</div>
              <div className="text-[11px] font-mono text-muted-foreground">
                {h.proxy.digest ?? '?'}
                {h.proxy.updateAvailable && <> → <span className="text-amber-400">{h.proxy.remoteDigest}</span></>}
                {h.proxy.updateAvailable === false && <span className="ml-1 text-emerald-400">current</span>}
              </div>
            </>
          )}
        </td>
        <td className="px-2 py-1.5 text-xs">
          {check
            ? <><VerdictChip v={check.verdict} /> <span className="text-muted-foreground">{when(check.finishedAt ?? check.startedAt)}</span>
              {check.reasons?.length ? <div className="mt-0.5 text-[11px] text-muted-foreground">{check.reasons.join(' ')}</div> : null}</>
            : <span className="text-muted-foreground">Not checked yet</span>}
          {lastUpdate && <div className="mt-0.5 text-[11px] text-muted-foreground">Last update: {lastUpdate.status} {when(lastUpdate.finishedAt ?? lastUpdate.startedAt)}</div>}
          {h.lastRescue && <div className={cn('mt-0.5 text-[11px]', h.lastRescue.status === 'rescued' ? 'text-muted-foreground' : 'text-amber-400')}>Last rescue: {h.lastRescue.status} {when(h.lastRescue.finishedAt ?? h.lastRescue.startedAt)}</div>}
        </td>
        <td className="px-2 py-1.5 whitespace-nowrap text-right">
          {running
            ? <span className="inline-flex items-center gap-1 text-xs text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" />{running}</span>
            : h.proxy && !h.unsupported && p.canAct && (
              <>
                <Button variant="ghost" size="sm" title="Run the new image as a test proxy and probe it. Changes nothing." onClick={() => p.onRun(h, 'check')}>
                  <FlaskConical className="h-4 w-4" /> Check
                </Button>
                <Button variant="outline" size="sm" disabled={h.proxy.updateAvailable === false} title="Guarded update with automatic rollback" onClick={() => p.onRun(h, 'update')}>
                  <ArrowUpCircle className={cn('h-4 w-4', h.proxy.updateAvailable && 'text-amber-400')} /> Update
                </Button>
              </>
            )}
          {!running && showRescue && p.canAct && (
            <Button variant="outline" size="sm" disabled={!!rescueWhyNot}
              title={rescueWhyNot ?? `Ask the health agent ${r!.agentName} to bring ${r!.proxyName} back: put the previous proxy back, start it, or restart it`}
              onClick={() => p.onRescue(h)}>
              <LifeBuoy className="h-4 w-4 text-amber-400" /> Rescue
            </Button>
          )}
          {!running && h.proxy && h.unsupported && <span className="mr-1 text-[11px] text-muted-foreground" title={h.unsupported}>can't update here</span>}
          <Button variant="ghost" size="sm" title="History" onClick={() => p.onHistory(h.instanceId)}><History className="h-4 w-4" /></Button>
        </td>
      </tr>
      {p.note && (
        <tr><td colSpan={5} className={cn('px-2 pb-2 text-xs', p.note.ok ? 'text-emerald-400' : 'text-amber-400')}>{p.note.text}</td></tr>
      )}
      {p.history && (
        <tr>
          <td colSpan={5} className="px-2 pb-2">
            <div className="rounded-md border border-border p-2 text-xs">
              <div className="mb-1 flex items-center"><span className="font-medium">History</span>
                <button className="ml-auto" onClick={p.onCloseHistory}><X className="h-3.5 w-3.5" /></button></div>
              {p.history.length === 0 && <div className="text-muted-foreground">No checks, updates or rescues yet.</div>}
              {p.history.map((r) => (
                <details key={r.id} className="border-t border-border py-1">
                  <summary className="cursor-pointer">
                    {when(r.startedAt)} · {r.kind} · {r.status} {r.verdict && <VerdictChip v={r.verdict} />}
                    {r.newVersion && <span className="text-muted-foreground"> · {r.oldVersion ?? '?'} → {r.newVersion}</span>}
                    {r.actor && <span className="text-muted-foreground"> · {r.actor}</span>}
                  </summary>
                  {r.message && <div className="mt-1">{r.message}</div>}
                  {r.log?.length ? <pre className="mt-1 whitespace-pre-wrap text-[11px] text-muted-foreground">{r.log.join('\n')}</pre> : null}
                </details>
              ))}
            </div>
          </td>
        </tr>
      )}
    </>
  );
}
