/**
 * The morning digest, as data: which alerts need the person, which are updates
 * ready to take, and which sorted themselves out. Pure, so it is tested directly;
 * email-templates.ts draws it.
 */
import { severityRank } from '@cerebro/shared';
import type { AlertFact, AlertTypeDef, NotificationSeverity } from '@cerebro/shared';

export type DigestSection = 'needs' | 'updates' | 'fyi';

/** One alert as the digest sees it: a history row, queued for the digest or already sent right away. */
export interface DigestRow {
  alertKey: string;
  title: string;
  body: string | null;
  severity: string;
  subject: string | null;
  connectorId: string | null;
  createdAt: Date;
  /** Already emailed right away; the digest only recaps it. */
  wentOut: boolean;
  /** Structured detail the emitter gave: facts, chips, a link of its own. */
  extra?: { facts?: AlertFact[]; chips?: string[]; link?: DigestLink | null } | null;
}

export interface DigestLink {
  label: string;
  path: string;
}

export interface DigestItem {
  section: DigestSection;
  title: string;
  severity: NotificationSeverity;
  /** How many alerts this row stands for. */
  count: number;
  /** A pill beside the title: "Flapping · 6×", "2 runs", "Emailed 2:14 AM". */
  tag: string | null;
  /** Up to three lines of detail. */
  lines: string[];
  /** For collapsed groups: the names, e.g. stacks that backed up. */
  names: string[];
  /** Label/value rows (Image, Current → new, CVEs). */
  facts: AlertFact[];
  /** Hosts or stacks it applies to. */
  chips: string[];
  link: DigestLink | null;
  at: Date;
}

export interface Digest {
  items: DigestItem[];
  needs: number;
  updates: number;
  fyi: number;
  /** Alerts the digest stands for. */
  events: number;
  subject: string;
  headline: string;
}

const UPDATE_KEY = /(updates?_available|image_fix_available|plumbing_update_available|firmware_updates|core_update|app_updates|^ha\.updates$|security_waiting)/;
const GOOD_KEY = /(\.success$|succeeded$|\.recovered$|\.up$|_up$|\.online$|online$|^health\.recovered$|^restore\.success$)/;

/** Which section a lone alert of this type lands in. */
export function sectionOf(def: AlertTypeDef | undefined, key: string, severity: string): DigestSection {
  if (UPDATE_KEY.test(key)) return 'updates';
  if (def?.clears || GOOD_KEY.test(key)) return 'fyi';
  return severity === 'info' ? 'fyi' : 'needs';
}

/** Where in Cerebro an alert's button goes. */
export function linkFor(key: string, connectorId: string | null, subject: string | null): DigestLink | null {
  if (key.startsWith('monitor.')) {
    const id = subject && !subject.includes(':') ? subject : null;
    return { label: 'Open monitor', path: id ? `/monitors/${id}` : '/monitors' };
  }
  if (key === 'docker.image_fix_available' || key === 'updates.known_exploited') return { label: 'Open Act Now', path: '/act-now' };
  if (key.startsWith('docker.plumbing')) return { label: 'Open Cerebro plumbing', path: '/docker-fleet' };
  if (key.startsWith('backup.') || key.startsWith('restore.') || key.startsWith('retention.')) return { label: 'Open Stack Backups', path: '/backups' };
  if (key.startsWith('health.') || key.startsWith('updates.')) return { label: 'Open Health', path: '/health' };
  if (key.startsWith('fabric.')) return { label: 'Open Fabric', path: '/fabric' };
  if (key.startsWith('gateway.')) return { label: 'Open MCP Gateway', path: '/gateway' };
  if (key.startsWith('secret.')) return { label: 'Open Secrets', path: '/settings/secrets' };
  if (key.startsWith('automation.')) return { label: 'Open Automations', path: '/automations' };
  if (key === 'unifi.new_device') return { label: 'Open map', path: '/map' };
  if (key.startsWith('docker.')) return connectorId ? { label: 'Open connector', path: `/connectors/${connectorId}` } : { label: 'Open Docker Fleet', path: '/docker-fleet' };
  if (connectorId) return { label: 'Open connector', path: `/connectors/${connectorId}` };
  return null;
}

function sev(s: string): NotificationSeverity {
  return s === 'critical' || s === 'warning' ? s : 'info';
}

function worst(rows: DigestRow[]): NotificationSeverity {
  let w: NotificationSeverity = 'info';
  for (const r of rows) if (severityRank(sev(r.severity)) > severityRank(w)) w = sev(r.severity);
  return w;
}

function bodyLines(body: string | null, max = 3): string[] {
  return (body ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, max)
    .map((l) => (l.length > 220 ? `${l.slice(0, 217)}…` : l));
}

/** "Connector unreachable: Home Nextcloud" → "Home Nextcloud". */
function nameOf(title: string): string {
  const i = title.indexOf(': ');
  return i >= 0 ? title.slice(i + 2) : title;
}

export function clockTime(d: Date): string {
  return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

/** Build the digest from the rows since the last one. `defs` is the alert catalog. */
export function buildDigest(rows: DigestRow[], defs: AlertTypeDef[], now: Date = new Date()): Digest {
  const byKey = new Map(defs.map((d) => [d.key, d]));
  // down type → its recovery type(s)
  const recoveryOf = new Map<string, string>();
  for (const d of defs) if (d.clears) recoveryOf.set(d.key, d.clears);
  const downTypes = new Set(recoveryOf.values());

  const sorted = [...rows].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const items: DigestItem[] = [];
  const loose: DigestRow[] = [];

  // 1. Pairs: a down/failure and its recovery about the same subject become one row.
  const pairs = new Map<string, DigestRow[]>();
  for (const r of sorted) {
    const base = downTypes.has(r.alertKey) ? r.alertKey : recoveryOf.get(r.alertKey);
    if (!base || !r.subject) {
      loose.push(r);
      continue;
    }
    const k = `${base}|${r.subject}`;
    pairs.set(k, [...(pairs.get(k) ?? []), r]);
  }
  for (const [k, group] of pairs) {
    const base = k.slice(0, k.indexOf('|'));
    const downs = group.filter((r) => r.alertKey === base);
    if (!downs.length) {
      loose.push(...group); // only recoveries/successes: treat as plain
      continue;
    }
    const last = group[group.length - 1];
    const resolved = last.alertKey !== base;
    const firstDown = downs[0];
    const name = nameOf(firstDown.title);
    const flaps = downs.length;
    const isBackup = base.startsWith('backup.');
    let title: string;
    let tag: string | null = null;
    if (resolved) {
      title = isBackup
        ? `${name}: failed${flaps > 1 ? ` ${flaps}×` : ''}, then passed`
        : flaps > 1
          ? `${name} dropped ${flaps}×, back up now`
          : `${name} was down, back up now`;
      tag = flaps > 1 ? `${isBackup ? 'Retried' : 'Flapping'} · ${flaps}×` : 'Recovered';
    } else {
      title = flaps > 1 ? `${name} keeps dropping, down now` : `${firstDown.title}`;
      tag = flaps > 1 ? `Flapping · ${flaps}×` : firstDown.wentOut ? `Emailed ${clockTime(firstDown.createdAt)}` : null;
    }
    items.push({
      section: resolved ? 'fyi' : 'needs',
      title,
      severity: resolved ? 'info' : worst(downs),
      count: group.length,
      tag,
      lines: bodyLines((resolved ? last : downs[downs.length - 1]).body, 2),
      names: [],
      facts: resolved ? [] : (downs[downs.length - 1].extra?.facts ?? []),
      chips: [],
      link: firstDown.extra?.link ?? linkFor(base, firstDown.connectorId, firstDown.subject),
      at: last.createdAt,
    });
  }

  // 2. Loose rows: the same alert with the same title is one row with a count.
  const same = new Map<string, DigestRow[]>();
  for (const r of loose) {
    const k = `${r.alertKey}|${r.title}`;
    same.set(k, [...(same.get(k) ?? []), r]);
  }
  const fyiByType = new Map<string, DigestItem[]>();
  const updByType = new Map<string, DigestItem[]>();
  for (const group of same.values()) {
    const latest = group[group.length - 1];
    const def = byKey.get(latest.alertKey);
    const section = sectionOf(def, latest.alertKey, worst(group));
    const n = group.length;
    const item: DigestItem = {
      section,
      title: latest.title,
      severity: worst(group),
      count: n,
      tag: n > 1 ? `${n}×` : latest.wentOut && section === 'needs' ? `Emailed ${clockTime(latest.createdAt)}` : null,
      lines: latest.extra?.facts?.length ? [] : bodyLines(latest.body),
      names: [],
      facts: latest.extra?.facts ?? [],
      chips: [...new Set(group.flatMap((r) => r.extra?.chips ?? []))],
      link: latest.extra?.link ?? linkFor(latest.alertKey, latest.connectorId, latest.subject),
      at: latest.createdAt,
    };
    if (section === 'fyi') fyiByType.set(latest.alertKey, [...(fyiByType.get(latest.alertKey) ?? []), item]);
    else if (section === 'updates') updByType.set(latest.alertKey, [...(updByType.get(latest.alertKey) ?? []), item]);
    else items.push(item);
  }

  // Updates: two or more of one kind (machines with security updates, images with fixes)
  // become one row, the things as chips.
  for (const [key, list] of updByType) {
    if (list.length < 2) {
      items.push(...list);
      continue;
    }
    const label = byKey.get(key)?.label ?? key;
    items.push({
      section: 'updates',
      title: `${label} (${list.length})`,
      severity: list.reduce<NotificationSeverity>((w, i) => (severityRank(i.severity) > severityRank(w) ? i.severity : w), 'info'),
      count: list.reduce((s, i) => s + i.count, 0),
      tag: null,
      lines: list.map((i) => i.title).slice(0, 6),
      names: [],
      facts: [],
      chips: [...new Set(list.flatMap((i) => i.chips))],
      link: linkFor(key, null, null) ?? list[0].link,
      at: list[list.length - 1].at,
    });
  }

  // 3. FYI: three or more of one kind collapse to one line with names.
  for (const [key, list] of fyiByType) {
    if (list.length < 3) {
      items.push(...list.map((i) => ({ ...i, lines: i.lines.slice(0, 1) })));
      continue;
    }
    const label = byKey.get(key)?.label ?? key;
    items.push({
      section: 'fyi',
      title: `${list.length}× ${label}`,
      severity: 'info',
      count: list.reduce((s, i) => s + i.count, 0),
      tag: null,
      lines: [],
      names: list.map((i) => nameOf(i.title)),
      facts: [],
      chips: [],
      link: list[0].link,
      at: list[list.length - 1].at,
    });
  }

  const order: Record<DigestSection, number> = { needs: 0, updates: 1, fyi: 2 };
  items.sort(
    (a, b) =>
      order[a.section] - order[b.section] ||
      severityRank(b.severity) - severityRank(a.severity) ||
      b.at.getTime() - a.at.getTime(),
  );
  const needs = items.filter((i) => i.section === 'needs').length;
  const updates = items.filter((i) => i.section === 'updates').length;
  const fyi = items.filter((i) => i.section === 'fyi').length;
  const day = now.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  const parts: string[] = [];
  if (needs) parts.push(`${needs} need${needs === 1 ? 's' : ''} you`);
  if (updates) parts.push(`${updates} update${updates === 1 ? '' : 's'} ready`);
  if (!parts.length) parts.push('all fine');
  const headline = needs
    ? `${needs} thing${needs === 1 ? '' : 's'} need${needs === 1 ? 's' : ''} you.`
    : updates
      ? `Nothing is broken. ${updates} update${updates === 1 ? ' is' : 's are'} ready.`
      : 'Nothing needs you.';
  return { items, needs, updates, fyi, events: rows.length, subject: `Cerebro · ${parts.join(', ')} · ${day}`, headline };
}

/** "07:00" + now → has today's digest time passed? */
export function digestDue(now: Date, time: string, lastDay: string | null, days: 'daily' | 'weekdays'): boolean {
  const [h, m] = time.split(':').map((n) => parseInt(n, 10));
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  if (lastDay === today) return false;
  if (days === 'weekdays' && (now.getDay() === 0 || now.getDay() === 6)) return false;
  return now.getHours() * 60 + now.getMinutes() >= (h || 0) * 60 + (m || 0);
}

export function localDayKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
