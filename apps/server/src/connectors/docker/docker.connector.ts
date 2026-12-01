import type {
  Connector,
  ConnectorCodeBlock,
  ConnectorConsoleTarget,
  ConnectorContext,
  ConnectorDetailGroup,
  ConnectorDetailItem,
  ConnectorManifest,
  ConnectorNode,
  ConnectorOperation,
  ConnectorOverview,
  ConnectorResource,
  ConnectorResourceDetail,
  ConnectorResourceKind,
  OperationProgress,
  OperationResult,
  OverviewMetric,
  RawConsoleUpstream,
  TestConnectionResult,
} from '@cerebro/shared';
import { CANARY_LABEL, findConnectorProxy, isCerebroSelf, lifelineKind } from './cerebro-lifeline';
import {
  DockerApi,
  DockerApiError,
  DockerContainer,
  cleanContainerName,
  healthFromStatus,
  type DockerAuth,
  type DockerContainerStats,
  type DockerEvent,
} from './docker-api';
import { DockerStackService, projectName, type StackDeployTarget } from './docker-stack.service';
import { effectiveSshHost, runSsh, type SshConfig } from './docker-ssh';
import { imageUpdateState, listTags, parseImageRef, releaseNotesUrl, remoteImageMeta, type ImageUpdateState, type RemoteImageMeta } from './docker-registry';
import { parseTag, pickCandidates } from '../../topology/fix-candidates';

const HOST_KIND = 'docker_host';
const STACK_KIND = 'stack';
const CONTAINER_KIND = 'container';
const IMAGE_KIND = 'image';
const VOLUME_KIND = 'volume';
const NETWORK_KIND = 'network';

/** Container states that mean "not running" (drive the overview stopped count). */
const STOPPED_STATES = new Set(['exited', 'dead', 'created']);

/** Container statuses that mean "running" for action visibility (status is the State, or 'unhealthy'). */
const RUNNING_LIKE = ['running', 'restarting', 'unhealthy'];
const STOPPED_LIKE = ['exited', 'created', 'dead'];

/** Phase 2: container lifecycle actions + deletable/prunable kinds. Host + stacks stay read-only. */
const KINDS: ConnectorResourceKind[] = [
  { id: HOST_KIND, label: 'Docker Host', deletable: false, actions: [] },
  {
    id: STACK_KIND,
    label: 'Stacks',
    deletable: true,
    // Lifecycle actions work on ANY stack (managed or pre-existing) by acting on
    // its containers via the Engine API — no compose file needed. Member containers,
    // compose, env, and deploy history are shown in the stack's detail view.
    actions: [
      { id: 'start', label: 'Start', mutating: true, showWhenStatus: ['stopped', 'degraded'] },
      { id: 'stop', label: 'Stop', mutating: true, showWhenStatus: RUNNING_LIKE, confirm: 'Stop all containers in this stack?' },
      { id: 'restart', label: 'Restart', mutating: true, showWhenStatus: RUNNING_LIKE },
    ],
  },
  {
    id: CONTAINER_KIND,
    label: 'Containers',
    category: 'container',
    deletable: true,
    console: true,
    actions: [
      { id: 'start', label: 'Start', mutating: true, showWhenStatus: STOPPED_LIKE },
      { id: 'stop', label: 'Stop', mutating: true, showWhenStatus: RUNNING_LIKE },
      { id: 'restart', label: 'Restart', mutating: true, showWhenStatus: [...RUNNING_LIKE, 'exited'] },
      { id: 'pause', label: 'Pause', mutating: true, showWhenStatus: ['running', 'unhealthy'] },
      { id: 'unpause', label: 'Unpause', mutating: true, showWhenStatus: ['paused'] },
      { id: 'kill', label: 'Kill', mutating: true, intent: 'destructive', confirm: 'Force-kill this container (SIGKILL)?', showWhenStatus: RUNNING_LIKE },
    ],
  },
  { id: IMAGE_KIND, label: 'Images', deletable: true, actions: [] },
  { id: VOLUME_KIND, label: 'Volumes', deletable: true, actions: [] },
  { id: NETWORK_KIND, label: 'Networks', deletable: true, actions: [] },
];

/** Confirmation field reused by the prune operations so they never run on a stray click. */
const pruneConfirmField = (what: string) => ({
  key: 'confirm',
  label: `Yes, remove all unused ${what}`,
  type: 'boolean' as const,
  required: true,
});

/** Source toggle: paste compose, or pull from a git repo. */
const SOURCE_FIELD = {
  key: 'source', label: 'Source', type: 'select' as const, required: true, default: 'compose',
  options: [{ label: 'Compose file', value: 'compose' }, { label: 'Git repository', value: 'git' }],
  help: 'Paste the compose, or have Cerebro pull it (and build images) from a git repo on the host.',
};

const COMPOSE_FIELD = {
  key: 'compose',
  label: 'docker-compose.yml',
  type: 'textarea' as const,
  required: true,
  placeholder: 'services:\n  web:\n    image: nginx:latest\n    ports:\n      - "8080:80"\n    restart: unless-stopped',
  help: 'Standard Compose. Cerebro writes this to the host and runs "docker compose up -d".',
  showWhen: { field: 'source', equals: 'compose' },
};

/** Git-source fields (shown when source = git). */
const GIT_FIELDS = [
  { key: 'gitUrl', label: 'Repository URL', type: 'text' as const, required: true, placeholder: 'https://github.com/owner/repo.git', showWhen: { field: 'source', equals: 'git' } },
  { key: 'gitRef', label: 'Branch / tag / commit', type: 'text' as const, required: false, placeholder: 'main', help: 'Blank = the repo default branch.', showWhen: { field: 'source', equals: 'git' } },
  { key: 'gitPath', label: 'Compose path in repo', type: 'text' as const, required: false, default: 'docker-compose.yml', placeholder: 'docker-compose.yml', help: 'Path to the compose file within the repo.', showWhen: { field: 'source', equals: 'git' } },
  { key: 'gitCred', label: 'Git credential (private repos)', type: 'select' as const, required: false, optionsSource: 'vault:git', help: 'A Vault "Git credential" — leave blank for public repos.', showWhen: { field: 'source', equals: 'git' } },
];

const ENV_FIELD = {
  key: 'env',
  label: 'Environment (.env)',
  type: 'textarea' as const,
  required: false,
  placeholder: 'TZ=America/Chicago\nPUID=1000\nPGID=1000',
  help: 'Optional KEY=value lines, written to a .env beside the compose — used for ${VAR} interpolation.',
};

/** Redeploy toggles that map to `docker compose up` flags (Portainer-style). */
const REDEPLOY_OPTS_FIELDS = [
  { key: 'pull', label: 'Pull newer images (--pull always)', type: 'boolean' as const, required: false, default: false },
  { key: 'build', label: 'Build images from the repo (--build)', type: 'boolean' as const, required: false, default: false },
  { key: 'forceRebuild', label: 'Force full rebuild (no cache, pull base layers)', type: 'boolean' as const, required: false, default: false },
  { key: 'forceRecreate', label: 'Force recreate containers', type: 'boolean' as const, required: false, default: false },
  { key: 'removeOrphans', label: 'Remove orphaned containers', type: 'boolean' as const, required: false, default: false },
];

const OPERATIONS: ConnectorOperation[] = [
  {
    id: 'deploy-stack',
    label: 'Deploy stack',
    description: 'Create or update a Compose stack. Cerebro stores it and runs "docker compose up -d" on the host over SSH.',
    scope: 'create',
    kind: STACK_KIND,
    icon: 'rocket',
    submitLabel: 'Deploy',
    background: true,
    fields: [
      { key: 'name', label: 'Stack name', type: 'text', required: true, placeholder: 'my-app', help: 'Compose project name (lowercased).' },
      SOURCE_FIELD,
      COMPOSE_FIELD,
      ...GIT_FIELDS,
      ENV_FIELD,
      ...REDEPLOY_OPTS_FIELDS.filter((f) => f.key === 'build' || f.key === 'forceRebuild'),
    ],
  },
  {
    id: 'edit-stack',
    label: 'Edit & redeploy',
    description: 'Edit this stack\'s compose (or git source) and environment, then redeploy it.',
    scope: 'resource',
    kind: STACK_KIND,
    icon: 'pencil',
    submitLabel: 'Save & deploy',
    background: true,
    prefill: true,
    fields: [SOURCE_FIELD, COMPOSE_FIELD, ...GIT_FIELDS, ENV_FIELD, ...REDEPLOY_OPTS_FIELDS],
  },
  {
    id: 'redeploy-stack',
    label: 'Redeploy',
    description: 'Re-run "docker compose up -d" with the stored compose and environment.',
    scope: 'resource',
    kind: STACK_KIND,
    icon: 'refresh-cw',
    submitLabel: 'Redeploy',
    background: true,
    fields: REDEPLOY_OPTS_FIELDS,
  },
  {
    id: 'rollback-stack',
    label: 'Roll back to previous',
    description: 'Redeploy the version that was running before the last deploy (compose + environment).',
    scope: 'resource',
    kind: STACK_KIND,
    icon: 'history',
    submitLabel: 'Roll back',
    background: true,
    fields: [],
  },
  {
    id: 'stack-check-drift',
    label: 'Check drift',
    description: "Compare the stored compose and expected services against what's actually running on the host.",
    scope: 'resource',
    kind: STACK_KIND,
    icon: 'search',
    submitLabel: 'Check drift',
    background: true,
    fields: [],
  },
  {
    id: 'reset-ssh-hostkey',
    label: 'Reset SSH host key pin',
    description:
      "Forget this host's pinned SSH host key so the next deploy re-learns it. Use only after you legitimately rebuilt or re-imaged the host — otherwise a host-key change may indicate a man-in-the-middle.",
    scope: 'create',
    kind: HOST_KIND,
    icon: 'key',
    submitLabel: 'Reset pin',
    fields: [
      { key: 'confirm', label: 'Yes, forget the pinned SSH host key for this host', type: 'boolean' as const, required: true },
    ],
  },
  {
    id: 'stop-stack',
    label: 'Stop (compose down)',
    description: 'Run "docker compose down" — stops and removes the stack\'s containers (named volumes are kept).',
    scope: 'resource',
    kind: STACK_KIND,
    icon: 'ban',
    intent: 'destructive',
    submitLabel: 'Stop stack',
    background: true,
    fields: [],
  },
  {
    id: 'check-image-updates',
    label: 'Check for image updates',
    description: "Re-check every running container's image against its registry now, instead of waiting for the 6-hour cache.",
    scope: 'create',
    kind: CONTAINER_KIND,
    icon: 'search',
    submitLabel: 'Check now',
    fields: [],
  },
  {
    id: 'pull-image',
    label: 'Pull image',
    description: 'Download an image (or a newer version of one) onto this host.',
    scope: 'create',
    kind: IMAGE_KIND,
    icon: 'download',
    submitLabel: 'Pull',
    background: true,
    fields: [
      { key: 'image', label: 'Image', type: 'text', required: true, placeholder: 'nginx:latest', help: 'repo:tag — e.g. ghcr.io/owner/app:1.2.3. Defaults to :latest.' },
    ],
  },
  {
    id: 'prune-images',
    label: 'Prune images',
    description: 'Remove dangling (untagged) images to reclaim disk.',
    scope: 'create',
    kind: IMAGE_KIND,
    icon: 'trash-2',
    intent: 'destructive',
    submitLabel: 'Prune',
    fields: [pruneConfirmField('dangling images')],
  },
  {
    id: 'recreate-container',
    label: 'Recreate',
    description: 'Stop and recreate this container from its current configuration — optionally pulling a newer image first. Settings you set (ports, volumes, env, networks, restart policy, compose labels) carry over; the new image supplies its own defaults. If the new container will not stay up, the previous one is restored. Containers sharing its network are re-attached.',
    scope: 'resource',
    kind: CONTAINER_KIND,
    icon: 'refresh-cw',
    intent: 'destructive',
    submitLabel: 'Recreate',
    background: true,
    fields: [
      { key: 'pullLatest', label: 'Pull the latest image first', type: 'boolean' as const, required: false, default: true },
      { key: 'confirm', label: 'Yes, recreate this container', type: 'boolean' as const, required: true },
    ],
  },
  {
    id: 'prune-containers',
    label: 'Prune stopped containers',
    description: 'Remove all stopped containers.',
    scope: 'create',
    kind: CONTAINER_KIND,
    icon: 'trash-2',
    intent: 'destructive',
    submitLabel: 'Prune',
    fields: [pruneConfirmField('stopped containers')],
  },
  {
    id: 'prune-volumes',
    label: 'Prune volumes',
    description: 'Remove volumes not used by any container. This deletes their data — be sure.',
    scope: 'create',
    kind: VOLUME_KIND,
    icon: 'trash-2',
    intent: 'destructive',
    submitLabel: 'Prune',
    fields: [pruneConfirmField('volumes (deletes data)')],
  },
  {
    id: 'prune-networks',
    label: 'Prune networks',
    description: 'Remove custom networks not used by any container.',
    scope: 'create',
    kind: NETWORK_KIND,
    icon: 'trash-2',
    intent: 'destructive',
    submitLabel: 'Prune',
    fields: [pruneConfirmField('networks')],
  },
];

const COMPOSE_PROJECT = 'com.docker.compose.project';
const COMPOSE_SERVICE = 'com.docker.compose.service';

/** Copy-paste compose for a scoped socket gateway, shown on the setup screen. */
const SOCKET_PROXY_COMPOSE = `# Run one per Docker host you want Cerebro to see.
# Then set the connector endpoint to  http://<this-host>:2375
services:
  dockerproxy:
    image: tecnativa/docker-socket-proxy
    restart: unless-stopped
    environment:
      INFO: 1
      VERSION: 1
      EVENTS: 1        # live container updates (Cerebro's real-time resource stream)
      CONTAINERS: 1
      IMAGES: 1
      VOLUMES: 1
      NETWORKS: 1
      SYSTEM: 1        # /system/df — the host "Disk used" overview metric
      EXEC: 1          # interactive Shell console + terminal resize
      POST: 1          # 1 = allow actions (start/stop/restart, pull, prune, recreate); 0 = read-only
    labels:
      io.cerebro.role: socket-proxy   # marks it as Cerebro's plumbing (guarded updates, never stopped by backups)
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
    ports:
      - "2375:2375"    # expose only on a trusted network — this is root-equivalent`;

function bytesToGb(bytes: number): number {
  return Math.round((bytes / 1e9) * 10) / 10;
}

function rel(iso?: string | number | null): string | null {
  if (iso == null) return null;
  const then = typeof iso === 'number' ? iso * 1000 : Date.parse(iso);
  if (!Number.isFinite(then)) return null;
  const s = Math.max(0, Math.floor((Date.now() - then) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

/** Compute container CPU % from one stats sample (Docker's standard formula). */
function cpuPercent(s: DockerContainerStats): number | null {
  const cpu = s.cpu_stats;
  const pre = s.precpu_stats;
  if (!cpu?.cpu_usage?.total_usage || !cpu.system_cpu_usage || !pre?.system_cpu_usage) return null;
  const cpuDelta = cpu.cpu_usage.total_usage - (pre.cpu_usage?.total_usage ?? 0);
  const sysDelta = cpu.system_cpu_usage - pre.system_cpu_usage;
  if (sysDelta <= 0 || cpuDelta < 0) return null;
  const cpus = cpu.online_cpus || 1;
  return Math.round(((cpuDelta / sysDelta) * cpus * 100) * 10) / 10;
}

/** A short, human port summary, e.g. "8080→80/tcp". Deduped — Docker lists each
 *  published port once per IP family (IPv4 + IPv6). */
function portSummary(c: DockerContainer): string | null {
  const seen = new Set<string>();
  for (const p of c.Ports ?? []) {
    if (!p.PublicPort) continue;
    seen.add(`${p.PublicPort}→${p.PrivatePort}/${p.Type ?? 'tcp'}`);
  }
  if (seen.size === 0) return null;
  return [...seen].slice(0, 6).join(', ');
}

/** How long an image's "update available" result is cached before re-checking the registry. */
const UPDATE_TTL_MS = 6 * 60 * 60 * 1000;

/** Per-container image-update result, before it's flattened into resource details. */
interface ContainerUpdateInfo {
  state: ImageUpdateState | 'checking';
  imageId?: string;
  /** Pinned version tag with a newer release in the same line (patch/minor), and the next major. */
  newer?: { tag: string; kind: 'patch' | 'minor' };
  nextMajor?: string;
  /** Built on the host: the image it was built FROM, and whether that has moved since. */
  base?: BaseInfo;
  checkedAt?: string;
  reason?: string;
  ref: string;
  localDigest?: string;
  localCreated?: string;
  localVersion?: string;
  localSource?: string;
  remote?: RemoteImageMeta;
}

/** The registry image a local build was built FROM (found by layer prefix), and whether it moved. */
interface BaseInfo {
  ref: string;
  moved: boolean;
  /** 'registry' = the base tag points at a newer published image; 'pulled' = a newer copy is already on the host. */
  how?: 'registry' | 'pulled';
  /** When the base the build used was created (ISO). */
  usedCreated?: string;
}

/** Compose stamps this on images it builds — the marker for "built on this host". */
const COMPOSE_BUILD_LABEL = 'com.docker.compose.project';

const shortDigest = (d: string | undefined): string | undefined => (d ? d.replace(/^sha256:/, '').slice(0, 12) : undefined);

/**
 * Flatten an update result into `update_*` resource details (details are scalar-only). Read by
 * Docker Fleet (docker-fleet.service.ts) to show *what* the update is and which button fits.
 */
function updateDetails(i: ContainerUpdateInfo): Record<string, string> {
  const d: Record<string, string> = { update_state: i.state };
  const host = parseImageRef(i.ref)?.host;
  if (host) d.update_registry = host === 'registry-1.docker.io' ? 'Docker Hub' : host;
  if (i.checkedAt) d.update_checked_at = i.checkedAt;
  if (i.reason) d.update_reason = i.reason;
  const cur = shortDigest(i.localDigest);
  if (cur) d.update_current_digest = cur;
  if (i.localCreated) d.update_current_created = i.localCreated;
  if (i.localVersion) d.update_current_version = i.localVersion;
  if (i.newer) {
    d.update_newer_tag = i.newer.tag;
    d.update_newer_kind = i.newer.kind;
  }
  if (i.nextMajor) d.update_next_major = i.nextMajor;
  if (i.base) {
    d.update_base_ref = i.base.ref;
    d.update_base_moved = i.base.moved ? 'yes' : 'no';
    if (i.base.how) d.update_base_how = i.base.how;
    if (i.base.usedCreated) d.update_base_created = i.base.usedCreated;
  }
  if (i.remote) {
    const nxt = shortDigest(i.remote.digest);
    if (nxt) d.update_available_digest = nxt;
    if (i.remote.created) d.update_available_created = i.remote.created;
    if (i.remote.version) d.update_available_version = i.remote.version;
  }
  const notes = releaseNotesUrl(i.remote?.source ?? i.localSource);
  if (notes) d.update_notes_url = notes;
  return d;
}
/** How long host telemetry (over SSH) is cached before re-reading /proc. */
const HOST_TTL_MS = 15 * 1000;

export class DockerConnector implements Connector {
  /** Injected so stack deploys (Phase 5) can store compose + run SSH. */
  constructor(private readonly stacks: DockerStackService) {}

  /** Per-instance queue so container recreates on one Docker host run one at a time. */
  private readonly recreateQueue = new Map<string, Promise<unknown>>();
  private serializeRecreate<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.recreateQueue.get(key) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    const tail = run.catch(() => undefined);
    this.recreateQueue.set(key, tail);
    void tail.then(() => { if (this.recreateQueue.get(key) === tail) this.recreateQueue.delete(key); });
    return run;
  }

  /**
   * Containers Cerebro must not swap out from under itself: the socket proxy this
   * connector talks through (stopping the old one cuts the connection before the new
   * one can be started — the host is left with no proxy) and Cerebro's own container.
   */
  private async recreateBlockedReason(api: DockerApi, ctx: ConnectorContext, id: string): Promise<string | null> {
    const info = await api.inspectContainerFull(id);
    const name = (info.Name ?? '').replace(/^\//, '');
    const raw = info as unknown as {
      Mounts?: { Source?: string; Destination?: string }[];
      NetworkSettings?: { Ports?: Record<string, { HostPort?: string }[] | null> };
    };
    const kind = lifelineKind({
      id: info.Id ?? id,
      name,
      image: String(info.Config?.Image ?? ''),
      mounts: (raw.Mounts ?? []).map((m) => ({ source: m.Source, destination: m.Destination })),
      ports: Object.values(raw.NetworkSettings?.Ports ?? {}).flatMap((b) => (b ?? []).map((x) => ({ hostPort: x.HostPort }))),
      labels: (info.Config?.Labels ?? {}) as Record<string, string>,
    }, String(ctx.config.endpoint ?? ''));
    if (kind === 'socket-proxy') {
      return `"${name}" looks like the Docker socket proxy Cerebro uses to reach this host. A plain recreate would cut Cerebro off halfway through. Use Docker Fleet → Cerebro plumbing → Update instead: it tests the new image as a second proxy first and rolls back on failure.`;
    }
    if (kind === 'cerebro') {
      return `"${name}" is Cerebro itself. Update it on the host (docker compose pull && docker compose up -d) — it can't replace its own container while running in it.`;
    }
    return null;
  }

  /**
   * Image-update cache, keyed by `${ref}@@${localDigest}`. hasUpdate null = unknown/unchecked;
   * localBuild = the running image was built on the host under a published name (no registry update).
   */
  private readonly updateCache = new Map<string, { at: number; hasUpdate: boolean | null; localBuild?: boolean; state?: ImageUpdateState; remote?: RemoteImageMeta | null }>();
  private readonly updateInFlight = new Set<string>();

  /** Host telemetry cache (keyed by instance id), collected over SSH and refreshed in the background. */
  private readonly hostCache = new Map<string, { at: number; metrics: OverviewMetric[] }>();
  private readonly hostInFlight = new Set<string>();

  /** Background registry check comparing the running image digest to the tag's current digest. */
  private async refreshUpdate(
    key: string,
    ref: string,
    localDigest: string,
    platform?: () => Promise<{ os?: string; arch?: string; variant?: string }>,
  ): Promise<void> {
    if (this.updateInFlight.has(key)) return;
    this.updateInFlight.add(key);
    try {
      const state = await imageUpdateState(ref, localDigest);
      // For a real update, also read what the new image is (build date, version, source) so the
      // UI can say "1.4.2 (Nov 12) → 1.4.3 (Nov 28)" instead of just "update".
      let remote: RemoteImageMeta | null = null;
      if (state === 'update') {
        const plat = platform ? await platform().catch(() => ({})) : {};
        remote = await remoteImageMeta(ref, plat).catch(() => null);
      }
      this.updateCache.set(key, {
        at: Date.now(),
        hasUpdate: state === 'update' ? true : state === 'current' ? false : null,
        localBuild: state === 'local',
        state,
        remote,
      });
    } catch {
      this.updateCache.set(key, { at: Date.now(), hasUpdate: null, state: 'unknown' });
    } finally {
      this.updateInFlight.delete(key);
    }
  }

  /** Drop cached update results for these images and re-check them now (the "Check now" button). */
  private async recheckUpdates(api: DockerApi, instanceId?: string): Promise<{ checked: number; updates: number; local: number; unknown: number }> {
    if (instanceId) this.baseCache.delete(instanceId);
    this.tagCache.clear();
    const [containers, images] = await Promise.all([api.listContainers(true), api.listImages()]);
    const digestByImageId = new Map<string, string | null>();
    for (const im of images) digestByImageId.set(im.Id, DockerConnector.localDigest(im.RepoDigests));
    const jobs = new Map<string, Promise<void>>();
    for (const c of containers) {
      if (c.State !== 'running' || !c.Image || !c.ImageID) continue;
      const local = digestByImageId.get(c.ImageID);
      if (!local) continue;
      const key = `${c.Image}@@${local}`;
      if (jobs.has(key)) continue;
      this.updateCache.delete(key);
      const imageId = c.ImageID;
      jobs.set(key, this.refreshUpdate(key, c.Image, local, () => DockerConnector.platformOf(api, imageId)));
    }
    // Local builds: re-read which base each was built from and whether it moved.
    const builtIds = new Set(images.filter((im) => im.Labels?.[COMPOSE_BUILD_LABEL]).map((im) => im.Id));
    const builtRunning = [...new Set(containers.filter((c) => c.State === 'running' && c.ImageID && builtIds.has(c.ImageID)).map((c) => c.ImageID!))];
    if (instanceId && builtRunning.length) jobs.set('bases', this.refreshBases(instanceId, api, builtRunning));
    await Promise.all(jobs.values());
    jobs.delete('bases');
    const results = [...jobs.keys()].map((k) => this.updateCache.get(k));
    return {
      checked: results.length,
      updates: results.filter((r) => r?.state === 'update').length,
      local: results.filter((r) => r?.state === 'local').length,
      unknown: results.filter((r) => !r || r.state === 'unknown').length,
    };
  }

  /** Per-host base-image analysis of local builds (imageId → base), refreshed in the background. */
  private readonly baseCache = new Map<string, { at: number; byImage: Map<string, BaseInfo | null> }>();
  private readonly baseInFlight = new Set<string>();
  /** Registry tag lists by repo, for "newer version exists" on pinned tags. */
  private readonly tagCache = new Map<string, { at: number; tags: string[] | null }>();
  private readonly tagInFlight = new Set<string>();

  /** Fill `base` on local builds from the cache, kicking a background refresh when stale. */
  private attachBases(instanceId: string, api: DockerApi, infos: Map<string, ContainerUpdateInfo>): void {
    const targets = [...new Set([...infos.values()].filter((i) => i.state === 'local' && i.imageId).map((i) => i.imageId!))];
    if (!instanceId || !targets.length) return;
    const cached = this.baseCache.get(instanceId);
    const missing = targets.some((t) => !cached?.byImage.has(t));
    if (!cached || missing || Date.now() - cached.at > UPDATE_TTL_MS) void this.refreshBases(instanceId, api, targets);
    if (!cached) return;
    for (const i of infos.values()) {
      const b = i.imageId ? cached.byImage.get(i.imageId) : undefined;
      if (b && i.state === 'local') i.base = b;
    }
  }

  /**
   * Which registry image each local build was built FROM: the local image whose layers are the
   * longest prefix of the build's layers (compose/`docker build` pulls the base, so it's on the
   * host). Then whether that base moved: its tag now points at a newer published image, or a
   * newer copy of it was pulled since (the one the build used is left untagged).
   */
  private async refreshBases(instanceId: string, api: DockerApi, targets: string[]): Promise<void> {
    if (this.baseInFlight.has(instanceId)) return;
    this.baseInFlight.add(instanceId);
    try {
      const images = await api.listImages();
      type Row = { id: string; layers: string[]; tags: string[]; repoDigests: string[]; created?: string; built: boolean };
      const rows: Row[] = [];
      for (const im of images) {
        try {
          const i = await api.inspectImage(im.Id);
          rows.push({
            id: im.Id,
            layers: i.RootFS?.Layers ?? [],
            tags: (im.RepoTags ?? []).filter((t) => t && t !== '<none>:<none>'),
            repoDigests: (im.RepoDigests ?? []).filter((d) => d.includes('@')),
            created: im.Created ? new Date(im.Created * 1000).toISOString() : undefined,
            built: !!im.Labels?.[COMPOSE_BUILD_LABEL],
          });
        } catch { /* image vanished mid-scan */ }
      }
      const byImage = new Map<string, BaseInfo | null>(); // null = analysed, no registry base found
      for (const t of targets) {
        const target = rows.find((r) => r.id === t);
        byImage.set(t, null);
        if (!target?.layers.length) continue;
        let best: Row | undefined;
        for (const r of rows) {
          if (r.id === t || r.built || !r.layers.length || r.layers.length >= target.layers.length) continue;
          if (!r.tags.length && !r.repoDigests.length) continue; // build cache / intermediate image
          if (!r.layers.every((l, idx) => target.layers[idx] === l)) continue;
          if (!best || r.layers.length > best.layers.length) best = r;
        }
        if (!best) continue;
        if (best.tags.length) {
          const ref = best.tags[0];
          const digest = DockerConnector.localDigest(best.repoDigests);
          const state = digest ? await imageUpdateState(ref, digest).catch(() => 'unknown' as const) : 'unknown';
          byImage.set(t, { ref, moved: state === 'update', ...(state === 'update' ? { how: 'registry' as const } : {}), usedCreated: best.created });
        } else {
          // Untagged: a newer pull took its tag. Only claim "moved" when exactly one tagged copy of
          // that repo is on the host (so it's the same tag re-pulled, not a different version).
          const repo = best.repoDigests[0].split('@')[0];
          const tagged = rows.filter((r) => !r.built && r.tags.some((tg) => tg.startsWith(`${repo}:`)));
          if (tagged.length === 1) byImage.set(t, { ref: tagged[0].tags.find((tg) => tg.startsWith(`${repo}:`))!, moved: true, how: 'pulled', usedCreated: best.created });
          else byImage.set(t, { ref: repo, moved: false, usedCreated: best.created });
        }
      }
      this.baseCache.set(instanceId, { at: Date.now(), byImage });
    } catch {
      /* best-effort; keep the last result */
    } finally {
      this.baseInFlight.delete(instanceId);
    }
  }

  /** Pinned version tags ("2.33.6", "1.4"): the newest patch/minor in the same line, and the next major. */
  private attachNewerTags(infos: Map<string, ContainerUpdateInfo>): void {
    for (const i of infos.values()) {
      if (i.state === 'local' || i.state === 'checking') continue;
      const p = parseImageRef(i.ref);
      if (!p || !parseTag(p.tag)) continue;
      const repoKey = `${p.host}/${p.repo}`;
      const cached = this.tagCache.get(repoKey);
      if (!cached || Date.now() - cached.at > UPDATE_TTL_MS) void this.refreshTags(repoKey, i.ref);
      if (!cached?.tags) continue;
      const picks = pickCandidates(p.tag, cached.tags, false);
      const newer = picks.find((c) => c.kind === 'patch') ?? picks.find((c) => c.kind === 'minor');
      if (newer) i.newer = { tag: newer.tag, kind: newer.kind as 'patch' | 'minor' };
      const major = picks.find((c) => c.kind === 'major');
      if (major) i.nextMajor = major.tag;
    }
  }

  private async refreshTags(repoKey: string, ref: string): Promise<void> {
    if (this.tagInFlight.has(repoKey)) return;
    this.tagInFlight.add(repoKey);
    try {
      this.tagCache.set(repoKey, { at: Date.now(), tags: await listTags(ref).catch(() => null) });
    } finally {
      this.tagInFlight.delete(repoKey);
    }
  }

  /** OS/arch of a local image, to read the matching platform from a multi-arch registry index. */
  private static async platformOf(api: DockerApi, imageId: string): Promise<{ os?: string; arch?: string; variant?: string }> {
    const img = await api.inspectImage(imageId);
    return { os: img.Os, arch: img.Architecture, variant: img.Variant };
  }

  /**
   * Host CPU load / memory / root-disk metrics — the Engine API can't provide
   * these, so we read /proc + df over SSH (when SSH is configured). Cached and
   * refreshed in the background so the overview never blocks on SSH. Returns [] when
   * SSH isn't configured or hasn't been read yet.
   */
  private hostMetrics(ctx: ConnectorContext): OverviewMetric[] {
    const key = ctx.instanceId ?? '';
    const hasSsh = !!effectiveSshHost(ctx.config as Record<string, unknown>) && (!!str(ctx.config.sshPrivateKey) || !!str(ctx.config.sshPassword));
    if (!key || !hasSsh) return [];
    const cached = this.hostCache.get(key);
    if (!cached || Date.now() - cached.at > HOST_TTL_MS) void this.refreshHost(key, ctx);
    return cached?.metrics ?? [];
  }

  /** Background SSH read of host telemetry. Best-effort — failures leave the last good value. */
  private async refreshHost(key: string, ctx: ConnectorContext): Promise<void> {
    if (this.hostInFlight.has(key)) return;
    this.hostInFlight.add(key);
    try {
      const target = this.sshTargetFrom(ctx);
      // One round-trip; each value is prefixed so parsing is order-independent.
      const cmd =
        `printf 'L='; awk '{print $1}' /proc/loadavg; ` +
        `printf 'C='; nproc; ` +
        `printf 'M='; awk '/MemTotal/{t=$2}/MemAvailable/{a=$2}END{print t","a}' /proc/meminfo; ` +
        `printf 'D='; df -Pk / | awk 'NR==2{print $2","$3}'`;
      const res = await runSsh(target.ssh, cmd, undefined, 15000);
      const metrics = parseHostStats(res.stdout);
      if (metrics.length) this.hostCache.set(key, { at: Date.now(), metrics });
    } catch {
      /* host telemetry is best-effort; keep any prior value */
    } finally {
      this.hostInFlight.delete(key);
    }
  }

  /** Local (pulled) digest of an image from its RepoDigests, or null if none (locally built). */
  private static localDigest(repoDigests: string[] | undefined): string | null {
    for (const rd of repoDigests ?? []) {
      const at = rd.indexOf('@');
      if (at >= 0) return rd.slice(at + 1);
    }
    return null;
  }

  manifest: ConnectorManifest = {
    id: 'docker',
    name: 'Docker',
    description:
      'Monitor and manage Docker hosts: stacks, containers, images, volumes, and networks, plus host resources. ' +
      'Start / stop / restart / pause / kill and remove containers, pull images, and prune. Logs and exec come next.',
    icon: 'docker',
    version: '0.2.0',
    configFields: [
      {
        key: 'endpoint',
        label: 'Endpoint',
        type: 'text',
        required: true,
        placeholder: 'tcp://dockerhost:2376',
        help: 'tcp://host:2376 (TLS), http://host:2375 (socket-proxy), or unix:///var/run/docker.sock (local).',
      },
      {
        key: 'tlsCaCert',
        label: 'TLS CA certificate (PEM)',
        type: 'textarea',
        required: false,
        help: 'For tcp:// with mutual TLS — the CA that signed the daemon certificate.',
      },
      {
        key: 'tlsClientCert',
        label: 'TLS client certificate (PEM)',
        type: 'textarea',
        required: false,
        help: 'Client certificate presented to the daemon (mutual TLS).',
      },
      {
        key: 'tlsClientKey',
        label: 'TLS client key (PEM)',
        type: 'textarea',
        secret: true,
        required: false,
        help: 'Private key for the client certificate. Stored encrypted in the secrets vault.',
      },
      {
        key: 'insecureSkipVerify',
        label: 'Skip TLS verification (insecure)',
        type: 'boolean',
        required: false,
        help: 'Development only — do not use against a real host.',
      },
      // ── Stack management over SSH (optional; Phase 5) ──
      {
        key: 'sshHost',
        label: 'SSH host (for stack deploys)',
        type: 'text',
        required: false,
        placeholder: 'defaults to the Docker endpoint host',
        help: 'To deploy compose stacks, Cerebro runs the host\'s own "docker compose" over SSH. If you set an SSH user + password/key but leave this blank, it uses the Docker endpoint\'s host automatically (for a tcp/https endpoint) — set it only for a socket endpoint or a different SSH address. Leave all SSH fields blank to keep this connector monitor/manage-only.',
      },
      { key: 'sshPort', label: 'SSH port', type: 'number', required: false, placeholder: '22' },
      { key: 'sshUser', label: 'SSH user', type: 'text', required: false, placeholder: 'a user in the docker group' },
      {
        key: 'sshPassword',
        label: 'SSH password',
        type: 'password',
        secret: true,
        required: false,
        help: 'Password for the SSH user (vault-encrypted). Provide this OR a private key below.',
      },
      {
        key: 'sshPrivateKey',
        label: 'SSH private key (PEM)',
        type: 'textarea',
        secret: true,
        required: false,
        help: 'Alternative to the password — a PEM key for the SSH user (vault-encrypted). The user must be able to run "docker compose".',
      },
      {
        key: 'stacksDir',
        label: 'Stacks directory on host',
        type: 'text',
        required: false,
        placeholder: '/opt/cerebro-stacks',
        help: 'Where Cerebro writes each stack\'s compose file on the host.',
      },
    ],
    resourceKinds: KINDS,
    operations: OPERATIONS,
    live: true,
    help: {
      overview:
        'Monitor and manage one Docker host: every stack (grouped by Compose project) and container with its state and health, ' +
        'plus images, volumes, networks, and host resources. Start/stop/restart/pause/kill and remove containers, pull images, and prune.',
      setupSteps: [
        'Preferred: expose the daemon over TLS. Generate a CA + server + client certs (see Docker\'s "Protect the Docker daemon socket" guide) and start dockerd with --tlsverify.',
        'Set the endpoint to tcp://your-host:2376 and paste the CA cert, client cert, and client key below.',
        'Hardened alternative: run the docker-socket-proxy container below on each host and set the endpoint to http://that-proxy:2375.',
        'Local only: if Cerebro runs on the Docker host itself, mount the socket and use unix:///var/run/docker.sock.',
      ],
      requiredPermissions: [
        'Read: /info, /version, /system/df, /containers, /images, /volumes, /networks.',
        'Manage (this connector\'s actions): POST on /containers/*/{start,stop,restart,pause,kill}, DELETE on containers/images/volumes/networks, POST /images/create and the /*/prune endpoints.',
        'With the socket-proxy, that means POST=1 plus the section flags below. DELETE (remove/prune) needs a proxy that permits it, or use the TLS transport for full management.',
      ],
      codeSamples: [
        {
          title: 'docker-socket-proxy (run one per host)',
          description:
            'A tiny, read/write-scoped gateway to the Docker socket — no agent, no UI. POST=1 enables the connector\'s actions (start/stop/restart, pull, prune, recreate); EXEC=1 the Shell console; SYSTEM=1 the host disk metric; EVENTS=1 live updates. Set POST=0 to keep the host read-only. (Stack deploy/drift and host CPU/RAM telemetry use SSH, not this proxy.)',
          language: 'yaml',
          code: SOCKET_PROXY_COMPOSE,
        },
      ],
      referenceLinks: [
        { label: 'Protect the Docker daemon socket (TLS)', url: 'https://docs.docker.com/engine/security/protect-access/' },
        { label: 'docker-socket-proxy', url: 'https://github.com/Tecnativa/docker-socket-proxy' },
        { label: 'Docker Engine API', url: 'https://docs.docker.com/engine/api/' },
      ],
      notes:
        'The Docker Engine API is root-equivalent. Prefer TLS client certs, or the socket-proxy for per-endpoint scoping. ' +
        'Never expose the plaintext port 2375 to an untrusted network. Full host CPU/RAM beyond Docker\'s own view needs a node-exporter-style source (a later phase).',
    },
  };

  private apiFrom(ctx: ConnectorContext): DockerApi {
    const auth: DockerAuth = {
      endpoint: String(ctx.config.endpoint ?? ''),
      tlsCaCert: str(ctx.config.tlsCaCert),
      tlsClientCert: str(ctx.config.tlsClientCert),
      tlsClientKey: str(ctx.config.tlsClientKey),
      insecureSkipVerify: bool(ctx.config.insecureSkipVerify),
    };
    return new DockerApi(auth);
  }

  /** Build the SSH deploy target from config, or throw a clear message if unset. */
  private sshTargetFrom(ctx: ConnectorContext): StackDeployTarget {
    const host = effectiveSshHost(ctx.config as Record<string, unknown>);
    const key = str(ctx.config.sshPrivateKey);
    const password = str(ctx.config.sshPassword);
    if (!host || (!key && !password)) {
      throw new Error('Stack deploys need SSH configured — set the SSH host (or a networked Docker endpoint), user, and either a password or a private key on this connector.');
    }
    const ssh: SshConfig = {
      host,
      port: Number(ctx.config.sshPort) || 22,
      username: str(ctx.config.sshUser) || 'root',
      privateKey: key,
      password,
    };
    // Pin the host key on EVERY SSH to this host — deploys and the read-only host
    // telemetry alike — so no runSsh path to a deploy host skips verification.
    return this.stacks.withHostPin({ ssh, stacksDir: str(ctx.config.stacksDir) || '/opt/cerebro-stacks' });
  }

  async testConnection(ctx: ConnectorContext): Promise<TestConnectionResult> {
    const api = this.apiFrom(ctx);
    try {
      const [info, version] = await Promise.all([api.info(), api.version()]);
      const name = info.Name ?? 'docker';
      ctx.log('info', `Docker daemon reachable: ${name} (Engine ${version.Version ?? '?'}).`);
      return {
        ok: true,
        message: `Connected to ${name} — Docker ${version.Version ?? '?'}, ${info.ContainersRunning ?? 0} running.`,
        details: {
          host: name,
          engine: version.Version ?? '?',
          containers: String(info.Containers ?? 0),
          os: info.OperatingSystem ?? '?',
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Connection failed.';
      ctx.log('warn', `Docker connection test failed: ${message}`);
      return { ok: false, message };
    }
  }

  async performAction(
    ctx: ConnectorContext,
    kind: string,
    resourceId: string,
    actionId: string,
  ): Promise<{ ok: boolean; message: string }> {
    const api = this.apiFrom(ctx);

    // Stack lifecycle: act on every container in the compose project (label-based,
    // so it works for stacks Cerebro didn't create).
    if (kind === STACK_KIND) {
      if (!['start', 'stop', 'restart'].includes(actionId)) return { ok: false, message: `Unsupported stack action "${actionId}".` };
      try {
        return await this.stackLifecycle(ctx, api, resourceId, actionId as 'start' | 'stop' | 'restart');
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Action failed.';
        ctx.log('error', `Docker stack ${actionId} on ${resourceId} failed: ${message}`);
        return { ok: false, message };
      }
    }

    if (kind !== CONTAINER_KIND) return { ok: false, message: `No actions for ${kind}.` };
    try {
      switch (actionId) {
        case 'start': await api.startContainer(resourceId); break;
        case 'stop': await api.stopContainer(resourceId); break;
        case 'restart': await api.restartContainer(resourceId); break;
        case 'pause': await api.pauseContainer(resourceId); break;
        case 'unpause': await api.unpauseContainer(resourceId); break;
        case 'kill': await api.killContainer(resourceId); break;
        default: return { ok: false, message: `Unsupported action "${actionId}".` };
      }
      ctx.log('info', `Docker ${actionId} on container ${resourceId.slice(0, 12)}.`);
      return { ok: true, message: `Container ${actionId} succeeded.` };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Action failed.';
      ctx.log('error', `Docker ${actionId} on ${resourceId.slice(0, 12)} failed: ${message}`);
      return { ok: false, message };
    }
  }

  async deleteResource(ctx: ConnectorContext, kind: string, resourceId: string): Promise<{ ok: boolean; message: string }> {
    const api = this.apiFrom(ctx);
    try {
      if (kind === STACK_KIND) {
        if (!ctx.instanceId) return { ok: false, message: 'Missing connector instance.' };
        const stored = await this.stacks.get(ctx.instanceId, resourceId);
        if (stored) {
          // Managed: compose down + remove the host dir (best-effort), then forget the stored stack.
          try {
            const target = this.sshTargetFrom(ctx);
            await this.stacks.down(target, ctx.instanceId, resourceId);
            await this.stacks.purgeDir(target, resourceId); // remove the compose/repo files we wrote
          } catch (err) {
            ctx.log('debug', `Stack teardown before delete failed: ${err instanceof Error ? err.message : err}`);
          }
          await this.stacks.remove(ctx.instanceId, resourceId);
          ctx.log('info', `Docker removed managed stack ${resourceId}.`);
          return { ok: true, message: `Stack "${resourceId}" removed.` };
        }
        // Unmanaged: force-remove the project's containers via the Engine API.
        const members = (await api.listContainers(true)).filter(
          (c) => (c.Labels?.[COMPOSE_PROJECT] ?? 'ungrouped') === resourceId,
        );
        if (members.length === 0) return { ok: false, message: `No containers found for stack "${resourceId}".` };
        const results = await Promise.allSettled(members.map((m) => api.removeContainer(m.Id)));
        const failed = results.filter((r) => r.status === 'rejected').length;
        ctx.log('info', `Docker removed unmanaged stack ${resourceId}: ${members.length - failed}/${members.length} containers.`);
        if (failed) return { ok: false, message: `Removed ${members.length - failed}/${members.length} containers; ${failed} failed.` };
        return { ok: true, message: `Removed ${members.length} container${members.length !== 1 ? 's' : ''} from "${resourceId}".` };
      }
      switch (kind) {
        case CONTAINER_KIND: await api.removeContainer(resourceId); break;
        case IMAGE_KIND: await api.removeImage(resourceId); break;
        case VOLUME_KIND: await api.removeVolume(resourceId); break;
        case NETWORK_KIND: await api.removeNetwork(resourceId); break;
        default: return { ok: false, message: `${kind} resources can't be deleted.` };
      }
      ctx.log('info', `Docker removed ${kind} ${resourceId.slice(0, 24)}.`);
      return { ok: true, message: `${kind} removed.` };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Delete failed.';
      ctx.log('error', `Docker delete ${kind} ${resourceId.slice(0, 24)} failed: ${message}`);
      return { ok: false, message };
    }
  }

  async runOperation(
    ctx: ConnectorContext,
    operationId: string,
    _resourceId: string | undefined,
    values: Record<string, unknown>,
    onProgress: OperationProgress,
    signal?: AbortSignal,
  ): Promise<OperationResult> {
    const api = this.apiFrom(ctx);
    try {
      // ── Stack operations (Phase 5, over SSH) ──
      if (operationId === 'deploy-stack' || operationId === 'edit-stack') {
        const instanceId = ctx.instanceId;
        if (!instanceId) return { ok: false, message: 'Missing connector instance.' };
        const name = operationId === 'deploy-stack' ? str(values.name) : (_resourceId ?? '');
        if (!name) return { ok: false, message: 'A stack name is required.' };
        const target = this.sshTargetFrom(ctx);
        if (str(values.source) === 'git') {
          const gitUrl = str(values.gitUrl);
          if (!gitUrl) return { ok: false, message: 'A git repository URL is required.' };
          onProgress(`Deploying stack "${projectName(name)}" from git over SSH…`);
          const res = await this.stacks.deployGit(target, instanceId, name,
            { gitUrl, gitRef: str(values.gitRef), gitPath: str(values.gitPath), credKey: str(values.gitCred), env: str(values.env) ?? '' },
            optsFrom(values));
          ctx.log(res.ok ? 'info' : 'error', `Docker git stack deploy "${projectName(name)}": ${res.message}`);
          return res;
        }
        const compose = str(values.compose);
        if (!compose) return { ok: false, message: 'The compose file is empty.' };
        onProgress(`Deploying stack "${projectName(name)}" over SSH…`);
        const res = await this.stacks.deploy(target, instanceId, name, compose, str(values.env) ?? '', optsFrom(values));
        ctx.log(res.ok ? 'info' : 'error', `Docker stack deploy "${projectName(name)}": ${res.message}`);
        return res;
      }
      if (operationId === 'stop-stack') {
        const instanceId = ctx.instanceId;
        if (!instanceId || !_resourceId) return { ok: false, message: 'Missing stack reference.' };
        const stored = await this.stacks.get(instanceId, _resourceId);
        if (stored) {
          onProgress(`Running compose down for "${_resourceId}"…`);
          return await this.stacks.down(this.sshTargetFrom(ctx), instanceId, _resourceId);
        }
        // Existing (unmanaged) stack — no compose file to `down`; stop its containers instead.
        onProgress(`Stopping containers for "${_resourceId}"…`);
        return await this.stackLifecycle(ctx, api, _resourceId, 'stop');
      }
      if (operationId === 'redeploy-stack') {
        const instanceId = ctx.instanceId;
        if (!instanceId || !_resourceId) return { ok: false, message: 'Missing stack reference.' };
        const stored = await this.stacks.get(instanceId, _resourceId);
        if (!stored) {
          return { ok: false, message: 'This stack isn\'t managed by Cerebro. Use "Deploy stack" to import its compose or git source, then redeploy.' };
        }
        onProgress(`Redeploying stack "${_resourceId}"…`);
        if (stored.source === 'git' && stored.gitUrl) {
          return await this.stacks.deployGit(this.sshTargetFrom(ctx), instanceId, _resourceId,
            { gitUrl: stored.gitUrl, gitRef: stored.gitRef, gitPath: stored.gitPath, credKey: stored.gitCredKey, env: stored.env ?? '', generatedCompose: stored.compose || undefined },
            optsFrom(values));
        }
        return await this.stacks.deploy(this.sshTargetFrom(ctx), instanceId, _resourceId, stored.compose, stored.env ?? '', optsFrom(values));
      }
      if (operationId === 'rollback-stack') {
        const instanceId = ctx.instanceId;
        if (!instanceId || !_resourceId) return { ok: false, message: 'Missing stack reference.' };
        const prev = await this.stacks.previousRevision(instanceId, _resourceId);
        if (!prev) return { ok: false, message: 'No previous version to roll back to — this stack has only one stored version.' };
        onProgress(`Rolling back "${_resourceId}" to the previous version…`);
        if (prev.source === 'git' && prev.gitUrl) {
          const stored = await this.stacks.get(instanceId, _resourceId);
          // Roll back to the exact previously-deployed commit.
          return await this.stacks.deployGit(this.sshTargetFrom(ctx), instanceId, _resourceId,
            { gitUrl: prev.gitUrl, gitRef: prev.commit ?? prev.gitRef, gitPath: prev.gitPath, credKey: stored?.gitCredKey, env: prev.env ?? '', generatedCompose: prev.compose || undefined });
        }
        return await this.stacks.deploy(this.sshTargetFrom(ctx), instanceId, _resourceId, prev.compose, prev.env ?? '');
      }

      if (operationId === 'stack-check-drift') {
        const instanceId = ctx.instanceId;
        if (!instanceId || !_resourceId) return { ok: false, message: 'Missing stack reference.' };
        onProgress(`Checking "${_resourceId}" for drift…`);
        return await this.stacks.checkDrift(this.sshTargetFrom(ctx), instanceId, _resourceId);
      }

      if (operationId === 'reset-ssh-hostkey') {
        if (values.confirm !== true) return { ok: false, message: 'Please confirm before resetting the pinned host key.' };
        const host = str(ctx.config.sshHost);
        const port = Number(ctx.config.sshPort) || 22;
        if (!host) return { ok: false, message: 'This connector has no SSH host configured.' };
        const had = await this.stacks.clearHostKeyPin(host, port);
        ctx.log('info', `Reset the pinned SSH host key for ${host}:${port} (${had ? 'was pinned' : 'no pin existed'}).`);
        return {
          ok: true,
          message: had
            ? `Forgot the pinned SSH host key for ${host}:${port}. The next deploy will re-pin it.`
            : `No pinned SSH host key existed for ${host}:${port}.`,
        };
      }

      if (operationId === 'recreate-container') {
        if (!_resourceId) return { ok: false, message: 'Missing container reference.' };
        if (values.confirm !== true) return { ok: false, message: 'Please confirm before recreating.' };
        const pull = bool(values.pullLatest);
        // One recreate at a time per Docker host: "Update outdated" starts many jobs at once,
        // and parallel swaps on one host fight over ports, shared networks and the daemon.
        return await this.serializeRecreate(ctx.instanceId ?? '', async () => {
          onProgress(pull ? 'Pulling the latest image and recreating…' : 'Recreating container…');
          try {
            const blocked = await this.recreateBlockedReason(api, ctx, _resourceId);
            if (blocked) return { ok: false, message: blocked };
            const res = await api.recreateContainer(_resourceId, { pull, onProgress });
            ctx.log('info', `Docker recreated container ${_resourceId}: ${res.message}`);
            return { ok: true, message: res.message };
          } catch (err) {
            // Already replaced — e.g. it shared a network with a container updated just before it.
            if (err instanceof DockerApiError && err.status === 404) {
              return { ok: true, message: 'This container was already replaced (it was re-attached when the container it shares a network with was updated), so there was nothing left to do.' };
            }
            throw err;
          }
        });
      }

      if (operationId === 'check-image-updates') {
        const r = await this.recheckUpdates(api, ctx.instanceId);
        const parts = [`${r.updates} with a newer image`];
        if (r.local) parts.push(`${r.local} built on the host`);
        if (r.unknown) parts.push(`${r.unknown} couldn't be checked`);
        return { ok: true, message: `Checked ${r.checked} image${r.checked === 1 ? '' : 's'}: ${parts.join(', ')}.` };
      }

      if (operationId === 'pull-image') {
        const image = str(values.image);
        if (!image) return { ok: false, message: 'An image name is required.' };
        onProgress(`Pulling ${image}…`);
        await api.pullImage(image, (line) => onProgress(line), signal);
        ctx.log('info', `Docker pulled image ${image}.`);
        return { ok: true, message: `Pulled ${image}.` };
      }

      const prune: Record<string, () => Promise<{ SpaceReclaimed?: number }>> = {
        'prune-images': () => api.pruneImages(),
        'prune-containers': () => api.pruneContainers(),
        'prune-volumes': () => api.pruneVolumes(),
        'prune-networks': () => api.pruneNetworks(),
      };
      if (prune[operationId]) {
        if (values.confirm !== true) return { ok: false, message: 'Please confirm before pruning.' };
        const res = await prune[operationId]();
        const gb = res.SpaceReclaimed ? bytesToGb(res.SpaceReclaimed) : 0;
        ctx.log('info', `Docker ${operationId} reclaimed ${gb} GB.`);
        return { ok: true, message: `Prune complete — reclaimed ${gb} GB.` };
      }

      return { ok: false, message: `Unknown operation "${operationId}".` };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Operation failed.';
      ctx.log('error', `Docker operation ${operationId} failed: ${message}`);
      return { ok: false, message };
    }
  }

  async listResources(ctx: ConnectorContext, kind: string): Promise<ConnectorResource[]> {
    const api = this.apiFrom(ctx);

    if (kind === HOST_KIND) {
      const [info, version, df] = await Promise.all([api.info(), api.version(), api.df().catch(() => null)]);
      return [this.hostToResource(info, version, df)];
    }

    if (kind === CONTAINER_KIND) {
      const containers = await api.listContainers(true);
      const repoDigests = new Map<string, string>();
      const infos = new Map<string, ContainerUpdateInfo>();
      const updates = await this.updatesByContainerId(api, containers, repoDigests, infos).catch(() => new Map<string, boolean | null>());
      this.attachBases(ctx.instanceId ?? '', api, infos);
      this.attachNewerTags(infos);
      // Cerebro's own plumbing (docs/cerebro-plumbing.md): the proxy this connector talks
      // through, Cerebro's own stack, and a guarded update's test proxy.
      const endpoint = String(ctx.config.endpoint ?? '');
      const proxy = findConnectorProxy(containers.map((c) => ({
        id: c.Id,
        name: cleanContainerName(c.Names),
        image: c.Image,
        mounts: (c.Mounts ?? []).map((m) => ({ source: m.Source, destination: m.Destination })),
        ports: (c.Ports ?? []).filter((p) => p.PublicPort != null).map((p) => ({ hostPort: String(p.PublicPort) })),
        labels: c.Labels ?? {},
      })), endpoint);
      const selfProject = containers.find((c) => isCerebroSelf(c.Id))?.Labels?.[COMPOSE_PROJECT];
      const plumbingOf = (c: DockerContainer): string | null => {
        if (c.Labels?.[CANARY_LABEL]) return 'canary';
        if (proxy && c.Id === proxy.id) return 'socket-proxy';
        if (isCerebroSelf(c.Id) || (selfProject && c.Labels?.[COMPOSE_PROJECT] === selfProject)) return 'cerebro-core';
        return null;
      };
      return containers
        .map((c) => {
          const r = this.containerToResource(c);
          const plumbing = plumbingOf(c);
          if (plumbing) r.details = { ...r.details, plumbing };
          // "repo@sha256:…" of the image actually running (absent for locally built images): what a CVE scan pulls.
          const rd = c.ImageID ? repoDigests.get(c.ImageID) : undefined;
          if (rd) r.details = { ...r.details, repo_digest: rd };
          // A local build from Act Now's "Patch the base image" recipe: scanned as the image it was built from.
          const patchedFrom = c.Labels?.['cerebro.patched-from'];
          if (!rd && patchedFrom) r.details = { ...r.details, patched_from: patchedFrom.slice(0, 300) };
          if (c.Id && updates.get(c.Id) === true) r.tags = { ...r.tags, updates: 'available' };
          // Fix cards (topology/image-fix.ts) tell "runs the newest image" apart from "couldn't check".
          const known = c.Id ? updates.get(c.Id) : undefined;
          if (typeof known === 'boolean') r.details = { ...r.details, update_available: known };
          // What kind of update (if any) and what it is — see docs/connectors/docker.md "Update states".
          const info = c.Id ? infos.get(c.Id) : undefined;
          if (info) r.details = { ...r.details, ...updateDetails(info) };
          // Built on the host under a published image's name: the registry tag isn't its source.
          if (info?.state === 'local') r.details = { ...r.details, image_source: 'built_locally' };
          return r;
        })
        .sort((a, b) => a.name.localeCompare(b.name));
    }

    if (kind === STACK_KIND) {
      const containers = await api.listContainers(true);
      const updates = await this.updatesByContainerId(api, containers).catch(() => new Map<string, boolean | null>());
      const running = this.stacksFromContainers(containers, updates);
      // Merge in Cerebro-managed stacks that aren't currently running, so a
      // stopped stack still shows and can be redeployed/edited.
      const stored = ctx.instanceId ? await this.stacks.list(ctx.instanceId).catch(() => []) : [];
      const versionCounts: Record<string, number> = ctx.instanceId
        ? await this.stacks.revisionCounts(ctx.instanceId).catch(() => ({}))
        : {};
      const runningNames = new Set(running.map((r) => r.id));
      for (const s of stored) {
        if (runningNames.has(s.name)) continue;
        running.push({
          id: s.name,
          kind: STACK_KIND,
          name: s.name,
          status: s.lastStatus === 'success' ? 'stopped' : s.lastStatus, // 'stopped' | 'error' | 'never'
          details: {
            containers: 0,
            running: 0,
            managed: true,
            versions: versionCounts[s.name] ?? 0,
            last_deploy: s.lastDeployedAt ? rel(s.lastDeployedAt.toISOString()) : null,
          },
          tags: { status: s.lastStatus === 'success' ? 'stopped' : s.lastStatus, managed: 'cerebro' },
        });
      }
      return running.sort((a, b) => a.name.localeCompare(b.name));
    }

    if (kind === IMAGE_KIND) {
      const images = await api.listImages();
      return images
        .map((im) => {
          const tag = im.RepoTags?.find((t) => t && t !== '<none>:<none>') ?? im.RepoDigests?.[0] ?? shortId(im.Id);
          return {
            id: im.Id,
            kind: IMAGE_KIND,
            name: tag,
            status: (im.Containers ?? 0) > 0 ? 'in use' : 'unused',
            details: {
              size: im.Size != null ? `${bytesToGb(im.Size)} GB` : null,
              containers: im.Containers ?? 0,
              created: rel(im.Created),
              id: shortId(im.Id),
            },
            tags: (im.Containers ?? 0) > 0 ? { status: 'in use' } : { status: 'unused' },
          } as ConnectorResource;
        })
        .sort((a, b) => a.name.localeCompare(b.name));
    }

    if (kind === VOLUME_KIND) {
      const volumes = await api.listVolumes();
      return volumes
        .map((v) => ({
          id: v.Name,
          kind: VOLUME_KIND,
          name: v.Name,
          status: v.Driver ?? 'local',
          details: { driver: v.Driver ?? null, mountpoint: v.Mountpoint ?? null, created: rel(v.CreatedAt) },
        }) as ConnectorResource)
        .sort((a, b) => a.name.localeCompare(b.name));
    }

    if (kind === NETWORK_KIND) {
      const networks = await api.listNetworks();
      return networks
        .map((n) => ({
          id: n.Id,
          kind: NETWORK_KIND,
          name: n.Name,
          status: n.Driver ?? 'bridge',
          details: {
            driver: n.Driver ?? null,
            scope: n.Scope ?? null,
            internal: !!n.Internal,
            containers: n.Containers ? Object.keys(n.Containers).length : 0,
          },
          tags: n.Driver ? { driver: n.Driver } : undefined,
        }) as ConnectorResource)
        .sort((a, b) => a.name.localeCompare(b.name));
    }

    return [];
  }

  async listSubResources(
    ctx: ConnectorContext,
    kind: string,
    resourceId: string,
    subKind: string,
  ): Promise<ConnectorResource[]> {
    if (kind !== STACK_KIND || subKind !== CONTAINER_KIND) return [];
    const api = this.apiFrom(ctx);
    const containers = await api.listContainers(true);
    return containers
      .filter((c) => (c.Labels?.[COMPOSE_PROJECT] ?? 'ungrouped') === resourceId)
      .map((c) => this.containerToResource(c))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  private hostToResource(
    info: Awaited<ReturnType<DockerApi['info']>>,
    version: Awaited<ReturnType<DockerApi['version']>>,
    df: Awaited<ReturnType<DockerApi['df']>> | null,
  ): ConnectorResource {
    return {
      id: info.ID ?? info.Name ?? 'docker-host',
      kind: HOST_KIND,
      name: info.Name ?? 'Docker host',
      status: 'running',
      details: {
        engine: version.Version ?? null,
        os: info.OperatingSystem ?? null,
        kernel: info.KernelVersion ?? null,
        arch: info.Architecture ?? null,
        cpus: info.NCPU ?? null,
        memory: info.MemTotal != null ? `${bytesToGb(info.MemTotal)} GB` : null,
        containers: info.Containers ?? 0,
        running: info.ContainersRunning ?? 0,
        images: info.Images ?? 0,
        disk_used: df ? `${bytesToGb(diskUsed(df))} GB` : null,
      },
    };
  }

  private containerToResource(c: DockerContainer): ConnectorResource {
    const name = cleanContainerName(c.Names);
    const health = healthFromStatus(c.Status);
    const state = c.State ?? 'unknown';
    const status = health === 'unhealthy' ? 'unhealthy' : state;
    const project = c.Labels?.[COMPOSE_PROJECT];
    const service = c.Labels?.[COMPOSE_SERVICE];
    return {
      id: c.Id,
      kind: CONTAINER_KIND,
      name,
      status,
      details: {
        state,
        health: health ?? null,
        image: c.Image ?? null,
        status_text: c.Status ?? null,
        ports: portSummary(c),
        stack: project ?? null,
        service: service ?? null,
        created: rel(c.Created),
      },
      tags: {
        state,
        ...(health ? { health } : {}),
        ...(project ? { stack: project } : {}),
      },
    };
  }

  /** Roll a container list up into one resource per Compose project. */
  private stacksFromContainers(containers: DockerContainer[], updates?: Map<string, boolean | null>): ConnectorResource[] {
    const byProject = new Map<string, DockerContainer[]>();
    for (const c of containers) {
      const project = c.Labels?.[COMPOSE_PROJECT] ?? 'ungrouped';
      const arr = byProject.get(project) ?? [];
      arr.push(c);
      byProject.set(project, arr);
    }
    const out: ConnectorResource[] = [];
    for (const [project, members] of byProject) {
      const running = members.filter((m) => m.State === 'running').length;
      const total = members.length;
      const unhealthy = members.filter((m) => healthFromStatus(m.Status) === 'unhealthy').length;
      const status = unhealthy > 0 ? 'unhealthy' : running === 0 ? 'stopped' : running < total ? 'degraded' : 'running';
      const outdated = updates ? members.filter((m) => m.Id && updates.get(m.Id) === true).length : 0;
      out.push({
        id: project,
        kind: STACK_KIND,
        name: project,
        status,
        details: {
          containers: total,
          running,
          stopped: total - running,
          unhealthy,
          services: new Set(members.map((m) => m.Labels?.[COMPOSE_SERVICE]).filter(Boolean)).size || total,
          updates: outdated,
        },
        // Surface an "updates" chip on the row when a member's image is outdated.
        tags: { status, ...(outdated > 0 ? { updates: `${outdated} update${outdated === 1 ? '' : 's'}` } : {}) },
      });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  async describeResource(ctx: ConnectorContext, kind: string, resourceId: string): Promise<ConnectorResourceDetail> {
    const api = this.apiFrom(ctx);

    if (kind === HOST_KIND) {
      const [info, version, df] = await Promise.all([api.info(), api.version(), api.df().catch(() => null)]);
      const general: ConnectorDetailItem[] = [
        { label: 'Name', value: info.Name ?? '—' },
        { label: 'Engine', value: version.Version ?? '—' },
        { label: 'API version', value: version.ApiVersion ?? '—' },
        { label: 'OS', value: info.OperatingSystem ?? '—' },
        { label: 'Kernel', value: info.KernelVersion ?? '—', variant: 'mono' },
        { label: 'Architecture', value: info.Architecture ?? '—' },
        { label: 'CPUs', value: String(info.NCPU ?? '—') },
        { label: 'Total memory', value: info.MemTotal != null ? `${bytesToGb(info.MemTotal)} GB` : '—' },
      ];
      const counts: ConnectorDetailItem[] = [
        { label: 'Containers', value: String(info.Containers ?? 0) },
        { label: 'Running', value: String(info.ContainersRunning ?? 0) },
        { label: 'Paused', value: String(info.ContainersPaused ?? 0) },
        { label: 'Stopped', value: String(info.ContainersStopped ?? 0) },
        { label: 'Images', value: String(info.Images ?? 0) },
        ...(df ? [{ label: 'Disk used', value: `${bytesToGb(diskUsed(df))} GB` }] : []),
      ];
      return {
        id: resourceId,
        kind,
        name: info.Name ?? 'Docker host',
        status: 'running',
        groups: [
          { title: 'General', items: general },
          { title: 'Usage', items: counts },
        ],
      };
    }

    if (kind === CONTAINER_KIND) {
      const inspect = await api.inspectContainer(resourceId);
      const health = inspect.State?.Health?.Status;
      const name = (inspect.Name ?? '').replace(/^\//, '');
      const command =
        inspect.Config?.Cmd?.length ? inspect.Config.Cmd.join(' ')
          : [inspect.Path, ...(inspect.Args ?? [])].filter(Boolean).join(' ');
      const general: ConnectorDetailItem[] = [
        { label: 'Name', value: name || shortId(inspect.Id) },
        { label: 'State', value: inspect.State?.Status ?? '—', variant: 'status' },
        ...(health ? [{ label: 'Health', value: health, variant: 'status' as const }] : []),
        { label: 'Image', value: inspect.Config?.Image ?? '—', variant: 'mono' },
        ...(command ? [{ label: 'Command', value: command, variant: 'mono' as const }] : []),
        { label: 'Restart count', value: String(inspect.RestartCount ?? 0) },
        { label: 'Started', value: rel(inspect.State?.StartedAt) ?? '—' },
        { label: 'Created', value: rel(inspect.Created) ?? '—' },
        { label: 'Stack', value: inspect.Config?.Labels?.[COMPOSE_PROJECT] ?? '—' },
        { label: 'Service', value: inspect.Config?.Labels?.[COMPOSE_SERVICE] ?? '—' },
        { label: 'Container ID', value: shortId(inspect.Id), variant: 'mono' },
      ];
      const groups: ConnectorDetailGroup[] = [{ title: 'General', items: general }];

      // Image update status (from the cached registry check; kicks a refresh if stale).
      try {
        const img = inspect.Image ? await api.inspectImage(inspect.Image) : null;
        const local = DockerConnector.localDigest(img?.RepoDigests);
        const ref = inspect.Config?.Image;
        if (local && ref) {
          const key = `${ref}@@${local}`;
          const cached = this.updateCache.get(key);
          if (!cached || Date.now() - cached.at > UPDATE_TTL_MS) void this.refreshUpdate(key, ref, local, () => DockerConnector.platformOf(api, inspect.Image!));
          const value = !cached ? 'checking…'
            : cached.hasUpdate === true ? 'Newer image available'
            : cached.hasUpdate === false ? 'Up to date'
            : cached.localBuild ? 'Built on this host — no registry update (rebuild to update)'
            : 'Unknown';
          general.push({ label: 'Image update', value, variant: cached?.hasUpdate === true ? 'warn' : 'default' });
        }
      } catch {
        /* best-effort */
      }

      // Published ports — as clickable links to the host when one can be derived.
      const host = browsableHost(ctx.config);
      const portItems: ConnectorDetailItem[] = [];
      const seenPort = new Set<string>();
      for (const [cport, bindings] of Object.entries(inspect.NetworkSettings?.Ports ?? {})) {
        for (const b of bindings ?? []) {
          if (!b.HostPort) continue;
          const key = `${b.HostPort}:${cport}`;
          if (seenPort.has(key)) continue;
          seenPort.add(key);
          portItems.push(
            host
              ? { label: cport, value: `http://${host}:${b.HostPort}`, variant: 'link' }
              : { label: cport, value: `:${b.HostPort}`, variant: 'mono' },
          );
        }
      }
      if (portItems.length) groups.push({ title: 'Published ports', items: portItems });

      // One-shot resource sample (on-demand only — never on the list view).
      try {
        const stats = await api.containerStats(resourceId);
        const cpu = cpuPercent(stats);
        const memUsed = stats.memory_stats?.usage;
        const memLimit = stats.memory_stats?.limit;
        groups.push({
          title: 'Resources',
          items: [
            { label: 'CPU', value: cpu != null ? `${cpu}%` : '—' },
            {
              label: 'Memory',
              value:
                memUsed != null
                  ? `${bytesToGb(memUsed)} GB${memLimit ? ` / ${bytesToGb(memLimit)} GB` : ''}`
                  : '—',
            },
          ],
        });
      } catch {
        /* stats are best-effort */
      }

      const mounts = (inspect.Mounts ?? []).filter((m) => m.Destination);
      if (mounts.length) {
        groups.push({
          title: 'Mounts',
          items: mounts.map((m) => ({
            label: m.Name || m.Type || 'mount',
            value: `${m.Source ?? ''} → ${m.Destination}${m.RW === false ? ' (ro)' : ''}`,
            variant: 'mono' as const,
          })),
        });
      }

      const nets = inspect.NetworkSettings?.Networks ?? {};
      const netItems = Object.entries(nets).map(([n, v]) => ({
        label: n,
        value: v.IPAddress || '—',
        variant: 'mono' as const,
      }));
      if (netItems.length) groups.push({ title: 'Networks', items: netItems });

      // Environment — secret-looking values masked (best-effort, by key name).
      const envItems: ConnectorDetailItem[] = (inspect.Config?.Env ?? []).slice(0, 40).map((e) => {
        const eq = e.indexOf('=');
        const k = eq >= 0 ? e.slice(0, eq) : e;
        const v = eq >= 0 ? e.slice(eq + 1) : '';
        return { label: k, value: SECRETISH.test(k) ? '••••••••' : v || '—', variant: 'mono' as const };
      });
      if (envItems.length) groups.push({ title: 'Environment', items: envItems });

      return {
        id: inspect.Id,
        kind,
        name: name || shortId(inspect.Id),
        status: health === 'unhealthy' ? 'unhealthy' : inspect.State?.Status ?? 'unknown',
        groups,
      };
    }

    if (kind === STACK_KIND) {
      return this.describeStack(ctx, api, resourceId);
    }

    // Images/volumes/networks: build a light detail from the list entry.
    const list = await this.listResources(ctx, kind);
    const r = list.find((x) => x.id === resourceId);
    if (!r) throw new Error(`${kind} ${resourceId} not found.`);
    const items: ConnectorDetailItem[] = Object.entries(r.details ?? {}).map(([k, v]) => ({
      label: k.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase()),
      value: v == null ? '—' : String(v),
    }));
    return { id: r.id, kind, name: r.name, status: r.status, groups: [{ title: 'General', items }] };
  }

  /** Rich stack detail: status + member containers + deploy history + compose/env. */
  private async describeStack(ctx: ConnectorContext, api: DockerApi, project: string): Promise<ConnectorResourceDetail> {
    const instanceId = ctx.instanceId;
    const stored = instanceId ? await this.stacks.get(instanceId, project) : null;
    const all = await api.listContainers(true);
    const members = all.filter((c) => (c.Labels?.[COMPOSE_PROJECT] ?? 'ungrouped') === project);
    const running = members.filter((m) => m.State === 'running').length;
    const unhealthy = members.filter((m) => healthFromStatus(m.Status) === 'unhealthy').length;
    const status = members.length === 0 ? (stored?.lastStatus === 'success' ? 'stopped' : stored?.lastStatus ?? 'stopped')
      : unhealthy > 0 ? 'unhealthy' : running === 0 ? 'stopped' : running < members.length ? 'degraded' : 'running';

    const updates = await this.updatesByContainerId(api, members).catch(() => new Map<string, boolean | null>());
    const outdated = members.filter((m) => m.Id && updates.get(m.Id) === true).length;
    const checkable = members.filter((m) => m.Id && updates.get(m.Id) != null).length;

    const general: ConnectorDetailItem[] = [
      { label: 'Status', value: status, variant: 'status' },
      { label: 'Containers', value: `${running}/${members.length} running` },
      {
        label: 'Image updates',
        value: outdated > 0 ? `${outdated} update${outdated === 1 ? '' : 's'} available`
          : checkable > 0 ? 'All up to date'
          : 'Unknown',
        variant: outdated > 0 ? 'warn' : 'default',
      },
      { label: 'Managed by Cerebro', value: stored ? 'Yes' : 'No — lifecycle only' },
    ];
    if (stored?.source === 'git') {
      general.push(
        { label: 'Source', value: 'Git repository' },
        { label: 'Repository', value: stored.gitUrl ?? '—', variant: 'mono' },
        { label: 'Ref', value: stored.gitRef || 'default branch', variant: 'mono' },
        ...(stored.gitCredKey ? [{ label: 'Credential', value: stored.gitCredKey, variant: 'mono' as const }] : []),
      );
    }
    if (stored) {
      general.push(
        { label: 'Last deploy', value: stored.lastDeployedAt ? (rel(stored.lastDeployedAt.toISOString()) ?? '—') : 'never' },
        { label: 'Last result', value: stored.lastStatus, variant: 'status' },
      );
    }
    const groups: ConnectorDetailGroup[] = [{ title: 'General', items: general }];

    // Member containers (image · ports · state).
    if (members.length) {
      groups.push({
        title: 'Containers',
        items: members
          .sort((a, b) => cleanContainerName(a.Names).localeCompare(cleanContainerName(b.Names)))
          .map((m) => ({
            label: cleanContainerName(m.Names),
            value: [
              m.Image,
              portSummary(m),
              healthFromStatus(m.Status) === 'unhealthy' ? 'unhealthy' : m.State,
              m.Id && updates.get(m.Id) === true ? 'update available' : '',
            ].filter(Boolean).join(' · '),
            variant: 'mono' as const,
            // Click a member → open that container's detail (where its actions live).
            to: { kind: CONTAINER_KIND, id: m.Id },
          })),
      });
    }

    // Deploy history.
    if (stored && instanceId) {
      const revs = await this.stacks.listRevisions(instanceId, project).catch(() => []);
      if (revs.length) {
        groups.push({
          title: 'Deploy history',
          items: revs.map((r, i) => ({
            label: i === 0 ? 'Current' : `#${revs.length - i}`,
            // Show the git commit for git revisions so rollbacks are legible.
            value: [rel(r.createdAt.toISOString()) ?? r.createdAt.toISOString(), r.commit ? `@ ${r.commit.slice(0, 7)}` : ''].filter(Boolean).join('  '),
            variant: r.commit ? ('mono' as const) : undefined,
          })),
        });
      }
    }

    // Compose + .env, read-only. (Git stacks have no stored compose — it lives in the repo.)
    const code: ConnectorCodeBlock[] = [];
    if (stored) {
      if (stored.source !== 'git' && stored.compose) code.push({ title: 'docker-compose.yml', language: 'yaml', content: stored.compose });
      if (stored.env) code.push({ title: '.env', language: 'ini', content: stored.env });
    }

    return { id: project, kind: STACK_KIND, name: project, status, groups, code: code.length ? code : undefined };
  }

  async listNodes(ctx: ConnectorContext): Promise<ConnectorNode[]> {
    const api = this.apiFrom(ctx);
    try {
      const info = await api.info();
      // Host CPU load isn't exposed by the Engine API (needs a node-exporter-style
      // source); report the known facts and leave cpuPct at 0. See docs/connectors/docker.md.
      return [
        {
          name: info.Name ?? 'docker-host',
          status: 'running',
          cpuPct: 0,
          vcpus: info.NCPU ?? undefined,
          memTotalBytes: info.MemTotal ?? undefined,
        },
      ];
    } catch (err) {
      ctx.log('debug', `Docker listNodes failed: ${err instanceof Error ? err.message : err}`);
      return [];
    }
  }

  /**
   * Live container updates via the Docker /events stream. Maps each event to a
   * normalized container resource and pushes it — no per-event API round-trip.
   * Runs in the background and reconnects if the stream drops; the returned
   * function tears it down when the client disconnects.
   */
  async subscribeLive(ctx: ConnectorContext, onUpdate: (resource: ConnectorResource) => void): Promise<() => void> {
    const api = this.apiFrom(ctx);
    const controller = new AbortController();

    const run = () => {
      api
        .watchContainerEvents((e) => {
          const r = eventToResource(e);
          if (r) onUpdate(r);
        }, controller.signal)
        .catch((err) => {
          if (controller.signal.aborted) return;
          ctx.log('debug', `Docker event stream ended (${err instanceof Error ? err.message : err}); reconnecting in 5s.`);
          setTimeout(() => {
            if (!controller.signal.aborted) run();
          }, 5000);
        });
    };
    run();
    ctx.log('info', 'Docker live event stream subscribed.');

    return () => controller.abort();
  }

  /**
   * Open an interactive shell (mode 'shell'/'serial') or a live log stream
   * (mode 'logs') into a container. Returns a raw upstream the core's console
   * relay bridges to the browser terminal. See docs/connectors/docker.md.
   */
  async openConsole(
    ctx: ConnectorContext,
    kind: string,
    resourceId: string,
    mode: 'vnc' | 'serial' | 'shell' | 'logs',
  ): Promise<ConnectorConsoleTarget> {
    if (kind !== CONTAINER_KIND) throw new Error('Only containers have a console.');
    const api = this.apiFrom(ctx);
    const conn = api.connectionDescriptor();

    if (mode === 'logs') {
      const inspect = await api.inspectContainer(resourceId).catch(() => null);
      // A TTY container's logs are a raw stream; otherwise they carry Docker's frame headers.
      const framing: RawConsoleUpstream['framing'] = inspect?.Config?.Tty ? 'raw' : 'docker-multiplexed';
      const request =
        `GET /containers/${encodeURIComponent(resourceId)}/logs?follow=1&stdout=1&stderr=1&tail=500 HTTP/1.1\r\n` +
        `Host: docker\r\n\r\n`;
      ctx.log('info', `Docker logs stream opened for ${resourceId.slice(0, 12)}.`);
      return { url: '', type: 'docker-logs', raw: { ...conn, request, framing, readOnly: true } };
    }

    // Interactive shell (default). Prefer bash, fall back to sh.
    const execId = await api.createExec(resourceId, [
      '/bin/sh',
      '-c',
      '[ -x /bin/bash ] && exec /bin/bash || exec /bin/sh',
    ]);
    const body = JSON.stringify({ Detach: false, Tty: true });
    // Connection: Upgrade / Upgrade: tcp makes the daemon do a proper bidirectional
    // hijack (101 UPGRADED). Without it, a proxy in front (e.g. the docker-socket-proxy
    // / HAProxy) only tunnels the output direction and keystrokes never reach stdin.
    const request =
      `POST /exec/${execId}/start HTTP/1.1\r\n` +
      `Host: docker\r\n` +
      `Content-Type: application/json\r\n` +
      `Connection: Upgrade\r\n` +
      `Upgrade: tcp\r\n` +
      `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n` +
      body;
    ctx.log('info', `Docker exec shell opened for ${resourceId.slice(0, 12)}.`);
    return { url: '', type: 'docker-exec', raw: { ...conn, request, framing: 'raw', execId } };
  }

  /** Prefill the edit-stack form with the stored compose. */
  async operationDefaults(
    ctx: ConnectorContext,
    operationId: string,
    resourceId: string | undefined,
  ): Promise<Record<string, unknown>> {
    if (operationId === 'edit-stack' && resourceId && ctx.instanceId) {
      const stored = await this.stacks.get(ctx.instanceId, resourceId);
      if (stored) {
        return {
          source: stored.source ?? 'compose',
          compose: stored.compose ?? '',
          env: stored.env ?? '',
          gitUrl: stored.gitUrl ?? '',
          gitRef: stored.gitRef ?? '',
          gitPath: stored.gitPath ?? '',
          gitCred: stored.gitCredKey ?? '',
        };
      }
    }
    return {};
  }

  /** Start / stop / restart every container in a compose project (works for any stack). */
  private async stackLifecycle(
    ctx: ConnectorContext,
    api: DockerApi,
    project: string,
    action: 'start' | 'stop' | 'restart',
  ): Promise<{ ok: boolean; message: string }> {
    const all = await api.listContainers(true);
    const members = all.filter((c) => (c.Labels?.[COMPOSE_PROJECT] ?? 'ungrouped') === project);
    if (members.length === 0) return { ok: false, message: `No containers found for stack "${project}".` };

    // Only act on containers that need it (start the stopped, stop the running); restart all.
    const targets =
      action === 'stop'
        ? members.filter((m) => m.State === 'running' || m.State === 'restarting')
        : action === 'start'
          ? members.filter((m) => STOPPED_STATES.has(m.State ?? ''))
          : members;
    if (targets.length === 0) return { ok: true, message: `Stack "${project}" is already in the desired state.` };

    const run = (id: string) =>
      action === 'start' ? api.startContainer(id) : action === 'stop' ? api.stopContainer(id) : api.restartContainer(id);
    const results = await Promise.allSettled(targets.map((m) => run(m.Id)));
    const failed = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    const past = action === 'start' ? 'started' : action === 'stop' ? 'stopped' : 'restarted';
    ctx.log('info', `Docker stack ${action} "${project}": ${targets.length - failed.length}/${targets.length} containers ${past}.`);
    if (failed.length) {
      const first = failed[0].reason;
      return { ok: false, message: `Only ${targets.length - failed.length}/${targets.length} containers ${past}: ${first instanceof Error ? first.message : first}` };
    }
    return { ok: true, message: `Stack ${past} — ${targets.length} container${targets.length !== 1 ? 's' : ''}.` };
  }

  /**
   * How many distinct running images have a newer version in their registry.
   * Reads the cache and kicks off background refreshes for stale entries — the
   * count populates over a few polls and never blocks on registry latency.
   */
  /**
   * Per-container image-update state (containerId → true/false/null-unknown), reusing the same
   * cached registry-digest comparison as the overview count. Non-blocking: unknown entries kick off
   * a background refresh. Used to surface "update available" on stacks and their member containers.
   */
  private async updatesByContainerId(
    api: DockerApi,
    containers: DockerContainer[],
    repoDigests?: Map<string, string>,
    infos?: Map<string, ContainerUpdateInfo>,
  ): Promise<Map<string, boolean | null>> {
    const out = new Map<string, boolean | null>();
    let images: Awaited<ReturnType<DockerApi['listImages']>>;
    try {
      images = await api.listImages();
    } catch {
      return out;
    }
    const digestByImageId = new Map<string, string | null>();
    const imageById = new Map(images.map((im) => [im.Id, im]));
    for (const im of images) {
      digestByImageId.set(im.Id, DockerConnector.localDigest(im.RepoDigests));
      const rd = im.RepoDigests?.find((d) => d.includes('@'));
      if (rd && repoDigests) repoDigests.set(im.Id, rd);
    }
    for (const c of containers) {
      if (c.State !== 'running' || !c.Image || !c.ImageID || !c.Id) continue;
      const local = digestByImageId.get(c.ImageID);
      // No registry digest at all → unknown. (With Docker's containerd image store even local builds
      // get one, so "built here" is decided by the registry check in imageUpdateState instead.)
      if (!local) {
        out.set(c.Id, null);
        const built = !!imageById.get(c.ImageID)?.Labels?.[COMPOSE_BUILD_LABEL];
        infos?.set(c.Id, built ? { state: 'local', ref: c.Image, imageId: c.ImageID } : { state: 'unknown', reason: 'no registry digest', ref: c.Image, imageId: c.ImageID });
        continue;
      }
      const key = `${c.Image}@@${local}`;
      const cached = this.updateCache.get(key);
      const imageId = c.ImageID;
      if (!cached || Date.now() - cached.at > UPDATE_TTL_MS) void this.refreshUpdate(key, c.Image, local, () => DockerConnector.platformOf(api, imageId));
      out.set(c.Id, cached?.hasUpdate ?? null);
      if (infos) {
        const im = imageById.get(c.ImageID);
        const labels = im?.Labels ?? {};
        let state: ContainerUpdateInfo['state'] = cached ? (cached.state ?? (cached.hasUpdate === true ? 'update' : cached.hasUpdate === false ? 'current' : cached.localBuild ? 'local' : 'unknown')) : 'checking';
        // A compose build under a name no registry resolves ("poker-night-app") is "built here", not "can't check".
        if (state === 'unknown' && labels[COMPOSE_BUILD_LABEL]) state = 'local';
        infos.set(c.Id, {
          state,
          imageId: c.ImageID,
          checkedAt: cached ? new Date(cached.at).toISOString() : undefined,
          ref: c.Image,
          localDigest: local,
          localCreated: im?.Created ? new Date(im.Created * 1000).toISOString() : undefined,
          localVersion: labels['org.opencontainers.image.version'] || undefined,
          localSource: labels['org.opencontainers.image.source'] || undefined,
          remote: cached?.remote ?? undefined,
        });
      }
    }
    return out;
  }

  private async countUpdates(api: DockerApi, containers: DockerContainer[]): Promise<number> {
    let images: Awaited<ReturnType<DockerApi['listImages']>>;
    try {
      images = await api.listImages();
    } catch {
      return 0;
    }
    const digestByImageId = new Map<string, string | null>();
    for (const im of images) digestByImageId.set(im.Id, DockerConnector.localDigest(im.RepoDigests));

    let count = 0;
    const seen = new Set<string>();
    for (const c of containers) {
      if (c.State !== 'running' || !c.Image || !c.ImageID) continue;
      const local = digestByImageId.get(c.ImageID);
      if (!local) continue; // locally-built / no registry digest → can't check
      const key = `${c.Image}@@${local}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const cached = this.updateCache.get(key);
      if (!cached || Date.now() - cached.at > UPDATE_TTL_MS) void this.refreshUpdate(key, c.Image, local);
      if (cached?.hasUpdate) count++;
    }
    return count;
  }

  async overview(ctx: ConnectorContext): Promise<ConnectorOverview> {
    const api = this.apiFrom(ctx);
    const [info, containers, df] = await Promise.all([
      api.info(),
      api.listContainers(true).catch(() => [] as DockerContainer[]),
      api.df().catch(() => null),
    ]);

    const running = containers.filter((c) => c.State === 'running').length;
    const stopped = containers.filter((c) => STOPPED_STATES.has(c.State ?? '')).length;
    const unhealthy = containers.filter((c) => healthFromStatus(c.Status) === 'unhealthy').length;
    const restarting = containers.filter((c) => c.State === 'restarting').length;

    const metrics: OverviewMetric[] = [
      { key: 'containersRunning', label: 'Running', value: running },
      { key: 'containersStopped', label: 'Stopped', value: stopped },
      { key: 'containersUnhealthy', label: 'Unhealthy', value: unhealthy },
      { key: 'containersRestarting', label: 'Restarting', value: restarting },
      { key: 'imagesTotal', label: 'Images', value: info.Images ?? 0 },
    ];
    // Image updates available — heavily cached + background-refreshed (registry calls
    // are rate-limited, so never block the overview on them).
    metrics.push({ key: 'updatesAvailable', label: 'Updates', value: await this.countUpdates(api, containers) });

    if (df) metrics.push({ key: 'diskUsedGb', label: 'Disk used', value: bytesToGb(diskUsed(df)), unit: 'GB' });
    if (info.MemTotal) metrics.push({ key: 'memTotalGb', label: 'Host RAM', value: bytesToGb(info.MemTotal), unit: 'GB' });
    if (info.NCPU) metrics.push({ key: 'hostCpus', label: 'Host CPUs', value: info.NCPU });

    // Host telemetry over SSH (CPU load, memory, root-fs disk) — the Engine API can't see these.
    metrics.push(...this.hostMetrics(ctx));

    // Guests: unhealthy/stopped first so problems surface at the top of the list.
    const guests = containers
      .slice()
      .sort((a, b) => severityRank(b) - severityRank(a) || cleanContainerName(a.Names).localeCompare(cleanContainerName(b.Names)))
      .slice(0, 40)
      .map((c) => ({
        name: cleanContainerName(c.Names),
        kind: CONTAINER_KIND,
        status: healthFromStatus(c.Status) === 'unhealthy' ? 'unhealthy' : c.State ?? 'unknown',
        node: info.Name ?? '',
      }));

    return { metrics, guests };
  }
}

/** Map a container event to the resource state it implies. Returns null for events we ignore. */
function eventToResource(e: DockerEvent): ConnectorResource | null {
  const id = e.Actor?.ID || e.id;
  if (!id) return null;
  const action = (e.Action || e.status || '').toLowerCase();
  const attrs = e.Actor?.Attributes ?? {};
  const name = attrs.name || id.slice(0, 12);

  // Derive the new state from the action; skip actions that don't change lifecycle state.
  let status: string;
  if (action.startsWith('health_status')) {
    status = action.includes('unhealthy') ? 'unhealthy' : 'running';
  } else {
    switch (action) {
      case 'start':
      case 'unpause':
      case 'restart': status = 'running'; break;
      case 'die':
      case 'stop':
      case 'kill': status = 'exited'; break;
      case 'pause': status = 'paused'; break;
      case 'create': status = 'created'; break;
      case 'destroy': status = 'removed'; break;
      default: return null; // exec_*, attach, top, etc. — not a state change
    }
  }

  const project = attrs[COMPOSE_PROJECT];
  const service = attrs[COMPOSE_SERVICE];
  return {
    id,
    kind: CONTAINER_KIND,
    name,
    status,
    details: {
      state: status,
      image: attrs.image ?? null,
      stack: project ?? null,
      service: service ?? null,
    },
    tags: { state: status, ...(project ? { stack: project } : {}) },
  };
}

/** Sort weight so unhealthy > stopped > everything else floats to the top of the guest list. */
function severityRank(c: DockerContainer): number {
  if (healthFromStatus(c.Status) === 'unhealthy') return 2;
  if (STOPPED_STATES.has(c.State ?? '')) return 1;
  return 0;
}

/** Total disk consumed by Docker: deduped image layers + container writable + volumes + build cache. */
function diskUsed(df: NonNullable<Awaited<ReturnType<DockerApi['df']>>>): number {
  const images = df.LayersSize ?? 0;
  const containers = (df.Containers ?? []).reduce((n, c) => n + (c.SizeRw ?? 0), 0);
  const volumes = (df.Volumes ?? []).reduce((n, v) => n + (v.UsageData?.Size ?? 0), 0);
  const cache = (df.BuildCache ?? []).reduce((n, b) => n + (b.Size ?? 0), 0);
  return images + containers + volumes + cache;
}

function shortId(id: string): string {
  return id.replace(/^sha256:/, '').slice(0, 12);
}

/**
 * Parse the prefixed host-telemetry output (see refreshHost) into overview metrics:
 * load average + load %, memory used %, and root-fs disk used %.
 */
function parseHostStats(out: string): OverviewMetric[] {
  const get = (p: string) => new RegExp(`^${p}=(.*)$`, 'm').exec(out || '')?.[1]?.trim();
  const load1 = Number(get('L'));
  const cpus = Number(get('C'));
  const [memTotal, memAvail] = (get('M') ?? '').split(',').map(Number);
  const [diskTotal, diskUsed] = (get('D') ?? '').split(',').map(Number);

  const metrics: OverviewMetric[] = [];
  if (Number.isFinite(load1)) metrics.push({ key: 'hostLoad1', label: 'Host load', value: round(load1, 2) });
  if (Number.isFinite(load1) && cpus > 0) metrics.push({ key: 'hostLoadPct', label: 'CPU load', value: round((load1 / cpus) * 100, 0), unit: '%' });
  if (memTotal > 0 && Number.isFinite(memAvail)) metrics.push({ key: 'hostMemUsedPct', label: 'Host memory', value: round(((memTotal - memAvail) / memTotal) * 100, 0), unit: '%' });
  if (diskTotal > 0 && Number.isFinite(diskUsed)) metrics.push({ key: 'hostRootDiskPct', label: 'Root disk', value: round((diskUsed / diskTotal) * 100, 0), unit: '%' });
  return metrics;
}

function round(n: number, dp: number): number {
  const f = 10 ** dp;
  return Math.round(n * f) / f;
}

/** Env var names whose values we mask in the detail view. */
const SECRETISH = /pass|secret|token|key|pwd|cred|auth/i;

/** Best-effort host the browser can reach a published port on: the SSH host, else
 *  the endpoint host (tcp/http/https). Null for a local unix socket. */
function browsableHost(config: Record<string, unknown>): string | null {
  const ssh = str(config.sshHost);
  if (ssh) return ssh;
  const ep = str(config.endpoint) ?? '';
  const m = ep.match(/^(?:tcp|https?):\/\/([^:/]+)/i);
  return m ? m[1] : null;
}

function str(v: unknown): string | undefined {
  const s = v == null ? '' : String(v).trim();
  return s ? s : undefined;
}

function bool(v: unknown): boolean {
  return v === true || v === 'true' || v === 'on' || v === 1 || v === '1';
}

/** Extract the `docker compose up` flag toggles from an operation's values. */
function optsFrom(values: Record<string, unknown>) {
  return {
    pull: bool(values.pull),
    forceRecreate: bool(values.forceRecreate),
    removeOrphans: bool(values.removeOrphans),
    build: bool(values.build),
    forceRebuild: bool(values.forceRebuild),
  };
}
