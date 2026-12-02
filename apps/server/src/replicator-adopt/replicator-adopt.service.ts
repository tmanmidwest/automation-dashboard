import { BadRequestException, Injectable, NotFoundException, type OnModuleInit } from '@nestjs/common';
import type {
  PortainerAdoptCheck, PortainerAdoptInput, PortainerAdoptPlan, PortainerAdoptRun, PortainerAdoptStep,
  ReplicatorFixedPort, ReplicatorImportSource, ReplicatorVariable,
} from '@cerebro/shared';
import type { ReplicatorAdoptRun } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../logging/audit.service';
import { LoggingService } from '../logging/logging.service';
import { ConnectorInstanceService } from '../connectors/connector-instance.service';
import { DockerStackService } from '../connectors/docker/docker-stack.service';
import type { DockerApi } from '../connectors/docker/docker-api';
import { runSsh, shellQuote, type SshConfig } from '../connectors/docker/docker-ssh';
import type { PortainerApi, PortainerStack } from '../connectors/portainer/portainer-api';
import { PortainerImportService } from '../app-replicator/portainer-import.service';
import { DeploymentService } from '../app-replicator/deployment.service';
import { PortAllocatorService } from '../app-replicator/port-allocator.service';
import { dockerTargetFrom } from '../app-replicator/docker-target';
import { rewriteRelativeBinds } from '../app-replicator/portainer-compose';
import { StackBackupService } from '../stack-backup/stack-backup.service';
import { StackRestoreService } from '../stack-backup/stack-restore.service';
import { BackupTargetService } from '../stack-backup/backup-target.service';
import { hostAccess, NO_SSH_REASON } from '../stack-backup/docker-host';
import { inspectStack, type StackInspection } from '../stack-backup/stack-inspect';
import { runHelper } from '../stack-backup/helper-runner';
import { deployValuesFrom, moveInCompose, movePath, portainerFolderOf, projectName } from './adopt-plan';

const MAX_LOG_CHARS = 64 * 1024;
const POLL_MS = 3000;
const BACKUP_TIMEOUT_MS = 6 * 60 * 60 * 1000;
const RESTORE_TIMEOUT_MS = 6 * 60 * 60 * 1000;
const DEPLOY_TIMEOUT_MS = 30 * 60_000;
const HEALTH_TIMEOUT_MS = 5 * 60_000;
const RUNNING = new Set(['running', 'restarting']);

type Actor = { actorId?: string; actorEmail?: string };

/** Everything a run needs, worked out (and checked) before anything changes. */
interface Prepared {
  plan: PortainerAdoptPlan;
  api: PortainerApi;
  stack: PortainerStack;
  originalCompose: string;
  inspection: StackInspection | null;
  docker: DockerApi | null;
  ssh: SshConfig | null;
  stacksDir: string;
  app: { id: string; name: string; compose: string | null; variables: ReplicatorVariable[]; fixedPorts: ReplicatorFixedPort[]; importedFrom: ReplicatorImportSource | null };
  policyId: string | null;
  helperImage: string | null;
}

/**
 * Adopt a Portainer stack in place (docs/portainer-import.md, step 2): the stack
 * keeps its host, project name, ports and named volumes, but App Replicator runs
 * it from now on instead of Portainer.
 *
 * Order matters. Portainer's delete runs `docker compose down` on the project and
 * removes its stack folder, so: safety backup → copy Portainer's folder out →
 * delete in Portainer → check the named volumes survived (restore them from the
 * backup if not) → deploy under the same project name → health check. Anything
 * failing after the delete removes the new deployment and creates the stack in
 * Portainer again from the saved compose + env.
 */
@Injectable()
export class ReplicatorAdoptService implements OnModuleInit {
  /** One adopt at a time, across the whole server. */
  private busy: string | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly instances: ConnectorInstanceService,
    private readonly dockerStacks: DockerStackService,
    private readonly portainer: PortainerImportService,
    private readonly deployments: DeploymentService,
    private readonly ports: PortAllocatorService,
    private readonly backups: StackBackupService,
    private readonly restores: StackRestoreService,
    private readonly targets: BackupTargetService,
    private readonly logging: LoggingService,
    private readonly audit: AuditService,
  ) {}

  /** A run stranded by a restart can't finish; settle it so Put back is offered. */
  async onModuleInit(): Promise<void> {
    await this.prisma.replicatorAdoptRun.updateMany({
      where: { status: 'running' },
      data: {
        status: 'error', step: 'failed', finishedAt: new Date(),
        message: 'Interrupted by a server restart. If the stack was already deleted in Portainer, use Put back in Portainer (or check that the new deployment is running).',
      },
    }).catch(() => undefined);
  }

  // ── Plan ──────────────────────────────────────────────────────────

  async plan(instanceId: string, stackId: number, input: { appId?: string; repoTargetId?: string } = {}): Promise<PortainerAdoptPlan> {
    return (await this.prepare(instanceId, stackId, input)).plan;
  }

  private async prepare(instanceId: string, stackId: number, input: { appId?: string; repoTargetId?: string }): Promise<Prepared> {
    const { api, stack, summary, compose: originalCompose } = await this.portainer.locate(instanceId, stackId);
    const checks: PortainerAdoptCheck[] = [];
    const ok = (id: string, label: string, detail?: string) => checks.push({ id, label, status: 'ok', detail });
    const warn = (id: string, label: string, detail?: string) => checks.push({ id, label, status: 'warn', detail });
    const fail = (id: string, label: string, detail?: string) => checks.push({ id, label, status: 'fail', detail });

    // The app registered from this stack.
    const appId = input.appId || summary.importedAppId;
    const appRow = appId ? await this.prisma.replicatorApp.findUnique({ where: { id: appId } }) : null;
    const importedFrom = (appRow?.importedFrom as unknown as ReplicatorImportSource | null) ?? null;
    if (!appRow) fail('app', 'App registered', 'Register this stack as an app first (Import from Portainer → Register app).');
    else if (importedFrom?.source !== 'portainer' || importedFrom.instanceId !== instanceId || importedFrom.stackId !== stackId) {
      fail('app', 'App registered', `"${appRow.name}" wasn't imported from this Portainer stack.`);
    } else ok('app', 'App registered', appRow.name);
    const app = {
      id: appRow?.id ?? '',
      name: appRow?.name ?? '',
      compose: appRow?.compose ?? null,
      variables: ((appRow?.variables as unknown as ReplicatorVariable[]) ?? []),
      fixedPorts: ((appRow?.fixedPorts as unknown as ReplicatorFixedPort[]) ?? []),
      importedFrom,
    };

    if (summary.type !== 'compose') fail('type', 'Compose stack', `This is a ${summary.type} stack.`);
    if (!originalCompose.trim()) fail('compose', 'Compose readable', "Portainer didn't return the stack's compose, so it couldn't be put back on failure.");

    // The host.
    const project = projectName(stack.Name);
    let docker: DockerApi | null = null;
    let ssh: SshConfig | null = null;
    let stacksDir = '/opt/cerebro-stacks';
    if (!summary.target) fail('host', 'Host in Cerebro', `Portainer environment "${summary.endpointName}" doesn't match any of Cerebro's Docker connectors.`);
    else {
      const ctx = await this.instances.contextFor(await this.instances.get(summary.target.instanceId));
      const access = hostAccess(ctx, this.dockerStacks);
      docker = access.api;
      ssh = access.ssh;
      stacksDir = dockerTargetFrom(ctx).stacksDir;
      if (!ssh || !summary.target.deployable) fail('host', 'Host in Cerebro', `${summary.target.name}: ${NO_SSH_REASON}`);
      else ok('host', 'Host in Cerebro', summary.target.name);
    }

    // The running stack, under the name the deployment will use.
    let inspection: StackInspection | null = null;
    if (docker) {
      inspection = await inspectStack(docker, project).catch(() => null);
      if (!inspection) {
        const raw = await inspectStack(docker, stack.Name).catch(() => null);
        if (raw) fail('project', 'Same project name', `The stack runs as project "${stack.Name}", which App Replicator can't name a deployment. Adopt needs the names to match so the volumes carry over.`);
        else if (summary.status === 'inactive') fail('running', 'Stack running', 'The stack is stopped in Portainer. Start it there first, so Cerebro can see what it uses.');
        else fail('running', 'Stack running', `No containers of "${project}" were found on ${summary.target?.name ?? 'the host'}.`);
      } else {
        const down = inspection.containers.filter((c) => !RUNNING.has(c.state ?? ''));
        if (down.length) warn('running', 'Stack running', `${down.length} of ${inspection.containers.length} container(s) aren't running (${down.map((c) => c.name).join(', ')}). They'll be judged the same way after the adopt.`);
        else ok('running', 'Stack running', `${inspection.containers.length} container(s)`);
      }
    }

    // Name clash with an existing deployment on that host.
    if (summary.target) {
      const clash = await this.prisma.replicatorDeployment.findFirst({ where: { dockerInstanceId: summary.target.instanceId, project } });
      if (clash) fail('name', 'Name free in App Replicator', `A deployment named "${project}" already exists on ${summary.target.name}.`);
    }

    // Values: what Portainer runs it with must satisfy the app's schema.
    const split = deployValuesFrom(stack.Env ?? [], app.variables, app.fixedPorts);
    if (split.missing.length) fail('values', 'Values', `Portainer has no value for ${split.missing.join(', ')}, which the app requires.`);
    else if (appRow) ok('values', 'Values', `${(stack.Env ?? []).length} env value(s) carried over as they are`);

    // Ports: the same host ports, which only this stack may be using right now.
    if (ssh && docker && split.hostPorts.length) {
      const used = new Set(await this.ports.usedPorts(ssh).catch(() => [] as number[]));
      const own = new Set<number>();
      for (const c of await docker.listContainers(true).catch(() => [])) {
        if ((c.Labels ?? {})['com.docker.compose.project'] !== project) continue;
        for (const p of c.Ports ?? []) if (p.PublicPort) own.add(p.PublicPort);
      }
      const taken = split.hostPorts.filter((p) => used.has(p) && !own.has(p));
      if (taken.length) fail('ports', 'Ports', `Something else on the host already uses ${taken.join(', ')}.`);
      else ok('ports', 'Ports', `Keeps ${split.hostPorts.join(', ')}`);
    }

    // Portainer's folder: data under it is deleted with the stack, so it's copied out.
    const bindPaths = (inspection?.binds ?? []).map((b) => b.path);
    const portainerFolder = portainerFolderOf(bindPaths, stack.Id);
    const copyTo = portainerFolder ? `${stacksDir.replace(/\/+$/, '')}/${project}-data` : null;
    if (portainerFolder && copyTo) {
      if (appRow && !appRow.compose) {
        fail('folder', "Data in Portainer's folder", `Containers keep data in Portainer's folder (${portainerFolder}), and this app deploys from Git, so Cerebro can't point it at a new folder. Move that data and use absolute paths in the repo first.`);
      } else if (appRow?.compose && !appRow.compose.includes(portainerFolder)) {
        fail('folder', "Data in Portainer's folder", `Containers keep data in ${portainerFolder}, but the app's compose doesn't point there. Re-import the stack, or fix the app's bind paths, before adopting.`);
      } else if (ssh) {
        const res = await runSsh(ssh, `if [ -e ${shellQuote(copyTo)} ]; then ls -A ${shellQuote(copyTo)} | head -n 1; fi`, undefined, 30_000).catch(() => null);
        if (res && res.code === 0 && res.stdout.trim()) fail('folder', "Data in Portainer's folder", `${copyTo} already has files in it (an earlier attempt?). Move it away first.`);
        else ok('folder', "Data in Portainer's folder", `Copied to ${copyTo} before Portainer deletes it`);
      }
    }

    // Safety backup.
    const repoTargets = (await this.targets.list().catch(() => [])).map((t) => ({ id: t.id, name: t.name, helperImage: t.helperImage }));
    const policy = summary.target
      ? await this.prisma.stackBackupPolicy.findUnique({ where: { connectorInstanceId_stackName: { connectorInstanceId: summary.target.instanceId, stackName: project } } }).catch(() => null)
      : null;
    let repoTargetId = policy?.targetId ?? input.repoTargetId ?? repoTargets[0]?.id ?? null;
    if (!repoTargets.some((t) => t.id === repoTargetId)) repoTargetId = repoTargets[0]?.id ?? null;
    if (!repoTargets.length) fail('backup', 'Safety backup', 'Add a backup repository (Stack Backup → Repositories) first. Adopt backs the stack up before it changes anything.');
    else if (policy) ok('backup', 'Safety backup', 'Uses the stack\'s own backup policy');
    else ok('backup', 'Safety backup', `One-off backup to ${repoTargets.find((t) => t.id === repoTargetId)?.name ?? 'the repository'}`);

    if (stack.GitConfig?.URL) warn('git', 'Git stack', 'If the adopt rolls back, the stack goes back to Portainer as a web-editor stack (same compose), not linked to Git.');

    const plan: PortainerAdoptPlan = {
      instanceId,
      stackId: stack.Id,
      stackName: stack.Name,
      project,
      appId: app.id,
      appName: app.name,
      target: summary.target ? { instanceId: summary.target.instanceId, name: summary.target.name } : null,
      repoTargets: repoTargets.map(({ id, name }) => ({ id, name })),
      repoTargetId,
      hasBackupPolicy: !!policy,
      containers: inspection?.containers.length ?? 0,
      volumes: (inspection?.volumes ?? []).map((v) => v.name),
      portainerFolder,
      copyTo,
      ports: split.hostPorts,
      checks,
      canStart: !checks.some((c) => c.status === 'fail'),
    };
    return {
      plan, api, stack, originalCompose, inspection, docker, ssh, stacksDir, app,
      policyId: policy?.id ?? null,
      helperImage: repoTargets.find((t) => t.id === repoTargetId)?.helperImage ?? null,
    };
  }

  // ── Start ─────────────────────────────────────────────────────────

  async start(instanceId: string, stackId: number, input: PortainerAdoptInput, actor: Actor): Promise<PortainerAdoptRun> {
    if (this.busy) throw new BadRequestException('Another adopt is running. Adopt one stack at a time.');
    const p = await this.prepare(instanceId, stackId, input);
    if ((input.confirm ?? '').trim() !== p.stack.Name) throw new BadRequestException(`Type the stack name "${p.stack.Name}" to confirm.`);
    if (!p.plan.canStart) {
      throw new BadRequestException(`Adopt blocked: ${p.plan.checks.filter((c) => c.status === 'fail').map((c) => `${c.label}: ${c.detail ?? 'failed'}`).join(' · ')}`);
    }
    if (this.busy) throw new BadRequestException('Another adopt is running. Adopt one stack at a time.');

    // The compose to put the stack back with: Portainer's own, with its relative
    // binds pointed at the copy (Portainer's folder is gone after the delete).
    const savedCompose = this.rollbackCompose(p);
    const run = await this.prisma.replicatorAdoptRun.create({
      data: {
        appId: p.app.id,
        portainerInstanceId: instanceId,
        stackId: p.stack.Id,
        stackName: p.stack.Name,
        endpointId: p.stack.EndpointId,
        targetInstanceId: p.plan.target!.instanceId,
        project: p.plan.project,
        repoTargetId: p.plan.repoTargetId,
        step: 'checking',
        status: 'running',
        savedCompose,
        savedEnv: (p.stack.Env ?? []) as unknown as object,
        copiedFrom: p.plan.portainerFolder,
        copiedTo: p.plan.copyTo,
        actor: actor.actorEmail ?? actor.actorId ?? null,
      },
    });
    await this.audit.record({
      ...actor, action: 'replicator.adopt_started', target: p.stack.Name,
      meta: { runId: run.id, portainer: instanceId, stackId: p.stack.Id, host: p.plan.target?.name, appId: p.app.id },
    }).catch(() => undefined);
    this.busy = run.id;
    void this.execute(run.id, p, actor).finally(() => { this.busy = null; });
    return this.getRun(run.id);
  }

  /** Portainer's compose with relative binds resolved, and its folder swapped for the copy. */
  private rollbackCompose(p: Prepared): string {
    const from = p.plan.portainerFolder;
    const to = p.plan.copyTo;
    const byService = new Map<string, string>();
    const byTarget = new Map<string, Set<string>>();
    for (const c of p.inspection?.containers ?? []) {
      for (const m of c.mounts ?? []) {
        if (m.type !== 'bind' || !m.source || !m.destination) continue;
        const src = from && to ? movePath(m.source, from, to) : m.source;
        if (c.service) byService.set(`${c.service}\u0000${m.destination}`, src);
        const set = byTarget.get(m.destination) ?? new Set<string>();
        set.add(src);
        byTarget.set(m.destination, set);
      }
    }
    const { text } = rewriteRelativeBinds(p.originalCompose, (service, target) => {
      const t = target.replace(/\/+$/, '') || '/';
      const exact = service ? byService.get(`${service}\u0000${t}`) : undefined;
      if (exact) return exact;
      const any = byTarget.get(t);
      return any && any.size === 1 ? [...any][0] : undefined;
    });
    return from && to ? moveInCompose(text, from, to) : text;
  }

  // ── The run ───────────────────────────────────────────────────────

  private async execute(runId: string, p: Prepared, actor: Actor): Promise<void> {
    const started = Date.now();
    const log: string[] = [];
    const say = (line: string) => {
      log.push(`${new Date().toISOString()}  ${line}`);
      void this.patch(runId, { log: log.join('\n').slice(-MAX_LOG_CHARS) });
    };
    const step = (s: PortainerAdoptStep) => this.patch(runId, { step: s });
    const docker = p.docker!;
    const ssh = p.ssh!;
    const project = p.plan.project;
    let removed = false;
    let deploymentId: string | null = null;
    let cleanupPolicy: () => Promise<void> = async () => undefined;

    try {
      // 1. Safety backup (named volumes + anything in Portainer's folder).
      await step('backing-up');
      const policy = await this.ensurePolicy(p, say);
      cleanupPolicy = policy.cleanup;
      say('Backing up the stack before anything changes…');
      const snap = await this.backup(policy.policyId, p.originalCompose, say);
      await this.patch(runId, { snapshotId: snap });
      say(`Safety backup done (snapshot ${snap.slice(0, 8)}).`);

      // 2. Copy Portainer's folder out, and point the app at the copy.
      if (p.plan.portainerFolder && p.plan.copyTo) {
        await step('copying');
        await this.copyFolder(ssh, p.helperImage ?? 'restic/restic:latest', p.plan.portainerFolder, p.plan.copyTo, say);
        if (p.app.compose) {
          const next = moveInCompose(p.app.compose, p.plan.portainerFolder, p.plan.copyTo);
          await this.prisma.replicatorApp.update({ where: { id: p.app.id }, data: { compose: next } });
          say(`Pointed the app's bind mounts at ${p.plan.copyTo}.`);
        }
      }

      // 3. Hand-off: delete the stack in Portainer (compose down, keeps volumes).
      await step('removing');
      say(`Deleting "${p.stack.Name}" in Portainer (its containers stop now)…`);
      try {
        await p.api.deleteStack(p.stack.Id, p.stack.EndpointId);
      } catch (err) {
        const still = await p.api.stack(p.stack.Id).then(() => true).catch(() => false);
        if (still) {
          // Nothing was handed over; make sure the stack is up as it was.
          const n = await this.startProject(docker, project, say);
          if (n) say(`Started ${n} container(s) Portainer had stopped.`);
          throw new Error(`Portainer didn't delete the stack: ${msg(err)}. Nothing else was changed.`);
        }
        say(`Portainer reported an error (${msg(err)}), but the stack is gone there, so carrying on.`);
      }
      removed = true;
      await this.patch(runId, { portainerRemoved: true });
      const left = await this.projectContainers(docker, project);
      if (left.length) {
        say(`${left.length} container(s) were left behind by Portainer; removing them (volumes are kept).`);
        for (const c of left) await docker.removeContainer(c.Id).catch((e) => say(`Could not remove ${c.Names?.[0] ?? c.Id.slice(0, 12)}: ${msg(e)}`));
      }
      say('Deleted in Portainer.');

      // 4. The named volumes must have survived; restore any that didn't.
      await step('checking-volumes');
      const missing: string[] = [];
      for (const v of p.plan.volumes) if (!(await docker.volumeExists(v).catch(() => false))) missing.push(v);
      if (missing.length) {
        await step('restoring-volumes');
        say(`Portainer removed ${missing.length} volume(s): ${missing.join(', ')}. Restoring them from the safety backup…`);
        await this.restoreVolumes(p, snap, missing, say);
      } else if (p.plan.volumes.length) {
        say(`All ${p.plan.volumes.length} named volume(s) are still there.`);
      }

      // 5. Deploy with App Replicator under the same project name and values.
      await step('deploying');
      const split = deployValuesFrom(p.stack.Env ?? [], p.app.variables, p.app.fixedPorts);
      say(`Deploying "${project}" with App Replicator…`);
      const dep = await this.deployments.deploy(p.app.id, {
        dockerInstanceId: p.plan.target!.instanceId,
        name: p.stack.Name,
        values: split.values,
        secrets: split.secrets,
        ports: split.ports,
        extraEnv: split.extraEnv,
      }, actor);
      deploymentId = dep.id;
      await this.patch(runId, { deploymentId });
      const final = await this.waitDeployment(dep.id);
      if (!final || final.status !== 'deployed') {
        throw new Error(`The App Replicator deploy failed: ${final?.lastMessage ?? (final ? 'it is still running after 30 minutes' : 'the deployment disappeared')}`);
      }
      say('Deployed.');

      // 6. Health.
      await step('verifying');
      const health = await this.waitHealthy(docker, project, say);
      if (!health.ok && !health.degraded) throw new Error(`The stack didn't come up healthy: ${health.detail}`);
      if (!health.ok) say(`WARNING: everything is running, but not all health checks are green yet (${health.detail}). Keeping it; check the app.`);

      // Done: record it on the app, so the import list and app show it was adopted.
      if (p.app.importedFrom) {
        await this.prisma.replicatorApp.update({
          where: { id: p.app.id },
          data: { importedFrom: { ...p.app.importedFrom, adoptedAt: new Date().toISOString(), adoptedDeploymentId: deploymentId } as unknown as object },
        }).catch(() => undefined);
      }
      await cleanupPolicy();
      const doneMsg = `Adopted. "${p.stack.Name}" now runs as an App Replicator deployment on ${p.plan.target!.name}, with the same volumes and ports.` +
        `${p.plan.copyTo ? ` Data from Portainer's folder is in ${p.plan.copyTo}.` : ''}`;
      say(doneMsg);
      await this.finish(runId, started, log, { status: 'success', step: 'done', message: doneMsg });
      await this.audit.record({ ...actor, action: 'replicator.adopt', target: p.stack.Name, meta: { runId, deploymentId, snapshot: snap } }).catch(() => undefined);
      void this.logging.info('replicator', `[${project}] adopted from Portainer.`);
    } catch (err) {
      const reason = msg(err);
      say(`FAILED: ${reason}`);
      await cleanupPolicy();
      if (!removed) {
        // Portainer still runs it; only the app compose may have changed, which is harmless.
        await this.finish(runId, started, log, { status: 'error', step: 'failed', message: `${reason} The stack is still in Portainer.` });
      } else {
        await step('rolling-back');
        const back = await this.putBackInPortainer(runId, p.plan.project, deploymentId, say, actor);
        await this.finish(runId, started, log, back.ok
          ? { status: 'error', step: 'rolled-back', message: `${reason} Rolled back: the stack runs in Portainer again.` }
          : { status: 'error', step: 'failed', message: `${reason} Rolling back also failed (${back.message}). Use Put back in Portainer, or restore snapshot from Stack Backup.` });
      }
      await this.audit.record({ ...actor, action: 'replicator.adopt_failed', target: p.stack.Name, meta: { runId, error: reason.slice(0, 300), removed } }).catch(() => undefined);
      void this.logging.warn('replicator', `[${project}] adopt failed: ${reason.slice(0, 300)}`);
    }
  }

  /**
   * Put the stack back in Portainer: remove the new deployment if there is one
   * (compose down, volumes kept), then create the stack there again from the saved
   * compose + env, and wait for it to come up.
   */
  private async putBackInPortainer(runId: string, project: string, deploymentId: string | null, say: (l: string) => void, actor: Actor): Promise<{ ok: boolean; message: string }> {
    const row = await this.prisma.replicatorAdoptRun.findUnique({ where: { id: runId } });
    if (!row?.savedCompose) return { ok: false, message: 'no saved compose' };
    try {
      if (deploymentId && await this.prisma.replicatorDeployment.findUnique({ where: { id: deploymentId } })) {
        say('Removing the new App Replicator deployment (volumes are kept)…');
        // A deploy still in flight would race the teardown; give it a moment to settle.
        await this.waitDeployment(deploymentId, 5 * 60_000);
        const res = await this.deployments.remove(deploymentId, actor);
        say(res.message);
      }
      const { api: docker } = await this.access(row.targetInstanceId);
      const left = await this.projectContainers(docker, project);
      for (const c of left) await docker.removeContainer(c.Id).catch(() => undefined);

      const api = await this.portainer.clientFor(row.portainerInstanceId);
      const env = Array.isArray(row.savedEnv) ? (row.savedEnv as { name: string; value: string }[]) : [];
      say(`Creating "${row.stackName}" in Portainer again…`);
      const created = await api.createStandaloneStack(row.endpointId, row.stackName, row.savedCompose, env);
      await this.patch(runId, { newStackId: created?.Id ?? null, portainerRemoved: false });
      // The app should point at the stack as it is now, so a later adopt finds it.
      const app = await this.prisma.replicatorApp.findUnique({ where: { id: row.appId } });
      const src = app?.importedFrom as unknown as ReplicatorImportSource | null;
      if (app && src && created?.Id) {
        await this.prisma.replicatorApp.update({ where: { id: app.id }, data: { importedFrom: { ...src, stackId: created.Id } as unknown as object } }).catch(() => undefined);
      }
      say(`Back in Portainer as stack #${created?.Id ?? '?'}.`);
      const health = await this.waitHealthy(docker, project, say);
      say(health.ok ? 'It is running again.' : `It was created, but isn't healthy yet: ${health.detail}`);
      return { ok: true, message: 'put back' };
    } catch (err) {
      say(`Could not put it back in Portainer: ${msg(err)}`);
      return { ok: false, message: msg(err) };
    }
  }

  /** Manual Put back, for a run that failed (or was interrupted) after the delete. */
  async putBack(id: string, actor: Actor): Promise<PortainerAdoptRun> {
    const row = await this.prisma.replicatorAdoptRun.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Adopt run not found.');
    if (!canPutBack(row)) throw new BadRequestException('This run has nothing to put back: the stack was not deleted in Portainer, or it is already back.');
    if (this.busy) throw new BadRequestException('Another adopt is running. Try again when it finishes.');
    this.busy = id;
    try {
      const log = (row.log ?? '').split('\n').filter(Boolean);
      const say = (line: string) => {
        log.push(`${new Date().toISOString()}  ${line}`);
        void this.patch(id, { log: log.join('\n').slice(-MAX_LOG_CHARS) });
      };
      say('Put back in Portainer, started by hand.');
      await this.patch(id, { status: 'running', step: 'rolling-back' });
      const back = await this.putBackInPortainer(id, row.project, row.deploymentId, say, actor);
      await this.prisma.replicatorAdoptRun.update({
        where: { id },
        data: {
          status: 'error', step: back.ok ? 'rolled-back' : 'failed', finishedAt: new Date(), log: log.join('\n').slice(-MAX_LOG_CHARS),
          message: back.ok ? 'Put back: the stack runs in Portainer again.' : `Putting it back failed: ${back.message}`,
        },
      });
      await this.audit.record({ ...actor, action: 'replicator.adopt_put_back', target: row.stackName, meta: { runId: id, ok: back.ok } }).catch(() => undefined);
    } finally {
      this.busy = null;
    }
    return this.getRun(id);
  }

  // ── Steps ─────────────────────────────────────────────────────────

  /** The stack's own backup policy, or a one-off disabled one (deleted afterwards). */
  private async ensurePolicy(p: Prepared, say: (l: string) => void): Promise<{ policyId: string; cleanup: () => Promise<void> }> {
    const binds = (p.inspection?.binds ?? []).map((b) => b.path).filter((b) => p.plan.portainerFolder && (b === p.plan.portainerFolder || b.startsWith(`${p.plan.portainerFolder}/`)));
    if (p.policyId) {
      say('Using the stack\'s existing backup policy.');
      return { policyId: p.policyId, cleanup: async () => undefined };
    }
    const created = await this.prisma.stackBackupPolicy.create({
      data: {
        connectorInstanceId: p.plan.target!.instanceId,
        stackName: p.plan.project,
        targetId: p.plan.repoTargetId!,
        enabled: false, // never scheduled; it exists for this one backup
        frequency: 'off',
        quiesce: 'hot',
        transfer: 'direct',
        secretMode: 'raw', // the env is also kept on this run; restic encrypts the repo
        includeBinds: binds,
      },
    });
    return { policyId: created.id, cleanup: async () => { await this.prisma.stackBackupPolicy.delete({ where: { id: created.id } }).catch(() => undefined); } };
  }

  private async backup(policyId: string, compose: string, say: (l: string) => void): Promise<string> {
    const run = await this.backups.startBackup(policyId, undefined, 'manual', compose);
    const final = await this.poll(() => this.prisma.stackBackupRun.findUnique({ where: { id: run.id } }), BACKUP_TIMEOUT_MS);
    if (!final || (final.status !== 'success' && final.status !== 'partial') || !final.snapshotId) {
      tail(final?.log, say, 'backup');
      throw new Error(`The safety backup failed: ${final?.message ?? 'no snapshot was made'}. Nothing was changed.`);
    }
    if (final.status === 'partial') {
      tail(final.log, say, 'backup');
      throw new Error('The safety backup is incomplete (some files could not be read). Nothing was changed; fix the backup (Stack Backup shows which files) and try again.');
    }
    return final.snapshotId;
  }

  /**
   * Copy Portainer's stack folder to `to` on the host with a throwaway container
   * (the host's own Docker, so no sudo is needed), then compare file counts.
   */
  private async copyFolder(ssh: SshConfig, image: string, from: string, to: string, say: (l: string) => void): Promise<void> {
    say(`Copying ${from} → ${to}…`);
    const res = await runHelper({
      ssh, image, entrypoint: 'sh', env: {},
      mounts: [{ source: from, dest: '/from', kind: 'bind', readOnly: true }, { source: to, dest: '/to', kind: 'bind', readOnly: false }],
      args: ['-c', 'cp -a /from/. /to/ && echo "from=$(find /from | wc -l) to=$(find /to | wc -l)"'],
      timeoutMs: 60 * 60_000,
    });
    if (res.code !== 0) throw new Error(`Copying Portainer's folder failed: ${(res.stderr || res.stdout).trim().slice(-500) || `exit ${res.code}`}. Nothing in Portainer was changed.`);
    const m = /from=(\d+)\s+to=(\d+)/.exec(res.stdout);
    if (!m || Number(m[2]) < Number(m[1])) throw new Error(`The copy looks incomplete (${m ? `${m[2]} of ${m[1]} entries` : 'no count'}). Nothing in Portainer was changed.`);
    say(`Copied ${m[1]} file(s) and folder(s).`);
  }

  private async restoreVolumes(p: Prepared, snapshotId: string, volumes: string[], say: (l: string) => void): Promise<void> {
    const run = await this.restores.start({
      targetId: p.plan.repoTargetId!,
      snapshotId,
      destInstanceId: p.plan.target!.instanceId,
      destStackName: p.plan.project,
      mode: 'data',
      deploy: false,
      force: true,
      volumes,
    });
    const final = await this.poll(() => this.prisma.stackRestoreRun.findUnique({ where: { id: run.id } }), RESTORE_TIMEOUT_MS);
    if (!final || final.status !== 'success') {
      tail(final?.log, say, 'restore');
      throw new Error(`Restoring the volumes failed: ${final?.message ?? 'unknown error'}`);
    }
    say(`Restored ${final.volumes} volume(s) from the safety backup.`);
  }

  private async waitDeployment(id: string, timeoutMs = DEPLOY_TIMEOUT_MS) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const row = await this.prisma.replicatorDeployment.findUnique({ where: { id } });
      if (!row || (row.status !== 'pending' && row.status !== 'updating')) return row;
      if (Date.now() > deadline) return row;
      await sleep(POLL_MS);
    }
  }

  /** Every container running (and healthy, where it has a check), twice in a row. */
  private async waitHealthy(api: DockerApi, project: string, say: (l: string) => void): Promise<{ ok: boolean; degraded: boolean; detail: string }> {
    const deadline = Date.now() + HEALTH_TIMEOUT_MS;
    let streak = 0;
    let last = 'no containers yet';
    let allUp = false;
    while (Date.now() < deadline) {
      await sleep(5000);
      const cs = await this.projectContainers(api, project).catch(() => null);
      if (!cs?.length) { last = 'no containers'; allUp = false; continue; }
      let healthy = true;
      let up = true;
      const states: string[] = [];
      for (const c of cs) {
        const name = (c.Names ?? [])[0]?.replace(/^\//, '') ?? c.Id.slice(0, 12);
        const ins = await api.inspectContainer(c.Id).catch(() => null);
        const hs = ins?.State?.Health?.Status;
        const running = ins?.State?.Running ?? c.State === 'running';
        const cleanExit = !running && ins?.State?.Status === 'exited' && !!c.Status?.includes('(0)');
        if (!(hs ? hs === 'healthy' : running || cleanExit)) healthy = false;
        if (!(running || cleanExit)) up = false;
        states.push(`${name}=${hs ?? (running ? 'running' : c.State ?? '?')}`);
      }
      last = states.join(', ');
      allUp = up;
      if (healthy) { if (++streak >= 2) return { ok: true, degraded: false, detail: last }; }
      else { streak = 0; say(`Waiting: ${last}`); }
    }
    return { ok: false, degraded: allUp, detail: `not all healthy after ${HEALTH_TIMEOUT_MS / 1000}s (${last})` };
  }

  private projectContainers(api: DockerApi, project: string) {
    return api.listContainers(true).then((cs) => cs.filter((c) => (c.Labels ?? {})['com.docker.compose.project'] === project));
  }

  private async startProject(api: DockerApi, project: string, say: (l: string) => void): Promise<number> {
    const cs = (await this.projectContainers(api, project).catch(() => []))
      .filter((c) => !RUNNING.has(c.State ?? ''))
      .sort((a, b) => (a.Created ?? 0) - (b.Created ?? 0));
    let n = 0;
    for (const c of cs) {
      try { await api.startContainer(c.Id); n++; } catch (e) { say(`Could not start ${(c.Names ?? [])[0] ?? c.Id.slice(0, 12)}: ${msg(e)}`); }
    }
    return n;
  }

  // ── Runs ──────────────────────────────────────────────────────────

  async listRuns(limit = 20): Promise<PortainerAdoptRun[]> {
    const rows = await this.prisma.replicatorAdoptRun.findMany({ orderBy: { startedAt: 'desc' }, take: Math.min(Math.max(limit, 1), 100) });
    const names = await this.names(rows);
    return rows.map((r) => this.dto(r, names));
  }

  async getRun(id: string): Promise<PortainerAdoptRun> {
    const row = await this.prisma.replicatorAdoptRun.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Adopt run not found.');
    const names = await this.names([row]);
    return { ...this.dto(row, names), log: row.log };
  }

  private async names(rows: ReplicatorAdoptRun[]): Promise<{ hosts: Map<string, string>; apps: Map<string, string> }> {
    const [hosts, apps] = await Promise.all([
      this.prisma.connectorInstance.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.targetInstanceId))] } }, select: { id: true, name: true } }),
      this.prisma.replicatorApp.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.appId))] } }, select: { id: true, name: true } }),
    ]);
    return { hosts: new Map(hosts.map((h) => [h.id, h.name])), apps: new Map(apps.map((a) => [a.id, a.name])) };
  }

  private dto(r: ReplicatorAdoptRun, names: { hosts: Map<string, string>; apps: Map<string, string> }): PortainerAdoptRun {
    return {
      id: r.id,
      appId: r.appId,
      appName: names.apps.get(r.appId),
      deploymentId: r.deploymentId,
      portainerInstanceId: r.portainerInstanceId,
      stackId: r.stackId,
      stackName: r.stackName,
      targetInstanceId: r.targetInstanceId,
      targetName: names.hosts.get(r.targetInstanceId),
      project: r.project,
      step: r.step as PortainerAdoptStep,
      status: r.status as PortainerAdoptRun['status'],
      message: r.message,
      snapshotId: r.snapshotId,
      copiedFrom: r.copiedFrom,
      copiedTo: r.copiedTo,
      portainerRemoved: r.portainerRemoved,
      canPutBack: canPutBack(r),
      durationMs: r.durationMs,
      startedAt: r.startedAt.toISOString(),
      finishedAt: r.finishedAt?.toISOString() ?? null,
    };
  }

  // ── Helpers ───────────────────────────────────────────────────────

  private async access(instanceId: string) {
    const ctx = await this.instances.contextFor(await this.instances.get(instanceId));
    return hostAccess(ctx, this.dockerStacks);
  }

  private async poll<T extends { status: string }>(get: () => Promise<T | null>, timeoutMs: number): Promise<T | null> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const row = await get();
      if (row && row.status !== 'running') return row;
      if (Date.now() > deadline) return row;
      await sleep(POLL_MS);
    }
  }

  private async patch(id: string, data: Record<string, unknown>): Promise<void> {
    await this.prisma.replicatorAdoptRun.update({ where: { id }, data }).catch(() => undefined);
  }

  private async finish(id: string, started: number, log: string[], data: { status: string; step: PortainerAdoptStep; message: string }): Promise<void> {
    await this.prisma.replicatorAdoptRun.update({
      where: { id },
      data: { ...data, durationMs: Date.now() - started, finishedAt: new Date(), log: log.join('\n').slice(-MAX_LOG_CHARS) },
    }).catch(() => undefined);
  }
}

/** A run whose stack was deleted in Portainer, isn't back, and didn't succeed. */
function canPutBack(r: { status: string; portainerRemoved: boolean; newStackId: number | null; savedCompose: string | null }): boolean {
  return r.status === 'error' && r.portainerRemoved && r.newStackId == null && !!r.savedCompose;
}

function tail(text: string | null | undefined, say: (l: string) => void, label: string): void {
  const lines = (text ?? '').trim().split('\n').filter(Boolean).slice(-12);
  if (!lines.length) return;
  say(`— ${label} log (last ${lines.length} lines) —`);
  for (const l of lines) say(l);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
