import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ChevronDown, ChevronRight, Loader2, RefreshCw } from 'lucide-react';
import type { GatewayCallPage, GatewayCallView, GatewayEndpointView, GatewaySettings, GatewayTargetView } from '@cerebro/shared';
import { api, ApiError } from '@/lib/api';
import { useAuth } from '@/auth/AuthContext';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import { ago, panelCls, stripCls } from './ui';

const DECISION: Record<GatewayCallView['decision'], { label: string; cls: string }> = {
  allowed: { label: 'OK', cls: 'bg-emerald-500/10 text-emerald-300' },
  denied: { label: 'Refused', cls: 'bg-amber-400/10 text-amber-300' },
  error: { label: 'Failed', cls: 'bg-red-500/10 text-red-300' },
};

const REASON: Record<string, string> = {
  needs_confirm: 'needed confirm: true',
  unknown_tool: 'tool not on this endpoint',
  rate_limited: 'over the rate limit',
  endpoint_disabled: 'endpoint off',
  no_access: 'account may not use the gateway',
  no_grant: 'no grant on this endpoint',
  grant_denies: 'grant does not allow this tool',
  wrong_audience: 'signed in for another endpoint',
  token_not_for_endpoint: 'token limited to other endpoints',
  no_act_as: 'machine client has no user to act as',
  target_unavailable: 'target down, not attempted',
};

const selCls = 'h-9 rounded-md border border-input bg-background/60 px-2 text-sm';

/** Every request through the gateway (tools/list and tools/call), newest first. Kept for the configured number of days (default 90). */
export function ActivityTab() {
  const [params] = useSearchParams();
  const [endpointId, setEndpointId] = useState(params.get('endpoint') ?? '');
  const [targetId, setTargetId] = useState('');
  const [decision, setDecision] = useState('');
  const [tool, setTool] = useState('');
  const [page, setPage] = useState<GatewayCallPage | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [endpoints, setEndpoints] = useState<GatewayEndpointView[]>([]);
  const [targets, setTargets] = useState<GatewayTargetView[]>([]);

  useEffect(() => {
    api.get<GatewayEndpointView[]>('/api/gateway/endpoints').then(setEndpoints).catch(() => undefined);
    api.get<GatewayTargetView[]>('/api/gateway/targets').then(setTargets).catch(() => undefined);
  }, []);

  const query = (before?: string) => {
    const q = new URLSearchParams({ limit: '100' });
    if (endpointId) q.set('endpointId', endpointId);
    if (targetId) q.set('targetId', targetId);
    if (decision) q.set('decision', decision);
    if (tool.trim()) q.set('tool', tool.trim());
    if (before) q.set('before', before);
    return `/api/gateway/calls?${q.toString()}`;
  };

  async function load() {
    setErr(null);
    try { setPage(await api.get<GatewayCallPage>(query())); }
    catch (e) { setErr(e instanceof ApiError ? e.message : 'Failed to load activity.'); setPage({ items: [], nextBefore: null }); }
  }
  async function more() {
    if (!page?.nextBefore) return;
    setLoadingMore(true);
    try {
      const next = await api.get<GatewayCallPage>(query(page.nextBefore));
      setPage({ items: [...page.items, ...next.items], nextBefore: next.nextBefore });
    } finally { setLoadingMore(false); }
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { void load(); }, [endpointId, targetId, decision]);

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Every request through the gateway, kept <RetentionSetting />. Results are never stored; arguments only as a short preview with secrets removed.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <select className={selCls} value={endpointId} onChange={(e) => setEndpointId(e.target.value)} aria-label="Endpoint">
          <option value="">All endpoints</option>
          {endpoints.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
        </select>
        <select className={selCls} value={targetId} onChange={(e) => setTargetId(e.target.value)} aria-label="Target">
          <option value="">All targets</option>
          {targets.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </select>
        <select className={selCls} value={decision} onChange={(e) => setDecision(e.target.value)} aria-label="Outcome">
          <option value="">Any outcome</option>
          <option value="allowed">OK</option>
          <option value="denied">Refused</option>
          <option value="error">Failed</option>
        </select>
        <form onSubmit={(e) => { e.preventDefault(); void load(); }} className="flex-1 min-w-[10rem]">
          <Input className="h-9" value={tool} onChange={(e) => setTool(e.target.value)} placeholder="Tool name, then Enter" />
        </form>
        <Button variant="outline" onClick={() => void load()}><RefreshCw className="h-4 w-4" /> Refresh</Button>
      </div>
      {err && <p className="text-sm text-destructive">{err}</p>}

      {page === null ? (
        <p className="text-muted-foreground flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</p>
      ) : page.items.length === 0 ? (
        <div className={`${panelCls} px-5 py-8 text-sm text-muted-foreground text-center`}>No calls match.</div>
      ) : (
        <div className={panelCls}>
          <div className={stripCls}>Calls</div>
          <div className="divide-y divide-surface-border/60">
            {page.items.map((c) => <CallRow key={c.id} c={c} targetName={targets.find((t) => t.id === c.targetId)?.name} />)}
          </div>
          {page.nextBefore && (
            <div className="px-5 py-3 border-t border-surface-border">
              <Button variant="outline" onClick={() => void more()} disabled={loadingMore}>{loadingMore && <Loader2 className="h-4 w-4 animate-spin" />} Older calls</Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** One call; click to see who, from where, and the argument preview. */
export function CallRow({ c, compact = false, targetName }: { c: GatewayCallView; compact?: boolean; targetName?: string }) {
  const [open, setOpen] = useState(false);
  const d = DECISION[c.decision];
  const what = c.method === 'tools/call' ? (c.toolName ?? 'tools/call') : c.method;
  const why = c.denyReason ? REASON[c.denyReason] ?? c.denyReason : c.decision === 'error' ? c.errorText : null;
  return (
    <div className={cn(compact ? 'px-3 py-2' : 'px-5 py-2.5')}>
      <button type="button" className="w-full flex items-center gap-3 text-left" onClick={() => setOpen(!open)}>
        {open ? <ChevronDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" /> : <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />}
        <span className={cn('rounded px-1.5 py-0.5 text-[11px] font-medium text-center shrink-0', compact ? 'w-14' : 'w-16', d.cls)}>{d.label}</span>
        <span className="min-w-0 flex-1">
          <span className={cn('truncate block', compact ? 'text-xs' : 'text-sm', c.method === 'tools/call' ? 'font-mono' : 'text-muted-foreground')}>{what}</span>
          {why && <span className="text-xs text-muted-foreground truncate block">{why}</span>}
        </span>
        {!compact && <span className="hidden md:block text-xs text-muted-foreground w-28 truncate">/gw/{c.endpointSlug}</span>}
        {!compact && <span className="hidden lg:block text-xs text-muted-foreground w-44 truncate">{c.userEmail ?? '—'}</span>}
        {!compact && <span className="text-xs text-muted-foreground tabular-nums w-16 text-right">{c.latencyMs != null ? `${c.latencyMs} ms` : ''}</span>}
        <span className={cn('text-xs text-muted-foreground tabular-nums text-right shrink-0', compact ? 'w-auto' : 'w-20')} title={new Date(c.at).toLocaleString()}>{ago(c.at)}</span>
      </button>
      {open && (
        <dl className="mt-2 ml-7 grid grid-cols-[auto,1fr] gap-x-4 gap-y-1 text-xs">
          <dt className="text-muted-foreground">When</dt><dd>{new Date(c.at).toLocaleString()}</dd>
          <dt className="text-muted-foreground">Endpoint</dt><dd className="font-mono">/gw/{c.endpointSlug}/mcp</dd>
          {c.upstreamTool && (<><dt className="text-muted-foreground">Ran</dt><dd className="font-mono">{c.upstreamTool}{c.targetId ? ` on ${targetName ?? 'a target'}` : ' (Cerebro)'}</dd></>)}
          <dt className="text-muted-foreground">Caller</dt>
          <dd>{c.userEmail ?? 'unknown'} · {c.principalType === 'token' ? 'API token' : c.principalType === 'oauth' ? `OAuth client ${c.clientId ?? ''}` : 'signed-in session'}</dd>
          {(c.ip || c.userAgent) && (<><dt className="text-muted-foreground">From</dt><dd className="break-all">{[c.ip, c.userAgent].filter(Boolean).join(' · ')}</dd></>)}
          {(c.reqBytes != null || c.resBytes != null) && (<><dt className="text-muted-foreground">Size</dt><dd>{c.reqBytes ?? 0} bytes in · {c.resBytes ?? 0} bytes out</dd></>)}
          {c.errorText && (<><dt className="text-muted-foreground">Message</dt><dd className="whitespace-pre-wrap break-all">{c.errorText}</dd></>)}
          {c.argsPreview != null && (
            <><dt className="text-muted-foreground">Arguments</dt><dd><pre className="whitespace-pre-wrap break-all font-mono text-[11px] bg-background/60 rounded p-2">{JSON.stringify(c.argsPreview, null, 2)}</pre></dd></>
          )}
        </dl>
      )}
    </div>
  );
}

/** "90 days", with a Change link for people who manage the gateway. Shared with the endpoint page. */
export function RetentionSetting() {
  const { can } = useAuth();
  const [days, setDays] = useState<number | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { api.get<GatewaySettings>('/api/gateway/settings').then((s) => setDays(s.callRetentionDays)).catch(() => undefined); }, []);

  async function save() {
    if (editing === null) return;
    setErr(null);
    try {
      const s = await api.put<GatewaySettings>('/api/gateway/settings', { callRetentionDays: Number(editing) });
      setDays(s.callRetentionDays);
      setEditing(null);
    } catch (e) { setErr(e instanceof ApiError ? e.message : 'Could not save.'); }
  }

  if (editing !== null) {
    return (
      <form className="inline-flex items-center gap-1.5 align-middle" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <Input type="number" min={1} max={730} className="h-7 w-20 text-sm" value={editing} onChange={(e) => setEditing(e.target.value)} aria-label="Days to keep calls" autoFocus />
        <span>days</span>
        <Button type="submit" size="sm" className="h-7">Save</Button>
        <Button type="button" size="sm" variant="outline" className="h-7" onClick={() => { setEditing(null); setErr(null); }}>Cancel</Button>
        {err && <span className="text-destructive">{err}</span>}
      </form>
    );
  }
  return (
    <>
      {days ?? '…'} days
      {can('gateway:manage') && days !== null && (
        <> (<button type="button" className="text-primary hover:underline" onClick={() => setEditing(String(days))}>change</button>)</>
      )}
    </>
  );
}
