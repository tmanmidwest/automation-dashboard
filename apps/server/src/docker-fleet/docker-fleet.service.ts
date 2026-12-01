import { BadRequestException, Injectable, OnModuleInit } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { LoggingService } from '../logging/logging.service';
import { ConnectorInstanceService } from '../connectors/connector-instance.service';
import { effectiveSshHost } from '../connectors/docker/docker-ssh';
import type {
  ConnectorResource,
  DockerFleet,
  FleetHost,
  FleetHostMetrics,
  FleetImageUpdate,
  FleetMember,
  FleetStack,
  FleetTotals,
  OverviewMetric,
} from '@cerebro/shared';

const DOCKER = 'docker';
/** Beyond this age, a served snapshot triggers a background refresh (but is still served instantly). */
const SERVE_MAX_MS = 25_000;
/** Keep the cache warm on the fast 15s cadence this long after the page was last used. */
const ACTIVE_WINDOW_MS = 5 * 60_000;
/** Even when idle, refresh at least this often so a login gets fresh-enough data. */
const IDLE_REFRESH_MS = 60_000;
/** Single-row snapshot key. */
const SNAPSHOT_ID = 'singleton';

/**
 * Aggregates every enabled Docker connector instance into one merged tree for the
 * Docker Fleet screen. Reuses each connector's existing overview + resource lists
 * (so image-update chips, host telemetry, stack grouping etc. all carry over) —
 * control still flows through the normal per-instance action/operation endpoints.
 *
 * Computing the tree hits every host over the network, so results are cached and
 * kept warm by a background refresh while the page is in active use — a tap serves
 * the last snapshot instantly instead of waiting on all hosts. `force` recomputes.
 */
@Injectable()
export class DockerFleetService implements OnModuleInit {
  constructor(
    private readonly instances: ConnectorInstanceService,
    private readonly prisma: PrismaService,
    private readonly logging: LoggingService,
  ) {}

  private cache: { at: number; data: DockerFleet } | null = null;
  private inflight: Promise<DockerFleet> | null = null;
  private lastAccess = 0;

  /**
   * Seed the cache from the persisted snapshot on boot, so the first Docker Fleet request
   * after a redeploy serves last-known-good instantly rather than a cold network compute.
   * See docs/dashboard-telemetry-snapshots.md.
   */
  async onModuleInit(): Promise<void> {
    try {
      const row = await this.prisma.dockerFleetSnapshot.findUnique({ where: { id: SNAPSHOT_ID } });
      if (row) this.cache = { at: row.syncedAt.getTime(), data: row.data as unknown as DockerFleet };
    } catch (err) {
      void this.logging.warn('docker-fleet', `Could not seed fleet snapshot: ${err instanceof Error ? err.message : err}`);
    }
  }

  /**
   * The endpoint. Serves any warm cache immediately (stale-while-revalidate): a stale
   * snapshot is returned now and refreshed in the background, so a login never blocks on
   * a cold fan-out. `force` awaits a fresh compute; only a completely empty cache blocks.
   */
  async fleet(force = false): Promise<DockerFleet> {
    this.lastAccess = Date.now();
    if (force || !this.cache) return this.refresh();
    if (Date.now() - this.cache.at >= SERVE_MAX_MS) void this.refresh().catch(() => { /* keep last good */ });
    return this.cache.data;
  }

  /** Recompute (deduping concurrent callers), update the cache, and persist the snapshot. */
  private refresh(): Promise<DockerFleet> {
    if (this.inflight) return this.inflight;
    this.inflight = this.compute()
      .then((data) => { this.cache = { at: Date.now(), data }; this.persist(data); return data; })
      .finally(() => { this.inflight = null; });
    return this.inflight;
  }

  /** Persist the aggregated tree so it survives a redeploy (fire-and-forget). */
  private persist(data: DockerFleet): void {
    const payload = { data: data as unknown as Prisma.InputJsonValue, syncedAt: new Date() };
    void this.prisma.dockerFleetSnapshot
      .upsert({ where: { id: SNAPSHOT_ID }, create: { id: SNAPSHOT_ID, ...payload }, update: payload })
      .catch((err) => void this.logging.warn('docker-fleet', `Persist fleet snapshot failed: ${err instanceof Error ? err.message : err}`));
  }

  /** Fast cadence while the page is in use; a slower floor keeps it fresh enough when idle. */
  @Interval(15_000)
  backgroundRefresh(): void {
    const active = Date.now() - this.lastAccess < ACTIVE_WINDOW_MS;
    const stale = !this.cache || Date.now() - this.cache.at >= IDLE_REFRESH_MS;
    if (active || stale) void this.refresh().catch(() => { /* keep last good cache */ });
  }

  /**
   * Recompute a single host and patch it into the cached tree, so the per-host refresh
   * button on the Docker Fleet page hits only that host instead of the whole fleet.
   * Returns the freshly-computed host; totals + snapshot are updated in place.
   */
  async refreshHost(instanceId: string): Promise<FleetHost> {
    const inst = await this.instances.get(instanceId);
    if (inst.connectorId !== DOCKER) throw new BadRequestException('Not a Docker connector.');
    const host = await this.host(instanceId, inst.name, effectiveSshHost((inst.config as Record<string, unknown>) ?? {}));
    const prev = this.cache?.data.hosts ?? [];
    const hosts = prev.some((h) => h.instanceId === instanceId)
      ? prev.map((h) => (h.instanceId === instanceId ? host : h))
      : [...prev, host];
    hosts.sort((a, b) => a.name.localeCompare(b.name));
    const data = { hosts, totals: this.totals(hosts) };
    this.cache = { at: Date.now(), data };
    this.persist(data);
    return host;
  }

  private async compute(): Promise<DockerFleet> {
    const all = await this.instances.list();
    const docker = all.filter((i) => i.connectorId === DOCKER && i.enabled);
    const hosts = await Promise.all(docker.map((i) => this.host(i.id, i.name, effectiveSshHost((i.config as Record<string, unknown>) ?? {}))));
    hosts.sort((a, b) => a.name.localeCompare(b.name));
    return { hosts, totals: this.totals(hosts) };
  }

  /**
   * Subscribe to every enabled Docker host's live container stream at once, tagging
   * each pushed resource with its instanceId. A host that can't stream is skipped
   * (others still push). Returns one teardown that unsubscribes them all.
   */
  async subscribeAll(onEvent: (evt: { instanceId: string; resource: ConnectorResource }) => void): Promise<() => void> {
    const all = await this.instances.list();
    const docker = all.filter((i) => i.connectorId === DOCKER && i.enabled);
    const unsubs = await Promise.all(
      docker.map(async (i) => {
        try {
          return await this.instances.subscribeLive(i.id, (resource) => onEvent({ instanceId: i.id, resource }));
        } catch {
          return () => { /* this host just won't push */ };
        }
      }),
    );
    return () => {
      for (const u of unsubs) { try { u(); } catch { /* ignore */ } }
    };
  }

  private async host(instanceId: string, name: string, address: string): Promise<FleetHost> {
    try {
      const [overview, stacks, containers, deployments] = await Promise.all([
        this.instances.connectorOverview(instanceId),
        this.instances.listResources(instanceId, 'stack').catch(() => [] as ConnectorResource[]),
        this.instances.listResources(instanceId, 'container').catch(() => [] as ConnectorResource[]),
        this.replicatorDeployments(instanceId),
      ]);
      return {
        instanceId,
        name,
        address: address || undefined,
        online: true,
        metrics: metricsFrom(overview.metrics),
        stacks: buildStacks(instanceId, stacks, containers, deployments),
      };
    } catch (err) {
      return {
        instanceId,
        name,
        address: address || undefined,
        online: false,
        error: err instanceof Error ? err.message : 'Host unreachable.',
        metrics: emptyMetrics(),
        stacks: [],
      };
    }
  }

  /** App Replicator deployments on this host, by compose project — for "Source changed" (git moved). */
  private async replicatorDeployments(instanceId: string): Promise<Map<string, ReplicatorRef>> {
    try {
      const rows = await this.prisma.replicatorDeployment.findMany({
        where: { dockerInstanceId: instanceId, targetKind: 'docker' },
        select: { id: true, name: true, project: true, updateAvailable: true, deployedCommit: true, availableCommit: true },
      });
      return new Map(rows.map((r) => [r.project, r]));
    } catch {
      return new Map();
    }
  }

  private totals(hosts: FleetHost[]): FleetTotals {
    const sum = (pick: (m: FleetHostMetrics) => number) => hosts.reduce((n, h) => n + (pick(h.metrics) || 0), 0);
    return {
      hosts: hosts.length,
      online: hosts.filter((h) => h.online).length,
      running: sum((m) => m.running),
      stopped: sum((m) => m.stopped),
      unhealthy: sum((m) => m.unhealthy),
      stacks: hosts.reduce((n, h) => n + h.stacks.length, 0),
      updates: sum((m) => m.updates),
      diskUsedGb: Math.round(sum((m) => m.diskUsedGb ?? 0) * 10) / 10,
    };
  }
}

// ── Pure mappers ──────────────────────────────────────────────────

function metricsFrom(metrics: OverviewMetric[]): FleetHostMetrics {
  const v = (key: string): number | undefined => metrics.find((m) => m.key === key)?.value;
  return {
    running: v('containersRunning') ?? 0,
    stopped: v('containersStopped') ?? 0,
    unhealthy: v('containersUnhealthy') ?? 0,
    restarting: v('containersRestarting') ?? 0,
    updates: v('updatesAvailable') ?? 0,
    images: v('imagesTotal'),
    diskUsedGb: v('diskUsedGb'),
    hostLoadPct: v('hostLoadPct'),
    hostMemUsedPct: v('hostMemUsedPct'),
    hostRootDiskPct: v('hostRootDiskPct'),
  };
}

function emptyMetrics(): FleetHostMetrics {
  return { running: 0, stopped: 0, unhealthy: 0, restarting: 0, updates: 0 };
}

type ReplicatorRef = { id: string; name: string; project: string; updateAvailable: boolean; deployedCommit: string | null; availableCommit: string | null };

/** Read the connector's flattened `update_*` details back into one update state. */
export function imageUpdateFrom(c: ConnectorResource, rep?: ReplicatorRef): FleetImageUpdate | undefined {
  const d = c.details ?? {};
  const raw = str(d.update_state);
  if (!raw && c.tags?.updates !== 'available') return undefined;
  let kind: FleetImageUpdate['kind'] =
    raw === 'update' || (!raw && c.tags?.updates === 'available') ? 'pull'
    : raw === 'current' || raw === 'local' || raw === 'unknown' || raw === 'checking' ? raw
    : 'unknown';
  const u: FleetImageUpdate = {
    kind,
    checkedAt: str(d.update_checked_at) || undefined,
    registry: str(d.update_registry) || undefined,
    notesUrl: str(d.update_notes_url) || undefined,
    reason: str(d.update_reason) || undefined,
  };
  const current = { digest: str(d.update_current_digest) || undefined, created: str(d.update_current_created) || undefined, version: str(d.update_current_version) || undefined };
  if (current.digest || current.created || current.version) u.current = current;
  const available = { digest: str(d.update_available_digest) || undefined, created: str(d.update_available_created) || undefined, version: str(d.update_available_version) || undefined };
  if (kind === 'pull' && (available.digest || available.created || available.version)) u.available = available;
  const baseRef = str(d.update_base_ref);
  if (baseRef) {
    u.base = {
      ref: baseRef,
      moved: d.update_base_moved === 'yes',
      ...(str(d.update_base_how) === 'registry' || str(d.update_base_how) === 'pulled' ? { how: str(d.update_base_how) as 'registry' | 'pulled' } : {}),
      ...(str(d.update_base_created) ? { usedCreated: str(d.update_base_created) } : {}),
    };
    if (kind === 'local' && u.base.moved) { kind = 'base'; u.kind = kind; }
  }
  const newerTag = str(d.update_newer_tag);
  const newerKind = str(d.update_newer_kind);
  if (newerTag && (newerKind === 'patch' || newerKind === 'minor')) u.newer = { tag: newerTag, kind: newerKind };
  if (str(d.update_next_major)) u.nextMajor = str(d.update_next_major);
  // A Replicator build whose git repo moved: the fix is a redeploy from git, not a pull.
  if (rep?.updateAvailable && kind !== 'pull') {
    // (A moved base is also picked up by the git redeploy's rebuild.)
    kind = 'source';
    u.kind = kind;
    u.commits = { from: rep.deployedCommit?.slice(0, 7) || undefined, to: rep.availableCommit?.slice(0, 7) || undefined };
  }
  return u;
}

function buildStacks(instanceId: string, stacks: ConnectorResource[], containers: ConnectorResource[], deployments: Map<string, ReplicatorRef> = new Map()): FleetStack[] {
  const membersByStack = new Map<string, FleetMember[]>();
  for (const c of containers) {
    const project = str(c.details?.stack) || 'ungrouped';
    const arr = membersByStack.get(project) ?? [];
    const update = imageUpdateFrom(c, deployments.get(project));
    arr.push({
      instanceId,
      id: c.id,
      name: c.name,
      image: str(c.details?.image) || '',
      service: str(c.details?.service) || undefined,
      ports: str(c.details?.ports) || undefined,
      status: c.status ?? 'unknown',
      hasUpdate: c.tags?.updates === 'available',
      ...(isPlumbing(c.details?.plumbing) ? { plumbing: c.details!.plumbing as FleetMember['plumbing'] } : {}),
      ...(update ? { update } : {}),
    });
    membersByStack.set(project, arr);
  }

  return stacks
    .map((s): FleetStack => {
      const members = (membersByStack.get(s.id) ?? []).sort((a, b) => a.name.localeCompare(b.name));
      const rep = deployments.get(s.id);
      return {
        instanceId,
        id: s.id,
        name: s.name,
        status: s.status ?? 'unknown',
        containers: num(s.details?.containers) ?? members.length,
        running: num(s.details?.running) ?? members.filter((m) => m.status === 'running').length,
        updates: num(s.details?.updates) ?? members.filter((m) => m.hasUpdate).length,
        managed: s.details?.managed === true,
        members,
        ...(rep ? {
          replicator: {
            deploymentId: rep.id,
            name: rep.name,
            sourceUpdate: rep.updateAvailable,
            deployedCommit: rep.deployedCommit?.slice(0, 7) || undefined,
            availableCommit: rep.availableCommit?.slice(0, 7) || undefined,
          },
        } : {}),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function isPlumbing(v: unknown): boolean {
  return v === 'socket-proxy' || v === 'cerebro-core' || v === 'canary';
}

function str(v: unknown): string {
  return v == null ? '' : String(v);
}
function num(v: unknown): number | undefined {
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}
