// Health monitoring — resource health reported by the Cerebro agent.
// See docs/health-monitoring.md.

import type { OsUpdateStatus } from './os-updates';
import type { AgentConnectionDto } from './fabric';

/** One filesystem in a health sample. */
export interface HealthDisk {
  mount: string;
  device?: string;
  fs?: string;
  totalBytes: number;
  usedBytes: number;
  /** Used %. */
  pct: number;
  /** Linux only: inodes used %. */
  inodesPct?: number;
  /** Agent 0.14+: what kind of disk this is (older agents: guessed by the server). */
  kind?: DiskKind;
  /** Agent 0.14+: mounted read-only (a disk image, a cryptex, a recovery volume…). */
  readOnly?: boolean;
  /** Server-added: you ignored this disk ('ignore') or turned alerts on for it ('watch'). */
  override?: DiskOverrideMode;
  /** Server-added: counts toward the score, the fleet row and alerts. */
  watched?: boolean;
}

/**
 * What a volume is, so Health can tell your real disks from noise
 * (docs/health-monitoring.md → Disks):
 * - main: the disk the OS lives on (`/`, macOS `/System/Volumes/Data`, Windows `C:`)
 * - extra: any other writable local disk (data disks, /home, USB drives, `D:`)
 * - network: a NAS share (CIFS/SMB/NFS/AFP, Windows network drive) — the space belongs to the NAS
 * - virtual: read-only or synthetic (disk images, macOS cryptex / Xcode simulator runtimes, loop devices)
 */
export type DiskKind = 'main' | 'extra' | 'network' | 'virtual';
export const DISK_KINDS: DiskKind[] = ['main', 'extra', 'network', 'virtual'];

/** Per-disk choice you made: ignore it, or watch a disk its kind wouldn't watch. */
export type DiskOverrideMode = 'ignore' | 'watch';

/** One saved per-disk choice (Settings → Health → Ignored disks). */
export interface HealthDiskOverride {
  agentId: string;
  machineName: string;
  mount: string;
  mode: DiskOverrideMode;
  /** Disk size when the choice was made; the page flags a later size change. */
  totalBytes: number | null;
  /** ISO time. */
  createdAt: string;
  createdBy: string | null;
}

const NETWORK_FS = new Set([
  'cifs', 'smb', 'smb2', 'smb3', 'smbfs', 'nfs', 'nfs4', 'afpfs', 'webdav', 'davfs', 'fuse.sshfs', 'sshfs', 'ncpfs', '9p',
  'fuse.rclone', 'glusterfs', 'fuse.glusterfs', 'ceph', 'fuse.ceph',
]);

/**
 * Mounts that are synthetic whatever the agent says: macOS cryptex mounts (Xcode iOS
 * Simulator runtimes live under cryptexd/mnt/com.apple.iPhoneOS.Simulator…, read-only,
 * ~100% full by design), CoreSimulator runtime images, and Linux loop/snap images.
 */
const VIRTUAL_MOUNT = [
  /\/com\.apple\.security\.cryptexd\//i,
  /\/Developer\/CoreSimulator\//i,
  /\/Cryptexes\//i,
  /^\/(private\/)?var\/run\//i,
  /^\/snap\//,
];

function isMainMount(mount: string, os: string): boolean {
  if (os === 'windows') return /^c:\\?$/i.test(mount);
  if (os === 'darwin') return mount === '/System/Volumes/Data' || mount === '/';
  return mount === '/';
}

/**
 * The disk's kind: the agent's own tag when it sent one (0.14+), else a guess from
 * mount, filesystem and device. Main beats read-only (macOS `/` is sealed read-only).
 */
export function classifyDisk(d: Pick<HealthDisk, 'mount' | 'fs' | 'device' | 'kind' | 'readOnly'>, os?: string | null): DiskKind {
  const o = (os ?? '').toLowerCase();
  const fs = (d.fs ?? '').toLowerCase();
  const dev = (d.device ?? '').toLowerCase();
  if (VIRTUAL_MOUNT.some((re) => re.test(d.mount))) return 'virtual';
  if (d.kind && DISK_KINDS.includes(d.kind)) return d.kind;
  if (NETWORK_FS.has(fs) || dev.startsWith('//') || dev.startsWith('\\\\') || /^[^/]+:\//.test(dev)) return 'network';
  if (isMainMount(d.mount, o)) return 'main';
  if (d.readOnly) return 'virtual';
  if (fs === 'iso9660' || fs === 'udf' || fs === 'squashfs' || dev.startsWith('/dev/loop')) return 'virtual';
  return 'extra';
}

/** Does this disk count toward score, fleet row and alerts? Your choice beats its kind. */
export function isDiskWatched(kind: DiskKind, override?: DiskOverrideMode | null): boolean {
  if (override === 'ignore') return false;
  if (override === 'watch') return true;
  return kind === 'main' || kind === 'extra';
}

/** Annotate a sample's disks with kind + watched, given your saved choices (mount → mode). */
export function annotateDisks(disks: HealthDisk[] | undefined, os: string | null | undefined, overrides?: Map<string, DiskOverrideMode> | null): HealthDisk[] | undefined {
  if (!disks) return disks;
  return disks.map((d) => {
    const kind = classifyDisk(d, os);
    const override = overrides?.get(d.mount);
    return { ...d, kind, ...(override ? { override } : {}), watched: isDiskWatched(kind, override) };
  });
}

/** Friendly name for a mount: "Macintosh HD" for the macOS Data volume, the volume name under /Volumes. */
export function diskLabel(d: Pick<HealthDisk, 'mount'>, os?: string | null): string {
  const o = (os ?? '').toLowerCase();
  if (o === 'darwin') {
    if (d.mount === '/System/Volumes/Data' || d.mount === '/') return 'Macintosh HD';
    const m = /^\/Volumes\/([^/]+)$/.exec(d.mount);
    if (m) return m[1];
  }
  if (o === 'windows' && /^[a-z]:\\?$/i.test(d.mount)) return d.mount.slice(0, 2).toUpperCase();
  return d.mount;
}

/** One sample as the agent sends it. Absent fields = the OS doesn't expose it. */
export interface HealthSample {
  /** Unix ms, end of the sample window. */
  at: number;
  /** Seconds this sample covers. */
  spanSec: number;
  cpuPct?: number;
  /** Peak of the ~10 s sub-samples inside the window. */
  cpuMaxPct?: number;
  load1?: number;
  load5?: number;
  load15?: number;
  memTotal?: number;
  memUsed?: number;
  memPct?: number;
  swapTotal?: number;
  swapUsed?: number;
  swapPct?: number;
  disks?: HealthDisk[];
  diskReadBps?: number;
  diskWriteBps?: number;
  netRxBps?: number;
  netTxBps?: number;
  uptimeSec?: number;
  procs?: number;
  /** Agent 0.15+, Linux: temperatures, fans, power (absent in VMs / without sensors). */
  hw?: HealthHwFast;
}

// ── Hardware (agent 0.15+, docs/health-monitoring.md#hardware) ──────────────

export type HealthTempKind = 'cpu' | 'board' | 'inlet' | 'exhaust' | 'drive' | 'gpu' | 'other';

export interface HealthHwTemp {
  label: string;
  kind: HealthTempKind;
  /** °C. */
  c: number;
  /** The sensor's own high / critical marks, when it publishes them. */
  high?: number;
  crit?: number;
  /** "hwmon" (kernel sensors) | "ipmi" (the server's management chip, read locally). */
  source: string;
  /** IPMI only: the BMC's verdict ("ok" | "warning" | "critical"). */
  status?: string;
}

export interface HealthHwFan {
  label: string;
  rpm: number;
  source: string;
  status?: string;
}

export interface HealthHwPSU {
  label: string;
  ok: boolean;
  /** The BMC's words, e.g. "Presence detected, Power Supply AC lost". */
  status?: string;
  watts?: number;
}

/** Fast hardware readings carried on every sample. */
export interface HealthHwFast {
  /** Hottest CPU package reading, °C. */
  cpuTempC?: number;
  cpuTempHigh?: number;
  cpuTempCrit?: number;
  /** CPU package power (RAPL), W. */
  cpuWatts?: number;
  /** Whole-system draw from the BMC (at the wall), W. */
  powerWatts?: number;
  inletC?: number;
  temps?: HealthHwTemp[];
  fans?: HealthHwFan[];
  psus?: HealthHwPSU[];
  /** Raspberry Pi firmware flags (agent 0.16+): "Now" = current, "SinceBoot" = until next restart. */
  pi?: HealthPiPower;
}

export interface HealthPiPower {
  underVoltNow: boolean;
  underVoltSinceBoot: boolean;
  cappedNow: boolean;
  cappedSinceBoot: boolean;
  throttledNow: boolean;
  throttledSinceBoot: boolean;
  softTempNow: boolean;
  softTempSinceBoot: boolean;
  raw?: string;
  /** firmware | vcgencmd | hwmon (hwmon only knows under-voltage now). */
  source: string;
}

export type HealthDriveType = 'hdd' | 'ssd' | 'nvme' | 'unknown';

/** One physical drive's SMART summary. */
export interface HealthDrive {
  device: string;
  /** smartctl -d value when not automatic (e.g. "megaraid,0"). */
  devType?: string;
  model?: string;
  serial?: string;
  firmware?: string;
  type: HealthDriveType;
  bytes?: number;
  /** SMART overall self-assessment. */
  health: 'passed' | 'failed' | 'unknown';
  /** Spun down at the last check; figures are from when it was last awake. */
  standby?: boolean;
  /** Life used, 0–100. */
  wearPct?: number;
  tempC?: number;
  powerOnHours?: number;
  reallocated?: number;
  pending?: number;
  uncorrectable?: number;
  mediaErrors?: number;
  crcErrors?: number;
  /** NVMe critical-warning bits; non-zero = the drive is warning about itself. */
  criticalWarning?: number;
  sparePct?: number;
  spareThreshold?: number;
  error?: string;
}

export interface HealthPool {
  name: string;
  /** ONLINE, DEGRADED, FAULTED, UNAVAIL, SUSPENDED … */
  state: string;
  bytes?: number;
  capPct?: number;
  /** Read + write + checksum errors over every device in the pool. */
  errors: number;
  dataErrors?: string;
  /** Last scrub / resilver line. */
  scan?: string;
  status?: string;
}

/** Which helpers the machine has, so the page can say what to install. */
export interface HealthHwTools {
  smartctl: boolean;
  ipmitool: boolean;
  ipmiDevice: boolean;
  zpool: boolean;
  sensors: boolean;
  /** A VM / container: nothing physical to read. */
  virtual: boolean;
  /** Agent 0.16+: the firmware lists a management chip (SMBIOS type 38) or /dev/ipmi0 exists. Undefined on older agents. */
  bmc?: boolean;
  /** Agent 0.16+: device-tree model on ARM boards, DMI vendor + product elsewhere. */
  board?: string;
  /** Agent 0.16+: buses its physical disks sit on (nvme, sata, usb, mmc, virtio). */
  diskBuses?: string[];
}

/** The slow hardware report (every 30 min): drives, ZFS pools, ECC memory errors. */
export interface HealthHardware {
  /** Unix ms. */
  at: number;
  drives?: HealthDrive[];
  pools?: HealthPool[];
  ecc?: { corrected: number; uncorrected: number };
  tools: HealthHwTools;
}

/** Error counters as they were when first seen or last acknowledged ("Mark as seen"). */
export interface HealthHwCounters {
  reallocated?: number;
  pending?: number;
  uncorrectable?: number;
  mediaErrors?: number;
  crcErrors?: number;
}

export interface HealthHwBaseline {
  /** Drive key (model|serial, else device) → counters. */
  drives: Record<string, HealthHwCounters>;
  ecc?: { corrected: number; uncorrected: number };
}

/** A drive as the page shows it: what it is, plus what's wrong with it. */
export interface HealthDriveView extends HealthDrive {
  key: string;
  status: 'ok' | 'warning' | 'critical';
  /** Plain-words problems, worst first. */
  problems: string[];
  /** Counters that went up since they were last marked as seen. */
  rising?: (keyof HealthHwCounters)[];
  /**
   * "Watch": bad-sector / error counts the drive already had when Cerebro first saw it
   * (or when they were last marked as seen). They don't alert or lower the score, but
   * the drive isn't shown as plain Healthy. Plain words, e.g. "86 uncorrectable errors".
   */
  watch?: string[];
}

export interface HealthHardwareView {
  /** ISO time of the slow report. */
  at: string | null;
  drives: HealthDriveView[];
  pools: HealthPool[];
  ecc?: { corrected: number; uncorrected: number };
  tools: HealthHwTools | null;
}

export function driveKey(d: Pick<HealthDrive, 'model' | 'serial' | 'device' | 'devType'>): string {
  return d.serial ? `${d.model ?? ''}|${d.serial}` : `${d.device}${d.devType ? `|${d.devType}` : ''}`;
}

/** Hardware / OS facts, sent on connect and every few hours. */
export interface HealthInventory {
  hostname?: string;
  os: string;
  arch: string;
  platform?: string;
  platformVersion?: string;
  platformFamily?: string;
  kernelVersion?: string;
  cpuModel?: string;
  cpuCores?: number;
  cpuThreads?: number;
  memTotal?: number;
  /** kvm, vmware, lxc, docker, … when virtualized. */
  virtSystem?: string;
  /** "guest" | "host". */
  virtRole?: string;
  hasBattery: boolean;
  /** Unix seconds. */
  bootTime?: number;
  macs?: string[];
  ips?: string[];
}

/** agent → broker: queued samples (a backlog after a reconnect) + inventory when due. */
export interface FabricHealthFrame {
  t: 'health';
  samples?: HealthSample[];
  inventory?: HealthInventory;
  /** Agent 0.15+: drives / ZFS / ECC, every 30 min and on reconnect. */
  hardware?: HealthHardware;
}

/** broker → agent: re-check drives, pools and ECC now (agent 0.15+). */
export interface FabricHardwareCheckFrame {
  t: 'hardware-check';
}

/** broker → agent: change the reporting cadence live (0 disables). */
export interface FabricHealthConfigFrame {
  t: 'health-config';
  healthIntervalMs: number;
}

/** broker → agent: report a fresh sample now. */
export interface FabricHealthNowFrame {
  t: 'health-now';
}

/** How a machine is treated: servers alert when offline; workstations don't. */
export type HealthRole = 'server' | 'workstation';

export type HealthStatus = 'ok' | 'warning' | 'critical' | 'offline' | 'unknown';

export type HealthIssueKey =
  | 'offline' | 'disk' | 'memory' | 'cpu' | 'inodes' | 'stale'
  // Hardware (agent 0.15+)
  | 'temp' | 'drive' | 'drive_wear' | 'zfs' | 'fan' | 'psu' | 'ecc'
  // Raspberry Pi under-voltage (agent 0.16+)
  | 'power';

export interface HealthIssue {
  key: HealthIssueKey;
  severity: 'warning' | 'critical';
  message: string;
  /** e.g. the mount for a disk issue. */
  subject?: string;
}

/** Global thresholds (Settings `health.thresholds`). Durations in minutes. */
export interface HealthThresholds {
  diskWarnPct: number;
  diskCritPct: number;
  memWarnPct: number;
  memCritPct: number;
  /** Memory must stay over its limit this long before it counts. */
  memMinutes: number;
  cpuWarnPct: number;
  cpuMinutes: number;
  /** A server offline this long raises a critical issue (alerting itself is Fabric's offline alert). */
  offlineMinutes: number;
  /** CPU temperature limit, °C, for sensors that don't publish their own "high" mark. */
  cpuTempWarnC: number;
  /** CPU must stay at/over its limit this long before it counts. */
  cpuTempMinutes: number;
  /** SSD / NVMe life used: warn, then critical. */
  driveWearWarnPct: number;
  driveWearCritPct: number;
  /** Drive temperature limits, °C. */
  hddTempWarnC: number;
  ssdTempWarnC: number;
}

export const DEFAULT_HEALTH_THRESHOLDS: HealthThresholds = {
  diskWarnPct: 85,
  diskCritPct: 95,
  memWarnPct: 90,
  memCritPct: 97,
  memMinutes: 15,
  cpuWarnPct: 95,
  cpuMinutes: 15,
  offlineMinutes: 3,
  cpuTempWarnC: 90,
  cpuTempMinutes: 5,
  driveWearWarnPct: 80,
  driveWearCritPct: 90,
  hddTempWarnC: 55,
  ssdTempWarnC: 70,
};

export interface HealthSettings {
  /** Reporting cadence pushed to every agent. 0 = health collection off. */
  intervalSec: number;
  thresholds: HealthThresholds;
}

export const DEFAULT_HEALTH_INTERVAL_SEC = 30;

/** Online/offline seconds over a window. offlineSec counts only time since the agent was enrolled. */
export interface HealthAvailability {
  windowSec: number;
  onlineSec: number;
  offlineSec: number;
  /** 0–100, null when the window has no coverage at all yet. */
  pct: number | null;
}

/** One row on the Health page. */
export interface HealthMachine {
  agentId: string;
  name: string;
  hostname?: string | null;
  os?: string | null;
  osVersion?: string | null;
  localIp?: string | null;
  tags: string[];
  /** Fabric agent connection status. */
  online: boolean;
  lastSeenAt?: string | null;
  role: HealthRole;
  /** True when the role was set by an operator (not auto-detected). */
  roleOverridden: boolean;
  status: HealthStatus;
  /** 0–100; null while there's no data (or a workstation is just offline). */
  score: number | null;
  issues: HealthIssue[];
  /** Latest sample; null until the agent's first report (or an agent older than 0.6). */
  latest: HealthSample | null;
  /** ISO time of the latest sample. */
  latestAt?: string | null;
  inventory: HealthInventory | null;
  agentVersion?: string | null;
  /** Encrypted or plaintext link to Cerebro (docs/fabric-remote-access.md#encrypted-connection). */
  connection?: AgentConnectionDto;
  /** Last 24 h of CPU / memory, ~48 points, for sparklines. */
  spark: { at: string; cpu: number | null; mem: number | null }[];
  availability: { day: HealthAvailability; week: HealthAvailability; month: HealthAvailability };
  /** Drives, ZFS pools, ECC (agent 0.15+, Linux); null before the first hardware report. */
  hardware?: HealthHardwareView | null;
  /** OS updates the agent found (agent 0.7+); null before its first report. */
  updates: OsUpdateStatus | null;
  /** Fabric mode of this agent: "endpoint" or "waypoint". */
  mode?: string;
  /**
   * Waypoints running on this same machine that defer to this agent (same hostname
   * + a shared physical MAC). Their health is hidden and switched off.
   */
  alsoRunning?: HealthPeer[];
  /** Set on a Waypoint that defers to an endpoint agent on the same machine. */
  deferredTo?: HealthPeer | null;
}

/** Another Cerebro agent on the same machine. */
export interface HealthPeer {
  agentId: string;
  name: string;
  mode: string;
}

export interface HealthFleet {
  machines: HealthMachine[];
  totals: { machines: number; ok: number; warning: number; critical: number; offline: number; unknown: number };
  settings: HealthSettings;
}

export type HealthRange = '1h' | '24h' | '7d' | '30d';

/** One chart point (averages over the point's bucket; *Max = peak). */
export interface HealthSeriesPoint {
  at: string;
  cpu: number | null;
  cpuMax: number | null;
  mem: number | null;
  swap: number | null;
  disk: number | null;
  netRx: number | null;
  netTx: number | null;
  read: number | null;
  write: number | null;
  /** Per-mount used %. */
  disks: Record<string, number> | null;
  /** Hottest CPU temperature (°C; peak over the bucket). */
  cpuTemp?: number | null;
  /** CPU package watts (average). */
  cpuWatts?: number | null;
  /** Whole-system watts from the BMC (average). */
  power?: number | null;
}

export interface HealthSeries {
  range: HealthRange;
  /** "raw" | "5m" | "1h" — the resolution the points came from. */
  resolution: string;
  points: HealthSeriesPoint[];
}

// ── "Get more from this machine" (Health → Hardware, MCP hardwareGaps) ──────

export type HardwareKind = 'server' | 'pc' | 'sbc' | 'virtual' | 'other-os' | 'unknown';

export interface HardwareStep {
  /** What it unlocks, e.g. "Drive health (SMART)". */
  title: string;
  /** Command to run on the machine. */
  command?: string;
  /** One sentence on why / what to expect. */
  detail?: string;
}

export interface HardwareAdvice {
  kind: HardwareKind;
  /** "Raspberry Pi 5 Model B Rev 1.0", "Server with a management chip", … */
  label: string;
  /** What Cerebro already reads on it. */
  reading: string[];
  /** Things to install or turn on to see more. */
  steps: HardwareStep[];
  /** Limits no install fixes, with what to do instead. */
  notes: string[];
}

export interface HardwareAdviceInput {
  os?: string | null;
  agentVersion?: string | null;
  tools?: HealthHwTools | null;
  inventory?: Pick<HealthInventory, 'arch' | 'virtRole' | 'cpuModel'> | null;
  fast?: HealthHwFast | null;
  driveCount?: number;
  poolCount?: number;
  hasEcc?: boolean;
}

const SBC_RE = /raspberry pi|odroid|orange pi|rock ?(pi|\d)|radxa|jetson|pine64|banana pi|libre computer|khadas/i;

function verAtLeast(v: string, min: string): boolean {
  const a = v.replace(/^v/, '').split('.').map((x) => parseInt(x, 10) || 0);
  const b = min.split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return true;
}

/** Which kind of box this is, from what the agent reports. */
export function hardwareKind(i: HardwareAdviceInput): HardwareKind {
  const os = (i.os ?? '').toLowerCase();
  if (os && os !== 'linux') return 'other-os';
  const t = i.tools;
  if (t?.virtual || i.inventory?.virtRole === 'guest') return 'virtual';
  if (!t) return 'unknown';
  if (t.board && SBC_RE.test(t.board)) return 'sbc';
  if (t.bmc || t.ipmiDevice || i.fast?.powerWatts != null || i.fast?.psus?.length) return 'server';
  const arch = (i.inventory?.arch ?? '').toLowerCase();
  if (/^(arm|aarch)/.test(arch)) return 'sbc';
  return 'pc';
}

/**
 * Plain-words guidance for one machine: what is read, what to install to read more,
 * and what can't be read on this kind of hardware (with the alternative).
 */
export function hardwareAdvice(i: HardwareAdviceInput): HardwareAdvice {
  const kind = hardwareKind(i);
  const t = i.tools;
  const f = i.fast ?? undefined;
  const steps: HardwareStep[] = [];
  const notes: string[] = [];
  const reading: string[] = [];
  const board = t?.board;

  if (kind === 'other-os') {
    return { kind, label: 'Not Linux', reading, steps, notes: ['Hardware readings (temperatures, drives, power) are Linux-only for now.'] };
  }
  if (kind === 'virtual') {
    return { kind, label: 'Virtual machine or container', reading, steps, notes: ['Temperatures, fans, drives and power are read on the host it runs on, not inside it.'] };
  }
  if (!t) {
    const old = i.agentVersion && !verAtLeast(i.agentVersion, '0.15.0');
    return {
      kind,
      label: 'Unknown',
      reading,
      steps: old ? [{ title: 'Update the agent', detail: `Agent ${i.agentVersion} is too old to read hardware (needs 0.15.0+). It updates itself on its next connect.` }] : [],
      notes: old ? [] : ['No hardware report yet. The agent sends one a minute or so after it connects, then every 30 minutes.'],
    };
  }

  if (f?.cpuTempC != null) reading.push('CPU temperature');
  if (f?.cpuWatts != null) reading.push('CPU power');
  if (f?.fans?.length) reading.push(`${f.fans.length} fan${f.fans.length === 1 ? '' : 's'}`);
  if (f?.powerWatts != null) reading.push('power at the wall');
  if (f?.inletC != null) reading.push('inlet temperature');
  if (f?.psus?.length) reading.push('power supplies');
  if (f?.pi) reading.push('supply voltage and throttling');
  if (i.driveCount) reading.push(`SMART on ${i.driveCount} drive${i.driveCount === 1 ? '' : 's'}`);
  if (i.poolCount) reading.push('ZFS pools');
  if (i.hasEcc) reading.push('ECC memory errors');

  const buses = t.diskBuses;
  const smartable = buses ? buses.some((b) => b === 'nvme' || b === 'sata' || b === 'usb') : undefined;
  const sdOnly = buses ? buses.includes('mmc') && !smartable : false;
  const oldAgent = t.bmc === undefined;

  // Drives
  if (!t.smartctl) {
    if (kind === 'sbc') {
      if (smartable) steps.push({ title: 'Drive health (SMART) for its USB / NVMe drive', command: 'apt install smartmontools', detail: 'Reads wear, temperature and bad sectors. SD cards report nothing either way.' });
      else if (smartable === undefined) steps.push({ title: 'Drive health (SMART), if it has a USB or NVMe drive', command: 'apt install smartmontools', detail: 'SD cards and eMMC have no SMART, so skip this if it only boots from a card.' });
    } else if (smartable !== false) {
      steps.push({ title: 'Drive health (SMART)', command: 'apt install smartmontools', detail: 'Reads each drive\'s wear, temperature, power-on hours and bad sectors. Cerebro checks every 30 minutes and never wakes sleeping disks.' });
    }
  }
  if (sdOnly) {
    notes.push('It runs from an SD card or eMMC, which has no health data at all. Cards tend to fail without warning, so keep its backups current; moving the system to a USB SSD or NVMe drive makes drive health readable.');
  }

  // Management chip
  if (kind === 'server') {
    if (!t.ipmitool) steps.push({ title: 'Fans, inlet temperature, power at the wall and power supplies', command: 'apt install ipmitool', detail: 'Reads the server\'s management chip locally, so no iDRAC / iLO licence or network access is needed.' });
    else if (!t.ipmiDevice) steps.push({ title: 'Load the management chip driver', command: 'modprobe ipmi_devintf ipmi_si', detail: 'ipmitool is installed but /dev/ipmi0 is missing. Cerebro tries this itself once; if it still fails, check the BIOS has IPMI over KCS enabled.' });
  } else if (kind === 'pc' && oldAgent && !t.ipmitool) {
    steps.push({ title: 'Only if this is a server with a management chip (Dell, Supermicro, HPE)', command: 'apt install ipmitool', detail: 'Desktops, mini PCs and NAS boxes don\'t have one; skip it there.' });
  }

  // Sensors
  if (kind === 'pc' && (!t.sensors || !f?.fans?.length)) {
    steps.push({ title: t.sensors ? 'Fan speeds and board temperatures' : 'Temperatures and fan speeds', command: 'apt install lm-sensors && sensors-detect --auto', detail: 'Loads the motherboard\'s sensor driver (nct6775, it87 …). Mini PCs and laptops often have no fan sensor to find.' });
  }
  if (kind === 'sbc' && !t.sensors) {
    notes.push('No temperature sensor found. On Raspberry Pi OS the CPU sensor appears once the board\'s firmware drivers load; a minimal image may lack them.');
  }

  // Power
  if (f?.powerWatts == null && kind !== 'server') {
    notes.push(kind === 'sbc'
      ? 'Boards like this have no power meter. To see watts, plug it into a smart plug with energy monitoring in Home Assistant.'
      : `There is no wall-power meter on ${kind === 'pc' ? 'a desktop or mini PC' : 'this machine'}${f?.cpuWatts != null ? ' (CPU power is shown)' : ''}. A smart plug with energy monitoring in Home Assistant gives whole-machine watts.`);
  }

  const label = board || (kind === 'server' ? 'Server with a management chip' : kind === 'sbc' ? 'Single-board computer' : kind === 'pc' ? 'Desktop / mini PC' : 'Linux machine');
  return { kind, label, reading, steps, notes };
}
