import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ChevronDown, ChevronRight, Loader2, Lock, RefreshCw, ShieldAlert } from 'lucide-react';
import type { GatewayCallPage, GatewayCallView, GatewayEndpointView, GatewayFindingView, GatewayPiiSwitches, GatewayPrivacyStatus, GatewaySettings, GatewayTargetView } from '@cerebro/shared';
import { api, ApiError } from '@/lib/api';
import { useAuth } from '@/auth/AuthContext';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import { ago, panelCls, stripCls } from './ui';
import { ActionChip, ExceptionsEditor, GuardTestBox, PolicyFields } from './GuardPolicy';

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
  const [onlyFindings, setOnlyFindings] = useState(params.get('findings') === '1');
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
    if (onlyFindings) q.set('findings', '1');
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
  useEffect(() => { void load(); }, [endpointId, targetId, decision, onlyFindings]);

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Every request through the gateway, kept <RetentionSetting />. Results are never stored; arguments only as a short preview, with secrets removed before anything is written.
      </p>
      <CallLogPrivacy />
      <RecentFindings onShowCalls={() => setOnlyFindings(true)} />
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
        <select className={selCls} value={onlyFindings ? '1' : ''} onChange={(e) => setOnlyFindings(e.target.value === '1')} aria-label="Result scanning">
          <option value="">Any result</option>
          <option value="1">With scan findings</option>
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
        {c.findingCount > 0 && (
          <span className={cn('inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] shrink-0', SEV[c.findingSeverity ?? 'low'].cls)} title={`Result scanning found ${c.findingCount} thing${c.findingCount === 1 ? '' : 's'} (${c.findingSeverity}); ${GUARD_SAID[c.guardAction ?? 'logged'] ?? ''}`}>
            <ShieldAlert className="h-3 w-3" />{c.findingCount}
          </span>
        )}
        {c.redactions > 0 && (
          <span className="inline-flex items-center gap-1 text-[11px] text-sky-300 shrink-0" title={`${c.redactions} secret${c.redactions === 1 ? '' : 's'} or personal detail${c.redactions === 1 ? '' : 's'} removed before this was stored`}>
            <Lock className="h-3 w-3" />{c.redactions}
          </span>
        )}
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
          {c.errorText && (<><dt className="text-muted-foreground">Message</dt><dd className="whitespace-pre-wrap break-all"><Redacted text={c.errorText} /></dd></>)}
          {c.argsPreview != null && (
            <><dt className="text-muted-foreground">Arguments</dt><dd><pre className="whitespace-pre-wrap break-all font-mono text-[11px] bg-background/60 rounded p-2"><Redacted text={JSON.stringify(c.argsPreview, null, 2)} /></pre></dd></>
          )}
          {c.findingCount > 0 && (<><dt className="text-muted-foreground">Scan</dt><dd><CallFindings callId={c.id} action={c.guardAction} /></dd></>)}
          {c.guardAction === 'none' && (<><dt className="text-muted-foreground">Scan</dt><dd>Result scanned, nothing found</dd></>)}
          {c.redactions > 0 && (<><dt className="text-muted-foreground">Removed</dt><dd>{c.redactions} secret{c.redactions === 1 ? '' : 's'} or personal detail{c.redactions === 1 ? '' : 's'}, before this was stored</dd></>)}
        </dl>
      )}
    </div>
  );
}

const GUARD_SAID: Record<string, string> = {
  logged: 'only logged, the result was not changed',
  redacted: 'secrets or links were removed from the result',
  warned: 'the model was warned not to follow it',
  blocked: 'the result was withheld',
};

const SEV: Record<GatewayFindingView['severity'], { label: string; cls: string }> = {
  low: { label: 'Low', cls: 'bg-slate-500/15 text-slate-300' },
  medium: { label: 'Medium', cls: 'bg-amber-400/15 text-amber-300' },
  high: { label: 'High', cls: 'bg-red-500/15 text-red-300' },
};

const CATEGORY: Record<GatewayFindingView['category'], string> = {
  injection: 'Prompt injection',
  hidden_text: 'Hidden text',
  exfil_link: 'Data-leaking link',
  secret: 'Secret',
};

/** "ignore_instructions" → "ignore instructions"; secrets keep their type name. */
const ruleLabel = (r: string) => r.replace(/_/g, ' ');

/** One finding: severity, category and rule, count, and the excerpt (secrets masked). */
function FindingLine({ f, showWhere = false }: { f: GatewayFindingView; showWhere?: boolean }) {
  const s = SEV[f.severity];
  return (
    <div className="space-y-0.5">
      <div className="flex flex-wrap items-center gap-2">
        <span className={cn('rounded px-1.5 py-0.5 text-[10px] font-medium', s.cls)}>{s.label}</span>
        <ActionChip action={f.action} />
        <span className="font-medium">{CATEGORY[f.category] ?? f.category}</span>
        <span className="text-muted-foreground">{ruleLabel(f.ruleId)}{f.count > 1 ? ` ×${f.count}` : ''}</span>
        {showWhere && (
          <span className="text-muted-foreground">
            · <span className="font-mono">{f.toolName ?? '?'}</span>
            {f.via === 'agent' ? ` on ${f.targetName ?? 'a target'} (Computer agent)` : f.endpointSlug ? ` via /gw/${f.endpointSlug}` : ''}
            {f.via === 'endpoint' && f.targetName ? ` from ${f.targetName}` : ''} · {ago(f.at)}
          </span>
        )}
      </div>
      {f.excerpt && <div className="font-mono text-[11px] text-muted-foreground break-all bg-background/60 rounded px-2 py-1"><Redacted text={f.excerpt} /></div>}
    </div>
  );
}

/** A call's findings, loaded when the row is opened. */
function CallFindings({ callId, action }: { callId: string; action: string | null }) {
  const [items, setItems] = useState<GatewayFindingView[] | null>(null);
  useEffect(() => { api.get<GatewayFindingView[]>(`/api/gateway/calls/${callId}/findings`).then(setItems).catch(() => setItems([])); }, [callId]);
  if (items === null) return <span className="text-muted-foreground">Loading…</span>;
  return (
    <div className="space-y-2">
      <p className="text-muted-foreground">{GUARD_SAID[action ?? 'logged'] ? `${GUARD_SAID[action ?? 'logged'].replace(/^./, (x) => x.toUpperCase())}.` : ''}</p>
      {items.map((f) => <FindingLine key={f.id} f={f} />)}
    </div>
  );
}

/**
 * "Result scanning": the gateway default policy (endpoints without their own, and Computer
 * agents), agents' exceptions, a Test box, and the newest findings, collapsed to a one-line
 * summary of the last 7 days.
 */
export function RecentFindings({ onShowCalls }: { onShowCalls?: () => void }) {
  const { can } = useAuth();
  const manage = can('gateway:manage');
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<GatewayFindingView[] | null>(null);
  const [settings, setSettings] = useState<GatewaySettings | null>(null);
  const [draft, setDraft] = useState<Pick<GatewaySettings, 'guardPolicy' | 'guardExceptions'> | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    api.get<GatewayFindingView[]>('/api/gateway/findings?limit=100').then(setItems).catch(() => setItems([]));
    api.get<GatewaySettings>('/api/gateway/settings').then((s) => { setSettings(s); setDraft({ guardPolicy: s.guardPolicy, guardExceptions: s.guardExceptions }); }).catch(() => undefined);
  }, []);
  async function save() {
    if (!draft) return;
    setMsg(null);
    try {
      const s = await api.put<GatewaySettings>('/api/gateway/settings', draft);
      setSettings(s); setDraft({ guardPolicy: s.guardPolicy, guardExceptions: s.guardExceptions }); setMsg('Saved.');
    } catch (e) { setMsg(e instanceof ApiError ? e.message : 'Could not save.'); }
  }
  if (items === null) return null;
  const week = items.filter((f) => Date.now() - new Date(f.at).getTime() < 7 * 86_400_000);
  const high = week.filter((f) => f.severity === 'high').length;
  const dirty = !!(draft && settings && JSON.stringify(draft) !== JSON.stringify({ guardPolicy: settings.guardPolicy, guardExceptions: settings.guardExceptions }));
  return (
    <div className={panelCls}>
      <button type="button" className="w-full flex items-center gap-3 px-5 py-2.5 text-left" onClick={() => setOpen(!open)}>
        {open ? <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" /> : <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />}
        <ShieldAlert className={cn('h-4 w-4', high ? 'text-red-300' : week.length ? 'text-amber-300' : 'text-emerald-300')} />
        <span className="text-sm font-medium">Result scanning</span>
        <span className="text-xs text-muted-foreground truncate">
          {week.length ? `${week.length}${week.length === 100 ? '+' : ''} finding${week.length === 1 ? '' : 's'} in 7 days${high ? `, ${high} high` : ''}` : 'Nothing found in 7 days'}
        </span>
      </button>
      {open && (
        <div className="px-5 pb-4 pt-3 space-y-4 text-xs border-t border-surface-border">
          <p className="text-muted-foreground">
            Every tool result, through an endpoint or to a Computer agent, is checked before it is returned for text aimed at the model ("ignore previous instructions", "don't tell the user",
            chat-template tags, telling it to call one of the endpoint's tools), hidden text (invisible Unicode tag characters, zero-width runs, bidi overrides), images and links built to carry
            data out, and secrets. The policy decides what happens; low-severity findings are only logged.
            {onShowCalls && <> <button type="button" className="text-primary hover:underline" onClick={onShowCalls}>Show calls with findings</button></>}
          </p>
          {draft && (
            <div className="space-y-3 rounded-xl bg-background/40 p-4">
              <div className="text-sm font-medium">Default policy</div>
              <p className="text-muted-foreground">Used by every endpoint that has no policy of its own (Endpoint → Settings) and by Computer agents.</p>
              <PolicyFields policy={draft.guardPolicy} onChange={(p) => setDraft({ ...draft, guardPolicy: p })} disabled={!manage} />
              <div className="text-sm font-medium pt-2">Computer agent exceptions</div>
              <ExceptionsEditor value={draft.guardExceptions} onChange={(v) => setDraft({ ...draft, guardExceptions: v })} disabled={!manage} placeholder="upstream tool name, e.g. get_*" />
              {manage && (
                <div className="flex items-center gap-3">
                  <Button size="sm" onClick={() => void save()} disabled={!dirty}>Save default policy</Button>
                  {msg && <span className={msg === 'Saved.' ? 'text-emerald-400' : 'text-destructive'}>{msg}</span>}
                </div>
              )}
              <div className="text-sm font-medium pt-2">Test</div>
              <GuardTestBox />
            </div>
          )}
          {items.length === 0 ? <p className="text-muted-foreground">No findings yet.</p> : (
            <div className="space-y-3 max-h-[28rem] overflow-y-auto pr-1">
              {items.slice(0, 50).map((f) => <FindingLine key={f.id} f={f} showWhere />)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Text with each `[redacted:<type>]` (and the key-name `[redacted]`) shown as a small chip. */
function Redacted({ text }: { text: string }) {
  const parts = text.split(/(\[redacted(?::[a-z_]+)?\])/g);
  return (
    <>
      {parts.map((p, i) => {
        const m = /^\[redacted(?::([a-z_]+))?\]$/.exec(p);
        if (!m) return <span key={i}>{p}</span>;
        return (
          <span key={i} className="inline-flex items-center gap-0.5 rounded bg-sky-500/15 text-sky-300 px-1 font-sans text-[10px] align-baseline" title="Removed before this was stored">
            <Lock className="h-2.5 w-2.5" />{(m[1] ?? 'secret').replace(/_/g, ' ')}
          </span>
        );
      })}
    </>
  );
}

const PII_LABELS: { key: keyof GatewayPiiSwitches; label: string }[] = [
  { key: 'cards', label: 'Card numbers' },
  { key: 'ssn', label: 'Social Security numbers' },
  { key: 'phone', label: 'Phone numbers' },
  { key: 'email', label: 'Email addresses' },
];

/**
 * "Call log privacy": secrets are always removed from what the gateway stores about a call;
 * these switches add personal data. Shows rows still waiting for the re-scrub, with Re-scrub now.
 */
export function CallLogPrivacy() {
  const { can } = useAuth();
  const manage = can('gateway:manage');
  const [open, setOpen] = useState(false);
  const [st, setSt] = useState<GatewayPrivacyStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const load = () => api.get<GatewayPrivacyStatus>('/api/gateway/settings/privacy').then(setSt).catch(() => undefined);
  useEffect(() => { void load(); }, []);
  useEffect(() => {
    if (!st?.running) return;
    const t = setTimeout(() => void load(), 3000);
    return () => clearTimeout(t);
  }, [st]);

  async function toggle(key: keyof GatewayPiiSwitches, value: boolean) {
    if (!st) return;
    setErr(null);
    setBusy(true);
    try {
      await api.put<GatewaySettings>('/api/gateway/settings', { redactPii: { ...st.redactPii, [key]: value } });
      await load();
    } catch (e) { setErr(e instanceof ApiError ? e.message : 'Could not save.'); }
    finally { setBusy(false); }
  }
  async function rescrub() {
    setErr(null);
    try { setSt(await api.post<GatewayPrivacyStatus>('/api/gateway/settings/privacy/rescrub', {})); }
    catch (e) { setErr(e instanceof ApiError ? e.message : 'Could not start.'); }
  }

  if (!st) return null;
  const on = PII_LABELS.filter((p) => st.redactPii[p.key]).map((p) => p.label.toLowerCase());
  return (
    <div className={panelCls}>
      <button type="button" className="w-full flex items-center gap-3 px-5 py-2.5 text-left" onClick={() => setOpen(!open)}>
        {open ? <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" /> : <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />}
        <Lock className="h-4 w-4 text-sky-300" />
        <span className="text-sm font-medium">Call log privacy</span>
        <span className="text-xs text-muted-foreground truncate">
          Secrets always removed{on.length ? `; also ${on.join(', ')}` : ''}
          {st.running ? ' · re-scrubbing…' : st.pending ? ` · ${st.pending.toLocaleString()} older calls waiting for tonight's re-scrub` : ''}
        </span>
      </button>
      {open && (
        <div className="px-5 pb-4 pt-1 space-y-3 text-sm border-t border-surface-border">
          <p className="text-muted-foreground text-xs pt-3">
            Before a call is stored, its argument preview and message are scrubbed: known token formats (GitHub, AWS, Slack, Stripe, Google, OpenAI and Anthropic keys, JWTs, private keys),
            passwords and keys written as <span className="font-mono">password=…</span>, <span className="font-mono">Bearer …</span> or in a URL, and any value held in Cerebro's vault.
            The same scrub applies to gateway warnings in the server log and to audit entries. Each is replaced with a label such as <Redacted text="[redacted:github_token]" />.
          </p>
          <div>
            <div className="text-xs text-muted-foreground mb-1.5">Also remove personal data</div>
            <div className="flex flex-wrap gap-x-5 gap-y-2">
              {PII_LABELS.map((p) => (
                <label key={p.key} className={cn('inline-flex items-center gap-2', !manage && 'opacity-70')}>
                  <input type="checkbox" checked={st.redactPii[p.key]} disabled={!manage || busy} onChange={(e) => void toggle(p.key, e.target.checked)} />
                  {p.label}
                </label>
              ))}
            </div>
            <p className="text-xs text-muted-foreground mt-1.5">A change applies to new calls at once and to stored calls at the next re-scrub. Turning a switch off cannot bring back what was removed.</p>
          </div>
          <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
            <span>Rule set {st.rulesVersion}</span>
            <span>{st.pending ? `${st.pending.toLocaleString()} stored calls not yet scrubbed with the current rules` : 'All stored calls scrubbed with the current rules'}</span>
            {st.lastRun && <span>Last re-scrub {ago(st.lastRun.at)}: {st.lastRun.scanned.toLocaleString()} checked, {st.lastRun.changed.toLocaleString()} changed</span>}
            {manage && (
              <Button size="sm" variant="outline" className="h-7" disabled={st.running || !st.pending} onClick={() => void rescrub()}>
                {st.running && <Loader2 className="h-3.5 w-3.5 animate-spin" />} {st.running ? 'Re-scrubbing…' : 'Re-scrub now'}
              </Button>
            )}
          </div>
          {err && <p className="text-xs text-destructive">{err}</p>}
        </div>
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
