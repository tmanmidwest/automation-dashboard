import {
  driveKey,
  type HealthDrive,
  type HealthDriveView,
  type HealthHardware,
  type HealthHardwareView,
  type HealthHwBaseline,
  type HealthHwCounters,
  type HealthHwFast,
  type HealthHwTemp,
  type HealthIssue,
  type HealthPool,
  type HealthThresholds,
} from '@cerebro/shared';

/**
 * Hardware health (agent 0.15+, docs/health-monitoring.md#hardware). Pure: sanitizes
 * what the agent sends, keeps per-drive error-counter baselines, and turns drives,
 * ZFS pools, ECC counters, temperatures, fans and power supplies into Health issues.
 * Used by the Health page, the alert loop and Posture so all three agree.
 */

// ── Sanitizing ──────────────────────────────────────────────────────────────

function num(v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : undefined;
}
function str(v: unknown, max = 128): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined;
}
function obj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}
const TEMP_KINDS = new Set(['cpu', 'board', 'inlet', 'exhaust', 'drive', 'gpu', 'other']);
const temp = (v: unknown) => num(v, -50, 200);

export function sanitizeHwFast(raw: unknown): HealthHwFast | undefined {
  const r = obj(raw);
  if (!r) return undefined;
  const temps = Array.isArray(r.temps)
    ? r.temps.slice(0, 40).flatMap((x): HealthHwTemp[] => {
        const t = obj(x);
        const c = temp(t?.c);
        const label = str(t?.label, 64);
        if (!t || c == null || !label) return [];
        return [{
          label,
          kind: (TEMP_KINDS.has(t.kind as string) ? t.kind : 'other') as HealthHwTemp['kind'],
          c,
          high: temp(t.high),
          crit: temp(t.crit),
          source: str(t.source, 16) ?? 'hwmon',
          status: str(t.status, 16),
        }];
      })
    : undefined;
  const fans = Array.isArray(r.fans)
    ? r.fans.slice(0, 32).flatMap((x) => {
        const f = obj(x);
        const rpm = num(f?.rpm, 0, 100_000);
        const label = str(f?.label, 64);
        if (!f || rpm == null || !label) return [];
        return [{ label, rpm, source: str(f.source, 16) ?? 'hwmon', status: str(f.status, 16) }];
      })
    : undefined;
  const psus = Array.isArray(r.psus)
    ? r.psus.slice(0, 8).flatMap((x) => {
        const p = obj(x);
        const label = str(p?.label, 64);
        if (!p || !label) return [];
        return [{ label, ok: p.ok !== false, status: str(p.status, 160), watts: num(p.watts, 0, 100_000) }];
      })
    : undefined;
  const pi = obj(r.pi);
  const flag = (k: string) => pi?.[k] === true;
  const out: HealthHwFast = {
    pi: pi
      ? {
          underVoltNow: flag('underVoltNow'),
          underVoltSinceBoot: flag('underVoltSinceBoot'),
          cappedNow: flag('cappedNow'),
          cappedSinceBoot: flag('cappedSinceBoot'),
          throttledNow: flag('throttledNow'),
          throttledSinceBoot: flag('throttledSinceBoot'),
          softTempNow: flag('softTempNow'),
          softTempSinceBoot: flag('softTempSinceBoot'),
          raw: str(pi.raw, 16),
          source: str(pi.source, 16) ?? 'firmware',
        }
      : undefined,
    cpuTempC: temp(r.cpuTempC),
    cpuTempHigh: temp(r.cpuTempHigh),
    cpuTempCrit: temp(r.cpuTempCrit),
    cpuWatts: num(r.cpuWatts, 0, 10_000),
    powerWatts: num(r.powerWatts, 0, 100_000),
    inletC: temp(r.inletC),
    temps: temps?.length ? temps : undefined,
    fans: fans?.length ? fans : undefined,
    psus: psus?.length ? psus : undefined,
  };
  return Object.values(out).some((v) => v !== undefined) ? out : undefined;
}

const DRIVE_TYPES = new Set(['hdd', 'ssd', 'nvme', 'unknown']);

export function sanitizeHardware(raw: unknown): HealthHardware | null {
  const r = obj(raw);
  if (!r) return null;
  const at = num(r.at, 0);
  if (!at) return null;
  const cnt = (v: unknown) => num(v, 0, 1e15);
  const drives = Array.isArray(r.drives)
    ? r.drives.slice(0, 48).flatMap((x): HealthDrive[] => {
        const d = obj(x);
        const device = str(d?.device, 120);
        if (!d || !device) return [];
        return [{
          device,
          devType: str(d.devType, 40),
          model: str(d.model, 80),
          serial: str(d.serial, 80),
          firmware: str(d.firmware, 40),
          type: (DRIVE_TYPES.has(d.type as string) ? d.type : 'unknown') as HealthDrive['type'],
          bytes: num(d.bytes),
          health: d.health === 'passed' || d.health === 'failed' ? d.health : 'unknown',
          standby: d.standby === true ? true : undefined,
          wearPct: num(d.wearPct, 0, 100),
          tempC: temp(d.tempC),
          powerOnHours: cnt(d.powerOnHours),
          reallocated: cnt(d.reallocated),
          pending: cnt(d.pending),
          uncorrectable: cnt(d.uncorrectable),
          mediaErrors: cnt(d.mediaErrors),
          crcErrors: cnt(d.crcErrors),
          criticalWarning: num(d.criticalWarning, 0, 255),
          sparePct: num(d.sparePct, 0, 100),
          spareThreshold: num(d.spareThreshold, 0, 100),
          error: str(d.error, 200),
        }];
      })
    : undefined;
  const pools = Array.isArray(r.pools)
    ? r.pools.slice(0, 32).flatMap((x): HealthPool[] => {
        const p = obj(x);
        const name = str(p?.name, 80);
        if (!p || !name) return [];
        return [{
          name,
          state: (str(p.state, 20) ?? 'UNKNOWN').toUpperCase(),
          bytes: num(p.bytes),
          capPct: num(p.capPct, 0, 100),
          errors: cnt(p.errors) ?? 0,
          dataErrors: str(p.dataErrors, 200),
          scan: str(p.scan, 200),
          status: str(p.status, 400),
        }];
      })
    : undefined;
  const e = obj(r.ecc);
  const t = obj(r.tools) ?? {};
  const virtual = t.virtual === true;
  const BUSES = new Set(['nvme', 'sata', 'usb', 'mmc', 'virtio']);
  return {
    at,
    drives: drives ? dropRaidVolumes(drives) : undefined,
    pools,
    // A container reads the host's EDAC counters (agents before 0.16 sent them): not its own.
    ecc: e && !virtual ? { corrected: cnt(e.corrected) ?? 0, uncorrected: cnt(e.uncorrected) ?? 0 } : undefined,
    tools: {
      smartctl: t.smartctl === true,
      ipmitool: t.ipmitool === true,
      ipmiDevice: t.ipmiDevice === true,
      zpool: t.zpool === true,
      sensors: t.sensors === true,
      virtual,
      bmc: typeof t.bmc === 'boolean' ? t.bmc : undefined,
      board: str(t.board, 80),
      diskBuses: Array.isArray(t.diskBuses) ? [...new Set(t.diskBuses.filter((b): b is string => typeof b === 'string' && BUSES.has(b)))] : undefined,
    },
  };
}

/** smartctl -d types that read a physical disk behind a RAID card. */
const RAID_PASSTHROUGH = /\b(megaraid|cciss|aacraid|3ware|areca|hpt|sssraid)\b/i;

/**
 * When the disks behind a RAID card are read directly (megaraid,N …), the card's
 * logical volumes (/dev/sda = "DELL PERC H730 Mini") are left out: they have no SMART
 * of their own and would count every disk twice. Agent 0.16+ does this too.
 */
export function dropRaidVolumes(drives: HealthDrive[]): HealthDrive[] {
  if (!drives.some((d) => d.devType && RAID_PASSTHROUGH.test(d.devType))) return drives;
  return drives.filter((d) => !(!d.devType && d.health === 'unknown' && d.type === 'unknown'));
}

/**
 * A VM or container has no hardware of its own. Agents before 0.16 inside an LXC read
 * the host's /sys and sent its CPU temperature and watts as their own: drop those.
 */
export function isGuest(hw: Pick<HealthHardware, 'tools'> | null | undefined, inventory: { virtRole?: string } | null | undefined): boolean {
  return hw?.tools?.virtual === true || inventory?.virtRole === 'guest';
}

// ── Baselines ("since you last looked") ─────────────────────────────────────

const COUNTERS: (keyof HealthHwCounters)[] = ['reallocated', 'pending', 'uncorrectable', 'mediaErrors', 'crcErrors'];

function countersOf(d: HealthDrive): HealthHwCounters {
  const c: HealthHwCounters = {};
  for (const k of COUNTERS) if (d[k] != null) c[k] = d[k];
  return c;
}

/**
 * Baseline after a new report: a drive seen for the first time starts from its
 * current counters (an old drive with a few long-stable reallocated sectors doesn't
 * alert), except "pending", which starts at 0 — pending sectors are unreadable now.
 * ECC counts reset on reboot, so a lower count re-bases at 0.
 */
export function nextBaseline(prev: HealthHwBaseline | null | undefined, hw: HealthHardware): HealthHwBaseline {
  const out: HealthHwBaseline = { drives: { ...(prev?.drives ?? {}) }, ecc: prev?.ecc };
  for (const d of hw.drives ?? []) {
    if (d.standby) continue;
    const k = driveKey(d);
    if (!out.drives[k]) out.drives[k] = { ...countersOf(d), pending: 0 };
  }
  if (hw.ecc) {
    if (!out.ecc || hw.ecc.corrected < out.ecc.corrected || hw.ecc.uncorrected < out.ecc.uncorrected) {
      out.ecc = { corrected: 0, uncorrected: 0 };
    }
  }
  return out;
}

/** "Mark as seen": the drive's (or ECC's) current counters become the baseline. */
export function acknowledge(prev: HealthHwBaseline | null | undefined, hw: HealthHardware | null, what: { drive?: string; ecc?: boolean }): HealthHwBaseline {
  const out: HealthHwBaseline = { drives: { ...(prev?.drives ?? {}) }, ecc: prev?.ecc };
  if (what.drive) {
    const d = (hw?.drives ?? []).find((x) => driveKey(x) === what.drive);
    if (d) out.drives[what.drive] = countersOf(d);
  }
  if (what.ecc && hw?.ecc) out.ecc = { ...hw.ecc };
  return out;
}

// ── View + issues ───────────────────────────────────────────────────────────

const RISING_TEXT: Record<keyof HealthHwCounters, (n: number) => string> = {
  reallocated: (n) => `${n} more reallocated sector${n === 1 ? '' : 's'}`,
  pending: (n) => `${n} sector${n === 1 ? '' : 's'} waiting to be remapped (unreadable)`,
  uncorrectable: (n) => `${n} more uncorrectable error${n === 1 ? '' : 's'}`,
  mediaErrors: (n) => `${n} more media error${n === 1 ? '' : 's'}`,
  crcErrors: (n) => `${n} more cable/connection (CRC) error${n === 1 ? '' : 's'}: reseat or replace the cable`,
};

/** Error counters that mean the media itself is damaged (CRC is the cable, not the drive). */
const WATCH_COUNTERS: (keyof HealthHwCounters)[] = ['reallocated', 'pending', 'uncorrectable', 'mediaErrors'];
const WATCH_TEXT: Record<keyof HealthHwCounters, (n: number) => string> = {
  reallocated: (n) => `${n} reallocated sector${n === 1 ? '' : 's'}`,
  pending: (n) => `${n} sector${n === 1 ? '' : 's'} waiting to be remapped`,
  uncorrectable: (n) => `${n} uncorrectable error${n === 1 ? '' : 's'}`,
  mediaErrors: (n) => `${n} media error${n === 1 ? '' : 's'}`,
  crcErrors: (n) => `${n} CRC error${n === 1 ? '' : 's'}`,
};

export function driveLabel(d: Pick<HealthDrive, 'model' | 'device'>): string {
  return d.model ? `${d.model} (${d.device})` : d.device;
}

interface DriveVerdict {
  view: HealthDriveView;
  /** Problems that mean the drive may be failing (alert right away). */
  failing: { sev: 'warning' | 'critical'; text: string }[];
  /** Wear, heat and cable errors (digest). */
  wearing: { sev: 'warning' | 'critical'; text: string }[];
}

function judgeDrive(d: HealthDrive, base: HealthHwCounters | undefined, t: HealthThresholds): DriveVerdict {
  const failing: DriveVerdict['failing'] = [];
  const wearing: DriveVerdict['wearing'] = [];
  const rising: (keyof HealthHwCounters)[] = [];
  if (d.health === 'failed') failing.push({ sev: 'critical', text: 'failed its SMART self-check' });
  if (d.criticalWarning) failing.push({ sev: 'critical', text: `reports a critical warning (code ${d.criticalWarning})` });
  if (d.sparePct != null && d.spareThreshold != null && d.spareThreshold > 0 && d.sparePct <= d.spareThreshold) {
    failing.push({ sev: 'critical', text: `spare blocks down to ${d.sparePct}% (limit ${d.spareThreshold}%)` });
  }
  for (const k of COUNTERS) {
    const cur = d[k];
    if (cur == null) continue;
    const was = k === 'pending' ? base?.pending ?? 0 : base?.[k] ?? cur;
    if (cur > was) {
      rising.push(k);
      (k === 'crcErrors' ? wearing : failing).push({ sev: 'warning', text: RISING_TEXT[k](cur - was) });
    }
  }
  if (d.wearPct != null && d.type !== 'hdd') {
    if (d.wearPct >= t.driveWearCritPct) failing.push({ sev: 'critical', text: `${Math.round(d.wearPct)}% of its rated life used` });
    else if (d.wearPct >= t.driveWearWarnPct) wearing.push({ sev: 'warning', text: `${Math.round(d.wearPct)}% of its rated life used` });
  }
  if (d.tempC != null) {
    const lim = d.type === 'hdd' ? t.hddTempWarnC : t.ssdTempWarnC;
    if (d.tempC >= lim) wearing.push({ sev: 'warning', text: `running at ${Math.round(d.tempC)} °C (limit ${lim} °C)` });
  }
  // Old damage that isn't growing: shown as "Watch", never alerted.
  const watch: string[] = [];
  for (const k of WATCH_COUNTERS) {
    const cur = d[k];
    if (cur != null && cur > 0 && !rising.includes(k)) watch.push(WATCH_TEXT[k](cur));
  }
  const all = [...failing, ...wearing];
  const status = all.some((x) => x.sev === 'critical') ? 'critical' : all.length ? 'warning' : 'ok';
  const order = (a: { sev: string }, b: { sev: string }) => (a.sev === b.sev ? 0 : a.sev === 'critical' ? -1 : 1);
  return {
    view: {
      ...d,
      key: driveKey(d),
      status,
      problems: [...all].sort(order).map((x) => x.text),
      rising: rising.length ? rising : undefined,
      watch: watch.length ? watch : undefined,
    },
    failing,
    wearing,
  };
}

export function hardwareView(hw: HealthHardware | null, baseline: HealthHwBaseline | null | undefined, t: HealthThresholds): HealthHardwareView | null {
  if (!hw) return null;
  const rank = { critical: 0, warning: 1, ok: 2 } as const;
  const drives = (hw.drives ?? [])
    .map((d) => judgeDrive(d, baseline?.drives?.[driveKey(d)], t).view)
    .sort((a, b) => rank[a.status] - rank[b.status] || a.device.localeCompare(b.device));
  return { at: new Date(hw.at).toISOString(), drives, pools: hw.pools ?? [], ecc: hw.ecc, tools: hw.tools };
}

/** A raw sample's CPU temperature, for the sustained check. */
export interface TempPoint {
  at: Date;
  cpuTempC: number | null;
}

export interface HardwareIssueInput {
  hardware: HealthHardware | null;
  baseline: HealthHwBaseline | null | undefined;
  /** Latest sample's fast readings. */
  fast: HealthHwFast | undefined;
  /** Raw samples over the last cpuTempMinutes, oldest first. */
  recent: TempPoint[];
  thresholds: HealthThresholds;
  intervalSec: number;
  now: Date;
}

const POOL_OK = new Set(['ONLINE']);

export function hardwareIssues(i: HardwareIssueInput): HealthIssue[] {
  const t = i.thresholds;
  const out: HealthIssue[] = [];
  const worst = (xs: { sev: 'warning' | 'critical' }[]) => (xs.some((x) => x.sev === 'critical') ? 'critical' : 'warning');

  for (const d of i.hardware?.drives ?? []) {
    const v = judgeDrive(d, i.baseline?.drives?.[driveKey(d)], t);
    if (v.failing.length) {
      out.push({ key: 'drive', severity: worst(v.failing), subject: v.view.key, message: `Drive ${driveLabel(d)}: ${v.failing.map((x) => x.text).join('; ')}` });
    }
    if (v.wearing.length) {
      out.push({ key: 'drive_wear', severity: worst(v.wearing), subject: v.view.key, message: `Drive ${driveLabel(d)}: ${v.wearing.map((x) => x.text).join('; ')}` });
    }
  }

  for (const p of i.hardware?.pools ?? []) {
    if (!POOL_OK.has(p.state)) {
      out.push({ key: 'zfs', severity: 'critical', subject: p.name, message: `ZFS pool ${p.name} is ${p.state}` });
    } else if (p.errors > 0 || p.dataErrors) {
      out.push({ key: 'zfs', severity: 'warning', subject: p.name, message: `ZFS pool ${p.name} has ${p.dataErrors ? 'data errors' : `${p.errors} read/write/checksum error${p.errors === 1 ? '' : 's'}`}` });
    }
  }

  const ecc = i.hardware?.ecc;
  if (ecc) {
    const base = i.baseline?.ecc ?? { corrected: 0, uncorrected: 0 };
    if (ecc.uncorrected > base.uncorrected) {
      out.push({ key: 'ecc', severity: 'critical', subject: 'memory', message: `${ecc.uncorrected - base.uncorrected} uncorrectable memory (ECC) error${ecc.uncorrected - base.uncorrected === 1 ? '' : 's'} since boot` });
    } else if (ecc.corrected > base.corrected) {
      out.push({ key: 'ecc', severity: 'warning', subject: 'memory', message: `${ecc.corrected - base.corrected} corrected memory (ECC) error${ecc.corrected - base.corrected === 1 ? '' : 's'}: a DIMM may be going bad` });
    }
  }

  // CPU temperature: sustained over the sensor's own "high" mark (or the setting), or at its critical mark now.
  const f = i.fast;
  if (f?.cpuTempC != null) {
    const limit = f.cpuTempHigh ?? t.cpuTempWarnC;
    const crit = f.cpuTempCrit ?? limit + 10;
    if (f.cpuTempC >= crit) {
      out.push({ key: 'temp', severity: 'critical', subject: 'cpu', message: `CPU at ${Math.round(f.cpuTempC)} °C (critical ${Math.round(crit)} °C)` });
    } else if (sustainedTemp(i.recent, limit, t.cpuTempMinutes, i.intervalSec, i.now)) {
      out.push({ key: 'temp', severity: 'warning', subject: 'cpu', message: `CPU above ${Math.round(limit)} °C for ${t.cpuTempMinutes} min (now ${Math.round(f.cpuTempC)} °C)` });
    }
  }
  // The management chip's own verdicts (Dell/Supermicro/HPE via local IPMI).
  for (const x of f?.temps ?? []) {
    if (x.source !== 'ipmi' || (x.status !== 'warning' && x.status !== 'critical')) continue;
    out.push({ key: 'temp', severity: x.status, subject: x.label, message: `${x.label} at ${Math.round(x.c)} °C (the server flags it ${x.status})` });
  }
  for (const fan of f?.fans ?? []) {
    if (fan.status === 'warning' || fan.status === 'critical') {
      out.push({ key: 'fan', severity: fan.status, subject: fan.label, message: `Fan ${fan.label} ${fan.status === 'critical' ? 'failing' : 'out of range'} (${Math.round(fan.rpm)} RPM)` });
    }
  }
  for (const p of f?.psus ?? []) {
    if (!p.ok) out.push({ key: 'psu', severity: 'critical', subject: p.label, message: `${p.label}: ${p.status ?? 'fault'}` });
  }
  // Raspberry Pi firmware flags (agent 0.16+).
  const pi = f?.pi;
  if (pi?.underVoltNow) {
    out.push({ key: 'power', severity: 'critical', subject: 'under-voltage', message: 'Under-voltage now: the power supply can\'t keep up, which corrupts SD cards and causes random crashes. Use the official supply and a short, thick cable; power USB drives from a powered hub.' });
  } else if (pi?.underVoltSinceBoot) {
    out.push({ key: 'power', severity: 'warning', subject: 'under-voltage', message: 'Under-voltage happened since the last restart (the supply dipped under load). Check the power supply and cable; this clears after a restart once the supply holds up.' });
  }
  if (pi && !pi.underVoltNow && (pi.throttledNow || pi.softTempNow)) {
    out.push({ key: 'temp', severity: 'warning', subject: 'throttle', message: 'The Pi is slowing itself down to stay cool. Add a heatsink or fan, or improve airflow.' });
  }
  return out;
}

function sustainedTemp(points: TempPoint[], limit: number, minutes: number, intervalSec: number, now: Date): boolean {
  const since = now.getTime() - minutes * 60_000;
  const inWin = points.filter((p) => p.at.getTime() >= since);
  const iv = Math.max(1, intervalSec || 30);
  if (inWin.length < Math.max(2, Math.floor(((minutes * 60) / iv) * 0.6))) return false;
  if (inWin[0].at.getTime() > since + Math.max(iv, 30) * 2000) return false;
  return inWin.every((p) => p.cpuTempC != null && p.cpuTempC >= limit);
}
