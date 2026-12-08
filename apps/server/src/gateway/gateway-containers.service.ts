import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomBytes } from 'crypto';
import {
  GATEWAY_CONTAINER_RUNTIMES,
  type GatewayContainerInput,
  type GatewayContainerLogs,
  type GatewayContainerRuntime,
  type GatewayDockerHost,
  type GatewayTargetView,
  type McpServerInput,
} from '@cerebro/shared';
import { PrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import { ConnectorInstanceService } from '../connectors/connector-instance.service';
import { DockerStackService } from '../connectors/docker/docker-stack.service';
import { runSsh, shellQuote } from '../connectors/docker/docker-ssh';
import { dockerTargetFrom, type DockerTarget } from '../app-replicator/docker-target';
import { slug, toDotenv } from '../app-replicator/deploy-target';
import { PortAllocatorService } from '../app-replicator/port-allocator.service';
import { McpServersService, containerSpec, type StoredContainerSpec } from '../assistant/mcp-servers.service';

type ActorCtx = { actorId?: string; actorEmail?: string };

/** The port supergateway listens on inside the container. */
const BRIDGE_PORT = 8000;
/** Host ports for bridges are picked from here up, away from the usual app ports. */
const HOST_PORT_FLOOR = 18100;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** How long to wait for a new bridge to answer before calling the deploy failed. */
const READY_TIMEOUT_MS = 120_000;

/** The bridge image for a runtime: supergateway, with npx (node), uvx (python) or deno inside. */
export function bridgeImage(runtime: GatewayContainerRuntime): string {
  const image = (process.env.GATEWAY_BRIDGE_IMAGE || 'supercorp/supergateway').trim();
  const version = (process.env.GATEWAY_BRIDGE_VERSION || '4.4.0').trim();
  const suffix = runtime === 'python' ? '-uvx' : runtime === 'deno' ? '-deno' : '';
  return `${image}:${version}${suffix}`;
}

/**
 * The compose file for one container target, as JSON (which compose reads as YAML). The stdio
 * server runs under supergateway, which serves it as stateless Streamable HTTP and refuses any
 * request without the key. No host mounts, a memory and process cap, no privilege escalation.
 * `$` in the command is doubled so compose doesn't read it as a variable; env values come from
 * the `.env` beside it.
 */
export function renderBridgeCompose(targetId: string, spec: StoredContainerSpec, hostPort: number): string {
  const environment: Record<string, string> = { SUPERGATEWAY_API_KEY: '${SUPERGATEWAY_API_KEY}' };
  for (const name of [...Object.keys(spec.env ?? {}), ...(spec.secretEnv ?? [])]) environment[name] = `\${${name}}`;
  const service = {
    image: spec.image,
    container_name: spec.project,
    command: [
      '--stdio', spec.command.replace(/\$/g, '$$$$'),
      '--outputTransport', 'streamableHttp',
      '--port', String(BRIDGE_PORT),
      '--healthEndpoint', '/healthz',
      '--logLevel', 'info',
    ],
    environment,
    ports: [`${hostPort}:${BRIDGE_PORT}`],
    mem_limit: `${spec.memoryMb}m`,
    pids_limit: 512,
    security_opt: ['no-new-privileges:true'],
    restart: 'unless-stopped',
    labels: { 'cerebro.gateway.target': targetId },
  };
  return JSON.stringify({ name: spec.project, services: { mcp: service } }, null, 2) + '\n';
}

const envKey = (id: string, name: string) => `mcp.${id}.env.${name}`;
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Container targets (docs/mcp-gateway.md, PR 5b): a stdio MCP server that Cerebro runs in a
 * supergateway bridge container on a Docker host, over the same SSH path as App Replicator and
 * Docker stacks (the container is a managed stack on that host). Once the bridge answers, the
 * target is an HTTP target at http://<host>:<port>/mcp with a key only Cerebro holds, so health
 * checks, tool pinning and endpoints treat it like any other.
 */
@Injectable()
export class GatewayContainersService {
  private readonly logger = new Logger(GatewayContainersService.name);
  /** Targets with a deploy running, so two never overlap. */
  private readonly busy = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly targets: McpServersService,
    private readonly settings: SettingsService,
    private readonly instances: ConnectorInstanceService,
    private readonly stacks: DockerStackService,
    private readonly ports: PortAllocatorService,
  ) {}

  /** Docker connectors a container target can run on. */
  async dockerHosts(): Promise<GatewayDockerHost[]> {
    const rows = await this.prisma.connectorInstance.findMany({ where: { connectorId: 'docker' }, orderBy: { name: 'asc' } });
    const out: GatewayDockerHost[] = [];
    for (const r of rows) {
      try {
        const t = dockerTargetFrom(await this.instances.contextFor(r));
        out.push({ id: r.id, name: r.name, host: t.hostIp, deployable: t.deployable });
      } catch {
        out.push({ id: r.id, name: r.name, host: '', deployable: false });
      }
    }
    return out;
  }

  /** Add a container target and start it in the background; the view shows progress. */
  async create(input: McpServerInput, actor: ActorCtx): Promise<GatewayTargetView> {
    const c = input.container;
    if (!c) throw new BadRequestException('Say what to run: a Docker host and a command.');
    const valid = this.validate(c, null);
    await this.hostFor(valid.dockerInstanceId);
    const name = String(input.name ?? '').trim();
    const base = slug(name).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24).replace(/-+$/, '') || 'server';
    const project = `cerebro-mcp-${base}-${randomBytes(2).toString('hex')}`;
    const spec: StoredContainerSpec = {
      dockerInstanceId: valid.dockerInstanceId,
      project,
      runtime: valid.runtime,
      image: bridgeImage(valid.runtime),
      command: valid.command,
      env: valid.env,
      secretEnv: Object.keys(valid.secrets),
      memoryMb: valid.memoryMb,
      host: null,
      hostPort: null,
      state: 'deploying',
      phase: 'Queued…',
      error: null,
      deployedAt: null,
    };
    const row = await this.targets.createContainerTarget(input, spec, randomBytes(32).toString('base64url'), actor);
    for (const [k, v] of Object.entries(valid.secrets)) if (v != null) await this.settings.setSecret(envKey(row.id, k), v, actor);
    this.start(row.id, { pull: false });
    return this.targets.getTarget(row.id);
  }

  /**
   * Change what a container target runs. Name, description, enabled and check interval go
   * through the target service; a changed command, runtime, env or host redeploys.
   */
  async update(id: string, input: Partial<McpServerInput>, actor: ActorCtx): Promise<GatewayTargetView> {
    const row = await this.targets.get(id);
    const before = containerSpec(row);
    if (!before) throw new BadRequestException('This target is not a container target.');
    const { container, ...rest } = input;
    if (Object.keys(rest).length) await this.targets.update(id, rest, undefined, actor);
    if (!container) return this.targets.getTarget(id);
    if (this.busy.has(id)) throw new BadRequestException('A deploy of this target is already running.');
    const valid = this.validate(container, before);
    await this.hostFor(valid.dockerInstanceId);
    const moving = valid.dockerInstanceId !== before.dockerInstanceId;
    if (moving) await this.teardownStack(before);
    const keep = Object.entries(valid.secrets).filter(([, v]) => v == null).map(([k]) => k);
    for (const [k, v] of Object.entries(valid.secrets)) if (v != null) await this.settings.setSecret(envKey(id, k), v, actor);
    for (const k of before.secretEnv ?? []) {
      if (!(k in valid.secrets) && (await this.settings.hasSecret(envKey(id, k)))) await this.settings.deleteSecret(envKey(id, k), actor);
    }
    for (const k of keep) {
      if (!(await this.settings.hasSecret(envKey(id, k)))) throw new BadRequestException(`Give the secret ${k} a value.`);
    }
    const spec: StoredContainerSpec = {
      ...before,
      dockerInstanceId: valid.dockerInstanceId,
      runtime: valid.runtime,
      image: bridgeImage(valid.runtime),
      command: valid.command,
      env: valid.env,
      secretEnv: Object.keys(valid.secrets),
      memoryMb: valid.memoryMb,
      ...(moving ? { host: null, hostPort: null } : {}),
      state: 'deploying',
      phase: 'Queued…',
      error: null,
    };
    await this.targets.setContainerSpec(id, spec);
    this.start(id, { pull: false });
    return this.targets.getTarget(id);
  }

  /** Redeploy as it is; `pull` fetches a newer bridge image first. */
  async redeploy(id: string, opts: { pull?: boolean } = {}): Promise<GatewayTargetView> {
    const row = await this.targets.get(id);
    const spec = containerSpec(row);
    if (!spec) throw new BadRequestException('This target is not a container target.');
    if (this.busy.has(id)) throw new BadRequestException('A deploy of this target is already running.');
    await this.targets.setContainerSpec(id, { ...spec, image: bridgeImage(spec.runtime), state: 'deploying', phase: 'Queued…', error: null });
    this.start(id, { pull: !!opts.pull });
    return this.targets.getTarget(id);
  }

  /** The bridge container's recent output (supergateway and the server's stderr). */
  async logs(id: string): Promise<GatewayContainerLogs> {
    const spec = containerSpec(await this.targets.get(id));
    if (!spec) throw new NotFoundException('This target is not a container target.');
    const host = await this.hostFor(spec.dockerInstanceId);
    const res = await runSsh(this.stacks.withHostPin(host).ssh, `docker logs --tail 300 ${shellQuote(spec.project)} 2>&1`);
    const lines = (res.stdout || res.stderr || '').slice(-60_000);
    return { lines: res.code === 0 ? lines : `Could not read the logs: ${lines.trim() || `exit ${res.code}`}`, at: new Date().toISOString() };
  }

  /** Stop and remove the container, its files on the host and its secrets; then the target. */
  async remove(id: string, actor: ActorCtx): Promise<{ problems: string[] }> {
    const row = await this.targets.get(id);
    const spec = containerSpec(row);
    if (!spec) throw new BadRequestException('This target is not a container target.');
    if (this.busy.has(id)) throw new BadRequestException('Wait for the deploy to finish before deleting this target.');
    await this.targets.setContainerSpec(id, { ...spec, state: 'removing', phase: 'Removing the container…' });
    const problems = await this.teardownStack(spec);
    for (const k of spec.secretEnv ?? []) {
      if (await this.settings.hasSecret(envKey(id, k))) await this.settings.deleteSecret(envKey(id, k), actor);
    }
    await this.targets.remove(id, actor);
    return { problems };
  }

  // ── internals ──────────────────────────────────────────────────

  private start(id: string, opts: { pull: boolean }) {
    this.busy.add(id);
    void this.deploy(id, opts)
      .catch((err) => this.logger.warn(`Deploy of container target ${id} failed: ${errorText(err)}`))
      .finally(() => this.busy.delete(id));
  }

  private async deploy(id: string, opts: { pull: boolean }): Promise<void> {
    let spec = containerSpec(await this.targets.get(id));
    if (!spec) return;
    const save = async (patch: Partial<StoredContainerSpec>, url?: string) => {
      spec = { ...spec!, ...patch };
      await this.targets.setContainerSpec(id, spec, url);
    };
    try {
      const docker = await this.hostFor(spec.dockerInstanceId);
      const host = { ...this.stacks.withHostPin(docker), hostIp: docker.hostIp };
      let hostPort = spec.hostPort;
      if (!hostPort) {
        await save({ phase: 'Finding a free port…' });
        const used = new Set(await this.ports.usedPorts(host.ssh));
        hostPort = this.ports.suggest(HOST_PORT_FLOOR, used, new Set());
      }
      const env = new Map<string, string>();
      const key = await this.settings.getSecret(`mcp.${id}.credential`);
      if (!key) throw new Error('The bridge key is missing from the vault.');
      env.set('SUPERGATEWAY_API_KEY', key);
      for (const [k, v] of Object.entries(spec.env ?? {})) env.set(k, v);
      for (const k of spec.secretEnv ?? []) env.set(k, (await this.settings.getSecret(envKey(id, k))) ?? '');
      await save({ hostPort, host: host.hostIp, phase: 'Writing the compose file…' });
      const res = await this.stacks.deploy(
        host, spec.dockerInstanceId, spec.project, renderBridgeCompose(id, spec, hostPort), toDotenv(env),
        { pull: opts.pull, forceRecreate: true, removeOrphans: true }, undefined,
        (phase) => void save({ phase }).catch(() => undefined),
      );
      if (!res.ok) throw new Error(res.message);
      const url = `http://${host.hostIp.includes(':') ? `[${host.hostIp}]` : host.hostIp}:${hostPort}/mcp`;
      await save({ phase: 'Waiting for the server to answer…' }, url);
      await this.waitReady(url.replace(/\/mcp$/, '/healthz'));
      await save({ state: 'running', phase: 'Listing its tools…', error: null, deployedAt: new Date().toISOString() });
      // First check: lists its tools (pending review) and records health.
      await this.targets.refresh(id).catch(() => undefined);
      await save({ phase: null });
    } catch (err) {
      const msg = errorText(err).slice(0, 2000);
      await save({ state: 'failed', phase: null, error: msg }).catch(() => undefined);
      await this.targets.refresh(id).catch(() => undefined); // records "did not start" without counting a failure
    }
  }

  /** Wait for supergateway's health endpoint (it answers once it listens). */
  private async waitReady(url: string): Promise<void> {
    const until = Date.now() + READY_TIMEOUT_MS;
    let last = '';
    while (Date.now() < until) {
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
        if (r.ok) return;
        last = `HTTP ${r.status}`;
      } catch (e) {
        last = errorText(e);
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error(`The container started but its bridge did not answer at ${url} within ${READY_TIMEOUT_MS / 1000} s (${last}). Check its logs, and that Cerebro can reach that port on the host.`);
  }

  private async teardownStack(spec: StoredContainerSpec): Promise<string[]> {
    const problems: string[] = [];
    try {
      const host = await this.hostFor(spec.dockerInstanceId);
      const down = await this.stacks.down(host, spec.dockerInstanceId, spec.project);
      if (!down.ok && !/no such file|not found|no configuration file/i.test(down.message)) problems.push(down.message);
      await this.stacks.purgeDir(host, spec.project);
    } catch (err) {
      problems.push(errorText(err));
    }
    await this.stacks.remove(spec.dockerInstanceId, spec.project).catch(() => undefined);
    return problems;
  }

  private async hostFor(instanceId: string): Promise<DockerTarget> {
    const instance = await this.instances.get(instanceId).catch(() => null);
    if (!instance || instance.connectorId !== 'docker') throw new BadRequestException('Pick a Docker host from your Docker connectors.');
    const target = dockerTargetFrom(await this.instances.contextFor(instance));
    if (!target.deployable) throw new BadRequestException(`"${instance.name}" has no SSH set. Container targets deploy over SSH, like App Replicator: set the SSH host and credentials on that Docker connector.`);
    return target;
  }

  private validate(c: GatewayContainerInput, before: StoredContainerSpec | null) {
    const dockerInstanceId = String(c.dockerInstanceId ?? before?.dockerInstanceId ?? '').trim();
    if (!dockerInstanceId) throw new BadRequestException('Pick the Docker host to run it on.');
    const runtime = (c.runtime ?? before?.runtime ?? 'node') as GatewayContainerRuntime;
    if (!GATEWAY_CONTAINER_RUNTIMES.includes(runtime)) throw new BadRequestException(`Unknown runtime "${runtime}".`);
    const command = String(c.command ?? before?.command ?? '').trim();
    if (!command) throw new BadRequestException('Enter the command that starts the server, e.g. npx -y @modelcontextprotocol/server-everything.');
    if (command.length > 2000 || /[\r\n\0]/.test(command)) throw new BadRequestException('The command must be one line, up to 2000 characters.');
    const memoryMb = c.memoryMb == null ? before?.memoryMb ?? 512 : Number(c.memoryMb);
    if (!Number.isInteger(memoryMb) || memoryMb < 64 || memoryMb > 8192) throw new BadRequestException('Memory must be between 64 and 8192 MB.');
    const env: Record<string, string> = {};
    const secrets: Record<string, string | null> = {};
    const check = (name: string) => {
      if (!ENV_NAME.test(name)) throw new BadRequestException(`"${name}" is not a valid variable name.`);
      if (/^SUPERGATEWAY_/i.test(name)) throw new BadRequestException(`${name} is reserved for the bridge.`);
      if (name in env || name in secrets) throw new BadRequestException(`${name} is listed twice.`);
    };
    for (const [k, v] of Object.entries(c.env ?? before?.env ?? {})) {
      check(k);
      env[k] = String(v ?? '').slice(0, 4000);
    }
    const secretIn = c.secretEnv ?? Object.fromEntries((before?.secretEnv ?? []).map((k) => [k, null]));
    for (const [k, v] of Object.entries(secretIn)) {
      check(k);
      if (v == null && !before?.secretEnv?.includes(k)) throw new BadRequestException(`Give the secret ${k} a value.`);
      secrets[k] = v == null ? null : String(v).slice(0, 8000);
    }
    if (Object.keys(env).length + Object.keys(secrets).length > 50) throw new BadRequestException('Up to 50 environment variables.');
    return { dockerInstanceId, runtime, command, memoryMb, env, secrets };
  }
}
