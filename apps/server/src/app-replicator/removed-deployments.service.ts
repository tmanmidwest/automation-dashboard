import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { SecretsService, type ActorCtx } from '../secrets/secrets.service';
import { AuditService } from '../logging/audit.service';
import { DeploymentService, removedSecretKey } from './deployment.service';
import { IngressService } from './ingress.service';
import { fixedPortKey } from '@cerebro/shared';
import type {
  DeployInput, ExtraEnvEntry, RemovedReplicatorDeployment, ReplicatorMount, ReplicatorPort, ReplicatorVariable,
  RestoreRemovedResult, TargetKind,
} from '@cerebro/shared';
import type { ReplicatorApp as AppRow, ReplicatorRemovedDeployment as SnapshotRow } from '@prisma/client';

/** How far back deploy history is searched for deployments removed before snapshots existed. */
const HISTORY_WINDOW_DAYS = 90;

/** Extra env names that are treated as secrets when rebuilt from deploy history. */
const SECRET_NAME = /(SECRET|PASSWORD|PASSWD|TOKEN|API_?KEY|PRIVATE|CREDENTIAL)/i;

interface SavedRoute { kind: string; instanceId: string; service: string; hostPort: number; hostname: string; ref: string }

/** A deploy-history revision that looks like a removed App Replicator deployment. */
interface HistoryHit {
  revisionId: string;
  instanceId: string;
  project: string;
  env: string;
  at: Date;
  app: AppRow;
}

/** Normalise a git URL so `https://github.com/a/b.git` and `…/a/b` compare equal. */
export function normalizeGitUrl(url: string | null | undefined): string {
  return String(url ?? '').trim().toLowerCase().replace(/\.git$/, '').replace(/\/+$/, '');
}

/**
 * Parse the `.env` Cerebro wrote for a deployment (see `toDotenv`): one
 * `NAME=value` per line, `$` escaped as `$$`, no quoting.
 */
export function parseWrittenEnv(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of (text ?? '').replace(/\r\n/g, '\n').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const name = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
    out.set(name, line.slice(eq + 1).replace(/\$\$/g, '$'));
  }
  return out;
}

/**
 * Rebuild a deploy request from a deployment's written `.env` and its app's
 * variable schema. Generated values (image tag, container name) are left for
 * the deploy to regenerate; a value equal to an env-file default isn't pinned.
 */
export function deployInputFromEnv(
  variables: ReplicatorVariable[],
  env: Map<string, string>,
): Pick<DeployInput, 'values' | 'secrets' | 'ports' | 'extraEnv'> {
  const values: Record<string, string> = {};
  const secrets: Record<string, string> = {};
  const ports: Record<string, number> = {};
  const schema = new Set(variables.map((v) => v.name));
  for (const v of variables) {
    const val = env.get(v.name);
    if (val == null || val === '') continue;
    if (v.role === 'image_tag' || v.role === 'container_name') continue;
    if (v.role === 'host_port') {
      const n = Number(val);
      if (Number.isInteger(n) && n > 0 && n < 65536) ports[v.name] = n;
      continue;
    }
    if (v.secret || v.role === 'secret') { secrets[v.name] = val; continue; }
    // buildEnvMap writes an env-file variable's default when nothing was chosen;
    // don't turn that fallback into a pinned value.
    if ((v.source ?? 'compose') !== 'compose' && v.default != null && val === v.default) continue;
    values[v.name] = val;
  }
  const extraEnv: ExtraEnvEntry[] = [];
  for (const [name, value] of env) {
    if (schema.has(name) || value === '') continue;
    extraEnv.push({ name, value, secret: SECRET_NAME.test(name) });
  }
  return { values, secrets, ports, extraEnv };
}

/**
 * App Replicator → Recently removed: list deployments that were removed and put
 * them back. Two sources:
 * - snapshots saved by `DeploymentService.remove` (everything, incl. secrets,
 *   mounts and routes);
 * - for deployments removed before snapshots existed, the Docker stack's deploy
 *   history (DockerStackRevision keeps the last `.env` it wrote), matched to the
 *   app by its git URL or pasted compose.
 * Remove never runs `down -v`, so redeploying under the same project name on the
 * same host reattaches the stack's named volumes. See docs/app-replicator.md.
 */
@Injectable()
export class RemovedDeploymentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly secrets: SecretsService,
    private readonly audit: AuditService,
    private readonly deployments: DeploymentService,
    private readonly ingress: IngressService,
  ) {}

  // ── List ──────────────────────────────────────────────────────────

  async list(opts: { checkVolumes?: boolean } = {}): Promise<RemovedReplicatorDeployment[]> {
    const [snapshots, history, apps, names] = await Promise.all([
      this.prisma.replicatorRemovedDeployment.findMany({ orderBy: { removedAt: 'desc' } }),
      this.historyHits(),
      this.prisma.replicatorApp.findMany(),
      this.deployments.instanceNameMap(),
    ]);
    const appById = new Map(apps.map((a) => [a.id, a]));

    // One SSH per host for the volume check, in parallel.
    const hosts = [...new Set([...snapshots.map((s) => s.dockerInstanceId), ...history.map((h) => h.instanceId)])];
    const volumeMaps = new Map<string, Map<string, string[]> | null>();
    if (opts.checkVolumes !== false) {
      await Promise.all(hosts.map(async (h) => volumeMaps.set(h, await this.deployments.volumesByProject(h))));
    }
    const volumesFor = (host: string, project: string): string[] | null => {
      const m = volumeMaps.get(host);
      return m ? (m.get(project) ?? []) : null;
    };

    const out: RemovedReplicatorDeployment[] = [];
    for (const s of snapshots) {
      const app = appById.get(s.appId);
      out.push({
        id: `snap_${s.id}`,
        source: 'snapshot',
        appId: s.appId,
        appName: app?.name ?? s.appName,
        appExists: !!app,
        name: s.name,
        project: s.project,
        dockerInstanceId: s.dockerInstanceId,
        dockerInstanceName: names.get(s.dockerInstanceId),
        at: s.removedAt.toISOString(),
        hostPorts: ((s.ports as unknown as ReplicatorPort[]) ?? []).map((p) => p.hostPort),
        restoredValues: [...Object.keys((s.values as Record<string, string>) ?? {}), ...Object.keys((s.extraEnv as Record<string, string>) ?? {})],
        restoredSecrets: [...s.secretVars, ...s.extraSecretVars],
        routes: ((s.ingress as unknown as SavedRoute[]) ?? []).map((r) => r.hostname),
        volumes: volumesFor(s.dockerInstanceId, s.project),
        blocked: await this.blockedReason(s.dockerInstanceId, s.project, !!app),
      });
    }
    for (const h of history) {
      const variables = (h.app.variables as unknown as ReplicatorVariable[]) ?? [];
      const input = deployInputFromEnv(variables, parseWrittenEnv(h.env));
      out.push({
        id: `hist_${h.revisionId}`,
        source: 'history',
        appId: h.app.id,
        appName: h.app.name,
        appExists: true,
        name: h.project,
        project: h.project,
        dockerInstanceId: h.instanceId,
        dockerInstanceName: names.get(h.instanceId),
        at: h.at.toISOString(),
        hostPorts: Object.values(input.ports),
        restoredValues: [...Object.keys(input.values), ...(input.extraEnv ?? []).filter((e) => !e.secret).map((e) => e.name)],
        restoredSecrets: [...Object.keys(input.secrets), ...(input.extraEnv ?? []).filter((e) => e.secret).map((e) => e.name)],
        routes: [],
        volumes: volumesFor(h.instanceId, h.project),
        blocked: await this.blockedReason(h.instanceId, h.project, true),
      });
    }
    return out.sort((a, b) => b.at.localeCompare(a.at));
  }

  /**
   * Deploy-history stacks that look like removed replicator deployments: the
   * latest revision of a stack that's no longer managed on its host, has no live
   * deployment or snapshot under that project, and whose source matches a
   * registered app.
   */
  private async historyHits(): Promise<HistoryHit[]> {
    const since = new Date(Date.now() - HISTORY_WINDOW_DAYS * 86_400_000);
    const [revs, stacks, deployments, snapshots, apps] = await Promise.all([
      this.prisma.dockerStackRevision.findMany({
        where: { createdAt: { gte: since } },
        orderBy: { createdAt: 'desc' },
        select: { id: true, connectorInstanceId: true, name: true, env: true, source: true, gitUrl: true, compose: true, createdAt: true },
      }),
      this.prisma.dockerStack.findMany({ select: { connectorInstanceId: true, name: true } }),
      this.prisma.replicatorDeployment.findMany({ select: { project: true } }),
      this.prisma.replicatorRemovedDeployment.findMany({ select: { dockerInstanceId: true, project: true } }),
      this.prisma.replicatorApp.findMany(),
    ]);
    const managed = new Set(stacks.map((s) => `${s.connectorInstanceId}/${s.name}`));
    // A live deployment under the same project anywhere (e.g. it was migrated to
    // another host) means this history isn't a removed deployment.
    const liveProjects = new Set(deployments.map((d) => d.project));
    const snapped = new Set(snapshots.map((s) => `${s.dockerInstanceId}/${s.project}`));
    const byGit = new Map<string, AppRow>();
    for (const a of apps) if (a.gitUrl && !byGit.has(normalizeGitUrl(a.gitUrl))) byGit.set(normalizeGitUrl(a.gitUrl), a);

    const seen = new Set<string>();
    const out: HistoryHit[] = [];
    for (const r of revs) {
      const key = `${r.connectorInstanceId}/${r.name}`;
      if (seen.has(key)) continue; // newest first → the first one is the latest
      seen.add(key);
      if (managed.has(key) || snapped.has(key) || liveProjects.has(r.name)) continue;
      if (!r.env) continue; // nothing to restore from
      let app: AppRow | undefined;
      if (r.source === 'git' && r.gitUrl) app = byGit.get(normalizeGitUrl(r.gitUrl));
      else if (r.compose) app = apps.find((a) => a.compose && a.compose.trim() === r.compose.trim());
      if (!app) continue;
      out.push({ revisionId: r.id, instanceId: r.connectorInstanceId, project: r.name, env: r.env, at: r.createdAt, app });
    }
    return out;
  }

  /** Why a restore under this project on this host would be refused right now. */
  private async blockedReason(instanceId: string, project: string, appExists: boolean): Promise<string | null> {
    if (!appExists) return 'Its app is no longer registered in App Replicator.';
    const dep = await this.prisma.replicatorDeployment.findFirst({ where: { dockerInstanceId: instanceId, project } });
    if (dep) return `A deployment named "${project}" already exists on that host.`;
    const stack = await this.prisma.dockerStack.findFirst({ where: { connectorInstanceId: instanceId, name: project } });
    if (stack) return `A stack named "${project}" is already deployed on that host.`;
    return null;
  }

  // ── Restore ───────────────────────────────────────────────────────

  async restore(id: string, actor: ActorCtx): Promise<RestoreRemovedResult> {
    if (id.startsWith('snap_')) return this.restoreSnapshot(id.slice(5), actor);
    if (id.startsWith('hist_')) return this.restoreHistory(id.slice(5), actor);
    throw new NotFoundException('Removed deployment not found.');
  }

  private async restoreSnapshot(snapId: string, actor: ActorCtx): Promise<RestoreRemovedResult> {
    const snap = await this.prisma.replicatorRemovedDeployment.findUnique({ where: { id: snapId } });
    if (!snap) throw new NotFoundException('Removed deployment not found.');
    const app = await this.prisma.replicatorApp.findUnique({ where: { id: snap.appId } });
    const blocked = await this.blockedReason(snap.dockerInstanceId, snap.project, !!app);
    if (blocked) throw new BadRequestException(blocked);

    const input = await this.inputFromSnapshot(snap);
    const deployment = await this.deployments.deploy(snap.appId, input, actor);

    // Routes: a Cloudflare tunnel route can be re-added from what was saved; an
    // NPM host's certificate choice wasn't, so that one is left to the operator.
    const notes: string[] = [];
    for (const r of (snap.ingress as unknown as SavedRoute[]) ?? []) {
      if (r.kind === 'cloudflare' && (snap.targetKind ?? 'docker') === 'docker') {
        try {
          await this.ingress.add(deployment.id, { kind: 'cloudflare', instanceId: r.instanceId, service: r.service, hostPort: r.hostPort, hostname: r.hostname, tunnelId: r.ref }, actor);
        } catch (err) {
          notes.push(`Couldn't re-add the route ${r.hostname}: ${err instanceof Error ? err.message : 'unknown error'}. Add it again from the deployment's Routes.`);
        }
      } else {
        notes.push(`Add the route ${r.hostname} (${r.kind === 'npm' ? 'Nginx Proxy Manager' : r.kind}) again from the deployment's Routes.`);
      }
    }

    // The deployment now holds its own copies of everything; drop the snapshot.
    await this.dropSnapshot(snap, actor);
    await this.audit.record({ ...actor, action: 'replicator.restore', target: `${app!.name}/${snap.project}`, meta: { source: 'snapshot', deploymentId: deployment.id } });
    return { deployment, notes };
  }

  private async restoreHistory(revisionId: string, actor: ActorCtx): Promise<RestoreRemovedResult> {
    const hit = (await this.historyHits()).find((h) => h.revisionId === revisionId);
    if (!hit) throw new NotFoundException('Removed deployment not found (it may already be back, or its history is gone).');
    const blocked = await this.blockedReason(hit.instanceId, hit.project, true);
    if (blocked) throw new BadRequestException(blocked);

    const variables = (hit.app.variables as unknown as ReplicatorVariable[]) ?? [];
    const rebuilt = deployInputFromEnv(variables, parseWrittenEnv(hit.env));
    const deployment = await this.deployments.deploy(hit.app.id, {
      dockerInstanceId: hit.instanceId,
      targetKind: 'docker',
      name: hit.project,
      ...rebuilt,
    }, actor);
    await this.audit.record({ ...actor, action: 'replicator.restore', target: `${hit.app.name}/${hit.project}`, meta: { source: 'history', revisionId, deploymentId: deployment.id } });
    return {
      deployment,
      notes: [
        'Restored from deploy history, which keeps values and secrets but not extra volume mounts, moved hardcoded ports or public routes. Re-add any of those it had.',
      ],
    };
  }

  private async inputFromSnapshot(snap: SnapshotRow): Promise<DeployInput> {
    const secrets: Record<string, string> = {};
    for (const name of snap.secretVars) {
      const v = await this.secrets.reveal(removedSecretKey(snap.id, name));
      if (v != null) secrets[name] = v;
    }
    const extraEnv: ExtraEnvEntry[] = Object.entries((snap.extraEnv as Record<string, string>) ?? {})
      .map(([name, value]) => ({ name, value: String(value), secret: false }));
    for (const name of snap.extraSecretVars) {
      const v = await this.secrets.reveal(removedSecretKey(snap.id, name));
      if (v != null) extraEnv.push({ name, value: v, secret: true });
    }
    const portList = (snap.ports as unknown as ReplicatorPort[]) ?? [];
    const ports: Record<string, number> = {};
    const fixedPortMoves: Record<string, number> = {};
    for (const p of portList) {
      if (p.variable && p.mode !== 'host_network' && p.adjustable !== false) ports[p.variable] = p.hostPort;
      if (p.composeHostPort != null) fixedPortMoves[fixedPortKey({ service: p.service, hostPort: p.composeHostPort, protocol: p.protocol })] = p.hostPort;
    }
    return {
      dockerInstanceId: snap.dockerInstanceId,
      targetKind: (snap.targetKind as TargetKind) ?? 'docker',
      name: snap.name,
      values: (snap.values as Record<string, string>) ?? {},
      secrets,
      ports,
      fixedPortMoves,
      extraEnv,
      mounts: (snap.extraMounts as unknown as ReplicatorMount[]) ?? [],
    };
  }

  // ── Forget ────────────────────────────────────────────────────────

  /**
   * Stop offering a removed deployment for restore. A snapshot and its vault
   * copies are deleted; for a history entry the stack's deploy history on that
   * host is deleted. The host's volumes are never touched.
   */
  async forget(id: string, actor: ActorCtx): Promise<{ ok: boolean; message: string }> {
    if (id.startsWith('snap_')) {
      const snap = await this.prisma.replicatorRemovedDeployment.findUnique({ where: { id: id.slice(5) } });
      if (!snap) throw new NotFoundException('Removed deployment not found.');
      await this.dropSnapshot(snap, actor);
      await this.audit.record({ ...actor, action: 'replicator.forget_removed', target: `${snap.appName}/${snap.project}`, meta: { source: 'snapshot' } });
      return { ok: true, message: `Forgot "${snap.project}". Its volumes, if any, are still on the host.` };
    }
    if (id.startsWith('hist_')) {
      const hit = (await this.historyHits()).find((h) => h.revisionId === id.slice(5));
      if (!hit) throw new NotFoundException('Removed deployment not found.');
      await this.prisma.dockerStackRevision.deleteMany({ where: { connectorInstanceId: hit.instanceId, name: hit.project } });
      await this.audit.record({ ...actor, action: 'replicator.forget_removed', target: `${hit.app.name}/${hit.project}`, meta: { source: 'history' } });
      return { ok: true, message: `Forgot "${hit.project}" and cleared its deploy history. Its volumes, if any, are still on the host.` };
    }
    throw new NotFoundException('Removed deployment not found.');
  }

  private async dropSnapshot(snap: SnapshotRow, actor: ActorCtx): Promise<void> {
    for (const name of [...snap.secretVars, ...snap.extraSecretVars]) {
      await this.secrets.remove(removedSecretKey(snap.id, name), actor).catch(() => {});
    }
    await this.prisma.replicatorRemovedDeployment.delete({ where: { id: snap.id } }).catch(() => {});
  }
}
