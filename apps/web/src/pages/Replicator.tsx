import { useEffect, useMemo, useRef, useState } from 'react';
import { Boxes, Plus, Trash2, Rocket, GitBranch, RotateCw, Loader2, KeyRound, Wand2, Globe, ExternalLink, X, ArrowUpCircle, RefreshCw, FileCog, Pencil, FileText, Lock, HardDrive, ChevronRight, Timer, Undo2, Database, Import, ArrowLeft, CheckCircle2, Eye, EyeOff, AlertTriangle, XCircle, Circle, Truck, Search, MoreHorizontal, Server } from 'lucide-react';
import type {
  ReplicatorApp, ReplicatorDeployment, ReplicatorTarget, ReplicatorVariable, ReplicatorPort,
  IntrospectResult, DeployTargetInfo, SecretSummary, RefreshSchemaResult,
  IngressTarget, CfTunnelOption, NpmCertOption, ReplicatorIngress, ReplicatorFoundRoute, TargetKind,
  DeploymentEnvView, DeploymentEnvDrift, DeploymentEnvOrigin, ReplicatorFixedPort, ReplicatorMount, ReplicatorDeleteResult,
  RemovedReplicatorDeployment, RestoreRemovedResult,
  PortainerStackList, PortainerStackSummary, PortainerEnvironmentInfo, PortainerImportDraft, PortainerEnvEntry,
  PortainerAdoptPlan, PortainerAdoptRun, PortainerAdoptStep,
  CoverageReport, CoverageStatus, StackCoverageRow,
} from '@cerebro/shared';
import { fixedPortKey, isMovableFixedPort } from '@cerebro/shared';
import { api, ApiError } from '@/lib/api';
import { useAuth } from '@/auth/AuthContext';
import { PageHeader } from '@/components/PageHeader';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Dialog } from '@/components/ui/dialog';
import { Sheet } from '@/components/ui/sheet';
import { Link } from 'react-router-dom';
import { UpdateNews, needsUpdate, whatsNewUrl, updateSummary } from '@/components/ReplicatorUpdateNews';
import type { ConnectorJobStatus } from '@cerebro/shared';

const selectCls = 'mt-1 w-full h-9 rounded-md border border-input bg-background/60 px-2 text-sm';

/** Case-insensitive, number-aware name order ("app2" before "app10"). */
const byName = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });

/** "2:59" countdown label for the delayed-deletion hold. */
function formatCountdown(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/**
 * Seconds left on a deployment's deletion hold, ticking every second. Counts down
 * from the server's `deleteInSeconds` at fetch time (not `deleteAt` vs the local
 * clock), so a skewed browser clock can't show the wrong time.
 */
function useHoldSecondsLeft(d: ReplicatorDeployment, fetchedAt: number): number | null {
  const [now, setNow] = useState(() => Date.now());
  const held = d.deleteInSeconds != null;
  useEffect(() => {
    if (!held) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [held]);
  if (d.deleteInSeconds == null) return null;
  return Math.max(0, d.deleteInSeconds - Math.floor((now - fetchedAt) / 1000));
}

/**
 * Approximate monthly USD for a Fargate task (us-east-1 rates; excludes the shared
 * ALB, data transfer, and ECR/logs storage) — a deploy-wizard sanity figure. Kept
 * local to the web because @cerebro/shared is consumed here as types only (its
 * CommonJS barrel doesn't expose a runtime value through `export *`); the server
 * uses the shared `estimateEcsMonthlyUsd`, and the two must stay in sync.
 */
function estimateEcsMonthlyUsd(cpu: string, memoryMiB: string, opts?: { assignPublicIp?: boolean }) {
  const HOURS = 730;
  const VCPU_HR = 0.04048;
  const GB_HR = 0.004445;
  const PUBLIC_IP_HR = 0.005;
  const round2 = (n: number) => Math.round(n * 100) / 100;
  const vcpu = (Number(cpu) || 256) / 1024;
  const gb = (Number(memoryMiB) || 512) / 1024;
  const taskUsd = round2((vcpu * VCPU_HR + gb * GB_HR) * HOURS);
  const publicIpUsd = opts?.assignPublicIp === false ? 0 : round2(PUBLIC_IP_HR * HOURS);
  return {
    taskUsd,
    publicIpUsd,
    total: round2(taskUsd + publicIpUsd),
    note: 'Approx us-east-1 Fargate rates; excludes the shared ALB (~$16+/mo per connector), data transfer, and ECR/logs storage.',
  };
}

/** A URL-safe random secret for the "generate" affordance. */
function randomSecret(bytes = 24): string {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return btoa(String.fromCharCode(...a)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// ── Page shell: one job per tab ─────────────────────────────────────

type TabId = 'deployments' | 'apps' | 'import' | 'removed';
const TAB_KEY = 'replicator.tab';
const TAB_IDS: TabId[] = ['deployments', 'apps', 'import', 'removed'];

/** A raised panel: a step lighter than the page, so each tab's content reads as one layer. */
const panelCls = 'rounded-2xl border border-surface-border bg-surface shadow-panel';
/** The section label strip at the top of a panel (or between its groups). */
const stripCls = 'px-5 py-2.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground bg-surface-strip border-b border-surface-border first:rounded-t-2xl';
const rowCls = 'flex items-center gap-4 px-5 py-3 border-b border-surface-border/60 last:border-b-0';

/** How the Deployments tab lays out its rows, saved to the user's account. */
type GroupBy = 'app' | 'host';
type DeploymentsView = { groupBy: GroupBy; collapsed: string[] };
const VIEW_PREF_KEY = 'replicator-deployments-view';
const DEFAULT_VIEW: DeploymentsView = { groupBy: 'app', collapsed: [] };
function normalizeView(v: unknown): DeploymentsView {
  if (!v || typeof v !== 'object') return DEFAULT_VIEW;
  const raw = v as { groupBy?: unknown; collapsed?: unknown };
  return {
    groupBy: raw.groupBy === 'host' ? 'host' : 'app',
    collapsed: Array.isArray(raw.collapsed) ? raw.collapsed.filter((k): k is string => typeof k === 'string').slice(0, 200) : [],
  };
}

const isInFlight = (d: ReplicatorDeployment) => d.status === 'pending' || d.status === 'updating' || d.status === 'deleting';
/** A deletion hold is counting down, or the teardown is running — no other actions. */
const isHeld = (d: ReplicatorDeployment) => !!d.deleteAt || d.status === 'deleting';
const coverageKey = (instanceId: string, stack: string) => `${instanceId}\u0000${stack}`;
const whereOf = (d: ReplicatorDeployment) => d.targetKind === 'ecs'
  ? (d.ecs?.cluster ? `ECS cluster ${d.ecs.cluster}` : 'ECS')
  : (d.dockerInstanceName ?? d.dockerInstanceId);

export function Replicator() {
  const { can } = useAuth();
  const canWrite = can('replicator:write');
  const canBackups = can('backup:read');

  const [apps, setApps] = useState<ReplicatorApp[] | null>(null);
  const [deployments, setDeployments] = useState<ReplicatorDeployment[]>([]);
  /** When the deployment list was last fetched — the base for hold countdowns. */
  const [fetchedAt, setFetchedAt] = useState(() => Date.now());
  const [targets, setTargets] = useState<ReplicatorTarget[]>([]);
  const [ingressTargets, setIngressTargets] = useState<IngressTarget[]>([]);
  const [gitSecrets, setGitSecrets] = useState<SecretSummary[]>([]);
  const [err, setErr] = useState<string | null>(null);

  const [tab, setTabState] = useState<TabId>(() => {
    try { const t = localStorage.getItem(TAB_KEY) as TabId | null; return t && TAB_IDS.includes(t) ? t : 'deployments'; } catch { return 'deployments'; }
  });
  const setTab = (t: TabId) => {
    setTabState(t); setErr(null);
    try { localStorage.setItem(TAB_KEY, t); } catch { /* storage blocked */ }
  };
  const [query, setQuery] = useState('');
  const [view, setViewState] = useState<DeploymentsView>(DEFAULT_VIEW);
  useEffect(() => {
    api.get<{ value: unknown }>(`/api/account/preferences/${VIEW_PREF_KEY}`)
      .then((r) => setViewState(normalizeView(r.value)))
      .catch(() => { /* keep the default */ });
  }, []);
  const setView = (next: DeploymentsView) => {
    setViewState(next);
    api.put(`/api/account/preferences/${VIEW_PREF_KEY}`, { value: next }).catch(() => {});
  };
  const [openId, setOpenId] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const [registering, setRegistering] = useState(false);
  const [deployFor, setDeployFor] = useState<ReplicatorApp | null>(null);
  const [deployPrefill, setDeployPrefill] = useState<DeployPrefill | undefined>(undefined);
  const [importing, setImporting] = useState<{ stack?: PortainerStackSummary } | null>(null);
  const [adoptFor, setAdoptFor] = useState<AdoptTarget | null>(null);
  const [adoptMany, setAdoptMany] = useState<AdoptTarget[] | null>(null);
  const [refreshFor, setRefreshFor] = useState<ReplicatorApp | null>(null);
  const [composeFor, setComposeFor] = useState<ReplicatorApp | null>(null);
  const [editFor, setEditFor] = useState<{ app: ReplicatorApp; d: ReplicatorDeployment } | null>(null);
  const [ingressFor, setIngressFor] = useState<ReplicatorDeployment | null>(null);
  const [envFor, setEnvFor] = useState<ReplicatorDeployment | null>(null);
  /** The deployment whose Update was clicked, awaiting Confirm (guards against stray clicks). */
  const [confirmUpdate, setConfirmUpdate] = useState<ReplicatorDeployment | null>(null);
  /** The deployment whose Delete was clicked, awaiting Confirm. */
  const [confirmDelete, setConfirmDelete] = useState<ReplicatorDeployment | null>(null);
  const [checking, setChecking] = useState(false);
  const [removed, setRemoved] = useState<RemovedReplicatorDeployment[] | null>(null);
  const [restoreNotes, setRestoreNotes] = useState<string[] | null>(null);
  /** Stack Backup coverage per (host, compose project), for the deployment panel. */
  const [coverage, setCoverage] = useState<Map<string, StackCoverageRow> | null>(null);
  const [portainer, setPortainer] = useState<PortainerStackList | null>(null);

  /**
   * Check Git (new commits / newer release tags) and, on every Docker host that runs a
   * deployment, ask the registries about the images now instead of waiting for the
   * connector's 6-hour cache — so a newer ghcr.io/… image shows up here too.
   */
  async function checkUpdates() {
    setChecking(true); setErr(null);
    try {
      const hosts = [...new Set(deployments.filter((d) => d.targetKind !== 'ecs').map((d) => d.dockerInstanceId))];
      await Promise.all([
        api.post('/api/replicator/updates/check'),
        ...(can('connectors:action') ? hosts.map((h) => recheckImages(h).catch(() => undefined)) : []),
      ]);
      await refresh();
    }
    catch (e) { setErr(e instanceof ApiError ? e.message : 'Update check failed.'); }
    finally { setChecking(false); }
  }

  /** Run the Docker connector's registry check on one host and wait for it (max 5 min). */
  async function recheckImages(instanceId: string): Promise<void> {
    const { jobId } = await api.post<{ jobId: string }>(`/api/connectors/instances/${instanceId}/operations/check-image-updates`, { values: {} });
    const until = Date.now() + 5 * 60_000;
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, 2000));
      const j = await api.get<ConnectorJobStatus>(`/api/connectors/instances/${instanceId}/jobs/${jobId}`).catch(() => null);
      if (!j || j.status !== 'running') break;
    }
    // Patch this host into the Fleet snapshot now, so the Replicator reads the new states.
    await api.post(`/api/docker/fleet/hosts/${instanceId}/refresh`).catch(() => undefined);
  }

  /** Point a tag-pinned app at its newer release; its deployments then show the update. */
  function switchRelease(app: ReplicatorApp, tag: string) {
    const n = deploymentsByApp.get(app.id)?.length ?? 0;
    if (!confirm(
      `Switch "${app.name}" from ${app.gitRef} to ${tag}?\n\n` +
      `Nothing is redeployed yet. ${n === 1 ? 'Its deployment' : `Its ${n} deployments`} will then show Update, and you choose when to run it.`,
    )) return;
    void act(`app:${app.id}`, async () => {
      await api.patch(`/api/replicator/apps/${app.id}`, { gitRef: tag });
      await api.post('/api/replicator/updates/check');
    });
  }

  async function refresh() {
    try {
      const [a, d, t, it] = await Promise.all([
        api.get<ReplicatorApp[]>('/api/replicator/apps'),
        api.get<ReplicatorDeployment[]>('/api/replicator/deployments'),
        api.get<ReplicatorTarget[]>('/api/replicator/targets'),
        api.get<IngressTarget[]>('/api/replicator/ingress/targets'),
      ]);
      setApps(a); setDeployments(d); setFetchedAt(Date.now()); setTargets(t); setIngressTargets(it);
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Failed to load.');
      setApps([]);
    }
  }

  // Loaded on its own: it checks each host's volumes over SSH, which can be slow.
  async function refreshRemoved() {
    try { setRemoved(await api.get<RemovedReplicatorDeployment[]>('/api/replicator/removed')); }
    catch { setRemoved([]); }
  }

  // Also slow (SSH to every host); the page works without it.
  async function refreshCoverage() {
    if (!canBackups) return;
    try {
      const r = await api.get<CoverageReport>('/api/stack-backup/coverage');
      setCoverage(new Map(r.hosts.flatMap((h) => h.stacks.map((s) => [coverageKey(s.connectorInstanceId, s.stackName), s] as const))));
    } catch { /* no backup line */ }
  }

  async function refreshPortainer() {
    try { setPortainer(await api.get<PortainerStackList>('/api/replicator/import/portainer/stacks')); }
    catch (e) { setPortainer({ stacks: [], errors: [{ instanceId: '', instanceName: 'Portainer', message: e instanceof ApiError ? e.message : 'Could not read Portainer.' }], noConnectors: false }); }
  }

  useEffect(() => {
    void refresh();
    void refreshRemoved();
    void refreshCoverage();
    api.get<SecretSummary[]>('/api/secrets').then((s) => setGitSecrets(s.filter((x) => x.kind === 'git'))).catch(() => {});
  }, []);

  // Portainer is read only when its tab is opened (it calls every Portainer server).
  useEffect(() => {
    if (tab === 'import' && canWrite && portainer === null) void refreshPortainer();
  }, [tab]);

  async function act(id: string, fn: () => Promise<unknown>) {
    setBusy(id); setErr(null);
    try { await fn(); await refresh(); }
    catch (e) { setErr(e instanceof ApiError ? e.message : 'Action failed.'); }
    finally { setBusy(null); }
  }

  const appById = useMemo(() => new Map((apps ?? []).map((a) => [a.id, a])), [apps]);
  const sortedApps = useMemo(() => [...(apps ?? [])].sort((a, b) => byName(a.name, b.name)), [apps]);
  const deploymentsByApp = useMemo(() => {
    const m = new Map<string, ReplicatorDeployment[]>();
    for (const d of deployments) { const arr = m.get(d.appId) ?? []; arr.push(d); m.set(d.appId, arr); }
    return m;
  }, [deployments]);

  // Docker host IP per connector instance, so each deployment can show where
  // to reach its published ports directly.
  const hostIps = useMemo(
    () => new Map(targets.filter((t) => t.targetKind === 'docker' && t.hostIp).map((t) => [t.instanceId, t.hostIp])),
    [targets],
  );

  // While any deploy/redeploy/teardown is running in the background, poll so the
  // row's phase + final status update on their own. A pending deletion hold polls
  // too (slower), so the row disappears when its timer runs out and a cancel from
  // another tab or the assistant shows up here.
  const inFlight = deployments.some(isInFlight);
  const anyHeld = deployments.some((d) => d.deleteAt);
  useEffect(() => {
    if (!inFlight && !anyHeld) return;
    const t = setInterval(() => { void refresh(); }, inFlight ? 2500 : 5000);
    return () => clearInterval(t);
  }, [inFlight, anyHeld]);
  // Right after an Update, the image news is "checking" until Docker Fleet looks at the new
  // containers (about a minute). Poll for it, but give up after 3 minutes (e.g. host offline).
  const imagesPending = !inFlight && deployments.some((d) => d.images?.pending);
  const pendingSince = useRef<number | null>(null);
  useEffect(() => {
    if (!imagesPending) { pendingSince.current = null; return; }
    pendingSince.current ??= Date.now();
    const t = setInterval(() => {
      if (Date.now() - (pendingSince.current ?? 0) > 3 * 60_000) { clearInterval(t); return; }
      void refresh();
    }, 10_000);
    return () => clearInterval(t);
  }, [imagesPending]);

  const updates = deployments.filter((d) => needsUpdate(d) && !isInFlight(d) && !isHeld(d)).length;
  const problems = deployments.filter((d) => d.status === 'error').length;
  const opened = openId ? deployments.find((d) => d.id === openId) ?? null : null;
  const openedApp = opened ? appById.get(opened.appId) ?? null : null;

  const portainerOpen = portainer?.stacks.filter((s) => s.state !== 'imported').length;
  const tabs: { id: TabId; label: string; count?: number; dot?: boolean }[] = [
    { id: 'deployments', label: 'Deployments', count: deployments.length, dot: updates > 0 || problems > 0 },
    { id: 'apps', label: 'Apps', count: apps?.length },
    ...(canWrite ? [{ id: 'import' as const, label: 'Import', count: portainerOpen }] : []),
    { id: 'removed', label: 'Recently removed', count: removed?.length },
  ];
  const current = tabs.some((t) => t.id === tab) ? tab : 'deployments';

  const action = current === 'deployments' && (apps?.length ?? 0) > 0
    ? <Button onClick={checkUpdates} disabled={checking}>{checking ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />} Check for updates</Button>
    : current === 'apps' && canWrite
      ? <Button onClick={() => setRegistering(true)}><Plus className="h-4 w-4" /> Register app</Button>
      : current === 'import'
        ? <Button onClick={() => setImporting({})}><Import className="h-4 w-4" /> Open importer</Button>
        : null;

  const blurb = current === 'deployments'
    ? (updates > 0
      ? `Everything Cerebro runs for you. ${updates} ${updates === 1 ? 'has' : 'have'} a newer version waiting.`
      : 'Everything Cerebro runs for you. Click one to see its details and actions.')
    : current === 'apps'
      ? 'The apps you can deploy. Register one from a Git repo or a pasted compose file, then deploy as many copies as you like.'
      : current === 'import'
        ? 'Stacks Portainer still runs. Import one to add it as an app, then adopt it so Cerebro runs it instead.'
        : 'Removing a deployment keeps its data volumes on the host. Restore deploys it again under the same name with its old settings and secrets, which picks that data back up.';

  return (
    <div className="space-y-5 max-w-6xl">
      <PageHeader title="App Replicator" />

      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-surface-border">
        <div role="tablist" aria-label="App Replicator" className="flex flex-wrap gap-1">
          {tabs.map((t) => {
            const on = current === t.id;
            return (
              <button key={t.id} type="button" role="tab" aria-selected={on} onClick={() => setTab(t.id)}
                className={`-mb-px inline-flex items-center gap-2 h-11 px-4 border-b-2 text-sm transition-colors ${on ? 'border-primary text-foreground font-semibold' : 'border-transparent text-muted-foreground hover:text-foreground'}`}>
                {t.label}
                {t.count != null && <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground tabular-nums">{t.count}</span>}
                {t.dot && <span className="h-2 w-2 rounded-full bg-amber-400" aria-label="Needs attention" />}
              </button>
            );
          })}
        </div>
        <div className="pb-2 min-h-[3.25rem]">{action}</div>
      </div>

      <p className="text-sm text-muted-foreground">{blurb}</p>
      {err && <p className="text-sm text-destructive">{err}</p>}

      {apps === null ? (
        <p className="text-muted-foreground flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</p>
      ) : current === 'deployments' ? (
        <DeploymentsTab
          deployments={deployments} targets={targets} hostIps={hostIps} fetchedAt={fetchedAt} canWrite={canWrite} busy={busy}
          query={query} setQuery={setQuery} noApps={apps.length === 0} view={view} setView={setView}
          onOpen={(d) => setOpenId(d.id)} onUpdate={setConfirmUpdate}
        />
      ) : current === 'apps' ? (
        <AppsTab
          apps={sortedApps} deploymentsByApp={deploymentsByApp} canWrite={canWrite} busy={busy}
          onDeploy={(a) => { setDeployPrefill(undefined); setDeployFor(a); }}
          onEditCompose={setComposeFor} onRefreshSchema={setRefreshFor}
          onRemove={(a) => {
            if (confirm(`Remove the app "${a.name}" from the catalog? It has no deployments, so nothing running is touched.`)) {
              void act(`app:${a.id}`, () => api.delete(`/api/replicator/apps/${a.id}`));
            }
          }}
          onShowDeployments={(a) => { setQuery(a.name); setTab('deployments'); }}
        />
      ) : current === 'import' ? (
        <ImportTab list={portainer} busy={busy}
          onReview={(s) => setImporting({ stack: s })}
          onAdopt={(s) => setAdoptFor({ instanceId: s.instanceId, stackId: s.stackId, stackName: s.name, appId: s.importedAppId })}
          onReload={() => { setPortainer(null); void refreshPortainer(); }}
        />
      ) : (
        <>
          {restoreNotes && (
            <div className={`${panelCls} px-5 py-3 text-sm space-y-1`}>
              <div className="flex items-start justify-between gap-2">
                <p className="font-medium">Restore started. To finish it:</p>
                <Button variant="ghost" size="icon" className="h-6 w-6" aria-label="Dismiss" onClick={() => setRestoreNotes(null)}><X className="h-3.5 w-3.5" /></Button>
              </div>
              <ul className="list-disc pl-5 text-muted-foreground">{restoreNotes.map((n) => <li key={n}>{n}</li>)}</ul>
            </div>
          )}
          <RecentlyRemoved
            items={removed}
            canWrite={canWrite}
            setErr={setErr}
            onRestored={(notes) => { setRestoreNotes(notes.length ? notes : null); void refresh(); void refreshRemoved(); }}
            onForgotten={() => { void refreshRemoved(); }}
          />
        </>
      )}

      {opened && (
        <DeploymentSheet
          d={opened} app={openedApp} hostIp={hostIps.get(opened.dockerInstanceId)} fetchedAt={fetchedAt}
          coverage={coverage} canBackups={canBackups} canWrite={canWrite} hasIngress={ingressTargets.length > 0}
          busy={busy === opened.id}
          onClose={() => setOpenId(null)}
          onUpdate={() => setConfirmUpdate(opened)}
          onEdit={() => openedApp && setEditFor({ app: openedApp, d: opened })}
          onEnv={() => setEnvFor(opened)}
          onIngress={() => setIngressFor(opened)}
          onDelete={() => setConfirmDelete(opened)}
          onCancelDelete={() => void act(opened.id, () => api.post(`/api/replicator/deployments/${opened.id}/cancel-delete`))}
          onSwitchRelease={switchRelease}
          onDeleteNow={() => {
            if (confirm(`Delete "${opened.project}" now, skipping the rest of the hold? This can't be undone.`)) {
              void act(opened.id, () => api.delete(`/api/replicator/deployments/${opened.id}?now=true`));
            }
          }}
        />
      )}

      {confirmUpdate && (() => {
        const d = confirmUpdate;
        const app = appById.get(d.appId);
        const close = () => setConfirmUpdate(null);
        return (
          <Dialog open onClose={close} title={`Update ${d.project}?`}
            footer={<>
              <Button variant="ghost" onClick={close}>Cancel</Button>
              <Button autoFocus onClick={() => {
                close();
                void act(d.id, () => api.post(`/api/replicator/deployments/${d.id}/redeploy`, { forceRebuild: true }));
              }}><RotateCw className="h-4 w-4" /> Confirm</Button>
            </>}>
            <div className="space-y-2 text-sm">
              <p>
                You are about to update <span className="font-semibold">{d.project}</span>
                {app && d.project !== app.name && <> ({app.name})</>} on <span className="font-semibold">{whereOf(d)}</span>.
              </p>
              {needsUpdate(d) && (
                <p>
                  Waiting: {updateSummary(d)}.
                  {whatsNewUrl(d, app) && <> <a href={whatsNewUrl(d, app)} target="_blank" rel="noreferrer noopener"
                    className="inline-flex items-center gap-1 text-accent hover:underline">What's new<ExternalLink className="h-3 w-3" /></a></>}
                </p>
              )}
              <p className="text-muted-foreground">
                {app?.compose
                  ? 'Cerebro pulls the latest images and recreates the stack.'
                  : `Cerebro pulls the latest from ${app?.gitRef ?? 'the repo'}${d.updateAvailable && d.availableCommit ? ` (${d.deployedCommit?.slice(0, 7) ?? '?'} → ${d.availableCommit.slice(0, 7)})` : ''}, pulls newer images, rebuilds, and recreates the stack.`}
                {' '}The app may be briefly unavailable while it restarts.
              </p>
              <p>Click <span className="font-semibold">Confirm</span> to proceed.</p>
            </div>
          </Dialog>
        );
      })()}
      {confirmDelete && (() => {
        const d = confirmDelete;
        const app = appById.get(d.appId);
        const close = () => setConfirmDelete(null);
        return (
          <Dialog open onClose={close} title={`Delete ${d.project}?`}
            footer={<>
              <Button variant="ghost" autoFocus onClick={close}>Keep it</Button>
              <Button variant="destructive" onClick={() => {
                close();
                void act(d.id, () => api.delete<ReplicatorDeleteResult>(`/api/replicator/deployments/${d.id}`));
              }}><Timer className="h-4 w-4" /> Schedule deletion</Button>
            </>}>
            <div className="space-y-2 text-sm">
              <p>
                You are about to delete <span className="font-semibold">{d.project}</span>
                {app && d.project !== app.name && <> ({app.name})</>} on <span className="font-semibold">{whereOf(d)}</span>.
                This stops the stack and removes its routes. Its data volumes stay on the host, and you can put it back later from Recently removed.
              </p>
              <p className="text-muted-foreground">
                Nothing is removed right away. The deployment is held for <span className="font-semibold text-foreground">3 minutes</span> with
                a countdown, and you can <span className="font-semibold text-foreground">Cancel</span> any time before it runs out.
              </p>
            </div>
          </Dialog>
        );
      })()}

      {registering && (
        <RegisterDialog
          gitSecrets={gitSecrets}
          onClose={() => setRegistering(false)}
          onRegistered={() => { setRegistering(false); void refresh(); }}
          setErr={setErr}
        />
      )}
      {importing && (
        <PortainerImportDialog
          gitSecrets={gitSecrets}
          initialStack={importing.stack}
          onClose={() => { setImporting(null); void refreshPortainer(); }}
          onRegistered={() => { void refresh(); void refreshPortainer(); }}
          onDeployCopy={(app, prefill) => { setImporting(null); setDeployPrefill(prefill); setDeployFor(app); void refresh(); }}
          onAdopt={(t) => { setImporting(null); setAdoptFor(t); void refresh(); }}
          onAdoptMany={(t) => { setImporting(null); setAdoptMany(t); }}
          setErr={setErr}
        />
      )}
      {adoptMany && (
        <PortainerAdoptQueueDialog
          targets={adoptMany}
          onClose={() => { setAdoptMany(null); void refresh(); void refreshPortainer(); }}
          onChanged={() => { void refresh(); }}
        />
      )}
      {adoptFor && (
        <PortainerAdoptDialog
          target={adoptFor}
          onClose={() => { setAdoptFor(null); void refresh(); void refreshPortainer(); }}
          onChanged={() => { void refresh(); }}
        />
      )}
      {deployFor && (
        <DeployDialog
          app={deployFor}
          targets={targets}
          prefill={deployPrefill}
          onClose={() => { setDeployFor(null); setDeployPrefill(undefined); }}
          onDeployed={() => { setDeployFor(null); setDeployPrefill(undefined); void refresh(); }}
          setErr={setErr}
        />
      )}
      {composeFor && (
        <EditComposeDialog
          app={composeFor}
          onClose={() => setComposeFor(null)}
          // Saved → review what the new compose changes in the variable schema.
          onSaved={() => { const a = composeFor; setComposeFor(null); setRefreshFor(a); void refresh(); }}
          setErr={setErr}
        />
      )}
      {refreshFor && (
        <RefreshSchemaDialog
          app={refreshFor}
          onClose={() => setRefreshFor(null)}
          onApplied={() => { setRefreshFor(null); void refresh(); }}
          setErr={setErr}
        />
      )}
      {editFor && (
        <EditRedeployDialog
          app={editFor.app}
          deployment={editFor.d}
          onClose={() => setEditFor(null)}
          onDone={() => { setEditFor(null); void refresh(); }}
          setErr={setErr}
        />
      )}
      {envFor && (
        <EnvDialog deployment={envFor} onClose={() => setEnvFor(null)} setErr={setErr} />
      )}
      {ingressFor && (
        <IngressDialog
          deployment={ingressFor}
          targets={ingressTargets}
          onClose={() => setIngressFor(null)}
          onChanged={() => { void refresh(); }}
          setErr={setErr}
        />
      )}
    </div>
  );
}

/** A small "⋯" menu for a row's less common actions. */
function RowMenu({ label, items }: {
  label: string;
  items: { label: string; onClick: () => void; disabled?: boolean; title?: string; danger?: boolean; icon?: React.ReactNode }[];
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);
  return (
    <div ref={ref} className="relative">
      <Button variant="ghost" size="icon" aria-label={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <MoreHorizontal className="h-4 w-4" />
      </Button>
      {open && (
        <div role="menu" className="absolute right-0 top-full mt-1 z-20 min-w-52 rounded-xl border border-surface-border bg-surface-strip p-1 shadow-panel">
          {items.map((i) => (
            <button key={i.label} type="button" role="menuitem" disabled={i.disabled} title={i.title}
              onClick={() => { setOpen(false); i.onClick(); }}
              className={`w-full flex items-center gap-2 text-left px-3 py-2 text-sm rounded-lg hover:bg-muted disabled:opacity-50 disabled:hover:bg-transparent ${i.danger ? 'text-destructive' : ''}`}>
              {i.icon}{i.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ── Deployments tab ─────────────────────────────────────────────────

/** Problems first, then running work, then updates, then the rest by name. */
function deploymentRank(d: ReplicatorDeployment): number {
  if (isHeld(d)) return 0;
  if (d.status === 'error') return 1;
  if (isInFlight(d)) return 2;
  if (needsUpdate(d)) return 3;
  return 4;
}

/** True when a row needs the user: a failed deploy, a delete countdown, work running, or an update. */
const needsAttention = (d: ReplicatorDeployment) => deploymentRank(d) < 4;

type HostGroup = {
  id: string; name: string; addr?: string;
  rows: ReplicatorDeployment[]; failed: number; updates: number; busy: number;
};

function DeploymentsTab({ deployments, targets, hostIps, fetchedAt, canWrite, busy, query, setQuery, noApps, view, setView, onOpen, onUpdate }: {
  deployments: ReplicatorDeployment[]; targets: ReplicatorTarget[]; hostIps: Map<string, string>; fetchedAt: number; canWrite: boolean; busy: string | null;
  query: string; setQuery: (q: string) => void; noApps: boolean;
  view: DeploymentsView; setView: (v: DeploymentsView) => void;
  onOpen: (d: ReplicatorDeployment) => void; onUpdate: (d: ReplicatorDeployment) => void;
}) {
  const q = query.trim().toLowerCase();
  const byHost = view.groupBy === 'host';
  const targetById = useMemo(() => new Map(targets.map((t) => [t.instanceId, t])), [targets]);
  const rows = deployments
    .filter((d) => !q || [d.project, d.name, d.appName ?? '', d.dockerInstanceName ?? '', targetById.get(d.dockerInstanceId)?.hostIp ?? '', ...(d.ingress ?? []).map((i) => i.hostname)]
      .join(' ').toLowerCase().includes(q))
    .sort((a, b) => deploymentRank(a) - deploymentRank(b) || byName(a.project, b.project));

  // Host view: one group per Docker host (or ECS target), the ones that need you first.
  const groups = useMemo<HostGroup[]>(() => {
    if (!byHost) return [];
    const m = new Map<string, HostGroup>();
    for (const d of rows) {
      const id = d.dockerInstanceId;
      let g = m.get(id);
      if (!g) {
        const t = targetById.get(id);
        g = {
          id, name: t?.name ?? d.dockerInstanceName ?? id,
          addr: d.targetKind === 'ecs' ? (t?.hostIp ? `ECS · ${t.hostIp}` : 'ECS') : t?.hostIp,
          rows: [], failed: 0, updates: 0, busy: 0,
        };
        m.set(id, g);
      }
      g.rows.push(d);
      if (d.status === 'error') g.failed++;
      else if (isHeld(d) || isInFlight(d)) g.busy++;
      else if (needsUpdate(d)) g.updates++;
    }
    return [...m.values()].sort((a, b) => b.failed - a.failed || b.updates - a.updates || b.busy - a.busy || byName(a.name, b.name));
  }, [byHost, rows, targetById]);

  // Hosts Cerebro can deploy to that run nothing from here. Hidden while searching.
  const emptyHosts = byHost && !q
    ? targets.filter((t) => !deployments.some((d) => d.dockerInstanceId === t.instanceId)).map((t) => t.name).sort(byName)
    : [];

  const collapsed = new Set(view.collapsed);
  const toggle = (id: string) => {
    const next = new Set(collapsed);
    if (next.has(id)) next.delete(id); else next.add(id);
    setView({ ...view, collapsed: [...next] });
  };

  const renderRow = (d: ReplicatorDeployment, inGroup: boolean) => (
    <DeploymentRow key={d.id} d={d} hostIp={hostIps.get(d.dockerInstanceId)} fetchedAt={fetchedAt} inGroup={inGroup}
      canWrite={canWrite} busy={busy === d.id} onOpen={() => onOpen(d)} onUpdate={() => onUpdate(d)} />
  );

  return (
    <div className="space-y-3">
      <section className={`${panelCls} overflow-hidden`}>
        <div className={`${stripCls} flex flex-wrap items-center gap-3 normal-case tracking-normal font-normal text-sm`}>
          <div className="relative flex-1 min-w-[14rem] max-w-sm">
            <Search className="h-4 w-4 absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <Input aria-label="Search deployments" placeholder="Search by name, app, host or address" value={query}
              onChange={(e) => setQuery(e.target.value)} className="pl-9 h-9 bg-background/60" />
          </div>
          {q && <Button variant="ghost" size="sm" onClick={() => setQuery('')}>Clear</Button>}
          <div className="ml-auto flex items-center gap-3">
            <span id="replicator-group-by" className="text-xs text-muted-foreground">Group by</span>
            <div role="group" aria-labelledby="replicator-group-by" className="inline-flex rounded-lg border border-surface-border bg-background p-0.5">
              {(['app', 'host'] as const).map((g) => {
                const on = view.groupBy === g;
                return (
                  <button key={g} type="button" aria-pressed={on} onClick={() => setView({ ...view, groupBy: g })}
                    className={`h-8 px-3.5 rounded-md text-[0.8rem] font-medium transition-colors ${on ? 'bg-surface-border text-foreground' : 'text-muted-foreground hover:text-foreground'}`}>
                    {g === 'app' ? 'App' : 'Host'}
                  </button>
                );
              })}
            </div>
            <span className="text-xs text-muted-foreground tabular-nums">{rows.length} of {deployments.length}</span>
          </div>
        </div>
        {deployments.length === 0 ? (
          <p className="px-5 py-10 text-center text-sm text-muted-foreground">
            Nothing deployed yet. {noApps ? 'Register an app on the Apps tab first.' : 'Deploy an app from the Apps tab.'}
          </p>
        ) : rows.length === 0 ? (
          <p className="px-5 py-10 text-center text-sm text-muted-foreground">No deployment matches “{query}”.</p>
        ) : !byHost ? rows.map((d) => renderRow(d, false)) : groups.map((g) => {
          // Searching opens every matching host. A collapsed host still shows the rows that need you.
          const open = !!q || !collapsed.has(g.id);
          const shown = open ? g.rows : g.rows.filter(needsAttention);
          const hidden = g.rows.length - shown.length;
          return (
            <div key={g.id}>
              <button type="button" aria-expanded={open} onClick={() => toggle(g.id)}
                className="w-full flex items-center gap-3 px-5 py-3 text-left bg-surface-strip hover:bg-muted/40 border-b border-surface-border transition-colors">
                <ChevronRight className={`h-4 w-4 shrink-0 text-muted-foreground transition-transform ${open ? 'rotate-90' : ''}`} aria-hidden />
                <Server className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                <span className="font-semibold truncate">{g.name}</span>
                {g.addr && <span className="font-mono text-xs text-muted-foreground truncate">{g.addr}</span>}
                <span className="text-xs text-muted-foreground shrink-0">· {g.rows.length} {g.rows.length === 1 ? 'deployment' : 'deployments'}</span>
                <span className="ml-auto flex items-center gap-3.5 text-xs font-medium shrink-0">
                  {g.failed > 0 && <span className="text-destructive">{g.failed} failed</span>}
                  {g.busy > 0 && <span className="text-amber-400">{g.busy} in progress</span>}
                  {g.updates > 0 && <span className="text-amber-400">{g.updates} {g.updates === 1 ? 'update' : 'updates'}</span>}
                  {g.failed + g.busy + g.updates === 0 && <span className="text-emerald-400 font-normal">{g.rows.some((d) => d.status === 'stopped') ? 'No problems' : 'All running'}</span>}
                </span>
              </button>
              {shown.map((d) => renderRow(d, true))}
              {hidden > 0 && shown.length > 0 && (
                <button type="button" onClick={() => toggle(g.id)}
                  className="w-full text-left pl-12 pr-5 py-2.5 text-sm text-muted-foreground hover:text-foreground border-b border-surface-border/60">
                  + {hidden} more · <span className="underline">Show</span>
                </button>
              )}
            </div>
          );
        })}
      </section>
      {emptyHosts.length > 0 && (
        <p className="text-sm text-muted-foreground px-1">{listNames(emptyHosts)} {emptyHosts.length === 1 ? 'has' : 'have'} nothing deployed.</p>
      )}
    </div>
  );
}

/** "a", "a and b", "a, b and c", "a, b, c and 4 more". */
function listNames(names: string[]): string {
  const head = names.length > 4 ? names.slice(0, 3) : names;
  const rest = names.length - head.length;
  if (rest > 0) return `${head.join(', ')} and ${rest} more`;
  return head.length <= 1 ? head.join('') : `${head.slice(0, -1).join(', ')} and ${head[head.length - 1]}`;
}

function statusDot(d: ReplicatorDeployment): { cls: string; label: string } {
  if (isHeld(d)) return { cls: 'bg-destructive', label: 'Deleting' };
  if (d.status === 'error') return { cls: 'bg-destructive', label: 'Error' };
  if (isInFlight(d)) return { cls: 'bg-amber-400 animate-pulse', label: d.phase ?? d.status };
  if (d.status === 'stopped') return { cls: 'bg-muted-foreground/50', label: 'Stopped' };
  if (needsUpdate(d)) return { cls: 'bg-amber-400', label: d.updateAvailable ? 'Update available' : 'Newer image available' };
  return { cls: 'bg-emerald-400', label: 'Running' };
}

function DeploymentRow({ d, hostIp, fetchedAt, inGroup, canWrite, busy, onOpen, onUpdate }: {
  d: ReplicatorDeployment; hostIp?: string; fetchedAt: number; inGroup?: boolean; canWrite: boolean; busy: boolean;
  onOpen: () => void; onUpdate: () => void;
}) {
  const left = useHoldSecondsLeft(d, fetchedAt);
  const dot = statusDot(d);
  const route = d.ingress?.[0]?.hostname;
  const port = d.ports.find((p) => p.hostPort)?.hostPort;
  const mid = isHeld(d)
    ? <span className="text-destructive">{d.status === 'deleting' || left === 0 ? 'Deleting…' : `Deleting in ${formatCountdown(left ?? 0)}`}</span>
    : isInFlight(d)
      ? <span className="text-amber-400 inline-flex items-center gap-1.5"><Loader2 className="h-3.5 w-3.5 animate-spin" />{d.phase ?? d.status}</span>
      : d.status === 'error'
        ? <span className="text-destructive">Last deploy failed</span>
        : inGroup && d.targetKind !== 'ecs'
          // Under a host header the host's name is already shown; keep just the address.
          ? (port ? <span className="font-mono text-xs">{hostIp ? `${hostIp}:` : ':'}{port}</span> : null)
          : <>{whereOf(d)}{d.targetKind !== 'ecs' && port ? <span className="font-mono text-xs"> · {hostIp ? `${hostIp}:` : ':'}{port}</span> : null}</>;
  const canUpdate = canWrite && needsUpdate(d) && !isInFlight(d) && !isHeld(d);
  const news = needsUpdate(d) && !isHeld(d) ? whatsNewUrl(d) : undefined;
  return (
    <div className={`${rowCls} ${inGroup ? 'pl-12' : ''} hover:bg-surface-strip/60 transition-colors`}>
      <button type="button" onClick={onOpen} className="flex-1 min-w-0 flex items-center gap-4 text-left">
        <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${dot.cls}`} title={dot.label} aria-label={dot.label} />
        <span className="flex-1 min-w-0">
          <span className="flex items-center gap-2 font-medium truncate">
            <span className="truncate">{d.project}</span>
            {d.targetKind === 'ecs' && <span className="rounded-full bg-sky-400/15 text-sky-400 px-2 py-0.5 text-[0.6rem] font-semibold uppercase tracking-wide">ECS</span>}
          </span>
          <span className="block text-xs text-muted-foreground truncate mt-0.5">
            {d.appName ?? 'app'}{route ? ` · ${route}` : ''}{(d.ingress?.length ?? 0) > 1 ? ` +${d.ingress!.length - 1}` : ''}
          </span>
        </span>
        <span className="hidden md:block w-80 shrink-0 text-sm text-muted-foreground truncate">{mid}</span>
      </button>
      <div className="w-36 shrink-0 flex items-center justify-end gap-1">
        {news && (
          <a href={news} target="_blank" rel="noreferrer noopener" title="What's new (opens in a new tab)" aria-label="What's new (opens in a new tab)"
            className="h-8 w-8 grid place-items-center rounded-md text-muted-foreground hover:text-foreground hover:bg-muted">
            <ExternalLink className="h-4 w-4" />
          </a>
        )}
        {canUpdate && (
          <Button size="sm" disabled={busy} onClick={onUpdate}
            className="bg-amber-400 text-amber-950 hover:bg-amber-300"
            title={`Waiting: ${updateSummary(d)}. Pull latest & redeploy`}>
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <ArrowUpCircle className="h-4 w-4" />} Update
          </Button>
        )}
        <ChevronRight className="h-4 w-4 text-muted-foreground" aria-hidden />
      </div>
    </div>
  );
}

const COVERAGE_LINE: Record<CoverageStatus, { text: string; cls: string }> = {
  protected: { text: 'Backed up', cls: 'text-emerald-400' },
  pending: { text: 'Scheduled, first backup not run yet', cls: 'text-sky-400' },
  manual: { text: 'Backed up by hand only, no schedule', cls: 'text-amber-400' },
  stale: { text: 'Backup schedule is overdue', cls: 'text-amber-400' },
  partial: { text: 'Last backup was incomplete', cls: 'text-amber-400' },
  failing: { text: 'Last backup failed', cls: 'text-destructive' },
  disabled: { text: 'Backup is switched off', cls: 'text-amber-400' },
  unprotected: { text: 'Not backed up', cls: 'text-amber-400' },
  ignored: { text: 'Not backed up (marked as not needed)', cls: 'text-muted-foreground' },
  missing: { text: 'Backup exists, but the stack was not found on the host', cls: 'text-amber-400' },
};

function DeploymentSheet({ d, app, hostIp, fetchedAt, coverage, canBackups, canWrite, hasIngress, busy, onClose, onUpdate, onEdit, onEnv, onIngress, onDelete, onCancelDelete, onDeleteNow, onSwitchRelease }: {
  d: ReplicatorDeployment; app: ReplicatorApp | null; hostIp?: string; fetchedAt: number;
  coverage: Map<string, StackCoverageRow> | null; canBackups: boolean; canWrite: boolean; hasIngress: boolean; busy: boolean;
  onClose: () => void; onUpdate: () => void; onEdit: () => void; onEnv: () => void; onIngress: () => void;
  onDelete: () => void; onCancelDelete: () => void; onDeleteNow: () => void;
  onSwitchRelease: (app: ReplicatorApp, tag: string) => void;
}) {
  const upd = needsUpdate(d);
  const locked = busy || isInFlight(d) || isHeld(d);
  const dot = statusDot(d);
  const cov = d.targetKind !== 'ecs' ? coverage?.get(coverageKey(d.dockerInstanceId, d.project)) : undefined;
  const extra = Object.keys(d.extraEnv ?? {}).length + (d.extraSecretVars?.length ?? 0);
  const Item = ({ k, children }: { k: string; children: React.ReactNode }) => (
    <div className="grid grid-cols-[7rem_1fr] gap-3 py-2 border-b border-surface-border/60 last:border-b-0 text-sm">
      <dt className="text-muted-foreground">{k}</dt><dd className="min-w-0 break-words">{children}</dd>
    </div>
  );
  return (
    <Sheet open onClose={onClose} title={d.project} description={app ? app.name : d.appName}>
      <div className="space-y-5">
        {isHeld(d) && (
          <DeleteHoldBanner d={d} fetchedAt={fetchedAt} canWrite={canWrite} busy={busy} onCancel={onCancelDelete} onDeleteNow={onDeleteNow} />
        )}
        {d.status === 'error' && d.lastMessage && (
          <p className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive whitespace-pre-wrap max-h-40 overflow-y-auto">{d.lastMessage}</p>
        )}

        {canWrite && (
          <div className="grid grid-cols-2 gap-2">
            <Button disabled={locked} onClick={onUpdate}
              title={upd ? `Waiting: ${updateSummary(d)}` : undefined}
              className={upd ? 'bg-amber-400 text-amber-950 hover:bg-amber-300' : undefined}>
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : upd ? <ArrowUpCircle className="h-4 w-4" /> : <RotateCw className="h-4 w-4" />}
              {upd ? 'Update' : 'Pull latest & redeploy'}
            </Button>
            <Button variant="outline" disabled={locked || !app} onClick={onEdit}><Pencil className="h-4 w-4" /> Edit & redeploy</Button>
          </div>
        )}

        <dl className="rounded-xl border border-surface-border bg-surface-strip px-4 py-1">
          <Item k="Status">
            <span className="inline-flex items-center gap-2"><span className={`h-2 w-2 rounded-full ${dot.cls}`} />{isInFlight(d) ? (d.phase ?? d.status) : d.status}</span>
          </Item>
          <Item k="Runs on">
            {whereOf(d)}{d.targetKind !== 'ecs' && hostIp && <span className="font-mono text-muted-foreground"> ({hostIp})</span>}
          </Item>
          {d.targetKind !== 'ecs' && d.ports.length > 0 && (
            <Item k="Ports"><span className="font-mono text-xs">{d.ports.filter((p) => p.hostPort).map((p) => `${p.hostPort}→${p.containerPort}`).join(', ') || '—'}</span></Item>
          )}
          <Item k="Version">
            <span className="font-mono text-xs">
              {d.deployedCommit
                ? (d.links?.commit
                  ? <a href={d.links.commit} target="_blank" rel="noreferrer noopener" className="hover:underline" title="Open this commit (new tab)">{d.deployedCommit.slice(0, 7)}</a>
                  : d.deployedCommit.slice(0, 7))
                : (app?.compose ? 'Images from the compose file' : '—')}
              {app && !app.compose && <span className="text-muted-foreground"> on {app.gitRef}</span>}
              {d.updateAvailable && d.availableCommit && <span className="text-amber-400"> → {d.availableCommit.slice(0, 7)} available</span>}
            </span>
          </Item>
          {canBackups && d.targetKind !== 'ecs' && (
            <Item k="Backup">
              {coverage === null ? <span className="text-muted-foreground">Checking…</span> : (
                <span>
                  <span className={COVERAGE_LINE[cov?.status ?? 'unprotected'].cls}>{COVERAGE_LINE[cov?.status ?? 'unprotected'].text}</span>
                  {cov?.lastSuccessAt && <span className="text-muted-foreground"> · last {new Date(cov.lastSuccessAt).toLocaleDateString()}</span>}
                  {!!cov?.uncapturedBinds.length && <span className="text-muted-foreground"> · {cov.uncapturedBinds.length} host folder{cov.uncapturedBinds.length === 1 ? '' : 's'} not captured</span>}
                  {' '}<Link to="/backups" className="text-accent hover:underline">Backups →</Link>
                </span>
              )}
            </Item>
          )}
          {extra > 0 && <Item k="Extra env">{extra} entr{extra === 1 ? 'y' : 'ies'}</Item>}
          <Item k="Created">{new Date(d.createdAt).toLocaleString()}</Item>
        </dl>

        {d.targetKind !== 'ecs' || d.updateAvailable || app?.newerRelease
          ? <UpdateNews d={d} app={app} canWrite={canWrite} onSwitchRelease={onSwitchRelease} />
          : null}

        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Routes</p>
            {canWrite && hasIngress && (
              <Button variant="ghost" size="sm" disabled={locked} onClick={onIngress}><Globe className="h-4 w-4" /> Manage</Button>
            )}
          </div>
          {d.ingress && d.ingress.length > 0 ? d.ingress.map((ing) => (
            <a key={ing.id} href={ing.url} target="_blank" rel="noreferrer"
              className="flex items-center justify-between gap-2 rounded-lg border border-surface-border bg-surface-strip px-3 py-2 text-sm hover:bg-muted"
              title={`${ing.kind === 'cloudflare' ? 'Cloudflare tunnel' : 'NPM proxy'} → :${ing.hostPort}`}>
              <span className="truncate">{ing.hostname}</span>
              <span className="shrink-0 text-xs text-muted-foreground inline-flex items-center gap-1">{ing.kind === 'cloudflare' ? 'Cloudflare' : 'NPM'}<ExternalLink className="h-3 w-3" /></span>
            </a>
          )) : <p className="text-sm text-muted-foreground">No public route.</p>}
        </div>

        <div className="flex flex-wrap gap-2 pt-1">
          <Button variant="outline" onClick={onEnv}
            title="See every variable this instance receives, and where each came from"><FileText className="h-4 w-4" /> View environment</Button>
          {canWrite && (
            <Button variant="ghost" className="text-destructive ml-auto" disabled={locked} onClick={onDelete}
              title={isHeld(d) ? 'Already scheduled for deletion' : 'Stop, remove & clean up secrets (after a short hold you can cancel)'}>
              <Trash2 className="h-4 w-4" /> Delete…
            </Button>
          )}
        </div>
      </div>
    </Sheet>
  );
}

// ── Apps tab ────────────────────────────────────────────────────────

function appSource(a: ReplicatorApp): string {
  if (a.importedFrom?.source === 'portainer') {
    return `Imported from Portainer · stack ${a.importedFrom.stackName}${a.importedFrom.adoptedAt ? ' · adopted' : ''}`;
  }
  if (a.compose) return 'Pasted compose file';
  const repo = (a.gitUrl ?? '').replace(/^https?:\/\/(www\.)?github\.com\//, '').replace(/\.git$/, '');
  return `${repo} @ ${a.gitRef}${a.usesGeneratedCompose ? ' · generated compose' : ''}`;
}

function AppsTab({ apps, deploymentsByApp, canWrite, busy, onDeploy, onEditCompose, onRefreshSchema, onRemove, onShowDeployments }: {
  apps: ReplicatorApp[]; deploymentsByApp: Map<string, ReplicatorDeployment[]>; canWrite: boolean; busy: string | null;
  onDeploy: (a: ReplicatorApp) => void; onEditCompose: (a: ReplicatorApp) => void; onRefreshSchema: (a: ReplicatorApp) => void;
  onRemove: (a: ReplicatorApp) => void; onShowDeployments: (a: ReplicatorApp) => void;
}) {
  return (
    <section className={panelCls}>
      {apps.length === 0 ? (
        <p className="px-5 py-10 text-center text-sm text-muted-foreground">No apps yet. {canWrite && 'Register one from a Git repo to get started.'}</p>
      ) : apps.map((a) => {
        const ds = deploymentsByApp.get(a.id) ?? [];
        const upd = ds.some((d) => needsUpdate(d) && !isInFlight(d) && !isHeld(d));
        const ports = a.variables.filter((v) => v.role === 'host_port').length;
        const secrets = a.variables.filter((v) => v.secret).length;
        return (
          <div key={a.id} className={rowCls}>
            <span className="h-9 w-9 shrink-0 rounded-lg bg-muted grid place-items-center text-muted-foreground"><Boxes className="h-4 w-4" /></span>
            <div className="flex-1 min-w-0">
              <p className="font-medium truncate">{a.name}</p>
              <p className="text-xs text-muted-foreground truncate mt-0.5"
                title={`${a.variables.length} variables · ${ports} port${ports === 1 ? '' : 's'} · ${secrets} secret${secrets === 1 ? '' : 's'}`}>
                {appSource(a)}
              </p>
            </div>
            <div className="hidden md:flex w-56 shrink-0 items-center gap-3 text-sm">
              {ds.length > 0 ? (
                <button type="button" onClick={() => onShowDeployments(a)} className="text-muted-foreground hover:text-foreground hover:underline">
                  {ds.length} deployment{ds.length === 1 ? '' : 's'}
                </button>
              ) : <span className="text-muted-foreground">Not deployed</span>}
              {upd && <span className="text-amber-400 text-xs">Update available</span>}
              {a.newerRelease && (a.links?.newerRelease
                ? <a href={a.links.newerRelease} target="_blank" rel="noreferrer noopener" title={`Pinned to ${a.gitRef}; ${a.newerRelease} is out (release notes open in a new tab)`}
                    className="text-sky-400 text-xs inline-flex items-center gap-1 hover:underline">{a.newerRelease} out<ExternalLink className="h-3 w-3" /></a>
                : <span className="text-sky-400 text-xs" title={`Pinned to ${a.gitRef}`}>{a.newerRelease} out</span>)}
            </div>
            {canWrite && (
              <div className="w-36 shrink-0 flex items-center justify-end gap-1">
                <Button variant="outline" size="sm" onClick={() => onDeploy(a)}><Rocket className="h-4 w-4" /> Deploy</Button>
                <RowMenu label={`More actions for ${a.name}`} items={[
                  ...(a.compose ? [{ label: 'Edit compose', icon: <Pencil className="h-4 w-4" />, onClick: () => onEditCompose(a) }] : []),
                  ...(!a.compose ? [{ label: 'Refresh schema', icon: <FileCog className="h-4 w-4" />, onClick: () => onRefreshSchema(a), title: 'Re-read the repo compose to pick up new variables' }] : []),
                  {
                    label: 'Remove app', icon: <Trash2 className="h-4 w-4" />, danger: true, onClick: () => onRemove(a),
                    disabled: ds.length > 0 || busy === `app:${a.id}`, title: ds.length > 0 ? 'Remove its deployments first' : undefined,
                  },
                ]} />
              </div>
            )}
          </div>
        );
      })}
    </section>
  );
}

// ── Import tab ──────────────────────────────────────────────────────

const IMPORT_GROUPS: { state: PortainerStackSummary['state']; title: string; dot: string }[] = [
  { state: 'ready', title: 'Ready to import', dot: 'bg-emerald-400' },
  { state: 'needs_input', title: 'Needs a choice first', dot: 'bg-amber-400' },
  { state: 'imported', title: 'Imported, still run by Portainer', dot: 'bg-sky-400' },
  { state: 'unsupported', title: "Can't be imported", dot: 'bg-muted-foreground/50' },
];

function ImportTab({ list, busy, onReview, onAdopt, onReload }: {
  list: PortainerStackList | null; busy: string | null;
  onReview: (s: PortainerStackSummary) => void; onAdopt: (s: PortainerStackSummary) => void; onReload: () => void;
}) {
  if (list === null) {
    return <p className="text-muted-foreground flex items-center gap-2 text-sm"><Loader2 className="h-4 w-4 animate-spin" /> Reading Portainer…</p>;
  }
  if (list.noConnectors) {
    return <section className={`${panelCls} px-5 py-10 text-center text-sm text-muted-foreground`}>Add a Portainer connector first, then its stacks show up here.</section>;
  }
  // Already adopted stacks are gone from Portainer, so they never show here.
  const groups = IMPORT_GROUPS.map((g) => ({ ...g, stacks: list.stacks.filter((s) => s.state === g.state).sort((a, b) => byName(a.name, b.name)) }))
    .filter((g) => g.stacks.length > 0);
  return (
    <div className="space-y-3">
      {list.errors.map((e) => <p key={`${e.instanceId}:${e.message}`} className="text-sm text-amber-400">⚠ {e.instanceName}: {e.message}</p>)}
      <section className={panelCls}>
        {groups.length === 0 ? (
          <p className="px-5 py-10 text-center text-sm text-muted-foreground">Portainer has no stacks left to import.</p>
        ) : groups.map((g) => (
          <div key={g.state}>
            <div className={`${stripCls} flex items-center justify-between`}>
              <span>{g.title} · {g.stacks.length}</span>
            </div>
            {g.stacks.map((s) => (
              <div key={`${s.instanceId}:${s.stackId}`} className={rowCls}>
                <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${g.dot}`} aria-hidden />
                <div className="flex-1 min-w-0">
                  <p className="font-medium truncate">{s.name}</p>
                  <p className="text-xs text-muted-foreground truncate mt-0.5">
                    {s.reason ?? (s.state === 'imported' ? `App: ${s.importedAppName ?? 'imported'}` : `${s.status === 'active' ? 'Running' : s.status === 'inactive' ? 'Stopped' : 'Unknown state'} · ${s.git ? 'from Git' : 'web editor'}`)}
                    {s.changedSinceImport === 'compose' && <span className="text-amber-400"> · compose changed since import</span>}
                  </p>
                </div>
                <span className="hidden md:block w-80 shrink-0 text-sm text-muted-foreground truncate">
                  {s.instanceName} · {s.endpointName}{s.target ? ` → ${s.target.name}` : ''}
                </span>
                <div className="w-28 shrink-0 flex justify-end">
                  {s.state === 'imported' && s.importedAppId && s.changedSinceImport !== 'compose' ? (
                    <Button size="sm" variant="outline" disabled={!!busy} onClick={() => onAdopt(s)}
                      title="Let Cerebro run this stack instead of Portainer, on the same host with the same data">
                      <Truck className="h-4 w-4" /> Adopt…
                    </Button>
                  ) : s.state !== 'unsupported' ? (
                    <Button size="sm" variant="outline" disabled={!!busy} onClick={() => onReview(s)}>{s.state === 'imported' ? 'Update app' : 'Review'}</Button>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        ))}
      </section>
      <div className="flex justify-end">
        <Button variant="ghost" size="sm" onClick={onReload}><RefreshCw className="h-4 w-4" /> Re-read Portainer</Button>
      </div>
    </div>
  );
}

// ── Recently removed tab ────────────────────────────────────────────

function RecentlyRemoved({ items, canWrite, setErr, onRestored, onForgotten }: {
  items: RemovedReplicatorDeployment[] | null;
  canWrite: boolean;
  setErr: (e: string | null) => void;
  onRestored: (notes: string[]) => void;
  onForgotten: () => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);

  async function restore(r: RemovedReplicatorDeployment) {
    const data = r.volumes == null
      ? "Cerebro couldn't check the host for its data volumes."
      : r.volumes.length
        ? `Its data volumes are still there and will be reattached: ${r.volumes.join(', ')}.`
        : 'No data volumes for it were found on the host, so it will start empty.';
    if (!confirm(`Restore "${r.project}" on ${r.dockerInstanceName ?? 'its host'}? ${data}`)) return;
    setBusy(r.id); setErr(null);
    try {
      const res = await api.post<RestoreRemovedResult>(`/api/replicator/removed/${encodeURIComponent(r.id)}/restore`, {});
      onRestored(res.notes);
    } catch (e) { setErr(e instanceof ApiError ? e.message : 'Restore failed.'); }
    finally { setBusy(null); }
  }

  async function forget(r: RemovedReplicatorDeployment) {
    const what = r.source === 'history' ? 'its deploy history in Cerebro' : 'the saved copy of its settings and secrets';
    if (!confirm(`Forget "${r.project}"? This deletes ${what}, so it can't be restored from here. Its volumes on the host are not touched.`)) return;
    setBusy(r.id); setErr(null);
    try { await api.delete(`/api/replicator/removed/${encodeURIComponent(r.id)}`); onForgotten(); }
    catch (e) { setErr(e instanceof ApiError ? e.message : 'Forget failed.'); }
    finally { setBusy(null); }
  }

  if (items === null) {
    return <p className="text-muted-foreground flex items-center gap-2 text-sm"><Loader2 className="h-4 w-4 animate-spin" /> Checking hosts for leftover data…</p>;
  }
  return (
    <section className={panelCls}>
      {items.length === 0 ? (
        <p className="px-5 py-10 text-center text-sm text-muted-foreground">Nothing has been removed recently.</p>
      ) : items.map((r) => (
        <div key={r.id} className={`${rowCls} items-start`}>
          <span className={`mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full ${r.blocked ? 'bg-amber-400' : 'bg-muted-foreground/50'}`} aria-hidden />
          <div className="flex-1 min-w-0 space-y-0.5">
            <p className="font-medium truncate">{r.project}</p>
            <p className="text-xs text-muted-foreground">
              {r.appName} · {r.dockerInstanceName ?? r.dockerInstanceId} · {r.source === 'snapshot' ? 'removed' : 'last deployed'} {new Date(r.at).toLocaleString()}
              {r.source === 'history' && ' · from deploy history'}
              {r.hostPorts.length > 0 && ` · ports ${r.hostPorts.join(', ')}`}
            </p>
            <p className="text-xs flex items-center gap-1">
              <Database className="h-3 w-3" />
              {r.volumes == null
                ? <span className="text-muted-foreground">Couldn't check the host for its volumes</span>
                : r.volumes.length
                  ? <span className="text-emerald-400">Data still on host: <span className="font-mono">{r.volumes.join(', ')}</span></span>
                  : <span className="text-amber-400">No volumes for it on the host</span>}
            </p>
            {r.routes.length > 0 && <p className="text-xs text-muted-foreground">Routes: {r.routes.join(', ')}</p>}
            {r.blocked && <p className="text-xs text-amber-400">{r.blocked}</p>}
          </div>
          {canWrite && (
            <div className="flex gap-1 shrink-0">
              <Button size="sm" variant="outline" disabled={!!busy || !!r.blocked} onClick={() => restore(r)}>
                {busy === r.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <Undo2 className="h-4 w-4" />} Restore
              </Button>
              <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => forget(r)}>Forget</Button>
            </div>
          )}
        </div>
      ))}
    </section>
  );
}

/** The red "Deleting in 2:47 · Cancel" strip on a held deployment row. */
function DeleteHoldBanner({ d, fetchedAt, canWrite, busy, onCancel, onDeleteNow }: {
  d: ReplicatorDeployment; fetchedAt: number; canWrite: boolean; busy: boolean;
  onCancel: () => void; onDeleteNow: () => void;
}) {
  const left = useHoldSecondsLeft(d, fetchedAt);
  const tearingDown = d.status === 'deleting' || left === 0;
  return (
    <div role="status" aria-live="polite"
      className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2">
      <p className="text-xs text-destructive flex items-center gap-1.5">
        {tearingDown ? (
          <><Loader2 className="h-3.5 w-3.5 animate-spin" /> Deleting… {d.status === 'deleting' && d.phase ? <span className="opacity-80">({d.phase})</span> : null}</>
        ) : (
          <>
            <Timer className="h-3.5 w-3.5" />
            Scheduled for deletion in <span className="font-mono font-semibold text-sm tabular-nums">{formatCountdown(left ?? 0)}</span>
            {d.deleteRequestedBy && <span className="opacity-70">· by {d.deleteRequestedBy}</span>}
          </>
        )}
      </p>
      {canWrite && !tearingDown && (
        <div className="flex items-center gap-1.5">
          <Button size="sm" variant="outline" disabled={busy} onClick={onCancel}>
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Undo2 className="h-4 w-4" />} Cancel deletion
          </Button>
          <Button size="sm" variant="ghost" className="text-destructive" disabled={busy} onClick={onDeleteNow}
            title="Skip the rest of the hold and delete now">
            Delete now
          </Button>
        </div>
      )}
    </div>
  );
}

// ── Register dialog (introspect → review → register) ────────────────

function RegisterDialog({ gitSecrets, onClose, onRegistered, setErr }: {
  gitSecrets: SecretSummary[]; onClose: () => void; onRegistered: () => void; setErr: (s: string | null) => void;
}) {
  const [name, setName] = useState('');
  const [gitUrl, setGitUrl] = useState('');
  const [gitRef, setGitRef] = useState('main');
  const [gitPath, setGitPath] = useState('');
  const [gitCredKey, setGitCredKey] = useState('');
  /** Where the app comes from: a Git repo, or a compose file pasted here (prebuilt images). */
  const [source, setSource] = useState<'git' | 'compose'>('git');
  const [compose, setCompose] = useState('');
  const [result, setResult] = useState<IntrospectResult | null>(null);
  const [vars, setVars] = useState<ReplicatorVariable[]>([]);
  const [fixedPorts, setFixedPorts] = useState<ReplicatorFixedPort[]>([]);
  const [busy, setBusy] = useState(false);

  /** `path` re-reads the repo with a picked starter as the compose path. */
  async function introspect(path = gitPath) {
    setBusy(true); setErr(null);
    if (path !== gitPath) setGitPath(path);
    try {
      const r = await api.post<IntrospectResult>('/api/replicator/introspect', source === 'compose'
        ? { compose }
        : { gitUrl, gitRef, gitPath: path || undefined, gitCredKey: gitCredKey || undefined });
      setResult(r); setVars(r.variables); setFixedPorts(r.fixedPorts ?? []);
      // The requested branch didn't exist (e.g. "main" on a "master" repo) — register the one actually read.
      if (r.resolvedRef) setGitRef(r.resolvedRef);
      if (!name && gitUrl) setName(gitUrl.replace(/\.git$/, '').split('/').pop() || '');
    } catch (e) { setErr(e instanceof ApiError ? e.message : 'Introspection failed.'); }
    finally { setBusy(false); }
  }

  async function register() {
    setBusy(true); setErr(null);
    try {
      await api.post('/api/replicator/apps', source === 'compose' ? {
        name, compose, variables: vars, fixedPorts,
      } : {
        // Store the compose file actually read (e.g. compose.yaml), not just what was
        // typed — deploys otherwise assume docker-compose.yml at the root.
        name, gitUrl, gitRef, gitPath: gitPath || (!result?.usesGeneratedCompose && result?.composePath) || undefined,
        gitCredKey: gitCredKey || undefined,
        variables: vars, fixedPorts, usesGeneratedCompose: result?.usesGeneratedCompose,
      });
      onRegistered();
    } catch (e) { setErr(e instanceof ApiError ? e.message : 'Register failed.'); setBusy(false); }
  }

  return (
    <Dialog open onClose={onClose} size="lg" title="Register app"
      description="Point Cerebro at a Git repo, or paste a compose file that runs prebuilt images; it reads the compose to detect variables and ports."
      footer={
        <>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          {result && !result.needsStarter
            ? <Button onClick={register} disabled={busy || !name.trim()}>{busy ? 'Registering…' : 'Register app'}</Button>
            : <Button onClick={() => introspect()} disabled={busy || !(source === 'compose' ? compose.trim() : gitUrl.trim())}>
                {busy ? 'Reading…' : source === 'compose' ? 'Read compose' : 'Introspect repo'}
              </Button>}
        </>
      }>
      <div className="space-y-4">
        <div className="flex gap-1 rounded-md border border-border/60 p-1 text-xs w-fit">
          {(['git', 'compose'] as const).map((k) => (
            <button key={k} type="button" disabled={busy}
              className={`rounded px-3 py-1 ${source === k ? 'bg-muted font-medium' : 'text-muted-foreground hover:text-foreground'}`}
              onClick={() => { setSource(k); setResult(null); }}>
              {k === 'git' ? 'Git repository' : 'Paste compose'}
            </button>
          ))}
        </div>
        {source === 'compose' ? (
          <div className="space-y-1">
            <Label>Compose file</Label>
            <textarea
              className="w-full h-56 rounded-md border border-input bg-background/60 p-2 font-mono text-xs"
              value={compose} spellCheck={false}
              placeholder={'services:\n  app:\n    image: ghcr.io/you/app:latest\n    container_name: ${APP_CONTAINER_NAME:-app}\n    ports:\n      - "${APP_HOST_PORT:-8080}:8080"'}
              onChange={(e) => { setCompose(e.target.value); setResult(null); }} />
            <p className="text-xs text-muted-foreground">
              Uses prebuilt images (a <code>build:</code> only with an inline Dockerfile that needs no files). Make the host port a <code>{'${VAR:-default}'}</code> so each
              deployment gets its own; a redeploy pulls the latest image.
            </p>
          </div>
        ) : (
        <div className="grid grid-cols-2 gap-3">
          <div><Label>Git URL</Label><Input value={gitUrl} placeholder="https://github.com/you/app.git" onChange={(e) => setGitUrl(e.target.value)} /></div>
          <div><Label>Ref (branch/tag)</Label><Input value={gitRef} placeholder="main" onChange={(e) => setGitRef(e.target.value)} /></div>
          <div><Label>Compose file or Dockerfile <span className="text-muted-foreground font-normal">(optional)</span></Label><Input value={gitPath} placeholder="docker-compose.yml" onChange={(e) => setGitPath(e.target.value)} /></div>
          <div>
            <Label>Git credential <span className="text-muted-foreground font-normal">(private repos)</span></Label>
            <select className={selectCls} value={gitCredKey} onChange={(e) => setGitCredKey(e.target.value)}>
              <option value="">Public (none)</option>
              {gitSecrets.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
            </select>
          </div>
        </div>
        )}

        {result?.needsStarter && (
          <div className="space-y-2">
            {result.warnings.map((w, i) => <p key={i} className="text-xs text-amber-400">⚠ {w}</p>)}
            {result.starters?.map((st) => (
              <div key={st.path} className="flex items-center justify-between gap-3 rounded-md border border-border/60 px-3 py-2 text-xs">
                <span className="min-w-0 truncate">
                  <span className="text-muted-foreground">{st.kind === 'compose' ? 'Compose file' : 'Dockerfile'}</span>{' '}
                  <code>{st.path}</code>
                </span>
                <Button size="sm" variant="outline" disabled={busy} onClick={() => introspect(st.path)}>Use this</Button>
              </div>
            ))}
          </div>
        )}

        {result && !result.needsStarter && (
          <div className="space-y-3">
            <div><Label>App name</Label><Input value={name} onChange={(e) => setName(e.target.value)} /></div>
            {result.warnings.map((w, i) => <p key={i} className="text-xs text-amber-400">⚠ {w}</p>)}
            <p className="text-xs text-muted-foreground">
              Detected from <code>{result.composePath}</code>
              {result.envFiles?.length ? <> and <code>{result.envFiles.join(', ')}</code></> : null}
              {' '}· services: {result.services.join(', ') || '—'}.
              Image tag &amp; container name are set per deployment automatically.
            </p>
            {!!result.starters?.length && (
              <div className="space-y-1.5">
                {result.starters.map((st) => (
                  <div key={st.path} className="flex items-center justify-between gap-3 rounded-md border border-border/60 px-3 py-2 text-xs">
                    <span className="min-w-0 truncate">
                      <span className="text-muted-foreground">Alternative: {st.kind === 'compose' ? 'compose file' : 'Dockerfile'}</span>{' '}
                      <code>{st.path}</code>
                    </span>
                    <Button size="sm" variant="outline" disabled={busy} onClick={() => introspect(st.path)}>Use this</Button>
                  </div>
                ))}
              </div>
            )}
            {result.generatedCompose && (
              <details className="text-xs">
                <summary className="cursor-pointer text-muted-foreground">Show the generated compose</summary>
                <pre className="mt-1 max-h-64 overflow-auto rounded-md bg-muted/40 p-2 font-mono">{result.generatedCompose}</pre>
              </details>
            )}
            <VariableSchemaEditor vars={vars} onChange={setVars} />
            <FixedPortEditor ports={fixedPorts} onChange={setFixedPorts} />
          </div>
        )}
      </div>
    </Dialog>
  );
}

// ── Refresh-schema dialog (re-introspect → review diff → apply) ─────

// ── Edit a pasted compose (then review the schema change) ───────────

function EditComposeDialog({ app, onClose, onSaved, setErr }: {
  app: ReplicatorApp; onClose: () => void; onSaved: () => void; setErr: (s: string | null) => void;
}) {
  const [text, setText] = useState(app.compose ?? '');
  const [busy, setBusy] = useState(false);

  async function save() {
    setBusy(true); setErr(null);
    try { await api.patch(`/api/replicator/apps/${app.id}`, { compose: text }); onSaved(); }
    catch (e) { setErr(e instanceof ApiError ? e.message : 'Could not save the compose.'); setBusy(false); }
  }

  return (
    <Dialog open onClose={onClose} size="lg" title={`Edit compose · ${app.name}`}
      description="Saved changes apply to each deployment on its next redeploy. You'll review any variable changes next."
      footer={
        <>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button onClick={save} disabled={busy || !text.trim() || text === app.compose}>{busy ? 'Saving…' : 'Save'}</Button>
        </>
      }>
      <textarea
        className="w-full h-80 rounded-md border border-input bg-background/60 p-2 font-mono text-xs"
        value={text} spellCheck={false} onChange={(e) => setText(e.target.value)} />
    </Dialog>
  );
}

function RefreshSchemaDialog({ app, onClose, onApplied, setErr }: {
  app: ReplicatorApp; onClose: () => void; onApplied: () => void; setErr: (s: string | null) => void;
}) {
  const [result, setResult] = useState<RefreshSchemaResult | null>(null);
  const [vars, setVars] = useState<ReplicatorVariable[]>([]);
  const [fixedPorts, setFixedPorts] = useState<ReplicatorFixedPort[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    (async () => {
      setErr(null);
      try {
        const r = await api.post<RefreshSchemaResult>(`/api/replicator/apps/${app.id}/refresh-schema`, {});
        if (!alive) return;
        setResult(r); setVars(r.variables); setFixedPorts(r.fixedPorts ?? []);
      } catch (e) {
        if (alive) setErr(e instanceof ApiError ? e.message : 'Could not re-read the repo.');
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => { alive = false; };
  }, [app.id, setErr]);

  async function apply() {
    setBusy(true); setErr(null);
    try {
      await api.patch(`/api/replicator/apps/${app.id}`, {
        variables: vars, fixedPorts, usesGeneratedCompose: result?.usesGeneratedCompose,
      });
      onApplied();
    } catch (e) { setErr(e instanceof ApiError ? e.message : 'Could not save the schema.'); setBusy(false); }
  }

  const diff = result?.diff;
  const noChanges = diff && !diff.added.length && !diff.removed.length && !diff.roleChanged.length;

  return (
    <Dialog open onClose={onClose} size="lg" title={`Refresh schema · ${app.name}`}
      description="Re-read the repo's compose file and pick up variable changes. Existing deployments are untouched until you redeploy them."
      footer={
        <>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button onClick={apply} disabled={busy || loading || !result}>
            {busy ? 'Saving…' : 'Apply to app'}
          </Button>
        </>
      }>
      {loading ? (
        <p className="text-muted-foreground flex items-center gap-2 py-6"><Loader2 className="h-4 w-4 animate-spin" /> Reading repo…</p>
      ) : result ? (
        <div className="space-y-4">
          {result.warnings.map((w, i) => <p key={i} className="text-xs text-amber-400">⚠ {w}</p>)}
          <p className="text-xs text-muted-foreground">
            Detected from <code>{result.composePath}</code>
            {result.envFiles?.length ? <> and <code>{result.envFiles.join(', ')}</code></> : null}. Variables you added
            by hand are kept.
          </p>

          {noChanges ? (
            <p className="text-sm text-emerald-400">No schema changes — the stored variables already match the repo.</p>
          ) : (
            <div className="space-y-1.5 text-sm">
              {diff!.added.length > 0 && (
                <p><span className="text-emerald-400 font-medium">Added:</span> <span className="font-mono text-xs">{diff!.added.join(', ')}</span></p>
              )}
              {diff!.removed.length > 0 && (
                <p><span className="text-destructive font-medium">Removed:</span> <span className="font-mono text-xs">{diff!.removed.join(', ')}</span></p>
              )}
              {diff!.roleChanged.map((c) => (
                <p key={c.name}><span className="text-amber-400 font-medium">Reclassified:</span>{' '}
                  <span className="font-mono text-xs">{c.name}</span> <span className="text-muted-foreground">{c.from} → {c.to}</span>
                </p>
              ))}
            </div>
          )}

          <VariableSchemaEditor vars={vars} onChange={setVars} added={diff!.added} />
          <FixedPortEditor ports={fixedPorts} onChange={setFixedPorts} />
        </div>
      ) : (
        <p className="text-sm text-destructive py-6">Could not read the repository.</p>
      )}
    </Dialog>
  );
}

// ── Deploy dialog (target → plan → variable form) ───────────────────

const ECS_CPU = [
  { value: '256', label: '0.25 vCPU' }, { value: '512', label: '0.5 vCPU' },
  { value: '1024', label: '1 vCPU' }, { value: '2048', label: '2 vCPU' }, { value: '4096', label: '4 vCPU' },
];
const ECS_MEM = [
  { value: '512', label: '0.5 GB' }, { value: '1024', label: '1 GB' }, { value: '2048', label: '2 GB' },
  { value: '4096', label: '4 GB' }, { value: '8192', label: '8 GB' },
];

/** Values carried into the Deploy dialog from an import (the Portainer stack's env). */
interface DeployPrefill {
  instanceId?: string;
  name?: string;
  values: Record<string, string>;
  secrets: Record<string, string>;
  extras: { name: string; value: string; secret: boolean }[];
}

function DeployDialog({ app, targets, prefill, onClose, onDeployed, setErr }: {
  app: ReplicatorApp; targets: ReplicatorTarget[]; prefill?: DeployPrefill; onClose: () => void; onDeployed: () => void; setErr: (s: string | null) => void;
}) {
  const deployable = targets.filter((t) => t.deployable);
  const [instanceId, setInstanceId] = useState(
    (prefill?.instanceId && deployable.some((t) => t.instanceId === prefill.instanceId) ? prefill.instanceId : undefined) ?? deployable[0]?.instanceId ?? '');
  const selected = deployable.find((t) => t.instanceId === instanceId);
  const targetKind: TargetKind = selected?.targetKind ?? 'docker';
  const isEcs = targetKind === 'ecs';

  const [name, setName] = useState(prefill?.name ?? '');
  const [plan, setPlan] = useState<DeployTargetInfo | null>(null);
  const [configured, setConfigured] = useState(false); // ECS: skips the port-preflight step
  const [values, setValues] = useState<Record<string, string>>({});
  const [secrets, setSecrets] = useState<Record<string, string>>(prefill?.secrets ?? {});
  const [extras, setExtras] = useState<ExtraRow[]>(
    () => (prefill?.extras ?? []).map((e) => ({ id: nextExtraRowId(), name: e.name, value: e.value, secret: e.secret, stored: false })));
  const [mounts, setMounts] = useState<MountRow[]>([]);
  const schemaNames = useMemo(() => new Set(app.variables.map((v) => v.name)), [app.variables]);
  const serviceOptions = useMemo(
    () => [...new Set([...app.variables.map((v) => v.service), ...app.fixedPorts.map((p) => p.service)].filter((s): s is string => !!s))],
    [app.variables, app.fixedPorts],
  );
  const [ports, setPorts] = useState<Record<string, number>>({});
  const [fixedMoves, setFixedMoves] = useState<Record<string, number>>({});
  const [taskCpu, setTaskCpu] = useState('256');
  const [taskMemory, setTaskMemory] = useState('512');
  const [forceRebuild, setForceRebuild] = useState(true);
  const [busy, setBusy] = useState(false);

  // ECS has no host ports/bind addresses — those roles are irrelevant on Fargate.
  const formVars = app.variables.filter((v) =>
    v.role !== 'image_tag' && v.role !== 'container_name' && (!isEcs || (v.role !== 'host_port' && v.role !== 'host_ip')));

  // Host-network ports bind the host directly and can't be remapped, so the
  // "ports already in use" preflight copy doesn't apply to them — they get their
  // own line. Their effective port follows the chosen value of their env var.
  const hostNetPorts = app.fixedPorts.filter((pp) => pp.mode === 'host_network');
  const hostNetLabel = hostNetPorts
    .map((pp) => ':' + (pp.variable && values[pp.variable] ? values[pp.variable] : pp.hostPort))
    .join(', ');
  const hasPublished = formVars.some((v) => v.role === 'host_port') || app.fixedPorts.some((pp) => pp.mode === 'published');
  // Live availability check for host-network ports against the host's used-port
  // scan — the effective port follows the current value of its env var.
  const hostNetConflicts = (plan ? hostNetPorts : [])
    .map((pp) => ({ port: pp.variable && values[pp.variable] ? Number(values[pp.variable]) : pp.hostPort, variable: pp.variable }))
    .filter((e) => Number.isFinite(e.port) && plan!.usedPorts.includes(e.port));

  const ready = isEcs ? configured : !!plan;
  const cost = isEcs ? estimateEcsMonthlyUsd(taskCpu, taskMemory) : null;

  function seedValueDefaults() {
    const v: Record<string, string> = {};
    for (const fv of formVars) if ((fv.role === 'plain' || fv.role === 'host_ip') && fv.default != null) v[fv.name] = fv.default;
    // Values carried over from an import win over the compose defaults.
    for (const [k, val] of Object.entries(prefill?.values ?? {})) v[k] = val;
    setValues(v);
  }

  async function next() {
    if (isEcs) { seedValueDefaults(); setConfigured(true); return; }
    if (!instanceId) return;
    setBusy(true); setErr(null);
    try {
      const p = await api.post<DeployTargetInfo>(`/api/replicator/apps/${app.id}/plan`, { dockerInstanceId: instanceId });
      setPlan(p);
      seedValueDefaults();
      const pr: Record<string, number> = {};
      for (const s of p.suggestions) pr[s.variable] = s.suggested;
      setPorts(pr);
      // Hardcoded ports already taken on the host start on the next free one.
      setFixedMoves(seedFixedMoves(app.fixedPorts, [...p.usedPorts, ...p.suggestions.map((s) => s.suggested)]));
    } catch (e) { setErr(e instanceof ApiError ? e.message : 'Could not plan the deploy.'); }
    finally { setBusy(false); }
  }

  async function deploy() {
    setBusy(true); setErr(null);
    try {
      await api.post(`/api/replicator/apps/${app.id}/deploy`, {
        dockerInstanceId: instanceId, targetKind, name, values, secrets,
        ports: isEcs ? {} : ports, forceRebuild, extraEnv: extraEntriesOf(extras),
        ...(isEcs ? { taskCpu, taskMemory } : { mounts: mountEntriesOf(mounts), fixedPortMoves: fixedMoves }),
      });
      onDeployed();
    } catch (e) { setErr(e instanceof ApiError ? e.message : 'Deploy failed.'); setBusy(false); }
  }

  return (
    <Dialog open onClose={onClose} size="lg" title={`Deploy ${app.name}`}
      description={isEcs ? 'Build the image, push to ECR, and run it on AWS Fargate.' : prefill ? 'Deploy a new copy with the values carried over from Portainer. The Portainer stack keeps running; give this copy its own name and free ports.' : 'Materialize a new isolated instance onto a Docker host.'}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          {ready
            ? <Button onClick={deploy} disabled={busy || !name.trim()}>{busy ? 'Starting…' : <><Rocket className="h-4 w-4" /> Deploy</>}</Button>
            : <Button onClick={next} disabled={busy || !instanceId}>{busy ? 'Checking host…' : isEcs ? 'Next: configure' : 'Next: check ports'}</Button>}
        </>
      }>
      <div className="space-y-4">
        {deployable.length === 0 && (
          <p className="text-sm text-amber-400">No deployable target — add a Docker connector with SSH, or an AWS connector with an ECS deployment profile.</p>
        )}
        <div className="grid grid-cols-2 gap-3">
          <div>
            <Label>Target</Label>
            <select className={selectCls} value={instanceId} disabled={ready} onChange={(e) => setInstanceId(e.target.value)}>
              {deployable.map((t) => (
                <option key={t.instanceId} value={t.instanceId}>
                  {t.name} — {t.targetKind === 'ecs' ? `AWS ECS (${t.hostIp})` : `Docker (${t.hostIp})`}
                </option>
              ))}
            </select>
          </div>
          <div><Label>Deployment name</Label><Input value={name} placeholder="acme-poc" onChange={(e) => setName(e.target.value)} /></div>
        </div>

        {ready && (
          <div className="space-y-3">
            {isEcs ? (
              <>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <Label>Task CPU</Label>
                    <select className={selectCls} value={taskCpu} onChange={(e) => setTaskCpu(e.target.value)}>
                      {ECS_CPU.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
                    </select>
                  </div>
                  <div>
                    <Label>Task memory</Label>
                    <select className={selectCls} value={taskMemory} onChange={(e) => setTaskMemory(e.target.value)}>
                      {ECS_MEM.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
                    </select>
                  </div>
                </div>
                {cost && (
                  <p className="text-xs text-muted-foreground">
                    Est. <span className="text-foreground font-medium">${cost.total.toFixed(2)}/mo</span> (task ${cost.taskUsd.toFixed(2)} + public IP ${cost.publicIpUsd.toFixed(2)}). {cost.note}
                  </p>
                )}
              </>
            ) : hostNetPorts.length > 0 ? (
              <div className="text-xs space-y-0.5">
                <p className="text-muted-foreground">
                  Host {plan!.hostIp} · binds the host network directly on {hostNetLabel}.
                  {hasPublished ? ` ${plan!.usedPorts.length} other port${plan!.usedPorts.length === 1 ? '' : 's'} already in use.` : ''}
                </p>
                {hostNetConflicts.length > 0 ? (
                  <p className="text-destructive">
                    ⚠ {hostNetConflicts.map((e) => ':' + e.port).join(', ')} already in use on {plan!.hostIp}.{' '}
                    {hostNetConflicts.every((e) => e.variable)
                      ? `Change ${[...new Set(hostNetConflicts.map((e) => e.variable))].join(' / ')} to a free port before deploying.`
                      : 'Free it on the host, or edit the app’s compose, before deploying.'}
                  </p>
                ) : (
                  <p className="text-emerald-400">✓ {hostNetLabel} free on {plan!.hostIp}.</p>
                )}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">
                Host {plan!.hostIp} · {plan!.usedPorts.length} port{plan!.usedPorts.length === 1 ? '' : 's'} already in use. Reachable at {plan!.hostIp}:&lt;host port&gt;.
              </p>
            )}
            <div className="space-y-2">
              {formVars.map((v) => (
                <VarField key={v.name} v={v}
                  value={v.role === 'host_port' ? String(ports[v.name] ?? '') : v.role === 'secret' ? (secrets[v.name] ?? '') : (values[v.name] ?? '')}
                  usedPorts={plan?.usedPorts ?? []}
                  onChange={(val) => {
                    if (v.role === 'host_port') setPorts((p) => ({ ...p, [v.name]: Number(val) }));
                    else if (v.role === 'secret') setSecrets((s) => ({ ...s, [v.name]: val }));
                    else setValues((s) => ({ ...s, [v.name]: val }));
                  }} />
              ))}
            </div>
            <FixedPortsEditor fixed={app.fixedPorts} moves={fixedMoves} onChange={setFixedMoves}
              usedPorts={isEcs ? null : plan?.usedPorts ?? null} hostIp={plan?.hostIp} movable={!isEcs} />
            <ExtraEnvEditor rows={extras} onChange={setExtras} schemaNames={schemaNames} />
            {!isEcs && <MountsEditor rows={mounts} onChange={setMounts} services={serviceOptions} />}
            <label className="flex items-center gap-2 text-sm cursor-pointer">
              <input type="checkbox" checked={forceRebuild} onChange={(e) => setForceRebuild(e.target.checked)} />
              Force rebuild image{isEcs ? '' : 's'} (repos that build their own image)
            </label>
          </div>
        )}
      </div>
    </Dialog>
  );
}

// ── Edit & redeploy dialog (change config, then rebuild) ────────────

function EditRedeployDialog({ app, deployment, onClose, onDone, setErr }: {
  app: ReplicatorApp; deployment: ReplicatorDeployment;
  onClose: () => void; onDone: () => void; setErr: (s: string | null) => void;
}) {
  const formVars = app.variables.filter((v) => v.role !== 'image_tag' && v.role !== 'container_name');
  const setVars = useMemo(() => new Set(deployment.secretVars), [deployment.secretVars]);
  const currentPort = useMemo(
    () => new Map(deployment.ports.map((p) => [p.variable, p.hostPort])),
    [deployment.ports],
  );

  const [values, setValues] = useState<Record<string, string>>(() => {
    const v: Record<string, string> = {};
    for (const fv of formVars) {
      if (fv.role === 'plain' || fv.role === 'host_ip') v[fv.name] = deployment.values[fv.name] ?? fv.default ?? '';
    }
    return v;
  });
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [ports, setPorts] = useState<Record<string, number>>(() => {
    const pr: Record<string, number> = {};
    for (const fv of formVars) {
      if (fv.role === 'host_port') pr[fv.name] = currentPort.get(fv.name) ?? Number(fv.default ?? fv.containerPort ?? 0);
    }
    return pr;
  });
  const [extras, setExtras] = useState<ExtraRow[]>(
    () => extraRowsFrom(deployment.extraEnv, deployment.extraSecretVars),
  );
  const [mounts, setMounts] = useState<MountRow[]>(() => mountRowsFrom(deployment.extraMounts));
  const schemaNames = useMemo(() => new Set(app.variables.map((v) => v.name)), [app.variables]);
  const serviceOptions = useMemo(
    () => [...new Set([...app.variables.map((v) => v.service), ...app.fixedPorts.map((p) => p.service)].filter((s): s is string => !!s))],
    [app.variables, app.fixedPorts],
  );
  const isEcs = (deployment.targetKind ?? 'docker') === 'ecs';
  const [forceRebuild, setForceRebuild] = useState(true);
  const [busy, setBusy] = useState(false);

  // Hardcoded compose ports: start from where this deployment binds them now.
  const currentMoves = useMemo(() => {
    const m: Record<string, number> = {};
    for (const p of deployment.ports) {
      if (p.composeHostPort != null) m[fixedPortKey({ service: p.service, hostPort: p.composeHostPort, protocol: p.protocol })] = p.hostPort;
    }
    for (const fp of app.fixedPorts.filter(isMovableFixedPort)) m[fixedPortKey(fp)] ??= fp.hostPort;
    return m;
  }, [deployment.ports, app.fixedPorts]);
  const [fixedMoves, setFixedMoves] = useState<Record<string, number>>(currentMoves);
  // The host's in-use ports, minus this deployment's own (they're free to keep).
  const [hostUsed, setHostUsed] = useState<number[] | null>(null);
  useEffect(() => {
    if (isEcs || !app.fixedPorts.some(isMovableFixedPort)) return;
    const own = new Set(deployment.ports.flatMap((p) => Array.from({ length: (p.hostPortEnd ?? p.hostPort) - p.hostPort + 1 }, (_, i) => p.hostPort + i)));
    api.post<DeployTargetInfo>(`/api/replicator/apps/${app.id}/plan`, { dockerInstanceId: deployment.dockerInstanceId })
      .then((p) => setHostUsed(p.usedPorts.filter((n) => !own.has(n))))
      .catch(() => setHostUsed(null));
  }, [app.id, app.fixedPorts, deployment.dockerInstanceId, deployment.ports, isEcs]);

  async function submit() {
    setBusy(true); setErr(null);
    try {
      await api.post(`/api/replicator/deployments/${deployment.id}/redeploy`, {
        edit: true, values, secrets, ports, forceRebuild, extraEnv: extraEntriesOf(extras),
        ...(isEcs ? {} : { mounts: mountEntriesOf(mounts), fixedPortMoves: fixedMoves }),
      });
      onDone();
    } catch (e) { setErr(e instanceof ApiError ? e.message : 'Redeploy failed.'); setBusy(false); }
  }

  return (
    <Dialog open onClose={onClose} size="lg" title={`Edit & redeploy · ${deployment.project}`}
      description="Change values, rotate secrets, move host ports, or edit this instance's extra environment and volume mounts, then redeploy. The stack restarts with the new config."
      footer={
        <>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button onClick={submit} disabled={busy}>{busy ? 'Starting…' : <><RotateCw className="h-4 w-4" /> Redeploy</>}</Button>
        </>
      }>
      <div className="space-y-3">
        <p className="text-xs text-muted-foreground">
          On {deployment.dockerInstanceName ?? deployment.dockerInstanceId}. Secrets are hidden — leave a secret blank to keep its current value.
        </p>
        <div className="space-y-2">
          {formVars.map((v) => (
            <VarField key={v.name} v={v}
              value={v.role === 'host_port' ? String(ports[v.name] ?? '') : v.role === 'secret' ? (secrets[v.name] ?? '') : (values[v.name] ?? '')}
              usedPorts={[]}
              placeholder={v.secret && setVars.has(v.name) ? 'leave blank to keep current secret' : undefined}
              hideRequired={v.secret && setVars.has(v.name)}
              onChange={(val) => {
                if (v.role === 'host_port') setPorts((p) => ({ ...p, [v.name]: Number(val) }));
                else if (v.role === 'secret') setSecrets((s) => ({ ...s, [v.name]: val }));
                else setValues((s) => ({ ...s, [v.name]: val }));
              }} />
          ))}
        </div>
        {!isEcs && (
          <FixedPortsEditor fixed={app.fixedPorts} moves={fixedMoves} onChange={setFixedMoves} usedPorts={hostUsed} movable />
        )}
        <ExtraEnvEditor rows={extras} onChange={setExtras} schemaNames={schemaNames} allowKeepBlank />
        {!isEcs && <MountsEditor rows={mounts} onChange={setMounts} services={serviceOptions} />}
        <label className="flex items-center gap-2 text-sm cursor-pointer">
          <input type="checkbox" checked={forceRebuild} onChange={(e) => setForceRebuild(e.target.checked)} />
          Force rebuild images (repos that build their own image)
        </label>
      </div>
    </Dialog>
  );
}

// ── Ingress dialog (expose a port via Cloudflare / NPM) ─────────────

function IngressDialog({ deployment, targets, onClose, onChanged, setErr }: {
  deployment: ReplicatorDeployment; targets: IngressTarget[];
  onClose: () => void; onChanged: () => void; setErr: (s: string | null) => void;
}) {
  const [list, setList] = useState<ReplicatorIngress[]>(deployment.ingress ?? []);

  async function refetch() {
    const l = await api.get<ReplicatorIngress[]>(`/api/replicator/deployments/${deployment.id}/ingress`).catch(() => list);
    setList(l); onChanged();
  }

  const routesByPort = useMemo(() => {
    const m = new Map<number, ReplicatorIngress[]>();
    for (const ing of list) m.set(ing.hostPort, [...(m.get(ing.hostPort) ?? []), ing]);
    return m;
  }, [list]);

  const exposed = routesByPort.size;
  const isEcs = (deployment.targetKind ?? 'docker') === 'ecs';
  const cfTargets = useMemo(() => targets.filter((t) => t.kind === 'cloudflare'), [targets]);

  if (isEcs) {
    return (
      <Dialog open onClose={onClose} size="lg" title={`Ingress · ${deployment.project}`}
        description="Expose this Fargate service on a hostname — a Cloudflare DNS record proxying to the deployment's load balancer."
        footer={<Button variant="outline" onClick={onClose}>Done</Button>}>
        <EcsIngressBody deployment={deployment} routes={list} targets={cfTargets} onChanged={refetch} setErr={setErr} />
      </Dialog>
    );
  }

  return (
    <Dialog open onClose={onClose} size="lg" title={`Ingress · ${deployment.project}`}
      description="Give each published port its own hostname through a Cloudflare tunnel or Nginx Proxy Manager."
      footer={<Button variant="outline" onClick={onClose}>Done</Button>}>
      <div className="space-y-4">
        {deployment.ports.length === 0 ? (
          <p className="text-sm text-amber-400">This deployment publishes no host ports, so there's nothing to expose.</p>
        ) : (
          <>
            <p className="text-xs text-muted-foreground">
              {deployment.ports.length} published port{deployment.ports.length === 1 ? '' : 's'} · {exposed} with DNS.
            </p>
            {deployment.ports.map((p) => (
              <PortIngressRow
                key={p.hostPort}
                deploymentId={deployment.id}
                port={p}
                routes={routesByPort.get(p.hostPort) ?? []}
                targets={targets}
                onChanged={refetch}
                setErr={setErr}
              />
            ))}
            <FoundRoutes deploymentId={deployment.id} onChanged={refetch} setErr={setErr} />
          </>
        )}
      </div>
    </Dialog>
  );
}

/**
 * Routes made outside App Replicator (by hand in Cloudflare or NPM, or before an
 * adopt) that already point at this deployment: find them and take them over.
 */
function FoundRoutes({ deploymentId, onChanged, setErr }: {
  deploymentId: string; onChanged: () => Promise<void>; setErr: (s: string | null) => void;
}) {
  const [found, setFound] = useState<ReplicatorFoundRoute[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const linkable = (r: ReplicatorFoundRoute) => !r.byName && !r.path && !r.linkedElsewhere && !r.linkedIngressId;

  async function find() {
    setBusy(true); setErr(null); setNote(null);
    try {
      const f = await api.get<ReplicatorFoundRoute[]>(`/api/replicator/deployments/${deploymentId}/ingress/found`);
      setFound(f);
      setPicked(new Set(f.filter(linkable).map((r) => r.key)));
    } catch (e) { setErr(e instanceof ApiError ? e.message : 'Could not search the routes.'); }
    finally { setBusy(false); }
  }

  async function link() {
    setBusy(true); setErr(null);
    try {
      const r = await api.post<{ linked: string[]; skipped: string[] }>(`/api/replicator/deployments/${deploymentId}/ingress/link`, { keys: [...picked] });
      setNote([r.linked.length ? `Now managed: ${r.linked.join(', ')}.` : '', r.skipped.length ? `Left alone: ${r.skipped.join('; ')}.` : ''].filter(Boolean).join(' ') || 'Nothing to link.');
      await onChanged();
      await find();
    } catch (e) { setErr(e instanceof ApiError ? e.message : 'Could not link the routes.'); }
    finally { setBusy(false); }
  }

  return (
    <div className="rounded-md border border-border/60 p-3 space-y-2 text-sm">
      <div className="flex items-center justify-between gap-3">
        <div>
          <p className="font-medium">Existing routes</p>
          <p className="text-xs text-muted-foreground">Cloudflare tunnel routes or NPM proxy hosts made elsewhere that already point at this deployment.</p>
        </div>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void find()}>
          {busy && !found ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />} Find existing routes
        </Button>
      </div>
      {found && !found.length && <p className="text-xs text-muted-foreground">None found.</p>}
      {found && found.length > 0 && (
        <>
          {found.map((r) => (
            <label key={r.key} className="flex items-start gap-2">
              <input type="checkbox" className="mt-1" disabled={busy || !linkable(r)} checked={picked.has(r.key)}
                onChange={(e) => setPicked((p) => { const n = new Set(p); if (e.target.checked) n.add(r.key); else n.delete(r.key); return n; })} />
              <span>
                <span className="font-medium">{r.hostname}{r.path ?? ''}</span>
                <span className="text-xs text-muted-foreground"> · {r.kind === 'cloudflare' ? `tunnel ${r.tunnelName ?? ''} (${r.instanceName})` : `NPM (${r.instanceName})`} → {r.scheme}://{r.upstreamHost}:{r.port}</span>
                {r.linkedIngressId && <span className="block text-xs text-emerald-400">Already managed here.</span>}
                {r.linkedElsewhere && <span className="block text-xs text-amber-400">A route of {r.linkedElsewhere}.</span>}
                {r.byName && <span className="block text-xs text-amber-400">Points at a container name; App Replicator can only manage routes to the host's address.</span>}
                {r.path && !r.byName && <span className="block text-xs text-muted-foreground">Path rule: left unmanaged.</span>}
              </span>
            </label>
          ))}
          <div className="flex items-center justify-between gap-3">
            <p className="text-xs text-muted-foreground">Managed routes move with the deployment and are removed with it.</p>
            <Button size="sm" disabled={busy || picked.size === 0} onClick={() => void link()}>Manage {picked.size || ''} selected</Button>
          </div>
        </>
      )}
      {note && <p className="text-xs text-muted-foreground">{note}</p>}
    </div>
  );
}

/** ECS ingress: hostnames routed to the deployment's ALB via a Cloudflare DNS record. */
function EcsIngressBody({ deployment, routes, targets, onChanged, setErr }: {
  deployment: ReplicatorDeployment; routes: ReplicatorIngress[]; targets: IngressTarget[];
  onChanged: () => Promise<void>; setErr: (s: string | null) => void;
}) {
  const [instanceId, setInstanceId] = useState(targets[0]?.instanceId ?? '');
  const [hostname, setHostname] = useState('');
  const [busy, setBusy] = useState(false);
  const hasLb = !!deployment.ecs?.albDnsName && !!deployment.ecs?.targetGroupArn;

  async function add() {
    setBusy(true); setErr(null);
    try {
      await api.post(`/api/replicator/deployments/${deployment.id}/ingress`, {
        kind: 'cloudflare', instanceId, service: 'app', hostPort: deployment.ecs?.routedContainerPort ?? 0, hostname,
      });
      setHostname(''); await onChanged();
    } catch (e) { setErr(e instanceof ApiError ? e.message : 'Could not add ingress.'); }
    finally { setBusy(false); }
  }
  async function remove(id: string) {
    setBusy(true); setErr(null);
    try { await api.delete(`/api/replicator/ingress/${id}`); await onChanged(); }
    catch (e) { setErr(e instanceof ApiError ? e.message : 'Could not remove ingress.'); }
    finally { setBusy(false); }
  }

  if (!hasLb) {
    return <p className="text-sm text-amber-400">This deployment has no load balancer — it needs a published port and an ALB security group configured on the AWS connector.</p>;
  }
  if (targets.length === 0) {
    return <p className="text-sm text-amber-400">No Cloudflare connector available to create the DNS record.</p>;
  }

  return (
    <div className="space-y-4">
      <p className="text-xs text-muted-foreground">Routes to the shared ALB <code>{deployment.ecs?.albDnsName}</code> on container port {deployment.ecs?.routedContainerPort ?? '?'}.</p>
      {routes.length > 0 && (
        <div className="divide-y divide-border/60 rounded-md border border-border/50">
          {routes.map((ing) => (
            <div key={ing.id} className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-sm">
              <a href={ing.url} target="_blank" rel="noreferrer" className="font-medium truncate inline-flex items-center gap-1 hover:underline">
                {ing.hostname} <ExternalLink className="h-3 w-3 opacity-60" />
              </a>
              <Button variant="ghost" size="icon" aria-label="Remove route" disabled={busy} onClick={() => remove(ing.id)}>
                <X className="h-4 w-4 text-destructive" />
              </Button>
            </div>
          ))}
        </div>
      )}
      <div className="grid grid-cols-2 gap-2">
        <div>
          <Label>Cloudflare connector</Label>
          <select className={selectCls} value={instanceId} onChange={(e) => setInstanceId(e.target.value)}>
            {targets.map((t) => <option key={t.instanceId} value={t.instanceId}>{t.name}</option>)}
          </select>
        </div>
        <div><Label>Hostname</Label><Input value={hostname} placeholder="app.example.com" onChange={(e) => setHostname(e.target.value)} /></div>
      </div>
      <Button size="sm" onClick={add} disabled={busy || !instanceId || !hostname.trim()}>
        {busy ? 'Adding…' : <><Plus className="h-4 w-4" /> Add hostname</>}
      </Button>
    </div>
  );
}

/** One published port: its existing routes plus an inline "add a route" form. */
function PortIngressRow({ deploymentId, port, routes, targets, onChanged, setErr }: {
  deploymentId: string; port: ReplicatorPort; routes: ReplicatorIngress[];
  targets: IngressTarget[]; onChanged: () => Promise<void>; setErr: (s: string | null) => void;
}) {
  const [adding, setAdding] = useState(routes.length === 0);
  const [instanceId, setInstanceId] = useState(targets[0]?.instanceId ?? '');
  const [hostname, setHostname] = useState('');
  const [tunnelId, setTunnelId] = useState('');
  const [certId, setCertId] = useState(0);
  const [tunnels, setTunnels] = useState<CfTunnelOption[]>([]);
  const [certs, setCerts] = useState<NpmCertOption[]>([]);
  const [busy, setBusy] = useState(false);

  const kind = targets.find((t) => t.instanceId === instanceId)?.kind;

  useEffect(() => {
    setTunnels([]); setCerts([]); setTunnelId(''); setCertId(0);
    if (!instanceId || !kind) return;
    if (kind === 'cloudflare') {
      api.get<CfTunnelOption[]>(`/api/replicator/ingress/tunnels?instanceId=${instanceId}`).then((t) => { setTunnels(t); setTunnelId(t[0]?.id ?? ''); }).catch(() => {});
    } else {
      api.get<NpmCertOption[]>(`/api/replicator/ingress/certs?instanceId=${instanceId}`).then(setCerts).catch(() => {});
    }
  }, [instanceId, kind]);

  async function add() {
    setBusy(true); setErr(null);
    try {
      await api.post(`/api/replicator/deployments/${deploymentId}/ingress`, {
        kind, instanceId, service: port.service, hostPort: port.hostPort, hostname,
        tunnelId: kind === 'cloudflare' ? tunnelId : undefined,
        certificateId: kind === 'npm' ? certId : undefined,
        sslForced: kind === 'npm' && certId > 0,
      });
      setHostname(''); setAdding(false); await onChanged();
    } catch (e) { setErr(e instanceof ApiError ? e.message : 'Could not add ingress.'); }
    finally { setBusy(false); }
  }

  async function remove(id: string) {
    setBusy(true); setErr(null);
    try { await api.delete(`/api/replicator/ingress/${id}`); await onChanged(); }
    catch (e) { setErr(e instanceof ApiError ? e.message : 'Could not remove ingress.'); }
    finally { setBusy(false); }
  }

  const canAdd = !!kind && !!instanceId && !!hostname.trim() && (kind !== 'cloudflare' || !!tunnelId);

  return (
    <div className="rounded-lg border border-border/60 p-3 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm">
          <span className="font-mono text-xs">{port.service} · :{port.hostPort}→{port.containerPort}</span>
          {routes.length > 0
            ? <span className="rounded-full bg-emerald-400/15 text-emerald-400 px-2 py-0.5 text-[0.65rem] font-semibold">{routes.length} route{routes.length === 1 ? '' : 's'}</span>
            : <span className="rounded-full bg-muted/60 text-muted-foreground px-2 py-0.5 text-[0.65rem] font-semibold">not exposed</span>}
        </div>
        {!adding && (
          <Button variant="ghost" size="sm" onClick={() => setAdding(true)}><Plus className="h-3.5 w-3.5" /> Add route</Button>
        )}
      </div>

      {routes.length > 0 && (
        <div className="divide-y divide-border/60 rounded-md border border-border/50">
          {routes.map((ing) => (
            <div key={ing.id} className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-sm">
              <div className="min-w-0">
                <a href={ing.url} target="_blank" rel="noreferrer" className="font-medium truncate inline-flex items-center gap-1 hover:underline">
                  {ing.hostname} <ExternalLink className="h-3 w-3 opacity-60" />
                </a>
                <p className="text-xs text-muted-foreground">{ing.kind === 'cloudflare' ? 'Cloudflare' : 'NPM'} · {ing.instanceName}</p>
              </div>
              <Button variant="ghost" size="icon" aria-label="Remove route" disabled={busy} onClick={() => remove(ing.id)}>
                <X className="h-4 w-4 text-destructive" />
              </Button>
            </div>
          ))}
        </div>
      )}

      {adding && (
        <div className="space-y-2 pt-1">
          <div className="grid grid-cols-2 gap-2">
            <div>
              <Label>Via</Label>
              <select className={selectCls} value={instanceId} onChange={(e) => setInstanceId(e.target.value)}>
                {targets.map((t) => <option key={t.instanceId} value={t.instanceId}>{t.name} ({t.kind === 'cloudflare' ? 'Cloudflare' : 'NPM'})</option>)}
              </select>
            </div>
            <div><Label>Hostname</Label><Input value={hostname} placeholder="app.example.com" onChange={(e) => setHostname(e.target.value)} /></div>
            {kind === 'cloudflare' && (
              <div className="col-span-2">
                <Label>Tunnel</Label>
                <select className={selectCls} value={tunnelId} onChange={(e) => setTunnelId(e.target.value)}>
                  {tunnels.length === 0 && <option value="">No tunnels found</option>}
                  {tunnels.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                </select>
                <p className="text-xs text-muted-foreground mt-1">Adds a proxied CNAME and a public-hostname route to the tunnel.</p>
              </div>
            )}
            {kind === 'npm' && (
              <div className="col-span-2">
                <Label>Certificate</Label>
                <select className={selectCls} value={certId} onChange={(e) => setCertId(Number(e.target.value))}>
                  {certs.length === 0 && <option value={0}>None (HTTP only)</option>}
                  {certs.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </div>
            )}
          </div>
          <div className="flex items-center gap-2">
            <Button size="sm" onClick={add} disabled={busy || !canAdd}>{busy ? 'Adding…' : <><Plus className="h-4 w-4" /> Add route</>}</Button>
            {routes.length > 0 && <Button size="sm" variant="ghost" onClick={() => { setAdding(false); setHostname(''); }}>Cancel</Button>}
          </div>
        </div>
      )}
    </div>
  );
}

/** Human label for a variable's role, in the schema list. */
function roleLabel(v: ReplicatorVariable): string {
  if (v.role === 'host_port') return `port →${v.containerPort ?? '?'}`;
  if (v.role === 'host_ip') return 'bind address';
  return v.role;
}

/**
 * The reviewable variable schema, shared by the register and refresh dialogs.
 *
 * Variables are grouped by where they came from, because the groups behave
 * differently and the operator needs to see which is which: compose tokens carry
 * the port/image structure, env-file entries came from a committed `.env.example`,
 * and hand-added ones exist only in Cerebro — they're what you reach for when the
 * app reads a key the repo never documents. All three are written into the
 * deployment's `.env` the same way.
 */
/** A human label for one reachable fixed port. */
function fixedPortLabel(p: ReplicatorFixedPort): string {
  const range = p.hostPortEnd && p.hostPortEnd !== p.hostPort ? `${p.hostPort}-${p.hostPortEnd}` : String(p.hostPort);
  const proto = p.protocol === 'udp' ? '/udp' : '';
  if (p.mode === 'host_network') return `host:${range}${proto}${p.variable ? ` (via ${p.variable})` : ''}`;
  return `${range}${proto} → ${p.containerPort}`;
}

/**
 * The reachable ports Cerebro found that aren't driven by an adjustable `${VAR}`:
 * literal `ports:` mappings, ranges, and host-network bindings. They're shown so
 * the operator can see what ingress will be able to target — and add one by hand
 * when a repo binds its port in a way Cerebro couldn't read (the escape hatch that
 * keeps any repo from being a dead end).
 */
function FixedPortEditor({ ports, onChange }: {
  ports: ReplicatorFixedPort[]; onChange: (next: ReplicatorFixedPort[]) => void;
}) {
  const [host, setHost] = useState('');
  const [container, setContainer] = useState('');
  const [mode, setMode] = useState<'published' | 'host_network'>('published');

  const hostN = Number(host);
  const contN = Number(container);
  const hostOk = Number.isInteger(hostN) && hostN >= 1 && hostN <= 65535;
  const contOk = Number.isInteger(contN) && contN >= 1 && contN <= 65535;
  const dupe = hostOk && ports.some((p) => p.hostPort === hostN && (p.mode === mode));

  function add() {
    if (!hostOk || !contOk || dupe) return;
    onChange([...ports, {
      service: null,
      containerPort: contN,
      hostPort: hostN,
      hostPortEnd: null,
      mode,
      protocol: 'tcp',
      variable: null,
      adjustable: false,
      source: 'manual',
    }]);
    setHost(''); setContainer('');
  }
  const remove = (idx: number) => onChange(ports.filter((_, i) => i !== idx));

  return (
    <div className="space-y-2">
      <Label className="text-xs text-muted-foreground">Reachable ports</Label>
      <div className="rounded-lg border border-border/60 divide-y divide-border/60">
        {ports.length === 0 && (
          <p className="px-3 py-2 text-xs text-muted-foreground">
            No fixed ports detected. Parameterized ports (if any) are in the variables above; add a port here if this app binds one Cerebro didn't pick up.
          </p>
        )}
        {ports.map((p, i) => (
          <div key={`${p.hostPort}-${p.mode}-${i}`} className="flex items-center justify-between gap-3 px-3 py-1.5 text-sm">
            <div className="min-w-0">
              <span className="font-mono text-xs">{fixedPortLabel(p)}</span>
              <span className="ml-2 text-xs text-muted-foreground">
                {p.mode === 'host_network' ? 'host network' : 'published'}
                {p.adjustable ? ' · adjustable' : ' · fixed'}
                {p.source === 'manual' ? ' · added by hand' : ''}
              </span>
            </div>
            {p.source === 'manual' && (
              <Button type="button" variant="ghost" size="icon" className="h-6 w-6" title="Remove this port"
                aria-label="Remove port" onClick={() => remove(i)}><X className="h-3.5 w-3.5" /></Button>
            )}
          </div>
        ))}
      </div>
      <div className="flex items-end gap-2">
        <div className="w-28">
          <Label className="text-xs">Host port</Label>
          <Input className="mt-1" value={host} placeholder="8080" inputMode="numeric"
            onChange={(e) => setHost(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } }} />
        </div>
        <div className="w-28">
          <Label className="text-xs">Container port</Label>
          <Input className="mt-1" value={container} placeholder="80" inputMode="numeric"
            onChange={(e) => setContainer(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } }} />
        </div>
        <div className="flex-1">
          <Label className="text-xs">Mode</Label>
          <select className={selectCls} value={mode} onChange={(e) => setMode(e.target.value as 'published' | 'host_network')}>
            <option value="published">published</option>
            <option value="host_network">host network</option>
          </select>
        </div>
        <Button type="button" variant="outline" size="sm" className="h-9" onClick={add} disabled={!hostOk || !contOk || dupe}>
          <Plus className="h-4 w-4" /> Add port
        </Button>
      </div>
      {(host || container) && (!hostOk || !contOk) && <p className="text-xs text-destructive">Enter valid port numbers (1–65535).</p>}
      {dupe && <p className="text-xs text-destructive">A {mode} port {host} is already listed.</p>}
    </div>
  );
}

function VariableSchemaEditor({ vars, onChange, added }: {
  vars: ReplicatorVariable[]; onChange: (next: ReplicatorVariable[]) => void; added?: string[];
}) {
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [secret, setSecret] = useState(false);

  const shown = vars.filter((v) => v.role !== 'image_tag' && v.role !== 'container_name');
  const groups: { key: string; label: string; hint?: string; vars: ReplicatorVariable[] }[] = [];
  const push = (key: string, label: string, hint: string | undefined, list: ReplicatorVariable[]) => {
    if (list.length) groups.push({ key, label, hint, vars: list });
  };
  push('compose', 'From the compose file', undefined, shown.filter((v) => (v.source ?? 'compose') === 'compose'));
  for (const file of [...new Set(shown.filter((v) => v.source === 'env_file').map((v) => v.envFile ?? ''))]) {
    push(`env:${file}`, `From ${file || 'an env file'}`, 'Written to the .env Cerebro creates beside the compose file.',
      shown.filter((v) => v.source === 'env_file' && (v.envFile ?? '') === file));
  }
  push('manual', 'Added here', 'Not in the repo — Cerebro writes these into the deployment’s .env.',
    shown.filter((v) => v.source === 'manual'));

  const trimmed = name.trim();
  const nameOk = /^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed);
  const duplicate = nameOk && vars.some((v) => v.name === trimmed);

  const toggleSecret = (target: string) => onChange(vars.map((v) =>
    v.name === target && (v.role === 'plain' || v.role === 'secret')
      ? { ...v, secret: !v.secret, role: !v.secret ? 'secret' : 'plain' } : v));

  const remove = (target: string) => onChange(vars.filter((v) => v.name !== target));

  function add() {
    if (!nameOk || duplicate) return;
    onChange([...vars, {
      name: trimmed,
      // A secret is supplied per deployment, so a shared default would be wrong.
      default: secret || !value ? null : value,
      role: secret ? 'secret' : 'plain',
      service: null,
      containerPort: null,
      required: secret,
      secret,
      source: 'manual',
      envFile: null,
      comment: null,
    }]);
    setName(''); setValue(''); setSecret(false);
  }

  return (
    <div className="space-y-2">
      <div className="rounded-lg border border-border/60 divide-y divide-border/60 max-h-64 overflow-y-auto">
        {groups.length === 0 && (
          <p className="px-3 py-3 text-xs text-muted-foreground">
            No variables detected. Add the ones this app needs below.
          </p>
        )}
        {groups.map((g) => (
          <div key={g.key}>
            <div className="px-3 py-1 bg-muted/30">
              <p className="text-[0.65rem] uppercase tracking-wide text-muted-foreground">{g.label}</p>
              {g.hint && <p className="text-[0.65rem] text-muted-foreground/70">{g.hint}</p>}
            </div>
            <div className="divide-y divide-border/60">
              {g.vars.map((v) => (
                <div key={v.name} className="flex items-start justify-between gap-3 px-3 py-1.5 text-sm">
                  <div className="min-w-0">
                    <span className="font-mono text-xs">{v.name}</span>
                    {added?.includes(v.name) && <span className="ml-2 text-[0.65rem] text-emerald-400">new</span>}
                    <span className="ml-2 text-xs text-muted-foreground">
                      {roleLabel(v)}
                      {v.required ? ' · required' : v.default != null ? ` · default ${v.default === '' ? '“”' : v.default}` : ''}
                    </span>
                    {v.comment && <p className="text-[0.65rem] text-muted-foreground/80 truncate">{v.comment}</p>}
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {(v.role === 'plain' || v.role === 'secret') && (
                      <label className="flex items-center gap-1.5 text-xs cursor-pointer">
                        <input type="checkbox" checked={v.secret} onChange={() => toggleSecret(v.name)} /> secret
                      </label>
                    )}
                    {v.source === 'manual' && (
                      <Button type="button" variant="ghost" size="icon" className="h-6 w-6" title="Remove this variable"
                        aria-label={`Remove ${v.name}`} onClick={() => remove(v.name)}>
                        <X className="h-3.5 w-3.5" />
                      </Button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>

      <div className="flex items-end gap-2">
        <div className="flex-1">
          <Label className="text-xs">Add a variable</Label>
          <Input className="mt-1 font-mono text-xs" value={name} placeholder="EXTRA_SETTING"
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } }} />
        </div>
        <div className="flex-1">
          <Label className="text-xs">Default <span className="text-muted-foreground font-normal">(optional)</span></Label>
          <Input className="mt-1" value={value} disabled={secret}
            placeholder={secret ? 'set per deployment' : 'value'}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } }} />
        </div>
        <label className="flex items-center gap-1.5 text-xs h-9 cursor-pointer">
          <input type="checkbox" checked={secret} onChange={(e) => setSecret(e.target.checked)} /> secret
        </label>
        <Button type="button" variant="outline" size="sm" className="h-9" onClick={add} disabled={!nameOk || duplicate}>
          <Plus className="h-4 w-4" /> Add
        </Button>
      </div>
      {trimmed && !nameOk && <p className="text-xs text-destructive">Use letters, digits and underscores, starting with a letter or underscore.</p>}
      {duplicate && <p className="text-xs text-destructive">{trimmed} is already in the schema.</p>}
    </div>
  );
}

// ── Environment view (what actually gets written) ───────────────────

const ENV_ORIGIN: Record<DeploymentEnvOrigin, { label: string; hint: string }> = {
  managed: { label: 'Managed by Cerebro', hint: 'Image tag, container name and the allocated host port — set per deployment so instances never collide.' },
  compose: { label: 'From the compose file', hint: 'A ${VAR} the compose interpolates.' },
  env_file: { label: 'From the repo’s env file', hint: 'Read out of the committed .env.example (or whatever env_file names).' },
  manual: { label: 'Added to the app schema', hint: 'Not in the repo — added by hand on the app, so every deployment has it.' },
  extra: { label: 'Added to this deployment', hint: 'Extra environment set on this instance alone.' },
};

const ENV_ORDER: DeploymentEnvOrigin[] = ['managed', 'compose', 'env_file', 'manual', 'extra'];

/**
 * The effective `.env` for one deployment — the answer to "what did this instance
 * actually get?", which the deploy form can only imply: managed values are
 * assigned at deploy time, env-file defaults are materialized, and a blank falls
 * back or doesn't depending on where the variable came from.
 *
 * Secrets show as masked with their vault key. The vault's own step-up-gated
 * reveal stays the single audited path to plaintext.
 */
function EnvDialog({ deployment, onClose, setErr }: {
  deployment: ReplicatorDeployment; onClose: () => void; setErr: (s: string | null) => void;
}) {
  const [view, setView] = useState<DeploymentEnvView | null>(null);
  const [loading, setLoading] = useState(true);
  const [drift, setDrift] = useState<DeploymentEnvDrift | null>(null);
  const [checking, setChecking] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let alive = true;
    setErr(null);
    api.get<DeploymentEnvView>(`/api/replicator/deployments/${deployment.id}/env`)
      .then((v) => { if (alive) setView(v); })
      .catch((e) => { if (alive) setErr(e instanceof ApiError ? e.message : 'Could not read the environment.'); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [deployment.id, setErr]);

  async function check() {
    setChecking(true); setErr(null);
    try { setDrift(await api.get<DeploymentEnvDrift>(`/api/replicator/deployments/${deployment.id}/env/drift`)); }
    catch (e) { setErr(e instanceof ApiError ? e.message : 'Could not compare with the host.'); }
    finally { setChecking(false); }
  }

  /** The file as text, secrets masked — safe to paste into a ticket or a diff. */
  function copy() {
    if (!view) return;
    const text = view.entries.map((e) => `${e.name}=${e.secret ? '<secret in vault>' : e.value ?? ''}`).join('\n');
    navigator.clipboard?.writeText(text + '\n').then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }).catch(() => setErr('Could not copy to the clipboard.'));
  }

  const groups = ENV_ORDER
    .map((origin) => ({ origin, entries: (view?.entries ?? []).filter((e) => e.origin === origin) }))
    .filter((g) => g.entries.length > 0);

  return (
    <Dialog open onClose={onClose} size="lg" title={`Environment · ${deployment.project}`}
      description="Every variable this deployment receives, and where each one came from."
      footer={
        <>
          <Button variant="outline" onClick={onClose}>Close</Button>
          <Button variant="outline" onClick={copy} disabled={!view}>
            {copied ? 'Copied' : 'Copy (secrets masked)'}
          </Button>
          {view?.targetKind !== 'ecs' && (
            <Button onClick={check} disabled={checking || !view}>
              {checking ? 'Reading host…' : 'Compare with host'}
            </Button>
          )}
        </>
      }>
      {loading ? (
        <p className="text-muted-foreground flex items-center gap-2 py-6"><Loader2 className="h-4 w-4 animate-spin" /> Resolving…</p>
      ) : view ? (
        <div className="space-y-3">
          <p className="text-xs text-muted-foreground">
            {view.path ? <>Written to <code>{view.path}</code>. </> : null}{view.note}
          </p>

          {drift && (
            <div className={`rounded-lg border p-3 space-y-1 ${drift.available && !drift.onlyOnHost.length && !drift.missingOnHost.length && !drift.differing.length ? 'border-emerald-400/40' : 'border-amber-400/40'}`}>
              <p className={`text-sm ${drift.available ? '' : 'text-muted-foreground'}`}>{drift.message}</p>
              {drift.differing.length > 0 && (
                <p className="text-xs"><span className="text-amber-400 font-medium">Different on the host:</span>{' '}
                  <span className="font-mono">{drift.differing.join(', ')}</span></p>
              )}
              {drift.onlyOnHost.length > 0 && (
                <p className="text-xs"><span className="text-amber-400 font-medium">Only on the host:</span>{' '}
                  <span className="font-mono">{drift.onlyOnHost.join(', ')}</span></p>
              )}
              {drift.missingOnHost.length > 0 && (
                <p className="text-xs"><span className="text-amber-400 font-medium">Missing on the host:</span>{' '}
                  <span className="font-mono">{drift.missingOnHost.join(', ')}</span></p>
              )}
              {drift.available && <p className="text-[0.65rem] text-muted-foreground">Key names only — host values are never read back.</p>}
            </div>
          )}

          <div className="rounded-lg border border-border/60 divide-y divide-border/60 max-h-80 overflow-y-auto">
            {groups.map((g) => (
              <div key={g.origin}>
                <div className="px-3 py-1 bg-muted/30">
                  <p className="text-[0.65rem] uppercase tracking-wide text-muted-foreground flex items-center gap-1.5">
                    {g.origin === 'managed' && <Lock className="h-3 w-3" />}
                    {ENV_ORIGIN[g.origin].label}
                  </p>
                  <p className="text-[0.65rem] text-muted-foreground/70">{ENV_ORIGIN[g.origin].hint}</p>
                </div>
                <div className="divide-y divide-border/60">
                  {g.entries.map((e) => (
                    <div key={e.name} className="px-3 py-1.5">
                      <p className="font-mono text-xs break-all">
                        <span className="text-foreground">{e.name}</span>
                        <span className="text-muted-foreground">=</span>
                        {e.secret
                          ? <span className="text-amber-400" title={e.vaultKey ? `Vault key: ${e.vaultKey}` : undefined}>••••••••</span>
                          : <span className="text-muted-foreground">{e.value || <em className="not-italic opacity-60">(empty)</em>}</span>}
                      </p>
                      {e.secret && e.vaultKey && (
                        <p className="text-[0.65rem] text-muted-foreground/80 break-all">
                          In the vault as <span className="font-mono">{e.vaultKey}</span> — reveal it there.
                        </p>
                      )}
                      {e.envFile && <p className="text-[0.65rem] text-muted-foreground/70">{e.envFile}</p>}
                      {e.comment && <p className="text-[0.65rem] text-muted-foreground/80">{e.comment}</p>}
                    </div>
                  ))}
                </div>
              </div>
            ))}
            {groups.length === 0 && <p className="px-3 py-3 text-xs text-muted-foreground">This deployment receives no variables.</p>}
          </div>
        </div>
      ) : (
        <p className="text-sm text-destructive py-6">Could not resolve the environment.</p>
      )}
    </Dialog>
  );
}

// ── Env extras (per-deployment additions) ───────────────────────────
//
// The app schema covers what the repo declares. These are the keys it doesn't:
// something the app reads that neither the compose nor any committed env file
// mentions, or a value that differs per instance rather than per app. They're
// written into the deployment's `.env` alongside everything else.

/** A row in the extras grid. `stored` marks a secret already held in the vault. */
interface ExtraRow { id: number; name: string; value: string; secret: boolean; stored: boolean }

let extraRowSeq = 0;
const nextExtraRowId = () => ++extraRowSeq;

/**
 * Same secret-name heuristic the server applies to compose and env-file variables,
 * inlined because @cerebro/shared is consumed here as types only (its CommonJS
 * barrel doesn't expose a runtime value through `export *`).
 */
const EXTRA_SECRET_RE = /(secret|password|passwd|token|api[_-]?key|apikey|private[_-]?key|credential)/i;

/** Rebuild the grid from a deployment's stored extras (secret values stay hidden). */
function extraRowsFrom(extraEnv: Record<string, string>, extraSecretVars: string[]): ExtraRow[] {
  return [
    ...Object.entries(extraEnv ?? {}).map(([name, value]) => ({ id: nextExtraRowId(), name, value, secret: false, stored: false })),
    ...(extraSecretVars ?? []).map((name) => ({ id: nextExtraRowId(), name, value: '', secret: true, stored: true })),
  ];
}

/** Grid rows → the wire shape, dropping rows the operator left unnamed. */
function extraEntriesOf(rows: ExtraRow[]) {
  return rows.filter((r) => r.name.trim()).map((r) => ({ name: r.name.trim(), value: r.value, secret: r.secret }));
}

/** Pull `KEY=value` lines out of pasted `.env` text (quotes and `export` handled). */
function parseEnvPaste(text: string): { name: string; value: string }[] {
  const out: { name: string; value: string }[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"') && v.length > 1) || (v.startsWith("'") && v.endsWith("'") && v.length > 1)) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '').trim();
    out.push({ name: m[1], value: v });
  }
  return out;
}

function ExtraEnvEditor({ rows, onChange, schemaNames, allowKeepBlank }: {
  rows: ExtraRow[]; onChange: (next: ExtraRow[]) => void;
  /** Names already in the app's schema — an extra may not shadow one. */
  schemaNames: Set<string>;
  /** Edit mode: a blank secret keeps the stored value instead of being incomplete. */
  allowKeepBlank?: boolean;
}) {
  const [open, setOpen] = useState(rows.length > 0);
  const [pasting, setPasting] = useState(false);
  const [paste, setPaste] = useState('');

  const patch = (id: number, next: Partial<ExtraRow>) => onChange(rows.map((r) => (r.id === id ? { ...r, ...next } : r)));
  const add = () => onChange([...rows, { id: nextExtraRowId(), name: '', value: '', secret: false, stored: false }]);
  const remove = (id: number) => onChange(rows.filter((r) => r.id !== id));

  function applyPaste() {
    const parsed = parseEnvPaste(paste);
    if (!parsed.length) { setPasting(false); setPaste(''); return; }
    const next = [...rows];
    for (const { name, value } of parsed) {
      const existing = next.find((r) => r.name.trim() === name);
      if (existing) { existing.value = value; continue; }
      // A pasted credential starts flagged secret; the operator can untick it.
      const secret = EXTRA_SECRET_RE.test(name);
      next.push({ id: nextExtraRowId(), name, value, secret, stored: false });
    }
    onChange(next);
    setPaste(''); setPasting(false);
  }

  const problem = (r: ExtraRow): string | null => {
    const name = r.name.trim();
    if (!name) return null;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return 'Letters, digits and underscores only, starting with a letter or underscore.';
    if (schemaNames.has(name)) return `${name} is one of this app's variables — set it in the form above.`;
    if (rows.filter((o) => o.name.trim() === name).length > 1) return `${name} is listed twice.`;
    if (r.secret && !r.value && !(allowKeepBlank && r.stored)) return 'Give this secret a value.';
    return null;
  };

  const named = rows.filter((r) => r.name.trim()).length;

  return (
    <div className="rounded-lg border border-border/60">
      <button type="button" className="w-full flex items-center justify-between px-3 py-2 text-sm"
        onClick={() => setOpen((o) => !o)}>
        <span className="flex items-center gap-2">
          <FileCog className="h-4 w-4 text-muted-foreground" />
          Additional environment
          {named > 0 && <span className="text-xs text-muted-foreground">{named} entr{named === 1 ? 'y' : 'ies'}</span>}
        </span>
        <span className="text-xs text-muted-foreground">{open ? 'Hide' : 'Show'}</span>
      </button>

      {open && (
        <div className="px-3 pb-3 space-y-2">
          <p className="text-xs text-muted-foreground">
            Keys this app needs that aren’t in its schema. Written into this deployment’s <code>.env</code>;
            secrets go to the vault and are removed with the deployment.
          </p>

          {rows.map((r) => {
            const err = problem(r);
            return (
              <div key={r.id} className="space-y-1">
                <div className="flex items-center gap-2">
                  <Input className="flex-1 font-mono text-xs" value={r.name} placeholder="EXTRA_SETTING"
                    onChange={(e) => patch(r.id, { name: e.target.value })} />
                  <Input className="flex-1" type={r.secret ? 'password' : 'text'} value={r.value}
                    placeholder={r.secret && r.stored && allowKeepBlank ? 'leave blank to keep current secret' : 'value'}
                    onChange={(e) => patch(r.id, { value: e.target.value })} />
                  {r.secret && (
                    <Button type="button" variant="outline" size="icon" aria-label="Generate" title="Generate a random value"
                      onClick={() => patch(r.id, { value: randomSecret() })}><Wand2 className="h-4 w-4" /></Button>
                  )}
                  <label className="flex items-center gap-1.5 text-xs cursor-pointer shrink-0">
                    <input type="checkbox" checked={r.secret} onChange={(e) => patch(r.id, { secret: e.target.checked })} /> secret
                  </label>
                  <Button type="button" variant="ghost" size="icon" className="h-7 w-7 shrink-0"
                    aria-label="Remove entry" title="Remove this entry" onClick={() => remove(r.id)}>
                    <X className="h-3.5 w-3.5" />
                  </Button>
                </div>
                {err && <p className="text-xs text-destructive">{err}</p>}
              </div>
            );
          })}

          {pasting ? (
            <div className="space-y-2">
              <textarea
                className="w-full h-28 rounded-md border border-input bg-background/60 p-2 font-mono text-xs"
                value={paste} autoFocus placeholder={'PASTE=an .env here\nAPI_TOKEN=…'}
                onChange={(e) => setPaste(e.target.value)} />
              <div className="flex items-center gap-2">
                <Button type="button" size="sm" onClick={applyPaste} disabled={!paste.trim()}>Add these</Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => { setPasting(false); setPaste(''); }}>Cancel</Button>
                <span className="text-xs text-muted-foreground">Credential-looking names arrive flagged secret.</span>
              </div>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <Button type="button" size="sm" variant="outline" onClick={add}><Plus className="h-4 w-4" /> Add entry</Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setPasting(true)}>Paste .env</Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ── Volume mounts (per-deployment additions) ────────────────────────
//
// The repo's compose is the shared app manifest, so it can't carry host-specific
// paths — a NAS share, a local data dir — and those differ per instance anyway.
// These mounts are layered on via a generated compose override at deploy time; the
// repo's own compose is never edited. Docker target only.

/** A row in the mounts grid. */
interface MountRow { id: number; service: string; type: 'bind' | 'volume'; source: string; target: string; readOnly: boolean }

let mountRowSeq = 0;
const nextMountRowId = () => ++mountRowSeq;

/** Rebuild the grid from a deployment's stored mounts. */
function mountRowsFrom(mounts: ReplicatorMount[] | undefined): MountRow[] {
  return (mounts ?? []).map((m) => ({ id: nextMountRowId(), service: m.service, type: m.type, source: m.source, target: m.target, readOnly: m.readOnly }));
}

/** Grid rows → the wire shape, dropping rows the operator left blank. */
function mountEntriesOf(rows: MountRow[]): ReplicatorMount[] {
  return rows
    .filter((r) => r.source.trim() && r.target.trim())
    .map((r) => ({ service: r.service.trim(), type: r.type, source: r.source.trim(), target: r.target.trim(), readOnly: r.readOnly }));
}

function MountsEditor({ rows, onChange, services }: {
  rows: MountRow[]; onChange: (next: MountRow[]) => void;
  /** Known compose service names, offered as suggestions for the service field. */
  services: string[];
}) {
  const [open, setOpen] = useState(rows.length > 0);
  const listId = 'mount-services';

  const patch = (id: number, next: Partial<MountRow>) => onChange(rows.map((r) => (r.id === id ? { ...r, ...next } : r)));
  const add = () => onChange([...rows, { id: nextMountRowId(), service: services[0] ?? '', type: 'bind', source: '', target: '', readOnly: false }]);
  const remove = (id: number) => onChange(rows.filter((r) => r.id !== id));

  const problem = (r: MountRow): string | null => {
    const source = r.source.trim();
    const target = r.target.trim();
    if (!source && !target) return null; // an untouched blank row is dropped, not an error
    if (!r.service.trim()) return 'Pick a service.';
    if (!source) return r.type === 'bind' ? 'The host path is required.' : 'The volume name is required.';
    if (!target) return 'The container path is required.';
    if (!target.startsWith('/')) return 'The container path must be absolute (start with /).';
    if (r.type === 'bind' && !source.startsWith('/')) return 'The host path must be absolute (start with /).';
    if (rows.filter((o) => o.service.trim() === r.service.trim() && o.target.trim() === target).length > 1) return `${r.service.trim()} already has a mount at ${target}.`;
    return null;
  };

  const named = rows.filter((r) => r.source.trim() || r.target.trim()).length;

  return (
    <div className="rounded-lg border border-border/60">
      <datalist id={listId}>{services.map((s) => <option key={s} value={s} />)}</datalist>
      <button type="button" className="w-full flex items-center justify-between px-3 py-2 text-sm"
        onClick={() => setOpen((o) => !o)}>
        <span className="flex items-center gap-2">
          <HardDrive className="h-4 w-4 text-muted-foreground" />
          Volumes &amp; mounts
          {named > 0 && <span className="text-xs text-muted-foreground">{named} mount{named === 1 ? '' : 's'}</span>}
        </span>
        <span className="text-xs text-muted-foreground">{open ? 'Hide' : 'Show'}</span>
      </button>

      {open && (
        <div className="px-3 pb-3 space-y-2">
          <p className="text-xs text-muted-foreground">
            Mount a host path (e.g. a NAS share already mounted on the Docker host) or a Docker named volume into a
            container. Layered on at deploy via a compose override — the repo’s own compose is untouched. A bind’s host
            path must already exist on the host.
          </p>

          {rows.map((r) => {
            const err = problem(r);
            return (
              <div key={r.id} className="space-y-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <select className="h-9 rounded-md border border-input bg-background/60 px-2 text-xs"
                    value={r.type} onChange={(e) => patch(r.id, { type: e.target.value as 'bind' | 'volume' })}>
                    <option value="bind">bind</option>
                    <option value="volume">volume</option>
                  </select>
                  <Input className="w-28 font-mono text-xs" value={r.service} placeholder="service" list={listId}
                    onChange={(e) => patch(r.id, { service: e.target.value })} />
                  <Input className="flex-1 min-w-[9rem] font-mono text-xs" value={r.source}
                    placeholder={r.type === 'bind' ? '/mnt/nas/share' : 'volume-name'}
                    onChange={(e) => patch(r.id, { source: e.target.value })} />
                  <span className="text-muted-foreground text-xs">→</span>
                  <Input className="flex-1 min-w-[9rem] font-mono text-xs" value={r.target} placeholder="/data"
                    onChange={(e) => patch(r.id, { target: e.target.value })} />
                  <label className="flex items-center gap-1.5 text-xs cursor-pointer shrink-0">
                    <input type="checkbox" checked={r.readOnly} onChange={(e) => patch(r.id, { readOnly: e.target.checked })} /> ro
                  </label>
                  <Button type="button" variant="ghost" size="icon" className="h-7 w-7 shrink-0"
                    aria-label="Remove mount" title="Remove this mount" onClick={() => remove(r.id)}>
                    <X className="h-3.5 w-3.5" />
                  </Button>
                </div>
                {err && <p className="text-xs text-destructive">{err}</p>}
              </div>
            );
          })}

          <Button type="button" size="sm" variant="outline" onClick={add}><Plus className="h-4 w-4" /> Add mount</Button>
        </div>
      )}
    </div>
  );
}

/** Every host port a (possibly ranged) mapping starting at `start` binds. */
function spanFrom(start: number, p: ReplicatorFixedPort): number[] {
  const width = p.hostPortEnd && p.hostPortEnd > p.hostPort ? p.hostPortEnd - p.hostPort : 0;
  return Array.from({ length: width + 1 }, (_, i) => start + i);
}

/** First start port at/above the compose's own whose whole span is free (and not already taken in this form). */
function freeStartFor(p: ReplicatorFixedPort, used: Set<number>): number {
  let start = p.hostPort;
  while (start < 65535 && spanFrom(start, p).some((n) => used.has(n))) start++;
  return start;
}

/**
 * Seed host ports for the compose's hardcoded mappings: keep the compose's own
 * port when it's free on the host, else the next free one. `initial` (redeploy)
 * wins over both.
 */
function seedFixedMoves(fixed: ReplicatorFixedPort[], usedPorts: number[], initial: Record<string, number> = {}): Record<string, number> {
  const used = new Set(usedPorts);
  const out: Record<string, number> = {};
  for (const p of fixed.filter(isMovableFixedPort)) {
    const k = fixedPortKey(p);
    const start = initial[k] ?? freeStartFor(p, used);
    out[k] = start;
    for (const n of spanFrom(start, p)) used.add(n);
  }
  return out;
}

/**
 * The compose's hardcoded port mappings, each with a host port this deployment
 * can change. Cerebro rewrites only the moved mapping in this deployment's copy
 * of the compose — the app (and its repo) stay as they are.
 */
function FixedPortsEditor({ fixed, moves, onChange, usedPorts, hostIp, movable }: {
  fixed: ReplicatorFixedPort[]; moves: Record<string, number>; onChange: (m: Record<string, number>) => void;
  usedPorts: number[] | null; hostIp?: string; movable: boolean;
}) {
  if (!fixed.length) return null;
  const used = new Set(usedPorts ?? []);
  // Ports this form already assigns elsewhere also count as taken for each row.
  const startOf = (p: ReplicatorFixedPort) => moves[fixedPortKey(p)] ?? p.hostPort;
  return (
    <div className="rounded-lg border border-border/60 px-3 py-2 space-y-1.5">
      <p className="text-[0.65rem] uppercase tracking-wide text-muted-foreground">Ports set in the compose</p>
      {fixed.map((p) => {
        const k = fixedPortKey(p);
        const canMove = movable && isMovableFixedPort(p);
        if (!canMove) {
          return <p key={k + p.mode} className="text-xs text-muted-foreground font-mono">{fixedPortLabel(p)}</p>;
        }
        const start = startOf(p);
        const span = Number.isFinite(start) && start > 0 ? spanFrom(start, p) : [];
        const others = new Set(fixed.filter((o) => o !== p && isMovableFixedPort(o) && (o.protocol ?? 'tcp') === (p.protocol ?? 'tcp')).flatMap((o) => spanFrom(startOf(o), o)));
        const busy = span.filter((n) => used.has(n));
        const dup = span.filter((n) => others.has(n));
        const moved = start !== p.hostPort;
        const width = p.hostPortEnd && p.hostPortEnd > p.hostPort ? p.hostPortEnd - p.hostPort : 0;
        const proto = p.protocol === 'udp' ? '/udp' : '';
        return (
          <div key={k}>
            <div className="flex items-center gap-2 text-xs">
              <span className="font-mono text-muted-foreground min-w-0 truncate">
                {p.service ?? 'app'} · compose {p.hostPort}{width ? `-${p.hostPortEnd}` : ''}{proto} → {p.containerPort}
              </span>
              <span className="ml-auto text-muted-foreground">host port</span>
              <Input type="number" className="h-7 w-24 text-xs" value={Number.isFinite(start) ? String(start) : ''}
                onChange={(e) => onChange({ ...moves, [k]: Number(e.target.value) })} />
              {width > 0 && <span className="text-muted-foreground">–{start + width}</span>}
            </div>
            {busy.length > 0 ? (
              <p className="text-xs text-destructive mt-0.5">
                ⚠ {busy.join(', ')} already in use{hostIp ? ` on ${hostIp}` : ''}. Pick a free host port.
                {usedPorts && (
                  <button type="button" className="ml-1 underline" onClick={() => {
                    const taken = new Set([...used, ...others]);
                    onChange({ ...moves, [k]: freeStartFor({ ...p }, taken) });
                  }}>Use next free</button>
                )}
              </p>
            ) : dup.length > 0 ? (
              <p className="text-xs text-destructive mt-0.5">⚠ {dup.join(', ')} is also used by another port of this app.</p>
            ) : moved ? (
              <p className="text-xs text-amber-400 mt-0.5">
                Moved from {p.hostPort} for this deployment — Cerebro rewrites just this mapping in its copy of the compose.
              </p>
            ) : null}
          </div>
        );
      })}
      <p className="text-[0.65rem] text-muted-foreground/70">Ingress can target these after deploy.</p>
    </div>
  );
}

function VarField({ v, value, usedPorts, onChange, placeholder, hideRequired }: {
  v: ReplicatorVariable; value: string; usedPorts: number[]; onChange: (val: string) => void;
  placeholder?: string; hideRequired?: boolean;
}) {
  const conflict = v.role === 'host_port' && value && usedPorts.includes(Number(value));
  return (
    <div>
      <Label className="flex items-center gap-2">
        <span className="font-mono text-xs">{v.name}</span>
        {v.role === 'host_port' && <span className="text-xs text-muted-foreground">→ {v.containerPort}</span>}
        {v.role === 'host_ip' && <span className="text-xs text-muted-foreground">bind address</span>}
        {v.secret && <KeyRound className="h-3 w-3 text-amber-400" />}
        {v.required && !hideRequired && <span className="text-xs text-destructive">required</span>}
      </Label>
      <div className="flex items-center gap-2 mt-1">
        <Input
          type={v.role === 'host_port' ? 'number' : v.secret ? 'password' : 'text'}
          value={value}
          placeholder={placeholder ?? (v.secret && !v.required ? 'leave blank to keep repo default' : v.default ?? '')}
          onChange={(e) => onChange(e.target.value)}
        />
        {v.secret && (
          <Button type="button" variant="outline" size="icon" aria-label="Generate" title="Generate a random value"
            onClick={() => onChange(randomSecret())}><Wand2 className="h-4 w-4" /></Button>
        )}
      </div>
      {v.comment && <p className="text-xs text-muted-foreground mt-0.5">{v.comment}</p>}
      {conflict && <p className="text-xs text-destructive mt-0.5">Port {value} is already in use on this host.</p>}
    </div>
  );
}

// ── Import from Portainer (docs/portainer-import.md) ────────────────

/** Which Portainer stack to adopt, and the app registered from it. */
interface AdoptTarget { instanceId: string; stackId: number; stackName: string; appId?: string }

type AdoptBadge = 'queued' | 'running' | 'done' | 'rolled-back' | 'failed' | 'skipped';
const ADOPT_STATUS: Record<AdoptBadge, { label: string; cls: string }> = {
  queued: { label: 'Queued', cls: 'bg-muted text-muted-foreground' },
  running: { label: 'Running', cls: 'bg-amber-500/15 text-amber-400' },
  done: { label: 'Adopted', cls: 'bg-emerald-500/15 text-emerald-400' },
  'rolled-back': { label: 'Rolled back', cls: 'bg-sky-500/15 text-sky-400' },
  failed: { label: 'Failed', cls: 'bg-destructive/15 text-destructive' },
  skipped: { label: 'Skipped', cls: 'bg-muted text-muted-foreground' },
};
function adoptBadge(r: PortainerAdoptRun): AdoptBadge {
  if (r.status === 'queued') return 'queued';
  if (r.status === 'running') return 'running';
  if (r.step === 'done') return 'done';
  if (r.step === 'rolled-back') return 'rolled-back';
  if (r.step === 'skipped') return 'skipped';
  return 'failed';
}

/** The steps of a run, in order, as the progress list shows them. */
const ADOPT_STEPS: Record<'in-place' | 'move', { id: PortainerAdoptStep; label: string }[]> = {
  'in-place': [
    { id: 'backing-up', label: 'Safety backup' },
    { id: 'copying', label: "Copy data out of Portainer's folder" },
    { id: 'removing', label: 'Delete the stack in Portainer' },
    { id: 'checking-volumes', label: 'Check the named volumes are still there' },
    { id: 'deploying', label: 'Deploy with App Replicator' },
    { id: 'verifying', label: 'Health check' },
  ],
  move: [
    { id: 'stopping', label: 'Stop it on the old host' },
    { id: 'backing-up', label: 'Back up its data' },
    { id: 'restoring', label: 'Restore the data on the new host' },
    { id: 'deploying', label: 'Deploy with App Replicator' },
    { id: 'verifying', label: 'Health check' },
    { id: 'removing', label: 'Delete the stack in Portainer' },
  ],
};

function CheckList({ checks }: { checks: PortainerAdoptPlan['checks'] }) {
  return (
    <ul className="space-y-1">
      {checks.map((c) => (
        <li key={c.id} className="flex items-start gap-2">
          {c.status === 'ok' ? <CheckCircle2 className="h-4 w-4 mt-0.5 shrink-0 text-emerald-400" />
            : c.status === 'warn' ? <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0 text-amber-400" />
              : <XCircle className="h-4 w-4 mt-0.5 shrink-0 text-destructive" />}
          <span><span className="font-medium">{c.label}</span>{c.detail ? <span className="text-muted-foreground"> · {c.detail}</span> : null}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * Adopt one stack: pick in place or another host, show the checks and what will
 * happen, take the typed stack name, then follow the run.
 */
function PortainerAdoptDialog({ target, onClose, onChanged }: {
  target: AdoptTarget;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [plan, setPlan] = useState<PortainerAdoptPlan | null>(null);
  const [repoTargetId, setRepoTargetId] = useState('');
  const [dest, setDest] = useState('');
  const [copyBinds, setCopyBinds] = useState(false);
  const [unmanaged, setUnmanaged] = useState<string[]>([]);
  const [confirm, setConfirm] = useState('');
  const [run, setRun] = useState<PortainerAdoptRun | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function loadPlan(o: { repo?: string; dest?: string; copyBinds?: boolean; unmanaged?: string[] } = {}) {
    setErr(null); setBusy(true);
    try {
      const p = await api.post<PortainerAdoptPlan>('/api/replicator/adopt/plan', {
        instanceId: target.instanceId, stackId: target.stackId, appId: target.appId,
        repoTargetId: (o.repo ?? repoTargetId) || undefined,
        destInstanceId: (o.dest ?? dest) || undefined,
        copyBinds: o.copyBinds ?? copyBinds,
        unmanagedRoutes: o.unmanaged ?? unmanaged,
      });
      setPlan(p); setRepoTargetId(p.repoTargetId ?? '');
    } catch (e) { setErr(e instanceof ApiError ? e.message : 'Could not check the stack.'); }
    finally { setBusy(false); }
  }
  useEffect(() => { void loadPlan(); }, []);

  // Follow a running adopt.
  useEffect(() => {
    if (!run || run.status !== 'running') return;
    const t = setInterval(() => {
      void api.get<PortainerAdoptRun>(`/api/replicator/adopt/runs/${run.id}`).then((r) => {
        setRun(r);
        if (r.status !== 'running') onChanged();
      }).catch(() => undefined);
    }, 2000);
    return () => clearInterval(t);
  }, [run?.id, run?.status]);

  async function start() {
    if (!plan) return;
    setBusy(true); setErr(null);
    try {
      setRun(await api.post<PortainerAdoptRun>('/api/replicator/adopt/start', {
        instanceId: target.instanceId, stackId: target.stackId, appId: plan.appId, repoTargetId: repoTargetId || undefined, confirm,
        destInstanceId: dest || undefined, copyBinds, unmanagedRoutes: unmanaged,
      }));
    } catch (e) { setErr(e instanceof ApiError ? e.message : 'Could not start.'); }
    finally { setBusy(false); }
  }

  async function putBack() {
    if (!run) return;
    setBusy(true); setErr(null);
    try { setRun(await api.post<PortainerAdoptRun>(`/api/replicator/adopt/runs/${run.id}/put-back`, {})); onChanged(); }
    catch (e) { setErr(e instanceof ApiError ? e.message : 'Put back failed.'); }
    finally { setBusy(false); }
  }

  const running = run?.status === 'running';
  const mode = run?.mode ?? plan?.mode ?? 'in-place';
  const move = mode === 'move';

  return (
    <Dialog open onClose={running ? () => undefined : onClose} size="lg"
      title={`${move ? 'Move' : 'Adopt'} ${target.stackName}${move ? '' : ' in place'}`}
      description={move
        ? 'Cerebro moves this stack from Portainer to App Replicator on another host, with its data and the same project name and ports. Portainer no longer manages it afterwards.'
        : 'Cerebro takes over this running stack from Portainer: same host, same project name, so the same volumes and ports. Portainer no longer manages it afterwards.'}
      footer={
        <>
          <Button variant="outline" onClick={onClose} disabled={running}>{run && !running ? 'Close' : 'Cancel'}</Button>
          {run?.canPutBack && <Button variant="outline" onClick={putBack} disabled={busy}><Undo2 className="h-4 w-4" /> {run.mode === 'move' ? 'Start the old stack again' : 'Put back in Portainer'}</Button>}
          {!run && (
            <Button variant="destructive" onClick={start} disabled={busy || !plan?.canStart || confirm.trim() !== target.stackName}>
              {busy ? 'Working…' : move ? 'Move now' : 'Adopt now'}
            </Button>
          )}
        </>
      }>
      <div className="space-y-4 text-sm">
        {err && <p className="text-destructive">{err}</p>}
        {!plan && !err && <p className="text-muted-foreground flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> Checking the stack…</p>}

        {plan && !run && (
          <>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label>Run it on</Label>
                <select className={selectCls} value={dest} disabled={busy}
                  onChange={(e) => { setDest(e.target.value); void loadPlan({ dest: e.target.value }); }}>
                  <option value="">{plan.source ? `${plan.source.name} (same host, in place)` : 'Same host'}</option>
                  {plan.hosts.map((h) => <option key={h.instanceId} value={h.instanceId}>{h.name} (move)</option>)}
                </select>
              </div>
              {!plan.hasBackupPolicy && plan.repoTargets.length > 1 && (
                <div>
                  <Label>{move ? 'Backup goes through' : 'Safety backup goes to'}</Label>
                  <select className={selectCls} value={repoTargetId} disabled={busy} onChange={(e) => { setRepoTargetId(e.target.value); void loadPlan({ repo: e.target.value }); }}>
                    {plan.repoTargets.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                  </select>
                </div>
              )}
            </div>
            {move && plan.otherBinds.length > 0 && (
              <label className="flex items-start gap-2">
                <input type="checkbox" className="mt-1" checked={copyBinds} disabled={busy}
                  onChange={(e) => { setCopyBinds(e.target.checked); void loadPlan({ copyBinds: e.target.checked }); }} />
                <span>Copy bind folders to the same paths on the new host <span className="text-muted-foreground">({plan.otherBinds.join(', ')}). Leave off for folders the new host already has, like a NAS share.</span></span>
              </label>
            )}

            <CheckList checks={plan.checks} />

            {plan.routes.length > 0 && (
              <div className="rounded-md border border-border/60 p-3 space-y-1.5">
                <p className="font-medium">Routes to this stack</p>
                <p className="text-xs text-muted-foreground">
                  Found in your Cloudflare tunnels and Nginx Proxy Manager.{move ? ' Each is pointed at the new host once it\'s healthy.' : ''} Ticked ones become
                  the deployment's own routes, so removing the deployment later removes them too.
                </p>
                {plan.routes.map((r) => {
                  const fixed = r.byName || !!r.path || !!r.linkedElsewhere;
                  const managed = !fixed && !unmanaged.includes(r.key);
                  return (
                    <label key={r.key} className="flex items-start gap-2">
                      <input type="checkbox" className="mt-1" checked={managed} disabled={busy || fixed}
                        onChange={(e) => {
                          const next = e.target.checked ? unmanaged.filter((k) => k !== r.key) : [...unmanaged, r.key];
                          setUnmanaged(next); void loadPlan({ unmanaged: next });
                        }} />
                      <span>
                        <span className="font-medium">{r.hostname}{r.path ?? ''}</span>
                        <span className="text-xs text-muted-foreground">
                          {' '}· {r.kind === 'cloudflare' ? `tunnel ${r.tunnelName ?? ''} (${r.instanceName})` : `NPM (${r.instanceName})`} → {r.scheme}://{r.upstreamHost}:{r.port}
                        </span>
                        {r.byName && <span className="block text-xs text-amber-400">Points at a container name{move ? ", so it won't follow the move. Change it to the new host's address afterwards." : '.'}</span>}
                        {r.path && !r.byName && <span className="block text-xs text-muted-foreground">Path rule: {move ? 're-pointed, but ' : ''}left unmanaged.</span>}
                        {r.linkedElsewhere && <span className="block text-xs text-amber-400">Already a route of {r.linkedElsewhere}; left alone.</span>}
                      </span>
                    </label>
                  );
                })}
              </div>
            )}

            <div className="rounded-md border border-border/60 p-3 space-y-1.5">
              <p className="font-medium">What happens</p>
              {move ? (
                <ol className="list-decimal pl-5 space-y-1 text-muted-foreground">
                  <li>Stop it on {plan.source?.name ?? 'the old host'} so its data holds still. <span className="text-amber-400">The app is down from here until it's up on {plan.target?.name}.</span></li>
                  <li>Back it up{plan.volumes.length ? ` (${plan.volumes.length} volume${plan.volumes.length > 1 ? 's' : ''}${plan.portainerFolder ? ', its folder in Portainer' : ''}${plan.copyBinds ? ', its bind folders' : ''})` : ''} and restore that on {plan.target?.name}{plan.copyTo ? <>, Portainer's folder to <code>{plan.copyTo}</code></> : null}.</li>
                  <li>Deploy it there as <code>{plan.project}</code> with Portainer's values{plan.ports.length ? `, on port${plan.ports.length > 1 ? 's' : ''} ${plan.ports.join(', ')}` : ''}, and wait until it's healthy.</li>
                  {plan.routes.some((r) => !r.byName && !r.linkedElsewhere) && <li>Point {plan.routes.filter((r) => !r.byName && !r.linkedElsewhere).map((r) => r.hostname).join(', ')} at {plan.target?.name} (same port).</li>}
                  <li>Only then delete <span className="font-medium text-foreground">{plan.stackName}</span> in Portainer. If anything before this fails, Cerebro removes the new deployment and starts the old stack again.</li>
                </ol>
              ) : (
                <ol className="list-decimal pl-5 space-y-1 text-muted-foreground">
                  <li>Back up the stack{plan.volumes.length ? ` (${plan.volumes.length} volume${plan.volumes.length > 1 ? 's' : ''}${plan.portainerFolder ? ' and its folder in Portainer' : ''})` : ''}. If this fails, nothing changes.</li>
                  {plan.portainerFolder && <li>Copy <code>{plan.portainerFolder}</code> to <code>{plan.copyTo}</code>, because Portainer deletes its folder with the stack.</li>}
                  <li>Delete <span className="font-medium text-foreground">{plan.stackName}</span> in Portainer. <span className="text-amber-400">The app is down from here until the new deployment is up.</span> Named volumes are kept.</li>
                  <li>Deploy it as <code>{plan.project}</code> on {plan.target?.name ?? 'the same host'} with Portainer's values{plan.ports.length ? `, on port${plan.ports.length > 1 ? 's' : ''} ${plan.ports.join(', ')}` : ''}.</li>
                  <li>Wait until every container is up and healthy. If the deploy or health check fails, Cerebro removes it and creates the stack in Portainer again.</li>
                </ol>
              )}
            </div>

            <div className="max-w-sm">
              <Label>Type <span className="font-mono">{target.stackName}</span> to confirm</Label>
              <Input value={confirm} onChange={(e) => setConfirm(e.target.value)} placeholder={target.stackName} disabled={!plan.canStart} />
            </div>
          </>
        )}

        {run && <AdoptRunView run={run} />}
      </div>
    </Dialog>
  );
}

/** Step list, outcome and log of one run. */
function AdoptRunView({ run }: { run: PortainerAdoptRun }) {
  const running = run.status === 'running';
  const badge = adoptBadge(run);
  const steps = ADOPT_STEPS[run.mode].filter((st) => st.id !== 'copying' || run.copiedFrom);
  const cur = run.step === 'restoring-volumes' ? 'checking-volumes' : run.step;
  const at = steps.findIndex((x) => x.id === cur);
  return (
    <div className="space-y-3">
      <ul className="space-y-1">
        {steps.map((st, i) => {
          const done = badge === 'done' || at > i;
          const current = running && at === i;
          const failedHere = !running && badge !== 'done' && at === i;
          return (
            <li key={st.id} className="flex items-center gap-2">
              {done ? <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                : current ? <Loader2 className="h-4 w-4 animate-spin text-amber-400" />
                  : failedHere ? <XCircle className="h-4 w-4 text-destructive" />
                    : <Circle className="h-4 w-4 text-muted-foreground" />}
              <span className={done || current ? '' : 'text-muted-foreground'}>
                {st.label}{st.id === 'checking-volumes' && run.step === 'restoring-volumes' ? ' (restoring from the backup)' : ''}
              </span>
            </li>
          );
        })}
        {(run.step === 'rolling-back' || run.step === 'rolled-back') && (
          <li className="flex items-center gap-2">
            {run.step === 'rolling-back' ? <Loader2 className="h-4 w-4 animate-spin text-amber-400" /> : <Undo2 className="h-4 w-4 text-sky-400" />}
            <span>{run.mode === 'move' ? 'Start the old stack again' : 'Put the stack back in Portainer'}</span>
          </li>
        )}
      </ul>
      <p className={`rounded px-2 py-1 ${ADOPT_STATUS[badge].cls}`}>
        {run.message ?? (running ? 'Working… it carries on if you close this.' : badge === 'queued' ? 'Waiting for its turn.' : '')}
      </p>
      {run.log && (
        <pre className="max-h-64 overflow-auto rounded-md bg-muted/40 p-2 text-xs whitespace-pre-wrap">
          {run.log.split('\n').map((l) => l.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s+/, '')).join('\n')}
        </pre>
      )}
    </div>
  );
}

/**
 * Adopt several imported stacks one after another. Each gets its checks (and a
 * host to run on); one typed confirm starts the queue, which stops at the first
 * failure.
 */
function PortainerAdoptQueueDialog({ targets, onClose, onChanged }: {
  targets: AdoptTarget[];
  onClose: () => void;
  onChanged: () => void;
}) {
  type Row = { t: AdoptTarget; dest: string; copyBinds: boolean; plan: PortainerAdoptPlan | null; err: string | null; open: boolean };
  const [rows, setRows] = useState<Row[]>(targets.map((t) => ({ t, dest: '', copyBinds: false, plan: null, err: null, open: false })));
  const [confirm, setConfirm] = useState('');
  const [runs, setRuns] = useState<PortainerAdoptRun[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function check(i: number, patch: Partial<Row> = {}) {
    const r = { ...rows[i], ...patch };
    setRows((rs) => rs.map((x, j) => (j === i ? { ...r, plan: null, err: null } : x)));
    try {
      const plan = await api.post<PortainerAdoptPlan>('/api/replicator/adopt/plan', {
        instanceId: r.t.instanceId, stackId: r.t.stackId, appId: r.t.appId, destInstanceId: r.dest || undefined, copyBinds: r.copyBinds,
      });
      setRows((rs) => rs.map((x, j) => (j === i ? { ...x, ...patch, plan } : x)));
    } catch (e) {
      setRows((rs) => rs.map((x, j) => (j === i ? { ...x, ...patch, err: e instanceof ApiError ? e.message : 'Could not check it.' } : x)));
    }
  }
  useEffect(() => { rows.forEach((_, i) => void check(i)); }, []);

  const batchId = runs?.[0]?.batchId;
  const active = !!runs?.some((r) => r.status === 'running' || r.status === 'queued');
  useEffect(() => {
    if (!batchId || !active) return;
    const t = setInterval(() => {
      void api.get<PortainerAdoptRun[]>('/api/replicator/adopt/runs?limit=50').then((all) => {
        const mine = all.filter((r) => r.batchId === batchId).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
        if (mine.length) setRuns(mine);
        if (!mine.some((r) => r.status === 'running' || r.status === 'queued')) onChanged();
      }).catch(() => undefined);
    }, 2500);
    return () => clearInterval(t);
  }, [batchId, active]);

  async function start() {
    setBusy(true); setErr(null);
    try {
      setRuns(await api.post<PortainerAdoptRun[]>('/api/replicator/adopt/queue', {
        items: rows.map((r) => ({ instanceId: r.t.instanceId, stackId: r.t.stackId, appId: r.t.appId, destInstanceId: r.dest || undefined, copyBinds: r.copyBinds })),
        confirm,
      }));
    } catch (e) { setErr(e instanceof ApiError ? e.message : 'Could not start the queue.'); }
    finally { setBusy(false); }
  }

  const want = `adopt ${rows.length}`;
  const ready = rows.every((r) => r.plan?.canStart);
  return (
    <Dialog open onClose={active ? () => undefined : onClose} size="lg"
      title={`Adopt ${rows.length} stacks`}
      description="They run one after another, each the same way as a single adopt (in place, or moved to the host you pick). The queue stops at the first failure; that stack rolls back and the rest are left untouched."
      footer={
        <>
          <Button variant="outline" onClick={onClose} disabled={active}>{runs && !active ? 'Close' : 'Cancel'}</Button>
          {!runs && <Button variant="destructive" onClick={start} disabled={busy || !ready || confirm.trim().toLowerCase() !== want}>{busy ? 'Starting…' : 'Start queue'}</Button>}
        </>
      }>
      <div className="space-y-3 text-sm">
        {err && <p className="text-destructive">{err}</p>}
        {!runs && rows.map((r, i) => {
          const fails = r.plan?.checks.filter((c) => c.status === 'fail') ?? [];
          const warns = r.plan?.checks.filter((c) => c.status === 'warn') ?? [];
          return (
            <div key={`${r.t.instanceId}:${r.t.stackId}`} className="rounded-md border border-border/60 p-3 space-y-2">
              <div className="flex items-center justify-between gap-3">
                <span className="font-medium">{i + 1}. {r.t.stackName}</span>
                <span className="flex items-center gap-2">
                  {r.plan && (
                    <select className="h-8 rounded-md border border-input bg-background/60 px-2 text-xs" value={r.dest}
                      onChange={(e) => void check(i, { dest: e.target.value })}>
                      <option value="">{r.plan.source ? `${r.plan.source.name} (in place)` : 'Same host'}</option>
                      {r.plan.hosts.map((h) => <option key={h.instanceId} value={h.instanceId}>{h.name} (move)</option>)}
                    </select>
                  )}
                  {!r.plan && !r.err ? <Loader2 className="h-4 w-4 animate-spin" />
                    : r.err || fails.length ? <XCircle className="h-4 w-4 text-destructive" />
                      : warns.length ? <AlertTriangle className="h-4 w-4 text-amber-400" />
                        : <CheckCircle2 className="h-4 w-4 text-emerald-400" />}
                </span>
              </div>
              {r.err && <p className="text-xs text-destructive">{r.err}</p>}
              {fails.map((c) => <p key={c.id} className="text-xs text-destructive">✕ {c.label}: {c.detail}</p>)}
              {warns.map((c) => <p key={c.id} className="text-xs text-amber-400">⚠ {c.label}: {c.detail}</p>)}
              {r.plan?.mode === 'move' && r.plan.otherBinds.length > 0 && (
                <label className="flex items-start gap-2 text-xs">
                  <input type="checkbox" className="mt-0.5" checked={r.copyBinds} onChange={(e) => void check(i, { copyBinds: e.target.checked })} />
                  <span>Copy bind folders to the new host ({r.plan.otherBinds.join(', ')})</span>
                </label>
              )}
              {r.plan && (
                <button type="button" className="text-xs underline text-muted-foreground" onClick={() => setRows((rs) => rs.map((x, j) => (j === i ? { ...x, open: !x.open } : x)))}>
                  {r.open ? 'Hide checks' : 'Show all checks'}
                </button>
              )}
              {r.open && r.plan && <CheckList checks={r.plan.checks} />}
            </div>
          );
        })}
        {!runs && (
          <div className="max-w-sm">
            <Label>Type <span className="font-mono">{want}</span> to confirm</Label>
            <Input value={confirm} onChange={(e) => setConfirm(e.target.value)} placeholder={want} disabled={!ready} />
          </div>
        )}
        {runs && runs.map((r) => (
          <div key={r.id} className="rounded-md border border-border/60 p-3 space-y-2">
            <div className="flex items-center justify-between gap-3">
              <span className="font-medium">{r.stackName}<span className="text-xs text-muted-foreground font-normal"> · {r.mode === 'move' ? `${r.sourceName ?? 'old host'} → ${r.targetName ?? 'new host'}` : `in place on ${r.targetName ?? 'host'}`}</span></span>
              <span className={`rounded px-2 py-0.5 text-xs ${ADOPT_STATUS[adoptBadge(r)].cls}`}>{ADOPT_STATUS[adoptBadge(r)].label}</span>
            </div>
            {r.status === 'running' ? <AdoptRunView run={r} /> : r.message && <p className="text-xs text-muted-foreground">{r.message}</p>}
          </div>
        ))}
      </div>
    </Dialog>
  );
}

const IMPORT_STATE: Record<PortainerStackSummary['state'], { label: string; cls: string }> = {
  ready: { label: 'Ready', cls: 'bg-emerald-500/15 text-emerald-400' },
  needs_input: { label: 'Needs input', cls: 'bg-amber-500/15 text-amber-400' },
  unsupported: { label: "Can't import", cls: 'bg-muted text-muted-foreground' },
  imported: { label: 'Imported', cls: 'bg-sky-500/15 text-sky-400' },
};

/** Host paths that are plumbing, not app data — sharing them between copies is fine. */
const PLUMBING_BIND = /^\/(var\/run\/docker\.sock|run\/docker\.sock|etc\/localtime|etc\/timezone|etc\/hosts|etc\/resolv\.conf|proc|sys|dev)(\/|$)/;

/** Absolute host paths bind-mounted by a compose (short and long syntax), minus plumbing. */
function hostBindsOf(compose: string): string[] {
  const out = new Set<string>();
  for (const line of compose.split('\n')) {
    const m = /^\s*-\s*["']?(\/[^:"'\s]+):/.exec(line) ?? /^\s*(?:-\s*)?source\s*:\s*["']?(\/[^"'\s#]+)/.exec(line);
    if (m && !PLUMBING_BIND.test(m[1])) out.add(m[1]);
  }
  return [...out];
}

const ENV_USE: Record<PortainerEnvEntry['use'], string> = {
  variable: 'Compose variable',
  port: 'Host port (picked per deployment)',
  managed: 'Set by Cerebro (not carried over)',
  extra: 'Extra env',
};

/**
 * Pick a Portainer stack → review the drafted app (compose with relative binds
 * resolved, variables, ports, env split into values/secrets/extras) → register.
 * Never touches the running stack; "Deploy a copy" opens the normal Deploy dialog
 * with the stack's values carried over.
 */
type EnvGroup = {
  key: string; instanceName: string; name: string; env?: PortainerEnvironmentInfo;
  target: PortainerStackSummary['target']; sharedHostWith?: string[]; stacks: PortainerStackSummary[];
};
const PORTAINER_ENV_ORDER: Record<PortainerEnvironmentInfo['kind'], number> = { local: 0, remote: 1, edge: 2, missing: 3 };
function envKindLabel(env?: PortainerEnvironmentInfo): string {
  if (!env) return 'environment';
  if (env.kind === 'local') return "Portainer's own host";
  if (env.kind === 'edge') return 'Edge agent';
  if (env.kind === 'missing') return 'not visible to Cerebro';
  return env.address ? `remote, ${env.address}` : 'remote';
}

function PortainerImportDialog({ gitSecrets, initialStack, onClose, onRegistered, onDeployCopy, onAdopt, onAdoptMany, setErr }: {
  gitSecrets: SecretSummary[];
  /** Open straight on this stack's review (from the Import tab), instead of the list. */
  initialStack?: PortainerStackSummary;
  onClose: () => void;
  onRegistered: () => void;
  onDeployCopy: (app: ReplicatorApp, prefill: DeployPrefill) => void;
  onAdopt: (t: AdoptTarget) => void;
  onAdoptMany: (t: AdoptTarget[]) => void;
  setErr: (s: string | null) => void;
}) {
  const [list, setList] = useState<PortainerStackList | null>(null);
  const [pick, setPick] = useState<PortainerStackSummary | null>(null);
  const [draft, setDraft] = useState<PortainerImportDraft | null>(null);
  const [name, setName] = useState('');
  const [compose, setCompose] = useState('');
  const [composeDirty, setComposeDirty] = useState(false);
  const [gitCredKey, setGitCredKey] = useState('');
  const [vars, setVars] = useState<ReplicatorVariable[]>([]);
  const [fixedPorts, setFixedPorts] = useState<ReplicatorFixedPort[]>([]);
  const [env, setEnv] = useState<PortainerEnvEntry[]>([]);
  const [reveal, setReveal] = useState(false);
  const [registered, setRegistered] = useState<ReplicatorApp | null>(null);
  const [updated, setUpdated] = useState(false);
  const [busy, setBusy] = useState(false);
  const [localErr, setLocalErr] = useState<string | null>(null);

  const [runs, setRuns] = useState<PortainerAdoptRun[]>([]);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const keyOf = (s: PortainerStackSummary) => `${s.instanceId}:${s.stackId}`;
  async function load() {
    setLocalErr(null);
    void api.get<PortainerAdoptRun[]>('/api/replicator/adopt/runs?limit=5').then(setRuns).catch(() => undefined);
    try { setList(await api.get<PortainerStackList>('/api/replicator/import/portainer/stacks')); }
    catch (e) { setLocalErr(e instanceof ApiError ? e.message : 'Could not read Portainer.'); setList({ stacks: [], errors: [], noConnectors: false }); }
  }
  useEffect(() => {
    void load();
    if (initialStack) void open(initialStack, '');
  }, []);

  async function putBack(r: PortainerAdoptRun) {
    setBusy(true); setLocalErr(null);
    try { await api.post(`/api/replicator/adopt/runs/${r.id}/put-back`, {}); await load(); }
    catch (e) { setLocalErr(e instanceof ApiError ? e.message : 'Put back failed.'); }
    finally { setBusy(false); }
  }

  async function open(s: PortainerStackSummary, credKey = gitCredKey) {
    setPick(s); setBusy(true); setLocalErr(null); setErr(null);
    try {
      const d = await api.post<PortainerImportDraft>(
        `/api/replicator/import/portainer/${s.instanceId}/stacks/${s.stackId}/draft`, { gitCredKey: credKey || undefined });
      setDraft(d); setName(d.name); setCompose(d.compose ?? ''); setComposeDirty(false);
      setVars(d.variables); setFixedPorts(d.fixedPorts); setEnv(d.env);
    } catch (e) { setLocalErr(e instanceof ApiError ? e.message : 'Could not read that stack.'); }
    finally { setBusy(false); }
  }

  /** Re-read an edited compose so the variable/port schema follows the edit. */
  async function reread() {
    setBusy(true); setLocalErr(null);
    try {
      const r = await api.post<IntrospectResult>('/api/replicator/introspect', { compose });
      const secretNames = new Set(env.filter((e) => e.secret).map((e) => e.name));
      setVars(r.variables.map((v) => (v.role === 'plain' && secretNames.has(v.name) ? { ...v, secret: true, role: 'secret' as const } : v)));
      setFixedPorts(r.fixedPorts ?? []);
      setComposeDirty(false);
    } catch (e) { setLocalErr(e instanceof ApiError ? e.message : 'The compose could not be read.'); }
    finally { setBusy(false); }
  }

  async function register(updateAppId?: string) {
    if (!draft || !pick) return;
    setBusy(true); setLocalErr(null);
    try {
      const app = await api.post<ReplicatorApp>(`/api/replicator/import/portainer/${pick.instanceId}/stacks/${pick.stackId}/register`, draft.source === 'git'
        ? { name, source: 'git', gitUrl: draft.gitUrl, gitRef: draft.gitRef, gitPath: draft.gitPath, gitCredKey: gitCredKey || null, variables: vars, fixedPorts, updateAppId }
        : { name, source: 'compose', compose, variables: vars, fixedPorts, updateAppId });
      setUpdated(!!updateAppId);
      setRegistered(app);
      onRegistered();
    } catch (e) { setLocalErr(e instanceof ApiError ? e.message : 'Register failed.'); }
    finally { setBusy(false); }
  }

  /** The stack's env, split the way the Deploy dialog takes it. */
  function prefillFor(app: ReplicatorApp): DeployPrefill {
    const schema = new Map(app.variables.map((v) => [v.name, v]));
    const values: Record<string, string> = {};
    const secrets: Record<string, string> = {};
    const extras: DeployPrefill['extras'] = [];
    for (const e of env) {
      const v = schema.get(e.name);
      if (!v) { extras.push({ name: e.name, value: e.value, secret: e.secret }); continue; }
      if (v.role === 'host_port' || v.role === 'image_tag' || v.role === 'container_name') continue;
      if (v.secret) secrets[e.name] = e.value; else values[e.name] = e.value;
    }
    return { instanceId: pick?.target?.instanceId, name: `${pick?.name ?? app.name}-cerebro`, values, secrets, extras };
  }

  // Portainer server → environment → stacks, the server's own host first.
  const [envFilter, setEnvFilter] = useState('');
  const envGroups = useMemo(() => {
    const m = new Map<string, EnvGroup>();
    for (const s of list?.stacks ?? []) {
      const key = `${s.instanceId}:${s.endpointId}`;
      const g = m.get(key) ?? { key, instanceName: s.instanceName, name: s.endpointName, env: s.environment, target: s.target, sharedHostWith: s.sharedHostWith, stacks: [] };
      g.stacks.push(s);
      m.set(key, g);
    }
    const rank = (g: EnvGroup) => PORTAINER_ENV_ORDER[g.env?.kind ?? 'remote'];
    return [...m.values()].sort((a, b) => a.instanceName.localeCompare(b.instanceName) || rank(a) - rank(b) || a.name.localeCompare(b.name));
  }, [list]);
  const groups = useMemo(() => {
    const m = new Map<string, EnvGroup[]>();
    for (const g of envGroups) {
      if (envFilter && g.key !== envFilter) continue;
      m.set(g.instanceName, [...(m.get(g.instanceName) ?? []), g]);
    }
    return [...m.entries()];
  }, [envGroups, envFilter]);

  const blocked = !draft || draft.blockers.length > 0 || composeDirty || !name.trim();
  // Host folders a copy would share with the running stack (two writers on one data dir can corrupt it).
  const sharedBinds = useMemo(() => (draft?.source === 'compose' ? hostBindsOf(compose) : []), [draft, compose]);
  const step = registered ? 'done' : draft ? 'review' : 'list';

  return (
    <Dialog open onClose={onClose} size="lg"
      title={step === 'list' ? 'Import from Portainer' : step === 'review' ? `Import ${draft!.stack.name}` : 'Imported'}
      description={step === 'list'
        ? 'Pick a stack Portainer deploys. Cerebro reads its compose, env and Git settings and drafts an App Replicator app for you to review. Nothing in Portainer or on the host changes unless you choose Adopt and confirm it.'
        : step === 'review'
          ? `From ${draft!.stack.instanceName} · ${draft!.stack.endpointName}${draft!.stack.target ? ` → ${draft!.stack.target.name}` : ''}. Registering only adds the app to the catalog; the Portainer stack keeps running.`
          : undefined}
      footer={
        <>
          {step === 'review' && <Button variant="ghost" onClick={() => { setDraft(null); setPick(null); setLocalErr(null); }} disabled={busy}><ArrowLeft className="h-4 w-4" /> Back</Button>}
          <Button variant="outline" onClick={onClose}>{step === 'done' ? 'Close' : 'Cancel'}</Button>
          {step === 'review' && (composeDirty
            ? <Button onClick={reread} disabled={busy}>{busy ? 'Reading…' : 'Re-read compose'}</Button>
            : (
              <>
                {draft?.stack.importedAppId && (
                  <Button onClick={() => void register(draft.stack.importedAppId)} disabled={busy || blocked}
                    title={`Replace "${draft.stack.importedAppName}" with what Portainer runs now (same app, its deployments keep running)`}>
                    {busy ? 'Saving…' : `Update ${draft.stack.importedAppName ?? 'app'}`}
                  </Button>
                )}
                <Button variant={draft?.stack.importedAppId ? 'outline' : 'default'} onClick={() => void register()} disabled={busy || blocked}>
                  {busy ? 'Registering…' : draft?.stack.importedAppId ? 'Register as new app' : 'Register app'}
                </Button>
              </>
            ))}
          {step === 'done' && registered && pick && draft?.stack.target && (
            <Button variant="outline" onClick={() => onAdopt({ instanceId: pick.instanceId, stackId: pick.stackId, stackName: pick.name, appId: registered.id })}>
              <Truck className="h-4 w-4" /> Adopt…
            </Button>
          )}
          {step === 'done' && registered && (
            <Button onClick={() => onDeployCopy(registered, prefillFor(registered))}><Rocket className="h-4 w-4" /> Deploy a copy…</Button>
          )}
        </>
      }>
      <div className="space-y-4">
        {localErr && <p className="text-sm text-destructive">{localErr}</p>}

        {step === 'list' && (list === null ? (
          <p className="text-muted-foreground flex items-center gap-2 text-sm"><Loader2 className="h-4 w-4 animate-spin" /> Reading Portainer…</p>
        ) : list.noConnectors ? (
          <p className="text-sm text-muted-foreground">
            Add a Portainer connector first (<Link className="underline" to="/connectors">Connectors</Link> → Portainer), with an access token from
            Portainer's My account → Access tokens.
          </p>
        ) : (
          <div className="space-y-4">
            {list.errors.map((e) => <p key={e.instanceId} className="text-xs text-destructive">⚠ {e.instanceName}: {e.message}</p>)}
            {!list.stacks.length && !list.errors.length && <p className="text-sm text-muted-foreground">No stacks found in Portainer.</p>}
            {picked.size > 0 && (
              <div className="flex items-center justify-between gap-3 rounded-md border border-amber-500/40 bg-amber-500/5 px-3 py-2">
                <span>{picked.size} stack{picked.size > 1 ? 's' : ''} selected</span>
                <span className="flex gap-2">
                  <Button size="sm" variant="ghost" onClick={() => setPicked(new Set())}>Clear</Button>
                  <Button size="sm" onClick={() => onAdoptMany((list.stacks ?? []).filter((s) => picked.has(keyOf(s))).map((s) => ({ instanceId: s.instanceId, stackId: s.stackId, stackName: s.name, appId: s.importedAppId })))}>
                    <Truck className="h-4 w-4" /> Adopt selected…
                  </Button>
                </span>
              </div>
            )}
            {runs.length > 0 && (
              <div className="space-y-1.5">
                <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide">Recent adoptions</p>
                {runs.map((r) => (
                  <div key={r.id} className="flex items-center justify-between gap-3 rounded-md border border-border/60 px-3 py-2 text-sm">
                    <span className="min-w-0">
                      <span className="font-medium">{r.stackName}</span>
                      <span className="text-xs text-muted-foreground"> · {r.mode === 'move' ? `${r.sourceName ?? 'old host'} → ${r.targetName ?? 'new host'}` : r.targetName ?? 'host'} · {new Date(r.startedAt).toLocaleString()}</span>
                      {r.message && <span className="block text-xs text-muted-foreground">{r.message}</span>}
                    </span>
                    <span className="shrink-0 flex items-center gap-2">
                      {r.canPutBack && <Button size="sm" variant="outline" disabled={busy} onClick={() => void putBack(r)}><Undo2 className="h-4 w-4" /> {r.mode === 'move' ? 'Start the old stack again' : 'Put back in Portainer'}</Button>}
                      <span className={`rounded px-2 py-0.5 text-xs ${ADOPT_STATUS[adoptBadge(r)].cls}`}>{ADOPT_STATUS[adoptBadge(r)].label}</span>
                    </span>
                  </div>
                ))}
              </div>
            )}
            {envGroups.length > 1 && (
              <div className="flex items-center gap-2 text-sm">
                <Label className="shrink-0">Environment</Label>
                <select className={selectCls} value={envFilter} onChange={(e) => setEnvFilter(e.target.value)}>
                  <option value="">All environments ({list.stacks.length} stacks)</option>
                  {envGroups.map((g) => <option key={g.key} value={g.key}>{g.instanceName} · {g.name}{g.env?.kind === 'local' ? ' (Portainer host)' : ''} ({g.stacks.length})</option>)}
                </select>
              </div>
            )}
            {groups.map(([inst, envs]) => (
              <div key={inst} className="space-y-3">
                <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide">{inst}</p>
                {envs.map((g) => (
                <div key={g.key} className="space-y-1.5">
                <div className="text-sm">
                  <span className="font-medium">{g.name}</span>
                  <span className="text-xs text-muted-foreground">
                    {' '}· {envKindLabel(g.env)}{g.target ? ` → ${g.target.name}` : ''} · {g.stacks.length} stack{g.stacks.length === 1 ? '' : 's'}
                  </span>
                  {g.env?.kind === 'missing' && <span className="block text-xs text-amber-400">⚠ Portainer didn't return this environment (deleted, or the API token can't see it). Its stacks can't be adopted.</span>}
                  {g.env?.up === false && <span className="block text-xs text-amber-400">⚠ Portainer reports this environment as down.</span>}
                  {!!g.sharedHostWith?.length && <span className="block text-xs text-amber-400">⚠ {g.sharedHostWith.join(', ')} also map{g.sharedHostWith.length === 1 ? 's' : ''} to {g.target?.name}. One host added to Portainer twice, or a wrong match: check before adopting.</span>}
                  {g.target?.matchedBy === 'host' && !g.sharedHostWith?.length && <span className="block text-xs text-muted-foreground">Matched to {g.target.name} by address only.</span>}
                </div>
                {g.stacks.map((s) => {
                  const st = IMPORT_STATE[s.state];
                  const disabled = busy || s.state === 'unsupported';
                  const adoptable = s.state === 'imported' && !!s.importedAppId;
                  return (
                    <div key={`${s.instanceId}:${s.stackId}`} className="flex items-stretch gap-2">
                    {adoptable ? (
                      <input type="checkbox" className="self-center" aria-label={`Select ${s.name} to adopt`} checked={picked.has(keyOf(s))}
                        onChange={(e) => setPicked((p) => { const n = new Set(p); if (e.target.checked) n.add(keyOf(s)); else n.delete(keyOf(s)); return n; })} />
                    ) : <span className="w-[13px] shrink-0" />}
                    <button type="button" disabled={disabled}
                      onClick={() => { setGitCredKey(''); void open(s, ''); }}
                      className="flex-1 min-w-0 text-left flex items-center justify-between gap-3 rounded-md border border-border/60 px-3 py-2 text-sm hover:bg-muted/40 disabled:opacity-60 disabled:hover:bg-transparent">
                      <span className="min-w-0">
                        <span className="font-medium">{s.name}</span>
                        <span className="text-xs text-muted-foreground">
                          {' '}· {s.status === 'active' ? 'running' : s.status === 'inactive' ? 'stopped' : 'unknown'}
                          {s.git ? <> · <GitBranch className="inline h-3 w-3" /> {s.git.ref}</> : ' · web editor'}
                          {s.envCount ? ` · ${s.envCount} env` : ''}
                        </span>
                        {s.reason && <span className="block text-xs text-muted-foreground">{s.reason}</span>}
                        {s.nameClashWith && <span className="block text-xs text-amber-400">⚠ Same name as {s.nameClashWith} on {s.target?.name}. Rename one in Portainer before adopting.</span>}
                        {s.changedSinceImport === 'compose' && <span className="block text-xs text-amber-400">⚠ Its compose changed in Portainer since the import. Open it and choose Update app before adopting.</span>}
                        {s.changedSinceImport === 'env' && <span className="block text-xs text-muted-foreground">Env values changed in Portainer since the import (an adopt uses the current ones).</span>}
                      </span>
                      <span className={`shrink-0 rounded px-2 py-0.5 text-xs ${st.cls}`}>
                        {busy && pick?.stackId === s.stackId && pick.instanceId === s.instanceId ? <Loader2 className="h-3 w-3 animate-spin" /> : st.label}
                      </span>
                    </button>
                    {adoptable && (
                      <Button variant="outline" size="sm" className="h-auto shrink-0" disabled={busy}
                        title="Let Cerebro run this stack instead of Portainer, on the same host with the same data"
                        onClick={() => onAdopt({ instanceId: s.instanceId, stackId: s.stackId, stackName: s.name, appId: s.importedAppId })}>
                        <Truck className="h-4 w-4" /> Adopt…
                      </Button>
                    )}
                    </div>
                  );
                })}
                </div>
                ))}
              </div>
            ))}
          </div>
        ))}

        {step === 'review' && draft && (
          <div className="space-y-4">
            {draft.blockers.map((b, i) => <p key={`b${i}`} className="text-sm text-destructive">✕ {b}</p>)}
            {draft.warnings.map((w, i) => <p key={`w${i}`} className="text-xs text-amber-400">⚠ {w}</p>)}

            <div className="grid grid-cols-2 gap-3">
              <div><Label>App name</Label><Input value={name} onChange={(e) => setName(e.target.value)} /></div>
              {draft.source === 'git' && (
                <div>
                  <Label>Git credential <span className="text-muted-foreground font-normal">(private repos)</span></Label>
                  <select className={selectCls} value={gitCredKey} disabled={busy}
                    onChange={(e) => { setGitCredKey(e.target.value); if (pick) void open(pick, e.target.value); }}>
                    <option value="">Public (none)</option>
                    {gitSecrets.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
                  </select>
                </div>
              )}
            </div>

            {draft.source === 'git' ? (
              <p className="text-xs text-muted-foreground">
                Deployed from Git in Portainer: <code>{draft.gitUrl}</code> @ <code>{draft.gitRef}</code>
                {draft.gitPath ? <> · <code>{draft.gitPath}</code></> : null}. The app registers as a Git app, so App Replicator shows when the repo has updates.
              </p>
            ) : (
              <div className="space-y-1">
                <Label>Compose <span className="text-muted-foreground font-normal">(from Portainer's editor, with the changes below)</span></Label>
                <textarea className="w-full h-56 rounded-md border border-input bg-background/60 p-2 font-mono text-xs"
                  value={compose} spellCheck={false}
                  onChange={(e) => { setCompose(e.target.value); setComposeDirty(true); }} />
                {composeDirty && <p className="text-xs text-amber-400">Edited — press Re-read compose to update the variables and ports before registering.</p>}
                <details className="text-xs">
                  <summary className="cursor-pointer text-muted-foreground">Show Portainer's original</summary>
                  <pre className="mt-1 max-h-64 overflow-auto rounded-md bg-muted/40 p-2 font-mono">{draft.originalCompose}</pre>
                </details>
              </div>
            )}

            {draft.changes.length > 0 && (
              <div className="space-y-1">
                <Label>Changes Cerebro made</Label>
                {draft.changes.map((c, i) => (
                  <div key={i} className="text-xs rounded-md border border-border/60 px-3 py-1.5">
                    <span className="text-muted-foreground">{c.service ? `${c.service}: ` : ''}{c.kind === 'env-file' ? 'env file' : c.kind === 'build' ? 'image build' : 'bind mount'}</span>{' '}
                    <code>{c.from}</code> → <code>{c.to}</code>
                    {c.note && <span className="block text-amber-400">⚠ {c.note}</span>}
                  </div>
                ))}
              </div>
            )}

            {env.length > 0 && (
              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <Label>Env from Portainer ({env.length})</Label>
                  <Button size="sm" variant="ghost" onClick={() => setReveal((r) => !r)}>
                    {reveal ? <><EyeOff className="h-3.5 w-3.5" /> Hide values</> : <><Eye className="h-3.5 w-3.5" /> Show values</>}
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">
                  Values aren't saved when you register; they're carried into "Deploy a copy". Secret ones go to the vault there.
                </p>
                <div className="rounded-md border border-border/60 divide-y divide-border/60">
                  {env.map((e) => (
                    <div key={e.name} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-2 px-3 py-1.5 text-xs">
                      <span className="min-w-0 truncate"><code>{e.name}</code> <span className="text-muted-foreground">· {ENV_USE[e.use]}</span></span>
                      <span className="min-w-0 truncate font-mono text-muted-foreground">{e.secret && !reveal ? '••••••••' : e.value || '(empty)'}</span>
                      <label className="flex items-center gap-1 cursor-pointer">
                        <input type="checkbox" checked={e.secret} disabled={e.use === 'port' || e.use === 'managed'}
                          onChange={(ev) => {
                            const on = ev.target.checked;
                            setEnv((all) => all.map((x) => (x.name === e.name ? { ...x, secret: on } : x)));
                            if (e.use === 'variable') {
                              setVars((all) => all.map((v) => (v.name === e.name && (v.role === 'plain' || v.role === 'secret')
                                ? { ...v, secret: on, role: on ? 'secret' as const : 'plain' as const } : v)));
                            }
                          }} />
                        <Lock className="h-3 w-3" /> Secret
                      </label>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {(draft.source === 'git' || !composeDirty) && (
              <>
                <VariableSchemaEditor vars={vars} onChange={setVars} />
                <FixedPortEditor ports={fixedPorts} onChange={setFixedPorts} />
              </>
            )}
          </div>
        )}

        {step === 'done' && registered && (
          <div className="space-y-2 text-sm">
            <p className="flex items-center gap-2"><CheckCircle2 className="h-4 w-4 text-emerald-400" /> {updated ? 'Updated' : 'Registered'} <span className="font-medium">{registered.name}</span> in App Replicator.</p>
            <p className="text-muted-foreground">
              The Portainer stack is untouched and still running. "Deploy a copy" starts a second instance under a new name with the
              values from Portainer, so you can try it side by side. "Adopt in place" moves the running stack itself over to App Replicator
              instead: same host, same data and ports, after a safety backup.
            </p>
            {sharedBinds.length > 0 && (
              <p className="text-amber-400 text-xs">
                ⚠ A copy would mount the same host folders as the running Portainer stack: {sharedBinds.map((b) => <code key={b} className="mr-1">{b}</code>)}.
                Two instances writing the same data can corrupt it (databases especially). Stop the Portainer stack first, or point the copy at other
                folders (edit the app's compose, or override them under Volume mounts) before deploying.
              </p>
            )}
          </div>
        )}
      </div>
    </Dialog>
  );
}
