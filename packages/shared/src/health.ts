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

export type HealthIssueKey = 'offline' | 'disk' | 'memory' | 'cpu' | 'inodes' | 'stale';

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
}

export interface HealthSeries {
  range: HealthRange;
  /** "raw" | "5m" | "1h" — the resolution the points came from. */
  resolution: string;
  points: HealthSeriesPoint[];
}
