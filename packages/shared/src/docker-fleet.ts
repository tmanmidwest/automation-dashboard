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
  /** A newer *published* image is available for its tag — "Pull & recreate" would change it. */
  hasUpdate: boolean;
  /**
   * Cerebro's own plumbing: the socket proxy this host's connector talks through,
   * a container of Cerebro's own stack, or a guarded update's temporary test proxy.
   * These are updated through the Cerebro plumbing panel, never plain Recreate.
   */
  plumbing?: PlumbingRole;
  /** What kind of update this is and what it would change (absent for stopped containers). */
  update?: FleetImageUpdate;
}

/**
 * One container's image-update state. Exactly one applies:
 * - `pull`    — the tag now points at a different published image (Pull & recreate)
 * - `source`  — built on the host by App Replicator and the git repo has new commits (Redeploy from git)
 * - `base`    — built on the host and the image it was built FROM has moved (Rebuild picks up base fixes)
 * - `local`   — built on the host; the registry tag isn't its source, nothing to pull
 * - `current` — running the image the tag points at
 * - `unknown` — registry couldn't be read (private, offline, rate-limited)
 * - `checking`— not checked yet (first look after a restart)
 */
export type FleetUpdateKind = 'pull' | 'source' | 'base' | 'local' | 'current' | 'unknown' | 'checking';

export interface FleetImageUpdate {
  kind: FleetUpdateKind;
  /** When the registry was last asked (ISO). */
  checkedAt?: string;
  /** "Docker Hub", "ghcr.io", … */
  registry?: string;
  /** Running image: short digest, build date (ISO), OCI version label. */
  current?: { digest?: string; created?: string; version?: string };
  /** What the tag points at now (kind `pull`). */
  available?: { digest?: string; created?: string; version?: string };
  /** Release-notes link from the image's OCI source label. */
  notesUrl?: string;
  /** Kind `source`: deployed commit → repo tip. */
  commits?: { from?: string; to?: string };
  /** Why it couldn't be checked (kind `unknown`). */
  reason?: string;
  /** Built on the host: the registry image it was built FROM, and whether that moved since. */
  base?: { ref: string; moved: boolean; how?: 'registry' | 'pulled'; usedCreated?: string };
  /**
   * Pinned version tag with a newer release in the same line ("2.33.6" → "2.33.9" patch,
   * "2.45.0" minor). Never applied automatically: changing the tag is a compose edit.
   */
  newer?: { tag: string; kind: 'patch' | 'minor' };
  /** Newest release of the next major line ("17-alpine"), for information only. */
  nextMajor?: string;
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
  /** How many member containers have a published image update to pull. */
  updates: number;
  /** Set when App Replicator deployed this stack: its deployment, and whether the git repo moved. */
  replicator?: { deploymentId: string; name: string; sourceUpdate: boolean; deployedCommit?: string; availableCommit?: string };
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
  kind: 'check' | 'update' | 'rescue';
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
  /** The health agent on this machine that can bring the proxy back when Cerebro can't reach the host. */
  rescue?: PlumbingRescueInfo;
  lastRescue?: PlumbingRun | null;
}

export interface PlumbingRescueInfo {
  agentId: string | null;
  agentName: string | null;
  agentOnline: boolean;
  agentVersion: string | null;
  /** Health agent on the machine, or a Fabric Waypoint (network gateway) that also runs there. */
  agentKind?: 'agent' | 'waypoint' | null;
  /** The agent is new enough to take the rescue command (0.11.0+). */
  agentSupports: boolean;
  /** How the agent was matched to this host: an IP it reports, its hostname, or the person picked it. */
  match: 'ip' | 'hostname' | 'chosen' | null;
  /** Several agents matched equally well; pick one. */
  ambiguous: { id: string; name: string }[];
  /** The proxy container the agent would bring back, as last seen. */
  proxyName: string | null;
  port: number | null;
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
  /** Health agents, for picking the rescue agent of a host by hand. */
  agents?: { id: string; name: string; online: boolean; kind: 'agent' | 'waypoint'; version: string | null }[];
  core: { hostName: string; instanceId: string; stack: string | null; members: CerebroCoreMember[] } | null;
  checkedAt: string;
}
