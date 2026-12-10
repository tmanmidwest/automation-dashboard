import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  AlertTriangle, Check, ChevronDown, ChevronRight, Copy, Globe, Loader2, Map as MapIcon, Plus, RefreshCw, Search, ShieldCheck, Undo2, X,
} from 'lucide-react';
import type {
  CoverageDecisionInput, CoverageMachine, CoverageOverview, CoverageReason, CoverageState, FabricEnrollmentDto,
} from '@cerebro/shared';
import { COVERAGE_REASON_LABEL } from '@cerebro/shared';
import { api, ApiError } from '@/lib/api';
import { useAuth } from '@/auth/AuthContext';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Dialog } from '@/components/ui/dialog';
import { Sheet } from '@/components/ui/sheet';
import { cn } from '@/lib/utils';
import { getAppTimeZone } from '@/lib/timezone';
import { fmtAgo, osLabel } from './health-ui';
import { InstallCommandBlock, ReinstallDialog, ReissueDialog } from '@/components/fabric/InstallCommand';

const REFRESH_MS = 60_000;

/** "Dec 10, 9:34 AM" in the app's time zone (America/Chicago by default). */
export function fmtWhen(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(undefined, { timeZone: getAppTimeZone(), month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

const snoozed = (m: CoverageMachine) => m.decision?.decision === 'later' && m.state !== 'managed';

interface Section {
  id: string;
  title: string;
  hint: string;
  tone: string;
  open: boolean;
  pick: (m: CoverageMachine) => boolean;
}

const SECTIONS: Section[] = [
  { id: 'needs', title: 'Should have an agent', hint: 'No agent, and Cerebro depends on it or you said so. Internet-facing first.', tone: 'text-amber-300', open: true,
    pick: (m) => m.state === 'needs_agent' && !snoozed(m) },
  { id: 'silent', title: 'Agent stopped reporting', hint: 'An agent was installed, but it has gone quiet.', tone: 'text-red-300', open: true,
    pick: (m) => m.state === 'agent_silent' && !snoozed(m) },
  { id: 'review', title: 'Worth a look', hint: 'Looks like a computer. Enroll it, or say it doesn’t need one.', tone: 'text-sky-300', open: true,
    pick: (m) => m.state === 'review' && !snoozed(m) },
  { id: 'snoozed', title: 'Reminding you later', hint: 'Hidden from the counts until the date shown.', tone: 'text-muted-foreground', open: false, pick: snoozed },
  { id: 'managed', title: 'Covered', hint: 'An agent reports from these.', tone: 'text-emerald-300', open: false, pick: (m) => m.state === 'managed' },
  { id: 'not_needed', title: 'Doesn’t need one', hint: 'Phones, TVs, cameras, IoT, appliances, or you said so.', tone: 'text-muted-foreground', open: false,
    pick: (m) => m.state === 'not_needed' && !snoozed(m) },
  { id: 'off', title: 'Off', hint: 'Stopped VMs and containers. Not counted.', tone: 'text-muted-foreground', open: false, pick: (m) => m.state === 'off' && !snoozed(m) },
  { id: 'gone', title: 'Gone', hint: 'No source has seen these for a day.', tone: 'text-muted-foreground', open: false, pick: (m) => m.state === 'gone' && !snoozed(m) },
];

const STATE_LABEL: Record<CoverageState, string> = {
  needs_agent: 'Should have an agent', agent_silent: 'Agent stopped reporting', review: 'Worth a look', managed: 'Covered',
  not_needed: 'Doesn’t need one', off: 'Off', gone: 'Gone',
};

/** Health → Coverage: machines on the network and whether a Health agent covers them. docs/health-coverage.md */
export function CoverageTab({ onCounts }: { onCounts?: (needs: number) => void }) {
  const { can } = useAuth();
  const manage = can('fabric:manage');
  const [data, setData] = useState<CoverageOverview | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [q, setQ] = useState('');
  const [openSec, setOpenSec] = useState<Record<string, boolean>>(() => Object.fromEntries(SECTIONS.map((s) => [s.id, s.open])));
  // ?m=<key> (from Posture, Act Now, the map or the digest email) opens that machine's panel.
  const [params, setParams] = useSearchParams();
  const [selKey, setSelKeyRaw] = useState<string | null>(() => params.get('m'));
  const setSelKey = (k: string | null) => {
    setSelKeyRaw(k);
    if (!k && params.get('m')) {
      const next = new URLSearchParams(params);
      next.delete('m');
      setParams(next, { replace: true });
    }
  };
  const [enrollFor, setEnrollFor] = useState<CoverageMachine | null>(null);
  const [reissueFor, setReissueFor] = useState<CoverageMachine | null>(null);
  const [reinstallFor, setReinstallFor] = useState<CoverageMachine | null>(null);
  const [note, setNote] = useState<string | null>(null);

  async function load(refresh = false) {
    setLoading(true);
    try {
      const d = refresh ? await api.post<CoverageOverview>('/api/machine-health/coverage/refresh') : await api.get<CoverageOverview>('/api/machine-health/coverage');
      setData(d);
      onCounts?.(d.counts.needs_agent);
      setErr(null);
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Failed to load coverage.');
    } finally { setLoading(false); }
  }
  useEffect(() => { load(); const t = setInterval(() => load(), REFRESH_MS); return () => clearInterval(t); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);

  function replace(m: CoverageMachine) {
    setData((d) => d && { ...d, machines: d.machines.map((x) => (x.key === m.key ? m : x)) });
    void load();
  }

  /** Drop the never-used pending agent; the row goes back to needing one. */
  async function cancelEnroll(m: CoverageMachine) {
    if (!m.enrolling) return;
    const msg = m.enrolling.installed
      ? `Cancel the agent for ${m.label}? The installer already ran there, so the agent will remove itself the next time it connects.`
      : `Cancel the agent for ${m.label}? Its install command stops working. You can enroll it again any time.`;
    if (!window.confirm(msg)) return;
    try {
      await api.delete(`/api/fabric/agents/${encodeURIComponent(m.enrolling.agentId)}`);
      await load(true);
    } catch (e) { window.alert(e instanceof ApiError ? e.message : 'Cancel failed.'); }
  }

  async function decide(m: CoverageMachine, input: CoverageDecisionInput, msg: string) {
    try {
      replace(await api.post<CoverageMachine>(`/api/machine-health/coverage/${encodeURIComponent(m.key)}/decision`, input));
      setNote(msg);
    } catch (e) { setNote(e instanceof ApiError ? e.message : 'That didn’t save.'); }
  }

  const query = q.trim().toLowerCase();
  const visible = useMemo(() => (data?.machines ?? []).filter((m) => !query
    || [m.label, m.what, m.network, m.deviceType, ...m.ips, ...m.macs, m.agent?.name].some((v) => v?.toLowerCase().includes(query))), [data, query]);
  const sel = data?.machines.find((m) => m.key === selKey) ?? null;
  const cov = data?.covered;
  const pct = cov && cov.total ? Math.round((cov.managed / cov.total) * 100) : null;

  return (
    <div className="space-y-4">
      {err && <div className="text-sm rounded-md px-3 py-2 border border-destructive/40 bg-destructive/10 text-destructive">{err}</div>}
      {note && (
        <div className="text-sm rounded-md px-3 py-2 border border-border bg-muted/40 flex items-center justify-between gap-2">
          <span>{note}</span>
          <button onClick={() => setNote(null)} className="text-muted-foreground hover:text-foreground"><X className="h-4 w-4" /></button>
        </div>
      )}
      {!data && !err && <p className="text-sm text-muted-foreground flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</p>}

      {data && (
        <>
          {/* Header strip: the one number, then counts per state. */}
          <div className="rounded-xl border border-border bg-card p-4 flex flex-wrap items-center gap-x-8 gap-y-3">
            <div>
              <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Servers covered</p>
              <p className="text-2xl font-semibold tabular-nums">
                {cov?.managed ?? 0} <span className="text-muted-foreground text-lg">of {cov?.total ?? 0}</span>
                {pct !== null && <span className={cn('ml-2 text-base', pct === 100 ? 'text-emerald-400' : pct >= 80 ? 'text-amber-300' : 'text-red-400')}>{pct}%</span>}
              </p>
            </div>
            {(['needs_agent', 'agent_silent', 'review'] as CoverageState[]).map((s) => (
              <div key={s}>
                <p className="text-[11px] uppercase tracking-wider text-muted-foreground">{STATE_LABEL[s]}</p>
                <p className={cn('text-xl font-semibold tabular-nums', data.counts[s] ? (s === 'review' ? 'text-sky-300' : s === 'agent_silent' ? 'text-red-300' : 'text-amber-300') : 'text-muted-foreground')}>{data.counts[s]}</p>
              </div>
            ))}
            <div className="ml-auto flex items-center gap-2">
              <div className="relative">
                <Search className="h-4 w-4 absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" />
                <Input className="pl-8 w-56" placeholder="Name, IP, MAC…" value={q} onChange={(e) => setQ(e.target.value)} />
              </div>
              <Button variant="outline" onClick={() => load(true)} disabled={loading}>
                <RefreshCw className={cn('h-4 w-4', loading && 'animate-spin')} /> Check now
              </Button>
            </div>
            <p className="basis-full text-xs text-muted-foreground">
              Every machine the <Link to="/map" className="underline">architecture map</Link> sees (UniFi, Proxmox, Docker, DNS), matched to Cerebro agents by MAC address first.
              {data.builtAt && <> Checked {fmtWhen(data.builtAt)}.</>}
              {data.note && <span className="text-amber-300"> {data.note}</span>}
            </p>
          </div>

          {SECTIONS.map((s) => {
            const rows = visible.filter(s.pick);
            if (!rows.length && !s.open) return null;
            const open = openSec[s.id] || (!!query && rows.length > 0);
            return (
              <section key={s.id} className="rounded-xl border border-border bg-card overflow-hidden">
                <button onClick={() => setOpenSec({ ...openSec, [s.id]: !openSec[s.id] })}
                  className="w-full flex items-center gap-2 px-4 py-2.5 bg-muted/50 border-b border-border text-left hover:bg-muted/70">
                  {open ? <ChevronDown className="h-4 w-4 text-muted-foreground" /> : <ChevronRight className="h-4 w-4 text-muted-foreground" />}
                  <span className={cn('font-semibold text-sm', s.tone)}>{s.title}</span>
                  <span className="rounded-full bg-background/60 px-2 text-xs tabular-nums">{rows.length}</span>
                  <span className="text-xs text-muted-foreground truncate hidden sm:inline">{s.hint}</span>
                </button>
                {open && (
                  rows.length
                    ? <div className="divide-y divide-border">{rows.map((m) => (
                        <MachineRow key={m.key} m={m} manage={manage} onOpen={() => setSelKey(m.key)} onEnroll={() => setEnrollFor(m)}
                          onUndo={() => decide(m, { decision: null }, `${m.label} is back to automatic.`)} />
                      ))}</div>
                    : <p className="px-4 py-3 text-sm text-muted-foreground">{s.id === 'needs' ? 'Nothing here. Every machine Cerebro depends on has an agent.' : 'Nothing here.'}</p>
                )}
              </section>
            );
          })}
        </>
      )}

      {sel && (
        <MachinePanel m={sel} manage={manage} onClose={() => setSelKey(null)} onEnroll={() => setEnrollFor(sel)}
          onReissue={() => setReissueFor(sel)} onReinstall={() => setReinstallFor(sel)} onCancelEnroll={() => cancelEnroll(sel)}
          onDecide={(input, msg) => decide(sel, input, msg)} />
      )}
      {reissueFor?.enrolling && (
        <ReissueDialog agentId={reissueFor.enrolling.agentId} name={reissueFor.label} onClose={() => { setReissueFor(null); void load(); }} />
      )}
      {reinstallFor?.agent && (
        <ReinstallDialog agentId={reinstallFor.agent.id} name={reinstallFor.agent.name} onClose={() => setReinstallFor(null)} />
      )}
      {enrollFor && (
        <EnrollDialog m={enrollFor} onClose={() => setEnrollFor(null)} onDone={(m) => { replace(m); }} />
      )}
    </div>
  );
}

function Chips({ m }: { m: CoverageMachine }) {
  return (
    <div className="flex flex-wrap gap-1">
      {m.exposed && <span className="inline-flex items-center gap-1 rounded bg-amber-500/20 text-amber-300 px-1.5 text-[11px]"><Globe className="h-3 w-3" /> Internet-facing</span>}
      {m.inGrace && <span className="rounded bg-sky-500/15 text-sky-300 px-1.5 text-[11px]" title="Newly seen. It counts once the grace period (24 hours by default) is over, giving you time to set it up.">New · not counted yet</span>}
      {m.enrolling && (m.enrolling.expired
        ? <span className="inline-flex items-center gap-1 rounded bg-amber-500/20 text-amber-300 px-1.5 text-[11px]" title="The install command was never used and has expired. Open the row to get a new one."><AlertTriangle className="h-3 w-3" /> Install command expired</span>
        : <span className="inline-flex items-center gap-1 rounded bg-primary/15 text-primary px-1.5 text-[11px]"><Loader2 className="h-3 w-3 animate-spin" /> Waiting for the agent…</span>)}
      {m.evidence.slice(0, 4).map((e, i) => (
        <span key={i} className="rounded border border-border bg-background/50 px-1.5 text-[11px] text-muted-foreground" title={e.text}>{e.source}</span>
      ))}
    </div>
  );
}

function MachineRow({ m, manage, onOpen, onEnroll, onUndo }: { m: CoverageMachine; manage: boolean; onOpen: () => void; onEnroll: () => void; onUndo: () => void }) {
  const navigate = useNavigate();
  const sub = [m.what, m.ips[0], m.network].filter(Boolean).join(' · ');
  let action: React.ReactNode = null;
  if (m.state === 'managed' && m.agent) action = <Button size="sm" variant="ghost" onClick={(e) => { e.stopPropagation(); navigate(`/health/${m.agent!.id}`); }}>Open</Button>;
  else if (m.state === 'agent_silent' && m.agent) action = <Button size="sm" variant="outline" onClick={(e) => { e.stopPropagation(); navigate(`/health/${m.agent!.id}`); }}>Check agent</Button>;
  else if (manage && m.decision) action = <Button size="sm" variant="ghost" onClick={(e) => { e.stopPropagation(); onUndo(); }}><Undo2 className="h-4 w-4" /> Undo</Button>;
  else if (manage && !m.enrolling && (m.state === 'needs_agent' || m.state === 'review')) action = (
    <Button size="sm" variant={m.state === 'needs_agent' ? 'default' : 'outline'} onClick={(e) => { e.stopPropagation(); onEnroll(); }}><Plus className="h-4 w-4" /> Enroll</Button>
  );
  return (
    <div onClick={onOpen} className="px-4 py-2.5 flex flex-col md:flex-row md:items-center gap-2 hover:bg-muted/30 cursor-pointer">
      <div className="min-w-0 md:w-72 shrink-0">
        <div className="font-medium truncate flex items-center gap-1.5">
          {m.state === 'managed' && <ShieldCheck className="h-3.5 w-3.5 text-emerald-400 shrink-0" />}
          {m.state === 'agent_silent' && <AlertTriangle className="h-3.5 w-3.5 text-red-400 shrink-0" />}
          {m.label}
        </div>
        <div className="text-xs text-muted-foreground truncate">{sub || '—'}</div>
      </div>
      <div className="flex-1 min-w-0 space-y-1">
        <p className="text-xs text-muted-foreground truncate">
          {m.why}
          {m.decision && m.decision.decision !== 'later' && m.decision.setBy && <> · {m.decision.setBy}</>}
          {m.decision?.reason && <> · {COVERAGE_REASON_LABEL[m.decision.reason]}</>}
        </p>
        <Chips m={m} />
      </div>
      <div className="text-xs text-muted-foreground md:w-40 shrink-0 tabular-nums md:whitespace-nowrap" title={`Last seen ${fmtWhen(m.lastSeenAt)}`}>
        {m.state === 'managed' && m.agent ? (m.agent.online ? 'Reporting' : `Agent ${fmtAgo(m.agent.lastSeenAt)}`) : m.state === 'gone' ? `Seen ${fmtWhen(m.lastSeenAt)}` : `Since ${fmtWhen(m.stateSince)}`}
      </div>
      <div className="shrink-0 md:w-28 flex md:justify-end">{action}</div>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[110px_1fr] gap-2 text-sm py-1">
      <span className="text-muted-foreground">{label}</span>
      <span className="min-w-0 break-words">{children}</span>
    </div>
  );
}

function MachinePanel({ m, manage, onClose, onEnroll, onDecide, onReissue, onReinstall, onCancelEnroll }: {
  m: CoverageMachine; manage: boolean; onClose: () => void; onEnroll: () => void; onDecide: (input: CoverageDecisionInput, msg: string) => void;
  onReissue: () => void; onReinstall: () => void; onCancelEnroll: () => void;
}) {
  const navigate = useNavigate();
  const [reason, setReason] = useState<CoverageReason>('appliance');
  const unmanaged = m.state !== 'managed' && m.state !== 'agent_silent';
  return (
    <Sheet open onClose={onClose} title={m.label} description={`${STATE_LABEL[m.state]}. ${m.why}.`}>
      <div className="space-y-5">
        <div className="rounded-lg border border-border bg-background/40 p-3">
          <Field label="What">{m.what ?? m.deviceType ?? '—'}</Field>
          <Field label="Address">{m.ips.join(', ') || '—'}</Field>
          <Field label="MAC">{m.macs.join(', ') || '—'}</Field>
          <Field label="Network">{m.network ?? '—'}</Field>
          {m.deviceType && <Field label="Looks like">{m.deviceType}</Field>}
          <Field label="First seen">{fmtWhen(m.firstSeenAt)}</Field>
          <Field label="Last seen">{fmtWhen(m.lastSeenAt)}</Field>
          {m.exposed && <Field label="Internet"><span className="text-amber-300">Reachable from the internet</span> (see Posture → Exposure)</Field>}
        </div>

        <div>
          <h3 className="text-xs uppercase tracking-wider text-muted-foreground mb-2">How Cerebro knows it exists</h3>
          <ul className="space-y-1 text-sm">
            {m.evidence.map((e, i) => <li key={i} className="flex gap-2"><span className="font-medium">{e.source}</span><span className="text-muted-foreground">{e.text}</span></li>)}
          </ul>
          {m.nodeId && (
            <Button variant="link" className="px-0 h-auto mt-1" onClick={() => navigate(`/map?node=${encodeURIComponent(m.nodeId!)}`)}><MapIcon className="h-4 w-4" /> Show on map</Button>
          )}
        </div>

        {m.agent && (
          <div>
            <h3 className="text-xs uppercase tracking-wider text-muted-foreground mb-2">Agent</h3>
            <div className="rounded-lg border border-border bg-background/40 p-3">
              <Field label="Agent"><Link to={`/health/${m.agent.id}`} className="underline">{m.agent.name}</Link></Field>
              <Field label="Status">{m.agent.online ? 'Reporting' : `Last seen ${fmtWhen(m.agent.lastSeenAt)}`}</Field>
              <Field label="Matched by">{{ mac: 'Same MAC address', ip: 'Same LAN address', name: 'Same hostname', enroll: 'Enrolled from Coverage', self: 'Agent only (no network source sees it)' }[m.agent.matchedBy]}</Field>
              {m.agent.agentVersion && <Field label="Version">{m.agent.agentVersion}</Field>}
            </div>
            {m.state === 'agent_silent' && (
              <p className="text-xs text-muted-foreground mt-2">
                Restart its service, or use Reinstall agent to get a fresh install command. If the machine is gone, remove the agent from Fabric and this row goes away.
              </p>
            )}
            {manage && (
              <Button size="sm" variant={m.state === 'agent_silent' ? 'default' : 'outline'} className="mt-2" onClick={onReinstall}>
                <RefreshCw className="h-4 w-4" /> Reinstall agent
              </Button>
            )}
          </div>
        )}

        {manage && unmanaged && (
          <div className="space-y-3">
            <h3 className="text-xs uppercase tracking-wider text-muted-foreground">Decide</h3>
            {m.enrolling
              ? <WaitingBox e={m.enrolling} onReissue={onReissue} onCancel={onCancelEnroll} />
              : <Button className="w-full" onClick={onEnroll}><Plus className="h-4 w-4" /> Enroll this machine</Button>}
            {m.decision ? (
              <div className="rounded-lg border border-border bg-background/40 p-3 text-sm flex items-center justify-between gap-2">
                <span>
                  {m.decision.decision === 'needs_agent' ? 'You said it needs an agent' : m.decision.decision === 'not_needed' ? `You said it doesn’t need one${m.decision.reason ? ` (${COVERAGE_REASON_LABEL[m.decision.reason]})` : ''}` : `Reminding you ${fmtWhen(m.decision.until)}`}
                  {m.decision.setBy && <span className="text-muted-foreground"> · {m.decision.setBy}, {fmtWhen(m.decision.setAt)}</span>}
                </span>
                <Button size="sm" variant="ghost" onClick={() => onDecide({ decision: null }, `${m.label} is back to automatic.`)}><Undo2 className="h-4 w-4" /> Undo</Button>
              </div>
            ) : (
              <>
                <div className="flex gap-2">
                  <select value={reason} onChange={(e) => setReason(e.target.value as CoverageReason)} className="h-9 flex-1 rounded-md border border-border bg-card px-2 text-sm">
                    {(Object.keys(COVERAGE_REASON_LABEL) as CoverageReason[]).map((r) => <option key={r} value={r}>{COVERAGE_REASON_LABEL[r]}</option>)}
                  </select>
                  <Button size="sm" variant="outline" onClick={() => onDecide({ decision: 'not_needed', reason }, `${m.label}: doesn’t need an agent.`)}>Doesn&rsquo;t need one</Button>
                </div>
                <div className="flex flex-wrap gap-2">
                  {m.state !== 'needs_agent' && <Button size="sm" variant="outline" onClick={() => onDecide({ decision: 'needs_agent' }, `${m.label} now counts as needing an agent.`)}>Needs an agent</Button>}
                  <Button size="sm" variant="ghost" onClick={() => onDecide({ decision: 'later', days: 7 }, `${m.label}: reminding you in 7 days.`)}>Remind me in 7 days</Button>
                  <Button size="sm" variant="ghost" onClick={() => onDecide({ decision: 'later', days: 30 }, `${m.label}: reminding you in 30 days.`)}>30 days</Button>
                </div>
              </>
            )}
          </div>
        )}
        <p className="text-[11px] text-muted-foreground">Rule: {m.rule} · key {m.key}</p>
      </div>
    </Sheet>
  );
}

function WaitingBox({ e, onReissue, onCancel }: { e: NonNullable<CoverageMachine['enrolling']>; onReissue: () => void; onCancel: () => void }) {
  return (
    <div className={cn('rounded-lg border p-3 space-y-2', e.expired ? 'border-amber-500/40 bg-amber-500/10' : 'border-border bg-background/40')}>
      {e.expired ? (
        <p className="text-sm flex items-start gap-2 text-amber-200"><AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
          <span>The install command from {fmtWhen(e.since)} was never used and has expired{e.expiresAt ? ` (${fmtWhen(e.expiresAt)})` : ''}. Get a new one to try again.</span></p>
      ) : e.installed ? (
        <p className="text-sm flex items-start gap-2"><Loader2 className="h-4 w-4 mt-0.5 animate-spin shrink-0" />
          <span>The installer ran, but the agent hasn&rsquo;t connected yet (since {fmtWhen(e.since)}). Check the installer&rsquo;s output on the machine, or run a new command.</span></p>
      ) : (
        <p className="text-sm flex items-start gap-2"><Loader2 className="h-4 w-4 mt-0.5 animate-spin shrink-0" />
          <span>Waiting for the agent to check in (command made {fmtWhen(e.since)}{e.expiresAt ? `, works until ${fmtWhen(e.expiresAt)}` : ''}).</span></p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant={e.expired ? 'default' : 'outline'} onClick={onReissue}><Copy className="h-4 w-4" /> Show install command again</Button>
        <Button size="sm" variant="ghost" onClick={onCancel}><X className="h-4 w-4" /> Cancel enrollment</Button>
      </div>
    </div>
  );
}

function CopyBtn({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <Button variant="ghost" size="icon" className="h-8 w-8 shrink-0" title="Copy"
      onClick={async () => { try { await navigator.clipboard.writeText(text); setDone(true); setTimeout(() => setDone(false), 1500); } catch { /* clipboard blocked */ } }}>
      {done ? <Check className="h-4 w-4 text-emerald-400" /> : <Copy className="h-4 w-4" />}
    </Button>
  );
}

function EnrollDialog({ m, onClose, onDone }: { m: CoverageMachine; onClose: () => void; onDone: (m: CoverageMachine) => void }) {
  const [name, setName] = useState(m.label);
  const [os, setOs] = useState<'linux' | 'windows' | 'darwin'>((m.osGuess as 'linux' | 'windows' | 'darwin') ?? 'linux');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [res, setRes] = useState<FabricEnrollmentDto | null>(null);
  async function create() {
    setBusy(true); setErr(null);
    try {
      const r = await api.post<{ machine: CoverageMachine; enrollment: FabricEnrollmentDto }>(`/api/machine-health/coverage/${encodeURIComponent(m.key)}/enroll`, { name, os });
      setRes(r.enrollment);
      onDone(r.machine);
    } catch (e) { setErr(e instanceof ApiError ? e.message : 'Enroll failed.'); } finally { setBusy(false); }
  }
  const ip = m.ips[0];
  return (
    <Dialog open onClose={onClose} size="lg" title={`Enroll ${m.label}`}
      description={res ? 'Run this on the machine. The token is shown once and expires in 1 hour.' : 'Makes a Cerebro agent for this machine (same as Fabric → Add machine) and gives you the one-line installer.'}
      footer={res ? <Button onClick={onClose}>Done</Button> : <><Button variant="ghost" onClick={onClose}>Cancel</Button><Button onClick={create} disabled={busy || !name.trim()}>{busy && <Loader2 className="h-4 w-4 animate-spin" />} Create install command</Button></>}>
      <div className="space-y-4">
        {err && <div className="text-sm rounded-md px-3 py-2 border border-destructive/40 bg-destructive/10 text-destructive">{err}</div>}
        {!res ? (
          <>
            <div>
              <Label htmlFor="en-name">Name</Label>
              <Input id="en-name" value={name} onChange={(e) => setName(e.target.value)} className="mt-1" />
            </div>
            <div>
              <Label htmlFor="en-os">Operating system</Label>
              <select id="en-os" value={os} onChange={(e) => setOs(e.target.value as typeof os)} className="mt-1 h-9 w-full rounded-md border border-border bg-card px-2 text-sm">
                {(['linux', 'darwin', 'windows'] as const).map((o) => <option key={o} value={o}>{osLabel(o)}</option>)}
              </select>
              <p className="text-xs text-muted-foreground mt-1">
                Guessed from {m.evidence[0]?.source ?? 'the network'}. {m.kind === 'pve_node' && 'The agent runs on the Proxmox host itself; OS updates there use the Proxmox-aware path.'}
              </p>
            </div>
          </>
        ) : (
          <>
            <InstallCommandBlock enrollment={res}
              hint={ip && os !== 'windows' ? <p className="text-xs text-muted-foreground mt-1">For example: <code className="font-mono">ssh {ip}</code>, then paste it.</p> : undefined} />
            <p className="text-sm text-muted-foreground">This row shows &ldquo;Waiting for the agent&hellip;&rdquo; and turns Covered as soon as the agent checks in. If you need the command again, open the row and use &ldquo;Show install command again&rdquo;.</p>
          </>
        )}
      </div>
    </Dialog>
  );
}
