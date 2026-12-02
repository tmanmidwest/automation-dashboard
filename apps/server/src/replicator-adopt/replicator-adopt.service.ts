import { randomUUID } from 'crypto';
import { BadRequestException, Injectable, NotFoundException, type OnModuleInit } from '@nestjs/common';
import type {
  PortainerAdoptCheck, PortainerAdoptInput, PortainerAdoptMode, PortainerAdoptPlan, PortainerAdoptQueueInput,
  PortainerAdoptRun, PortainerAdoptStep, ReplicatorFixedPort, ReplicatorFoundRoute, ReplicatorImportSource, ReplicatorVariable,
} from '@cerebro/shared';
import type { ReplicatorAdoptRun } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../logging/audit.service';
import { LoggingService } from '../logging/logging.service';
import { ConnectorInstanceService } from '../connectors/connector-instance.service';
import { DockerStackService } from '../connectors/docker/docker-stack.service';
import type { DockerApi, DockerInfo } from '../connectors/docker/docker-api';
import { remotePlatforms } from '../connectors/docker/docker-registry';
import { normalizeArch } from '../stack-backup/image-platform';
import { runSsh, shellQuote, type SshConfig } from '../connectors/docker/docker-ssh';
import type { PortainerApi, PortainerStack } from '../connectors/portainer/portainer-api';
import { PortainerImportService } from '../app-replicator/portainer-import.service';
import { DeploymentService } from '../app-replicator/deployment.service';
import { PortAllocatorService } from '../app-replicator/port-allocator.service';
import { IngressService } from '../app-replicator/ingress.service';
import { dockerTargetFrom } from '../app-replicator/docker-target';
import { rewriteRelativeBinds } from '../app-replicator/portainer-compose';
import { StackBackupService } from '../stack-backup/stack-backup.service';
import { StackRestoreService } from '../stack-backup/stack-restore.service';
import { BackupTargetService } from '../stack-backup/backup-target.service';
import { hostAccess, NO_SSH_REASON } from '../stack-backup/docker-host';
import { inspectStack, type StackInspection } from '../stack-backup/stack-inspect';
import { runHelper } from '../stack-backup/helper-runner';
import { checkImages, databaseCheck, roomCheck, servicesWithBuild, type Platform } from './move-fit';
import { deployValuesFrom, isPlumbingBind, moveInCompose, movePath, portainerFolderOf, projectName } from './adopt-plan';

const MAX_LOG_CHARS = 64 * 1024;
const POLL_MS = 3000;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timed out')), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

/**
 * The platforms a tag is published for, asked through the new host's daemon first (its
 * own registry logins, the same path its pull takes), else straight from the registry
 * (a socket proxy may block /distribution). Null when neither answers.
 */
async function platformsOn(api: DockerApi, ref: string): Promise<Platform[] | null> {
  try {
    const r = await withTimeout(api.distributionInspect(ref), 15_000);
    if (r.Platforms?.length) return r.Platforms;
  } catch { /* fall back to the registry */ }
  return withTimeout(remotePlatforms(ref), 20_000).catch(() => null);
}
const BACKUP_TIMEOUT_MS = 6 * 60 * 60 * 1000;
const RESTORE_TIMEOUT_MS = 6 * 60 * 60 * 1000;
const DEPLOY_TIMEOUT_MS = 30 * 60_000;
const HEALTH_TIMEOUT_MS = 5 * 60_000;
const RUNNING = new Set(['running', 'restarting']);
const MAX_QUEUE = 20;

type Actor = { actorId?: string; actorEmail?: string };
type Say = (line: string) => void;
type PlanInput = { appId?: string; repoTargetId?: string; destInstanceId?: string | null; copyBinds?: boolean; unmanagedRoutes?: string[] };

/** A Docker host as the adopt needs it. */
interface Host {
  instanceId: string;
  name: string;
  api: DockerApi;
  ssh: SshConfig | null;
  stacksDir: string;
}

/** Everything a run needs, worked out (and checked) before anything changes. */
interface Prepared {
  plan: PortainerAdoptPlan;
  api: PortainerApi;
  stack: PortainerStack;
  originalCompose: string;
  inspection: StackInspection | null;
  src: Host | null;
  dest: Host | null;
  app: { id: string; name: string; compose: string | null; variables: ReplicatorVariable[]; fixedPorts: ReplicatorFixedPort[]; importedFrom: ReplicatorImportSource | null };
  policyId: string | null;
  helperImage: string | null;
  /** Existing CF/NPM routes to the stack, and the keys to link to the deployment afterwards. */
  routes: ReplicatorFoundRoute[];
  manageRoutes: Set<string>;
}

/**
 * Adopt a Portainer stack (docs/portainer-import.md, steps 2 and 3): App
 * Replicator runs it from now on instead of Portainer, under the same project
 * name, so the named volumes carry over.
 *
 * In place (same host). Portainer's delete runs `docker compose down` on the
 * project and removes its stack folder, and the ports must be free for the new
 * deployment, so: safety backup → copy Portainer's folder out → delete in
 * Portainer → check the volumes survived (restore from the backup if not) →
 * deploy → health check. A failure after the delete removes the deployment and
 * creates the stack in Portainer again from the saved compose + env.
 *
 * Move (onto another Cerebro Docker host). The source is stopped, backed up and
 * restored onto the new host (Portainer's folder to `<stacksDir>/<project>-data`),
 * deployed and health-checked there, and only then deleted in Portainer. A
 * failure removes the new deployment and starts the source again, so Portainer
 * never loses the stack.
 *
 * Several stacks can be queued; they run one by one and the queue stops at the
 * first failure.
 */
@Injectable()
export class ReplicatorAdoptService implements OnModuleInit {
  /** One adopt (or queue) at a time, across the whole server. */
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
    private readonly ingress: IngressService,
  ) {}

  /** A run stranded by a restart can't finish; settle it so the way back is offered. */
  async onModuleInit(): Promise<void> {
    await this.prisma.replicatorAdoptRun.updateMany({
      where: { status: 'running' },
      data: {
        status: 'error', step: 'failed', finishedAt: new Date(),
        message: 'Interrupted by a server restart. Use Put back (in Portainer, or start the old stack again for a move), or check that the new deployment is running.',
      },
    }).catch(() => undefined);
    await this.prisma.replicatorAdoptRun.updateMany({
      where: { status: 'queued' },
      data: { status: 'error', step: 'skipped', finishedAt: new Date(), message: 'Not started: the queue was interrupted by a server restart.' },
    }).catch(() => undefined);
  }

  // ── Plan ──────────────────────────────────────────────────────────

  async plan(instanceId: string, stackId: number, input: PlanInput = {}): Promise<PortainerAdoptPlan> {
    return (await this.prepare(instanceId, stackId, input)).plan;
  }

  private async prepare(instanceId: string, stackId: number, input: PlanInput): Promise<Prepared> {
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
    if (summary.changedSinceImport === 'compose') {
      fail('drift', 'Unchanged since import', "The compose was edited in Portainer after you imported it. Open the stack in Import from Portainer and choose Update app, so Cerebro deploys what Portainer runs now.");
    } else if (summary.changedSinceImport === 'env') {
      ok('drift', 'Unchanged since import', 'Only env values changed in Portainer; the adopt uses the current ones.');
    }

    // The Portainer environment: Portainer must reach it to delete or put back
    // the stack, and Cerebro must be sure which of its hosts it is.
    const env = summary.environment;
    if (env.kind === 'missing') fail('environment', 'Portainer environment', `Portainer didn't return environment ${summary.endpointId} (deleted, or the API token can't see it), so it couldn't remove or put back the stack.`);
    else if (env.up === false) fail('environment', 'Portainer environment', `Portainer reports "${summary.endpointName}" as down. Bring it back up in Portainer first.`);
    else if (summary.sharedHostWith?.length) warn('environment', 'Portainer environment', `"${summary.endpointName}" maps to ${summary.target?.name ?? 'the same host'}, as ${summary.sharedHostWith.length > 1 ? 'do' : 'does'} ${summary.sharedHostWith.join(', ')}. Make sure that's really the host this stack runs on.`);
    else if (summary.target?.matchedBy === 'host') warn('environment', 'Portainer environment', `"${summary.endpointName}" was matched to ${summary.target.name} by address only (Portainer couldn't confirm the Docker engine).`);
    else ok('environment', 'Portainer environment', `${summary.endpointName}${env.kind === 'local' ? " (Portainer's own host)" : env.address ? ` (${env.address})` : ''}`);
    if (summary.nameClashWith) fail('clash', 'Only stack with this name on the host', `${summary.nameClashWith} would run as the same project on ${summary.target?.name ?? 'this host'}. Rename one in Portainer first.`);

    // The hosts: where it runs now, and where it will run.
    const project = projectName(stack.Name);
    const hostList = await this.deployableHosts();
    let src: Host | null = null;
    if (!summary.target) fail('host', 'Host in Cerebro', `Portainer environment "${summary.endpointName}" doesn't match any of Cerebro's Docker connectors.`);
    else {
      src = await this.host(summary.target.instanceId);
      if (!src.ssh || !summary.target.deployable) fail('host', 'Host in Cerebro', `${summary.target.name}: ${NO_SSH_REASON}`);
      else ok('host', 'Host in Cerebro', summary.target.name);
    }
    const mode: PortainerAdoptMode = input.destInstanceId && input.destInstanceId !== summary.target?.instanceId ? 'move' : 'in-place';
    let dest: Host | null = src;
    if (mode === 'move') {
      dest = await this.host(input.destInstanceId!).catch(() => null);
      if (!dest) fail('dest', 'New host', 'That host is not one of Cerebro\'s Docker connectors.');
      else if (!dest.ssh) fail('dest', 'New host', `${dest.name}: ${NO_SSH_REASON}`);
      else ok('dest', 'New host', dest.name);
    }

    // The running stack, under the name the deployment will use.
    let inspection: StackInspection | null = null;
    if (src) {
      inspection = await inspectStack(src.api, project).catch(() => null);
      if (!inspection) {
        const raw = await inspectStack(src.api, stack.Name).catch(() => null);
        if (raw) fail('project', 'Same project name', `The stack runs as project "${stack.Name}", which App Replicator can't name a deployment. Adopt needs the names to match so the volumes carry over.`);
        else if (summary.status === 'inactive') fail('running', 'Stack running', 'The stack is stopped in Portainer. Start it there first, so Cerebro can see what it uses.');
        else fail('running', 'Stack running', `No containers of "${project}" were found on ${src.name}.`);
      } else {
        const down = inspection.containers.filter((c) => !RUNNING.has(c.state ?? ''));
        if (down.length) warn('running', 'Stack running', `${down.length} of ${inspection.containers.length} container(s) aren't running (${down.map((c) => c.name).join(', ')}). They'll be judged the same way after the adopt.`);
        else ok('running', 'Stack running', `${inspection.containers.length} container(s)`);
      }
    }

    // Name clash on the host it will run on.
    if (dest) {
      const clash = await this.prisma.replicatorDeployment.findFirst({ where: { dockerInstanceId: dest.instanceId, project } });
      if (clash) fail('name', 'Name free in App Replicator', `A deployment named "${project}" already exists on ${dest.name}.`);
      if (mode === 'move') {
        const there = (await dest.api.listContainers(true).catch(() => [])).filter((c) => (c.Labels ?? {})['com.docker.compose.project'] === project);
        if (there.length) fail('name', 'Name free on the new host', `${dest.name} already runs a stack named "${project}" (${there.length} container(s)).`);
        const vols = (inspection?.volumes ?? []).map((v) => v.name);
        const existing: string[] = [];
        for (const v of vols) if (await dest.api.volumeExists(v).catch(() => false)) existing.push(v);
        if (existing.length) warn('volumes', 'Volumes on the new host', `${existing.join(', ')} already exist on ${dest.name} and will be overwritten with this stack's data.`);
      }
    }

    // Values: what Portainer runs it with must satisfy the app's schema.
    const split = deployValuesFrom(stack.Env ?? [], app.variables, app.fixedPorts);
    if (split.missing.length) fail('values', 'Values', `Portainer has no value for ${split.missing.join(', ')}, which the app requires.`);
    else if (appRow) ok('values', 'Values', `${(stack.Env ?? []).length} env value(s) carried over as they are`);

    // Ports: the same host ports. In place, only this stack may hold them; on a new host, nothing may.
    if (dest?.ssh && split.hostPorts.length) {
      const used = new Set(await this.ports.usedPorts(dest.ssh).catch(() => [] as number[]));
      const own = new Set<number>();
      if (mode === 'in-place') {
        for (const c of await dest.api.listContainers(true).catch(() => [])) {
          if ((c.Labels ?? {})['com.docker.compose.project'] !== project) continue;
          for (const p of c.Ports ?? []) if (p.PublicPort) own.add(p.PublicPort);
        }
      }
      const taken = split.hostPorts.filter((p) => used.has(p) && !own.has(p));
      if (taken.length) fail('ports', 'Ports', `Something else on ${dest.name} already uses ${taken.join(', ')}.`);
      else ok('ports', 'Ports', `Keeps ${split.hostPorts.join(', ')}`);
    }

    // Existing Cloudflare tunnel / NPM routes to the stack: carried along.
    let routes: ReplicatorFoundRoute[] = [];
    if (src && inspection) {
      const srcIp = await this.ingress.hostIpOf(src.instanceId).catch(() => '');
      const names = inspection.containers.flatMap((c) => [c.name.replace(/^\//, ''), c.service ?? '']).filter(Boolean);
      routes = await this.ingress.findRoutes({ hosts: [srcIp, src.ssh?.host ?? ''], ports: split.hostPorts, names }).catch(() => []);
    }
    const unmanaged = new Set((input.unmanagedRoutes ?? []).map(String));
    const manageRoutes = new Set(routes.filter((r) => !unmanaged.has(r.key) && !r.byName && !r.path && !r.linkedElsewhere && !r.linkedIngressId).map((r) => r.key));
    if (routes.length) {
      const name = (r: ReplicatorFoundRoute) => `${r.hostname}${r.path ?? ''}`;
      const byName = routes.filter((r) => r.byName);
      const elsewhere = routes.filter((r) => r.linkedElsewhere);
      const movable = routes.filter((r) => !r.byName && !r.linkedElsewhere);
      const parts: string[] = [];
      if (movable.length) {
        parts.push(mode === 'move'
          ? `${movable.map(name).join(', ')} ${movable.length > 1 ? 'are' : 'is'} re-pointed to ${dest?.name ?? 'the new host'} once it's healthy (back again if the move rolls back).`
          : `${movable.map(name).join(', ')} already ${movable.length > 1 ? 'point' : 'points'} here and stay${movable.length > 1 ? '' : 's'} as ${movable.length > 1 ? 'they are' : 'it is'}.`);
        if (manageRoutes.size) parts.push(`${manageRoutes.size} become${manageRoutes.size > 1 ? '' : 's'} the deployment's own route${manageRoutes.size > 1 ? 's' : ''} (removing the deployment would then remove ${manageRoutes.size > 1 ? 'them' : 'it'}).`);
      }
      if (byName.length) parts.push(`${byName.map((r) => `${name(r)} → ${r.upstreamHost}:${r.port}`).join(', ')} ${byName.length > 1 ? 'point' : 'points'} at a container name${mode === 'move' ? `, which won't follow the move: change ${byName.length > 1 ? 'them' : 'it'} to ${dest?.name ?? 'the new host'}'s address afterwards` : ''}.`);
      if (elsewhere.length) parts.push(`${elsewhere.map((r) => `${name(r)} (${r.linkedElsewhere})`).join(', ')} already belong${elsewhere.length > 1 ? '' : 's'} to another deployment and ${elsewhere.length > 1 ? 'are' : 'is'} left alone.`);
      const status = (mode === 'move' && byName.length) || elsewhere.length ? 'warn' : 'ok';
      checks.push({ id: 'routes', label: 'Tunnel and proxy routes', status, detail: parts.join(' ') });
    } else if (src) {
      ok('routes', 'Tunnel and proxy routes', 'No Cloudflare tunnel or NPM route points at this stack.');
    }

    // Will it work there? Images for the new CPU, images built on the old host,
    // database files across CPU types (room on the new host comes after the binds).
    let destInfo: DockerInfo | null = null;
    if (mode === 'move' && src && dest && inspection) {
      const [a, b] = await Promise.all([src.api.info().catch(() => null), dest.api.info().catch(() => null)]);
      destInfo = b;
      const sp = normalizeArch(a?.Architecture), dp = normalizeArch(b?.Architecture);
      const fit = await checkImages(inspection.images, {
        buildable: servicesWithBuild(appRow?.compose || originalCompose),
        src: { name: src.name, platform: sp },
        dest: { name: dest.name, platform: dp },
        platformsFor: (ref) => platformsOn(dest.api, ref),
      });
      const add = (id: string, label: string, c: { status: 'ok' | 'warn' | 'fail'; detail: string }) => checks.push({ id, label, status: c.status, detail: c.detail });
      add('images-local', 'Images reachable from the new host', fit.local);
      if (fit.arch) add('arch', 'Images for the new CPU', fit.arch);
      else if (!sp || !dp) warn('arch', 'Images for the new CPU', "Couldn't read one host's CPU type, so images weren't checked against it.");
      const crossArch = !!sp && !!dp && (sp.architecture !== dp.architecture || (sp.variant ?? '') !== (dp.variant ?? ''));
      const db = databaseCheck(inspection.containers, crossArch);
      if (db) add('database', 'Database files across CPU types', db);
    }

    // Portainer's folder: data under it goes with the stack, so it's copied out.
    const bindPaths = (inspection?.binds ?? []).map((b) => b.path);
    const portainerFolder = portainerFolderOf(bindPaths, stack.Id);
    const copyTo = portainerFolder && dest ? `${dest.stacksDir.replace(/\/+$/, '')}/${project}-data` : null;
    if (portainerFolder && copyTo && dest) {
      if (appRow && !appRow.compose) {
        fail('folder', "Data in Portainer's folder", `Containers keep data in Portainer's folder (${portainerFolder}), and this app deploys from Git, so Cerebro can't point it at a new folder. Move that data and use absolute paths in the repo first.`);
      } else if (appRow?.compose && !appRow.compose.includes(portainerFolder)) {
        fail('folder', "Data in Portainer's folder", `Containers keep data in ${portainerFolder}, but the app's compose doesn't point there. Update the app from Import from Portainer, or fix its bind paths, before adopting.`);
      } else if (dest.ssh) {
        const res = await runSsh(dest.ssh, `if [ -e ${shellQuote(copyTo)} ]; then ls -A ${shellQuote(copyTo)} | head -n 1; fi`, undefined, 30_000).catch(() => null);
        if (res && res.code === 0 && res.stdout.trim()) fail('folder', "Data in Portainer's folder", `${copyTo} on ${dest.name} already has files in it (an earlier attempt?). Move it away first.`);
        else ok('folder', "Data in Portainer's folder", `${mode === 'move' ? 'Restored' : 'Copied'} to ${copyTo}${mode === 'move' ? ` on ${dest.name}` : ' before Portainer deletes it'}`);
      }
    }

    // Move: other bind folders must exist on the new host, or be copied there.
    const otherBinds = mode === 'move'
      ? bindPaths.filter((b) => !(portainerFolder && (b === portainerFolder || b.startsWith(`${portainerFolder}/`))) && !isPlumbingBind(b))
      : [];
    const copyBinds = mode === 'move' && !!input.copyBinds;
    if (otherBinds.length && dest?.ssh) {
      if (copyBinds) ok('binds', 'Bind folders', `${otherBinds.length} copied to the same paths on ${dest.name}: ${otherBinds.join(', ')}`);
      else {
        const missing: string[] = [];
        for (const b of otherBinds) {
          const r = await runSsh(dest.ssh, `[ -e ${shellQuote(b)} ] && echo yes || echo no`, undefined, 30_000).catch(() => null);
          if (r && r.stdout.trim() === 'no') missing.push(b);
        }
        if (missing.length) fail('binds', 'Bind folders', `${missing.join(', ')} ${missing.length > 1 ? "don't" : "doesn't"} exist on ${dest.name}. Tick "Copy bind folders" to bring them along, or create them there (a NAS share, for example).`);
        else ok('binds', 'Bind folders', `Already on ${dest.name} (not copied): ${otherBinds.join(', ')}`);
      }
    }

    // Room on the new host: volumes land in Docker's data folder, folders in the stacks folder.
    if (mode === 'move' && src && dest?.ssh && inspection) {
      const room = await this.roomOnDest(src, dest, destInfo, inspection, [
        ...(portainerFolder ? [portainerFolder] : []),
        ...(copyBinds ? otherBinds : []),
      ]);
      if (room.disk) checks.push({ id: 'disk', label: `Disk on ${dest.name}`, status: room.disk.status, detail: room.disk.detail });
      if (room.memory) checks.push({ id: 'memory', label: `Memory on ${dest.name}`, status: room.memory.status, detail: room.memory.detail });
    }

    // Safety backup (in place) / the copy itself (move).
    const repoTargets = (await this.targets.list().catch(() => [])).map((t) => ({ id: t.id, name: t.name, helperImage: t.helperImage }));
    const policy = src
      ? await this.prisma.stackBackupPolicy.findUnique({ where: { connectorInstanceId_stackName: { connectorInstanceId: src.instanceId, stackName: project } } }).catch(() => null)
      : null;
    let repoTargetId = policy?.targetId ?? input.repoTargetId ?? repoTargets[0]?.id ?? null;
    if (!repoTargets.some((t) => t.id === repoTargetId)) repoTargetId = repoTargets[0]?.id ?? null;
    const label = mode === 'move' ? 'Backup (carries the data across)' : 'Safety backup';
    if (!repoTargets.length) fail('backup', label, 'Add a backup repository (Stack Backup → Repositories) first. Adopt backs the stack up before it changes anything.');
    else if (policy) {
      const want = [...(inspection?.binds ?? []).map((b) => b.path).filter((b) => portainerFolder && (b === portainerFolder || b.startsWith(`${portainerFolder}/`))), ...(copyBinds ? otherBinds : [])];
      const lacking = want.filter((b) => !(policy.includeBinds ?? []).includes(b));
      if (mode === 'move' && lacking.length) fail('backup', label, `The stack's backup policy doesn't capture ${lacking.join(', ')}, so they couldn't reach the new host. Add them to the policy (Stack Backup) first.`);
      else ok('backup', label, "Uses the stack's own backup policy");
    } else ok('backup', label, `One-off backup to ${repoTargets.find((t) => t.id === repoTargetId)?.name ?? 'the repository'}`);

    if (mode === 'in-place' && stack.GitConfig?.URL) warn('git', 'Git stack', 'If the adopt rolls back, the stack goes back to Portainer as a web-editor stack (same compose), not linked to Git.');
    if (mode === 'move' && (inspection?.volumes.length ?? 0) > 0) {
      ok('leftover', 'Old volumes', `The volumes stay on ${src?.name ?? 'the old host'} after the move (Portainer's delete doesn't remove them). Remove them there once you're happy.`);
    }

    const plan: PortainerAdoptPlan = {
      instanceId,
      stackId: stack.Id,
      stackName: stack.Name,
      project,
      appId: app.id,
      appName: app.name,
      source: summary.target ? { instanceId: summary.target.instanceId, name: summary.target.name } : null,
      target: dest ? { instanceId: dest.instanceId, name: dest.name } : null,
      mode,
      hosts: hostList.filter((h) => h.instanceId !== summary.target?.instanceId),
      otherBinds,
      copyBinds,
      repoTargets: repoTargets.map(({ id, name }) => ({ id, name })),
      repoTargetId,
      hasBackupPolicy: !!policy,
      containers: inspection?.containers.length ?? 0,
      volumes: (inspection?.volumes ?? []).map((v) => v.name),
      portainerFolder,
      copyTo,
      ports: split.hostPorts,
      routes,
      unmanagedRoutes: routes.filter((r) => !manageRoutes.has(r.key)).map((r) => r.key),
      checks,
      canStart: !checks.some((c) => c.status === 'fail'),
    };
    return {
      plan, api, stack, originalCompose, inspection, src, dest, app,
      policyId: policy?.id ?? null,
      helperImage: repoTargets.find((t) => t.id === repoTargetId)?.helperImage ?? null,
      routes,
      manageRoutes,
    };
  }

  // ── Start (one) ───────────────────────────────────────────────────

  async start(instanceId: string, stackId: number, input: PortainerAdoptInput, actor: Actor): Promise<PortainerAdoptRun> {
    if (this.busy) throw new BadRequestException('Another adopt is running. Adopt one stack at a time, or queue several.');
    const p = await this.prepare(instanceId, stackId, input);
    if ((input.confirm ?? '').trim() !== p.stack.Name) throw new BadRequestException(`Type the stack name "${p.stack.Name}" to confirm.`);
    if (!p.plan.canStart) throw new BadRequestException(`Adopt blocked: ${blockers(p.plan)}`);
    if (this.busy) throw new BadRequestException('Another adopt is running. Adopt one stack at a time, or queue several.');

    const run = await this.prisma.replicatorAdoptRun.create({ data: { ...this.runData(p, actor), status: 'running', step: 'checking' } });
    await this.audited(actor, 'replicator.adopt_started', p, run.id);
    this.busy = run.id;
    void this.execute(run.id, p, actor).finally(() => { this.busy = null; });
    return this.getRun(run.id);
  }

  // ── Queue ─────────────────────────────────────────────────────────

  /**
   * Adopt several stacks one after another. Every one is checked up front (all
   * must pass), then they run in order; each is checked again just before it
   * starts, and the queue stops at the first failure.
   */
  async startQueue(input: PortainerAdoptQueueInput, actor: Actor): Promise<PortainerAdoptRun[]> {
    const items = Array.isArray(input?.items) ? input.items : [];
    if (!items.length) throw new BadRequestException('Pick at least one stack.');
    if (items.length > MAX_QUEUE) throw new BadRequestException(`Queue at most ${MAX_QUEUE} stacks at a time.`);
    const keys = items.map((i) => `${i.instanceId}:${i.stackId}`);
    if (new Set(keys).size !== keys.length) throw new BadRequestException('A stack is in the queue twice.');
    const want = `adopt ${items.length}`;
    if ((input.confirm ?? '').trim().toLowerCase() !== want) throw new BadRequestException(`Type "${want}" to confirm.`);
    if (this.busy) throw new BadRequestException('Another adopt is running. Wait for it to finish.');

    const prepared: Prepared[] = [];
    const problems: string[] = [];
    for (const it of items) {
      const p = await this.prepare(it.instanceId, Number(it.stackId), { appId: it.appId, repoTargetId: input.repoTargetId, destInstanceId: it.destInstanceId, copyBinds: it.copyBinds, unmanagedRoutes: it.unmanagedRoutes });
      if (!p.plan.canStart) problems.push(`${p.stack.Name}: ${blockers(p.plan)}`);
      prepared.push(p);
    }
    // Two stacks landing on one host with the same project name would collide.
    const targets = prepared.map((p) => `${p.plan.target?.instanceId}/${p.plan.project}`);
    if (new Set(targets).size !== targets.length) problems.push('Two of these stacks would get the same name on the same host.');
    if (problems.length) throw new BadRequestException(`Queue blocked. ${problems.join(' · ')}`);
    if (this.busy) throw new BadRequestException('Another adopt is running. Wait for it to finish.');

    const batchId = randomUUID();
    const runs: ReplicatorAdoptRun[] = [];
    for (const [i, p] of prepared.entries()) {
      runs.push(await this.prisma.replicatorAdoptRun.create({
        data: { ...this.runData(p, actor), status: 'queued', step: 'queued', batchId, startedAt: new Date(Date.now() + i) },
      }));
    }
    await this.audit.record({
      ...actor, action: 'replicator.adopt_queued', target: prepared.map((p) => p.stack.Name).join(', '),
      meta: { batchId, count: runs.length },
    }).catch(() => undefined);
    this.busy = batchId;
    void this.runQueue(runs.map((r) => r.id), items, input.repoTargetId, actor).finally(() => { this.busy = null; });
    return Promise.all(runs.map((r) => this.getRun(r.id)));
  }

  private async runQueue(ids: string[], items: PortainerAdoptQueueInput['items'], repoTargetId: string | undefined, actor: Actor): Promise<void> {
    for (const [i, id] of ids.entries()) {
      const it = items[i];
      let p: Prepared | null = null;
      try {
        p = await this.prepare(it.instanceId, Number(it.stackId), { appId: it.appId, repoTargetId, destInstanceId: it.destInstanceId, copyBinds: it.copyBinds, unmanagedRoutes: it.unmanagedRoutes });
      } catch (err) {
        await this.patch(id, { status: 'error', step: 'failed', finishedAt: new Date(), message: `Could not check it before starting: ${msg(err)}` });
      }
      if (p && !p.plan.canStart) {
        await this.patch(id, { status: 'error', step: 'failed', finishedAt: new Date(), message: `Blocked when its turn came: ${blockers(p.plan)}` });
        p = null;
      }
      let good = false;
      if (p) {
        // Re-read state now: the saved compose and app may have moved on since queuing.
        await this.patch(id, { ...this.runData(p, actor), status: 'running', step: 'checking', startedAt: new Date() });
        await this.audited(actor, 'replicator.adopt_started', p, id);
        good = await this.execute(id, p, actor);
      }
      if (!good) {
        const rest = ids.slice(i + 1);
        if (rest.length) {
          await this.prisma.replicatorAdoptRun.updateMany({
            where: { id: { in: rest }, status: 'queued' },
            data: { status: 'error', step: 'skipped', finishedAt: new Date(), message: 'Skipped: an earlier stack in the queue failed. Nothing was changed for this one.' },
          }).catch(() => undefined);
        }
        return;
      }
    }
  }

  private runData(p: Prepared, actor: Actor) {
    return {
      appId: p.app.id,
      portainerInstanceId: p.plan.instanceId,
      stackId: p.stack.Id,
      stackName: p.stack.Name,
      endpointId: p.stack.EndpointId,
      targetInstanceId: p.plan.target!.instanceId,
      sourceInstanceId: p.plan.source?.instanceId ?? null,
      mode: p.plan.mode,
      copyBinds: p.plan.copyBinds,
      project: p.plan.project,
      repoTargetId: p.plan.repoTargetId,
      // The compose to put the stack back in Portainer with (in place only; a move never deletes first).
      savedCompose: p.plan.mode === 'in-place' ? this.rollbackCompose(p) : null,
      savedEnv: (p.stack.Env ?? []) as unknown as object,
      copiedFrom: p.plan.portainerFolder,
      copiedTo: p.plan.copyTo,
      previousCompose: p.app.compose,
      actor: actor.actorEmail ?? actor.actorId ?? null,
    };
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

  /** Run one prepared adopt to its end. True when it succeeded. */
  private async execute(runId: string, p: Prepared, actor: Actor): Promise<boolean> {
    const started = Date.now();
    const row = await this.prisma.replicatorAdoptRun.findUnique({ where: { id: runId } });
    const log: string[] = (row?.log ?? '').split('\n').filter(Boolean);
    const say: Say = (line) => {
      log.push(`${new Date().toISOString()}  ${line}`);
      void this.patch(runId, { log: log.join('\n').slice(-MAX_LOG_CHARS) });
    };
    const ctx = { runId, p, actor, say, log, started };
    return p.plan.mode === 'move' ? this.executeMove(ctx) : this.executeInPlace(ctx);
  }

  private async executeInPlace(c: { runId: string; p: Prepared; actor: Actor; say: Say; log: string[]; started: number }): Promise<boolean> {
    const { runId, p, actor, say, log, started } = c;
    const step = (s: PortainerAdoptStep) => this.patch(runId, { step: s });
    const host = p.src!;
    const project = p.plan.project;
    let removed = false;
    let deploymentId: string | null = null;
    let cleanupPolicy: () => Promise<void> = async () => undefined;

    try {
      // 1. Safety backup (named volumes + anything in Portainer's folder).
      await step('backing-up');
      const policy = await this.ensurePolicy(p, false, say);
      cleanupPolicy = policy.cleanup;
      say('Backing up the stack before anything changes…');
      const snap = await this.backup(policy.policyId, p.originalCompose, say);
      await this.patch(runId, { snapshotId: snap });
      say(`Safety backup done (snapshot ${snap.slice(0, 8)}).`);

      // 2. Copy Portainer's folder out, and point the app at the copy.
      if (p.plan.portainerFolder && p.plan.copyTo) {
        await step('copying');
        await this.copyFolder(host.ssh!, p.helperImage ?? 'restic/restic:latest', p.plan.portainerFolder, p.plan.copyTo, say);
        await this.repointApp(p, say);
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
          const n = await this.startProject(host.api, project, say);
          if (n) say(`Started ${n} container(s) Portainer had stopped.`);
          throw new Error(`Portainer didn't delete the stack: ${msg(err)}. Nothing else was changed.`);
        }
        say(`Portainer reported an error (${msg(err)}), but the stack is gone there, so carrying on.`);
      }
      removed = true;
      await this.patch(runId, { portainerRemoved: true });
      const left = await this.projectContainers(host.api, project);
      if (left.length) {
        say(`${left.length} container(s) were left behind by Portainer; removing them (volumes are kept).`);
        for (const x of left) await host.api.removeContainer(x.Id).catch((e) => say(`Could not remove ${x.Names?.[0] ?? x.Id.slice(0, 12)}: ${msg(e)}`));
      }
      say('Deleted in Portainer.');

      // 4. The named volumes must have survived; restore any that didn't.
      await step('checking-volumes');
      const missing: string[] = [];
      for (const v of p.plan.volumes) if (!(await host.api.volumeExists(v).catch(() => false))) missing.push(v);
      if (missing.length) {
        await step('restoring-volumes');
        say(`Portainer removed ${missing.length} volume(s): ${missing.join(', ')}. Restoring them from the safety backup…`);
        await this.restoreData(p, snap, { volumes: missing }, say);
      } else if (p.plan.volumes.length) {
        say(`All ${p.plan.volumes.length} named volume(s) are still there.`);
      }

      // 5–6. Deploy and check.
      deploymentId = await this.deployAndCheck(runId, p, say, actor);

      await this.markAdopted(p, deploymentId);
      const routeNote = await this.linkRoutes(p, deploymentId, say);
      await cleanupPolicy();
      const doneMsg = `Adopted. "${p.stack.Name}" now runs as an App Replicator deployment on ${host.name}, with the same volumes and ports.` +
        `${p.plan.copyTo ? ` Data from Portainer's folder is in ${p.plan.copyTo}.` : ''}${routeNote}`;
      say(doneMsg);
      await this.finish(runId, started, log, { status: 'success', step: 'done', message: doneMsg });
      await this.audit.record({ ...actor, action: 'replicator.adopt', target: p.stack.Name, meta: { runId, deploymentId, snapshot: snap, mode: 'in-place' } }).catch(() => undefined);
      void this.logging.info('replicator', `[${project}] adopted from Portainer.`);
      return true;
    } catch (err) {
      const reason = msg(err);
      say(`FAILED: ${reason}`);
      await cleanupPolicy();
      if (!removed) {
        // Portainer still runs it; only the app compose may have changed, which is harmless.
        await this.finish(runId, started, log, { status: 'error', step: 'failed', message: `${reason} The stack is still in Portainer.` });
      } else {
        await step('rolling-back');
        const back = await this.putBackInPortainer(runId, project, deploymentId, say, actor);
        await this.finish(runId, started, log, back.ok
          ? { status: 'error', step: 'rolled-back', message: `${reason} Rolled back: the stack runs in Portainer again.` }
          : { status: 'error', step: 'failed', message: `${reason} Rolling back also failed (${back.message}). Use Put back in Portainer, or restore the snapshot from Stack Backup.` });
      }
      await this.audit.record({ ...actor, action: 'replicator.adopt_failed', target: p.stack.Name, meta: { runId, error: reason.slice(0, 300), removed, mode: 'in-place' } }).catch(() => undefined);
      void this.logging.warn('replicator', `[${project}] adopt failed: ${reason.slice(0, 300)}`);
      return false;
    }
  }

  /**
   * Move: stop the source, back it up, restore onto the new host, deploy and
   * check there, and only then delete it in Portainer. Any failure before that
   * removes the new deployment and starts the source again.
   */
  private async executeMove(c: { runId: string; p: Prepared; actor: Actor; say: Say; log: string[]; started: number }): Promise<boolean> {
    const { runId, p, actor, say, log, started } = c;
    const step = (s: PortainerAdoptStep) => this.patch(runId, { step: s });
    const src = p.src!;
    const dest = p.dest!;
    const project = p.plan.project;
    let stopped = false;
    let deploymentId: string | null = null;
    let repointed = false;
    let routesMoved: ReplicatorFoundRoute[] = [];
    let destIp = '';
    let srcIp = '';
    let cleanupPolicy: () => Promise<void> = async () => undefined;

    try {
      // 1. Stop the source so the copy is consistent (downtime starts here).
      await step('stopping');
      say(`Stopping "${project}" on ${src.name} so its data holds still (the app is down from here)…`);
      const n = await this.stopProject(src.api, project, say);
      stopped = true;
      say(`Stopped ${n} container(s). Portainer still has the stack.`);

      // 2. Back up (volumes, Portainer's folder, and the other binds if asked).
      await step('backing-up');
      const policy = await this.ensurePolicy(p, true, say);
      cleanupPolicy = policy.cleanup;
      const snap = await this.backup(policy.policyId, p.originalCompose, say);
      await this.patch(runId, { snapshotId: snap });
      say(`Backup done (snapshot ${snap.slice(0, 8)}).`);

      // 3. Restore it onto the new host: volumes by name, Portainer's folder to the copy.
      await step('restoring');
      const binds = this.movedBinds(p);
      const bindMap: Record<string, string> = {};
      if (p.plan.portainerFolder && p.plan.copyTo) {
        for (const b of binds) {
          const to = movePath(b, p.plan.portainerFolder, p.plan.copyTo);
          if (to !== b) bindMap[b] = to;
        }
      }
      if (p.plan.volumes.length || binds.length) {
        say(`Restoring onto ${dest.name}: ${p.plan.volumes.length} volume(s)${binds.length ? `, ${binds.length} bind folder(s)` : ''}…`);
        await this.restoreData(p, snap, { binds, bindMap, destInstanceId: dest.instanceId }, say);
      } else {
        say('Nothing to restore (no volumes or bind folders).');
      }
      if (p.plan.portainerFolder && p.plan.copyTo) {
        await this.repointApp(p, say);
        repointed = true;
      }

      // 4–5. Deploy on the new host and check it.
      deploymentId = await this.deployAndCheck(runId, p, say, actor);

      // 5b. Send existing tunnel/proxy routes to the new host (same port and scheme).
      const movable = p.routes.filter((r) => !r.byName && !r.linkedElsewhere);
      if (movable.length) {
        destIp = await this.ingress.hostIpOf(dest.instanceId).catch(() => '');
        srcIp = await this.ingress.hostIpOf(src.instanceId).catch(() => '');
        if (!destIp) throw new Error(`Couldn't tell ${dest.name}'s address to point the routes at.`);
        say(`Pointing ${movable.length} route(s) at ${destIp}: ${movable.map((r) => `${r.hostname}${r.path ?? ''}`).join(', ')}…`);
        const res = await this.ingress.repointFound(movable, destIp);
        routesMoved = res.done;
        if (res.problems.length) throw new Error(`Couldn't re-point ${res.problems.join('; ')}`);
        say('Routes now point at the new host.');
      }

      // 6. Only now: delete it in Portainer (its containers on the old host are stopped).
      await step('removing');
      say(`Deleting "${p.stack.Name}" in Portainer…`);
      let note = '';
      try {
        await p.api.deleteStack(p.stack.Id, p.stack.EndpointId);
        await this.patch(runId, { portainerRemoved: true });
        say('Deleted in Portainer.');
      } catch (err) {
        note = ` Portainer didn't delete its copy (${msg(err)}), which is stopped on ${src.name}: delete it in Portainer yourself, and don't start it, or two copies run.`;
        say(`WARNING:${note}`);
      }

      await this.markAdopted(p, deploymentId);
      const routeNote = await this.linkRoutes(p, deploymentId, say);
      await cleanupPolicy();
      const doneMsg = `Moved. "${p.stack.Name}" now runs as an App Replicator deployment on ${dest.name}, with the same data and ports.` +
        `${p.plan.copyTo ? ` Data from Portainer's folder is in ${p.plan.copyTo}.` : ''}` +
        `${p.plan.volumes.length ? ` The old volumes are still on ${src.name}; remove them when you're happy.` : ''}${routeNote}${note}`;
      say(doneMsg);
      await this.finish(runId, started, log, { status: 'success', step: 'done', message: doneMsg });
      await this.audit.record({ ...actor, action: 'replicator.adopt', target: p.stack.Name, meta: { runId, deploymentId, snapshot: snap, mode: 'move', from: src.name, to: dest.name } }).catch(() => undefined);
      void this.logging.info('replicator', `[${project}] moved from Portainer on ${src.name} to ${dest.name}.`);
      return true;
    } catch (err) {
      const reason = msg(err);
      say(`FAILED: ${reason}`);
      await cleanupPolicy();
      let message = `${reason} Nothing was changed; the stack is still in Portainer.`;
      if (routesMoved.length && srcIp) {
        say(`Pointing ${routesMoved.length} route(s) back at ${srcIp}…`);
        const back = await this.ingress.repointFound(routesMoved, srcIp).catch((e) => ({ done: [], problems: [msg(e)] }));
        if (back.problems.length) say(`WARNING: couldn't point back ${back.problems.join('; ')}. Fix ${back.problems.length > 1 ? 'those routes' : 'that route'} by hand.`);
      }
      if (stopped) {
        await step('rolling-back');
        const back = await this.restartSource(runId, p.app.id, repointed ? p.app.compose : undefined, deploymentId, src, project, say, actor);
        message = back.ok
          ? `${reason} Rolled back: the stack runs on ${src.name} under Portainer again.`
          : `${reason} Rolling back also failed (${back.message}). Use Put back, or start the stack in Portainer.`;
        await this.finish(runId, started, log, { status: 'error', step: back.ok ? 'rolled-back' : 'failed', message });
      } else {
        await this.finish(runId, started, log, { status: 'error', step: 'failed', message });
      }
      await this.audit.record({ ...actor, action: 'replicator.adopt_failed', target: p.stack.Name, meta: { runId, error: reason.slice(0, 300), mode: 'move' } }).catch(() => undefined);
      void this.logging.warn('replicator', `[${project}] move failed: ${reason.slice(0, 300)}`);
      return false;
    }
  }

  /** Make the picked found routes the deployment's own. Never fails the adopt: returns a note for the summary. */
  private async linkRoutes(p: Prepared, deploymentId: string, say: Say): Promise<string> {
    const pick = p.routes.filter((r) => p.manageRoutes.has(r.key));
    const byName = p.routes.filter((r) => r.byName);
    let note = '';
    if (pick.length) {
      try {
        const res = await this.ingress.linkRoutes(deploymentId, pick, null);
        if (res.linked.length) say(`Routes now managed by App Replicator: ${res.linked.join(', ')}.`);
        if (res.skipped.length) say(`Routes left unmanaged: ${res.skipped.join('; ')}.`);
        if (res.linked.length) note += ` ${res.linked.length} existing route(s) are now its routes (${res.linked.join(', ')}).`;
      } catch (err) {
        say(`WARNING: couldn't link the routes (${msg(err)}). Use "Find existing routes" on the deployment.`);
      }
    }
    if (byName.length && p.plan.mode === 'move') {
      note += ` ${byName.map((r) => `${r.hostname}${r.path ?? ''}`).join(', ')} still point${byName.length > 1 ? '' : 's'} at a container name: change ${byName.length > 1 ? 'them' : 'it'} to the new host's address.`;
    }
    return note;
  }

  /** Bind paths a move carries: Portainer's folder, plus the others when asked. */
  private movedBinds(p: Prepared): string[] {
    const all = (p.inspection?.binds ?? []).map((b) => b.path);
    const pf = p.plan.portainerFolder;
    const inFolder = all.filter((b) => pf && (b === pf || b.startsWith(`${pf}/`)));
    return [...inFolder, ...(p.plan.copyBinds ? p.plan.otherBinds : [])];
  }

  /** Point the app's compose at the copy of Portainer's folder. */
  private async repointApp(p: Prepared, say: Say): Promise<void> {
    if (!p.app.compose || !p.plan.portainerFolder || !p.plan.copyTo) return;
    const next = moveInCompose(p.app.compose, p.plan.portainerFolder, p.plan.copyTo);
    await this.prisma.replicatorApp.update({ where: { id: p.app.id }, data: { compose: next } });
    say(`Pointed the app's bind mounts at ${p.plan.copyTo}.`);
  }

  /** Deploy with Portainer's values under the stack's name, wait, health-check. Returns the deployment id. */
  private async deployAndCheck(runId: string, p: Prepared, say: Say, actor: Actor): Promise<string> {
    const dest = p.dest!;
    await this.patch(runId, { step: 'deploying' });
    const split = deployValuesFrom(p.stack.Env ?? [], p.app.variables, p.app.fixedPorts);
    say(`Deploying "${p.plan.project}" with App Replicator on ${dest.name}…`);
    const dep = await this.deployments.deploy(p.app.id, {
      dockerInstanceId: dest.instanceId,
      name: p.stack.Name,
      values: split.values,
      secrets: split.secrets,
      ports: split.ports,
      extraEnv: split.extraEnv,
    }, actor);
    await this.patch(runId, { deploymentId: dep.id });
    const final = await this.waitDeployment(dep.id);
    if (!final || final.status !== 'deployed') {
      throw new Error(`The App Replicator deploy failed: ${final?.lastMessage ?? (final ? 'it is still running after 30 minutes' : 'the deployment disappeared')}`);
    }
    say('Deployed.');
    await this.patch(runId, { step: 'verifying' });
    const health = await this.waitHealthy(dest.api, p.plan.project, say);
    if (!health.ok && !health.degraded) {
      throw new Error(`The stack didn't come up healthy: ${health.detail}`);
    }
    if (!health.ok) say(`WARNING: everything is running, but not all health checks are green yet (${health.detail}). Keeping it; check the app.`);
    return dep.id;
  }

  /** Record on the app that it was adopted, so the import list and app show it. */
  private async markAdopted(p: Prepared, deploymentId: string): Promise<void> {
    if (!p.app.importedFrom) return;
    await this.prisma.replicatorApp.update({
      where: { id: p.app.id },
      data: { importedFrom: { ...p.app.importedFrom, adoptedAt: new Date().toISOString(), adoptedDeploymentId: deploymentId } as unknown as object },
    }).catch(() => undefined);
  }

  /**
   * Put the stack back in Portainer: remove the new deployment if there is one
   * (compose down, volumes kept), then create the stack there again from the saved
   * compose + env, and wait for it to come up.
   */
  private async putBackInPortainer(runId: string, project: string, deploymentId: string | null, say: Say, actor: Actor): Promise<{ ok: boolean; message: string }> {
    const row = await this.prisma.replicatorAdoptRun.findUnique({ where: { id: runId } });
    if (!row?.savedCompose) return { ok: false, message: 'no saved compose' };
    try {
      await this.removeDeployment(deploymentId ?? row.deploymentId, say, actor);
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

  /** Move rollback: drop the new deployment, restore the app's compose, start the source. */
  private async restartSource(
    runId: string, appId: string, previousCompose: string | null | undefined, deploymentId: string | null,
    src: Host, project: string, say: Say, actor: Actor,
  ): Promise<{ ok: boolean; message: string }> {
    try {
      const row = await this.prisma.replicatorAdoptRun.findUnique({ where: { id: runId } });
      await this.removeDeployment(deploymentId ?? row?.deploymentId ?? null, say, actor);
      if (previousCompose !== undefined && previousCompose !== null) {
        await this.prisma.replicatorApp.update({ where: { id: appId }, data: { compose: previousCompose } }).catch(() => undefined);
        say("Put the app's compose back as it was.");
      }
      const n = await this.startProject(src.api, project, say);
      say(`Started ${n} container(s) on ${src.name}.`);
      const health = await this.waitHealthy(src.api, project, say);
      say(health.ok ? 'It is running again under Portainer.' : `Started, but not healthy yet: ${health.detail}`);
      return { ok: true, message: 'restarted' };
    } catch (err) {
      say(`Could not start the old stack again: ${msg(err)}`);
      return { ok: false, message: msg(err) };
    }
  }

  private async removeDeployment(id: string | null, say: Say, actor: Actor): Promise<void> {
    if (!id || !(await this.prisma.replicatorDeployment.findUnique({ where: { id } }))) return;
    say('Removing the new App Replicator deployment (volumes are kept)…');
    // A deploy still in flight would race the teardown; give it a moment to settle.
    await this.waitDeployment(id, 5 * 60_000);
    const res = await this.deployments.remove(id, actor);
    say(res.message);
  }

  /** Manual Put back, for a run that failed (or was interrupted). */
  async putBack(id: string, actor: Actor): Promise<PortainerAdoptRun> {
    const row = await this.prisma.replicatorAdoptRun.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Adopt run not found.');
    if (!canPutBack(row)) throw new BadRequestException('This run has nothing to put back: the stack was not handed over, or it is already back.');
    if (this.busy) throw new BadRequestException('An adopt is running. Try again when it finishes.');
    this.busy = id;
    try {
      const log = (row.log ?? '').split('\n').filter(Boolean);
      const say: Say = (line) => {
        log.push(`${new Date().toISOString()}  ${line}`);
        void this.patch(id, { log: log.join('\n').slice(-MAX_LOG_CHARS) });
      };
      say('Put back, started by hand.');
      await this.patch(id, { status: 'running', step: 'rolling-back' });
      const back = row.mode === 'move'
        ? await this.restartSource(id, row.appId, row.previousCompose, row.deploymentId, await this.host(row.sourceInstanceId!), row.project, say, actor)
        : await this.putBackInPortainer(id, row.project, row.deploymentId, say, actor);
      await this.prisma.replicatorAdoptRun.update({
        where: { id },
        data: {
          status: 'error', step: back.ok ? 'rolled-back' : 'failed', finishedAt: new Date(), log: log.join('\n').slice(-MAX_LOG_CHARS),
          message: back.ok ? 'Put back: the stack runs under Portainer again.' : `Putting it back failed: ${back.message}`,
        },
      });
      await this.audit.record({ ...actor, action: 'replicator.adopt_put_back', target: row.stackName, meta: { runId: id, ok: back.ok, mode: row.mode } }).catch(() => undefined);
    } finally {
      this.busy = null;
    }
    return this.getRun(id);
  }

  // ── Steps ─────────────────────────────────────────────────────────

  /** The stack's own backup policy, or a one-off disabled one (deleted afterwards). */
  private async ensurePolicy(p: Prepared, move: boolean, say: Say): Promise<{ policyId: string; cleanup: () => Promise<void> }> {
    const pf = p.plan.portainerFolder;
    const binds = move
      ? this.movedBinds(p)
      : (p.inspection?.binds ?? []).map((b) => b.path).filter((b) => pf && (b === pf || b.startsWith(`${pf}/`)));
    if (p.policyId) {
      say("Using the stack's existing backup policy.");
      return { policyId: p.policyId, cleanup: async () => undefined };
    }
    const created = await this.prisma.stackBackupPolicy.create({
      data: {
        connectorInstanceId: p.src!.instanceId,
        stackName: p.plan.project,
        targetId: p.plan.repoTargetId!,
        enabled: false, // never scheduled; it exists for this one backup
        frequency: 'off',
        quiesce: 'hot', // a move stops the stack itself first
        transfer: 'direct',
        secretMode: 'raw', // the env is also kept on this run; restic encrypts the repo
        includeBinds: binds,
      },
    });
    return { policyId: created.id, cleanup: async () => { await this.prisma.stackBackupPolicy.delete({ where: { id: created.id } }).catch(() => undefined); } };
  }

  private async backup(policyId: string, compose: string, say: Say): Promise<string> {
    say('Backing up the stack…');
    const run = await this.backups.startBackup(policyId, undefined, 'manual', compose);
    const final = await this.poll(() => this.prisma.stackBackupRun.findUnique({ where: { id: run.id } }), BACKUP_TIMEOUT_MS);
    if (!final || (final.status !== 'success' && final.status !== 'partial') || !final.snapshotId) {
      tail(final?.log, say, 'backup');
      throw new Error(`The backup failed: ${final?.message ?? 'no snapshot was made'}.`);
    }
    if (final.status === 'partial') {
      tail(final.log, say, 'backup');
      throw new Error('The backup is incomplete (some files could not be read); fix the backup (Stack Backup shows which files) and try again.');
    }
    return final.snapshotId;
  }

  /**
   * Copy Portainer's stack folder to `to` on the host with a throwaway container
   * (the host's own Docker, so no sudo is needed), then compare file counts.
   */
  private async copyFolder(ssh: SshConfig, image: string, from: string, to: string, say: Say): Promise<void> {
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

  /** Data-only restore of the snapshot (volumes by name, binds as mapped) onto a host. */
  private async restoreData(
    p: Prepared, snapshotId: string,
    o: { volumes?: string[]; binds?: string[]; bindMap?: Record<string, string>; destInstanceId?: string }, say: Say,
  ): Promise<void> {
    const run = await this.restores.start({
      targetId: p.plan.repoTargetId!,
      snapshotId,
      destInstanceId: o.destInstanceId ?? p.dest!.instanceId,
      destStackName: p.plan.project,
      mode: 'data',
      deploy: false,
      force: true,
      ...(o.volumes ? { volumes: o.volumes } : {}),
      ...(o.binds?.length ? { binds: o.binds } : {}),
      ...(o.bindMap && Object.keys(o.bindMap).length ? { bindMap: o.bindMap } : {}),
    });
    const final = await this.poll(() => this.prisma.stackRestoreRun.findUnique({ where: { id: run.id } }), RESTORE_TIMEOUT_MS);
    if (!final || final.status !== 'success') {
      tail(final?.log, say, 'restore');
      throw new Error(`Restoring the data failed: ${final?.message ?? 'unknown error'}`);
    }
    say(`Restored ${final.volumes} volume(s)${final.binds ? ` and ${final.binds} bind folder(s)` : ''} from the backup.`);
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
  private async waitHealthy(api: DockerApi, project: string, say: Say): Promise<{ ok: boolean; degraded: boolean; detail: string }> {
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

  private async stopProject(api: DockerApi, project: string, say: Say): Promise<number> {
    const cs = (await this.projectContainers(api, project))
      .filter((c) => RUNNING.has(c.State ?? ''))
      .sort((a, b) => (b.Created ?? 0) - (a.Created ?? 0)); // dependents first
    let n = 0;
    for (const c of cs) {
      const name = (c.Names ?? [])[0]?.replace(/^\//, '') ?? c.Id.slice(0, 12);
      try { await api.stopContainer(c.Id); n++; } catch (e) { throw new Error(`Could not stop ${name}: ${msg(e)}`); }
      say(`Stopped ${name}.`);
    }
    return n;
  }

  private async startProject(api: DockerApi, project: string, say: Say): Promise<number> {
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
    const hostIds = [...new Set(rows.flatMap((r) => [r.targetInstanceId, r.sourceInstanceId].filter((x): x is string => !!x)))];
    const [hosts, apps] = await Promise.all([
      this.prisma.connectorInstance.findMany({ where: { id: { in: hostIds } }, select: { id: true, name: true } }),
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
      sourceInstanceId: r.sourceInstanceId,
      sourceName: r.sourceInstanceId ? names.hosts.get(r.sourceInstanceId) : undefined,
      mode: (r.mode as PortainerAdoptMode) ?? 'in-place',
      batchId: r.batchId,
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

  /** Free space and memory on the new host against what the stack takes now (best effort: unknowns are skipped). */
  private async roomOnDest(src: Host, dest: Host, destInfo: DockerInfo | null, insp: StackInspection, folders: string[]) {
    const names = new Set(insp.volumes.map((v) => v.name));
    const [df, used, folderBytes, destDisk] = await Promise.all([
      withTimeout(src.api.df(), 60_000).catch(() => null),
      Promise.all(insp.containers.filter((c) => RUNNING.has(c.state ?? '')).map((c) =>
        withTimeout(src.api.containerStats(c.id), 15_000).then((st) => {
          const m = st.memory_stats as { usage?: number; stats?: { inactive_file?: number; total_inactive_file?: number } } | undefined;
          return Math.max(0, (m?.usage ?? 0) - (m?.stats?.inactive_file ?? m?.stats?.total_inactive_file ?? 0));
        }).catch(() => null))),
      folders.length && src.ssh
        ? runSsh(src.ssh, `{ sudo -n du -sb ${folders.map(shellQuote).join(' ')} 2>/dev/null || du -sb ${folders.map(shellQuote).join(' ')} 2>/dev/null; } | awk '{s+=$1} END {printf "%d", s}'`, undefined, 120_000)
            .then((r) => Number(r.stdout.trim()) || null).catch(() => null)
        : Promise.resolve(null),
      runSsh(dest.ssh!,
        `echo "D=$(df -B1 --output=avail ${shellQuote(destInfo?.DockerRootDir || '/var/lib/docker')} 2>/dev/null | tail -n 1)"; ` +
        `d=${shellQuote(dest.stacksDir)}; while [ ! -e "$d" ] && [ "$d" != / ]; do d=$(dirname "$d"); done; ` +
        `echo "S=$(df -B1 --output=avail "$d" 2>/dev/null | tail -n 1)"; ` +
        `echo "M=$(awk '/MemAvailable/{printf "%d", $2*1024}' /proc/meminfo)"`, undefined, 30_000)
        .then((r) => {
          const v = (k: string) => { const m = new RegExp(`^${k}=\\s*(\\d+)`, 'm').exec(r.stdout); return m ? Number(m[1]) : null; };
          return [v('D'), v('S'), v('M')];
        }).catch(() => null),
    ]);
    const volBytes = df?.Volumes
      ? df.Volumes.filter((v) => v.Name && names.has(v.Name)).reduce((t, v) => t + Math.max(0, v.UsageData?.Size ?? 0), 0)
      : null;
    const mems = used.filter((x): x is number => x != null);
    return roomCheck({
      dest: dest.name,
      disk: [
        { label: "Docker's data folder (volumes)", need: volBytes, avail: destDisk?.[0] ?? null },
        { label: `${dest.stacksDir} (folders)`, need: folderBytes, avail: destDisk?.[1] ?? null },
      ],
      memUsed: mems.length ? mems.reduce((a, b) => a + b, 0) : null,
      memAvailable: destDisk?.[2] ?? null,
    });
  }

  private async host(instanceId: string): Promise<Host> {
    const inst = await this.instances.get(instanceId);
    if (!inst || inst.connectorId !== 'docker') throw new BadRequestException('Choose a Docker host.');
    const ctx = await this.instances.contextFor(inst);
    const access = hostAccess(ctx, this.dockerStacks);
    return { instanceId: inst.id, name: inst.name, api: access.api, ssh: access.ssh, stacksDir: dockerTargetFrom(ctx).stacksDir };
  }

  /** Docker connectors App Replicator can deploy to (SSH set). */
  private async deployableHosts(): Promise<{ instanceId: string; name: string }[]> {
    const insts = (await this.instances.list().catch(() => [])).filter((i) => i.enabled && i.connectorId === 'docker');
    const out: { instanceId: string; name: string }[] = [];
    for (const i of insts) {
      const ctx = await this.instances.contextFor(i).catch(() => null);
      if (ctx && dockerTargetFrom(ctx).deployable) out.push({ instanceId: i.id, name: i.name });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  }

  private async access(instanceId: string) {
    const ctx = await this.instances.contextFor(await this.instances.get(instanceId));
    return hostAccess(ctx, this.dockerStacks);
  }

  private async audited(actor: Actor, action: string, p: Prepared, runId: string): Promise<void> {
    await this.audit.record({
      ...actor, action, target: p.stack.Name,
      meta: { runId, portainer: p.plan.instanceId, stackId: p.stack.Id, mode: p.plan.mode, from: p.plan.source?.name, to: p.plan.target?.name, appId: p.app.id },
    }).catch(() => undefined);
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

/**
 * Something is left to undo by hand:
 * - in place: the stack was deleted in Portainer and isn't back;
 * - move: the run failed without a clean rollback (the source may still be stopped).
 */
function canPutBack(r: { status: string; step: string; mode?: string | null; portainerRemoved: boolean; newStackId: number | null; savedCompose: string | null; sourceInstanceId?: string | null }): boolean {
  if (r.status !== 'error') return false;
  if (r.mode === 'move') return r.step === 'failed' && !r.portainerRemoved && !!r.sourceInstanceId;
  return r.portainerRemoved && r.newStackId == null && !!r.savedCompose;
}

function blockers(plan: PortainerAdoptPlan): string {
  return plan.checks.filter((c) => c.status === 'fail').map((c) => `${c.label}: ${c.detail ?? 'failed'}`).join(' · ');
}

function tail(text: string | null | undefined, say: Say, label: string): void {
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
