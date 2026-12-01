// Aggregated multi-host Docker view ("Docker Fleet"). One merged tree across
// every enabled Docker connector instance, built server-side from each
// connector's existing overview + resource lists. See the DockerFleet screen.

/** One container within a host's stack. */
export interface FleetMember {
  instanceId: string;
  id: string;        // container id
  name: string;
  image: string;
  service?: string;
  /** Published ports, pre-formatted by the connector (e.g. "8080→80/tcp"). Absent when none are published. */
  ports?: string;
  /** running | exited | paused | unhealthy | created | restarting | dead | … */
  status: string;
  /** A newer image is available in the registry. */
  hasUpdate: boolean;
  /**
   * Cerebro's own plumbing: the socket proxy this host's connector talks through,
   * a container of Cerebro's own stack, or a guarded update's temporary test proxy.
   * These are updated through the Cerebro plumbing panel, never plain Recreate.
   */
  plumbing?: PlumbingRole;
}

export type PlumbingRole = 'socket-proxy' | 'cerebro-core' | 'canary';

/** A compose project (or the synthetic "ungrouped" bucket) on one host. */
export interface FleetStack {
  instanceId: string;
  id: string;        // compose project name (stack id)
  name: string;
  /** running | degraded | stopped | unhealthy | error | … */
  status: string;
  containers: number;
  running: number;
  /** How many member containers have an image update available. */
  updates: number;
  /** Cerebro-managed (has stored compose → redeploy/rollback/drift available). */
  managed: boolean;
  members: FleetMember[];
}

/** Per-host rollup + telemetry. */
export interface FleetHostMetrics {
  running: number;
  stopped: number;
  unhealthy: number;
  restarting: number;
  updates: number;
  images?: number;
  diskUsedGb?: number;
  hostLoadPct?: number;
  hostMemUsedPct?: number;
  hostRootDiskPct?: number;
}

export interface FleetHost {
  instanceId: string;
  name: string;
  /** The host's address (explicit SSH host, else the Docker endpoint host) — shown next to the name so operators can reach it directly. Omitted for a socket-only endpoint with no host. */
  address?: string;
  /** The connector's overview call succeeded (host reachable). */
  online: boolean;
  /** Error message when offline. */
  error?: string;
  metrics: FleetHostMetrics;
  stacks: FleetStack[];
}

export interface FleetTotals {
  hosts: number;
  online: number;
  running: number;
  stopped: number;
  unhealthy: number;
  stacks: number;
  updates: number;
  diskUsedGb: number;
}

export interface DockerFleet {
  hosts: FleetHost[];
  totals: FleetTotals;
}


// ── Cerebro plumbing (docs/cerebro-plumbing.md) ──────────────────────

export type PlumbingVerdict = 'safe' | 'review' | 'blocked';
/** Only manual and notify exist in phase 1; auto-if-safe comes later, gated on successful guarded updates. */
export type PlumbingPolicy = 'manual' | 'notify';

export interface PlumbingRun {
  id: string;
  instanceId: string;
  hostName: string;
  containerName: string;
  kind: 'check' | 'update';
  status: string;
  verdict?: PlumbingVerdict | null;
  reasons?: string[];
  message?: string | null;
  oldVersion?: string | null;
  newVersion?: string | null;
  fromImageId?: string | null;
  toImageId?: string | null;
  jobId?: string | null;
  actor?: string | null;
  startedAt: string;
  finishedAt?: string | null;
  log?: string[];
}

export interface PlumbingProxy {
  id: string;
  name: string;
  image: string;
  stack?: string | null;
  status: string;
  /** Short local digest of the running image. */
  digest?: string | null;
  /** Short registry digest for its tag, when known. */
  remoteDigest?: string | null;
  updateAvailable: boolean | null;
  /** Carries the io.cerebro.role=socket-proxy label. */
  labelled: boolean;
}

export interface PlumbingHost {
  instanceId: string;
  hostName: string;
  online: boolean;
  error?: string;
  proxy: PlumbingProxy | null;
  /** Why a guarded update can't run on this host (no proxy, TLS endpoint, …). */
  unsupported?: string;
  /** Test proxies left behind (normally none). */
  canaries: string[];
  lastCheck?: PlumbingRun | null;
  lastUpdate?: PlumbingRun | null;
  running?: PlumbingRun | null;
}

export interface CerebroCoreMember {
  name: string;
  image: string;
  status: string;
  updateAvailable: boolean | null;
}

export interface PlumbingOverview {
  policy: PlumbingPolicy;
  /** Guarded updates that succeeded; auto-update unlocks at 3 in a later phase. */
  successfulUpdates: number;
  canaryPort: number;
  hosts: PlumbingHost[];
  core: { hostName: string; instanceId: string; stack: string | null; members: CerebroCoreMember[] } | null;
  checkedAt: string;
}
