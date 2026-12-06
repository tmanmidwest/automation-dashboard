import { BadRequestException, ConflictException, Injectable, NotFoundException, OnModuleInit } from '@nestjs/common';
import { lookup } from 'dns/promises';
import { Interval } from '@nestjs/schedule';
import { Prisma, type PlumbingUpdate } from '@prisma/client';
import type {
  CerebroCoreMember,
  PlumbingHost,
  PlumbingOverview,
  PlumbingPolicy,
  PlumbingProxy,
  PlumbingRescueInfo,
  PlumbingRun,
  PlumbingVerdict,
} from '@cerebro/shared';
import { PrismaService } from '../prisma/prisma.service';
import { LoggingService } from '../logging/logging.service';
import { SettingsService } from '../settings/settings.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ConnectorInstanceService } from '../connectors/connector-instance.service';
import { JobService } from '../connectors/job.service';
import { DockerApi, type DockerContainer } from '../connectors/docker/docker-api';
import { parseImageRef, remoteDigest } from '../connectors/docker/docker-registry';
import {
  CANARY_LABEL,
  connectorEndpointPort,
  findConnectorProxy,
  isCerebroSelf,
  PLUMBING_ROLE_LABEL,
  type LifelineCandidate,
} from '../connectors/docker/cerebro-lifeline';
import { canaryEndpoint, freshProxyUpdates, proxyUpdateNotice, shortDigest, type PendingProxyUpdate } from './plumbing-logic';
import { guardedProxyUpdate, type HandoffResult } from './proxy-handoff';
import { AgentRegistryService } from '../fabric/agent-registry.service';
import { endpointHost, matchAgent, type MatchAgent, type MatchResult } from './agent-match';

const DOCKER = 'docker';
const POLICY_KEY = 'plumbing.proxyPolicy';
const DEFAULT_POLICY: PlumbingPolicy = 'notify';
/** A test proxy older than this with no run in progress is a leftover and is removed. */
const STALE_CANARY_MS = 10 * 60_000;
const REMOTE_TTL_MS = 30 * 60_000;
const COMPOSE_PROJECT = 'com.docker.compose.project';
/** instanceId → agentId the person picked as the rescue agent for that host. */
const RESCUE_AGENTS_KEY = 'plumbing.rescueAgents';
/** instanceId → the proxy container last seen there, so a rescue knows its name while the host is unreachable. */
const KNOWN_PROXIES_KEY = 'plumbing.knownProxies';
/** instanceId → newer proxy digest the person was already emailed about. */
const NOTIFIED_KEY = 'plumbing.notifiedImages';
/** First agent version with the proxy-rescue command. */
const RESCUE_MIN_AGENT = '0.11.0';

function versionAtLeast(v: string | null | undefined, min: string): boolean {
  const p = (x: string) => x.replace(/^v/, '').split(/[.+-]/).slice(0, 3).map((n) => Number(n) || 0);
  if (!v) return false;
  const a = p(v), b = p(min);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
}

/** The spare port the canary listens on. Same on every host; override with CEREBRO_PROXY_CANARY_PORT. */
export function canaryPort(): number {
  const n = Number(process.env.CEREBRO_PROXY_CANARY_PORT);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : 23750;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : String(v));
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

function candidateOf(c: DockerContainer): LifelineCandidate {
  return {
    id: c.Id,
    name: (c.Names?.[0] ?? '').replace(/^\//, ''),
    image: c.Image,
    mounts: (c.Mounts ?? []).map((m) => ({ source: m.Source, destination: m.Destination })),
    ports: (c.Ports ?? []).filter((p) => p.PublicPort != null).map((p) => ({ hostPort: String(p.PublicPort) })),
    labels: c.Labels ?? {},
  };
}

/**
 * Cerebro's own plumbing on each Docker host: finds the socket proxy each
 * connector talks through, says whether a newer image exists, and runs the
 * guarded check/update (proxy-handoff.ts) as a background job with history.
 * See docs/cerebro-plumbing.md.
 */
@Injectable()
export class PlumbingService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly logging: LoggingService,
    private readonly settings: SettingsService,
    private readonly notifications: NotificationsService,
    private readonly instances: ConnectorInstanceService,
    private readonly jobs: JobService,
    private readonly agents: AgentRegistryService,
  ) {}

  /** One guarded run (check, update or rescue) per host at a time. instanceId → run id. */
  private readonly active = new Map<string, string>();
  private readonly remoteCache = new Map<string, { at: number; digest: string | null }>();

  onModuleInit(): void {
    // Give the connectors a moment to come up, then clean up after a restart mid-run.
    setTimeout(() => void this.recoverInterrupted().catch((e) => this.warn(`Recovery failed: ${errMsg(e)}`)), 20_000).unref?.();
  }

  private warn(msg: string) {
    void this.logging.warn('plumbing', msg);
  }

  // ── Access ──────────────────────────────────────────────────────

  private async dockerInstances() {
    return (await this.instances.list()).filter((i) => i.connectorId === DOCKER && i.enabled);
  }

  private async access(instanceId: string) {
    const inst = await this.instances.get(instanceId);
    if (inst.connectorId !== DOCKER) throw new BadRequestException('Not a Docker connector.');
    const ctx = await this.instances.contextFor(inst);
    const auth = {
      endpoint: str(ctx.config.endpoint),
      tlsCaCert: str(ctx.config.tlsCaCert),
      tlsClientCert: str(ctx.config.tlsClientCert),
      tlsClientKey: str(ctx.config.tlsClientKey),
      insecureSkipVerify: ctx.config.insecureSkipVerify === true,
    };
    const endpointPort = connectorEndpointPort(auth.endpoint);
    let canary: DockerApi | null = null;
    let unsupported: string | undefined;
    if (!endpointPort) unsupported = 'This host is reached over a local socket, not a socket proxy.';
    // tcp:// is Docker's own scheme: plain HTTP (a socket proxy) unless TLS certs are set.
    else if (/^https:/i.test(auth.endpoint) || (/^tcp:/i.test(auth.endpoint) && (auth.tlsClientKey || auth.tlsCaCert))) unsupported = 'This host is reached over TLS directly, not through a socket proxy.';
    else canary = new DockerApi({ ...auth, endpoint: canaryEndpoint(auth.endpoint, canaryPort()) });
    return { inst, endpoint: auth.endpoint, endpointPort, primary: new DockerApi(auth), canary, unsupported };
  }

  // ── Overview ────────────────────────────────────────────────────

  async policy(): Promise<PlumbingPolicy> {
    const v = await this.settings.get<string>(POLICY_KEY, DEFAULT_POLICY);
    return v === 'manual' || v === 'notify' ? v : DEFAULT_POLICY;
  }

  async setPolicy(policy: string): Promise<PlumbingPolicy> {
    if (policy !== 'manual' && policy !== 'notify') {
      throw new BadRequestException('Policy must be "manual" or "notify". Auto-update arrives in a later release, after guarded updates have proven themselves.');
    }
    await this.settings.set(POLICY_KEY, policy);
    return policy;
  }

  private async remote(ref: string): Promise<string | null> {
    const hit = this.remoteCache.get(ref);
    if (hit && Date.now() - hit.at < REMOTE_TTL_MS) return hit.digest;
    const digest = await remoteDigest(ref).catch(() => null);
    this.remoteCache.set(ref, { at: Date.now(), digest });
    return digest;
  }

  /** null = couldn't tell (locally built, private, offline). */
  private async updateState(api: DockerApi, c: DockerContainer): Promise<{ local: string | null; remote: string | null; available: boolean | null }> {
    const ref = c.Image ?? '';
    const parsed = parseImageRef(ref);
    if (!parsed || !c.ImageID) return { local: null, remote: null, available: null };
    const img = await api.inspectImage(c.ImageID).catch(() => null);
    const repoName = ref.replace(/@.*$/, '').replace(/:[^/:]+$/, '');
    const local = img?.RepoDigests?.find((d) => d.startsWith(`${repoName}@`) || d.split('@')[0].endsWith(`/${repoName}`)) ?? img?.RepoDigests?.[0] ?? null;
    const remote = await this.remote(ref);
    if (!local || !remote) return { local, remote, available: null };
    return { local, remote, available: !local.endsWith(remote) };
  }

  async overview(): Promise<PlumbingOverview> {
    const instances = await this.dockerInstances();
    const agentList = await this.matchAgents();
    const chosen = ((await this.settings.get<Record<string, string>>(RESCUE_AGENTS_KEY, {})) ?? {});
    const known = ((await this.settings.get<Record<string, { name: string; port: number }>>(KNOWN_PROXIES_KEY, {})) ?? {});
    let core: PlumbingOverview['core'] = null;
    const hosts = await Promise.all(instances.map(async (inst): Promise<PlumbingHost> => {
      const base: PlumbingHost = { instanceId: inst.id, hostName: inst.name, online: false, proxy: null, canaries: [] };
      try {
        const a = await this.access(inst.id);
        const containers = await a.primary.listContainers(true);
        base.online = true;

        // Cerebro's own stack lives on whichever host runs this process.
        const self = containers.find((c) => isCerebroSelf(c.Id));
        if (self) {
          const project = self.Labels?.[COMPOSE_PROJECT] ?? null;
          const members = project ? containers.filter((c) => c.Labels?.[COMPOSE_PROJECT] === project) : [self];
          const out: CerebroCoreMember[] = [];
          for (const m of members) {
            const u = await this.updateState(a.primary, m).catch(() => ({ available: null }));
            out.push({ name: candidateOf(m).name, image: m.Image ?? '', status: m.State ?? 'unknown', updateAvailable: u.available });
          }
          core = { hostName: inst.name, instanceId: inst.id, stack: project, members: out.sort((x, y) => x.name.localeCompare(y.name)) };
        }

        base.canaries = containers.filter((c) => c.Labels?.[CANARY_LABEL]).map((c) => candidateOf(c).name);
        if (a.unsupported) base.unsupported = a.unsupported;
        const proxy = a.endpointPort ? findConnectorProxy(containers.map(candidateOf), a.endpoint) : null;
        if (proxy) {
          const c = containers.find((x) => x.Id === proxy.id)!;
          const u = await this.updateState(a.primary, c).catch(() => ({ local: null, remote: null, available: null }));
          const p: PlumbingProxy = {
            id: c.Id,
            name: proxy.name,
            image: c.Image ?? '',
            stack: c.Labels?.[COMPOSE_PROJECT] ?? null,
            status: c.State ?? 'unknown',
            digest: shortDigest(u.local),
            remoteDigest: shortDigest(u.remote),
            updateAvailable: u.available,
            labelled: c.Labels?.[PLUMBING_ROLE_LABEL] === 'socket-proxy',
          };
          base.proxy = p;
          await this.rememberProxy(inst.id, proxy.name, a.endpointPort);
        } else if (!base.unsupported) {
          base.unsupported = `No socket proxy publishing port ${a.endpointPort} was found on this host.`;
        }
      } catch (err) {
        base.error = errMsg(err);
      }
      const [lastCheck, lastUpdate] = await Promise.all([
        this.prisma.plumbingUpdate.findFirst({ where: { instanceId: inst.id, kind: 'check', status: { not: 'running' } }, orderBy: { startedAt: 'desc' } }),
        this.prisma.plumbingUpdate.findFirst({ where: { instanceId: inst.id, kind: 'update', status: { not: 'running' } }, orderBy: { startedAt: 'desc' } }),
      ]);
      base.lastCheck = lastCheck ? toRun(lastCheck) : null;
      base.lastUpdate = lastUpdate ? toRun(lastUpdate) : null;
      const lastRescue = await this.prisma.plumbingUpdate.findFirst({ where: { instanceId: inst.id, kind: 'rescue', status: { not: 'running' } }, orderBy: { startedAt: 'desc' } });
      base.lastRescue = lastRescue ? toRun(lastRescue) : null;
      base.rescue = await this.rescueInfo(inst.id, str((await this.instances.contextFor(inst).catch(() => null))?.config.endpoint), agentList, chosen[inst.id], base.proxy?.name ?? known[inst.id]?.name ?? null).catch(() => undefined);
      const runId = this.active.get(inst.id);
      if (runId) {
        const row = await this.prisma.plumbingUpdate.findUnique({ where: { id: runId } });
        base.running = row ? toRun(row) : null;
      }
      return base;
    }));
    hosts.sort((a, b) => a.hostName.localeCompare(b.hostName));
    return {
      policy: await this.policy(),
      successfulUpdates: await this.prisma.plumbingUpdate.count({ where: { kind: 'update', status: 'updated' } }),
      canaryPort: canaryPort(),
      hosts,
      agents: agentList.filter((x) => x.status !== 'revoked' && x.status !== 'deleting').map((x) => ({ id: x.id, name: x.name, online: x.online, kind: x.mode === 'waypoint' ? 'waypoint' as const : 'agent' as const, version: (x as MatchAgent & { agentVersion?: string | null }).agentVersion ?? null })).sort((x, y) => x.name.localeCompare(y.name)),
      core,
      checkedAt: new Date().toISOString(),
    };
  }

  async history(instanceId?: string, limit = 30): Promise<PlumbingRun[]> {
    const rows = await this.prisma.plumbingUpdate.findMany({
      where: instanceId ? { instanceId } : {},
      orderBy: { startedAt: 'desc' },
      take: Math.min(Math.max(limit, 1), 200),
    });
    return rows.map((r) => toRun(r, true));
  }

  // ── Guarded check / update ──────────────────────────────────────

  /** Start a check (apply=false) or a guarded update as a background job. Returns the job + run ids. */
  async start(instanceId: string, opts: { apply: boolean; acceptReview?: boolean; actor?: string }): Promise<{ jobId: string; runId: string }> {
    if (this.active.has(instanceId)) throw new ConflictException('A check or update of this host\'s proxy is already running.');
    const a = await this.access(instanceId);
    if (a.unsupported || !a.canary || !a.endpointPort) throw new BadRequestException(a.unsupported ?? 'This host has no socket proxy to update.');
    const containers = await a.primary.listContainers(true);
    const proxy = findConnectorProxy(containers.map(candidateOf), a.endpoint);
    if (!proxy) throw new NotFoundException(`No socket proxy publishing port ${a.endpointPort} was found on ${a.inst.name}.`);
    await this.rememberProxy(instanceId, proxy.name, a.endpointPort);

    const kind = opts.apply ? 'update' : 'check';
    const row = await this.prisma.plumbingUpdate.create({
      data: {
        instanceId, hostName: a.inst.name, containerName: proxy.name, imageRef: proxy.image ?? '',
        kind, status: 'running', actor: opts.actor ?? null,
      },
    });
    this.active.set(instanceId, row.id);
    const label = `${opts.apply ? 'Guarded update' : 'Check update'} of ${proxy.name}`;
    const log: string[] = [];

    const jobId = this.jobs.start(instanceId, label, async (onProgress, signal) => {
      const say = (line: string) => { log.push(line); onProgress(line); };
      let result: HandoffResult;
      try {
        result = await guardedProxyUpdate(
          { primary: a.primary, canary: a.canary!, endpointPort: a.endpointPort!, canaryPort: canaryPort(), say, signal },
          proxy.id,
          { apply: opts.apply, acceptReview: opts.acceptReview },
        );
      } catch (err) {
        result = { status: 'failed', ok: false, message: errMsg(err) };
      } finally {
        this.active.delete(instanceId);
      }
      if (opts.apply && !result.ok && result.status === 'failed') {
        // Cerebro may have lost its way into this host: neither the proxy nor the test proxy answers.
        const primaryUp = (await a.primary.probeStatus('GET', '/_ping', undefined, 5000)) === 200;
        const canaryUp = !primaryUp && (await a.canary!.probeStatus('GET', '/_ping', undefined, 5000)) === 200;
        if (!primaryUp && !canaryUp) {
          say('Neither the proxy nor the test proxy answers. Asking the health agent on this machine to bring the proxy back…');
          const note = await this.autoRescue(instanceId, proxy.name, Number(a.endpointPort), opts.actor, row.id);
          say(note);
          result = { ...result, message: `${result.message} ${note}` };
        }
      }
      await this.prisma.plumbingUpdate.update({
        where: { id: row.id },
        data: {
          status: result.status,
          verdict: result.verdict ?? null,
          reasons: (result.reasons ?? []) as Prisma.InputJsonValue,
          fromImageId: result.fromImageId ?? null,
          toImageId: result.toImageId ?? null,
          oldVersion: result.oldVersion ?? null,
          newVersion: result.newVersion ?? null,
          message: result.message,
          log: log as Prisma.InputJsonValue,
          finishedAt: new Date(),
        },
      }).catch((e) => this.warn(`Could not save the run result: ${errMsg(e)}`));
      if (opts.apply && !result.ok && result.status !== 'needs-confirm' && result.status !== 'blocked') {
        await this.notifications.dispatchAlert('docker.plumbing_update_failed', {
          title: `Socket proxy update ${result.status === 'rolled-back' ? 'rolled back' : 'failed'} on ${a.inst.name}`,
          body: result.message,
          dedupeKey: `plumbing-failed:${row.id}`,
        }).catch(() => undefined);
      }
      return { ok: result.ok, message: result.message };
    });
    await this.prisma.plumbingUpdate.update({ where: { id: row.id }, data: { jobId } }).catch(() => undefined);
    return { jobId, runId: row.id };
  }

  // ── Background: notify + sweep ──────────────────────────────────

  /**
   * Hourly: tell the person about new proxy images (policy "notify") and remove stale
   * test proxies. All hosts go in ONE notice, and each host's new image is told once:
   * the digest already reported is remembered in settings, so neither the next hour
   * nor a Cerebro restart repeats it.
   */
  @Interval(60 * 60_000)
  async hourly(): Promise<void> {
    const policy = await this.policy();
    const pending: PendingProxyUpdate[] = [];
    const checked = new Set<string>();
    for (const inst of await this.dockerInstances()) {
      try {
        const a = await this.access(inst.id);
        if (!a.endpointPort) continue;
        const containers = await a.primary.listContainers(true);
        await this.sweepCanaries(inst.id, a.primary, containers);
        if (policy !== 'notify') continue;
        const proxy = findConnectorProxy(containers.map(candidateOf), a.endpoint);
        if (!proxy) continue;
        const c = containers.find((x) => x.Id === proxy.id)!;
        const u = await this.updateState(a.primary, c);
        if (u.available === null || u.available === undefined) continue; // couldn't tell: keep what we knew
        checked.add(inst.id);
        if (u.available !== true || !u.remote) continue;
        pending.push({ instanceId: inst.id, host: inst.name, image: c.Image ?? '', proxyName: proxy.name, local: u.local, remote: u.remote });
      } catch (err) {
        await this.logging.debug('plumbing', `[${inst.name}] hourly check skipped: ${errMsg(err)}`);
      }
    }
    if (policy !== 'notify') return;
    const notified = (await this.settings.get<Record<string, string>>(NOTIFIED_KEY)) ?? {};
    const { fresh, remember } = freshProxyUpdates(pending, notified, checked);
    if (fresh.length) {
      await this.notifications.dispatchAlert('docker.plumbing_update_available', proxyUpdateNotice(fresh)).catch(() => undefined);
    }
    await this.settings.set(NOTIFIED_KEY, remember).catch((e) => this.warn(`Could not save proxy notices: ${errMsg(e)}`));
  }

  private async sweepCanaries(instanceId: string, api: DockerApi, containers: DockerContainer[]): Promise<void> {
    if (this.active.has(instanceId)) return;
    for (const c of containers) {
      if (!c.Labels?.[CANARY_LABEL]) continue;
      const started = Date.parse(c.Labels['io.cerebro.canary-started'] ?? '') || (c.Created ?? 0) * 1000;
      if (Date.now() - started < STALE_CANARY_MS) continue;
      await api.removeContainer(c.Id)
        .then(() => this.logging.info('plumbing', `Removed leftover test proxy ${candidateOf(c).name}.`))
        .catch((e) => this.warn(`Could not remove leftover test proxy ${candidateOf(c).name}: ${errMsg(e)}`));
    }
  }

  /**
   * A row still 'running' at boot was cut off by a restart. If the host still
   * answers on its normal port, just remove the test proxy. If it only answers on
   * the canary port, the swap was interrupted: start the proxy again (or put the
   * renamed-aside old one back), through the canary.
   */
  async recoverInterrupted(): Promise<void> {
    const rows = await this.prisma.plumbingUpdate.findMany({ where: { status: 'running' } });
    for (const row of rows) {
      if (this.active.get(row.instanceId) === row.id) continue;
      let note = 'Cerebro restarted while this was running.';
      try {
        const a = await this.access(row.instanceId);
        const primaryUp = (await a.primary.probeStatus('GET', '/_ping', undefined, 5000)) === 200;
        if (primaryUp) {
          await this.sweepCanaries(row.instanceId, a.primary, (await a.primary.listContainers(true)).map((c) =>
            c.Labels?.[CANARY_LABEL] ? { ...c, Labels: { ...c.Labels, 'io.cerebro.canary-started': '1970-01-01T00:00:00Z' } } : c));
          note += ' The proxy answers; the test proxy was removed.';
        } else if (a.canary && (await a.canary.probeStatus('GET', '/_ping', undefined, 5000)) === 200) {
          note += ` The proxy did not answer, so Cerebro ${await restartProxyVia(a.canary, row.containerName)} through the test proxy.`;
          // Once the real proxy answers again, the test proxy goes.
          for (let i = 0; i < 10 && (await a.primary.probeStatus('GET', '/_ping', undefined, 3000)) !== 200; i++) await new Promise((r) => setTimeout(r, 1500));
          if ((await a.primary.probeStatus('GET', '/_ping', undefined, 3000)) === 200) {
            const all = await a.primary.listContainers(true);
            for (const c of all.filter((x) => x.Labels?.[CANARY_LABEL])) await a.primary.removeContainer(c.Id).catch(() => undefined);
            note += ' It answers again and the test proxy was removed.';
          } else {
            note += ` It still doesn't answer; the test proxy on port ${canaryPort()} stays as the way into this host.`;
          }
        } else {
          note += ' Neither the proxy nor the test proxy answers.';
          note += ' ' + await this.autoRescue(row.instanceId, row.containerName, Number(a.endpointPort) || 0, undefined, row.id);
        }
      } catch (err) {
        note += ` Recovery check failed: ${errMsg(err)}`;
      }
      await this.prisma.plumbingUpdate.update({ where: { id: row.id }, data: { status: 'interrupted', message: note, finishedAt: new Date() } });
      this.warn(`[${row.hostName}] ${note}`);
    }
  }

  // ── Proxy rescue (through the health agent) ─────────────────────

  private async matchAgents(): Promise<MatchAgent[]> {
    const rows = await this.prisma.agent.findMany({
      select: { id: true, name: true, hostname: true, localIp: true, status: true, agentVersion: true, mode: true, health: { select: { inventory: true } } },
    });
    return rows.map((r) => {
      const inv = (r.health?.inventory ?? null) as { hostname?: unknown; ips?: unknown } | null;
      return {
        id: r.id,
        name: r.name,
        hostname: r.hostname,
        localIp: r.localIp,
        ips: Array.isArray(inv?.ips) ? inv!.ips.filter((x): x is string => typeof x === 'string') : [],
        invHostname: typeof inv?.hostname === 'string' ? inv.hostname : null,
        status: r.status,
        mode: r.mode,
        online: this.agents.isOnline(r.id),
        agentVersion: r.agentVersion,
      } as MatchAgent & { agentVersion: string | null };
    });
  }

  private async resolveHost(host: string | null): Promise<string[]> {
    if (!host || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return [];
    const res = await Promise.race([
      lookup(host, { all: true, family: 4 }).then((r) => r.map((x) => x.address)).catch(() => [] as string[]),
      new Promise<string[]>((r) => setTimeout(() => r([]), 3000)),
    ]);
    return res;
  }

  private async findRescueAgent(endpoint: string, agentList: MatchAgent[], chosenId?: string | null): Promise<MatchResult> {
    const host = endpointHost(endpoint);
    return matchAgent(host, await this.resolveHost(host), agentList, chosenId);
  }

  private async rescueInfo(instanceId: string, endpoint: string, agentList: MatchAgent[], chosenId: string | undefined, proxyName: string | null): Promise<PlumbingRescueInfo> {
    const m = await this.findRescueAgent(endpoint, agentList, chosenId);
    const agent = m.agent as (MatchAgent & { agentVersion?: string | null }) | null;
    return {
      agentId: agent?.id ?? null,
      agentName: agent?.name ?? null,
      agentOnline: !!agent?.online,
      agentVersion: agent?.agentVersion ?? null,
      agentSupports: versionAtLeast(agent?.agentVersion, RESCUE_MIN_AGENT),
      match: m.match,
      ambiguous: m.ambiguous.map((x) => ({ id: x.id, name: x.name })),
      agentKind: agent ? (agent.mode === 'waypoint' ? 'waypoint' : 'agent') : null,
      proxyName,
      port: Number(connectorEndpointPort(endpoint)) || null,
    };
  }

  private async rememberProxy(instanceId: string, name: string, endpointPort: string | number | null): Promise<void> {
    const port = Number(endpointPort) || 0;
    if (!port) return;
    const known = ((await this.settings.get<Record<string, { name: string; port: number }>>(KNOWN_PROXIES_KEY, {})) ?? {});
    if (known[instanceId]?.name === name && known[instanceId]?.port === port) return;
    await this.settings.set(KNOWN_PROXIES_KEY, { ...known, [instanceId]: { name, port } }).catch(() => undefined);
  }

  /** Pick (or clear, with null) the agent that rescues this host's proxy. */
  async setRescueAgent(instanceId: string, agentId: string | null): Promise<{ agentId: string | null }> {
    await this.assertDocker(instanceId);
    const chosen = { ...(((await this.settings.get<Record<string, string>>(RESCUE_AGENTS_KEY, {})) ?? {})) };
    if (agentId) {
      const exists = await this.prisma.agent.findUnique({ where: { id: agentId }, select: { id: true } });
      if (!exists) throw new NotFoundException('No such agent.');
      chosen[instanceId] = agentId;
    } else {
      delete chosen[instanceId];
    }
    await this.settings.set(RESCUE_AGENTS_KEY, chosen);
    return { agentId };
  }

  /** What a rescue of this host would use: the agent, the proxy container name and the port. */
  private async rescuePlan(instanceId: string) {
    const inst = await this.instances.get(instanceId);
    if (inst.connectorId !== DOCKER) throw new BadRequestException('Not a Docker connector.');
    const ctx = await this.instances.contextFor(inst);
    const endpoint = str(ctx.config.endpoint);
    const port = Number(connectorEndpointPort(endpoint)) || null;
    const chosen = ((await this.settings.get<Record<string, string>>(RESCUE_AGENTS_KEY, {})) ?? {});
    const known = ((await this.settings.get<Record<string, { name: string; port: number }>>(KNOWN_PROXIES_KEY, {})) ?? {});
    const last = await this.prisma.plumbingUpdate.findFirst({ where: { instanceId }, orderBy: { startedAt: 'desc' }, select: { containerName: true } });
    const proxyName = known[instanceId]?.name ?? last?.containerName ?? null;
    const m = await this.findRescueAgent(endpoint, await this.matchAgents(), chosen[instanceId]);
    return { inst, endpoint, port, proxyName, agent: m.agent as (MatchAgent & { agentVersion?: string | null }) | null, ambiguous: m.ambiguous };
  }

  /** Why a rescue can't be sent right now, or null. */
  private rescueBlocker(plan: Awaited<ReturnType<PlumbingService['rescuePlan']>>): string | null {
    if (!plan.port) return 'This host is not reached through a socket proxy, so there is nothing to rescue.';
    if (!plan.proxyName) return 'Cerebro has never seen the proxy container on this host, so it does not know which one to bring back.';
    if (!plan.agent) {
      return plan.ambiguous.length
        ? `Several health agents could be on this machine (${plan.ambiguous.map((x) => x.name).join(', ')}). Pick one under Cerebro plumbing → Rescue agent.`
        : 'No health agent was found on this machine. Install the Cerebro agent there (Health → Add machine), or pick one under Cerebro plumbing → Rescue agent.';
    }
    if (!plan.agent.online) return `The health agent ${plan.agent.name} on this machine is offline.`;
    if (!versionAtLeast(plan.agent.agentVersion, RESCUE_MIN_AGENT)) return `The health agent ${plan.agent.name} runs ${plan.agent.agentVersion ?? 'an old version'}; proxy rescue needs ${RESCUE_MIN_AGENT} or newer. It updates itself shortly after Cerebro is redeployed.`;
    return null;
  }

  /**
   * Send the rescue and record it as its own run. Returns a sentence for logs/notes.
   * After the agent acts, Cerebro checks it can reach the host again and removes any test proxy.
   */
  private async runRescue(instanceId: string, plan: Awaited<ReturnType<PlumbingService['rescuePlan']>>, actor: string | undefined, say: (line: string) => void, cause?: string): Promise<{ ok: boolean; message: string; runId: string }> {
    const row = await this.prisma.plumbingUpdate.create({
      data: { instanceId, hostName: plan.inst.name, containerName: plan.proxyName ?? '', imageRef: '', kind: 'rescue', status: 'running', actor: actor ?? null },
    });
    const log: string[] = [];
    const note = (line: string) => { log.push(line); say(line); };
    let ok = false;
    let message: string;
    try {
      const blocker = this.rescueBlocker(plan);
      if (blocker) throw new Error(blocker);
      note(`Asking the health agent ${plan.agent!.name} to bring back ${plan.proxyName} (port ${plan.port})${cause ? ` after ${cause}` : ''}.`);
      const r = await this.agents.sendProxyRescue(plan.agent!.id, { runId: row.id, container: plan.proxyName!, port: plan.port! });
      note(`Agent: ${r.message}`);
      if (!r.ok) throw new Error(r.message);
      // Can Cerebro reach the host again?
      const a = await this.access(instanceId);
      let up = false;
      for (let i = 0; i < 10 && !(up = (await a.primary.probeStatus('GET', '/_ping', undefined, 3000)) === 200); i++) await new Promise((res) => setTimeout(res, 1500));
      if (up) {
        const all = await a.primary.listContainers(true).catch(() => [] as DockerContainer[]);
        for (const c of all.filter((x) => x.Labels?.[CANARY_LABEL])) await a.primary.removeContainer(c.Id).catch(() => undefined);
        ok = true;
        message = `The agent on ${plan.inst.name} ${r.action === 'restored-previous' ? 'put the previous proxy back' : r.action === 'started' ? 'started the proxy' : 'restarted the proxy'}, and Cerebro reaches the host again.`;
      } else {
        message = `The agent on ${plan.inst.name} acted (${r.message}), but Cerebro still can't reach the host on port ${plan.port}. Check the proxy on the host: docker logs ${plan.proxyName}`;
      }
      note(message);
    } catch (err) {
      message = `Proxy rescue on ${plan.inst.name} didn't work: ${errMsg(err)}`;
      note(message);
    }
    await this.prisma.plumbingUpdate.update({
      where: { id: row.id },
      data: { status: ok ? 'rescued' : 'failed', message, log: log as Prisma.InputJsonValue, finishedAt: new Date() },
    }).catch((e) => this.warn(`Could not save the rescue result: ${errMsg(e)}`));
    await this.notifications.dispatchAlert('docker.plumbing_update_failed', {
      title: ok ? `Socket proxy rescued on ${plan.inst.name}` : `Cerebro can't reach ${plan.inst.name}`,
      body: ok ? message : `${message} Recover on the host: docker start ${plan.proxyName ?? '<proxy>'}`,
      dedupeKey: `plumbing-rescue:${row.id}`,
    }).catch(() => undefined);
    return { ok, message, runId: row.id };
  }

  /** Rescue from inside another run (a failed update, or recovery at boot). Returns a sentence for that run's note. */
  private async autoRescue(instanceId: string, containerName: string, port: number, actor: string | undefined, causeRunId: string): Promise<string> {
    try {
      const plan = await this.rescuePlan(instanceId);
      if (!plan.proxyName) plan.proxyName = containerName;
      if (!plan.port && port) plan.port = port;
      const r = await this.runRescue(instanceId, plan, actor, () => undefined, `run ${causeRunId.slice(-6)} left the host unreachable`);
      return r.message;
    } catch (err) {
      return `Proxy rescue couldn't start: ${errMsg(err)} Start it on the host: docker start ${containerName}`;
    }
  }

  /** Person-triggered rescue, as a background job like check/update. */
  async rescue(instanceId: string, actor?: string): Promise<{ jobId: string }> {
    if (this.active.has(instanceId)) throw new ConflictException('A check, update or rescue of this host\'s proxy is already running.');
    const plan = await this.rescuePlan(instanceId);
    const blocker = this.rescueBlocker(plan);
    if (blocker) throw new BadRequestException(blocker);
    this.active.set(instanceId, 'rescue');
    const jobId = this.jobs.start(instanceId, `Rescue ${plan.proxyName} via agent ${plan.agent!.name}`, async (onProgress) => {
      try {
        const r = await this.runRescue(instanceId, plan, actor, onProgress);
        return { ok: r.ok, message: r.message };
      } finally {
        this.active.delete(instanceId);
      }
    });
    return { jobId };
  }

  /** For the API's 404s. */
  async assertDocker(instanceId: string) {
    const inst = await this.instances.get(instanceId);
    if (inst.connectorId !== DOCKER) throw new BadRequestException('Not a Docker connector.');
  }
}

/**
 * Bring a proxy back through the canary after an interrupted swap. Prefers the
 * previous, known-good container when the recreate had renamed it aside; otherwise
 * starts whatever holds the proxy's name. Returns what it did.
 */
async function restartProxyVia(api: DockerApi, name: string): Promise<string> {
  const all = await api.listContainers(true);
  const nameOf = (c: DockerContainer) => (c.Names?.[0] ?? '').replace(/^\//, '');
  const current = all.find((c) => nameOf(c) === name);
  const aside = all.find((c) => nameOf(c).startsWith(`${name}-cerebro-old-`));
  if (aside) {
    if (current && current.State !== 'running') await api.removeContainer(current.Id);
    if (!current || current.State !== 'running') {
      await api.renameContainer(aside.Id, name);
      if (aside.State !== 'running') await api.startContainer(aside.Id);
      return `restored the previous ${name}`;
    }
  }
  if (!current) return `found no ${name} container to start`;
  if (current.State !== 'running') await api.startContainer(current.Id);
  return `started ${name}`;
}

function toRun(r: PlumbingUpdate, withLog = false): PlumbingRun {
  return {
    id: r.id,
    instanceId: r.instanceId,
    hostName: r.hostName,
    containerName: r.containerName,
    kind: r.kind === 'update' || r.kind === 'rescue' ? r.kind : 'check',
    status: r.status,
    verdict: (r.verdict as PlumbingVerdict | null) ?? null,
    reasons: Array.isArray(r.reasons) ? (r.reasons as string[]) : [],
    message: r.message,
    oldVersion: r.oldVersion,
    newVersion: r.newVersion,
    fromImageId: r.fromImageId,
    toImageId: r.toImageId,
    jobId: r.jobId,
    actor: r.actor,
    startedAt: r.startedAt.toISOString(),
    finishedAt: r.finishedAt?.toISOString() ?? null,
    ...(withLog && Array.isArray(r.log) ? { log: r.log as string[] } : {}),
  };
}
