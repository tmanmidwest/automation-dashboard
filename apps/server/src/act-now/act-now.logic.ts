import { createHash } from 'crypto';
import {
  ACT_NOW_OVERDUE_DAYS,
  OS_UPDATE_PRIORITY_LABEL,
  type ActNowEvidence,
  type ActNowHidden,
  type ActNowItem,
  type ActNowTier,
  type ImageFix,
  IMAGE_FIX_LAYER_LABEL,
  type OsUpdateMode,
  type OsUpdatePackage,
  type OsUpdatePriority,
  type PostureFinding,
} from '@cerebro/shared';
import { localDay } from '../common/timezone';

/**
 * Act Now (docs/act-now.md): turns update, posture and backup records into one ranked
 * worklist. Pure, so the rules are tested against fixture data; act-now.service.ts only
 * reads the records and hands them over.
 */

const DAY = 86_400_000;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const daysSince = (d: Date | string, now: Date) => Math.max(0, Math.floor((now.getTime() - new Date(d).getTime()) / DAY));
const ago = (d: Date | string, now: Date) => {
  const n = daysSince(d, now);
  return n === 0 ? 'today' : n === 1 ? '1 day ago' : `${n} days ago`;
};
const waiting = (d: Date | string, now: Date) => {
  const n = daysSince(d, now);
  return n === 0 ? 'since today' : `waiting ${plural(n, 'day')}`;
};
const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);
const pct = (x: number) => `${Math.round(x * 100)}%`;
const nvd = (id: string) => `https://nvd.nist.gov/vuln/detail/${encodeURIComponent(id)}`;

/** Fields every item starts with; builders fill in the rest. */
type Draft = Omit<ActNowItem, 'overdue'>;

function finish(d: Draft, now: Date): ActNowItem {
  const overdue = !!d.since && now.getTime() - new Date(d.since).getTime() > ACT_NOW_OVERDUE_DAYS[d.tier] * DAY;
  return { ...d, overdue };
}

/** Worst first: tier, then overdue, EPSS, CVSS, how long it has waited, how much it touches. */
export function compareItems(a: ActNowItem, b: ActNowItem): number {
  return (
    a.tier - b.tier ||
    Number(b.overdue) - Number(a.overdue) ||
    (b.epss ?? -1) - (a.epss ?? -1) ||
    (b.cvss ?? -1) - (a.cvss ?? -1) ||
    (a.since ? new Date(a.since).getTime() : Infinity) - (b.since ? new Date(b.since).getTime() : Infinity) ||
    b.count - a.count ||
    a.title.localeCompare(b.title)
  );
}

// ── OS updates ─────────────────────────────────────────────────────────────

export interface UpdateMachineIn {
  agentId: string;
  name: string;
  online: boolean;
  mode: OsUpdateMode;
  checkedAt: string | null;
  priority: OsUpdatePriority | null;
  restartPriority: OsUpdatePriority | null;
  rebootRequired: boolean;
  rebootReason: string | null;
  rebootSince: string | null;
  securitySince: string | null;
  patchNowSince: string | null;
  kevCves: string[];
  total: number;
  /** Pending packages as stored (with Cerebro's priority / CVEs / scores). */
  packages: OsUpdatePackage[];
  /** The machine sits on an internet exposure path (Architecture Map). */
  exposed: boolean;
}

const URGENT: OsUpdatePriority[] = ['patch-now', 'critical'];
/** A machine whose last update check is older than this gets a note on its row. */
const UPDATE_STALE_DAYS = 2;

export function updateItems(machines: UpdateMachineIn[], now: Date = new Date()): { items: ActNowItem[]; lowerPriority: number } {
  const items: ActNowItem[] = [];
  let lowerPriority = 0;
  for (const m of machines) {
    if (m.mode === 'off') continue;
    const pendingUrgent = m.priority && URGENT.includes(m.priority) ? m.priority : null;
    const restartUrgent = m.rebootRequired && m.restartPriority && URGENT.includes(m.restartPriority) ? m.restartPriority : null;
    if (!pendingUrgent && !restartUrgent) {
      if (m.total > 0) lowerPriority += 1;
      continue;
    }
    const patchNow = pendingUrgent === 'patch-now' || restartUrgent === 'patch-now';
    const tier: ActNowTier = patchNow ? (m.exposed ? 1 : 2) : 4;

    const pkgs = m.packages
      .filter((p) => p.priority && URGENT.includes(p.priority))
      .sort((a, b) => Number(!!b.kev) - Number(!!a.kev) || (b.epss ?? -1) - (a.epss ?? -1) || (b.maxCvss ?? -1) - (a.maxCvss ?? -1) || a.name.localeCompare(b.name));
    const epssList = pkgs.map((p) => p.epss).filter((x): x is number => typeof x === 'number');
    const cvssList = pkgs.map((p) => p.maxCvss).filter((x): x is number => typeof x === 'number');
    const epss = epssList.length ? Math.max(...epssList) : null;
    const cvss = cvssList.length ? Math.max(...cvssList) : null;
    const kevCves = [...new Set(m.kevCves.map((c) => c.toUpperCase()))].sort();

    const starts = [
      pendingUrgent === 'patch-now' ? m.patchNowSince : pendingUrgent ? m.securitySince ?? m.checkedAt : null,
      restartUrgent ? m.rebootSince : null,
    ].filter((x): x is string => !!x);
    const since = starts.length ? starts.sort()[0] : null;

    const title = pendingUrgent
      ? pendingUrgent === 'patch-now'
        ? `${m.name}: ${plural(pkgs.filter((p) => p.kev).length || 1, 'update fixes', 'updates fix')} ${kevCves.length === 1 ? 'a known-exploited CVE' : 'known-exploited CVEs'}`
        : `${m.name}: ${plural(pkgs.length || 1, 'critical update')}`
      : `${m.name} needs a restart to finish a ${restartUrgent === 'patch-now' ? 'known-exploited' : 'critical'} fix`;
    const reason = [
      OS_UPDATE_PRIORITY_LABEL[(pendingUrgent ?? restartUrgent)!],
      m.exposed ? 'internet-facing' : null,
      epss != null ? `EPSS ${pct(epss)}` : null,
      cvss != null ? `CVSS ${cvss.toFixed(1)}` : null,
      pendingUrgent && restartUrgent ? 'restart also needed' : null,
      since ? waiting(since, now) : null,
    ].filter(Boolean).join(' · ');

    const evidence: ActNowEvidence[] = pkgs.slice(0, 12).map((p) => ({
      label: `${p.name}${p.current || p.available ? ` ${p.current ?? '?'} → ${p.available ?? '?'}` : ''}`,
      note: [
        p.priority ? OS_UPDATE_PRIORITY_LABEL[p.priority] : null,
        (p.cves ?? []).slice(0, 3).join(', ') + ((p.cves ?? []).length > 3 ? ` +${(p.cves ?? []).length - 3}` : ''),
        p.maxCvss != null ? `CVSS ${p.maxCvss.toFixed(1)}` : null,
        p.epss != null ? `EPSS ${pct(p.epss)}` : null,
      ].filter(Boolean).join(' · ') || undefined,
      url: p.cves?.[0] ? nvd(p.cves[0]) : undefined,
      kev: p.kev || undefined,
    }));
    if (pkgs.length > 12) evidence.push({ label: `+${pkgs.length - 12} more`, note: 'See the machine’s Updates card' });
    if (restartUrgent) evidence.push({ label: 'Restart needed', note: m.rebootReason ?? `${OS_UPDATE_PRIORITY_LABEL[restartUrgent]} fixes installed but not in effect${m.rebootSince ? ` · ${waiting(m.rebootSince, now)}` : ''}` });

    const why = patchNow
      ? `${pendingUrgent === 'patch-now' ? 'Pending updates fix' : 'Installed updates fix'} CVEs on CISA's Known Exploited Vulnerabilities list, so attackers are already using them.` +
        (m.exposed ? ' This machine is on a path in from the internet.' : '') +
        (restartUrgent === 'patch-now' && !pendingUrgent ? ' The fix is installed but only takes effect after a restart.' : '')
      : 'Critical updates (CVSS 9 or higher, or rated critical by the vendor) are waiting on this machine.' +
        (restartUrgent && !pendingUrgent ? ' They are installed but only take effect after a restart.' : '');
    const fix = pendingUrgent
      ? m.mode === 'report'
        ? 'This machine is set to report only, so install the updates on it by hand, then restart if asked.'
        : 'Install them from the machine’s Updates card (Security only covers them), then restart if asked.'
      : 'Restart the machine from its Updates card during a quiet hour.';

    const staleNote = !m.online
      ? `Machine offline${m.checkedAt ? ` · last checked ${ago(m.checkedAt, now)}` : ''}`
      : m.checkedAt && daysSince(m.checkedAt, now) >= UPDATE_STALE_DAYS
        ? `Last checked ${ago(m.checkedAt, now)}`
        : undefined;

    items.push(finish({
      key: `update:${m.agentId}`,
      tier,
      source: 'updates',
      title,
      reason,
      why,
      fix,
      since: iso(since),
      epss,
      cvss,
      kevCves,
      exposed: m.exposed,
      count: pkgs.length || 1,
      hosts: [m.name],
      evidence,
      links: [{ label: 'Open Updates', to: `/health/${m.agentId}` }, { label: 'All updates', to: '/health?tab=updates' }],
      snooze: { kind: 'act-now', permission: 'fabric:manage' },
      ...(staleNote ? { staleNote } : {}),
    }, now));
  }
  return { items, lowerPriority };
}

// ── Posture ────────────────────────────────────────────────────────────────

/** Posture's own OS-update findings repeat the update items (per machine, with CVEs). */
/** …and the stack-backup "missing files" finding repeats the per-stack partial backup items. */
const SKIP_POSTURE = (id: string) => id.startsWith('os-') || id.startsWith('backup-orphan:') || id === 'stack-backup-partial';
const VZDUMP = (id: string) => id.startsWith('backup-missing:') || id.startsWith('backup-stale:');
const isOpen = (a: PostureFinding['affected'][number]) => !a.status || a.status === 'open';

/** Image CVE findings that fix cards replace on the list (they stay on the Posture page). */
export const IMAGE_FIX_REPLACES = new Set(['image-cve-kev', 'image-cve-critical']);

/** Health → Coverage findings: their card also links to the Coverage tab, where Enroll is. */
const COVERAGE_FINDINGS = new Set(['no-agent-exposed', 'no-agent', 'agent-silent']);

export function postureItems(findings: PostureFinding[], exposedNodes: Set<string>, now: Date = new Date(), skip: Set<string> = new Set()): { items: ActNowItem[]; setAside: ActNowItem[]; lowerSeverity: number } {
  const items: ActNowItem[] = [];
  const setAside: ActNowItem[] = [];
  let lowerSeverity = 0;
  for (const f of findings) {
    if (f.status === 'fixed' || f.resolvedAt || SKIP_POSTURE(f.id) || skip.has(f.id)) continue;
    const open = f.affected.filter(isOpen);
    const pool = open.length ? open : f.affected;
    if (!pool.length) continue;
    const kevCves = [...new Set((f.kevCves ?? []).map((c) => c.toUpperCase()))].sort();
    const kev = kevCves.length > 0 || pool.some((a) => a.kev);
    const exposed = pool.some((a) => a.exposed || (!!a.nodeId && exposedNodes.has(a.nodeId)));
    const backup = VZDUMP(f.id);

    let tier: ActNowTier;
    if (kev) tier = exposed ? 1 : 2;
    else if (backup || f.severity === 'high') tier = 4;
    else {
      if (open.length) lowerSeverity += 1;
      continue;
    }

    const evidence: ActNowEvidence[] = pool.slice(0, 15).map((a) => ({
      label: a.label,
      note: a.note,
      url: a.url ?? (a.nodeId ? `/map?node=${encodeURIComponent(a.nodeId)}` : undefined),
      kev: a.kev || undefined,
      exposed: a.exposed || (!!a.nodeId && exposedNodes.has(a.nodeId)) || undefined,
    }));
    if (pool.length > 15) evidence.push({ label: `+${pool.length - 15} more`, note: 'See the finding on the Posture page' });

    const sev = f.severity[0].toUpperCase() + f.severity.slice(1);
    const reason = [
      backup ? null : sev,
      kev ? (kevCves.length ? `${plural(kevCves.length, 'known-exploited CVE')}` : 'known-exploited CVE') : null,
      exposed ? 'internet-facing' : null,
      pool.length > 1 ? plural(pool.length, 'item') : null,
      f.firstSeenAt ? `first seen ${ago(f.firstSeenAt, now)}` : null,
    ].filter(Boolean).join(' · ');

    const item = finish({
      key: `posture:${f.id}`,
      tier,
      source: backup ? 'backups' : 'posture',
      title: f.title,
      reason,
      why: f.why,
      fix: f.fix,
      since: f.firstSeenAt ?? null,
      epss: null,
      cvss: null,
      kevCves,
      exposed,
      count: pool.length,
      hosts: f.hosts ?? [],
      evidence,
      links: [
        ...(COVERAGE_FINDINGS.has(f.id) ? [{ label: 'Open Health coverage', to: '/health?tab=coverage' }] : []),
        { label: 'Open in Posture', to: `/posture?f=${encodeURIComponent(f.id)}` },
      ],
      snooze: { kind: 'posture', findingId: f.id, labels: pool.map((a) => a.label) },
    }, now);

    if (open.length) items.push(item);
    else {
      const until = pool.map((a) => a.until).filter((x): x is string => !!x).sort()[0] ?? null;
      setAside.push({ ...item, snoozed: { until, note: pool.find((a) => a.reason)?.reason ?? null, by: pool.find((a) => a.setBy)?.setBy ?? null, at: pool.find((a) => a.setAt)?.setAt ?? null } });
    }
  }
  return { items, setAside, lowerSeverity };
}

// ── Vulnerable container images (fix cards) ────────────────────────────────

const ACTION_TITLE: Record<ImageFix['plan']['action'], (f: ImageFix) => string> = {
  refresh: (f) => `Update ${f.image} on ${plural(f.containers.filter((c) => c.updatable).length || f.containers.length, 'container')}`,
  'newer-tag': (f) => (f.plan.targetTag ? `Move ${f.image} to ${f.plan.targetTag}` : `${f.image} needs a newer tag or rebuild`),
  wait: (f) => (f.patched ? `${f.image}: waiting on a new release` : f.patchBase && f.plan.deadEnd ? `${f.image}: no update fixes it, patch the base` : `${f.image}: no update fixes it yet`),
  investigate: (f) => `Check ${f.image} for a newer image`,
};

/**
 * One item per image fix card (topology/image-fix.ts). Tiers follow the posture rules:
 * known-exploited goes to 1 (internet-facing) or 2; a fixable critical goes to 4. Images
 * with only high-severity problems are counted, not listed.
 */
export function imageFixItems(fixes: ImageFix[], since: Map<string, string>, now: Date = new Date()): { items: ActNowItem[]; lower: number } {
  const items: ActNowItem[] = [];
  let lower = 0;
  for (const f of fixes) {
    const kev = f.counts.kev > 0;
    const critFix = f.vulns.some((v) => v.severity === 'CRITICAL' && v.fixed);
    if (!kev && !critFix) {
      lower += 1;
      continue;
    }
    const tier: ActNowTier = kev ? (f.exposed ? 1 : 2) : 4;
    const kevCves = [...new Set([...f.vulns.filter((v) => v.kev).map((v) => v.id.toUpperCase()), ...f.kevWithoutDetail])].sort();
    const layers = (['base', 'app', 'product'] as const).filter((l) => f.counts[l] > 0).map((l) => IMAGE_FIX_LAYER_LABEL[l].toLowerCase());
    const reason = [
      kev ? plural(kevCves.length, 'known-exploited CVE') : null,
      f.counts.critical ? `${f.counts.critical} critical` : null,
      f.exposed ? 'internet-facing' : null,
      layers.length ? `in ${layers.join(' + ')}` : null,
      f.check.status === 'verified' ? 'fix verified' : f.check.status === 'partial' ? 'partial fix' : f.check.status === 'none' ? 'no newer image fixes it yet' : null,
      f.check.status === 'unchecked' || f.check.status === 'no-candidates' ? (f.plan.action === 'refresh' ? 'newer image published' : f.plan.action === 'wait' ? 'no fix yet' : null) : null,
    ].filter(Boolean).join(' · ');
    const first = since.get(f.key) ?? null;
    items.push(finish({
      key: `image-fix:${f.key}`,
      tier,
      source: 'posture',
      title: ACTION_TITLE[f.plan.action](f),
      reason,
      why: kev
        ? `${kevCves.length === 1 ? 'A CVE in this image is' : 'CVEs in this image are'} on CISA's Known Exploited Vulnerabilities list: attackers are using ${kevCves.length === 1 ? 'it' : 'them'} now.${f.exposed ? ' At least one of these containers is reachable from the internet.' : ''}`
        : `Critical vulnerabilities with a published fix.${f.exposed ? ' At least one of these containers is reachable from the internet.' : ''}`,
      fix: f.plan.summary,
      since: first,
      epss: null,
      cvss: null,
      kevCves,
      exposed: f.exposed,
      count: f.containers.length,
      hosts: f.hosts,
      evidence: f.containers.slice(0, 15).map((c) => ({
        label: c.name,
        note: [`on ${c.host}`, c.stack ? `stack ${c.stack}` : null, c.updateAvailable === true ? 'newer image published' : c.tagMoved ? 'newer image already pulled' : c.updateAvailable === false ? 'runs the newest image for its tag' : null].filter(Boolean).join(' · '),
        url: c.nodeId ? `/map?node=${encodeURIComponent(c.nodeId)}` : undefined,
        exposed: c.exposed || undefined,
      })),
      links: [{ label: 'Open in Posture', to: `/posture?f=${kev ? 'image-cve-kev' : 'image-cve-critical'}` }, { label: 'Docker Fleet', to: '/docker-fleet' }],
      snooze: { kind: 'act-now', permission: 'connectors:action' },
      imageFix: f,
    }, now));
  }
  return { items, lower };
}

// ── Backups ────────────────────────────────────────────────────────────────

export interface BackupTargetIn {
  id: string;
  name: string;
  lastStatus: string;
  lastMessage: string | null;
  lastCheckedAt: Date | null;
  integrityStatus: string;
  integrityMessage: string | null;
  integrityCheckedAt: Date | null;
  /** Stack backups that write to it. */
  stacks: number;
}

export interface BackupPolicyIn {
  id: string;
  stackName: string;
  hostName: string;
  targetName: string;
  enabled: boolean;
  frequency: string;
  /** describeSchedule() text. */
  scheduleText: string;
  /** intervalMs(schedule); 0 for manual. */
  intervalMs: number;
  lastStatus: string;
  lastMessage: string | null;
  createdAt: Date;
  lastSuccess: Date | null;
  /** Failed runs since the last success, and when the first of them started. */
  failures: number;
  failingSince: Date | null;
  verifyStatus: string;
  verifyMessage: string | null;
  verifiedAt: Date | null;
  /** False when the hourly coverage sweep no longer sees the stack on its host. */
  present: boolean;
  /** When lastStatus is `partial`: how many paths the latest run could not read, and the first few. */
  partial?: { count: number; sample: string[]; at: Date | null } | null;
}

export interface UnprotectedStackIn {
  instanceId: string;
  hostName: string;
  stackName: string;
  firstSeenAt: Date;
}

export interface SystemBackupIn {
  instanceId: string;
  name: string;
  status: string;
  message: string | null;
  startedAt: Date;
  lastSuccess: Date | null;
}

export interface BackupIn {
  targets: BackupTargetIn[];
  policies: BackupPolicyIn[];
  /** New stacks (seen after Cerebro started watching the host) past the grace period with no backup. */
  unprotected: UnprotectedStackIn[];
  /** Stacks that were already there on day one and still have no backup (counted, not listed). */
  baselineUnprotected: number;
  /** Latest backup run of each Backblaze system backup. */
  system: SystemBackupIn[];
}

/** Same factor the stack-backup scheduler alerts on. */
export const BACKUP_STALE_FACTOR = 2.5;

export function backupItems(b: BackupIn, now: Date = new Date()): ActNowItem[] {
  const out: ActNowItem[] = [];
  const base = {
    source: 'backups' as const,
    epss: null,
    cvss: null,
    kevCves: [],
    exposed: false,
    links: [{ label: 'Open Stack Backups', to: '/backups' }],
    snooze: { kind: 'act-now' as const, permission: 'backup:write' as const },
  };

  for (const t of b.targets) {
    const unreachable = t.lastStatus === 'error';
    const integrity = t.integrityStatus === 'error';
    if (!unreachable && !integrity) continue;
    const since = unreachable ? t.lastCheckedAt : t.integrityCheckedAt;
    out.push(finish({
      ...base,
      key: `backup-target:${t.id}`,
      tier: 3,
      title: unreachable ? `Backup repository “${t.name}” can’t be reached` : `Backup repository “${t.name}” failed its data check`,
      reason: [plural(t.stacks, 'stack backs', 'stacks back') + ' up here', since ? `checked ${ago(since, now)}` : null].filter(Boolean).join(' · '),
      why: unreachable
        ? 'Cerebro could not open this restic repository, so every backup that writes to it fails until it is fixed.'
        : 'Reading back part of the stored data found a problem. Restores from this repository may not work.',
      fix: unreachable
        ? 'Check the repository address, password and provider keys on Stack Backups → Targets, then run Check.'
        : 'Open the target on Stack Backups and read the check output. Run a fresh backup of each stack, then check again.',
      since: iso(since),
      count: t.stacks,
      hosts: [],
      evidence: ([
        unreachable && t.lastMessage ? { label: 'Repository check', note: t.lastMessage } : null,
        integrity && t.integrityMessage ? { label: 'Data check', note: t.integrityMessage } : null,
      ] as (ActNowEvidence | null)[]).filter((x): x is ActNowEvidence => !!x),
    }, now));
  }

  for (const p of b.policies) {
    if (!p.enabled || !p.present) continue;
    const lastGood = p.lastSuccess ? `last good backup ${ago(p.lastSuccess, now)}` : 'no good backup yet';
    if (p.lastStatus === 'error') {
      out.push(finish({
        ...base,
        key: `backup-policy:${p.id}`,
        tier: 3,
        title: `${p.stackName} backup failing`,
        reason: [`On ${p.hostName}`, p.failures > 1 ? `last ${p.failures} runs failed` : 'last run failed', lastGood].join(' · '),
        why: `The most recent backup of ${p.stackName} to ${p.targetName} failed${p.failures > 1 ? `, and so did the ${p.failures - 1} before it` : ''}. Until one succeeds, changes since the last good backup can be lost.`,
        fix: 'Open the stack on Stack Backups, read the run log, fix the cause and run Back up now.',
        since: iso(p.failingSince ?? p.lastSuccess),
        count: 1,
        hosts: [p.hostName],
        evidence: p.lastMessage ? [{ label: 'Last run', note: p.lastMessage }] : [],
      }, now));
    } else if (p.frequency !== 'off' && p.intervalMs > 0 && now.getTime() - (p.lastSuccess ?? p.createdAt).getTime() > p.intervalMs * BACKUP_STALE_FACTOR) {
      const ref = p.lastSuccess ?? p.createdAt;
      out.push(finish({
        ...base,
        key: `backup-policy:${p.id}`,
        tier: 4,
        title: p.lastSuccess ? `${p.stackName} hasn’t backed up since ${localDay(p.lastSuccess)}` : `${p.stackName} has never backed up`,
        reason: [`On ${p.hostName}`, `scheduled ${p.scheduleText.toLowerCase()}`, lastGood].join(' · '),
        why: 'The schedule should have produced a backup by now, but nothing has succeeded. A scheduled backup that silently stops is only noticed when you need it.',
        fix: 'Check the stack on Stack Backups: run Back up now and look at the result.',
        since: iso(ref),
        count: 1,
        hosts: [p.hostName],
        evidence: [],
      }, now));
    } else if (p.lastStatus === 'partial') {
      // A snapshot exists but is missing files (restic exit 3): not a clean restore point.
      const n = Math.max(p.partial?.count ?? 0, 1);
      out.push(finish({
        ...base,
        key: `backup-partial:${p.id}`,
        tier: 4,
        title: `${p.stackName} backup is missing files`,
        reason: [`On ${p.hostName}`, `${plural(n, 'path')} could not be read`, p.partial?.at ? `last run ${ago(p.partial.at, now)}` : null].filter(Boolean).join(' · '),
        why: `The latest backup of ${p.stackName} to ${p.targetName} saved a snapshot, but restic could not read ${n === 1 ? 'one path' : `${n} paths`} (permission denied, a socket, or a file changing mid-backup). Those files are not in the snapshot, so a restore will not bring them back.`,
        fix: 'Open the run on Stack Backups to see which paths. Fix their permissions, set the backup to stop the stack (or add a dump hook) for databases, or exclude paths you never need back.',
        since: iso(p.partial?.at ?? null),
        count: 1,
        hosts: [p.hostName],
        evidence: (p.partial?.sample ?? []).slice(0, 5).map((path) => ({ label: path, note: 'could not be read' })),
        links: [{ label: 'Open the stack on Stack Backups', to: `/backups?q=${encodeURIComponent(p.stackName)}` }],
      }, now));
    }
    if (p.verifyStatus === 'error')
      out.push(finish({
        ...base,
        key: `backup-verify:${p.id}`,
        tier: 3,
        title: `Test restore of ${p.stackName} failed`,
        reason: [`On ${p.hostName}`, p.verifiedAt ? `tested ${ago(p.verifiedAt, now)}` : null].filter(Boolean).join(' · '),
        why: 'The scheduled test restore could not bring this stack back from its backup into a throwaway copy, so a real restore may fail too.',
        fix: 'Open the stack on Stack Backups, read the test-restore message, fix it and run the test again.',
        since: iso(p.verifiedAt),
        count: 1,
        hosts: [p.hostName],
        evidence: p.verifyMessage ? [{ label: 'Test restore', note: p.verifyMessage }] : [],
      }, now));
  }

  for (const s of b.unprotected)
    out.push(finish({
      ...base,
      key: `stack-unprotected:${s.instanceId}/${s.stackName}`,
      tier: 4,
      title: `New stack “${s.stackName}” has no backup`,
      reason: [`On ${s.hostName}`, `appeared ${ago(s.firstSeenAt, now)}`].join(' · '),
      why: 'This stack appeared after Cerebro started watching the host and still has no backup set up.',
      fix: 'Add it to a backup set or give it its own backup on Stack Backups. If it never needs one, mark it as not needing a backup.',
      since: iso(s.firstSeenAt),
      count: 1,
      hosts: [s.hostName],
      evidence: [],
      snooze: { kind: 'stack-ignore', instanceId: s.instanceId, stackName: s.stackName },
    }, now));

  for (const r of b.system) {
    if (r.status !== 'error') continue;
    out.push(finish({
      ...base,
      key: `system-backup:${r.instanceId}`,
      tier: 3,
      title: `Backup to ${r.name} failed`,
      reason: [`ran ${ago(r.startedAt, now)}`, r.lastSuccess ? `last good backup ${ago(r.lastSuccess, now)}` : 'no good backup yet'].join(' · '),
      why: `The latest backup run on the ${r.name} connector failed.`,
      fix: `Open the ${r.name} connector, read the run message and run the backup again.`,
      since: iso(r.lastSuccess ?? r.startedAt),
      count: 1,
      hosts: [],
      evidence: r.message ? [{ label: 'Last run', note: r.message }] : [],
      links: [{ label: `Open ${r.name}`, to: `/connectors/${r.instanceId}` }],
    }, now));
  }
  return out;
}

// ── Snoozes and assembly ───────────────────────────────────────────────────

export interface SnoozeState {
  key: string;
  until: Date;
  note: string | null;
  setBy: string | null;
  setAt: Date;
  tier: number;
  kevCves: string[];
  untilRelease?: boolean;
  releaseMark?: string | null;
}

/**
 * What a fix card's check has found that would fix something: the digests of the newer images
 * that clear at least one known-exploited or critical CVE. An "until a new release" snooze holds
 * while this stays the same.
 */
/**
 * Which "seen" ledger rows are still on their host. Every good scan of a host stamps
 * all the stacks it finds with the same time, so the newest stamp on a host is its
 * last good scan: a row stamped earlier was not there on that scan, so the stack is
 * gone. A host that is offline gets no good scans, so its stacks keep their place.
 * Rows not seen for `maxAgeMs` count as gone either way (a host whose last stack
 * was removed has nothing left to move its newest stamp forward).
 */
export function presentStacks<T extends { connectorInstanceId: string; lastSeenAt: Date }>(entries: T[], now: Date, maxAgeMs: number): Set<T> {
  const lastScan = new Map<string, number>();
  for (const e of entries) lastScan.set(e.connectorInstanceId, Math.max(lastScan.get(e.connectorInstanceId) ?? 0, e.lastSeenAt.getTime()));
  return new Set(entries.filter((e) =>
    e.lastSeenAt.getTime() >= (lastScan.get(e.connectorInstanceId) ?? 0) && now.getTime() - e.lastSeenAt.getTime() < maxAgeMs));
}

export function releaseMark(f: Pick<ImageFix, 'check'>): string {
  return f.check.candidates.filter((c) => !c.error && c.clears.length > 0).map((c) => c.digest ?? c.ref).sort().join(',');
}

/**
 * Applies Act Now's own snoozes (updates and backups). A snoozed item comes back early
 * when it gets worse: a worse tier, or a known-exploited CVE it didn't have.
 */
export function applySnoozes(items: ActNowItem[], states: SnoozeState[], now: Date = new Date()): { open: ActNowItem[]; snoozed: ActNowItem[] } {
  const byKey = new Map(states.map((s) => [s.key, s]));
  const open: ActNowItem[] = [];
  const snoozed: ActNowItem[] = [];
  for (const it of items) {
    const s = it.snooze.kind === 'act-now' ? byKey.get(it.key) : undefined;
    const known = new Set(s?.kevCves ?? []);
    const released = !!s?.untilRelease && (!it.imageFix || releaseMark(it.imageFix) !== (s.releaseMark ?? ''));
    const holds = !!s && s.until > now && it.tier >= s.tier && it.kevCves.every((c) => known.has(c)) && !released;
    if (holds) snoozed.push({ ...it, snoozed: { until: s!.until.toISOString(), note: s!.note, by: s!.setBy, at: s!.setAt.toISOString(), ...(s!.untilRelease ? { untilRelease: true } : {}) } });
    else open.push(it);
  }
  return { open, snoozed };
}

/** A gateway target as Act Now reads it. */
export interface GatewayTargetIn {
  id: string;
  name: string;
  url: string;
  healthStatus: string;
  lastError: string | null;
  consecutiveFailures: number;
  downSince: Date | null;
  /** Tools waiting for review: changed ones first. */
  changed: string[];
  pending: string[];
  /** Endpoints that use it (names). */
  endpoints: string[];
  /** High-severity injection / hidden-text findings in its results over the last 7 days. */
  injection?: { count: number; rules: string[]; lastAt: Date; excerpt: string | null; actions: string[] } | null;
  /**
   * Definition scanning: tools whose description or schema has findings. `served` = high-severity
   * findings on the definition callers get now; otherwise a tool waiting for review.
   */
  flagged?: { name: string; served: boolean; severity: 'medium' | 'high'; rules: string[]; excerpt: string }[];
}

/**
 * MCP Gateway cards: a target that is down (tier 4: its tools fail until it answers) and a
 * target with tool changes waiting for review (tier 4; a changed description is how a tool gets
 * poisoned, so it is called out even though callers keep the approved version). A review card's
 * key carries the list of tools, so snoozing it does not hide a later change.
 */
export function gatewayItems(targets: GatewayTargetIn[], now: Date = new Date()): ActNowItem[] {
  const out: ActNowItem[] = [];
  const base = {
    source: 'gateway' as const,
    tier: 4 as const,
    epss: null,
    cvss: null,
    kevCves: [],
    exposed: false,
    hosts: [],
    snooze: { kind: 'act-now' as const, permission: 'gateway:manage' as const },
  };
  for (const t of targets) {
    const used = t.endpoints.length ? `used by ${t.endpoints.join(', ')}` : 'not on any endpoint';
    const links = [{ label: 'Open MCP Gateway', to: `/gateway?tab=targets&target=${encodeURIComponent(t.id)}` }];
    if (t.healthStatus === 'down') {
      out.push(finish({
        ...base,
        key: `gateway-down:${t.id}`,
        title: `MCP target “${t.name}” is down`,
        reason: [`last ${t.consecutiveFailures} checks failed`, t.downSince ? `since ${ago(t.downSince, now)}` : null, used].filter(Boolean).join(' · '),
        why: 'The gateway could not reach this MCP server in three checks in a row. Calls to its tools fail straight away until it answers again; Cerebro keeps checking every 30 seconds.',
        fix: 'Check the server is running and reachable from Cerebro at its URL, and that its credential is still valid. It comes back on its own once a check passes.',
        since: iso(t.downSince),
        count: t.endpoints.length,
        evidence: [{ label: t.url, note: t.lastError ?? undefined }],
        links,
      }, now));
    }
    if (t.injection && t.injection.count > 0) {
      const sig = createHash('sha256').update(t.injection.rules.slice().sort().join('\n')).digest('hex').slice(0, 10);
      const only = t.injection.actions.every((a) => a === 'logged');
      out.push(finish({
        ...base,
        tier: 3 as const,
        key: `gateway-injection:${t.id}:${sig}`,
        title: `MCP target “${t.name}” returned text aimed at the model`,
        reason: [`${plural(t.injection.count, 'high-severity finding', 'high-severity findings')} in 7 days`, t.injection.rules.map((r) => r.replace(/_/g, ' ')).join(', '), used].join(' · '),
        why: `Result scanning found instructions or hidden text in this server's tool results, the way a compromised server, or content someone planted in the data it reads, tries to steer a model.${only ? ' The policy only logged them, so the model got the text as it was.' : ' The gateway warned the model or withheld the results, as its policy says.'}`,
        fix: 'Look at the findings under MCP Gateway → Activity (filter "With scan findings"). If the text is not something this server should ever return, disable the target and check the server and the data behind it; if it is expected, add an exception for that tool on the endpoint.',
        since: t.injection.lastAt.toISOString(),
        count: t.injection.count,
        evidence: [{ label: t.injection.rules.join(', '), note: t.injection.excerpt ?? undefined }],
        links: [{ label: 'Open Activity', to: '/gateway?tab=activity&findings=1' }, ...links],
      }, now));
    }
    const servedFlags = (t.flagged ?? []).filter((f) => f.served);
    if (servedFlags.length) {
      const sig = createHash('sha256').update(servedFlags.map((f) => `${f.name}:${f.rules.slice().sort().join(',')}`).sort().join('\n')).digest('hex').slice(0, 10);
      out.push(finish({
        ...base,
        tier: 3 as const,
        key: `gateway-tooldef:${t.id}:${sig}`,
        title: servedFlags.length === 1
          ? `Tool “${servedFlags[0].name}” on MCP target “${t.name}” has a suspicious description`
          : `${servedFlags.length} tools on MCP target “${t.name}” have suspicious descriptions`,
        reason: [servedFlags.map((f) => f.name).slice(0, 4).join(', ') + (servedFlags.length > 4 ? '…' : ''), [...new Set(servedFlags.flatMap((f) => f.rules))].map((r) => r.replace(/_/g, ' ')).join(', '), used].join(' · '),
        why: 'Definition scanning found text aimed at the model in a tool callers already get: instructions, hidden text, credential file paths or another server\'s tool names. A model reads every tool description on the endpoint, even for tools it never calls, so a poisoned description can steer it on its own.',
        fix: 'Open the target under MCP Gateway → Targets and read the flagged tool. If the text is not something it should say, Block the tool (and check the server); if it is harmless, Dismiss this card.',
        since: null,
        count: servedFlags.length,
        evidence: servedFlags.slice(0, 10).map((f) => ({ label: f.name, note: `${f.rules.join(', ')}: ${f.excerpt}` })),
        links,
      }, now));
    }
    const review = [...t.changed, ...t.pending];
    if (review.length) {
      const flagNote = (n: string) => {
        const f = (t.flagged ?? []).find((x) => x.name === n && !x.served);
        return f ? ` · flagged ${f.severity}: ${f.rules.join(', ')}` : '';
      };
      const sig = createHash('sha256').update(review.slice().sort().join('\n')).digest('hex').slice(0, 10);
      out.push(finish({
        ...base,
        key: `gateway-review:${t.id}:${sig}`,
        title: t.changed.length
          ? `${plural(t.changed.length, 'tool changed', 'tools changed')} on MCP target “${t.name}”`
          : `${plural(t.pending.length, 'new tool', 'new tools')} waiting on MCP target “${t.name}”`,
        reason: [t.changed.length ? `${t.changed.length} changed` : null, t.pending.length ? `${t.pending.length} new` : null, used].filter(Boolean).join(' · '),
        why: t.changed.length
          ? 'The server now describes these tools differently. Callers keep getting the version you approved; read the change before approving it, since a rewritten description is how a tool gets turned against the model.'
          : 'The server added tools. They stay hidden from every caller until you approve them.',
        fix: 'Open the target under MCP Gateway → Targets, compare old and new, then Approve or Block each tool.',
        since: null,
        count: review.length,
        evidence: [...t.changed.map((n) => ({ label: n, note: `changed${flagNote(n)}` })), ...t.pending.map((n) => ({ label: n, note: `new${flagNote(n)}` }))].slice(0, 20),
        links,
      }, now));
    }
  }
  return out;
}

export function hiddenCounts(x: { lowerPriorityMachines: number; lowerSeverityFindings: number; baselineUnprotected: number }): ActNowHidden[] {
  return [
    { label: x.lowerPriorityMachines === 1 ? 'machine with lower-priority updates' : 'machines with lower-priority updates', count: x.lowerPriorityMachines, to: '/health?tab=updates' },
    { label: x.lowerSeverityFindings === 1 ? 'medium or low security finding' : 'medium or low security findings', count: x.lowerSeverityFindings, to: '/posture' },
    { label: x.baselineUnprotected === 1 ? 'older stack without a backup' : 'older stacks without a backup', count: x.baselineUnprotected, to: '/backups' },
  ].filter((h) => h.count > 0);
}

/**
 * Exposure paths name the hops in from the internet. A machine counts as internet-facing when
 * it is a hop or runs one (a container's stack and host are its parents on the map).
 */
export function exposedNodeIds(graph: { nodes: { id: string; parent?: string }[]; exposure?: { paths: { hops: { nodeId: string }[] }[] }[] }): Set<string> {
  const parent = new Map(graph.nodes.map((n) => [n.id, n.parent]));
  const out = new Set<string>();
  for (const e of graph.exposure ?? [])
    for (const p of e.paths)
      for (const h of p.hops) {
        let id: string | undefined = h.nodeId;
        for (let guard = 0; id && guard < 8; guard++) {
          if (id.startsWith('net:') || id === 'internet') break;
          out.add(id);
          id = parent.get(id);
        }
      }
  return out;
}
