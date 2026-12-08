import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Check, ChevronRight, Copy, Loader2, Pencil, Plus, Search, Trash2, X } from 'lucide-react';
import type {
  GatewayBindingInput,
  GatewayBindingView,
  GatewayCallPage,
  GatewayEndpointInput,
  GatewayEndpointView,
  GatewayGrantView,
  GatewayHealthStatus,
  GatewayHiddenReason,
  GatewayNaming,
  GatewayResolvedTool,
  GatewayTargetView,
  GatewayToolSettingInput,
} from '@cerebro/shared';
import { api, ApiError } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Dialog } from '@/components/ui/dialog';
import { Sheet } from '@/components/ui/sheet';
import { cn } from '@/lib/utils';
import { ago, panelCls, rowCls, sectionTitleCls, selectCls, stripCls } from './ui';
import { CallRow } from './ActivityTab';

const HEALTH_DOT: Record<GatewayHealthStatus, string> = {
  up: 'bg-emerald-500',
  degraded: 'bg-amber-400',
  down: 'bg-red-500',
  unknown: 'bg-muted-foreground/40',
};

const HIDDEN_LABEL: Record<GatewayHiddenReason, string> = {
  hidden: 'Hidden',
  not_selected: 'Not selected',
  collision: 'Name taken by an earlier target',
  binding_disabled: 'Target off on this endpoint',
  target_disabled: 'Target disabled',
};

/** The endpoint's full URL: the server's APP_URL when set, else this browser's origin. */
const fullUrl = (e: GatewayEndpointView) => e.url ?? `${window.location.origin}${e.path}`;

export function EndpointsTab({ canManage, addNonce, onSummary }: {
  canManage: boolean;
  addNonce: number;
  onSummary: (s: { endpoints?: number }) => void;
}) {
  const [endpoints, setEndpoints] = useState<GatewayEndpointView[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [form, setForm] = useState<EndpointForm | null>(null);
  const [seenNonce] = useState(addNonce);
  useEffect(() => { if (addNonce !== seenNonce) setForm(NEW_ENDPOINT); }, [addNonce, seenNonce]);

  async function load() {
    try {
      const list = await api.get<GatewayEndpointView[]>('/api/gateway/endpoints');
      setEndpoints(list);
      onSummary({ endpoints: list.length });
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Failed to load endpoints.');
      setEndpoints([]);
    }
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { void load(); }, []);

  const replace = (e: GatewayEndpointView) => setEndpoints((list) => (list ?? []).map((x) => (x.id === e.id ? e : x)));
  const opened = openId ? endpoints?.find((e) => e.id === openId) ?? null : null;

  return (
    <div className="space-y-5">
      <p className="text-sm text-muted-foreground">
        Each endpoint is a virtual MCP server with its own URL. Point Claude, Gemini or any MCP client at it, and it offers
        the tools of the targets you attach, under the names and rules you set here.
      </p>
      {err && <p className="text-sm text-destructive">{err}</p>}

      {endpoints === null ? (
        <p className="text-muted-foreground flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</p>
      ) : endpoints.length === 0 ? (
        <div className={`${panelCls} px-5 py-8 text-sm text-muted-foreground text-center`}>No endpoints yet.</div>
      ) : (
        <div className={panelCls}>
          <div className={stripCls}>Endpoints</div>
          {endpoints.map((e) => (
            <button key={e.id} type="button" onClick={() => setOpenId(e.id)} className={cn(rowCls, 'w-full text-left hover:bg-surface-strip/40 transition-colors')}>
              <span className={cn('h-2.5 w-2.5 rounded-full shrink-0', e.enabled ? HEALTH_DOT[e.health === 'unknown' ? 'up' : e.health] : 'bg-muted-foreground/40')}
                title={!e.enabled ? 'Off' : e.health === 'down' ? 'Down: every upstream target is down' : e.health === 'degraded' ? 'Degraded: some targets are down or slow' : 'On'} />
              <div className="min-w-0 flex-1">
                <p className="font-medium truncate">
                  {e.name}{' '}
                  {e.builtIn && <span className="text-xs font-normal text-muted-foreground">built-in</span>}{' '}
                  {!e.enabled && <span className="text-xs font-normal text-amber-400">off</span>}
                  {e.enabled && e.health === 'down' && <span className="text-xs font-normal text-red-400">down</span>}
                  {e.enabled && e.health === 'degraded' && <span className="text-xs font-normal text-amber-400">degraded</span>}
                </p>
                <p className="text-xs text-muted-foreground font-mono truncate">{e.path}</p>
              </div>
              <div className="hidden md:flex flex-wrap gap-1.5 justify-end max-w-xs">
                {e.bindings.length === 0 && <span className="text-xs text-amber-300">No targets</span>}
                {e.bindings.map((b) => (
                  <span key={b.id} className={cn('inline-flex items-center gap-1.5 rounded-full bg-muted px-2 py-0.5 text-xs', !b.enabled && 'opacity-50')}>
                    <span className={cn('h-1.5 w-1.5 rounded-full', b.targetHealth ? HEALTH_DOT[b.targetHealth] : 'bg-sky-400')} />
                    {b.targetName}
                  </span>
                ))}
              </div>
              <span className="text-xs text-muted-foreground whitespace-nowrap tabular-nums w-28 text-right">
                {e.stats.calls24h} call{e.stats.calls24h === 1 ? '' : 's'} today
                {(e.stats.denied24h > 0 || e.stats.errors24h > 0) && (
                  <span className="block text-amber-300">{e.stats.denied24h} refused · {e.stats.errors24h} failed</span>
                )}
              </span>
              <ChevronRight className="h-4 w-4 text-muted-foreground shrink-0" />
            </button>
          ))}
        </div>
      )}

      {opened && (
        <EndpointSheet
          e={opened}
          canManage={canManage}
          onClose={() => setOpenId(null)}
          onChanged={replace}
          onEdit={() => setForm(toForm(opened))}
          onDeleted={() => { setOpenId(null); void load(); }}
        />
      )}

      <EndpointFormDialog
        form={form}
        setForm={setForm}
        onSaved={(e, created) => {
          setForm(null);
          if (created) {
            setEndpoints((list) => [...(list ?? []), e]);
            onSummary({ endpoints: (endpoints?.length ?? 0) + 1 });
            setOpenId(e.id);
          } else replace(e);
        }}
      />
    </div>
  );
}

// ── Side panel ──────────────────────────────────────────────────────

function EndpointSheet({ e, canManage, onClose, onChanged, onEdit, onDeleted }: {
  e: GatewayEndpointView;
  canManage: boolean;
  onClose: () => void;
  onChanged: (e: GatewayEndpointView) => void;
  onEdit: () => void;
  onDeleted: () => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [tools, setTools] = useState<GatewayResolvedTool[] | null>(null);
  const [targets, setTargets] = useState<GatewayTargetView[]>([]);
  const [calls, setCalls] = useState<GatewayCallPage | null>(null);
  const [grants, setGrants] = useState<GatewayGrantView[] | null>(null);

  async function run<T>(key: string, fn: () => Promise<T>): Promise<T | undefined> {
    setBusy(key); setErr(null);
    try { return await fn(); }
    catch (x) { setErr(x instanceof ApiError ? x.message : 'That did not work.'); return undefined; }
    finally { setBusy(null); }
  }
  const loadTools = () => api.get<GatewayResolvedTool[]>(`/api/gateway/endpoints/${e.id}/tools`).then(setTools).catch(() => setTools([]));

  useEffect(() => {
    void loadTools();
    api.get<GatewayTargetView[]>('/api/gateway/targets').then(setTargets).catch(() => undefined);
    api.get<GatewayCallPage>(`/api/gateway/calls?endpointId=${e.id}&limit=8`).then(setCalls).catch(() => undefined);
    api.get<GatewayGrantView[]>(`/api/gateway/grants?endpointId=${e.id}`).then((g) => setGrants(g.filter((x) => x.active))).catch(() => setGrants([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [e.id]);

  const changed = async (p: Promise<GatewayEndpointView>) => { onChanged(await p); await loadTools(); };
  const addBinding = (body: GatewayBindingInput) => run('add', () => changed(api.post(`/api/gateway/endpoints/${e.id}/bindings`, body)));
  const updateBinding = (b: GatewayBindingView, body: Partial<GatewayBindingInput>) =>
    run(`b:${b.id}`, () => changed(api.put(`/api/gateway/endpoints/${e.id}/bindings/${b.id}`, body)));
  const removeBinding = (b: GatewayBindingView) => {
    if (!confirm(`Take "${b.targetName}" off this endpoint? Its tool settings here are removed too.`)) return;
    void run(`b:${b.id}`, () => changed(api.delete(`/api/gateway/endpoints/${e.id}/bindings/${b.id}`)));
  };
  const saveTools = (inputs: GatewayToolSettingInput[], key: string) =>
    run(key, async () => setTools(await api.put<GatewayResolvedTool[]>(`/api/gateway/endpoints/${e.id}/tools`, inputs)));
  const toggleEnabled = () => run('enabled', () => changed(api.put(`/api/gateway/endpoints/${e.id}`, { enabled: !e.enabled })));
  const remove = () => {
    if (!confirm(`Delete the endpoint "${e.name}"? Clients connected to ${e.path} stop working.`)) return;
    void run('delete', async () => { await api.delete(`/api/gateway/endpoints/${e.id}`); onDeleted(); });
  };

  return (
    <Sheet open onClose={onClose} title={e.name} description={e.description ?? e.path}>
      <div className="space-y-6">
        {err && <p className="text-sm text-destructive">{err}</p>}
        <ConnectSection e={e} />
        <TargetsSection e={e} targets={targets} canManage={canManage} busy={busy} onAdd={addBinding} onUpdate={updateBinding} onRemove={removeBinding} />
        <ToolsSection e={e} tools={tools} canManage={canManage} busy={busy} onSave={saveTools} />
        <section className="space-y-2">
          <div className="flex items-center justify-between">
            <h3 className={sectionTitleCls}>Who can use it</h3>
            <Link to="/gateway?tab=callers" className="text-xs text-primary hover:underline">Manage grants</Link>
          </div>
          {grants === null ? (
            <p className="text-xs text-muted-foreground">Loading…</p>
          ) : grants.length === 0 ? (
            <p className="text-sm text-amber-300">Nobody has a grant on this endpoint yet, so nobody can use it.</p>
          ) : (
            <div className="rounded-xl border border-surface-border divide-y divide-surface-border/60">
              {grants.map((g) => (
                <div key={g.id} className="flex items-center gap-3 px-3 py-2 text-sm">
                  <span className="min-w-0 flex-1 truncate">{g.principalLabel} <span className="text-xs text-muted-foreground">{g.principalDetail}</span></span>
                  <span className={cn('rounded px-1.5 py-0.5 text-[11px]', g.access === 'read' ? 'bg-emerald-500/10 text-emerald-300' : 'bg-sky-500/10 text-sky-300')}>{g.access === 'read' ? 'Read-only' : 'Full'}</span>
                </div>
              ))}
            </div>
          )}
        </section>

        <SettingsSection e={e} />

        <section className="space-y-2">
          <div className="flex items-center justify-between">
            <h3 className={sectionTitleCls}>Recent calls</h3>
            <Link to={`/gateway?tab=activity&endpoint=${e.id}`} className="text-xs text-primary hover:underline">All activity</Link>
          </div>
          {calls === null ? (
            <p className="text-xs text-muted-foreground">Loading…</p>
          ) : calls.items.length === 0 ? (
            <p className="text-xs text-muted-foreground">No calls yet.</p>
          ) : (
            <div className="rounded-xl border border-surface-border divide-y divide-surface-border/60">
              {calls.items.map((c) => <CallRow key={c.id} c={c} compact />)}
            </div>
          )}
        </section>

        {canManage && (
          <section className="flex flex-wrap gap-2 pt-2 border-t border-surface-border">
            <Button variant="outline" onClick={onEdit}><Pencil className="h-4 w-4" /> Edit settings</Button>
            <Button variant="outline" onClick={toggleEnabled} disabled={busy === 'enabled'}>{e.enabled ? 'Turn off' : 'Turn on'}</Button>
            {!e.builtIn && (
              <Button variant="outline" className="text-red-400" onClick={remove} disabled={busy === 'delete'}><Trash2 className="h-4 w-4" /> Delete</Button>
            )}
          </section>
        )}
      </div>
    </Sheet>
  );
}

function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
      onClick={() => { void navigator.clipboard?.writeText(text); setDone(true); setTimeout(() => setDone(false), 1500); }}
    >
      {done ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />} {done ? 'Copied' : label}
    </button>
  );
}

type Client = 'claude-ai' | 'claude-code' | 'gemini' | 'json' | 'curl';
const CLIENT_LABEL: Record<Client, string> = {
  'claude-ai': 'Claude app',
  'claude-code': 'Claude Code',
  gemini: 'Gemini CLI',
  json: 'Cursor / other (token)',
  curl: 'curl (token)',
};

function snippet(client: Client, e: GatewayEndpointView): string {
  const url = fullUrl(e);
  const name = `cerebro-${e.slug}`;
  const token = 'cbro_YOUR_TOKEN';
  switch (client) {
    case 'claude-ai':
      return `Settings → Connectors → Add custom connector\n  Name: Cerebro ${e.name}\n  URL:  ${url}\nThen Connect and sign in to Cerebro.`;
    case 'claude-code':
      return `claude mcp add --transport http ${name} ${url}\n# then run /mcp in Claude Code and sign in to Cerebro`;
    case 'gemini':
      return JSON.stringify({ mcpServers: { [name]: { httpUrl: url } } }, null, 2) + '\n// then, in Gemini CLI: /mcp auth ' + name;
    case 'json':
      return JSON.stringify({ mcpServers: { [name]: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2);
    case 'curl':
      return `curl -s ${url} \\\n  -H "Authorization: Bearer ${token}" \\\n  -H "Content-Type: application/json" \\\n  -H "Accept: application/json, text/event-stream" \\\n  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`;
  }
}

function ConnectSection({ e }: { e: GatewayEndpointView }) {
  const [client, setClient] = useState<Client>('claude-ai');
  const url = fullUrl(e);
  const text = snippet(client, e);
  return (
    <section className="space-y-2">
      <h3 className={sectionTitleCls}>Connect</h3>
      <div className="flex items-center gap-2 rounded-lg bg-background/60 border border-surface-border px-3 py-2">
        <code className="text-xs break-all flex-1">{url}</code>
        <CopyButton text={url} />
      </div>
      {e.builtIn && (
        <p className="text-xs text-muted-foreground">
          Also at <code className="break-all">{window.location.origin}/mcp</code>, Cerebro's original MCP address: same tools, grants and Activity log.
        </p>
      )}
      <div className="flex flex-wrap gap-1">
        {(Object.keys(CLIENT_LABEL) as Client[]).map((c) => (
          <button key={c} type="button" onClick={() => setClient(c)}
            className={cn('rounded-full px-2.5 py-0.5 text-xs', client === c ? 'bg-primary/20 text-foreground' : 'bg-muted text-muted-foreground hover:text-foreground')}>
            {CLIENT_LABEL[c]}
          </button>
        ))}
      </div>
      <div className="rounded-lg bg-background/60 border border-surface-border">
        <div className="flex justify-end px-3 pt-2"><CopyButton text={text} /></div>
        <pre className="text-xs px-3 pb-3 pt-1 overflow-x-auto whitespace-pre">{text}</pre>
      </div>
      <p className="text-xs text-muted-foreground">
        {client === 'json' || client === 'curl' ? (
          <>Replace <code>cbro_YOUR_TOKEN</code> with an <Link to="/settings/api-tokens" className="text-primary hover:underline">API token</Link>.
            Its owner, or the token itself, needs a grant on this endpoint.</>
        ) : (
          <>The app signs in to Cerebro on its own. The first time an app connects, you approve it on the sign-in screen (or
            under Callers), and the person signing in needs a grant on this endpoint.</>
        )}{' '}
        Cerebro&apos;s own tools are also limited to the signed-in person&apos;s permissions.
      </p>
    </section>
  );
}

function TargetsSection({ e, targets, canManage, busy, onAdd, onUpdate, onRemove }: {
  e: GatewayEndpointView;
  targets: GatewayTargetView[];
  canManage: boolean;
  busy: string | null;
  onAdd: (b: GatewayBindingInput) => void;
  onUpdate: (b: GatewayBindingView, body: Partial<GatewayBindingInput>) => void;
  onRemove: (b: GatewayBindingView) => void;
}) {
  const [pick, setPick] = useState('');
  const [alias, setAlias] = useState('');
  const hasCerebro = e.bindings.some((b) => b.kind === 'cerebro');
  const available = targets.filter((t) => !e.bindings.some((b) => b.targetId === t.id));
  const add = () => {
    if (!pick) return;
    onAdd(pick === '__cerebro' ? { kind: 'cerebro', alias: alias || undefined } : { kind: 'http', targetId: pick, alias: alias || undefined });
    setPick(''); setAlias('');
  };

  return (
    <section className="space-y-2">
      <h3 className={sectionTitleCls}>Targets</h3>
      {e.bindings.length === 0 && <p className="text-sm text-amber-300">No targets yet, so this endpoint offers no tools.</p>}
      <div className="rounded-xl border border-surface-border divide-y divide-surface-border/60">
        {e.bindings.map((b) => (
          <div key={b.id} className="px-3 py-2.5 space-y-2">
            <div className={cn('flex items-start gap-3', !b.enabled && 'opacity-60')}>
              <span className={cn('h-2 w-2 rounded-full shrink-0 mt-1.5', b.targetHealth ? HEALTH_DOT[b.targetHealth] : 'bg-sky-400')} />
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium">
                  {b.targetName} {!b.targetEnabled && <span className="text-xs font-normal text-amber-400">target disabled</span>}
                </p>
                <p className="text-xs text-muted-foreground">
                  {e.naming === 'prefixed' ? <>Tools named <code>{b.alias}__…</code></> : <>Tools keep their own names</>}
                  {b.kind === 'cerebro' && ' · runs as the caller, with the caller\'s permissions'}
                </p>
              </div>
              {canManage && (
                <button type="button" title="Remove from endpoint" className="text-muted-foreground hover:text-red-400" onClick={() => onRemove(b)}>
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>
            {canManage ? (
              <div className="flex items-center gap-3 pl-5">
                <select className="h-8 rounded-md border border-input bg-background/60 px-2 text-xs" value={b.mode} disabled={busy === `b:${b.id}`}
                  onChange={(ev) => onUpdate(b, { mode: ev.target.value as 'all' | 'selected' })}>
                  <option value="all">All approved tools</option>
                  <option value="selected">Only tools I tick</option>
                </select>
                <label className="flex items-center gap-1.5 text-xs">
                  <input type="checkbox" checked={b.enabled} disabled={busy === `b:${b.id}`} onChange={(ev) => onUpdate(b, { enabled: ev.target.checked })} /> On
                </label>
              </div>
            ) : (
              <p className="pl-5 text-xs text-muted-foreground">{b.mode === 'all' ? 'All approved tools' : 'Selected tools'}</p>
            )}
          </div>
        ))}
      </div>
      {canManage && (hasCerebro ? available.length > 0 : true) && (
        <div className="flex flex-wrap items-end gap-2">
          <div className="flex-1 min-w-[10rem]">
            <Label className="text-xs">Attach a target</Label>
            <select className={selectCls} value={pick} onChange={(ev) => setPick(ev.target.value)}>
              <option value="">Choose…</option>
              {!hasCerebro && <option value="__cerebro">Cerebro (its own tools)</option>}
              {available.map((t) => <option key={t.id} value={t.id}>{t.name}{t.enabled ? '' : ' (disabled)'}</option>)}
            </select>
          </div>
          <div className="w-36">
            <Label className="text-xs">Prefix</Label>
            <Input className="mt-1 h-9" value={alias} onChange={(ev) => setAlias(ev.target.value)} placeholder="auto" />
          </div>
          <Button onClick={add} disabled={!pick || busy === 'add'}>{busy === 'add' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />} Attach</Button>
        </div>
      )}
      {canManage && targets.length === 0 && hasCerebro && (
        <p className="text-xs text-muted-foreground">Add other MCP servers on the <Link to="/gateway?tab=targets" className="text-primary hover:underline">Targets</Link> tab to attach them here.</p>
      )}
    </section>
  );
}

function ToolsSection({ e, tools, canManage, busy, onSave }: {
  e: GatewayEndpointView;
  tools: GatewayResolvedTool[] | null;
  canManage: boolean;
  busy: string | null;
  onSave: (inputs: GatewayToolSettingInput[], key: string) => void;
}) {
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [showHidden, setShowHidden] = useState(true);
  const bindings = useMemo(() => new Map(e.bindings.map((b) => [b.id, b])), [e.bindings]);
  const key = (t: GatewayResolvedTool) => `${t.bindingId}:${t.toolName}`;

  if (tools === null) return <section><h3 className={sectionTitleCls}>Tools</h3><p className="text-xs text-muted-foreground mt-2">Loading…</p></section>;

  const offered = tools.filter((t) => t.exposed).length;
  const needle = q.trim().toLowerCase();
  const shown = tools.filter((t) => (showHidden || t.exposed) && (!needle || t.exposedName.toLowerCase().includes(needle) || t.toolName.toLowerCase().includes(needle) || t.description.toLowerCase().includes(needle)));

  const toggle = (t: GatewayResolvedTool) => onSave([{ bindingId: t.bindingId, toolName: t.toolName, exposed: !t.exposed }], key(t));

  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className={sectionTitleCls}>Tools · {offered} offered of {tools.length}</h3>
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <input type="checkbox" checked={showHidden} onChange={(ev) => setShowHidden(ev.target.checked)} /> Show hidden
        </label>
      </div>
      <p className="text-xs text-muted-foreground">
        As your account sees them. Only approved tools appear; a tool marked <span className="text-amber-300">confirm</span> needs
        <code> confirm: true</code> from the caller before it runs.
      </p>
      {tools.length > 8 && (
        <div className="relative">
          <Search className="h-3.5 w-3.5 absolute left-2.5 top-2.5 text-muted-foreground" />
          <Input className="h-8 pl-8 text-sm" value={q} onChange={(ev) => setQ(ev.target.value)} placeholder="Filter tools" />
        </div>
      )}
      <div className="rounded-xl border border-surface-border divide-y divide-surface-border/60 max-h-[32rem] overflow-y-auto">
        {shown.length === 0 && <p className="px-3 py-3 text-xs text-muted-foreground">No tools.</p>}
        {shown.map((t, i) => (
          <div key={key(t)}>
          {(i === 0 || shown[i - 1].bindingId !== t.bindingId) && (
            <div className="px-3 py-1.5 bg-surface-strip/60 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground sticky top-0 z-10">
              {bindings.get(t.bindingId)?.targetName ?? t.alias} · {tools.filter((x) => x.bindingId === t.bindingId && x.exposed).length} offered
            </div>
          )}
          <div className="px-3 py-2">
            <div className="flex items-start gap-3">
              {canManage && (
                <input type="checkbox" className="mt-1" checked={t.exposed} disabled={busy === key(t) || t.hiddenReason === 'binding_disabled' || t.hiddenReason === 'target_disabled'}
                  onChange={() => toggle(t)} aria-label={`Offer ${t.exposedName}`} />
              )}
              <div className={cn('min-w-0 flex-1', !t.exposed && 'opacity-60')}>
                <p className="text-sm font-mono break-all">
                  {t.exposedName}
                  {t.exposedName !== t.toolName && t.exposedName !== `${t.alias}__${t.toolName}` && (
                    <span className="ml-2 text-xs text-muted-foreground font-sans">renamed from {t.toolName}</span>
                  )}
                </p>
                <p className="text-xs text-muted-foreground line-clamp-2">{t.description || 'No description.'}</p>
                <div className="flex flex-wrap gap-1.5 mt-1">
                  {t.readOnly ? (
                    <span className="rounded bg-emerald-500/10 px-1.5 py-0.5 text-[11px] text-emerald-300">read-only</span>
                  ) : (
                    <span className="rounded bg-sky-500/10 px-1.5 py-0.5 text-[11px] text-sky-300">changes things</span>
                  )}
                  {t.destructive && <span className="rounded bg-red-500/10 px-1.5 py-0.5 text-[11px] text-red-300">destructive</span>}
                  {t.confirm && <span className="rounded bg-amber-400/10 px-1.5 py-0.5 text-[11px] text-amber-300">confirm</span>}
                  {t.hiddenReason && <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">{HIDDEN_LABEL[t.hiddenReason]}</span>}
                </div>
              </div>
              {canManage && (
                <button type="button" className="text-muted-foreground hover:text-foreground" title="Rename or change" onClick={() => setEditing(editing === key(t) ? null : key(t))}>
                  <Pencil className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
            {editing === key(t) && (
              <ToolEditor t={t} busy={busy === key(t)} onCancel={() => setEditing(null)}
                onSave={(s) => { onSave([{ bindingId: t.bindingId, toolName: t.toolName, ...s }], key(t)); setEditing(null); }} />
            )}
          </div>
          </div>
        ))}
      </div>
    </section>
  );
}

function ToolEditor({ t, busy, onSave, onCancel }: {
  t: GatewayResolvedTool;
  busy: boolean;
  onSave: (s: Omit<GatewayToolSettingInput, 'bindingId' | 'toolName'>) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(t.setting?.nameOverride ?? '');
  const [desc, setDesc] = useState(t.setting?.descriptionOverride ?? '');
  const [confirmIt, setConfirmIt] = useState(t.setting?.requireConfirm ?? false);
  return (
    <div className="mt-2 ml-6 space-y-2 rounded-lg bg-background/60 border border-surface-border p-3">
      <div>
        <Label className="text-xs">Name callers see</Label>
        <Input className="mt-1 h-8 font-mono text-sm" value={name} onChange={(ev) => setName(ev.target.value)} placeholder={t.exposedName} />
      </div>
      <div>
        <Label className="text-xs">Description</Label>
        <textarea className="mt-1 w-full rounded-md border border-input bg-background/60 px-2 py-1.5 text-sm" rows={3} value={desc}
          onChange={(ev) => setDesc(ev.target.value)} placeholder="Keep the target's description" />
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={confirmIt} onChange={(ev) => setConfirmIt(ev.target.checked)} />
        Always require confirm: true
      </label>
      <div className="flex gap-2">
        <Button size="sm" disabled={busy} onClick={() => onSave({ nameOverride: name.trim() || null, descriptionOverride: desc.trim() || null, requireConfirm: confirmIt })}>Save</Button>
        <Button size="sm" variant="outline" onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  );
}

function SettingsSection({ e }: { e: GatewayEndpointView }) {
  return (
    <section className="space-y-1.5">
      <h3 className={sectionTitleCls}>Settings</h3>
      <dl className="grid grid-cols-[auto,1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-muted-foreground">Tool names</dt>
        <dd>{e.naming === 'prefixed' ? 'Prefixed with the target (prefix__tool)' : 'As the target names them'}</dd>
        <dt className="text-muted-foreground">Writes</dt>
        <dd>{e.confirmWrites ? 'Tools from other targets that change things need confirm: true' : 'No extra confirm for other targets'}</dd>
        <dt className="text-muted-foreground">Rate limit</dt>
        <dd>{e.rateLimitPerMin ? `${e.rateLimitPerMin} calls a minute per caller` : 'None'}</dd>
        <dt className="text-muted-foreground">Largest result</dt>
        <dd>{e.maxResultBytes.toLocaleString()} bytes</dd>
        {e.instructions && (<><dt className="text-muted-foreground">Instructions</dt><dd className="whitespace-pre-wrap">{e.instructions}</dd></>)}
        <dt className="text-muted-foreground">Last call</dt>
        <dd>{ago(e.stats.lastCallAt)}</dd>
      </dl>
    </section>
  );
}

// ── Create / edit dialog ────────────────────────────────────────────

interface EndpointForm {
  id?: string;
  builtIn?: boolean;
  slug: string;
  name: string;
  description: string;
  instructions: string;
  naming: GatewayNaming;
  confirmWrites: boolean;
  rateLimitPerMin: string;
  maxResultBytes: string;
  enabled: boolean;
  slugTouched?: boolean;
}

const NEW_ENDPOINT: EndpointForm = {
  slug: '', name: '', description: '', instructions: '', naming: 'prefixed', confirmWrites: true, rateLimitPerMin: '120', maxResultBytes: '200000', enabled: true,
};

function toForm(e: GatewayEndpointView): EndpointForm {
  return {
    id: e.id, builtIn: e.builtIn, slug: e.slug, name: e.name, description: e.description ?? '', instructions: e.instructions ?? '',
    naming: e.naming, confirmWrites: e.confirmWrites, rateLimitPerMin: String(e.rateLimitPerMin), maxResultBytes: String(e.maxResultBytes),
    enabled: e.enabled, slugTouched: true,
  };
}

const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

function EndpointFormDialog({ form, setForm, onSaved }: {
  form: EndpointForm | null;
  setForm: (f: EndpointForm | null) => void;
  onSaved: (e: GatewayEndpointView, created: boolean) => void;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setError(null); }, [form?.id, form === null]);

  async function save() {
    if (!form) return;
    setSaving(true); setError(null);
    const body: GatewayEndpointInput = {
      slug: form.slug, name: form.name, description: form.description || null, instructions: form.instructions || null,
      naming: form.naming, confirmWrites: form.confirmWrites, enabled: form.enabled,
      rateLimitPerMin: Number(form.rateLimitPerMin), maxResultBytes: Number(form.maxResultBytes),
    };
    try {
      if (form.id) onSaved(await api.put<GatewayEndpointView>(`/api/gateway/endpoints/${form.id}`, body), false);
      else onSaved(await api.post<GatewayEndpointView>('/api/gateway/endpoints', body), true);
    } catch (x) {
      setError(x instanceof ApiError ? x.message : 'Failed to save.');
    } finally {
      setSaving(false);
    }
  }

  const origin = window.location.origin;
  return (
    <Dialog
      open={!!form}
      onClose={() => { if (!saving) setForm(null); }}
      title={form?.id ? 'Endpoint settings' : 'New endpoint'}
      description="A virtual MCP server with its own URL. Attach targets to it after you create it."
      footer={
        <>
          <Button variant="outline" onClick={() => setForm(null)} disabled={saving}>Cancel</Button>
          <Button onClick={save} disabled={saving}>{saving && <Loader2 className="h-4 w-4 animate-spin" />}{form?.id ? 'Save' : 'Create'}</Button>
        </>
      }
    >
      {form && (
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label>Name</Label>
            <Input value={form.name} placeholder="e.g. Home lab"
              onChange={(ev) => setForm({ ...form, name: ev.target.value, slug: form.slugTouched ? form.slug : slugify(ev.target.value) })} />
          </div>
          <div className="space-y-1.5">
            <Label>URL name</Label>
            <Input value={form.slug} disabled={form.builtIn} onChange={(ev) => setForm({ ...form, slug: ev.target.value.toLowerCase(), slugTouched: true })} placeholder="home-lab" />
            <p className="text-xs text-muted-foreground font-mono break-all">{origin}/gw/{form.slug || '…'}/mcp</p>
            {form.id && !form.builtIn && <p className="text-xs text-amber-300">Changing it breaks clients connected to the old URL.</p>}
          </div>
          <div className="space-y-1.5">
            <Label>Description</Label>
            <Input value={form.description} onChange={(ev) => setForm({ ...form, description: ev.target.value })} placeholder="Optional" />
          </div>
          <div className="space-y-1.5">
            <Label>Instructions for the model</Label>
            <textarea className="w-full rounded-md border border-input bg-background/60 px-2 py-1.5 text-sm" rows={3} value={form.instructions}
              onChange={(ev) => setForm({ ...form, instructions: ev.target.value })} placeholder="Optional. Sent to the client when it connects." />
          </div>
          <div className="space-y-1.5">
            <Label>Tool names</Label>
            <select className={selectCls} value={form.naming} onChange={(ev) => setForm({ ...form, naming: ev.target.value as GatewayNaming })}>
              <option value="prefixed">Prefixed with the target (home__turn_on)</option>
              <option value="bare">As the target names them (turn_on); duplicates hidden</option>
            </select>
          </div>
          <label className="flex items-start gap-3 text-sm">
            <input type="checkbox" className="h-4 w-4 mt-0.5" checked={form.confirmWrites} onChange={(ev) => setForm({ ...form, confirmWrites: ev.target.checked })} />
            <span>Tools from other targets that aren&apos;t read-only need <code>confirm: true</code><br />
              <span className="text-xs text-muted-foreground">Cerebro&apos;s own action tools always ask for it.</span></span>
          </label>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label>Calls a minute per caller</Label>
              <Input type="number" min={0} value={form.rateLimitPerMin} onChange={(ev) => setForm({ ...form, rateLimitPerMin: ev.target.value })} />
              <p className="text-xs text-muted-foreground">0 = no limit</p>
            </div>
            <div className="space-y-1.5">
              <Label>Largest result (bytes)</Label>
              <Input type="number" min={1000} value={form.maxResultBytes} onChange={(ev) => setForm({ ...form, maxResultBytes: ev.target.value })} />
            </div>
          </div>
          <label className="flex items-center gap-3 text-sm">
            <input type="checkbox" className="h-4 w-4" checked={form.enabled} onChange={(ev) => setForm({ ...form, enabled: ev.target.checked })} />
            On
          </label>
          {error && <p className="text-sm text-red-500">{error}</p>}
        </div>
      )}
    </Dialog>
  );
}
