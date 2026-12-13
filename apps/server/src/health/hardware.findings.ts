import type { HealthHwBaseline, HealthHwFast, HealthThresholds, PostureFinding } from '@cerebro/shared';
import { hardwareIssues, isGuest, sanitizeHardware } from './hardware-assess';

/**
 * Hardware problems as Posture findings (docs/health-monitoring.md#hardware). Pure:
 * topology.service.ts reads the stored AgentHealth rows and hands them over.
 *
 * - "hardware-failing" (high, so it lands on Act Now): a drive failing or gaining bad
 *   sectors, a ZFS pool not ONLINE, a power-supply or fan fault, uncorrectable ECC errors.
 * - "hardware-wearing" (medium): SSD wear past the warning, ZFS errors on an ONLINE pool,
 *   corrected ECC errors, hot or cable-erroring drives.
 *
 * Temperatures are left out on purpose: they come and go with load, and alerts cover them.
 */

export interface HardwareFindingRow {
  agentId: string;
  name: string;
  hardware: unknown;
  hardwareBaseline: unknown;
  sample: unknown;
  inventory?: unknown;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function hardwareFindings(rows: HardwareFindingRow[], t: HealthThresholds, now: Date = new Date()): PostureFinding[] {
  const failing: { label: string; note: string; url: string }[] = [];
  const wearing: { label: string; note: string; url: string }[] = [];
  for (const r of rows) {
    const hw = sanitizeHardware(r.hardware);
    const fast = isGuest(hw, r.inventory as { virtRole?: string } | null)
      ? undefined
      : (r.sample && typeof r.sample === 'object' ? (r.sample as { hw?: HealthHwFast }).hw : undefined) ?? undefined;
    const issues = hardwareIssues({
      hardware: hw,
      baseline: r.hardwareBaseline as HealthHwBaseline | null,
      fast,
      recent: [],
      thresholds: t,
      intervalSec: 30,
      now,
    }).filter((i) => i.key !== 'temp');
    const url = `/health/${r.agentId}`;
    for (const i of issues) {
      const bad = i.severity === 'critical' || i.key === 'drive' || i.key === 'psu' || i.key === 'fan';
      (bad ? failing : wearing).push({ label: r.name, note: i.message, url });
    }
  }
  const hosts = (xs: { label: string }[]) => [...new Set(xs.map((x) => x.label))];
  const out: PostureFinding[] = [];
  if (failing.length)
    out.push({
      id: 'hardware-failing',
      severity: 'high',
      category: 'hardware',
      title: `${plural(failing.length, 'hardware fault')} on ${plural(hosts(failing).length, 'machine')}`,
      why: 'A failing drive, a degraded ZFS pool or a power-supply fault can take a machine and its data down with little more warning than this.',
      fix: 'Open the machine on Health → Hardware. Check backups are current, then replace the drive or part. After a replacement, or once you have checked a drive whose counters went up, press "Mark as seen".',
      affected: failing,
      hosts: hosts(failing),
      source: 'Health agent',
    });
  if (wearing.length)
    out.push({
      id: 'hardware-wearing',
      severity: 'medium',
      category: 'hardware',
      title: `${plural(wearing.length, 'part')} wearing out on ${plural(hosts(wearing).length, 'machine')}`,
      why: 'SSDs past their wear warning, drives running hot, or memory correcting errors tend to fail next. Replacing them on your schedule beats an outage.',
      fix: 'Open the machine on Health → Hardware to see which part, and plan a replacement or better cooling.',
      affected: wearing,
      hosts: hosts(wearing),
      source: 'Health agent',
    });
  return out;
}
