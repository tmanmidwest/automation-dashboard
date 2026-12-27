import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { SecretsService, type ActorCtx } from '../secrets/secrets.service';
import { AuditService } from '../logging/audit.service';
import { LoggingService } from '../logging/logging.service';
import { ConnectorInstanceService } from '../connectors/connector-instance.service';
import { projectName, gitStackEnvPath } from '../connectors/docker/docker-stack.service';
import { dockerTargetFrom, type DockerTarget } from './docker-target';
import { dockerHostVerifier } from '../connectors/docker/docker-hostkey';
import { PortAllocatorService } from './port-allocator.service';
import { IngressService } from './ingress.service';
import { DockerDeployTarget } from './docker-deploy-target';
import { EcsDeployTarget } from './ecs-deploy-target';
import { ecsProfileFrom } from './ecs-target';
import { buildEnvMap, escapeEnvValue } from './deploy-target';
import { sanitizeMounts } from './compose-override';
import { parseDotenv } from './compose-introspect';
import { runSsh, shellQuote } from '../connectors/docker/docker-ssh';
import { bindSources, missingPathsCommand, parseMissingPaths } from './mount-preflight';
import { fleetStackFor, imageStatusFrom, pendingImages } from './fleet-images';
import { repoWebLinks } from './git-refs';
import { deleteHoldSeconds, deleteRequestOutcome, formatCountdown, heldMessage, isDue, secondsLeft } from './deletion-hold';
import type { DeployTarget, DestroyContext } from './deploy-target';
import type {
  DeployInput, RedeployInput, ReplicatorVariable, ReplicatorPort, ReplicatorDeployment, ReplicatorDeploymentStatus, DeployTargetInfo, PortSuggestion,
  ReplicatorIngress, ReplicatorIngressKind, TargetKind, EcsDeploymentRefs, ExtraEnvEntry, ReplicatorMount,
  DeploymentEnvView, DeploymentEnvEntry, DeploymentEnvOrigin, DeploymentEnvDrift, ReplicatorFixedPort, ReplicatorDeleteResult,
  DockerFleet,
} from '@cerebro/shared';
import { fixedPortKey, isMovableFixedPort } from '@cerebro/shared';
import type { ReplicatorApp as AppRow, ReplicatorDeployment as DeploymentRow, ReplicatorIngress as IngressRow } from '@prisma/client';

type FleetSnapshot = { data: DockerFleet; syncedAt: Date };

/** Every host port a port entry binds (a published range covers start..end). */
function spanOf(p: { hostPort: number; hostPortEnd?: number | null }): number[] {
  const out: number[] = [];
  for (let n = p.hostPort; n <= (p.hostPortEnd ?? p.hostPort); n++) out.push(n);
  return out;
}

/** The vault key holding one deployment's secret variable value. */
function secretKey(deploymentId: string, varName: string): string {
  return `deployment:${deploymentId}:${varName}`;
}

/** The vault key holding one secret of a removed deployment's restore snapshot. */
export function removedSecretKey(snapshotId: string, varName: string): string {
  return `removed-deployment:${snapshotId}:${varName}`;
}

/**
 * Validate the operator's env extras and split them into the non-secret map that
 * lives on the row and the secret values headed for the vault.
 *
 * Extras are free-form, so this is the edge that keeps them safe to write into a
 * `.env`: a shell-safe name, no duplicates, and no shadowing of a schema variable
 * — an extra named `APP_HOST_PORT` would silently fight the port allocator, so it
 * is rejected rather than merged.
 */
function splitExtras(
  entries: ExtraEnvEntry[] | undefined,
  variables: ReplicatorVariable[],
): { values: Record<string, string>; secrets: Record<string, string>; secretNames: string[] } {
  const values: Record<string, string> = {};
  const secrets: Record<string, string> = {};
  const secretNames: string[] = [];
  const schema = new Set(variables.map((v) => v.name));
  const seen = new Set<string>();

  for (const raw of entries ?? []) {
    const name = String(raw?.name ?? '').trim();
    if (!name) continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new BadRequestException(`"${name}" isn't a usable environment variable name — use letters, digits and underscores, starting with a letter or underscore.`);
    }
    if (schema.has(name)) {
      throw new BadRequestException(`${name} is already one of this app's variables — set it in the form above instead of adding it here.`);
    }
    if (seen.has(name)) throw new BadRequestException(`${name} is listed twice in the extra variables.`);
    seen.add(name);

    const value = raw.value == null ? '' : String(raw.value);
    if (raw.secret) {
      secretNames.push(name);
      // A blank secret means "keep what's stored" — the caller decides whether
      // that's legal (it isn't on a first deploy).
      if (value !== '') secrets[name] = value;
    } else if (value !== '') {
      values[name] = value;
    }
  }
  return { values, secrets, secretNames };
}

/**
 * The real compose service names an app exposes, gathered from everywhere Cerebro
 * records them (schema variables, fixed ports, resolved ports). A mount must
 * attach to one of these so the generated override never invents a phantom,
 * image-less service. Empty when detection found none — then any service is
 * allowed (see `sanitizeMounts`).
 */
function knownServicesOf(
  variables: ReplicatorVariable[],
  fixedPorts: ReplicatorFixedPort[],
  portList: ReplicatorPort[] = [],
): Set<string> {
  const s = new Set<string>();
  for (const v of variables) if (v.service) s.add(v.service);
  for (const p of fixedPorts) if (p.service) s.add(p.service);
  for (const p of portList) if (p.service) s.add(p.service);
  return s;
}

/**
 * Deploys, redeploys, and tears down App Replicator instances. The low-level
 * clone + `docker compose up` is the Docker connector's DockerStackService
 * (deployGit), so each deployment is also a managed stack (redeploy/rollback via
 * the connector). This service adds the catalog glue: compose-variable → env
 * assembly, per-instance isolation, vault-backed secrets with teardown cleanup,
 * and host port preflight. See docs/app-replicator.md.
 */
@Injectable()
export class DeploymentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly instances: ConnectorInstanceService,
    private readonly secrets: SecretsService,
    private readonly audit: AuditService,
    private readonly ports: PortAllocatorService,
    private readonly ingress: IngressService,
    private readonly logging: LoggingService,
    private readonly docker: DockerDeployTarget,
    private readonly ecs: EcsDeployTarget,
  ) {}

  /** Resolve the backend implementation for a target kind. */
  private targetImpl(kind: TargetKind): DeployTarget {
    if (kind === 'docker') return this.docker;
    if (kind === 'ecs') return this.ecs;
    throw new BadRequestException(`Deploy target "${kind}" is not available.`);
  }

  /** Fast preflight for an ECS target: the AWS connector must exist with a profile. */
  private async ecsPreflight(instanceId: string): Promise<void> {
    const instance = await this.instances.get(instanceId).catch(() => null);
    if (!instance) throw new BadRequestException('The selected AWS connector no longer exists.');
    if (instance.connectorId !== 'aws') throw new BadRequestException('The selected target is not an AWS connector.');
    const ctx = await this.instances.contextFor(instance);
    const profile = ecsProfileFrom(ctx);
    if (!profile) throw new BadRequestException('That AWS connector has no complete ECS deployment profile — set the subnets and task execution role ARN on the connector.');
    if (!profile.builderInstanceId) throw new BadRequestException('That AWS connector’s ECS profile has no image builder — pick a Docker connector to build and push the image.');
  }

  /** Build the SSH deploy target for a Docker connector instance (throws if not deployable). */
  private async targetFor(dockerInstanceId: string): Promise<DockerTarget> {
    const instance = await this.instances.get(dockerInstanceId).catch(() => null);
    if (!instance) throw new BadRequestException('The selected Docker connector no longer exists.');
    if (instance.connectorId !== 'docker') throw new BadRequestException('The selected target is not a Docker connector.');
    const ctx = await this.instances.contextFor(instance);
    const target = dockerTargetFrom(ctx);
    if (!target.deployable) {
      throw new BadRequestException('That Docker connector has no SSH configured — App Replicator deploys over SSH. Set the SSH host + credentials on the connector.');
    }
    // TOFU-pin the host key on every SSH to this host — deploys and the read-only
    // port preflight alike — so no runSsh path to a deploy host skips verification.
    return {
      ...target,
      ssh: { ...target.ssh, verifyHostKey: dockerHostVerifier(this.prisma, target.ssh.host, target.ssh.port) },
    };
  }

  /** Used ports + per-variable free-port suggestions for the deploy wizard. */
  async targetInfo(dockerInstanceId: string, variables: ReplicatorVariable[]): Promise<DeployTargetInfo> {
    const target = await this.targetFor(dockerInstanceId);
    const used = new Set(await this.ports.usedPorts(target.ssh));
    const taken = new Set<number>();
    const suggestions: PortSuggestion[] = variables
      .filter((v) => v.role === 'host_port')
      .map((v) => {
        const cport = v.containerPort ?? Number(v.default) ?? 8080;
        return { variable: v.name, service: v.service ?? 'app', containerPort: cport, suggested: this.ports.suggest(cport, used, taken) };
      });
    return { hostIp: target.hostIp, usedPorts: [...used].sort((a, b) => a - b), suggestions };
  }

  // ── Deploy ────────────────────────────────────────────────────────

  async deploy(appId: string, input: DeployInput, actor: ActorCtx): Promise<ReplicatorDeployment> {
    const app = await this.prisma.replicatorApp.findUnique({ where: { id: appId } });
    if (!app) throw new NotFoundException('App not found.');
    const variables = (app.variables as unknown as ReplicatorVariable[]) ?? [];
    const project = projectName(input.name);
    if (!project) throw new BadRequestException('A valid deployment name is required.');

    const targetKind: TargetKind = input.targetKind ?? 'docker';
    // A generated compose builds from an inline Dockerfile, which the ECS image
    // builder (a plain `docker build` of the repo) can't follow.
    if (app.usesGeneratedCompose && targetKind !== 'docker') {
      throw new BadRequestException('This app has no docker-compose.yml of its own, so it can only be deployed to a Docker host for now — commit a Dockerfile and compose file to deploy it to ECS.');
    }
    if (app.compose && targetKind !== 'docker') {
      throw new BadRequestException('Apps registered from a pasted compose deploy to Docker hosts only for now.');
    }

    // Name must be unique per target instance.
    const clash = await this.prisma.replicatorDeployment.findFirst({ where: { dockerInstanceId: input.dockerInstanceId, project } });
    if (clash) throw new BadRequestException(`A deployment named "${project}" already exists on that target.`);

    // Resolve ports; Docker preflights them against the host (ECS has no host ports).
    const fixedPorts = (app.fixedPorts as unknown as ReplicatorFixedPort[]) ?? [];
    const portList = this.resolvePorts(variables, fixedPorts, input.ports, input.values, targetKind === 'docker' ? input.fixedPortMoves : undefined);
    if (targetKind === 'docker') {
      const target = await this.targetFor(input.dockerInstanceId);
      await this.preflightProjectFree(target, input.dockerInstanceId, project);
      await this.preflightPorts(target, portList);
    } else {
      await this.ecsPreflight(input.dockerInstanceId);
    }

    // Validate required non-managed values are supplied (or have a repo default).
    const missing = variables
      .filter((v) => v.required && v.role !== 'host_port' && v.role !== 'image_tag' && v.role !== 'container_name')
      .filter((v) => {
        const provided = v.secret ? input.secrets[v.name] : input.values[v.name];
        return (provided == null || provided === '') && (v.default == null);
      })
      .map((v) => v.name);
    if (missing.length) throw new BadRequestException(`Missing required value(s): ${missing.join(', ')}.`);

    // Persist the row first so secret vault keys can be namespaced by its id.
    const nonSecretValues: Record<string, string> = {};
    for (const v of variables) {
      if ((v.role === 'plain' || v.role === 'host_ip') && input.values[v.name] != null && input.values[v.name] !== '') nonSecretValues[v.name] = String(input.values[v.name]);
    }
    const secretVars = variables.filter((v) => v.secret && input.secrets[v.name] != null && input.secrets[v.name] !== '').map((v) => v.name);

    // Operator-added env entries. On a first deploy there's nothing stored to keep,
    // so a secret extra must actually carry a value.
    const extras = splitExtras(input.extraEnv, variables);
    const blankExtraSecret = extras.secretNames.filter((n) => extras.secrets[n] == null);
    if (blankExtraSecret.length) {
      throw new BadRequestException(`Give the extra secret variable(s) a value: ${blankExtraSecret.join(', ')}.`);
    }

    // Operator-added volume mounts. A host bind only makes sense on a Docker host;
    // ECS/Fargate has no host filesystem, so reject them there rather than ignore.
    if (targetKind !== 'docker' && (input.mounts?.length ?? 0) > 0) {
      throw new BadRequestException('Volume mounts are only supported on Docker-host deployments, not ECS/Fargate.');
    }
    const mounts = targetKind === 'docker'
      ? sanitizeMounts(input.mounts, knownServicesOf(variables, fixedPorts, portList))
      : [];
    if (targetKind === 'docker') await this.preflightMounts(await this.targetFor(input.dockerInstanceId), mounts);

    const row = await this.prisma.replicatorDeployment.create({
      data: {
        appId: app.id,
        targetKind,
        dockerInstanceId: input.dockerInstanceId,
        name: input.name.trim(),
        project,
        values: nonSecretValues,
        secretVars,
        extraEnv: extras.values,
        extraSecretVars: extras.secretNames,
        extraMounts: mounts as unknown as object,
        ports: portList as unknown as object,
        status: 'pending',
        phase: 'Queued…',
      },
    });

    // Store secret values in the vault (encrypted), namespaced to this deployment.
    for (const name of secretVars) {
      await this.secrets.set(secretKey(row.id, name), String(input.secrets[name]), {
        label: `Replicator · ${project} · ${name}`,
      }, actor);
    }
    for (const name of extras.secretNames) {
      await this.secrets.set(secretKey(row.id, name), String(extras.secrets[name]), {
        label: `Replicator · ${project} · ${name}`,
      }, actor);
    }

    // Hand the slow clone/build/up to the background so the request returns now;
    // the row's status + phase reflect progress and the final outcome. All the
    // fast checks (name, ports, required values) already ran above and threw to
    // the caller, so only genuinely long work goes async.
    void this.runDeployment({
      deploymentId: row.id, app, variables, project, targetKind, targetInstanceId: input.dockerInstanceId,
      portList, values: nonSecretValues, secrets: input.secrets,
      extras: { ...extras.values, ...extras.secrets },
      mounts,
      forceRebuild: !!input.forceRebuild,
      taskCpu: input.taskCpu, taskMemory: input.taskMemory, actor, kind: 'deploy',
    });
    return this.map(row, app.name);
  }

  // ── Redeploy (pull latest / rebuild) ───────────────────────────────

  async redeploy(id: string, opts: RedeployInput, actor: ActorCtx): Promise<ReplicatorDeployment> {
    const { row, app } = await this.load(id);
    if (row.status === 'pending' || row.status === 'updating') {
      throw new BadRequestException('This deployment is already in progress.');
    }
    if (row.status === 'deleting') throw new BadRequestException(`"${row.project}" is being removed.`);
    if (row.deleteAt) throw new BadRequestException(heldMessage(row.project));
    const targetKind: TargetKind = (row.targetKind as TargetKind) ?? 'docker';
    // Fast check (Docker): the SSH target must still be reachable/deployable. ECS
    // has no port preflight, so its target resolution happens in the worker.
    const target = targetKind === 'docker' ? await this.targetFor(row.dockerInstanceId) : null;
    const variables = (app.variables as unknown as ReplicatorVariable[]) ?? [];
    let portList = (row.ports as unknown as ReplicatorPort[]) ?? [];
    let nonSecretValues = (row.values as unknown as Record<string, string>) ?? {};

    // Stored secrets and extras, revealed, so they flow into the env map (and
    // satisfy the required-value checks below).
    const stored = await this.resolveStored(row);
    const secrets = stored.secrets;
    let extras = stored.extras;
    let mounts = (row.extraMounts as unknown as ReplicatorMount[]) ?? [];

    // Edit mode: merge the supplied changes over the stored config, validate, and
    // persist BEFORE running — so a failed validation never mutates the deployment.
    if (opts.edit) {
      // Ports: keep each stored port unless the operator supplied a new one. Preflight
      // against the host, treating this deployment's OWN current ports as free.
      //
      // Values first — a host-network port's effective host port follows its env
      // var (e.g. PORT), so the merged values must be known before resolving ports.
      const mergedValues: Record<string, string> = { ...nonSecretValues };
      for (const v of variables) {
        if (v.role !== 'plain' && v.role !== 'host_ip') continue;
        const provided = opts.values?.[v.name];
        if (provided === undefined) continue;
        if (provided === '') delete mergedValues[v.name]; // cleared → fall back to repo default
        else mergedValues[v.name] = String(provided);
      }

      const chosenPorts: Record<string, number> = {};
      // Only adjustable, variable-backed published ports carry a chosen host port;
      // host-network ports track their env var and fixed literals can't move.
      for (const p of portList) if (p.variable && p.mode !== 'host_network' && p.adjustable !== false) chosenPorts[p.variable] = p.hostPort;
      for (const [name, val] of Object.entries(opts.ports ?? {})) if (val != null) chosenPorts[name] = Number(val);
      const fixedPorts = (app.fixedPorts as unknown as ReplicatorFixedPort[]) ?? [];
      // Hardcoded ports this deployment already moved stay moved unless edited.
      const moves: Record<string, number> = {};
      for (const p of portList) {
        if (p.composeHostPort != null) moves[fixedPortKey({ service: p.service, hostPort: p.composeHostPort, protocol: p.protocol })] = p.hostPort;
      }
      for (const [k, val] of Object.entries(opts.fixedPortMoves ?? {})) if (val != null) moves[k] = Number(val);
      const newPortList = this.resolvePorts(variables, fixedPorts, chosenPorts, mergedValues, targetKind === 'docker' ? moves : undefined);
      if (target) await this.preflightPorts(target, newPortList, new Set(portList.flatMap((p) => spanOf(p))));

      // Required-value validation, accounting for an already-stored secret.
      const missing = variables
        .filter((v) => v.required && v.role !== 'host_port' && v.role !== 'host_ip' && v.role !== 'image_tag' && v.role !== 'container_name')
        .filter((v) => {
          if (v.default != null) return false;
          if (v.secret) return !((opts.secrets?.[v.name] ?? '') !== '' || row.secretVars.includes(v.name));
          return (mergedValues[v.name] ?? '') === '';
        })
        .map((v) => v.name);
      if (missing.length) throw new BadRequestException(`Missing required value(s): ${missing.join(', ')}.`);

      // Rotate any supplied (non-blank) secrets; leave the rest as stored.
      const secretVarSet = new Set(row.secretVars);
      for (const v of variables.filter((x) => x.secret)) {
        const provided = opts.secrets?.[v.name];
        if (provided == null || provided === '') continue;
        await this.secrets.set(secretKey(row.id, v.name), String(provided), { label: `Replicator · ${row.project} · ${v.name}` }, actor);
        secrets[v.name] = String(provided);
        secretVarSet.add(v.name);
      }

      // Env extras replace rather than merge: the operator edits the whole list, so
      // an entry they deleted has to actually disappear (schema variables can fall
      // back to a repo default, extras have nothing to fall back to).
      const nextExtras = opts.extraEnv === undefined
        ? { values: (row.extraEnv as unknown as Record<string, string>) ?? {}, secrets: {}, secretNames: row.extraSecretVars ?? [] }
        : splitExtras(opts.extraEnv, variables);

      const resolvedExtras: Record<string, string> = { ...nextExtras.values };
      for (const name of nextExtras.secretNames) {
        const provided = nextExtras.secrets[name];
        if (provided != null) {
          await this.secrets.set(secretKey(row.id, name), provided, { label: `Replicator · ${row.project} · ${name}` }, actor);
          resolvedExtras[name] = provided;
          continue;
        }
        // Blank → keep the stored value, but only if there is one to keep.
        const stored = extras[name];
        if (stored == null) throw new BadRequestException(`Give the extra secret variable "${name}" a value.`);
        resolvedExtras[name] = stored;
      }

      // Drop the vault entries for extras the operator removed or un-flagged as
      // secret, so teardown isn't the only thing that cleans up after them.
      const keptSecrets = new Set(nextExtras.secretNames);
      for (const name of row.extraSecretVars ?? []) {
        if (!keptSecrets.has(name)) await this.secrets.remove(secretKey(row.id, name), actor).catch(() => {});
      }

      // Volume mounts replace the stored set (same as extras): the operator edits
      // the whole list, so an omitted mount is dropped. Leaving the field out of
      // the request keeps the stored mounts untouched.
      if (targetKind !== 'docker' && (opts.mounts?.length ?? 0) > 0) {
        throw new BadRequestException('Volume mounts are only supported on Docker-host deployments, not ECS/Fargate.');
      }
      const nextMounts = opts.mounts === undefined
        ? mounts
        : sanitizeMounts(opts.mounts, knownServicesOf(variables, fixedPorts, newPortList));

      if (target) await this.preflightMounts(target, nextMounts);

      portList = newPortList;
      nonSecretValues = mergedValues;
      extras = resolvedExtras;
      mounts = nextMounts;
      await this.prisma.replicatorDeployment.update({
        where: { id: row.id },
        data: {
          values: nonSecretValues,
          ports: portList as unknown as object,
          secretVars: [...secretVarSet],
          extraEnv: nextExtras.values,
          extraSecretVars: nextExtras.secretNames,
          extraMounts: nextMounts as unknown as object,
        },
      });
    }

    // Without edits the stored mounts are reused as-is; check they still exist too.
    if (target && !opts.edit) await this.preflightMounts(target, mounts);

    const updated = await this.prisma.replicatorDeployment.update({ where: { id: row.id }, data: { status: 'updating', phase: 'Queued…' } });
    void this.runDeployment({
      deploymentId: row.id, app, variables, project: row.project, targetKind, targetInstanceId: row.dockerInstanceId,
      portList, values: nonSecretValues, secrets, extras, mounts, forceRebuild: !!opts.forceRebuild,
      existingEcs: (row.ecs as unknown as EcsDeploymentRefs | null) ?? null, actor, kind: 'redeploy',
    });
    return this.map(updated, app.name);
  }

  /**
   * The background worker for a deploy/redeploy: runs the (long) clone/build/up,
   * streaming coarse **phase** updates onto the row and the app log, then records
   * the final status + audit event. Fire-and-forget — never awaited by a request.
   */
  private async runDeployment(args: {
    deploymentId: string; app: AppRow; variables: ReplicatorVariable[]; project: string;
    targetKind: TargetKind; targetInstanceId: string;
    portList: ReplicatorPort[]; values: Record<string, string>; secrets: Record<string, string>;
    extras: Record<string, string>; mounts: ReplicatorMount[];
    forceRebuild: boolean; taskCpu?: string; taskMemory?: string; existingEcs?: EcsDeploymentRefs | null; actor: ActorCtx; kind: 'deploy' | 'redeploy';
  }): Promise<void> {
    const { deploymentId, app, variables, project, targetKind, targetInstanceId, portList, values, secrets, extras, mounts, forceRebuild, taskCpu, taskMemory, existingEcs, actor, kind } = args;
    const setPhase = (phase: string | null) => {
      void this.prisma.replicatorDeployment.update({ where: { id: deploymentId }, data: { phase } }).catch(() => {});
      if (phase) void this.logging.info('replicator', `[${project}] ${phase}`);
    };
    const finalAction = (ok: boolean) =>
      ok ? (kind === 'deploy' ? 'replicator.deploy' : 'replicator.redeploy')
         : (kind === 'deploy' ? 'replicator.deploy_failed' : 'replicator.redeploy_failed');

    try {
      await this.audit.record({ ...actor, action: `replicator.${kind}_started`, target: `${app.name}/${project}`, meta: { deploymentId, dockerInstanceId: targetInstanceId, targetKind } });
      const outcome = await this.targetImpl(targetKind).deploy(
        {
          deploymentId, targetInstanceId, project,
          source: { gitUrl: app.gitUrl, gitRef: app.gitRef, gitPath: app.gitPath, gitCredKey: app.gitCredKey, generated: app.usesGeneratedCompose, compose: app.compose },
          variables, portList, values, secrets, extras, mounts, forceRebuild, taskCpu, taskMemory, existingEcs,
        },
        (phase) => setPhase(phase),
      );
      await this.prisma.replicatorDeployment.update({
        where: { id: deploymentId },
        data: {
          status: outcome.ok ? 'deployed' : 'error', phase: null, lastMessage: outcome.message.slice(0, 2000),
          ...(outcome.deployedCommit !== undefined ? { deployedCommit: outcome.deployedCommit } : {}),
          ...(outcome.refs ? { ecs: outcome.refs as unknown as object } : {}),
          // A successful (re)deploy pulls latest, so clear any pending "update available".
          ...(outcome.ok ? { updateAvailable: false, availableCommit: null } : {}),
        },
      });
      // An app registered without a compose path (e.g. before the register form
      // saved the detected one) learns it from the checkout, so env/drift views
      // and later deploys point at the real file.
      if (outcome.gitPath && !app.gitPath && !app.usesGeneratedCompose) {
        await this.prisma.replicatorApp.update({ where: { id: app.id }, data: { gitPath: outcome.gitPath } }).catch(() => {});
      }
      await this.audit.record({ ...actor, action: finalAction(outcome.ok), target: `${app.name}/${project}`, meta: { ok: outcome.ok } });
      void this.logging[outcome.ok ? 'info' : 'warn']('replicator', `[${project}] ${kind} ${outcome.ok ? 'succeeded' : 'failed'}.`);
    } catch (err) {
      const message = err instanceof Error ? err.message : `${kind} failed.`;
      await this.prisma.replicatorDeployment.update({ where: { id: deploymentId }, data: { status: 'error', phase: null, lastMessage: message.slice(0, 2000) } }).catch(() => {});
      await this.audit.record({ ...actor, action: finalAction(false), target: `${app.name}/${project}`, meta: { error: message.slice(0, 300) } }).catch(() => {});
      void this.logging.error('replicator', `[${project}] ${kind} error: ${message.slice(0, 300)}`);
    }
  }

  // ── Environment view (what actually gets written) ──────────────────

  /**
   * Resolve a deployment's environment exactly as a redeploy would — same
   * `buildEnvMap` call, same inputs — and annotate every line with where it came
   * from. This is the answer to "what did this instance actually get?", which the
   * deploy form can only imply: managed values are assigned by Cerebro, env-file
   * defaults are materialized, and blanks fall back (or don't) by provenance.
   *
   * Secret values are withheld. The vault's step-up-gated reveal is the single
   * audited path to plaintext, so this returns the vault key instead — enough to
   * confirm a secret is set and to go read it deliberately.
   */
  async envView(id: string): Promise<DeploymentEnvView> {
    const { row, app } = await this.load(id);
    const variables = (app.variables as unknown as ReplicatorVariable[]) ?? [];
    const portList = (row.ports as unknown as ReplicatorPort[]) ?? [];
    const values = (row.values as unknown as Record<string, string>) ?? {};
    const { secrets, extras } = await this.resolveStored(row);
    const env = buildEnvMap(variables, row.project, portList, values, secrets, extras);

    const byName = new Map(variables.map((v) => [v.name, v]));
    const extraSecrets = new Set(row.extraSecretVars ?? []);
    const entries: DeploymentEnvEntry[] = [...env.entries()].map(([name, value]) => {
      const v = byName.get(name);
      const origin: DeploymentEnvOrigin = !v
        ? 'extra'
        : v.role === 'image_tag' || v.role === 'container_name' || v.role === 'host_port'
          ? 'managed'
          : ((v.source ?? 'compose') as DeploymentEnvOrigin);
      const secret = v ? !!v.secret : extraSecrets.has(name);
      return {
        name,
        value: secret ? null : value,
        secret,
        origin,
        envFile: v?.envFile ?? null,
        comment: v?.comment ?? null,
        vaultKey: secret ? secretKey(row.id, name) : null,
      };
    });

    const targetKind: TargetKind = (row.targetKind as TargetKind) ?? 'docker';
    let path: string | null = null;
    if (targetKind === 'docker') {
      // Best-effort: a target whose SSH config has since been removed shouldn't
      // make the whole view unavailable.
      try {
        const target = await this.targetFor(row.dockerInstanceId);
        path = gitStackEnvPath(target.stacksDir, row.project, app.gitPath, app.usesGeneratedCompose || !!app.compose);
      } catch { path = null; }
    }
    return {
      targetKind,
      path,
      note: targetKind === 'ecs'
        ? 'Fargate has no .env file — these are interpolated into the task definition, and the file-sourced ones are injected as container environment.'
        : 'Written to the host on every deploy, replacing whatever is there.',
      entries,
    };
  }

  /**
   * Compare the `.env` actually on the host with what Cerebro would write, so a
   * hand-edit on the box is visible *before* the next redeploy silently overwrites
   * it. Reports key names only — never host values — so this can't become a side
   * channel for reading secrets back off the host.
   */
  async envDrift(id: string): Promise<DeploymentEnvDrift> {
    const empty = { onlyOnHost: [], missingOnHost: [], differing: [] };
    const { row, app } = await this.load(id);
    const targetKind: TargetKind = (row.targetKind as TargetKind) ?? 'docker';
    if (targetKind !== 'docker') {
      return { available: false, message: 'This deployment runs on ECS, which has no .env file to compare.', ...empty };
    }

    let target: DockerTarget;
    let path: string;
    try {
      target = await this.targetFor(row.dockerInstanceId);
      path = gitStackEnvPath(target.stacksDir, row.project, app.gitPath, app.usesGeneratedCompose || !!app.compose);
    } catch (err) {
      return { available: false, message: err instanceof Error ? err.message : 'The Docker target is unavailable.', ...empty };
    }

    const res = await runSsh(target.ssh, `cat ${shellQuote(path)} 2>/dev/null || true`).catch(() => null);
    if (!res) return { available: false, message: 'Could not reach the host to read the file.', ...empty };
    if (!res.stdout.trim()) {
      return { available: false, message: `No .env at ${path} — the deployment may not have run yet.`, ...empty };
    }

    const variables = (app.variables as unknown as ReplicatorVariable[]) ?? [];
    const { secrets, extras } = await this.resolveStored(row);
    const expected = buildEnvMap(
      variables, row.project, (row.ports as unknown as ReplicatorPort[]) ?? [],
      (row.values as unknown as Record<string, string>) ?? {}, secrets, extras,
    );
    const onHost = new Map(parseDotenv(res.stdout).map((e) => [e.name, e.value]));

    const onlyOnHost = [...onHost.keys()].filter((k) => !expected.has(k)).sort();
    const missingOnHost = [...expected.keys()].filter((k) => !onHost.has(k)).sort();
    // A host value matches whether the `.env` was written raw (pre-`$`-escaping) or
    // with `$` doubled (current writer), so the escaping change isn't flagged as drift.
    const differing = [...expected.entries()]
      .filter(([k, v]) => onHost.has(k) && onHost.get(k) !== v && onHost.get(k) !== escapeEnvValue(v))
      .map(([k]) => k).sort();
    const drifted = onlyOnHost.length + missingOnHost.length + differing.length;

    return {
      available: true,
      message: drifted === 0
        ? `The file on the host matches what Cerebro would write (${expected.size} variables).`
        : `${drifted} difference(s) — a redeploy would overwrite the file on the host with Cerebro's version.`,
      onlyOnHost, missingOnHost, differing,
    };
  }

  /**
   * A deployment's stored secret and extra values, revealed from the vault — the
   * inputs `buildEnvMap` needs that aren't on the row itself. Shared by the
   * environment view and the drift check.
   */
  private async resolveStored(row: DeploymentRow): Promise<{ secrets: Record<string, string>; extras: Record<string, string> }> {
    const secrets: Record<string, string> = {};
    for (const name of row.secretVars ?? []) {
      const v = await this.secrets.reveal(secretKey(row.id, name)).catch(() => null);
      if (v != null) secrets[name] = v;
    }
    const extras: Record<string, string> = { ...((row.extraEnv as unknown as Record<string, string>) ?? {}) };
    for (const name of row.extraSecretVars ?? []) {
      const v = await this.secrets.reveal(secretKey(row.id, name)).catch(() => null);
      if (v != null) extras[name] = v;
    }
    return { secrets, extras };
  }

  // ── Teardown (stack down + vault cleanup) ──────────────────────────

  // ── Delayed-deletion hold ──────────────────────────────────────────
  // A confirmed Delete schedules the teardown `deleteHoldSeconds()` out instead of
  // running it, so a wrong click can be cancelled. The hold is a DB timestamp, so
  // it survives a Cerebro restart; DeletionHoldService sweeps due rows.

  /**
   * Ask to delete a deployment. Starts the hold (default 3 min), or keeps the
   * running one if already held. `immediate` (the row's "Delete now", or a hold
   * of 0) skips the wait and tears down right away.
   */
  async requestRemove(id: string, actor: ActorCtx, opts: { immediate?: boolean } = {}): Promise<ReplicatorDeleteResult> {
    const { row } = await this.load(id);
    const outcome = deleteRequestOutcome(row);
    if (outcome === 'deleting') throw new BadRequestException(`"${row.project}" is already being removed.`);
    if (outcome === 'busy') throw new BadRequestException('A deploy is running on this deployment — wait for it to finish, then delete.');

    const hold = deleteHoldSeconds();
    if (opts.immediate || hold === 0) {
      // Mark it ours before claiming, so a sweep that sees the new `deleting` status
      // never mistakes it for a teardown orphaned by a restart.
      if (this.tearingDown.has(row.id)) throw new BadRequestException(`"${row.project}" is already being removed.`);
      this.tearingDown.add(row.id);
      try {
        if (!(await this.claimForTeardown(row.id, false))) throw new BadRequestException(`"${row.project}" is already being removed.`);
        return await this.remove(row.id, actor);
      } finally { this.tearingDown.delete(row.id); }
    }

    if (outcome === 'held') {
      const left = secondsLeft(row.deleteAt);
      return {
        ok: true,
        message: `"${row.project}" is already scheduled for deletion in ${formatCountdown(left ?? 0)}.`,
        deleteAt: row.deleteAt!.toISOString(), deleteInSeconds: left,
      };
    }

    const deleteAt = new Date(Date.now() + hold * 1000);
    // Conditional write: only start a hold on a row that has none and isn't busy, so
    // two quick clicks (or two tabs) can't stack timers.
    const res = await this.prisma.replicatorDeployment.updateMany({
      where: { id: row.id, deleteAt: null, status: { notIn: ['pending', 'updating', 'deleting'] } },
      data: { deleteAt, deleteRequestedBy: actor.actorEmail ?? null },
    });
    if (res.count === 0) return this.requestRemove(id, actor, opts); // lost a race — re-evaluate
    const { app } = await this.load(row.id);
    await this.audit.record({ ...actor, action: 'replicator.remove_scheduled', target: `${app.name}/${row.project}`, meta: { deleteAt: deleteAt.toISOString(), holdSeconds: hold } });
    void this.logging.info('replicator', `[${row.project}] scheduled for deletion at ${deleteAt.toISOString()} by ${actor.actorEmail ?? 'unknown'}`);
    return {
      ok: true,
      message: `"${row.project}" will be deleted in ${formatCountdown(hold)}. Cancel before then to keep it.`,
      deleteAt: deleteAt.toISOString(), deleteInSeconds: hold,
    };
  }

  /** Cancel a pending deletion. Idempotent; refuses once the teardown has started. */
  async cancelRemove(id: string, actor: ActorCtx): Promise<{ ok: boolean; message: string }> {
    const { row, app } = await this.load(id);
    const res = await this.prisma.replicatorDeployment.updateMany({
      where: { id: row.id, deleteAt: { not: null }, status: { not: 'deleting' } },
      data: { deleteAt: null, deleteRequestedBy: null },
    });
    if (res.count === 0) {
      const fresh = await this.prisma.replicatorDeployment.findUnique({ where: { id: row.id } });
      if (!fresh) throw new NotFoundException('Deployment not found — it was already removed.');
      if (fresh.status === 'deleting') throw new BadRequestException(`Too late — "${row.project}" is already being removed.`);
      return { ok: true, message: `"${row.project}" has no deletion pending.` };
    }
    await this.audit.record({
      ...actor, action: 'replicator.remove_cancelled', target: `${app.name}/${row.project}`,
      meta: { wasDueAt: row.deleteAt?.toISOString() ?? null, scheduledBy: row.deleteRequestedBy },
    });
    void this.logging.info('replicator', `[${row.project}] deletion cancelled by ${actor.actorEmail ?? 'unknown'}`);
    return { ok: true, message: `Cancelled — "${row.project}" will not be deleted.` };
  }

  /** In-process set of teardowns running now, so a sweep never starts one twice. */
  private readonly tearingDown = new Set<string>();

  /**
   * Flip a row to `deleting` (no more cancel). `fromHold` requires the timer to have
   * run out; otherwise any non-busy row is claimed. Returns false if someone else
   * got there first (cancel won, or another teardown started).
   */
  private async claimForTeardown(id: string, fromHold: boolean): Promise<boolean> {
    const res = await this.prisma.replicatorDeployment.updateMany({
      where: {
        id,
        status: { notIn: ['pending', 'updating', 'deleting'] },
        ...(fromHold ? { deleteAt: { lte: new Date() } } : {}),
      },
      data: { status: 'deleting', phase: 'Removing…' },
    });
    return res.count === 1;
  }

  /**
   * Sweep: tear down every deployment whose hold has run out. Also resumes a
   * teardown that a restart interrupted (row left in `deleting` with nothing
   * running here). Returns how many teardowns it started.
   */
  async runDueDeletions(now: Date = new Date()): Promise<number> {
    const rows = await this.prisma.replicatorDeployment.findMany({
      where: { OR: [{ deleteAt: { lte: now } }, { status: 'deleting' }] },
    });
    let started = 0;
    for (const r of rows) {
      if (this.tearingDown.has(r.id)) continue;
      // Mark it ours before any await, so a concurrent sweep or "Delete now" can't
      // also pick it up.
      this.tearingDown.add(r.id);
      if (r.status === 'deleting') {
        // Orphaned by a restart mid-teardown (single Cerebro instance) — finish it.
        void this.logging.warn('replicator', `[${r.project}] resuming a deletion interrupted by a restart`);
      } else if (!isDue(r, now) || !(await this.claimForTeardown(r.id, true))) {
        this.tearingDown.delete(r.id);
        continue;
      }
      started++;
      void this.remove(r.id, { actorId: null, actorEmail: r.deleteRequestedBy ?? null })
        .then((res) => void this.logging.info('replicator', `[${r.project}] deletion hold ended: ${res.message}`))
        .catch(async (err) => {
          const msg = err instanceof Error ? err.message : String(err);
          void this.logging.warn('replicator', `[${r.project}] scheduled deletion failed: ${msg}`);
          // Leave it visible (not silently stuck in "deleting"), with the hold cleared
          // so the operator can retry Delete.
          await this.prisma.replicatorDeployment.updateMany({
            where: { id: r.id },
            data: { status: 'error', phase: null, deleteAt: null, deleteRequestedBy: null, lastMessage: `Scheduled deletion failed: ${msg}` },
          }).catch(() => undefined);
        })
        .finally(() => this.tearingDown.delete(r.id));
    }
    return started;
  }

  /**
   * The actual teardown (ingress, backend, secrets, row). Callers go through
   * requestRemove / the sweep so the hold applies; this runs immediately.
   */
  async remove(id: string, actor: ActorCtx): Promise<{ ok: boolean; message: string }> {
    const { row, app } = await this.load(id);
    const problems: string[] = [];

    // Keep a snapshot first so the deployment can be restored later (Replicator →
    // Recently removed). Done before anything is torn down: if it can't be saved,
    // nothing has been removed yet and the operator can simply try again.
    const snapshot = await this.snapshotForRestore(row, app, actor);

    // Tear down any ingress routes first (CF tunnel routes / NPM proxy hosts),
    // so we don't leave dangling public hostnames pointing at a dead port.
    problems.push(...await this.ingress.removeAllForDeployment(row.id));

    // Best-effort: tear down the backend (Docker stack, or ECS service + task defs
    // + ECR repo + log group). Never blocks the vault/row cleanup below.
    const targetKind: TargetKind = (row.targetKind as TargetKind) ?? 'docker';
    const destroyCtx: DestroyContext = {
      targetInstanceId: row.dockerInstanceId,
      project: row.project,
      ecs: (row.ecs as unknown as EcsDeploymentRefs | null) ?? null,
    };
    try {
      const res = await this.targetImpl(targetKind).destroy(destroyCtx, (phase) => void this.logging.info('replicator', `[${row.project}] ${phase}`));
      problems.push(...res.problems);
    } catch (err) {
      problems.push(err instanceof Error ? err.message : 'Could not reach the target to tear down the deployment.');
    }

    // The secrets now live under the snapshot's keys; drop the deployment's own
    // copies and the row, so nothing is left stale.
    for (const name of [...row.secretVars, ...(row.extraSecretVars ?? [])]) {
      await this.secrets.remove(secretKey(row.id, name), actor).catch(() => {});
    }
    await this.prisma.replicatorDeployment.delete({ where: { id: row.id } });
    await this.audit.record({ ...actor, action: 'replicator.remove', target: `${app.name}/${row.project}`, meta: { problems, snapshotId: snapshot } });

    const keep = ' Its data volumes were left on the host, so you can put it back from Recently removed.';
    return problems.length
      ? { ok: true, message: `Removed the deployment. The host stopped with warnings: ${problems.join('; ')}.${keep}` }
      : { ok: true, message: `Removed "${row.project}".${keep}` };
  }

  /**
   * Save what a deployment looked like (values, ports, mounts, routes, and its
   * secrets copied into the vault under the snapshot's own keys) so a later
   * restore can deploy it again exactly. Returns the snapshot id.
   */
  private async snapshotForRestore(row: DeploymentRow, app: AppRow, actor: ActorCtx): Promise<string> {
    const stored = await this.resolveStored(row);
    const ingress = await this.prisma.replicatorIngress.findMany({ where: { deploymentId: row.id } });
    const snap = await this.prisma.replicatorRemovedDeployment.create({
      data: {
        deploymentId: row.id,
        appId: app.id,
        appName: app.name,
        targetKind: row.targetKind,
        dockerInstanceId: row.dockerInstanceId,
        name: row.name,
        project: row.project,
        values: (row.values ?? {}) as object,
        secretVars: Object.keys(stored.secrets),
        extraEnv: (row.extraEnv ?? {}) as object,
        extraSecretVars: (row.extraSecretVars ?? []).filter((n) => stored.extras[n] != null),
        extraMounts: (row.extraMounts ?? []) as object,
        ports: (row.ports ?? []) as object,
        ingress: ingress.map((r) => ({ kind: r.kind, instanceId: r.instanceId, service: r.service, hostPort: r.hostPort, hostname: r.hostname, ref: r.ref })),
        deployedCommit: row.deployedCommit,
        removedBy: actor.actorEmail ?? actor.actorId ?? null,
      },
    });
    try {
      for (const [name, value] of Object.entries(stored.secrets)) {
        await this.secrets.set(removedSecretKey(snap.id, name), value, { label: `Replicator · removed ${row.project} · ${name}` }, actor);
      }
      for (const name of row.extraSecretVars ?? []) {
        const value = stored.extras[name];
        if (value != null) await this.secrets.set(removedSecretKey(snap.id, name), value, { label: `Replicator · removed ${row.project} · ${name}` }, actor);
      }
    } catch (err) {
      // Don't go on to remove a deployment whose secrets we couldn't keep.
      await this.prisma.replicatorRemovedDeployment.delete({ where: { id: snap.id } }).catch(() => {});
      throw new BadRequestException(`Could not save a restorable copy of this deployment, so nothing was removed: ${err instanceof Error ? err.message : 'vault write failed'}.`);
    }
    return snap.id;
  }

  /**
   * Re-point a deployment's record at a stack that has moved to another host/name
   * (used by the stack migrator so a migrated replicator app keeps being managed
   * here instead of pointing at the dead source). Only the record moves — the
   * migrator has already placed the real stack on the target. Vault secrets are
   * keyed by deployment id, so they follow automatically; ingress routes are
   * re-pointed separately (IngressService). No-op-safe if the deployment is gone.
   */
  async repoint(deploymentId: string, dockerInstanceId: string, project: string): Promise<void> {
    await this.prisma.replicatorDeployment.update({
      where: { id: deploymentId },
      data: { dockerInstanceId, project, status: 'deployed', phase: null },
    }).catch(() => undefined);
  }

  /**
   * Update a deployment's stored published ports after a stack migration remapped them
   * on the new host, so the replicator's record matches reality and a later redeploy
   * keeps the new ports instead of reverting. `portMap` is old host port → new host port.
   * Returns the number of ports changed.
   */
  async applyPortRemap(deploymentId: string, portMap: Record<string, number>): Promise<number> {
    const map = new Map<number, number>();
    for (const [k, v] of Object.entries(portMap)) {
      const o = Number(k);
      const n = Number(v);
      if (Number.isFinite(o) && Number.isFinite(n)) map.set(o, n);
    }
    if (!map.size) return 0;
    const row = await this.prisma.replicatorDeployment.findUnique({ where: { id: deploymentId } });
    if (!row) return 0;
    const ports = ((row.ports as unknown as ReplicatorPort[]) ?? []).map((p) => ({ ...p }));
    const values = { ...((row.values as Record<string, string>) ?? {}) };
    let changed = 0;
    for (const p of ports) {
      if (map.has(p.hostPort)) {
        const next = map.get(p.hostPort)!;
        p.hostPort = next;
        if (p.variable) values[p.variable] = String(next);
        changed++;
      }
    }
    if (changed) {
      await this.prisma.replicatorDeployment.update({
        where: { id: deploymentId },
        data: { ports: ports as unknown as object, values: values as unknown as object },
      }).catch(() => undefined);
    }
    return changed;
  }

  // ── Listing ────────────────────────────────────────────────────────

  async listForApp(appId: string): Promise<ReplicatorDeployment[]> {
    const [app, rows, fleet] = await Promise.all([
      this.prisma.replicatorApp.findUnique({ where: { id: appId } }),
      this.prisma.replicatorDeployment.findMany({ where: { appId }, orderBy: { createdAt: 'desc' }, include: { ingress: true } }),
      this.fleetSnapshot(),
    ]);
    const names = await this.instanceNames();
    return rows.map((r) => this.withUpdateNews(this.map(r, app?.name, names.get(r.dockerInstanceId), this.mapIngress(r.ingress, names)), app, fleet));
  }

  async listAll(): Promise<ReplicatorDeployment[]> {
    const [apps, rows, names, fleet] = await Promise.all([
      this.prisma.replicatorApp.findMany(),
      this.prisma.replicatorDeployment.findMany({ orderBy: { createdAt: 'desc' }, include: { ingress: true } }),
      this.instanceNames(),
      this.fleetSnapshot(),
    ]);
    const byId = new Map(apps.map((a) => [a.id, a]));
    return rows.map((r) => this.withUpdateNews(
      this.map(r, byId.get(r.appId)?.name, names.get(r.dockerInstanceId), this.mapIngress(r.ingress, names)),
      byId.get(r.appId), fleet,
    ));
  }

  /** The last Docker Fleet tree (persisted every minute or so by DockerFleetService) and when it was taken; null if none yet. */
  private async fleetSnapshot(): Promise<FleetSnapshot | null> {
    const row = await this.prisma.dockerFleetSnapshot.findUnique({ where: { id: 'singleton' } }).catch(() => null);
    return row ? { data: row.data as unknown as DockerFleet, syncedAt: row.syncedAt } : null;
  }

  /**
   * Add what the update check can't see from Git alone: browser links for the deployed
   * commit and the waiting changes, and the containers' published-image news from Fleet.
   * See docs/app-replicator.md#update-checks.
   */
  private withUpdateNews(dto: ReplicatorDeployment, app: AppRow | null | undefined, fleet: FleetSnapshot | null): ReplicatorDeployment {
    const web = repoWebLinks(app?.gitUrl);
    if (web && dto.deployedCommit) {
      dto.links = {
        commit: web.commit(dto.deployedCommit),
        ...(dto.updateAvailable && dto.availableCommit ? { changes: web.compare(dto.deployedCommit, dto.availableCommit) } : {}),
      };
    }
    if (dto.targetKind !== 'ecs') {
      // A snapshot taken before the deployment last changed (an Update just finished) still
      // describes the old containers: report "checking" instead of re-showing the old update.
      const images = fleet && fleet.syncedAt.getTime() < new Date(dto.updatedAt).getTime()
        ? pendingImages(imageStatusFrom(fleetStackFor(fleet.data, dto)))
        : imageStatusFrom(fleetStackFor(fleet?.data, dto));
      if (images) dto.images = images;
    }
    return dto;
  }

  private mapIngress(rows: IngressRow[] | undefined, names: Map<string, string>): ReplicatorIngress[] {
    return (rows ?? []).map((r) => ({
      id: r.id, deploymentId: r.deploymentId, kind: r.kind as ReplicatorIngressKind,
      instanceId: r.instanceId, instanceName: names.get(r.instanceId),
      service: r.service, hostPort: r.hostPort, hostname: r.hostname, ref: r.ref,
      url: `https://${r.hostname}`, createdAt: r.createdAt.toISOString(),
    }));
  }

  // ── Helpers ────────────────────────────────────────────────────────

  private async load(id: string): Promise<{ row: DeploymentRow; app: AppRow }> {
    const row = await this.prisma.replicatorDeployment.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Deployment not found.');
    const app = await this.prisma.replicatorApp.findUnique({ where: { id: row.appId } });
    if (!app) throw new NotFoundException('The deployment’s app no longer exists.');
    return { row, app };
  }

  /**
   * Docker volumes on a host grouped by the compose project that created them
   * (its `com.docker.compose.project` label) — i.e. which stacks' data is still
   * there. Null when the host can't be reached over SSH.
   */
  async volumesByProject(dockerInstanceId: string): Promise<Map<string, string[]> | null> {
    try {
      const target = await this.targetFor(dockerInstanceId);
      const res = await runSsh(target.ssh, `docker volume ls --format '{{.Name}}|{{.Label "com.docker.compose.project"}}'`);
      if (res.code !== 0) return null;
      const out = new Map<string, string[]>();
      for (const line of res.stdout.split('\n')) {
        const [name, project] = line.trim().split('|');
        if (!name || !project) continue;
        out.set(project, [...(out.get(project) ?? []), name]);
      }
      return out;
    } catch {
      return null;
    }
  }

  /** Connector instance id → display name. */
  async instanceNameMap(): Promise<Map<string, string>> {
    return this.instanceNames();
  }

  private async instanceNames(): Promise<Map<string, string>> {
    const list = await this.instances.list().catch(() => []);
    return new Map(list.map((i) => [i.id, i.name]));
  }

  /**
   * Resolve the deployment's reachable ports from the app schema. Parameterized
   * `host_port` variables take the operator's chosen host port (as before); fixed
   * ports pass through, except a host-network port whose host port follows an env
   * var, which tracks that var's chosen value. All of them land in the stored
   * `ports` list so the host-port preflight and ingress can see every port,
   * however the repo declared it.
   */
  private resolvePorts(
    variables: ReplicatorVariable[],
    fixedPorts: ReplicatorFixedPort[],
    chosen: Record<string, number>,
    values: Record<string, string>,
    /** Docker only: per-deployment host ports for hardcoded mappings (`fixedPortKey` → port). */
    moves?: Record<string, number>,
  ): ReplicatorPort[] {
    const out: ReplicatorPort[] = [];
    for (const v of variables.filter((x) => x.role === 'host_port')) {
      const cport = v.containerPort ?? Number(v.default) ?? 8080;
      const hostPort = Number(chosen[v.name] ?? v.default ?? cport);
      if (!Number.isInteger(hostPort) || hostPort < 1 || hostPort > 65535) {
        throw new BadRequestException(`Invalid host port for ${v.name}.`);
      }
      out.push({ service: v.service ?? 'app', variable: v.name, hostPort, containerPort: cport, mode: 'published', adjustable: true });
    }
    for (const p of fixedPorts ?? []) {
      let hostPort = p.hostPort;
      let hostPortEnd = p.hostPortEnd ?? null;
      let composeHostPort: number | null = null;
      if (p.mode === 'host_network' && p.variable) {
        const chosenVal = Number(values[p.variable] ?? p.hostPort);
        if (Number.isInteger(chosenVal) && chosenVal >= 1 && chosenVal <= 65535) hostPort = chosenVal;
      }
      // A hardcoded mapping moved for this deployment: bind elsewhere, and remember
      // the compose's own port so the deploy can rewrite that one mapping.
      const moved = moves && isMovableFixedPort(p) ? moves[fixedPortKey({ service: p.service, hostPort: p.hostPort, protocol: p.protocol })] : undefined;
      if (moved != null && Number(moved) !== p.hostPort) {
        const to = Number(moved);
        const width = hostPortEnd != null ? hostPortEnd - p.hostPort : 0;
        if (!Number.isInteger(to) || to < 1 || to + width > 65535) {
          throw new BadRequestException(`Invalid host port ${moved} for ${p.service ?? 'app'}'s ${p.hostPort}.`);
        }
        hostPort = to;
        hostPortEnd = hostPortEnd != null ? to + width : null;
        composeHostPort = p.hostPort;
      }
      out.push({
        service: p.service ?? 'app',
        variable: p.variable ?? null,
        hostPort,
        containerPort: p.containerPort,
        mode: p.mode,
        adjustable: p.adjustable,
        hostPortEnd,
        protocol: p.protocol,
        composeHostPort,
      });
    }
    return out;
  }

  /**
   * Bind-mount host paths must exist before the run starts. Docker only finds out at
   * container create, after Compose has already stopped the running container, so
   * a missing path (e.g. an unmounted NAS share) used to take the app down and leave
   * it down. If the host can't be reached here we don't block: the run reports it.
   */
  /**
   * A first deploy must not reuse the Compose project name of a stack that is
   * already on the host but isn't Cerebro's (e.g. one Portainer deployed): `up`
   * under the same name would adopt and recreate its containers. Skipped when the
   * host can't be reached (the deploy itself would fail with a clearer error).
   */
  private async preflightProjectFree(target: DockerTarget, instanceId: string, project: string): Promise<void> {
    const managed = await this.prisma.dockerStack.findUnique({ where: { connectorInstanceId_name: { connectorInstanceId: instanceId, name: project } } }).catch(() => null);
    if (managed) return;
    const cmd = `docker ps -aq --filter ${shellQuote(`label=com.docker.compose.project=${project}`)} | head -n 1`;
    const res = await runSsh(target.ssh, cmd, undefined, 30_000).catch(() => null);
    if (!res || res.code !== 0 || !res.stdout.trim()) return;
    throw new BadRequestException(
      `A stack named "${project}" is already on that host and Cerebro didn't deploy it (it may be running in Portainer). ` +
      'Deploying under the same name would take over its containers, so pick a different deployment name. Nothing was changed.',
    );
  }

  private async preflightMounts(target: DockerTarget, mounts: ReplicatorMount[]): Promise<void> {
    const sources = bindSources(mounts);
    if (!sources.length) return;
    const res = await runSsh(target.ssh, missingPathsCommand(sources), undefined, 30_000).catch(() => null);
    if (!res) return;
    const missing = parseMissingPaths(res.stdout, sources);
    if (!missing.length) return;
    const list = missing.map((m) => `"${m}"`).join(', ');
    throw new BadRequestException(
      `Host path${missing.length > 1 ? 's' : ''} ${list} ${missing.length > 1 ? "don't" : "doesn't"} exist on the Docker host, so the bind mount would fail and stop the app. ` +
      'If it lives on a network share, check that the share is mounted on the host, or fix the path under Edit & redeploy → Volume mounts. Nothing was changed.',
    );
  }

  private async preflightPorts(target: DockerTarget, portList: ReplicatorPort[], exclude?: Set<number>): Promise<void> {
    const used = new Set(await this.ports.usedPorts(target.ssh));
    // A redeploy's own currently-bound ports aren't a conflict with itself.
    if (exclude) for (const p of exclude) used.delete(p);
    const seen = new Set<string>();
    const conflicts: string[] = [];
    for (const p of portList) {
      // Every port of a published range counts, not just its first.
      const span = spanOf(p);
      // tcp and udp on the same number (e.g. DNS 53) don't clash with each other.
      const proto = p.protocol === 'udp' ? 'udp' : 'tcp';
      const dup = span.find((n) => seen.has(`${n}/${proto}`));
      if (dup != null) { conflicts.push(`${dup} (assigned twice in this deployment)`); continue; }
      for (const n of span) seen.add(`${n}/${proto}`);
      const busy = span.filter((n) => used.has(n));
      if (!busy.length) continue;
      const label = busy.length === 1 ? String(busy[0]) : busy.join(', ');
      // In use on the host — the remedy depends on whether Cerebro can move it.
      // A host-network or hardcoded port can't be auto-assigned, but one backed by
      // an env var can still be changed by the operator, so the message says how.
      if (p.mode === 'host_network') {
        conflicts.push(p.variable
          ? `${p.hostPort} (in use on the host — this app binds it directly via host networking; change ${p.variable} to a free port and deploy again)`
          : `${p.hostPort} (in use on the host — this app binds it directly via host networking and hardcodes the port, so free it on the host or edit the app's compose)`);
      } else if (p.adjustable === false) {
        conflicts.push(`${label} (in use on the host — hardcoded in the app's compose; give it a different host port in the deploy dialog, or free it on the host)`);
      } else {
        conflicts.push(`${label} (already in use on the host — pick a different host port)`);
      }
    }
    if (conflicts.length) throw new BadRequestException(`Port conflict: ${conflicts.join('; ')}.`);
  }

  private map(row: DeploymentRow, appName?: string, instanceName?: string, ingress?: ReplicatorIngress[]): ReplicatorDeployment {
    return {
      id: row.id,
      appId: row.appId,
      appName,
      name: row.name,
      project: row.project,
      targetKind: (row.targetKind as TargetKind) ?? 'docker',
      dockerInstanceId: row.dockerInstanceId,
      dockerInstanceName: instanceName,
      ecs: (row.ecs as unknown as EcsDeploymentRefs | null) ?? null,
      values: (row.values as unknown as Record<string, string>) ?? {},
      secretVars: row.secretVars ?? [],
      extraEnv: (row.extraEnv as unknown as Record<string, string>) ?? {},
      extraSecretVars: row.extraSecretVars ?? [],
      extraMounts: (row.extraMounts as unknown as ReplicatorMount[]) ?? [],
      ports: (row.ports as unknown as ReplicatorPort[]) ?? [],
      status: row.status as ReplicatorDeploymentStatus,
      phase: row.phase,
      lastMessage: row.lastMessage,
      deployedCommit: row.deployedCommit,
      updateAvailable: row.updateAvailable,
      availableCommit: row.availableCommit,
      ingress: ingress ?? [],
      deleteAt: row.deleteAt ? row.deleteAt.toISOString() : null,
      deleteInSeconds: secondsLeft(row.deleteAt),
      deleteRequestedBy: row.deleteRequestedBy ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }
}
