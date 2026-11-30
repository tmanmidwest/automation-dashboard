import { useEffect, useState } from 'react';
import { Check, CheckCircle2, CircleDashed, Copy, ExternalLink, Loader2, MinusCircle, XCircle } from 'lucide-react';
import {
  IMAGE_FIX_CANDIDATE_LABEL,
  IMAGE_FIX_LAYER_LABEL,
  type ImageFix,
  type ImageFixCandidate,
  type ImageFixCheckStatus,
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
const CHECK_LABEL: Record<ImageFixCheckStatus, string> = {
  verified: 'Fix verified',
  partial: 'Partial fix',
  none: 'No newer image fixes it',
  'no-candidates': 'Nothing newer to check',
  unchecked: 'Newer image not checked yet',
};
const CHECK_CLASS: Record<ImageFixCheckStatus, string> = {
  verified: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
  partial: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
  none: 'bg-red-500/15 text-red-700 dark:text-red-300',
  'no-candidates': 'bg-muted text-muted-foreground',
  unchecked: 'bg-muted text-muted-foreground',
};
const when = (iso?: string) => (iso ? new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');

interface BackupPlan {
  stacks: { instanceId: string; host: string; stack: string; policyId: string | null; target: string | null }[];
  loose: string[];
  targets: { id: string; name: string }[];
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
          <span className="rounded-full bg-muted px-2 py-0.5">{fix.plan.deadEnd ? 'No update fixes this yet' : ACTION_LABEL[fix.plan.action]}</span>
          {fix.patched && <span className="rounded-full bg-sky-500/15 text-sky-700 dark:text-sky-300 px-2 py-0.5">Patched base</span>}
          {!fix.plan.deadEnd && <span className={cn('rounded-full px-2 py-0.5', RISK_CLASS[fix.plan.risk])}>{RISK_LABEL[fix.plan.risk]}</span>}
          <span className={cn('rounded-full px-2 py-0.5', CHECK_CLASS[fix.check.status])}>{CHECK_LABEL[fix.check.status]}</span>
        </div>
        <p className="text-sm leading-relaxed max-w-prose">{fix.plan.summary}</p>
        {!fix.plan.deadEnd && <p className="text-xs text-muted-foreground max-w-prose">{fix.plan.riskWhy}</p>}
        {fix.plan.deadEnd && (
          <div className="rounded-md border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-sm leading-relaxed max-w-prose">
            <div className="text-[11px] uppercase tracking-wider font-semibold text-amber-700 dark:text-amber-300 mb-1">Why no update fixes it</div>
            {fix.plan.deadEnd}
          </div>
        )}
      </section>

      <dl className="shrink-0 grid grid-cols-2 gap-px overflow-hidden rounded-md border border-border bg-border text-sm">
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

      <CheckSection fix={fix} can={can} onDone={onDone} />

      {!!fix.plan.checks.length && (
        <section className="flex flex-col gap-1">
          <h3 className="text-[11px] uppercase tracking-wider text-muted-foreground font-semibold">Things to check</h3>
          <ul className="list-disc pl-5 text-sm leading-relaxed flex flex-col gap-1 max-w-prose">
            {fix.plan.checks.map((c) => <li key={c}>{c}</li>)}
          </ul>
        </section>
      )}

      {fix.patchBase && <PatchBase fix={fix} />}

      {!!updatable.length && can('connectors:action') && <UpdateBox fix={fix} can={can} onDone={onDone} />}
    </>
  );
}

/** "Patch the base image" (docs/act-now.md#patch-the-base-image): a compose recipe to copy, nothing applied for you. */
function PatchBase({ fix }: { fix: ImageFix }) {
  const pb = fix.patchBase!;
  const [show, setShow] = useState<'compose' | 'dockerfile'>('compose');
  const [copied, setCopied] = useState(false);
  const text = show === 'compose' ? pb.compose : pb.dockerfile;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard blocked: the text is selectable */
    }
  };
  const stacks = [...new Set(fix.containers.map((c) => c.stack).filter(Boolean))];
  return (
    <section className="flex flex-col gap-2 rounded-md border border-border p-3">
      <h3 className="text-[11px] uppercase tracking-wider text-muted-foreground font-semibold">Patch the base image</h3>
      <p className="text-sm leading-relaxed max-w-prose">
        Build your own copy of {fix.repo}:{fix.tag} with the base system's packages upgraded. It should clear{' '}
        <strong>{pb.count} {pb.count === 1 ? 'problem' : 'problems'}</strong>
        {pb.clears.length ? <> including {pb.clears.slice(0, 3).join(', ')}{pb.clears.length > 3 ? ` and ${pb.clears.length - 3} more` : ''}</> : null}.
        {pb.remaining ? ` ${pb.remaining} stay: they are in the app's own code or libraries, and need a new release.` : ''}
      </p>
      <ol className="list-decimal pl-5 text-sm leading-relaxed flex flex-col gap-0.5 max-w-prose">
        <li>Open the {stacks.length ? <strong>{stacks.join(', ')}</strong> : 'container\'s'} stack's compose file (in Portainer: Stacks, then Editor).</li>
        <li>In its service, replace the <code className="text-xs">image:</code> line with the lines below. Keep its ports, volumes and environment.</li>
        <li>Deploy the stack. Every redeploy pulls the newest {fix.repo}:{fix.tag} and upgrades again.</li>
      </ol>
      <div className="flex items-center gap-1">
        {(['compose', 'dockerfile'] as const).map((k) => (
          <Button key={k} size="sm" variant={show === k ? 'secondary' : 'ghost'} className="h-7 px-2 text-xs" onClick={() => setShow(k)}>
            {k === 'compose' ? 'Compose' : 'Dockerfile'}
          </Button>
        ))}
        <Button size="sm" variant="ghost" className="ml-auto h-7 px-2 text-xs" onClick={copy}>
          {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />} {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      <pre className="overflow-x-auto rounded bg-muted px-3 py-2 text-xs leading-relaxed"><code>{text}</code></pre>
      <p className="text-xs text-muted-foreground max-w-prose">
        Needs Docker Compose 2.17 or newer for <code>dockerfile_inline</code> (Portainer 2.19+). Afterwards this card becomes "{fix.image} (patched base)" and shows only what's left.
      </p>
    </section>
  );
}

function CheckSection({ fix, can, onDone }: { fix: ImageFix; can: (p: Permission) => boolean; onDone: () => void }) {
  const [checking, setChecking] = useState(!!fix.check.running);
  const [err, setErr] = useState<string | null>(null);
  const c = fix.check;

  useEffect(() => {
    if (!checking) return;
    let seenRunning = false;
    const t = setInterval(async () => {
      try {
        const { keys } = await api.get<{ keys: string[] }>('/api/act-now/image-fix/checking');
        if (keys.includes(fix.key)) seenRunning = true;
        else if (seenRunning || !keys.length) {
          setChecking(false);
          onDone();
        }
      } catch {
        /* try again on the next tick */
      }
    }, 4000);
    return () => clearInterval(t);
  }, [checking, fix.key, onDone]);

  const start = async () => {
    setErr(null);
    try {
      await api.post('/api/act-now/image-fix/check', { key: fix.key });
      setChecking(true);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not start the check.');
    }
  };

  return (
    <section className="flex flex-col gap-1.5">
      <h3 className="text-[11px] uppercase tracking-wider text-muted-foreground font-semibold">Newer images</h3>
      {c.candidates.length ? (
        <div className="rounded-md border border-border divide-y divide-border">
          {c.candidates.map((x, i) => <CandidateRow key={`${x.kind}-${x.tag}`} x={x} best={i === c.best} />)}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground max-w-prose">
          {c.status === 'unchecked'
            ? 'Not checked yet. Cerebro scans the newer images (the same tag rebuilt, a newer patch or minor release, the next major) before you update, so you know what each would fix.'
            : c.note ?? 'The registry has nothing newer to check.'}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {can('connectors:action') && fix.tag && (
          <Button size="sm" variant="outline" className="h-7 text-xs" disabled={checking} onClick={start}>
            {checking ? <><Loader2 className="h-3.5 w-3.5 animate-spin" /> Checking…</> : c.status === 'unchecked' ? 'Check the new image' : 'Check again'}
          </Button>
        )}
        {c.checkedAt && <span>Checked {when(c.checkedAt)}</span>}
        {fix.tagsUrl && <a href={fix.tagsUrl} target="_blank" rel="noreferrer" className="text-accent hover:underline inline-flex items-center gap-1">All tags <ExternalLink className="h-3 w-3" /></a>}
      </div>
      {err && <div className="text-sm rounded-md px-3 py-2 border border-destructive/40 bg-destructive/10 text-destructive">{err}</div>}
    </section>
  );
}

function CandidateRow({ x, best }: { x: ImageFixCandidate; best: boolean }) {
  const n = x.clears.length + x.remains.length;
  return (
    <div className={cn('px-3 py-2 min-w-0 text-sm', best && 'bg-emerald-500/5')}>
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span className="font-mono text-xs break-all">{x.ref}</span>
        <span className="text-xs text-muted-foreground">{IMAGE_FIX_CANDIDATE_LABEL[x.kind]}</span>
        {best && <span className="text-[10.5px] font-semibold text-emerald-700 dark:text-emerald-300">Recommended</span>}
      </div>
      {x.error ? (
        <div className="text-xs text-muted-foreground break-words">Couldn't scan it: {x.error}</div>
      ) : (
        <div className="text-xs break-words">
          {n === 0 ? 'Scanned.' : x.remains.length === 0 ? <span className="text-emerald-700 dark:text-emerald-300">Clears all {n}</span> : x.clears.length ? <>Clears {x.clears.length} of {n} · still has {x.remains.slice(0, 3).join(', ')}{x.remains.length > 3 ? ` +${x.remains.length - 3}` : ''}</> : <span className="text-muted-foreground">Clears none of them</span>}
          {!!x.adds.length && <span className="text-amber-700 dark:text-amber-300"> · brings {x.adds.length} new: {x.adds.slice(0, 2).join(', ')}{x.adds.length > 2 ? '…' : ''}</span>}
        </div>
      )}
    </div>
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
  const [targetId, setTargetId] = useState('');

  useEffect(() => {
    let live = true;
    api.get<BackupPlan>(`/api/act-now/image-fix/backups?key=${encodeURIComponent(fix.key)}`).then((p) => {
      if (!live) return;
      setPlan(p);
      setTargetId((t) => t || p.targets[0]?.id || '');
    }).catch(() => undefined);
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
      setRun(await api.post<ImageFixRun>('/api/act-now/image-fix/apply', { key: fix.key, backupFirst, ...(backupFirst && without.length && targetId ? { targetId } : {}) }));
      setConfirming(false);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not start the update.');
    }
  };

  const withBackup = plan?.stacks.filter((s) => s.policyId) ?? [];
  const without = plan?.stacks.filter((s) => !s.policyId) ?? [];
  const n = updatable.length;
  // With "Back up first" on, the server refuses a run it can't back up completely; say why here.
  const blocked = !backupFirst || !plan ? null
    : plan.loose.length ? `${plan.loose.join(', ')} ${plan.loose.length === 1 ? 'isn\'t' : 'aren\'t'} part of a compose stack, so ${plan.loose.length === 1 ? 'it' : 'they'} can't be backed up first. Untick "Back up first" to update without a backup.`
      : without.length && !plan.targets.length ? 'There is no backup target to save a backup to. Add one on Stack Backups, or untick "Back up first" to update without a backup.'
        : null;
  const targetName = plan?.targets.find((t) => t.id === targetId)?.name ?? plan?.targets[0]?.name;

  return (
    <section className="flex flex-col gap-2 rounded-md border border-border p-3">
      <h3 className="text-[11px] uppercase tracking-wider text-muted-foreground font-semibold">Update</h3>
      {!fix.plan.oneClick && !run && (
        <p className="text-xs text-amber-700 dark:text-amber-300 max-w-prose">
          {fix.check.status === 'unchecked'
            ? 'Cerebro hasn\'t confirmed the newer image fixes anything yet. Check it first, above.'
            : fix.plan.action === 'newer-tag'
              ? `The newest ${fix.image} doesn't clear these. The suggested fix is a different tag, which needs a compose change.`
              : fix.plan.risk === 'high'
                ? 'High risk: this tag can move to a new major version of a database.'
                : 'The newer image doesn\'t clear these problems.'}
        </p>
      )}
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
                        without.length && targetName
                          ? `${without.map((s) => `${s.stack} on ${s.host}`).join(', ')} ${without.length === 1 ? 'has' : 'have'} no backup set up, so Cerebro takes a one-off backup to ${targetName} first (containers stop while it copies; it stays on Stack Backups as a manual-only backup).`
                          : null,
                        'If a backup fails, nothing is updated.',
                      ].filter(Boolean).join(' ')}
                </span>
              </span>
            </label>
          )}
          {canBackup && backupFirst && without.length > 0 && (plan?.targets.length ?? 0) > 1 && (
            <label className="flex flex-wrap items-center gap-2 text-sm pl-6">
              <span className="text-muted-foreground">Save the one-off backup to</span>
              <select value={targetId} onChange={(e) => setTargetId(e.target.value)} className="h-8 rounded-md border border-border bg-card px-2 text-sm">
                {plan!.targets.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
            </label>
          )}
          {blocked && <p className="text-xs text-amber-700 dark:text-amber-300 max-w-prose">{blocked}</p>}
          {fix.dataImage && !backupFirst && <p className="text-xs text-amber-700 dark:text-amber-300">This is a database image. Updating without a backup is not recommended.</p>}
          {confirming ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" onClick={start}>Yes, update {n === 1 ? 'it' : `all ${n}`}</Button>
              <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>Cancel</Button>
            </div>
          ) : (
            <Button size="sm" variant={fix.plan.oneClick ? 'default' : 'outline'} className="self-start" disabled={!!blocked} onClick={() => setConfirming(true)}>
              {backupFirst && plan?.stacks.length ? 'Back up, then update' : 'Update'} {n === 1 ? updatable[0].name : `${n} containers`}
              {!fix.plan.oneClick && (fix.check.status === 'unchecked' ? ' without checking' : ' anyway')}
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
