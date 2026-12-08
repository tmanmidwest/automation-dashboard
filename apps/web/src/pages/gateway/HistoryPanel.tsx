import { useEffect, useMemo, useState } from 'react';
import { Download, Loader2, X } from 'lucide-react';
import type { GatewayCallPage, GatewayCallView, GatewayEndpointView, GatewayHistory, GatewayHistoryRange, GatewayTargetView } from '@cerebro/shared';
import { api, ApiError } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import { panelCls, stripCls } from './ui';
import { CallRow, RetentionSetting } from './ActivityTab';

/**
 * An endpoint's call history (endpoint page → Activity): a range, tool calls per hour or day
 * (click a bar to see only it), the most-called tools and the callers (click to filter), and the
 * matching calls grouped by day. Kept for the gateway's retention setting (default 90 days).
 */

const RANGES: { id: GatewayHistoryRange; label: string }[] = [
  { id: '24h', label: 'Last 24 hours' },
  { id: '7d', label: '7 days' },
  { id: '30d', label: '30 days' },
  { id: '90d', label: '90 days' },
];

const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
const REASON: Record<string, string> = {
  needs_confirm: 'needed confirm',
  unknown_tool: 'not on this endpoint',
  rate_limited: 'over the rate limit',
  no_grant: 'no grant',
  grant_denies: 'grant does not allow it',
  target_unavailable: 'target down',
};
const reasonText = (r: string | null) => (r ? REASON[r] ?? r : null);
const dayKey = (iso: string) => new Date(iso).toLocaleDateString('en-CA');
const dayLabel = (iso: string) => {
  const d = new Date(iso);
  const today = new Date();
  const yesterday = new Date(Date.now() - 86_400_000);
  const long = d.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
  if (dayKey(iso) === today.toLocaleDateString('en-CA')) return `Today, ${long}`;
  if (dayKey(iso) === yesterday.toLocaleDateString('en-CA')) return `Yesterday, ${long}`;
  return long;
};

export function HistoryPanel({ e }: { e: GatewayEndpointView }) {
  const [range, setRange] = useState<GatewayHistoryRange>('7d');
  const [tool, setTool] = useState<string | null>(null);
  const [caller, setCaller] = useState<{ key: string; label: string } | null>(null);
  const [bar, setBar] = useState<number | null>(null);
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  const [problems, setProblems] = useState(false);
  const [withLists, setWithLists] = useState(false);
  const [live, setLive] = useState(false);
  const [hist, setHist] = useState<GatewayHistory | null>(null);
  const [page, setPage] = useState<GatewayCallPage | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [targets, setTargets] = useState<GatewayTargetView[]>([]);
  useEffect(() => { api.get<GatewayTargetView[]>('/api/gateway/targets').then(setTargets).catch(() => undefined); }, []);

  const ranges = useMemo(() => {
    const days = hist?.retentionDays ?? 90;
    return days > 90 ? [...RANGES, { id: 'all' as const, label: `All ${days} days` }] : RANGES;
  }, [hist?.retentionDays]);

  // The selected bar's time window, if any.
  const win = useMemo(() => {
    if (bar === null || !hist?.buckets[bar]) return null;
    const start = hist.buckets[bar].start;
    const next = hist.buckets[bar + 1]?.start ?? hist.to;
    return { since: start, before: next };
  }, [bar, hist]);

  const listQuery = (before?: string) => {
    const p = new URLSearchParams({ endpointId: e.id, limit: '100' });
    if (!withLists) p.set('toolsOnly', '1');
    if (tool) p.set('toolExact', tool);
    if (caller) p.set('callerKey', caller.key);
    if (q) p.set('q', q);
    if (problems) p.set('decision', 'problems');
    const since = win?.since ?? hist?.from;
    if (since) p.set('since', since);
    const b = before ?? win?.before;
    if (b) p.set('before', b);
    return p;
  };

  async function loadHistory() {
    const p = new URLSearchParams({ range, tz: TZ });
    if (tool) p.set('tool', tool);
    if (caller) p.set('callerKey', caller.key);
    try { setHist(await api.get<GatewayHistory>(`/api/gateway/endpoints/${e.id}/history?${p.toString()}`)); }
    catch (x) { setErr(x instanceof ApiError ? x.message : 'Failed to load history.'); }
  }
  async function loadList() {
    if (!hist) return;
    try {
      setPage(await api.get<GatewayCallPage>(`/api/gateway/calls?${listQuery().toString()}`));
    } catch (x) { setErr(x instanceof ApiError ? x.message : 'Failed to load calls.'); }
  }
  async function more() {
    if (!page?.nextBefore) return;
    setLoadingMore(true);
    try {
      const next = await api.get<GatewayCallPage>(`/api/gateway/calls?${listQuery(page.nextBefore).toString()}`);
      setPage({ items: [...page.items, ...next.items], nextBefore: next.nextBefore });
    } finally { setLoadingMore(false); }
  }

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { setBar(null); void loadHistory(); }, [e.id, range, tool, caller?.key]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { void loadList(); }, [hist, bar, q, problems, withLists]);
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => { void loadHistory(); }, 10_000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, range, tool, caller?.key]);

  const csvHref = useMemo(() => {
    if (!hist) return '#';
    const p = listQuery();
    p.delete('limit');
    return `/api/gateway/calls.csv?${p.toString()}`;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hist, bar, q, problems, withLists, tool, caller]);

  const max = Math.max(1, ...(hist?.buckets.map((b) => b.ok + b.refused + b.failed) ?? [1]));
  const groups = useMemo(() => groupByDay(page?.items ?? []), [page]);
  const dayTotals = useMemo(() => {
    const m = new Map<string, { calls: number; refused: number; failed: number }>();
    if (hist?.bucket === 'day') for (const b of hist.buckets) m.set(dayKey(b.start), { calls: b.ok + b.refused + b.failed, refused: b.refused, failed: b.failed });
    return m;
  }, [hist]);
  const filterBits = [tool, caller?.label, win ? barLabel(hist!, bar!) : null].filter(Boolean) as string[];
  const fmtTick = (iso: string) => (hist?.bucket === 'hour'
    ? new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric' })
    : new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }));

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex max-w-full overflow-x-auto rounded-lg border border-surface-border bg-surface p-0.5" role="group" aria-label="Time range">
          {ranges.map((r) => (
            <button key={r.id} type="button" onClick={() => setRange(r.id)} aria-pressed={range === r.id}
              className={cn('whitespace-nowrap rounded-md px-3.5 py-1.5 text-sm', range === r.id ? 'bg-surface-border text-foreground' : 'text-muted-foreground hover:text-foreground')}>
              {r.label}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {filterBits.length > 0 && (
            <button type="button" onClick={() => { setTool(null); setCaller(null); setBar(null); }}
              className="inline-flex items-center gap-1.5 rounded-md bg-surface-border px-3 py-1.5 text-sm" aria-label="Clear filters">
              {filterBits.join(' · ')} <X className="h-3.5 w-3.5" />
            </button>
          )}
          <form onSubmit={(ev) => { ev.preventDefault(); setQ(text.trim()); }}>
            <Input className="h-9 w-64" value={text} onChange={(ev) => setText(ev.target.value)} placeholder="Search tool, caller or error" aria-label="Search calls" />
          </form>
          <a href={csvHref} download className="inline-flex items-center gap-1.5 h-9 rounded-md border border-surface-border px-3 text-sm text-muted-foreground hover:text-foreground">
            <Download className="h-4 w-4" /> Export CSV
          </a>
        </div>
      </div>
      {err && <p className="text-sm text-destructive">{err}</p>}

      <div className={panelCls}>
        <div className={cn(stripCls, 'flex flex-wrap items-center justify-between gap-2')}>
          <span>{hist?.bucket === 'hour' ? 'Tool calls per hour' : 'Tool calls per day'}</span>
          {hist && (
            <span className="normal-case tracking-normal font-normal">
              {hist.totals.calls.toLocaleString()} calls
              {hist.totals.refused > 0 && <> · <span className="text-amber-300">{hist.totals.refused} refused</span></>}
              {hist.totals.failed > 0 && <> · <span className="text-red-300">{hist.totals.failed} failed</span></>}
              {hist.totals.medianMs != null && <> · typical reply {hist.totals.medianMs} ms</>}
            </span>
          )}
        </div>
        {hist === null ? (
          <p className="px-5 py-10 text-sm text-muted-foreground flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</p>
        ) : (
          <>
            <div className="flex items-end gap-[3px] h-36 px-5 pt-4">
              {hist.buckets.map((b, i) => {
                const total = b.ok + b.refused + b.failed;
                const bad = b.refused + b.failed;
                return (
                  <button key={b.start} type="button" onClick={() => setBar(bar === i ? null : i)}
                    title={`${barLabel(hist, i)}: ${total} calls${bad ? `, ${bad} refused or failed` : ''}`}
                    aria-label={`${barLabel(hist, i)}: ${total} calls`}
                    className={cn('flex-1 min-w-0 h-full flex flex-col justify-end rounded-sm hover:bg-surface-strip/60', bar !== null && bar !== i && 'opacity-35')}>
                    {bad > 0 && <span className="block bg-amber-400 rounded-t-sm" style={{ height: `${(bad / max) * 100}%` }} />}
                    <span className={cn('block bg-sky-500/80', bad === 0 && 'rounded-t-sm')} style={{ height: `${(b.ok / max) * 100}%`, minHeight: total ? 2 : 0 }} />
                  </button>
                );
              })}
            </div>
            <div className="flex flex-wrap justify-between gap-2 px-5 pt-2 pb-3 text-xs text-muted-foreground">
              <span>{hist.buckets[0] ? fmtTick(hist.buckets[0].start) : ''}</span>
              <span className="flex gap-4">
                <span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm bg-sky-500/80" />OK</span>
                <span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm bg-amber-400" />Refused or failed</span>
              </span>
              <span>Now</span>
            </div>
          </>
        )}
      </div>

      <div className="flex flex-wrap items-start gap-5">
        <div className="flex-1 basis-72 max-w-sm space-y-5 min-w-0">
          <div className={panelCls}>
            <div className={stripCls}>Tools</div>
            {!hist ? null : hist.tools.length === 0 ? (
              <p className="px-5 py-4 text-sm text-muted-foreground">No tool calls in this range.</p>
            ) : hist.tools.map((t) => {
              const bad = t.refused + t.failed;
              return (
                <button key={t.name} type="button" onClick={() => setTool(tool === t.name ? null : t.name)} aria-pressed={tool === t.name}
                  className={cn('w-full text-left px-5 py-2.5 border-b border-surface-border/60 last:border-b-0 space-y-1.5 hover:bg-surface-strip/40', tool === t.name && 'bg-surface-strip')}>
                  <span className="flex justify-between gap-2 text-sm"><span className="font-mono truncate">{t.name}</span><span className="text-muted-foreground tabular-nums">{t.calls.toLocaleString()}</span></span>
                  <span className="block h-1 rounded bg-surface-border"><span className="block h-1 rounded bg-sky-500/80" style={{ width: `${(t.calls / hist.tools[0].calls) * 100}%` }} /></span>
                  <span className={cn('block text-xs', bad ? 'text-amber-300' : 'text-muted-foreground')}>
                    {bad ? [t.failed ? `${t.failed} failed` : null, t.refused ? `${t.refused} refused` : null].filter(Boolean).join(', ') + (t.reason ? `: ${reasonText(t.reason)}` : '') : 'All OK'}
                  </span>
                </button>
              );
            })}
          </div>
          <div className={panelCls}>
            <div className={stripCls}>Callers</div>
            {!hist ? null : hist.callers.length === 0 ? (
              <p className="px-5 py-4 text-sm text-muted-foreground">No callers in this range.</p>
            ) : hist.callers.map((c) => (
              <button key={c.key} type="button" onClick={() => setCaller(caller?.key === c.key ? null : { key: c.key, label: c.label })} aria-pressed={caller?.key === c.key}
                className={cn('w-full text-left px-5 py-2.5 border-b border-surface-border/60 last:border-b-0 flex justify-between gap-2 hover:bg-surface-strip/40', caller?.key === c.key && 'bg-surface-strip')}>
                <span className="min-w-0"><span className="block text-sm truncate">{c.label}</span><span className="block text-xs text-muted-foreground truncate">{c.detail}</span></span>
                <span className="text-sm text-muted-foreground tabular-nums">{c.calls.toLocaleString()}</span>
              </button>
            ))}
          </div>
        </div>

        <div className={cn(panelCls, 'flex-[3] basis-[32rem] min-w-0')}>
          <div className="flex flex-wrap items-center gap-4 px-5 py-2.5 border-b border-surface-border text-sm text-muted-foreground">
            <label className="inline-flex items-center gap-1.5"><input type="checkbox" checked={problems} onChange={(ev) => setProblems(ev.target.checked)} /> Only refused or failed</label>
            <label className="inline-flex items-center gap-1.5"><input type="checkbox" checked={withLists} onChange={(ev) => setWithLists(ev.target.checked)} /> Include tool-list requests</label>
            <label className="inline-flex items-center gap-1.5"><input type="checkbox" checked={live} onChange={(ev) => setLive(ev.target.checked)} /> Live</label>
          </div>
          {page === null ? (
            <p className="px-5 py-4 text-sm text-muted-foreground">Loading…</p>
          ) : page.items.length === 0 ? (
            <p className="px-5 py-8 text-sm text-muted-foreground text-center">No calls match.</p>
          ) : groups.map((g) => {
            const t = dayTotals.get(g.key);
            return (
              <div key={g.key}>
                <div className="flex justify-between gap-2 px-5 py-2 bg-surface-strip text-xs">
                  <span className="font-semibold">{dayLabel(g.items[0].at)}</span>
                  {t && <span className="text-muted-foreground">{t.calls} calls{t.refused ? ` · ${t.refused} refused` : ''}{t.failed ? ` · ${t.failed} failed` : ''}</span>}
                </div>
                <div className="divide-y divide-surface-border/60">
                  {g.items.map((c) => <CallRow key={c.id} c={c} targetName={targets.find((x) => x.id === c.targetId)?.name} />)}
                </div>
              </div>
            );
          })}
          <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3 border-t border-surface-border text-xs text-muted-foreground">
            <span>Calls are kept <RetentionSetting /></span>
            {page?.nextBefore && (
              <Button size="sm" variant="outline" onClick={() => void more()} disabled={loadingMore}>{loadingMore && <Loader2 className="h-4 w-4 animate-spin" />} Older calls</Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function groupByDay(items: GatewayCallView[]): { key: string; items: GatewayCallView[] }[] {
  const out: { key: string; items: GatewayCallView[] }[] = [];
  for (const c of items) {
    const k = dayKey(c.at);
    const last = out[out.length - 1];
    if (last && last.key === k) last.items.push(c);
    else out.push({ key: k, items: [c] });
  }
  return out;
}

function barLabel(h: GatewayHistory, i: number): string {
  const d = new Date(h.buckets[i].start);
  return h.bucket === 'hour'
    ? d.toLocaleString(undefined, { weekday: 'short', hour: 'numeric' })
    : d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}
