import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ConnectorInstanceService } from '../connectors/connector-instance.service';
import { RepoIntrospectService } from './repo-introspect.service';
import { dockerTargetFrom } from './docker-target';
import { ecsProfileFrom, regionOf } from './ecs-target';
import type {
  IntrospectRepoInput, IntrospectResult, RegisterAppInput, ReplicatorApp, ReplicatorVariable, ReplicatorTarget,
  ReplicatorSchemaDiff, RefreshSchemaResult, ReplicatorFixedPort, ReplicatorImportSource,
  ReplicatorAppLinks,
} from '@cerebro/shared';
import { repoWebLinks } from './git-refs';
import type { ReplicatorApp as AppRow } from '@prisma/client';

/**
 * The App Replicator catalog: register/edit/remove app templates, introspect a
 * repo's compose file, and enumerate deployable Docker targets. Deploying itself
 * lives in DeploymentService. See docs/app-replicator.md.
 */
@Injectable()
export class ReplicatorService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly instances: ConnectorInstanceService,
    private readonly repo: RepoIntrospectService,
  ) {}

  introspect(input: IntrospectRepoInput): Promise<IntrospectResult> {
    return this.repo.introspect(input);
  }

  async listApps(): Promise<ReplicatorApp[]> {
    const [apps, counts] = await Promise.all([
      this.prisma.replicatorApp.findMany({ orderBy: { name: 'asc' } }),
      this.prisma.replicatorDeployment.groupBy({ by: ['appId'], _count: { _all: true } }),
    ]);
    const countBy = new Map(counts.map((c) => [c.appId, c._count._all]));
    return apps.map((a) => this.map(a, countBy.get(a.id) ?? 0));
  }

  async getApp(id: string): Promise<ReplicatorApp> {
    const app = await this.prisma.replicatorApp.findUnique({ where: { id } });
    if (!app) throw new NotFoundException('App not found.');
    const count = await this.prisma.replicatorDeployment.count({ where: { appId: id } });
    return this.map(app, count);
  }

  /**
   * `importedFrom` is set only by an importer (e.g. Portainer), never from the
   * public register route, so a hand-registered app can't claim a provenance.
   */
  async registerApp(input: RegisterAppInput, importedFrom?: ReplicatorImportSource): Promise<ReplicatorApp> {
    if (!input.name?.trim()) throw new BadRequestException('A name is required.');
    // A pasted compose replaces the repo entirely; re-validate it (no `build:`).
    const compose = input.compose?.trim() ? input.compose.replace(/\r\n/g, '\n') : null;
    if (compose) this.repo.introspectText(compose);
    else if (!input.gitUrl?.trim()) throw new BadRequestException('A git repository URL (or a pasted compose file) is required.');
    const variables = sanitizeVariables(input.variables);
    const fixedPorts = sanitizeFixedPorts(input.fixedPorts);
    const app = await this.prisma.replicatorApp.create({
      data: compose
        ? {
          name: input.name.trim(), gitUrl: null, gitPath: null, gitCredKey: null, compose,
          variables: variables as unknown as object, fixedPorts: fixedPorts as unknown as object, usesGeneratedCompose: false,
          ...(importedFrom ? { importedFrom: importedFrom as unknown as object } : {}),
        }
        : {
          name: input.name.trim(),
          gitUrl: input.gitUrl!.trim(),
          gitRef: input.gitRef?.trim() || 'main',
          gitPath: input.gitPath?.trim() || null,
          gitCredKey: input.gitCredKey || null,
          variables: variables as unknown as object,
          fixedPorts: fixedPorts as unknown as object,
          usesGeneratedCompose: !!input.usesGeneratedCompose,
          ...(importedFrom ? { importedFrom: importedFrom as unknown as object } : {}),
        },
    });
    return this.map(app, 0);
  }

  async updateApp(id: string, patch: Partial<RegisterAppInput>): Promise<ReplicatorApp> {
    const existing = await this.prisma.replicatorApp.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('App not found.');
    const data: Record<string, unknown> = {};
    if (patch.name !== undefined) data.name = patch.name.trim();
    if (patch.gitUrl !== undefined) data.gitUrl = patch.gitUrl?.trim() || null;
    if (patch.compose !== undefined) {
      // Only a pasted-compose app can swap its compose; a repo app reads its own.
      if (!existing.compose) throw new BadRequestException('This app runs from its Git repo; its compose file lives there.');
      const compose = patch.compose.replace(/\r\n/g, '\n');
      this.repo.introspectText(compose);
      data.compose = compose;
    }
    if (patch.gitRef !== undefined) {
      data.gitRef = patch.gitRef.trim() || 'main';
      data.newerRelease = null; // the next update check looks again from the new ref
    }
    if (patch.gitPath !== undefined) data.gitPath = patch.gitPath?.trim() || null;
    if (patch.gitCredKey !== undefined) data.gitCredKey = patch.gitCredKey || null;
    if (patch.variables !== undefined) data.variables = sanitizeVariables(patch.variables) as unknown as object;
    if (patch.fixedPorts !== undefined) data.fixedPorts = sanitizeFixedPorts(patch.fixedPorts) as unknown as object;
    if (patch.usesGeneratedCompose !== undefined) data.usesGeneratedCompose = !!patch.usesGeneratedCompose;
    const app = await this.prisma.replicatorApp.update({ where: { id }, data });
    const count = await this.prisma.replicatorDeployment.count({ where: { appId: id } });
    return this.map(app, count);
  }

  /**
   * Re-introspect a registered app's repo and merge the fresh compose schema
   * against the stored one — surfacing new/removed variables and role changes,
   * while preserving the operator's per-variable secret toggles and any variables
   * they added by hand (those aren't in the repo, so a refresh must not drop them).
   * Read-only: the returned proposal is applied by the caller via `updateApp`
   * (PATCH), so the operator can review the diff before committing it.
   */
  async refreshSchema(id: string): Promise<RefreshSchemaResult> {
    const app = await this.prisma.replicatorApp.findUnique({ where: { id } });
    if (!app) throw new NotFoundException('App not found.');
    const introspected = app.compose
      ? this.repo.introspectText(app.compose)
      : await this.repo.introspect({
        gitUrl: app.gitUrl ?? '',
        gitRef: app.gitRef,
        gitPath: app.gitPath ?? undefined,
        gitCredKey: app.gitCredKey,
      });
    // A refresh never registers anything, so a repo that no longer runs as-is is an error.
    if (introspected.needsStarter) throw new BadRequestException(introspected.warnings[introspected.warnings.length - 1]);
    const existing = (app.variables as unknown as ReplicatorVariable[]) ?? [];
    const { variables, diff } = mergeSchema(existing, introspected.variables);
    const existingPorts = (app.fixedPorts as unknown as ReplicatorFixedPort[]) ?? [];
    const fixedPorts = mergeFixedPorts(existingPorts, introspected.fixedPorts);
    return {
      variables,
      fixedPorts,
      diff,
      composePath: introspected.composePath,
      usesGeneratedCompose: introspected.usesGeneratedCompose,
      envFiles: introspected.envFiles,
      warnings: introspected.warnings,
    };
  }

  async removeApp(id: string): Promise<void> {
    const count = await this.prisma.replicatorDeployment.count({ where: { appId: id } });
    if (count > 0) throw new BadRequestException(`Remove this app's ${count} deployment(s) first.`);
    await this.prisma.replicatorApp.delete({ where: { id } });
  }

  /**
   * Deploy targets: Docker connector instances (flagged by whether SSH is set up)
   * and AWS connector instances that carry a complete ECS deployment profile.
   */
  async listTargets(): Promise<ReplicatorTarget[]> {
    const instances = (await this.instances.list()).filter((i) => i.enabled && (i.connectorId === 'docker' || i.connectorId === 'aws'));
    const out: ReplicatorTarget[] = [];
    for (const inst of instances) {
      if (inst.connectorId === 'docker') {
        try {
          const ctx = await this.instances.contextFor(inst);
          const t = dockerTargetFrom(ctx);
          out.push({ instanceId: inst.id, name: inst.name, targetKind: 'docker', hostIp: t.hostIp, deployable: t.deployable });
        } catch {
          out.push({ instanceId: inst.id, name: inst.name, targetKind: 'docker', hostIp: '', deployable: false });
        }
      } else {
        try {
          const ctx = await this.instances.contextFor(inst);
          const profile = ecsProfileFrom(ctx);
          out.push({ instanceId: inst.id, name: inst.name, targetKind: 'ecs', hostIp: regionOf(ctx), deployable: !!profile && !!profile.builderInstanceId });
        } catch {
          out.push({ instanceId: inst.id, name: inst.name, targetKind: 'ecs', hostIp: '', deployable: false });
        }
      }
    }
    return out;
  }

  private map(row: AppRow, deploymentCount: number): ReplicatorApp {
    const web = repoWebLinks(row.gitUrl);
    const links: ReplicatorAppLinks | undefined = web ? {
      repo: web.repo,
      releases: web.releases,
      ...(row.newerRelease ? { newerRelease: web.release(row.newerRelease) } : {}),
    } : undefined;
    return {
      id: row.id,
      name: row.name,
      gitUrl: row.gitUrl,
      gitRef: row.gitRef,
      gitPath: row.gitPath,
      gitCredKey: row.gitCredKey,
      variables: (row.variables as unknown as ReplicatorVariable[]) ?? [],
      fixedPorts: (row.fixedPorts as unknown as ReplicatorFixedPort[]) ?? [],
      usesGeneratedCompose: row.usesGeneratedCompose,
      compose: row.compose,
      importedFrom: (row.importedFrom as unknown as ReplicatorImportSource | null) ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      deploymentCount,
      newerRelease: row.newerRelease ?? null,
      ...(links ? { links } : {}),
    };
  }
}

/** A role the operator may hand-toggle between plain and secret. */
function isTogglable(role: ReplicatorVariable['role']): boolean {
  return role === 'plain' || role === 'secret';
}

/**
 * Merge a freshly-introspected schema onto the stored one. The repo compose is
 * authoritative for structure (role/default/containerPort/required) — so new
 * variables appear and vanished ones drop — but a variable that survives keeps
 * the operator's secret decision when both sides consider it togglable. Returns
 * the merged list plus a diff of what changed.
 */
function mergeSchema(
  existing: ReplicatorVariable[],
  fresh: ReplicatorVariable[],
): { variables: ReplicatorVariable[]; diff: ReplicatorSchemaDiff } {
  const prevByName = new Map(existing.map((v) => [v.name, v]));
  const freshNames = new Set(fresh.map((v) => v.name));
  const added: string[] = [];
  const roleChanged: ReplicatorSchemaDiff['roleChanged'] = [];

  const variables = fresh.map((f) => {
    const prev = prevByName.get(f.name);
    if (!prev) { added.push(f.name); return f; }
    let merged: ReplicatorVariable = { ...f };
    // Carry over an operator's secret toggle only where a toggle is meaningful.
    if (isTogglable(f.role) && isTogglable(prev.role) && prev.secret !== f.secret) {
      merged = { ...merged, secret: prev.secret, role: prev.secret ? 'secret' : 'plain' };
    }
    if (merged.role !== prev.role) roleChanged.push({ name: f.name, from: prev.role, to: merged.role });
    return merged;
  });

  // Hand-added variables have no counterpart in the repo, so re-reading it can
  // never "find" them — carry them through untouched rather than reporting them
  // removed. A repo that later declares the same name wins (it's in `fresh`).
  const manual = existing.filter((e) => e.source === 'manual' && !freshNames.has(e.name));
  const kept = new Set(manual.map((m) => m.name));

  const removed = existing.filter((e) => !freshNames.has(e.name) && !kept.has(e.name)).map((e) => e.name);
  return { variables: sanitizeVariables([...variables, ...manual]), diff: { added, removed, roleChanged } };
}

/** Keep only well-formed variables and normalize the effective secret flag. */
function sanitizeVariables(vars?: ReplicatorVariable[]): ReplicatorVariable[] {
  if (!Array.isArray(vars)) return [];
  return vars
    .filter((v) => v && typeof v.name === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(v.name))
    .map((v) => ({
      name: v.name,
      default: v.default ?? null,
      role: v.role,
      service: v.service ?? null,
      containerPort: v.containerPort ?? null,
      required: !!v.required,
      // Managed/port roles are never secret; otherwise honor the (possibly toggled) flag.
      secret: v.role === 'secret' ? true : v.role === 'plain' ? !!v.secret : false,
      // Schemas stored before env-file support carry no provenance — they were
      // all compose tokens.
      source: v.source ?? 'compose',
      envFile: v.envFile ?? null,
      comment: typeof v.comment === 'string' ? v.comment.slice(0, 400) : null,
    }))
    // A plain var toggled secret becomes role 'secret'; a secret toggled off becomes 'plain'.
    .map((v) => ({ ...v, role: v.secret && v.role === 'plain' ? 'secret' : !v.secret && v.role === 'secret' ? 'plain' : v.role }));
}

/** A valid TCP/UDP port number. */
function validPort(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 65535;
}

/**
 * Keep only well-formed fixed ports. Operator-added ports arrive here too (from
 * the register/refresh form), so this is the edge that validates them: a sane
 * port number, a sane range, and a known mode.
 */
function sanitizeFixedPorts(ports?: ReplicatorFixedPort[]): ReplicatorFixedPort[] {
  if (!Array.isArray(ports)) return [];
  const out: ReplicatorFixedPort[] = [];
  for (const p of ports) {
    if (!p || !validPort(p.containerPort) || !validPort(p.hostPort)) continue;
    const mode = p.mode === 'host_network' ? 'host_network' : 'published';
    const end = validPort(p.hostPortEnd) && p.hostPortEnd! >= p.hostPort ? p.hostPortEnd! : null;
    const variable = typeof p.variable === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(p.variable) ? p.variable : null;
    out.push({
      service: typeof p.service === 'string' ? p.service : null,
      containerPort: p.containerPort,
      hostPort: p.hostPort,
      hostPortEnd: end,
      mode,
      protocol: p.protocol === 'udp' ? 'udp' : 'tcp',
      // A host port that follows an env var is adjustable; a hardcoded one isn't.
      variable,
      adjustable: mode === 'host_network' ? !!variable : !!p.adjustable && !!variable,
      source: p.source === 'manual' ? 'manual' : 'compose',
    });
  }
  return out;
}

/**
 * Merge a freshly-introspected fixed-port list onto the stored one. The repo is
 * authoritative for its own ports, but ports the operator added by hand
 * (`source: 'manual'`) have no counterpart in the repo, so — like manual
 * variables — they're carried through a refresh rather than dropped.
 */
function mergeFixedPorts(existing: ReplicatorFixedPort[], fresh: ReplicatorFixedPort[]): ReplicatorFixedPort[] {
  const key = (p: ReplicatorFixedPort) => `${p.hostPort}-${p.hostPortEnd ?? ''}-${p.protocol ?? 'tcp'}-${p.mode}`;
  const freshKeys = new Set(fresh.map(key));
  const manual = (existing ?? []).filter((p) => p.source === 'manual' && !freshKeys.has(key(p)));
  return sanitizeFixedPorts([...fresh, ...manual]);
}
