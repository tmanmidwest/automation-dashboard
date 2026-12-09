import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ChevronLeft, Loader2, Pencil, Plus, Trash2, X } from 'lucide-react';
import type {
  GatewayBindingInput,
  GatewayBindingView,
  GatewayCallersView,
  GatewayCallPage,
  GatewayConnectionView,
  GatewayDisconnectInput,
  GatewayEndpointStats,
  GatewayEndpointView,
  GatewayGrantView,
  GatewayGuardException,
  GatewayGuardPolicy,
  GatewayResolvedTool,
  GatewaySettings,
  GatewayTargetView,
  GatewayToolSettingInput,
} from '@cerebro/shared';
import { api, ApiError } from '@/lib/api';
import { useAuth } from '@/auth/AuthContext';
import { PageHeader } from '@/components/PageHeader';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { ago, panelCls, rowCls, stripCls } from './gateway/ui';
import { CallRow } from './gateway/ActivityTab';
import { ExceptionsEditor, GuardTestBox, PolicyFields, SETTING_LABEL, GUARD_CATEGORIES } from './gateway/GuardPolicy';
import { HistoryPanel } from './gateway/HistoryPanel';
import { GrantDialog, grantToForm, newGrant } from './gateway/CallersTab';
import {
  ConnectSection,
  CopyButton,
  EndpointFields,
  formToBody,
  fullUrl,
  HEALTH_DOT,
  TargetsSection,
  toForm,
  ToolsSection,
  type EndpointForm,
} from './gateway/EndpointsTab';

/**
 * One MCP Gateway endpoint on a page of its own (/gateway/endpoints/:slug): Overview, Tools,
 * Callers (connected apps and grants), Activity (its call log) and Settings.
 */

type TabId = 'overview' | 'tools' | 'callers' | 'activity' | 'settings';
const TABS: { id: TabId; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'tools', label: 'Tools' },
  { id: 'callers', label: 'Callers' },
  { id: 'activity', label: 'Activity' },
  { id: 'settings', label: 'Settings' },
];

const errText = (x: unknown, fallback = 'That did not work.') => (x instanceof ApiError ? x.message : fallback);

export function GatewayEndpoint() {
  const { slug } = useParams();
  const { can } = useAuth();
  const canManage = can('gateway:manage');
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const tab: TabId = TABS.some((t) => t.id === params.get('tab')) ? (params.get('tab') as TabId) : 'overview';
  const setTab = (t: TabId) => setParams((p) => { const n = new URLSearchParams(p); n.set('tab', t); return n; }, { replace: true });

  const [e, setE] = useState<GatewayEndpointView | null>(null);
  const [missing, setMissing] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [tools, setTools] = useState<GatewayResolvedTool[] | null>(null);

  async function load() {
    try {
      const list = await api.get<GatewayEndpointView[]>('/api/gateway/endpoints');
      const found = list.find((x) => x.slug === slug) ?? null;
      setE(found);
      setMissing(!found);
      if (found) api.get<GatewayResolvedTool[]>(`/api/gateway/endpoints/${found.id}/tools`).then(setTools).catch(() => setTools([]));
    } catch (x) {
      setErr(errText(x, 'Failed to load the endpoint.'));
    }
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { void load(); }, [slug]);

  async function run<T>(key: string, fn: () => Promise<T>): Promise<T | undefined> {
    setBusy(key); setErr(null);
    try { return await fn(); }
    catch (x) { setErr(errText(x)); return undefined; }
    finally { setBusy(null); }
  }

  if (missing) {
    return (
      <div className="space-y-4 max-w-6xl">
        <PageHeader title="MCP Gateway" />
        <BackLink />
        <div className={`${panelCls} px-5 py-8 text-sm text-muted-foreground text-center`}>No endpoint named “{slug}”.</div>
      </div>
    );
  }
  if (!e) {
    return (
      <div className="space-y-4 max-w-6xl">
        <PageHeader title="MCP Gateway" />
        <BackLink />
        {err ? <p className="text-sm text-destructive">{err}</p> : <p className="text-muted-foreground flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</p>}
      </div>
    );
  }

  const changed = async (p: Promise<GatewayEndpointView>) => {
    const next = await p;
    setE(next);
    setTools(await api.get<GatewayResolvedTool[]>(`/api/gateway/endpoints/${next.id}/tools`).catch(() => []));
    return next;
  };
  const toggleEnabled = () => run('enabled', () => changed(api.put(`/api/gateway/endpoints/${e.id}`, { enabled: !e.enabled })));
  const offered = tools?.filter((t) => t.exposed).length;
  const healthLabel = !e.enabled ? 'Off' : e.health === 'down' ? 'Down' : e.health === 'degraded' ? 'Degraded' : 'Healthy';
  const healthText = !e.enabled ? 'text-muted-foreground' : e.health === 'down' ? 'text-red-400' : e.health === 'degraded' ? 'text-amber-300' : 'text-emerald-400';

  return (
    <div className="space-y-5 max-w-6xl">
      <PageHeader title="MCP Gateway" />
      <BackLink />

      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-semibold">{e.name}</h1>
            <span className={cn('inline-flex items-center gap-1.5 text-sm', healthText)}>
              <span className={cn('h-2 w-2 rounded-full', e.enabled ? HEALTH_DOT[e.health === 'unknown' ? 'up' : e.health] : 'bg-muted-foreground/40')} />
              {healthLabel}
            </span>
            {e.builtIn && <span className="text-xs text-muted-foreground">built-in</span>}
          </div>
          {e.description && <p className="text-sm text-muted-foreground">{e.description}</p>}
          <div className="flex flex-wrap items-center gap-3">
            <code className="rounded-md border border-surface-border bg-surface px-2.5 py-1 text-xs break-all">{fullUrl(e)}</code>
            <CopyButton text={fullUrl(e)} />
          </div>
          {e.builtIn && <p className="text-xs text-muted-foreground">Also at <code>{window.location.origin}/mcp</code></p>}
        </div>
        {canManage && (
          <label className="flex items-center gap-2 text-sm text-muted-foreground">
            Endpoint {e.enabled ? 'on' : 'off'}
            <button type="button" role="switch" aria-checked={e.enabled} aria-label={e.enabled ? 'Turn endpoint off' : 'Turn endpoint on'}
              disabled={busy === 'enabled'} onClick={() => void toggleEnabled()}
              className={cn('relative h-6 w-11 rounded-full transition-colors', e.enabled ? 'bg-emerald-500' : 'bg-muted')}>
              <span className={cn('absolute top-0.5 h-5 w-5 rounded-full bg-white transition-all', e.enabled ? 'left-[1.375rem]' : 'left-0.5')} />
            </button>
          </label>
        )}
      </div>
      {err && <p className="text-sm text-destructive">{err}</p>}

      <div role="tablist" aria-label={e.name} className="flex flex-wrap gap-1 border-b border-surface-border">
        {TABS.map((t) => (
          <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} onClick={() => setTab(t.id)}
            className={cn('-mb-px inline-flex items-center gap-2 h-11 px-4 border-b-2 text-sm transition-colors',
              tab === t.id ? 'border-primary text-foreground font-semibold' : 'border-transparent text-muted-foreground hover:text-foreground')}>
            {t.label}
            {t.id === 'tools' && offered !== undefined && <span className="text-xs text-muted-foreground tabular-nums">{offered}</span>}
          </button>
        ))}
      </div>

      {tab === 'overview' && <OverviewTab e={e} onActivity={() => setTab('activity')} />}
      {tab === 'tools' && (
        <ToolsTab e={e} tools={tools} canManage={canManage} busy={busy}
          onAdd={(body) => void run('add', () => changed(api.post(`/api/gateway/endpoints/${e.id}/bindings`, body)))}
          onUpdate={(b, body) => void run(`b:${b.id}`, () => changed(api.put(`/api/gateway/endpoints/${e.id}/bindings/${b.id}`, body)))}
          onRemove={(b) => {
            if (!confirm(`Take "${b.targetName}" off this endpoint? Its tool settings here are removed too.`)) return;
            void run(`b:${b.id}`, () => changed(api.delete(`/api/gateway/endpoints/${e.id}/bindings/${b.id}`)));
          }}
          onSave={(inputs, key) => void run(key, async () => setTools(await api.put<GatewayResolvedTool[]>(`/api/gateway/endpoints/${e.id}/tools`, inputs)))}
        />
      )}
      {tab === 'callers' && <CallersPanel e={e} canManage={canManage} />}
      {tab === 'activity' && <HistoryPanel e={e} />}
      {tab === 'settings' && (
        <SettingsPanel e={e} canManage={canManage}
          onSaved={(next) => { setE(next); if (next.slug !== slug) navigate(`/gateway/endpoints/${next.slug}?tab=settings`, { replace: true }); }}
          onDeleted={() => navigate('/gateway?tab=endpoints')}
        />
      )}
    </div>
  );
}

function BackLink() {
  return (
    <Link to="/gateway?tab=endpoints" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
      <ChevronLeft className="h-4 w-4" /> MCP Gateway · Endpoints
    </Link>
  );
}

// ── Overview ────────────────────────────────────────────────────────

function OverviewTab({ e, onActivity }: { e: GatewayEndpointView; onActivity: () => void }) {
  const [stats, setStats] = useState<GatewayEndpointStats | null>(null);
  const [calls, setCalls] = useState<GatewayCallPage | null>(null);
  const [targets, setTargets] = useState<GatewayTargetView[]>([]);
  useEffect(() => {
    api.get<GatewayEndpointStats>(`/api/gateway/endpoints/${e.id}/stats`).then(setStats).catch(() => undefined);
    api.get<GatewayCallPage>(`/api/gateway/calls?endpointId=${e.id}&limit=8`).then(setCalls).catch(() => setCalls({ items: [], nextBefore: null }));
    api.get<GatewayTargetView[]>('/api/gateway/targets').then(setTargets).catch(() => undefined);
  }, [e.id]);

  return (
    <div className="space-y-5">
      <p className="text-sm text-muted-foreground">
        Last 24 hours:{' '}
        {stats ? (
          <>
            <span className="text-foreground">{stats.calls} call{stats.calls === 1 ? '' : 's'}</span>
            {stats.denied > 0 && <> · <span className="text-amber-300">{stats.denied} refused</span></>}
            {stats.errors > 0 && <> · <span className="text-red-300">{stats.errors} failed</span></>}
            {stats.medianMs != null && <> · typical reply <span className="text-foreground">{stats.medianMs} ms</span></>}
          </>
        ) : '…'}
      </p>
      <div className="grid gap-5 lg:grid-cols-5">
        <div className={cn(panelCls, 'lg:col-span-3 self-start')}>
          <div className={cn(stripCls, 'flex items-center justify-between')}>
            <span>Recent calls</span>
            <button type="button" onClick={onActivity} className="normal-case tracking-normal font-normal text-primary hover:underline">All activity</button>
          </div>
          {calls === null ? (
            <p className="px-5 py-4 text-sm text-muted-foreground">Loading…</p>
          ) : calls.items.length === 0 ? (
            <p className="px-5 py-4 text-sm text-muted-foreground">No calls yet.</p>
          ) : (
            <div className="divide-y divide-surface-border/60">
              {calls.items.map((c) => <CallRow key={c.id} c={c} compact targetName={targets.find((t) => t.id === c.targetId)?.name} />)}
            </div>
          )}
        </div>
        <div className="lg:col-span-2 space-y-5">
          <div className={panelCls}>
            <div className={stripCls}>Targets</div>
            {e.bindings.length === 0 ? (
              <p className="px-5 py-4 text-sm text-amber-300">No targets yet, so this endpoint offers no tools.</p>
            ) : (
              e.bindings.map((b) => {
                const t = targets.find((x) => x.id === b.targetId);
                return (
                  <div key={b.id} className={cn(rowCls, !b.enabled && 'opacity-60')}>
                    <span className={cn('h-2 w-2 rounded-full shrink-0', b.targetHealth ? HEALTH_DOT[b.targetHealth] : 'bg-sky-400')} />
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm truncate">{b.targetName}</span>
                      <span className="block text-xs text-muted-foreground truncate">
                        {b.kind === 'cerebro' ? "Cerebro's own tools" : t?.url ? hostOf(t.url) : b.kind}
                        {!b.enabled && ' · off here'}
                      </span>
                    </span>
                    {t?.health?.latencyMs != null && <span className="text-xs text-muted-foreground tabular-nums">{t.health.latencyMs} ms</span>}
                  </div>
                );
              })
            )}
          </div>
          <div className={cn(panelCls, 'p-5')}>
            <ConnectSection e={e} />
          </div>
        </div>
      </div>
    </div>
  );
}

function hostOf(url: string): string {
  try { return new URL(url).host; } catch { return url; }
}

// ── Tools ───────────────────────────────────────────────────────────

function ToolsTab({ e, tools, canManage, busy, onAdd, onUpdate, onRemove, onSave }: {
  e: GatewayEndpointView;
  tools: GatewayResolvedTool[] | null;
  canManage: boolean;
  busy: string | null;
  onAdd: (b: GatewayBindingInput) => void;
  onUpdate: (b: GatewayBindingView, body: Partial<GatewayBindingInput>) => void;
  onRemove: (b: GatewayBindingView) => void;
  onSave: (inputs: GatewayToolSettingInput[], key: string) => void;
}) {
  const [targets, setTargets] = useState<GatewayTargetView[]>([]);
  useEffect(() => { api.get<GatewayTargetView[]>('/api/gateway/targets').then(setTargets).catch(() => undefined); }, []);
  return (
    <div className="grid gap-5 lg:grid-cols-5">
      <div className={cn(panelCls, 'p-5 lg:col-span-3 self-start')}>
        <ToolsSection e={e} tools={tools} canManage={canManage} busy={busy} onSave={onSave} />
      </div>
      <div className={cn(panelCls, 'p-5 lg:col-span-2 self-start')}>
        <TargetsSection e={e} targets={targets} canManage={canManage} busy={busy} onAdd={onAdd} onUpdate={onUpdate} onRemove={onRemove} />
      </div>
    </div>
  );
}

// ── Callers: connected apps + grants ───────────────────────────────

const KIND_ACTION: Record<GatewayConnectionView['kind'], string> = { oauth: 'Disconnect', api_token: 'Revoke token', machine: 'Remove access' };

function CallersPanel({ e, canManage }: { e: GatewayEndpointView; canManage: boolean }) {
  const [conns, setConns] = useState<GatewayConnectionView[] | null>(null);
  const [grants, setGrants] = useState<GatewayGrantView[] | null>(null);
  const [callers, setCallers] = useState<GatewayCallersView | null>(null);
  const [endpoints, setEndpoints] = useState<GatewayEndpointView[]>([]);
  const [form, setForm] = useState<ReturnType<typeof newGrant> | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [gone, setGone] = useState<{ key: string; label: string } | null>(null);

  async function load() {
    const [c, g] = await Promise.all([
      api.get<GatewayConnectionView[]>(`/api/gateway/endpoints/${e.id}/connections`).catch(() => [] as GatewayConnectionView[]),
      api.get<GatewayGrantView[]>(`/api/gateway/grants?endpointId=${e.id}`).catch(() => [] as GatewayGrantView[]),
    ]);
    setConns(c);
    setGrants(g.filter((x) => x.active));
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { void load(); }, [e.id]);
  async function openGrant(f: ReturnType<typeof newGrant>) {
    if (!callers) {
      const [c, eps] = await Promise.all([api.get<GatewayCallersView>('/api/gateway/callers'), api.get<GatewayEndpointView[]>('/api/gateway/endpoints')]);
      setCallers(c); setEndpoints(eps);
    }
    setForm(f);
  }

  async function disconnect(c: GatewayConnectionView) {
    const what =
      c.kind === 'oauth'
        ? `Disconnect ${c.appName}${c.userEmail ? ` for ${c.userEmail}` : ''}? It stops working on its next call and has to sign in again.${c.anyEndpoint ? ' This sign-in is not limited to one endpoint, so it ends everywhere.' : ''}`
        : c.kind === 'api_token'
          ? `Revoke the API token "${c.appName}"? It stops working everywhere, not just on this endpoint. This can't be undone.`
          : `Remove ${c.appName}'s access to this endpoint?`;
    if (!confirm(what)) return;
    setBusy(c.key); setErr(null);
    try {
      await api.post(`/api/gateway/endpoints/${e.id}/connections/disconnect`, c.ref satisfies GatewayDisconnectInput);
      setGone({ key: c.key, label: c.appName });
      await load();
    } catch (x) { setErr(errText(x)); }
    finally { setBusy(null); }
  }
  async function revokeGrant(g: GatewayGrantView) {
    if (!confirm(`Remove ${g.principalLabel}'s access to this endpoint?`)) return;
    setBusy(g.id); setErr(null);
    try { await api.delete(`/api/gateway/grants/${g.id}`); await load(); }
    catch (x) { setErr(errText(x)); }
    finally { setBusy(null); }
  }

  return (
    <div className="space-y-5">
      {err && <p className="text-sm text-destructive">{err}</p>}
      {gone && (
        <p className="text-sm text-amber-300 flex items-center gap-2">
          {gone.label} was cut off. Its next call is refused.
          <button type="button" className="text-muted-foreground hover:text-foreground" onClick={() => setGone(null)} aria-label="Dismiss"><X className="h-3.5 w-3.5" /></button>
        </p>
      )}
      <div className={panelCls}>
        <div className={cn(stripCls, 'flex flex-wrap items-center justify-between gap-2')}>
          <span>Connected apps</span>
          <span className="normal-case tracking-normal font-normal">Apps that can call this endpoint right now</span>
        </div>
        {conns === null ? (
          <p className="px-5 py-4 text-sm text-muted-foreground">Loading…</p>
        ) : conns.length === 0 ? (
          <p className="px-5 py-4 text-sm text-muted-foreground">No apps are connected.</p>
        ) : (
          conns.map((c) => (
            <div key={c.key} className={cn(rowCls, 'flex-wrap')}>
              <span className="min-w-0 flex-1 basis-60">
                <span className="block text-sm">{c.appName}</span>
                <span className="block text-xs text-muted-foreground">{[c.userEmail, c.detail].filter(Boolean).join(' · ')}</span>
              </span>
              <span className="text-xs text-muted-foreground w-40">{c.connectedAt ? `Connected ${new Date(c.connectedAt).toLocaleDateString()}` : ''}</span>
              <span className="text-xs text-muted-foreground w-32">{c.lastActiveAt ? `Active ${ago(c.lastActiveAt)}` : 'Not used here yet'}</span>
              {canManage && (
                <Button size="sm" variant="outline" className="text-red-400 w-32" disabled={busy === c.key} onClick={() => void disconnect(c)}>
                  {busy === c.key && <Loader2 className="h-3.5 w-3.5 animate-spin" />} {KIND_ACTION[c.kind]}
                </Button>
              )}
            </div>
          ))
        )}
      </div>

      <div className={panelCls}>
        <div className={cn(stripCls, 'flex items-center justify-between')}>
          <span>Who may use it</span>
          {canManage && (
            <button type="button" className="normal-case tracking-normal font-normal text-primary hover:underline inline-flex items-center gap-1"
              onClick={() => void openGrant(newGrant(e.id))}>
              <Plus className="h-3.5 w-3.5" /> Grant access
            </button>
          )}
        </div>
        {grants === null ? (
          <p className="px-5 py-4 text-sm text-muted-foreground">Loading…</p>
        ) : grants.length === 0 ? (
          <p className="px-5 py-4 text-sm text-amber-300">Nobody has a grant on this endpoint yet, so nobody can use it.</p>
        ) : (
          grants.map((g) => (
            <div key={g.id} className={cn(rowCls, 'flex-wrap')}>
              <span className="min-w-0 flex-1 basis-60">
                <span className="block text-sm">{g.principalLabel}</span>
                <span className="block text-xs text-muted-foreground">{g.principalDetail}{g.note ? ` · ${g.note}` : ''}</span>
              </span>
              <span className="text-xs text-muted-foreground w-24">{g.access === 'read' ? 'Read only' : 'Full'}</span>
              <span className="text-xs text-muted-foreground w-32">{g.lastUsedAt ? `Used ${ago(g.lastUsedAt)}` : 'Never used'}</span>
              {canManage && (
                <span className="flex gap-1">
                  <button type="button" title="Edit" className="p-1 text-muted-foreground hover:text-foreground" onClick={() => void openGrant(grantToForm(g))}><Pencil className="h-4 w-4" /></button>
                  <button type="button" title="Remove access" disabled={busy === g.id} className="p-1 text-muted-foreground hover:text-red-400" onClick={() => void revokeGrant(g)}><Trash2 className="h-4 w-4" /></button>
                </span>
              )}
            </div>
          ))
        )}
      </div>

      {callers && (
        <GrantDialog form={form} setForm={setForm} data={callers} endpoints={endpoints} onSaved={() => { setForm(null); void load(); }} />
      )}
    </div>
  );
}

// ── Settings ────────────────────────────────────────────────────────

function SettingsPanel({ e, canManage, onSaved, onDeleted }: {
  e: GatewayEndpointView;
  canManage: boolean;
  onSaved: (e: GatewayEndpointView) => void;
  onDeleted: () => void;
}) {
  const [form, setForm] = useState<EndpointForm>(() => toForm(e));
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => { setForm(toForm(e)); }, [e]);

  async function save() {
    setSaving(true); setErr(null); setSaved(false);
    try {
      onSaved(await api.put<GatewayEndpointView>(`/api/gateway/endpoints/${e.id}`, formToBody(form)));
      setSaved(true);
    } catch (x) { setErr(errText(x, 'Failed to save.')); }
    finally { setSaving(false); }
  }
  async function remove() {
    if (!confirm(`Delete the endpoint "${e.name}"? Clients connected to ${e.path} stop working.`)) return;
    try { await api.delete(`/api/gateway/endpoints/${e.id}`); onDeleted(); }
    catch (x) { setErr(errText(x)); }
  }

  return (
    <div className="space-y-5 max-w-3xl">
      <div className={panelCls}>
        <div className={stripCls}>Settings</div>
        <fieldset disabled={!canManage} className="p-5 space-y-4">
          <EndpointFields form={form} setForm={setForm} showEnabled={false} />
        </fieldset>
      </div>
      {canManage && (
        <div className="flex items-center gap-3">
          <Button onClick={() => void save()} disabled={saving}>{saving && <Loader2 className="h-4 w-4 animate-spin" />} Save changes</Button>
          {saved && <span className="text-sm text-emerald-400">Saved.</span>}
          {err && <span className="text-sm text-destructive">{err}</span>}
        </div>
      )}
      <GuardPanel e={e} canManage={canManage} onSaved={onSaved} />
      {canManage && !e.builtIn && (
        <div className="rounded-2xl border border-red-500/40 bg-surface px-5 py-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-sm font-medium">Delete endpoint</p>
            <p className="text-xs text-muted-foreground">Clients using this URL stop working. Targets are kept.</p>
          </div>
          <Button variant="outline" className="text-red-400" onClick={() => void remove()}><Trash2 className="h-4 w-4" /> Delete</Button>
        </div>
      )}
    </div>
  );
}

/**
 * Result scanning for this endpoint: the gateway default or its own policy, tool exceptions
 * (exposed names, wildcards), and a Test box.
 */
function GuardPanel({ e, canManage, onSaved }: { e: GatewayEndpointView; canManage: boolean; onSaved: (e: GatewayEndpointView) => void }) {
  const [def, setDef] = useState<GatewaySettings | null>(null);
  const [custom, setCustom] = useState(e.guardPolicy !== null);
  const [policy, setPolicy] = useState<GatewayGuardPolicy | null>(e.guardPolicy);
  const [exceptions, setExceptions] = useState<GatewayGuardException[]>(e.guardExceptions);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => { api.get<GatewaySettings>('/api/gateway/settings').then(setDef).catch(() => undefined); }, []);
  useEffect(() => { setCustom(e.guardPolicy !== null); setPolicy(e.guardPolicy); setExceptions(e.guardExceptions); }, [e]);
  const shown = custom ? (policy ?? def?.guardPolicy ?? null) : def?.guardPolicy ?? null;

  async function save() {
    setSaving(true); setMsg(null);
    try {
      onSaved(await api.put<GatewayEndpointView>(`/api/gateway/endpoints/${e.id}`, { guardPolicy: custom ? shown : null, guardExceptions: exceptions }));
      setMsg('Saved.');
    } catch (x) { setMsg(errText(x, 'Failed to save.')); }
    finally { setSaving(false); }
  }

  return (
    <div className={panelCls}>
      <div className={stripCls}>Result scanning</div>
      <div className="p-5 space-y-5 text-sm">
        <p className="text-muted-foreground">
          Every result this endpoint returns is scanned before the caller gets it. Low-severity findings are only logged. Withholding a result happens after the tool ran,
          so the caller is told it ran. Personal data in results is left alone; it is only removed from the call log.
        </p>
        <div className="space-y-2">
          <label className="flex items-center gap-2"><input type="radio" checked={!custom} disabled={!canManage} onChange={() => setCustom(false)} /> Use the gateway default</label>
          {!custom && def && (
            <p className="ml-6 text-xs text-muted-foreground">
              {GUARD_CATEGORIES.map((c) => `${c.label}: ${SETTING_LABEL[def.guardPolicy[c.key]].toLowerCase()}`).join(' · ')} (change it on MCP Gateway → Activity)
            </p>
          )}
          <label className="flex items-center gap-2"><input type="radio" checked={custom} disabled={!canManage} onChange={() => { setCustom(true); if (!policy && def) setPolicy(def.guardPolicy); }} /> Set a policy for this endpoint</label>
          {custom && shown && <div className="ml-6"><PolicyFields policy={shown} onChange={setPolicy} disabled={!canManage} /></div>}
        </div>
        <div>
          <div className="font-medium mb-1">Exceptions</div>
          <p className="text-xs text-muted-foreground mb-2">Tools (names as this endpoint shows them, or their upstream names; * matches anything) that skip some categories, for tools that return such text on purpose.</p>
          <ExceptionsEditor value={exceptions} onChange={setExceptions} disabled={!canManage} />
        </div>
        {canManage && (
          <div className="flex items-center gap-3">
            <Button size="sm" onClick={() => void save()} disabled={saving}>{saving && <Loader2 className="h-4 w-4 animate-spin" />} Save scanning settings</Button>
            {msg && <span className={cn('text-sm', msg === 'Saved.' ? 'text-emerald-400' : 'text-destructive')}>{msg}</span>}
          </div>
        )}
        <div className="border-t border-surface-border pt-4">
          <div className="font-medium mb-2">Test</div>
          <GuardTestBox endpointId={e.id} />
          <p className="text-xs text-muted-foreground mt-1">Tests the saved policy.</p>
        </div>
      </div>
    </div>
  );
}
