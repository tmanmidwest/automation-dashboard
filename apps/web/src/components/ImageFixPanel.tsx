import { useEffect, useState } from 'react';
import { CheckCircle2, CircleDashed, ExternalLink, Loader2, MinusCircle, XCircle } from 'lucide-react';
import {
  IMAGE_FIX_LAYER_LABEL,
  type ImageFix,
  type ImageFixRisk,
  type ImageFixRun,
  type ImageFixVuln,
  type Permission,
} from '@cerebro/shared';
import { api } from '@/lib/api';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';

/**
 * A fix card on Act Now (docs/act-now.md#fix-cards): the suggested fix and its risk, where
 * the problems live, every serious CVE with its package, what to check, and the Update
 * button (back up first, recreate with a fresh pull, rescan).
 */

const RISK_LABEL: Record<ImageFixRisk, string> = { low: 'Low risk', medium: 'Medium risk', high: 'High risk', unknown: 'Risk unknown' };
const RISK_CLASS: Record<ImageFixRisk, string> = {
  low: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
  medium: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
  high: 'bg-red-500/15 text-red-700 dark:text-red-300',
  unknown: 'bg-muted text-muted-foreground',
};
const ACTION_LABEL: Record<ImageFix['plan']['action'], string> = {
  refresh: 'Newer image published',
  'newer-tag': 'Needs a newer tag or rebuild',
  wait: 'No fix published yet',
  investigate: 'Needs a look',
};
const SHOW = 10;

interface BackupPlan {
  stacks: { instanceId: string; host: string; stack: string; policyId: string | null; target: string | null }[];
  loose: string[];
}

const nvd = (id: string) => (id.startsWith('GHSA-') ? `https://github.com/advisories/${id}` : `https://nvd.nist.gov/vuln/detail/${encodeURIComponent(id)}`);

export function ImageFixPanel({ fix, can, onDone }: { fix: ImageFix; can: (p: Permission) => boolean; onDone: () => void }) {
  const [all, setAll] = useState(false);
  const updatable = fix.containers.filter((c) => c.updatable);
  const vulns = all ? fix.vulns : fix.vulns.slice(0, SHOW);
  const layers = (['base', 'product', 'app'] as const).filter((l) => fix.counts[l] > 0);

  return (
    <>
      <section className="flex flex-col gap-2">
        <h3 className="text-[11px] uppercase tracking-wider text-muted-foreground font-semibold">Suggested fix</h3>
        <div className="flex flex-wrap gap-1.5 text-[11px] font-semibold">
          <span className="rounded-full bg-muted px-2 py-0.5">{ACTION_LABEL[fix.plan.action]}</span>
          <span className={cn('rounded-full px-2 py-0.5', RISK_CLASS[fix.plan.risk])}>{RISK_LABEL[fix.plan.risk]}</span>
        </div>
        <p className="text-sm leading-relaxed max-w-prose">{fix.plan.summary}</p>
        <p className="text-xs text-muted-foreground max-w-prose">{fix.plan.riskWhy}</p>
      </section>

      <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-md border border-border bg-border text-sm">
        <Fact label="Problems live in" value={layers.length ? layers.map((l) => `${IMAGE_FIX_LAYER_LABEL[l]} (${fix.counts[l]})`).join(', ') : 'Not known yet'} />
        <Fact label="Found" value={[fix.counts.kev && `${fix.counts.kev} known-exploited`, fix.counts.critical && `${fix.counts.critical} critical`, fix.counts.high && `${fix.counts.high} high`].filter(Boolean).join(', ') || 'None serious'} />
        <Fact label="Base system" value={fix.os ? `${fix.os}${fix.osEnded ? ' (end of life)' : ''}` : 'Unknown'} />
        <Fact label="App version" value={fix.appVersion ?? (fix.tag ? `tag ${fix.tag}` : 'Unknown')} />
      </dl>
      {fix.sourceUrl && (
        <a href={fix.sourceUrl} target="_blank" rel="noreferrer" className="self-start text-xs text-accent hover:underline inline-flex items-center gap-1">
          Source and release notes <ExternalLink className="h-3 w-3" />
        </a>
      )}

      {!!fix.vulns.length && (
        <section className="flex flex-col gap-1.5">
          <h3 className="text-[11px] uppercase tracking-wider text-muted-foreground font-semibold">What we found</h3>
          <div className="rounded-md border border-border divide-y divide-border">
            {vulns.map((v) => <VulnRow key={`${v.id}|${v.pkg}`} v={v} />)}
          </div>
          {fix.vulns.length > SHOW && (
            <Button variant="ghost" size="sm" className="self-start -ml-2 h-7 text-xs" onClick={() => setAll(!all)}>
              {all ? 'Show fewer' : `Show all ${fix.vulns.length}`}
            </Button>
          )}
        </section>
      )}

      {!!fix.plan.checks.length && (
        <section className="flex flex-col gap-1">
          <h3 className="text-[11px] uppercase tracking-wider text-muted-foreground font-semibold">Things to check</h3>
          <ul className="list-disc pl-5 text-sm leading-relaxed flex flex-col gap-1 max-w-prose">
            {fix.plan.checks.map((c) => <li key={c}>{c}</li>)}
          </ul>
        </section>
      )}

      {!!updatable.length && can('connectors:action') && <UpdateBox fix={fix} can={can} onDone={onDone} />}
    </>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="bg-muted/40 px-3 py-2 min-w-0">
      <dt className="text-[10.5px] uppercase tracking-wider text-muted-foreground">{label}</dt>
      <dd className="font-medium break-words">{value}</dd>
    </div>
  );
}

function VulnRow({ v }: { v: ImageFixVuln }) {
  return (
    <div className="px-3 py-2 min-w-0 text-sm">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <a href={nvd(v.id)} target="_blank" rel="noreferrer" className="font-mono text-xs hover:underline">{v.id}</a>
        {v.kev && <span className="text-[10.5px] font-semibold text-red-600 dark:text-red-400">KEV{v.ransomware ? ' · ransomware' : ''}</span>}
        {!v.kev && <span className={cn('text-[10.5px] font-semibold', v.severity === 'CRITICAL' ? 'text-red-600 dark:text-red-400' : 'text-amber-600 dark:text-amber-400')}>{v.severity.toLowerCase()}</span>}
        <span className="text-xs text-muted-foreground">{v.layerName}</span>
      </div>
      <div className="text-xs break-words">
        in <span className="font-mono">{v.pkg}</span> {v.installed}
        {v.fixed ? <> → fixed in <span className="font-mono">{v.fixed}</span></> : <span className="text-muted-foreground"> · no fix published</span>}
      </div>
      {v.kevName && <div className="text-xs text-muted-foreground break-words">CISA lists it as “{v.kevName}”</div>}
    </div>
  );
}

function UpdateBox({ fix, can, onDone }: { fix: ImageFix; can: (p: Permission) => boolean; onDone: () => void }) {
  const updatable = fix.containers.filter((c) => c.updatable);
  const canBackup = can('backup:write');
  const [backupFirst, setBackupFirst] = useState(canBackup);
  const [plan, setPlan] = useState<BackupPlan | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [run, setRun] = useState<ImageFixRun | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api.get<BackupPlan>(`/api/act-now/image-fix/backups?key=${encodeURIComponent(fix.key)}`).then((p) => { if (live) setPlan(p); }).catch(() => undefined);
    return () => { live = false; };
  }, [fix.key]);

  useEffect(() => {
    if (!run || run.status !== 'running') return;
    const t = setInterval(async () => {
      try {
        const r = await api.get<ImageFixRun>(`/api/act-now/image-fix/runs/${run.id}`);
        setRun(r);
      } catch (e) {
        setErr(e instanceof Error ? e.message : 'Lost track of the update.');
        setRun((x) => (x ? { ...x, status: 'error' } : x));
      }
    }, 3000);
    return () => clearInterval(t);
  }, [run]);

  const start = async () => {
    setErr(null);
    try {
      setRun(await api.post<ImageFixRun>('/api/act-now/image-fix/apply', { key: fix.key, backupFirst }));
      setConfirming(false);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not start the update.');
    }
  };

  const withBackup = plan?.stacks.filter((s) => s.policyId) ?? [];
  const without = plan?.stacks.filter((s) => !s.policyId) ?? [];
  const n = updatable.length;

  return (
    <section className="flex flex-col gap-2 rounded-md border border-border p-3">
      <h3 className="text-[11px] uppercase tracking-wider text-muted-foreground font-semibold">Update</h3>
      {run ? (
        <div className="flex flex-col gap-1.5 text-sm">
          {run.steps.map((s, i) => (
            <div key={i} className="flex gap-2 items-start">
              <StepIcon status={s.status} />
              <span className="min-w-0">
                <span>{s.label}</span>
                {s.message && <span className="block text-xs text-muted-foreground break-words">{s.message}</span>}
              </span>
            </div>
          ))}
          {run.message && <p className={cn('text-sm font-medium', run.status === 'success' ? 'text-emerald-700 dark:text-emerald-300' : run.status === 'running' ? '' : 'text-amber-700 dark:text-amber-300')}>{run.message}</p>}
          {run.status !== 'running' && <Button size="sm" variant="outline" className="self-start" onClick={onDone}>Refresh the list</Button>}
        </div>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">
            Pulls the newest {fix.image} and recreates {n === 1 ? updatable[0].name : `${n} containers`}, one per host at a time. A container that won't stay up is put back the way it was.
            {n < fix.containers.length && (fix.containers.length - n === 1 ? ' 1 other already runs the newest image or can\'t be checked.' : ` ${fix.containers.length - n} others already run the newest image or can't be checked.`)}
          </p>
          {canBackup && (
            <label htmlFor={`backup-first-${fix.key}`} className="flex gap-2 items-start text-sm">
              <input id={`backup-first-${fix.key}`} type="checkbox" className="mt-1" checked={backupFirst} onChange={(e) => setBackupFirst(e.target.checked)} />
              <span>
                Back up first
                <span className="block text-xs text-muted-foreground">
                  {!plan ? 'Checking which stacks have backups…'
                    : !plan.stacks.length ? 'None of these containers belongs to a compose stack, so there is nothing to back up through Stack Backups.'
                      : [
                        withBackup.length ? `Backs up ${withBackup.map((s) => s.stack).join(', ')}.` : null,
                        without.length ? `No backup set up for ${without.map((s) => `${s.stack} on ${s.host}`).join(', ')}.` : null,
                        'If a backup fails, nothing is updated.',
                      ].filter(Boolean).join(' ')}
                </span>
              </span>
            </label>
          )}
          {fix.dataImage && !backupFirst && <p className="text-xs text-amber-700 dark:text-amber-300">This is a database image. Updating without a backup is not recommended.</p>}
          {confirming ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" onClick={start}>Yes, update {n === 1 ? 'it' : `all ${n}`}</Button>
              <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>Cancel</Button>
            </div>
          ) : (
            <Button size="sm" className="self-start" onClick={() => setConfirming(true)}>
              {backupFirst && withBackup.length ? 'Back up, then update' : 'Update'} {n === 1 ? updatable[0].name : `${n} containers`}
            </Button>
          )}
        </>
      )}
      {err && <div className="text-sm rounded-md px-3 py-2 border border-destructive/40 bg-destructive/10 text-destructive">{err}</div>}
    </section>
  );
}

function StepIcon({ status }: { status: ImageFixRun['steps'][number]['status'] }) {
  const c = 'h-4 w-4 mt-0.5 shrink-0';
  switch (status) {
    case 'done': return <CheckCircle2 className={cn(c, 'text-emerald-500')} />;
    case 'running': return <Loader2 className={cn(c, 'animate-spin')} />;
    case 'error': return <XCircle className={cn(c, 'text-red-500')} />;
    case 'skipped': return <MinusCircle className={cn(c, 'text-muted-foreground')} />;
    default: return <CircleDashed className={cn(c, 'text-muted-foreground')} />;
  }
}
