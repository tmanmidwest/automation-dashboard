import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Box, Check, ChevronRight, CircleSlash, Download, Loader2, Pencil, Plus, RefreshCw, ScrollText, ShieldAlert, Trash2, Undo2 } from 'lucide-react';
import type {
  GatewayContainerLogs,
  GatewayContainerRuntime,
  GatewayDefFinding,
  GatewayDockerHost,
  GatewayHealthStatus,
  GatewayRefreshResult,
  GatewayTargetToolView,
  GatewayTargetView,
  GatewayToolDef,
  GatewayToolReviewInput,
  GatewayToolStatus,
  McpAuthType,
} from '@cerebro/shared';
import { GATEWAY_HEALTH_INTERVALS } from '@cerebro/shared';
import { api, ApiError } from '@/lib/api';
import { useAuth } from '@/auth/AuthContext';
import { PageHeader } from '@/components/PageHeader';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Dialog } from '@/components/ui/dialog';
import { Sheet } from '@/components/ui/sheet';
import { cn } from '@/lib/utils';
import { useSearchParams } from 'react-router-dom';
import { panelCls, rowCls, selectCls, stripCls } from './gateway/ui';
import { EndpointsTab } from './gateway/EndpointsTab';
import { ActivityTab } from './gateway/ActivityTab';
import { CallersTab } from './gateway/CallersTab';

/**
 * MCP Gateway (docs/mcp-gateway.md). Endpoints: the virtual MCP servers callers connect to,
 * each a set of targets with per-tool exposure. Targets: upstream MCP servers, their tools with
 * definition pinning (new and changed tools wait for review), and health. Callers: grants and
 * apps waiting for approval. Activity: every call.
 */

type TabId = 'endpoints' | 'targets' | 'callers' | 'activity';
const TABS: TabId[] = ['endpoints', 'targets', 'callers', 'activity'];
const TAB_LABEL: Record<TabId, string> = { endpoints: 'Endpoints', targets: 'Targets', callers: 'Callers', activity: 'Activity' };

const HEALTH_DOT: Record<GatewayHealthStatus, string> = {
  up: 'bg-emerald-500',
  degraded: 'bg-amber-400',
  down: 'bg-red-500',
  unknown: 'bg-muted-foreground/40',
};
const HEALTH_LABEL: Record<GatewayHealthStatus, string> = { up: 'Up', degraded: 'Degraded', down: 'Down', unknown: 'Not checked' };

const STATUS_CHIP: Record<GatewayToolStatus, { label: string; cls: string }> = {
  approved: { label: 'Approved', cls: 'bg-emerald-500/15 text-emerald-400' },
  pending: { label: 'New, not approved', cls: 'bg-amber-400/15 text-amber-300' },
  changed: { label: 'Changed', cls: 'bg-orange-500/15 text-orange-300' },
  removed: { label: 'Gone from server', cls: 'bg-muted text-muted-foreground' },
  blocked: { label: 'Blocked', cls: 'bg-red-500/15 text-red-400' },
};

type EnvRow = { name: string; value: string; secret: boolean; /** A stored secret: blank keeps it. */ isSet: boolean };

type Form = {
  id?: string;
  kind: 'http' | 'container';
  dockerInstanceId: string;
  runtime: GatewayContainerRuntime;
  command: string;
  envRows: EnvRow[];
  memoryMb: number;
  name: string;
  description: string;
  enabled: boolean;
  url: string;
  authType: McpAuthType;
  authHeader: string;
  credential: string;
  credentialSet: boolean;
  healthIntervalSec: number;
  oauthClientId: string;
  oauthScopes: string;
};
const EMPTY: Form = { kind: 'http', dockerInstanceId: '', runtime: 'node', command: '', envRows: [], memoryMb: 512, name: '', description: '', enabled: true, url: '', authType: 'bearer', authHeader: '', credential: '', credentialSet: false, healthIntervalSec: 60, oauthClientId: '', oauthScopes: '' };

const AUTH_LABEL: Record<McpAuthType, string> = {
  none: 'none',
  bearer: 'bearer token',
  header: 'API key header',
  oauth_client: 'OAuth client credentials',
  oauth_user: 'OAuth sign-in',
};

const INTERVAL_LABEL: Record<number, string> = { 0: 'Off', 30: '30 seconds', 60: '1 minute', 300: '5 minutes', 900: '15 minutes', 3600: '1 hour' };
const SHORT_INTERVAL: Record<number, string> = { 30: '30 s', 60: 'minute', 300: '5 min', 900: '15 min', 3600: 'hour' };
const intervalLabel = (sec: number) => INTERVAL_LABEL[sec] ?? `${sec} seconds`;
const pct = (x: number) => `${(Math.floor(x * 1000) / 10).toFixed(x === 1 ? 0 : 1)}%`;

const RUNTIME_LABEL: Record<GatewayContainerRuntime, string> = {
  node: 'Node (npx)',
  python: 'Python (uvx)',
  deno: 'Deno',
};
const COMMAND_EXAMPLE: Record<GatewayContainerRuntime, string> = {
  node: 'npx -y @modelcontextprotocol/server-everything',
  python: 'uvx mcp-server-fetch',
  deno: 'deno run -A jsr:@example/mcp-server',
};
const MEMORY_OPTIONS = [128, 256, 512, 1024, 2048, 4096];
const CONTAINER_STATE: Record<string, { label: string; cls: string }> = {
  deploying: { label: 'Starting', cls: 'bg-sky-500/15 text-sky-300' },
  running: { label: 'Running', cls: 'bg-emerald-500/15 text-emerald-400' },
  failed: { label: 'Did not start', cls: 'bg-red-500/15 text-red-400' },
  removing: { label: 'Removing', cls: 'bg-muted text-muted-foreground' },
};

/** The edit form for a target as it is now. */
function formOf(t: GatewayTargetView): Form {
  const c = t.container;
  return {
    id: t.id, kind: t.kind, name: t.name, description: t.description ?? '', enabled: t.enabled, url: c ? '' : t.url,
    authType: t.authType, authHeader: t.authHeader ?? '', credential: '', credentialSet: t.credentialSet,
    healthIntervalSec: t.healthIntervalSec,
    oauthClientId: t.oauth?.clientId ?? '', oauthScopes: t.oauth?.scopes ?? '',
    dockerInstanceId: c?.dockerInstanceId ?? '', runtime: c?.runtime ?? 'node', command: c?.command ?? '', memoryMb: c?.memoryMb ?? 512,
    envRows: c ? [
      ...Object.entries(c.env).map(([name, value]) => ({ name, value, secret: false, isSet: false })),
      ...c.secretEnv.map((name) => ({ name, value: '', secret: true, isSet: true })),
    ] : [],
  };
}

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : 'never');

export function Gateway() {
  const { can } = useAuth();
  const canManage = can('gateway:manage');
  const [params, setParams] = useSearchParams();
  const tab: TabId = TABS.includes(params.get('tab') as TabId) ? (params.get('tab') as TabId) : 'endpoints';
  const setTab = (t: TabId) => setParams((p) => { const n = new URLSearchParams(p); n.set('tab', t); n.delete('endpoint'); return n; }, { replace: true });
  const [addNonce, setAddNonce] = useState(0);
  const [summary, setSummary] = useState<{ targets?: number; review?: number; endpoints?: number; pending?: number }>({});
  const onSummary = (s: typeof summary) => setSummary((prev) => ({ ...prev, ...s }));

  // Each tab loads its data; Targets loads once up front so its review badge shows on every tab.
  useEffect(() => {
    api.get<GatewayTargetView[]>('/api/gateway/targets')
      .then((t) => onSummary({ targets: t.length, review: t.reduce((n, x) => n + x.reviewCount, 0) }))
      .catch(() => undefined);
    api.get<{ id: string }[]>('/api/gateway/endpoints').then((e) => onSummary({ endpoints: e.length })).catch(() => undefined);
    api.get<{ clients: { status: string }[] }>('/api/gateway/callers')
      .then((c) => onSummary({ pending: c.clients.filter((x) => x.status === 'pending').length }))
      .catch(() => undefined);
  }, []);

  const count = (n?: number) => n !== undefined && (
    <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground tabular-nums">{n}</span>
  );

  return (
    <div className="space-y-5 max-w-6xl">
      <PageHeader title="MCP Gateway" />

      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-surface-border">
        <div role="tablist" aria-label="MCP Gateway" className="flex flex-wrap gap-1">
          {TABS.map((t) => (
            <button key={t} type="button" role="tab" aria-selected={tab === t} onClick={() => setTab(t)}
              className={cn('-mb-px inline-flex items-center gap-2 h-11 px-4 border-b-2 text-sm transition-colors',
                tab === t ? 'border-primary text-foreground font-semibold' : 'border-transparent text-muted-foreground hover:text-foreground')}>
              {TAB_LABEL[t]}
              {t === 'endpoints' && count(summary.endpoints)}
              {t === 'targets' && count(summary.targets)}
              {t === 'targets' && (summary.review ?? 0) > 0 && <span className="h-2 w-2 rounded-full bg-amber-400" aria-label="Tools waiting for review" />}
              {t === 'callers' && (summary.pending ?? 0) > 0 && (
                <span className="rounded-full bg-amber-400/15 text-amber-300 px-2 py-0.5 text-xs font-medium tabular-nums" aria-label="Apps waiting for approval">{summary.pending}</span>
              )}
            </button>
          ))}
        </div>
        <div className="pb-2 min-h-[3.25rem]">
          {canManage && tab === 'targets' && <Button onClick={() => setAddNonce((n) => n + 1)}><Plus className="h-4 w-4" /> Add target</Button>}
          {canManage && tab === 'endpoints' && <Button onClick={() => setAddNonce((n) => n + 1)}><Plus className="h-4 w-4" /> New endpoint</Button>}
          {canManage && tab === 'callers' && <Button onClick={() => setAddNonce((n) => n + 1)}><Plus className="h-4 w-4" /> Add grant</Button>}
        </div>
      </div>

      {tab === 'endpoints' && <EndpointsTab canManage={canManage} addNonce={addNonce} onSummary={onSummary} />}
      {tab === 'targets' && <TargetsTab canManage={canManage} addNonce={addNonce} onSummary={onSummary} />}
      {tab === 'callers' && <CallersTab canManage={canManage} addNonce={addNonce} onSummary={onSummary} />}
      {tab === 'activity' && <ActivityTab />}
    </div>
  );
}

function TargetsTab({ canManage, addNonce, onSummary }: {
  canManage: boolean;
  addNonce: number;
  onSummary: (s: { targets?: number; review?: number }) => void;
}) {
  const [targets, setTargets] = useState<GatewayTargetView[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  // Back from an upstream sign-in page (?oauth=signed_in or ?oauth_error=…).
  const [notice, setNotice] = useState<string | null>(() => {
    const q = new URLSearchParams(window.location.search);
    if (q.get('oauth_error')) return `Sign-in failed: ${q.get('oauth_error')}`;
    if (q.get('oauth') === 'signed_in') return 'Signed in. Cerebro listed the server\'s tools; approve the ones you want callers to get.';
    return null;
  });
  // ?target=<id> (from Act Now or an alert) opens that target's panel.
  const [params] = useSearchParams();
  const [openId, setOpenId] = useState<string | null>(params.get('target'));
  const [form, setForm] = useState<Form | null>(null);
  const [seenNonce] = useState(addNonce);
  useEffect(() => { if (addNonce !== seenNonce) setForm(EMPTY); }, [addNonce, seenNonce]);
  useEffect(() => {
    if (targets) onSummary({ targets: targets.length, review: targets.reduce((n, t) => n + t.reviewCount, 0) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targets]);

  async function load() {
    try { setTargets(await api.get<GatewayTargetView[]>('/api/gateway/targets')); }
    catch (e) { setErr(e instanceof ApiError ? e.message : 'Failed to load targets.'); setTargets([]); }
  }
  useEffect(() => { void load(); }, []);

  const replace = (t: GatewayTargetView) => setTargets((list) => (list ?? []).map((x) => (x.id === t.id ? t : x)));

  // Problems first: down, then tools to review, then the rest by name.
  const sorted = useMemo(() => [...(targets ?? [])].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name)), [targets]);
  const reviewTotal = (targets ?? []).reduce((n, t) => n + t.reviewCount, 0);
  const opened = openId ? targets?.find((t) => t.id === openId) ?? null : null;

  return (
    <div className="space-y-5">
      <p className="text-sm text-muted-foreground">
        {reviewTotal > 0
          ? `MCP servers Cerebro calls on your behalf. ${reviewTotal} tool${reviewTotal === 1 ? ' is' : 's are'} waiting for your review before any agent can use ${reviewTotal === 1 ? 'it' : 'them'}.`
          : 'MCP servers Cerebro calls on your behalf. Each tool is pinned when you approve it: if the server adds or rewrites a tool, it waits here for review.'}
      </p>
      {err && <p className="text-sm text-destructive">{err}</p>}
      {notice && (
        <div className={`${panelCls} px-5 py-3 text-sm flex items-start justify-between gap-3`}>
          <span>{notice}</span>
          <button type="button" className="text-xs text-muted-foreground underline" onClick={() => setNotice(null)}>Dismiss</button>
        </div>
      )}

      {targets === null ? (
        <p className="text-muted-foreground flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</p>
      ) : targets.length === 0 ? (
        <div className={`${panelCls} px-5 py-8 text-sm text-muted-foreground text-center`}>
          No targets yet. Add an MCP server by its Streamable HTTP URL, or have Cerebro run a stdio server in a container on one of your Docker hosts. Its tools arrive waiting for your approval.
        </div>
      ) : (
        <div className={panelCls}>
          <div className={stripCls}>Targets</div>
          {sorted.map((t) => (
            <button key={t.id} type="button" onClick={() => setOpenId(t.id)} className={cn(rowCls, 'w-full text-left hover:bg-surface-strip/40 transition-colors')}>
              <span className={cn('h-2.5 w-2.5 rounded-full shrink-0', HEALTH_DOT[t.health.status])} title={HEALTH_LABEL[t.health.status]} />
              <div className="min-w-0 flex-1">
                <p className="font-medium truncate">
                  {t.name} {!t.enabled && <span className="text-xs font-normal text-amber-400">disabled</span>}
                </p>
                <p className="text-xs text-muted-foreground font-mono truncate">
                  {t.container
                    ? <><Box className="inline h-3 w-3 -mt-0.5 mr-1" />{t.container.command}{t.container.dockerInstanceName ? ` · on ${t.container.dockerInstanceName}` : ''}{t.container.state !== 'running' ? ` · ${CONTAINER_STATE[t.container.state].label.toLowerCase()}` : ''}</>
                    : t.url}
                </p>
              </div>
              {t.flaggedCount > 0 && (
                <span className="rounded-full bg-red-500/15 text-red-300 px-2.5 py-0.5 text-xs font-medium whitespace-nowrap inline-flex items-center gap-1" title="Tools whose description or schema has text aimed at the model">
                  <ShieldAlert className="h-3 w-3" /> {t.flaggedCount} flagged
                </span>
              )}
              {t.reviewCount > 0 && (
                <span className="rounded-full bg-amber-400/15 text-amber-300 px-2.5 py-0.5 text-xs font-medium whitespace-nowrap">
                  {t.reviewCount} to review
                </span>
              )}
              <span className="text-xs text-muted-foreground whitespace-nowrap tabular-nums w-24 text-right">{t.servedCount} tool{t.servedCount === 1 ? '' : 's'} live</span>
              <span className="text-xs text-muted-foreground whitespace-nowrap tabular-nums w-16 text-right" title="Checks that passed in the last 24 hours">
                {t.uptime24h != null ? pct(t.uptime24h) : ''}
              </span>
              <span className={cn('text-xs whitespace-nowrap tabular-nums w-20 text-right', t.health.status === 'down' ? 'text-red-400' : 'text-muted-foreground')}>
                {t.health.status !== 'down' && t.health.latencyMs != null ? `${t.health.latencyMs} ms` : HEALTH_LABEL[t.health.status]}
              </span>
              <ChevronRight className="h-4 w-4 text-muted-foreground shrink-0" />
            </button>
          ))}
        </div>
      )}

      {opened && (
        <TargetSheet
          t={opened}
          canManage={canManage}
          onClose={() => setOpenId(null)}
          onChanged={replace}
          onEdit={() => setForm(formOf(opened))}
          onDeleted={() => { setOpenId(null); void load(); }}
          onNotice={setNotice}
        />
      )}

      <TargetForm
        form={form}
        setForm={setForm}
        onSaved={(t, created) => {
          setForm(null);
          if (created) {
            setTargets((list) => [...(list ?? []), t]);
            setOpenId(t.id);
          } else replace(t);
        }}
      />
    </div>
  );
}

function rank(t: GatewayTargetView): number {
  if (t.health.status === 'down') return 0;
  if (t.reviewCount > 0) return 1;
  if (t.health.status === 'degraded') return 2;
  return 3;
}

function summarize(r: GatewayRefreshResult): string {
  const parts: string[] = [];
  if (r.added.length) parts.push(`${r.added.length} new`);
  if (r.changed.length) parts.push(`${r.changed.length} changed`);
  if (r.removed.length) parts.push(`${r.removed.length} gone`);
  if (r.restored.length) parts.push(`${r.restored.length} back to approved`);
  if (r.flagged?.length) parts.push(`${r.flagged.length} flagged by definition scanning (${r.flagged.slice(0, 3).join(', ')}${r.flagged.length > 3 ? '…' : ''})`);
  if (r.target.lastError) return `Could not reach ${r.target.name}: ${r.target.lastError}`;
  return parts.length ? `${r.target.name}: ${parts.join(', ')}.` : `${r.target.name}: no tool changes.`;
}

// ── Side panel ──────────────────────────────────────────────────────

function TargetSheet({ t, canManage, onClose, onChanged, onEdit, onDeleted, onNotice }: {
  t: GatewayTargetView;
  canManage: boolean;
  onClose: () => void;
  onChanged: (t: GatewayTargetView) => void;
  onEdit: () => void;
  onDeleted: () => void;
  onNotice: (s: string) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [logs, setLogs] = useState<GatewayContainerLogs | null>(null);

  // While its container starts or goes away, follow it.
  const moving = t.container?.state === 'deploying' || t.container?.state === 'removing' || !!t.container?.phase;
  useEffect(() => {
    if (!moving) return;
    const h = setInterval(() => {
      api.get<GatewayTargetView>(`/api/gateway/targets/${t.id}`).then(onChanged).catch(() => undefined);
    }, 2000);
    return () => clearInterval(h);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [moving, t.id]);

  async function run<T>(key: string, fn: () => Promise<T>): Promise<T | undefined> {
    setBusy(key); setErr(null);
    try { return await fn(); }
    catch (e) { setErr(e instanceof ApiError ? e.message : 'That did not work.'); return undefined; }
    finally { setBusy(null); }
  }

  const refresh = () => run('refresh', async () => {
    const r = await api.post<GatewayRefreshResult>(`/api/gateway/targets/${t.id}/refresh`);
    onChanged(r.target);
    onNotice(summarize(r));
  });
  const signIn = () => run('signin', async () => {
    const r = await api.post<{ url: string }>(`/api/gateway/targets/${t.id}/oauth/start`);
    if (r.url) window.location.assign(r.url);
    else { onChanged(await api.get<GatewayTargetView>(`/api/gateway/targets/${t.id}`)); onNotice(`Still signed in to ${t.name}.`); }
  });
  const signOut = () => {
    if (!confirm(`Forget the sign-in to "${t.name}"? Its tools stop working until someone signs in again.`)) return;
    void run('signout', async () => { onChanged(await api.post<GatewayTargetView>(`/api/gateway/targets/${t.id}/oauth/signout`)); });
  };
  const redeploy = (pull: boolean) => run(pull ? 'pull' : 'redeploy', async () => {
    onChanged(await api.post<GatewayTargetView>(`/api/gateway/targets/${t.id}/container/redeploy`, { pull }));
  });
  const showLogs = () => run('logs', async () => { setLogs(await api.get<GatewayContainerLogs>(`/api/gateway/targets/${t.id}/container/logs`)); });
  const review = (body: GatewayToolReviewInput, key: string) => run(key, async () => {
    const next = await api.post<GatewayTargetView & { skipped?: string[] }>(`/api/gateway/targets/${t.id}/tools/review`, body);
    onChanged(next);
    if (next.skipped?.length) {
      onNotice(`Approved the rest. Left for their own Approve (definition scanning rated them high): ${next.skipped.join(', ')}.`);
    }
  });
  const remove = () => {
    const agents = t.agents.length ? ` It is attached to ${t.agents.join(', ')}; they lose its tools.` : '';
    const what = t.container ? `Delete the target "${t.name}"? Cerebro stops and removes its container on ${t.container.dockerInstanceName ?? 'the host'} and deletes its secrets.` : `Delete the target "${t.name}" and its credential?`;
    if (!confirm(`${what}${agents}`)) return;
    void run('delete', async () => { await api.delete(`/api/gateway/targets/${t.id}`); onDeleted(); });
  };

  const toReview = t.tools.filter((x) => x.status === 'pending' || x.status === 'changed');
  const rest = t.tools.filter((x) => x.status !== 'pending' && x.status !== 'changed');
  const shownRest = showAll ? rest : rest.slice(0, 12);

  return (
    <Sheet open onClose={onClose} title={t.name} description={t.description ?? (t.container ? t.container.command : t.url)}>
      <div className="space-y-6">
        {err && <p className="text-sm text-destructive">{err}</p>}

        <section className="space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Connection</h3>
          <div className="flex items-center gap-2 text-sm">
            <span className={cn('h-2.5 w-2.5 rounded-full', HEALTH_DOT[t.health.status])} />
            <span className="font-medium">{HEALTH_LABEL[t.health.status]}</span>
            <span className="text-muted-foreground">
              {t.health.latencyMs != null && `· ${t.health.latencyMs} ms `}· checked {when(t.health.lastCheckedAt)}
            </span>
          </div>
          {t.health.status === 'down' && (
            <p className="text-sm text-red-400">
              Down{t.health.downSince ? ` since ${new Date(t.health.downSince).toLocaleString()}` : ''}. Calls to its tools fail straight away; Cerebro checks it every 30 seconds and uses it again as soon as it answers.
            </p>
          )}
          {t.container && t.container.hostPort == null
            ? null
            : <p className="text-xs font-mono break-all text-muted-foreground">{t.url}</p>}
          {t.container ? (
            <p className="text-xs text-muted-foreground">Auth: a key only Cerebro holds; the container refuses anything without it.{!t.enabled && ' · disabled'}</p>
          ) : (
          <p className="text-xs text-muted-foreground">
            Auth: {t.authType === 'header' ? `header ${t.authHeader}` : AUTH_LABEL[t.authType]}
            {(t.authType === 'bearer' || t.authType === 'header') && (t.credentialSet ? ' (credential in the vault)' : ' (no credential set)')}
            {t.authType.startsWith('oauth') && t.oauth && ` · client ${t.oauth.clientId ?? (t.oauth.registration === 'dynamic' ? 'registered by Cerebro' : t.oauth.registration === 'metadata' ? 'metadata document' : 'registered at sign-in')}${t.credentialSet ? ' with secret' : ''}${t.oauth.scopes ? ` · scopes ${t.oauth.scopes}` : ''}`}
            {!t.enabled && ' · disabled'}
          </p>
          )}
          {t.oauth && <OAuthStatus t={t} canManage={canManage} busy={busy} onSignIn={signIn} onSignOut={signOut} />}
          {t.lastError && (
            <p className="text-sm text-red-400 flex items-start gap-2"><AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" /> {t.lastError}</p>
          )}
          <DayStrip t={t} />
          <HealthStrip t={t} />
          {canManage && (
            <div className="flex flex-wrap gap-2 pt-1">
              <Button size="sm" onClick={refresh} disabled={!!busy}>
                {busy === 'refresh' ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />} Check tools
              </Button>
              <Button size="sm" variant="outline" onClick={onEdit} disabled={!!busy}><Pencil className="h-4 w-4" /> Edit</Button>
              <Button size="sm" variant="outline" onClick={remove} disabled={!!busy}><Trash2 className="h-4 w-4" /> Delete</Button>
            </div>
          )}
        </section>

        {t.container && (
          <section className="space-y-2">
            <div className="flex items-center gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground flex-1">Container</h3>
              <span className={cn('rounded-full px-2.5 py-0.5 text-xs font-medium', CONTAINER_STATE[t.container.state].cls)}>
                {t.container.state === 'deploying' && <Loader2 className="inline h-3 w-3 mr-1 -mt-0.5 animate-spin" />}
                {CONTAINER_STATE[t.container.state].label}
              </span>
            </div>
            {t.container.phase && <p className="text-sm text-muted-foreground">{t.container.phase}</p>}
            {t.container.state === 'failed' && t.container.error && (
              <pre className="text-xs text-red-400 whitespace-pre-wrap break-words rounded-lg border border-red-500/30 bg-red-500/5 px-3 py-2 max-h-48 overflow-auto">{t.container.error}</pre>
            )}
            <dl className="grid grid-cols-[7rem_1fr] gap-x-3 gap-y-1 text-sm">
              <dt className="text-muted-foreground">Host</dt>
              <dd>{t.container.dockerInstanceName ?? 'missing Docker connector'}{t.container.host ? <span className="text-muted-foreground"> · {t.container.host}{t.container.hostPort ? `:${t.container.hostPort}` : ''}</span> : null}</dd>
              <dt className="text-muted-foreground">Runs</dt>
              <dd className="font-mono text-xs break-all pt-0.5">{t.container.command}</dd>
              <dt className="text-muted-foreground">Image</dt>
              <dd className="font-mono text-xs break-all pt-0.5">{t.container.image}</dd>
              <dt className="text-muted-foreground">Memory</dt>
              <dd>{t.container.memoryMb} MB</dd>
              {(Object.keys(t.container.env).length > 0 || t.container.secretEnv.length > 0) && (
                <>
                  <dt className="text-muted-foreground">Environment</dt>
                  <dd className="font-mono text-xs break-all pt-0.5">
                    {[...Object.keys(t.container.env), ...t.container.secretEnv.map((n) => `${n} (secret)`)].join(', ')}
                  </dd>
                </>
              )}
              <dt className="text-muted-foreground">Container</dt>
              <dd className="font-mono text-xs break-all pt-0.5">{t.container.project}</dd>
              {t.container.deployedAt && (
                <>
                  <dt className="text-muted-foreground">Started</dt>
                  <dd>{when(t.container.deployedAt)}</dd>
                </>
              )}
            </dl>
            {canManage && (
              <div className="flex flex-wrap gap-2 pt-1">
                <Button size="sm" variant="outline" onClick={() => redeploy(false)} disabled={!!busy || moving}>
                  {busy === 'redeploy' ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />} Restart
                </Button>
                <Button size="sm" variant="outline" onClick={() => redeploy(true)} disabled={!!busy || moving} title="Pull a newer bridge image, then start again">
                  {busy === 'pull' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />} Update image
                </Button>
                <Button size="sm" variant="outline" onClick={showLogs} disabled={!!busy}>
                  {busy === 'logs' ? <Loader2 className="h-4 w-4 animate-spin" /> : <ScrollText className="h-4 w-4" />} {logs ? 'Reload logs' : 'Logs'}
                </Button>
              </div>
            )}
            {logs && (
              <pre className="text-[11px] leading-snug font-mono whitespace-pre-wrap break-words rounded-lg border border-surface-border bg-black/30 px-3 py-2 max-h-72 overflow-auto">
                {logs.lines.trim() || 'No output yet.'}
              </pre>
            )}
          </section>
        )}

        {toReview.length > 0 && (
          <section className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-amber-300">Waiting for review ({toReview.length})</h3>
              {canManage && toReview.length > 1 && (
                <Button size="sm" variant="outline" disabled={!!busy} onClick={() => {
                  const high = toReview.filter((x) => x.flag === 'high').length;
                  const skip = high ? ` ${high} flagged high by definition scanning ${high === 1 ? 'is' : 'are'} skipped: approve ${high === 1 ? 'it' : 'those'} one by one.` : '';
                  if (confirm(`Approve all ${toReview.length - high} tools as the server lists them now? Read each changed one first.${skip}`)) void review({ all: true, decision: 'approve' }, 'all');
                }}>
                  <Check className="h-4 w-4" /> Approve all
                </Button>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              Agents can't see new tools until you approve them. A changed tool keeps working with its old, approved description until you approve the change.
            </p>
            {toReview.map((x) => (
              <ReviewCard key={x.id} tool={x} canManage={canManage} busy={busy}
                onApprove={() => review({ toolIds: [x.id], decision: 'approve' }, x.id)}
                onBlock={() => review({ toolIds: [x.id], decision: 'block' }, x.id)} />
            ))}
          </section>
        )}

        <section className="space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Tools ({rest.length})</h3>
          {rest.length === 0 && <p className="text-sm text-muted-foreground">None yet. Check tools to list them.</p>}
          <ul className="space-y-1.5">
            {shownRest.map((x) => (
              <li key={x.id} className="rounded-lg border border-surface-border px-3 py-2 text-sm">
                <div className="flex items-center gap-2">
                  <span className="font-mono text-xs truncate flex-1">{x.name}</span>
                  <FlagChip findings={x.status === 'blocked' ? x.findings : x.servedFindings} />
                  <Hints def={x.approved ?? x.current} />
                  <StatusChip status={x.status} />
                  {canManage && x.status === 'approved' && (
                    <button type="button" title="Block this tool" className="text-muted-foreground hover:text-red-400" disabled={!!busy}
                      onClick={() => review({ toolIds: [x.id], decision: 'block' }, x.id)}>
                      <CircleSlash className="h-4 w-4" />
                    </button>
                  )}
                  {canManage && x.status === 'blocked' && (
                    <button type="button" title="Unblock" className="text-muted-foreground hover:text-foreground" disabled={!!busy}
                      onClick={() => review({ toolIds: [x.id], decision: 'unblock' }, x.id)}>
                      <Undo2 className="h-4 w-4" />
                    </button>
                  )}
                </div>
                {(x.approved ?? x.current).description && (
                  <p className="text-xs text-muted-foreground line-clamp-2 mt-0.5">{(x.approved ?? x.current).description}</p>
                )}
                <DefFindings findings={x.status === 'blocked' ? x.findings : x.servedFindings} />
              </li>
            ))}
          </ul>
          {rest.length > shownRest.length && (
            <button type="button" className="text-xs underline text-muted-foreground" onClick={() => setShowAll(true)}>Show all {rest.length}</button>
          )}
        </section>

        <section className="space-y-1">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Used by</h3>
          <p className="text-sm text-muted-foreground">
            {t.endpoints.length
              ? <>Endpoints: {t.endpoints.map((e, i) => <span key={e.id}>{i > 0 && ', '}<span className={cn('text-foreground', !e.enabled && 'opacity-60')}>{e.name}</span> <span className="font-mono text-xs">/gw/{e.slug}/mcp</span></span>)}.</>
              : 'Not on any endpoint yet. Add it to one under Endpoints.'}
          </p>
          <p className="text-sm text-muted-foreground">
            {t.agents.length ? `Computer agents: ${t.agents.join(', ')}.` : 'No Computer agents. Attach it in Settings → Agents.'}
          </p>
        </section>
      </div>
    </Sheet>
  );
}

const SEV_CLS: Record<GatewayDefFinding['severity'], string> = {
  high: 'bg-red-500/15 text-red-300',
  medium: 'bg-amber-400/15 text-amber-300',
  low: 'bg-surface-strip text-muted-foreground',
};

const DEF_RULE_LABEL: Record<string, string> = {
  sensitive_path: 'credential file path',
  shadows_tool: "names another server's tool",
  attention_tag: 'attention tag',
  html_comment: 'hidden HTML comment',
  precondition: '"before using this tool…"',
  conceal: 'hide it from the user',
};

function ruleLabel(f: GatewayDefFinding): string {
  return DEF_RULE_LABEL[f.ruleId] ?? f.ruleId.replace(/_/g, ' ');
}

/** "Flagged" chip for a tool whose definition scan has medium or high findings. */
function FlagChip({ findings }: { findings: GatewayDefFinding[] }) {
  const top = findings.some((f) => f.severity === 'high') ? 'high' : findings.some((f) => f.severity === 'medium') ? 'medium' : null;
  if (!top) return null;
  return (
    <span className={cn('rounded-full px-2 py-0.5 text-[11px] font-medium whitespace-nowrap inline-flex items-center gap-1', SEV_CLS[top])}
      title="Definition scanning found text aimed at the model in this tool's description or schema">
      <ShieldAlert className="h-3 w-3" /> Flagged
    </span>
  );
}

/** Definition-scanning findings: rule, where, and the text around it. */
function DefFindings({ findings, open: startOpen = false }: { findings: GatewayDefFinding[]; open?: boolean }) {
  const shown = findings.filter((f) => f.severity !== 'low');
  const [open, setOpen] = useState(startOpen);
  if (!shown.length) return null;
  return (
    <div className="mt-1 space-y-1">
      {!open ? (
        <button type="button" className="text-xs underline text-muted-foreground" onClick={() => setOpen(true)}>
          Show {shown.length} definition finding{shown.length === 1 ? '' : 's'}
        </button>
      ) : (
        <>
          <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Definition scanning</p>
          <ul className="space-y-1">
            {shown.map((f) => (
              <li key={`${f.category}:${f.ruleId}`} className="text-xs">
                <span className={cn('rounded px-1.5 py-0.5 text-[10px] font-medium mr-1.5', SEV_CLS[f.severity])}>{f.severity}</span>
                <span className="font-medium">{ruleLabel(f)}</span>
                <span className="text-muted-foreground"> in <span className="font-mono">{f.field}</span>{f.count > 1 ? ` ×${f.count}` : ''}</span>
                <span className="block font-mono text-[11px] text-muted-foreground break-words mt-0.5">{f.excerpt}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

function StatusChip({ status }: { status: GatewayToolStatus }) {
  const c = STATUS_CHIP[status];
  return <span className={cn('rounded-full px-2 py-0.5 text-[11px] font-medium whitespace-nowrap', c.cls)}>{c.label}</span>;
}

function Hints({ def }: { def: GatewayToolDef }) {
  if (def.destructive) return <span className="text-[10px] uppercase text-red-400">destructive</span>;
  if (def.readOnly) return <span className="text-[10px] uppercase text-muted-foreground">read-only</span>;
  return <span className="text-[10px] uppercase text-amber-400">writes</span>;
}

/** One tool waiting for review. A changed tool shows what changed next to what was approved. */
function ReviewCard({ tool, canManage, busy, onApprove, onBlock }: {
  tool: GatewayTargetToolView;
  canManage: boolean;
  busy: string | null;
  onApprove: () => void;
  onBlock: () => void;
}) {
  const [schemaOpen, setSchemaOpen] = useState(false);
  const { current, approved } = tool;
  const descChanged = !!approved && approved.description !== current.description;
  const schemaChanged = !!approved && JSON.stringify(approved.inputSchema) !== JSON.stringify(current.inputSchema);
  const hintsChanged = !!approved && (approved.destructive !== current.destructive || approved.readOnly !== current.readOnly);

  return (
    <div className={cn('rounded-xl border px-3 py-3 space-y-2 text-sm', tool.escalates || tool.flag === 'high' ? 'border-red-500/60 bg-red-500/5' : tool.flag === 'medium' ? 'border-amber-400/50 bg-amber-400/5' : 'border-surface-border bg-surface-strip/30')}>
      <div className="flex items-center gap-2">
        <span className="font-mono text-xs truncate flex-1">{tool.name}</span>
        <FlagChip findings={tool.findings} />
        <Hints def={current} />
        <StatusChip status={tool.status} />
      </div>
      <DefFindings findings={tool.findings} open />
      {tool.escalates && (
        <p className="text-xs text-red-400 flex items-start gap-1.5">
          <ShieldAlert className="h-3.5 w-3.5 mt-0.5 shrink-0" />
          This change lets the tool {approved?.readOnly && !current.readOnly ? 'write, where it was read-only' : 'destroy things, where it was safe'}.
        </p>
      )}
      {!approved ? (
        <p className="text-xs text-muted-foreground whitespace-pre-wrap">{current.description || 'No description.'}</p>
      ) : (
        <div className="space-y-2">
          {descChanged ? (
            <div className="grid gap-2">
              <div>
                <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Approved description</p>
                <p className="text-xs whitespace-pre-wrap rounded-md bg-red-500/10 px-2 py-1.5">{approved.description || '(empty)'}</p>
              </div>
              <div>
                <p className="text-[11px] uppercase tracking-wider text-muted-foreground">New description</p>
                <p className="text-xs whitespace-pre-wrap rounded-md bg-emerald-500/10 px-2 py-1.5">{current.description || '(empty)'}</p>
              </div>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">Description unchanged.</p>
          )}
          {hintsChanged && (
            <p className="text-xs">
              Hints: {approved.readOnly ? 'read-only' : approved.destructive ? 'destructive' : 'writes'} → {current.readOnly ? 'read-only' : current.destructive ? 'destructive' : 'writes'}
            </p>
          )}
          {schemaChanged && (
            <div>
              <button type="button" className="text-xs underline text-muted-foreground" onClick={() => setSchemaOpen((v) => !v)}>
                {schemaOpen ? 'Hide' : 'Show'} argument changes
              </button>
              {schemaOpen && (
                <div className="grid gap-2 mt-1">
                  <pre className="text-[11px] overflow-auto max-h-40 rounded-md bg-red-500/10 p-2">{JSON.stringify(approved.inputSchema, null, 2)}</pre>
                  <pre className="text-[11px] overflow-auto max-h-40 rounded-md bg-emerald-500/10 p-2">{JSON.stringify(current.inputSchema, null, 2)}</pre>
                </div>
              )}
            </div>
          )}
        </div>
      )}
      {canManage && (
        <div className="flex gap-2">
          <Button size="sm" onClick={onApprove} disabled={!!busy}>
            {busy === tool.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />} {approved ? 'Approve change' : 'Approve'}
          </Button>
          <Button size="sm" variant="outline" onClick={onBlock} disabled={!!busy}><CircleSlash className="h-4 w-4" /> Block</Button>
        </div>
      )}
    </div>
  );
}

/** OAuth targets: whether Cerebro holds a working sign-in, and the Sign in / Sign out buttons. */
function OAuthStatus({ t, canManage, busy, onSignIn, onSignOut }: {
  t: GatewayTargetView;
  canManage: boolean;
  busy: string | null;
  onSignIn: () => void;
  onSignOut: () => void;
}) {
  const o = t.oauth!;
  const user = t.authType === 'oauth_user';
  const expires = o.expiresAt ? new Date(o.expiresAt) : null;
  return (
    <div className={cn('rounded-md border px-3 py-2.5 text-sm space-y-2', o.signedIn ? 'border-emerald-500/30 bg-emerald-500/5' : 'border-amber-400/40 bg-amber-400/5')}>
      <p>
        {o.signedIn
          ? <>
              <b className="font-medium">{user ? 'Signed in' : 'Token held'}</b>
              {o.signedInBy && <> by {o.signedInBy}</>}
              {o.signedInAt && <> on {new Date(o.signedInAt).toLocaleString()}</>}.{' '}
              <span className="text-muted-foreground">
                {expires && `Access token ${expires.getTime() > Date.now() ? 'expires' : 'expired'} ${expires.toLocaleString()}; `}
                {user ? (o.canRefresh ? 'Cerebro renews it on its own.' : 'no refresh token, so someone signs in again when it expires.') : 'Cerebro gets a new one when it expires.'}
              </span>
            </>
          : user
            ? o.lostAt
              ? <><b className="font-medium text-amber-300">Sign-in ended {new Date(o.lostAt).toLocaleString()}.</b> <span className="text-muted-foreground">{o.lostReason} Sign in again to reconnect.</span></>
              : <><b className="font-medium text-amber-300">Not signed in.</b> <span className="text-muted-foreground">Sign in once and Cerebro keeps the token in the vault; every caller of this target then acts with your access to the server.</span></>
            : <span className="text-muted-foreground">No token yet; Cerebro asks for one on the first check.</span>}
      </p>
      {canManage && user && (
        <div className="flex gap-2">
          <Button size="sm" onClick={onSignIn} disabled={!!busy}>{busy === 'signin' && <Loader2 className="h-4 w-4 animate-spin" />}{o.signedIn ? 'Sign in again' : 'Sign in'}</Button>
          {o.signedIn && <Button size="sm" variant="outline" onClick={onSignOut} disabled={!!busy}>Sign out</Button>}
        </div>
      )}
    </div>
  );
}

/** The last 24 hours, one bar per hour: green all passed, amber some failed, red all failed. */
function DayStrip({ t }: { t: GatewayTargetView }) {
  return (
    <div className="space-y-1 pt-1">
      <div className="flex items-baseline justify-between text-xs text-muted-foreground">
        <span>24 h{t.uptime24h != null && <> · <b className="font-medium text-foreground">{pct(t.uptime24h)}</b> of checks passed</>}</span>
        <span className="whitespace-nowrap">{t.healthIntervalSec > 0 ? `every ${SHORT_INTERVAL[t.healthIntervalSec] ?? `${t.healthIntervalSec}s`}` : 'checks off'}</span>
      </div>
      <div className="flex gap-[2px] h-5" aria-label="Last 24 hours">
        {t.hourly.map((h) => {
          const n = h.ok + h.failed;
          const cls = n === 0 ? 'bg-muted' : h.failed === 0 ? 'bg-emerald-500' : h.ok === 0 ? 'bg-red-500' : 'bg-amber-400';
          return (
            <span key={h.hour} className={cn('flex-1 rounded-[2px]', cls)}
              title={`${new Date(h.hour).toLocaleTimeString([], { hour: 'numeric' })}: ${n === 0 ? 'not checked' : `${h.ok} passed, ${h.failed} failed`}`} />
          );
        })}
      </div>
    </div>
  );
}

/** Recent checks, oldest on the left; red for a failed check. */
function HealthStrip({ t }: { t: GatewayTargetView }) {
  if (t.samples.length === 0) return null;
  const samples = [...t.samples].reverse();
  return (
    <div className="flex items-end gap-[2px] h-5 pt-1" aria-label="Recent checks">
      {samples.map((s) => (
        <span key={s.at} title={`${new Date(s.at).toLocaleString()} · ${s.ok ? `${s.latencyMs ?? '?'} ms, ${s.toolCount ?? 0} tools` : s.error ?? 'failed'}`}
          className={cn('w-1.5 rounded-sm', s.ok ? ((s.latencyMs ?? 0) > 3000 ? 'bg-amber-400 h-3' : 'bg-emerald-500 h-4') : 'bg-red-500 h-4')} />
      ))}
    </div>
  );
}

// ── Add / edit ──────────────────────────────────────────────────────

function TargetForm({ form, setForm, onSaved }: {
  form: Form | null;
  setForm: (f: Form | null) => void;
  onSaved: (t: GatewayTargetView, created: boolean) => void;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hosts, setHosts] = useState<GatewayDockerHost[] | null>(null);
  useEffect(() => { setError(null); }, [form?.id, form === null]);
  const isContainer = form?.kind === 'container';
  useEffect(() => {
    if (!isContainer || hosts) return;
    api.get<GatewayDockerHost[]>('/api/gateway/targets/container-hosts').then(setHosts).catch(() => setHosts([]));
  }, [isContainer, hosts]);

  const setRow = (i: number, patch: Partial<EnvRow>) => form && setForm({ ...form, envRows: form.envRows.map((r, j) => (j === i ? { ...r, ...patch } : r)) });

  async function save() {
    if (!form) return;
    setSaving(true); setError(null);
    const rows = form.envRows.filter((r) => r.name.trim());
    const body = form.kind === 'container' ? {
      kind: 'container' as const,
      name: form.name, description: form.description || null, enabled: form.enabled, healthIntervalSec: form.healthIntervalSec,
      container: {
        dockerInstanceId: form.dockerInstanceId, runtime: form.runtime, command: form.command, memoryMb: form.memoryMb,
        env: Object.fromEntries(rows.filter((r) => !r.secret).map((r) => [r.name.trim(), r.value])),
        secretEnv: Object.fromEntries(rows.filter((r) => r.secret).map((r) => [r.name.trim(), r.value === '' && r.isSet ? null : r.value])),
      },
    } : {
      name: form.name, description: form.description || null, enabled: form.enabled, url: form.url,
      authType: form.authType, authHeader: form.authType === 'header' ? form.authHeader : null,
      healthIntervalSec: form.healthIntervalSec,
      ...(form.authType.startsWith('oauth') ? { oauthClientId: form.oauthClientId || null, oauthScopes: form.oauthScopes || null } : {}),
      ...(form.credential ? { credential: form.credential } : {}),
    };
    try {
      if (form.id) onSaved(await api.put<GatewayTargetView>(`/api/gateway/targets/${form.id}`, body), false);
      else onSaved((await api.post<GatewayRefreshResult>('/api/gateway/targets', body)).target, true);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Failed to save.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      open={!!form}
      onClose={() => { if (!saving) setForm(null); }}
      title={form?.id ? 'Edit target' : 'Add target'}
      description={isContainer
        ? 'A stdio MCP server that Cerebro runs in a container on one of your Docker hosts, behind a bridge only Cerebro can call. Secrets are stored encrypted in the Secrets Vault.'
        : 'An MCP server reached over Streamable HTTP. The credential is stored encrypted in the Secrets Vault and never shown again.'}
      footer={
        <>
          <Button variant="outline" onClick={() => setForm(null)} disabled={saving}>Cancel</Button>
          <Button onClick={save} disabled={saving}>{saving && <Loader2 className="h-4 w-4 animate-spin" />}{form?.id ? (isContainer ? 'Save and restart' : 'Save') : isContainer ? 'Add and start' : 'Add and list tools'}</Button>
        </>
      }
    >
      {form && (
        <div className="space-y-4">
          {!form.id && (
            <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Where the server runs">
              {([['http', 'Remote server', 'Reach it at a URL'], ['container', 'Run it in a container', 'npx / uvx server, on a Docker host']] as const).map(([k, label, hint]) => (
                <button key={k} type="button" role="radio" aria-checked={form.kind === k}
                  onClick={() => setForm({ ...form, kind: k })}
                  className={cn('rounded-lg border px-3 py-2 text-left transition-colors', form.kind === k ? 'border-primary bg-primary/10' : 'border-surface-border hover:bg-surface-strip/40')}>
                  <span className="block text-sm font-medium">{label}</span>
                  <span className="block text-xs text-muted-foreground">{hint}</span>
                </button>
              ))}
            </div>
          )}
          <div className="space-y-1.5">
            <Label>Name</Label>
            <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. Home Assistant" />
          </div>
          <div className="space-y-1.5">
            <Label>Description</Label>
            <Input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} placeholder="Optional" />
          </div>
          {isContainer && (
            <>
              <div className="space-y-1.5">
                <Label>Docker host</Label>
                <select className={selectCls} value={form.dockerInstanceId} onChange={(e) => setForm({ ...form, dockerInstanceId: e.target.value })}>
                  <option value="">{hosts === null ? 'Loading…' : hosts.length ? 'Pick a host' : 'No Docker connectors yet'}</option>
                  {(hosts ?? []).map((h) => (
                    <option key={h.id} value={h.id} disabled={!h.deployable}>{h.name}{h.host ? ` (${h.host})` : ''}{h.deployable ? '' : ' · no SSH set'}</option>
                  ))}
                </select>
                <p className="text-xs text-muted-foreground">Deployed over SSH, like App Replicator. Cerebro must be able to reach the host on the port it picks (from 18100 up).</p>
              </div>
              <div className="grid grid-cols-[1fr_8rem] gap-3">
                <div className="space-y-1.5">
                  <Label>Runtime</Label>
                  <select className={selectCls} value={form.runtime} onChange={(e) => setForm({ ...form, runtime: e.target.value as GatewayContainerRuntime })}>
                    {(Object.keys(RUNTIME_LABEL) as GatewayContainerRuntime[]).map((r) => <option key={r} value={r}>{RUNTIME_LABEL[r]}</option>)}
                  </select>
                </div>
                <div className="space-y-1.5">
                  <Label>Memory</Label>
                  <select className={selectCls} value={form.memoryMb} onChange={(e) => setForm({ ...form, memoryMb: Number(e.target.value) })}>
                    {[...new Set([...MEMORY_OPTIONS, form.memoryMb])].sort((a, b) => a - b).map((m) => <option key={m} value={m}>{m >= 1024 ? `${m / 1024} GB` : `${m} MB`}</option>)}
                  </select>
                </div>
              </div>
              <div className="space-y-1.5">
                <Label>Command</Label>
                <Input className="font-mono text-sm" value={form.command} onChange={(e) => setForm({ ...form, command: e.target.value })} placeholder={COMMAND_EXAMPLE[form.runtime]} />
                <p className="text-xs text-muted-foreground">What you would put in a client's <span className="font-mono">command</span> and <span className="font-mono">args</span>, on one line. It runs in the container, never inside Cerebro.</p>
              </div>
              <div className="space-y-1.5">
                <Label>Environment</Label>
                {form.envRows.map((r, i) => (
                  <div key={i} className="grid grid-cols-[10rem_1fr_auto_auto] gap-2 items-center">
                    <Input className="font-mono text-xs" value={r.name} placeholder="NAME" onChange={(e) => setRow(i, { name: e.target.value })} disabled={r.isSet} />
                    <Input className="font-mono text-xs" type={r.secret ? 'password' : 'text'} value={r.value}
                      placeholder={r.isSet ? '•••••••• (set, blank keeps it)' : 'value'} onChange={(e) => setRow(i, { value: e.target.value })} />
                    <label className="flex items-center gap-1 text-xs text-muted-foreground whitespace-nowrap">
                      <input type="checkbox" checked={r.secret} disabled={r.isSet} onChange={(e) => setRow(i, { secret: e.target.checked })} /> secret
                    </label>
                    <button type="button" className="text-muted-foreground hover:text-red-400" title="Remove"
                      onClick={() => setForm({ ...form, envRows: form.envRows.filter((_, j) => j !== i) })}><Trash2 className="h-4 w-4" /></button>
                  </div>
                ))}
                <Button size="sm" variant="outline" type="button" onClick={() => setForm({ ...form, envRows: [...form.envRows, { name: '', value: '', secret: true, isSet: false }] })}>
                  <Plus className="h-4 w-4" /> Add variable
                </Button>
                <p className="text-xs text-muted-foreground">API keys the server needs. Secret values go to the vault and to the container, never back to this page.</p>
              </div>
            </>
          )}
          {!isContainer && (<>
          <div className="space-y-1.5">
            <Label>URL</Label>
            <Input value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} placeholder="https://mcp.example.com/mcp" />
          </div>
          <div className="space-y-1.5">
            <Label>Authentication</Label>
            <select className={selectCls} value={form.authType} onChange={(e) => setForm({ ...form, authType: e.target.value as McpAuthType })}>
              <option value="bearer">Bearer token (Authorization header)</option>
              <option value="header">API key in a custom header</option>
              <option value="oauth_user">OAuth: sign in once from here</option>
              <option value="oauth_client">OAuth: client credentials (client id and secret)</option>
              <option value="none">None</option>
            </select>
            {form.authType === 'oauth_user' && (
              <p className="text-xs text-muted-foreground">
                After saving, press <b>Sign in</b> on the target. Cerebro finds the server's sign-in page, registers itself there if it can, and keeps the token in the vault.
              </p>
            )}
          </div>
          {form.authType.startsWith('oauth') && (
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label>Client id{form.authType === 'oauth_user' && <span className="text-xs text-muted-foreground font-normal"> (optional)</span>}</Label>
                <Input value={form.oauthClientId} onChange={(e) => setForm({ ...form, oauthClientId: e.target.value })}
                  placeholder={form.authType === 'oauth_user' ? 'blank: Cerebro registers itself' : 'from the provider'} />
              </div>
              <div className="space-y-1.5">
                <Label>Scopes <span className="text-xs text-muted-foreground font-normal">(optional)</span></Label>
                <Input value={form.oauthScopes} onChange={(e) => setForm({ ...form, oauthScopes: e.target.value })} placeholder="e.g. repo read:org" />
              </div>
            </div>
          )}
          {form.authType === 'header' && (
            <div className="space-y-1.5">
              <Label>Header name</Label>
              <Input value={form.authHeader} onChange={(e) => setForm({ ...form, authHeader: e.target.value })} placeholder="X-API-Key" />
            </div>
          )}
          {form.authType !== 'none' && !(form.authType === 'oauth_user' && !form.oauthClientId) && (
            <div className="space-y-1.5">
              <Label>
                {form.authType === 'bearer' ? 'Token' : form.authType === 'header' ? 'API key' : 'Client secret'}
                {form.authType === 'oauth_user' && <span className="text-xs text-muted-foreground font-normal"> (if the client has one)</span>}{' '}
                {form.credentialSet && <span className="text-xs text-emerald-500">(set, leave blank to keep)</span>}
              </Label>
              <Input type="password" value={form.credential} onChange={(e) => setForm({ ...form, credential: e.target.value })}
                placeholder={form.credentialSet ? '••••••••' : ''} />
              <p className="text-xs text-muted-foreground">
                Every caller of this target acts with this credential. Give it the narrowest scope that works.
              </p>
            </div>
          )}
          </>)}
          <div className="space-y-1.5">
            <Label>Check health every</Label>
            <select className={selectCls} value={form.healthIntervalSec} onChange={(e) => setForm({ ...form, healthIntervalSec: Number(e.target.value) })}>
              {[...new Set<number>([...GATEWAY_HEALTH_INTERVALS, form.healthIntervalSec])].sort((a, b) => a - b).map((sec) => <option key={sec} value={sec}>{intervalLabel(sec)}</option>)}
            </select>
            <p className="text-xs text-muted-foreground">
              Each check lists the server's tools, so it also spots changed tools. After 3 failed checks in a row the target is down: you get an alert and its tools fail straight away until it answers again.
            </p>
          </div>
          <label className="flex items-center gap-3 text-sm">
            <input type="checkbox" className="h-4 w-4" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
            Enabled
          </label>
          {error && <p className="text-sm text-red-500">{error}</p>}
        </div>
      )}
    </Dialog>
  );
}
