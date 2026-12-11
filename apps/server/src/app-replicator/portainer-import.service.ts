import { createHash } from 'crypto';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type {
  IntrospectResult, PortainerDraftInput, PortainerEnvEntry, PortainerImportDraft,
  PortainerRegisterInput, PortainerStackList, PortainerStackSummary, ReplicatorApp, ReplicatorImportSource,
  ReplicatorVariable, PortainerComposeChange, PortainerEnvironmentInfo,
} from '@cerebro/shared';
import type { ConnectorInstance } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../logging/audit.service';
import { ConnectorInstanceService } from '../connectors/connector-instance.service';
import { DockerStackService } from '../connectors/docker/docker-stack.service';
import { PortainerApi, type PortainerEndpoint, type PortainerStack, shortGitRef, stackStatusName, stackTypeName } from '../connectors/portainer/portainer-api';
import { hostAccess } from '../stack-backup/docker-host';
import { inspectStack } from '../stack-backup/stack-inspect';
import { dockerTargetFrom } from './docker-target';
import { RepoIntrospectService } from './repo-introspect.service';
import { composeBuilds, stripSourceBuilds } from './compose-builds';
import { ReplicatorService } from './replicator.service';
import {
  hasBuild, hasRelativeBinds, isPortainerItself, looksSecret, rewriteRelativeBinds, rewriteStackEnvFile,
} from './portainer-compose';

/** A Cerebro Docker connector, as far as matching Portainer environments goes. */
interface DockerHost {
  instanceId: string;
  name: string;
  engineId: string | null;
  hostIp: string;
  deployable: boolean;
}

const HOST_CACHE_MS = 5 * 60_000;

interface ImportedApp { id: string; name: string; source: ReplicatorImportSource }

/** sha256 of compose text, line endings and trailing space normalized. */
export function hashText(text: string): string {
  const norm = text.replace(/\r\n/g, '\n').split('\n').map((l) => l.replace(/\s+$/, '')).join('\n').trim();
  return createHash('sha256').update(norm).digest('hex');
}

/** sha256 of a stack's env, order-independent. */
export function hashEnv(env: PortainerStack['Env']): string {
  const lines = (env ?? []).map((e) => `${String(e?.name ?? '')}=${e?.value == null ? '' : String(e.value)}`).sort();
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

/** What changed in Portainer since an import: the compose, only the env, or nothing. */
function driftOf(src: ReplicatorImportSource, compose: string, env: PortainerStack['Env']): 'compose' | 'env' | null {
  if (src.composeHash && hashText(compose) !== src.composeHash) return 'compose';
  if (src.envHash && hashEnv(env) !== src.envHash) return 'env';
  return null;
}

/** Host part of a Portainer environment URL (tcp://10.0.0.5:9001 → 10.0.0.5). */
function hostOfUrl(u?: string): string | null {
  const s = String(u ?? '').trim();
  if (!s || s.startsWith('unix:') || s.startsWith('npipe:')) return null;
  const m = /^[a-z]+:\/\/\[?([^\]/:]+)\]?/i.exec(s) ?? /^\[?([^\]/:]+)\]?/.exec(s);
  return m ? m[1].toLowerCase() : null;
}

/** Where a Portainer environment lives, for telling the server's own host from remote ones. */
export function environmentInfo(ep: PortainerEndpoint | undefined): PortainerEnvironmentInfo {
  if (!ep) return { kind: 'missing', address: null, up: null };
  const up = ep.Status === 1 ? true : ep.Status === 2 ? false : null;
  if (ep.Type === 4 || ep.Type === 7) return { kind: 'edge', address: null, up };
  const url = String(ep.URL ?? '').trim();
  if (!url || url.startsWith('unix:') || url.startsWith('npipe:')) return { kind: 'local', address: null, up };
  return { kind: 'remote', address: url.replace(/^[a-z]+:\/\//i, '').replace(/\/+$/, ''), up };
}

const list = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

/** Compose's project name for a stack name (same rule App Replicator deploys under). */
function composeProject(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
}

/**
 * Cross-checks over every listed stack: environments (from any Portainer
 * connector) that land on the same Cerebro host, and stacks that would run as
 * the same project on that host. Mutates the summaries.
 */
export function markSharedHosts(stacks: PortainerStackSummary[]): void {
  const envLabel = (s: PortainerStackSummary) => `${s.instanceName} · ${s.endpointName}`;
  const envsByHost = new Map<string, Map<string, string>>();
  for (const s of stacks) {
    if (!s.target) continue;
    const m = envsByHost.get(s.target.instanceId) ?? new Map<string, string>();
    m.set(`${s.instanceId}:${s.endpointId}`, envLabel(s));
    envsByHost.set(s.target.instanceId, m);
  }
  const byProject = new Map<string, PortainerStackSummary[]>();
  for (const s of stacks) {
    if (!s.target) continue;
    const envs = envsByHost.get(s.target.instanceId)!;
    const others = [...envs.entries()].filter(([k]) => k !== `${s.instanceId}:${s.endpointId}`).map(([, v]) => v);
    if (others.length) s.sharedHostWith = others;
    const key = `${s.target.instanceId}:${composeProject(s.name)}`;
    byProject.set(key, [...(byProject.get(key) ?? []), s]);
  }
  for (const group of byProject.values()) {
    if (group.length < 2) continue;
    for (const s of group) {
      const other = group.find((x) => x !== s)!;
      s.nameClashWith = `${other.name} (${envLabel(other)})`;
    }
  }
}

/**
 * Import Portainer stacks into App Replicator (docs/portainer-import.md), phase 1:
 * list every stack across the Portainer connectors, draft an App Replicator app
 * from one (compose from Portainer's editor, env values, Git settings, relative
 * binds resolved to real host paths) for review, and register it. Read-only
 * towards Portainer and the Docker hosts — nothing running is touched.
 */
@Injectable()
export class PortainerImportService {
  private hostCache: { at: number; hosts: DockerHost[] } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly instances: ConnectorInstanceService,
    private readonly stacks: DockerStackService,
    private readonly repo: RepoIntrospectService,
    private readonly replicator: ReplicatorService,
    private readonly audit: AuditService,
  ) {}

  // ── Listing ────────────────────────────────────────────────────────

  async list(): Promise<PortainerStackList> {
    const portainers = (await this.instances.list()).filter((i) => i.enabled && i.connectorId === 'portainer');
    if (!portainers.length) return { stacks: [], errors: [], noConnectors: true };
    const [hosts, imported] = await Promise.all([this.dockerHosts(), this.importedIndex()]);
    const stacks: PortainerStackSummary[] = [];
    const errors: PortainerStackList['errors'] = [];
    await Promise.all(portainers.map(async (inst) => {
      try {
        const api = await this.apiFor(inst);
        const [list, eps] = await Promise.all([api.stacks(), api.endpoints().catch(() => [] as PortainerEndpoint[])]);
        const engineIds = await this.engineIds(api, [...new Set(list.map((s) => s.EndpointId))]);
        const mine = list.map((s) => this.summarize(inst, s, eps, engineIds, hosts, imported));
        // Only imported stacks need their compose read, to say whether it changed since.
        await Promise.all(mine.map(async (sum, i) => {
          const prior = imported.get(`${inst.id}:${list[i].Id}`);
          if (!prior?.source.composeHash) return;
          const text = await api.stackFile(list[i].Id).catch(() => null);
          if (text != null) sum.changedSinceImport = driftOf(prior.source, text, list[i].Env);
        }));
        stacks.push(...mine);
      } catch (err) {
        errors.push({ instanceId: inst.id, instanceName: inst.name, message: err instanceof Error ? err.message : 'Could not read Portainer.' });
      }
    }));
    markSharedHosts(stacks);
    stacks.sort((a, b) => a.instanceName.localeCompare(b.instanceName) || a.name.localeCompare(b.name, undefined, { numeric: true }));
    return { stacks, errors, noConnectors: false };
  }

  // ── Draft (read + map, no writes) ──────────────────────────────────

  async draft(instanceId: string, stackId: number, input: PortainerDraftInput = {}): Promise<PortainerImportDraft> {
    const inst = await this.portainerOrThrow(instanceId);
    const api = await this.apiFor(inst);
    const stack = await api.stack(stackId).catch((e) => { throw new NotFoundException(e instanceof Error ? e.message : 'Stack not found in Portainer.'); });
    const [eps, hosts, imported, originalCompose] = await Promise.all([
      api.endpoints().catch(() => [] as PortainerEndpoint[]),
      this.dockerHosts(),
      this.importedIndex(),
      api.stackFile(stackId).catch(() => ''),
    ]);
    const engineIds = await this.engineIds(api, [stack.EndpointId]);
    const summary = this.summarize(inst, stack, eps, engineIds, hosts, imported);

    const warnings: string[] = [];
    const blockers: string[] = [];
    const changes: PortainerComposeChange[] = [];
    if (summary.type !== 'compose') blockers.push(`This is a ${summary.type} stack. App Replicator deploys Docker Compose stacks only.`);
    if (!originalCompose.trim()) blockers.push("Portainer didn't return a compose file for this stack.");
    if (isPortainerItself(originalCompose)) blockers.push('This stack runs Portainer itself, so it stays in Portainer.');
    if (summary.state === 'imported') warnings.push(`An app was already registered from this stack ("${summary.importedAppName}"). Update it to what Portainer runs now, or register a second app.`);
    if (!summary.target) warnings.push(`Portainer environment "${summary.endpointName}" doesn't match any of Cerebro's Docker connectors. You can still register the app; to deploy it, add that host as a Docker connector with SSH.`);
    else if (!summary.target.deployable) warnings.push(`${summary.target.name} has no SSH set up in Cerebro, which App Replicator needs to deploy there.`);

    const git = summary.git;
    const source: 'compose' | 'git' = git ? 'git' : 'compose';
    let compose: string | undefined;
    let introspect: IntrospectResult | null = null;

    if (source === 'compose' && originalCompose.trim()) {
      // stack.env → .env, then builds, then relative binds → the paths the containers really use.
      const envRw = rewriteStackEnvFile(originalCompose);
      changes.push(...envRw.changes);
      let text = envRw.text;
      if (hasBuild(text)) {
        const b = await this.resolveBuilds(text, summary, stack.Name);
        text = b.text;
        changes.push(...b.changes);
        warnings.push(...b.warnings);
        blockers.push(...b.blockers);
      }
      if (hasRelativeBinds(text)) {
        const resolver = await this.bindResolver(summary, stack.Name);
        const bindRw = rewriteRelativeBinds(text, resolver ?? (() => undefined));
        text = bindRw.text;
        changes.push(...bindRw.changes);
        if (bindRw.unresolved.length) {
          warnings.push(
            `Couldn't find the host path for ${bindRw.unresolved.map((u) => `${u.service ? `${u.service}: ` : ''}${u.from}`).join(', ')}` +
            `${resolver ? ' (no running container uses it)' : summary.target ? ` (couldn't inspect the stack on ${summary.target.name})` : ' (the host isn\'t in Cerebro)'}. ` +
            "Under App Replicator a relative path points into the deployment's own folder, so edit these to the absolute host path before deploying, or the app starts on an empty folder.",
          );
        }
      }
      if (changes.some((c) => c.kind === 'relative-bind' && c.note)) {
        warnings.push("Some data lives inside Portainer's own stack folder (see the bind mounts below). Deleting the stack in Portainer deletes that data, so move it before you ever remove the stack there.");
      }
      compose = text;
      if (!blockers.length) {
        try { introspect = this.repo.introspectText(compose); }
        catch (e) { blockers.push(e instanceof Error ? e.message : 'The compose could not be read.'); }
      }
    } else if (git) {
      if (hasRelativeBinds(originalCompose)) {
        warnings.push("The repo's compose uses relative bind mounts (./…). Under App Replicator those point into the deployment's checkout, not Portainer's folder, so the app would start on an empty folder. Change them to absolute host paths in the repo, or add the real paths as volume mounts when you deploy.");
      }
      if (/stack\.env/.test(originalCompose)) {
        warnings.push("The repo's compose reads Portainer's stack.env, which App Replicator doesn't write. Change it to .env in the repo (Cerebro writes the deployment's values there).");
      }
      try {
        introspect = await this.repo.introspect({ gitUrl: git.url, gitRef: git.ref, gitPath: git.path || undefined, gitCredKey: input.gitCredKey || undefined });
        if (introspect.needsStarter) blockers.push(introspect.warnings[introspect.warnings.length - 1] ?? "Couldn't find a compose file in the repo.");
      } catch (e) {
        blockers.push(`Couldn't read the Git repo: ${e instanceof Error ? e.message : 'clone failed'}${input.gitCredKey ? '' : ' Pick a Git credential if the repo is private.'}`);
      }
    }
    if (introspect) warnings.push(...introspect.warnings.filter((w) => !/^Relative bind mounts/.test(w)));

    // Env: where each of the stack's values goes, and which variables flip secret.
    const variables: ReplicatorVariable[] = (introspect?.variables ?? []).map((v) => ({ ...v }));
    const byName = new Map(variables.map((v) => [v.name, v]));
    const env: PortainerEnvEntry[] = [];
    for (const e of stack.Env ?? []) {
      const name = String(e?.name ?? '').trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
      const value = e?.value == null ? '' : String(e.value);
      const v = byName.get(name);
      if (!v) { env.push({ name, value, secret: looksSecret(name), use: 'extra' }); continue; }
      if (v.role === 'host_port') { env.push({ name, value, secret: false, use: 'port' }); continue; }
      if (v.role === 'image_tag' || v.role === 'container_name') { env.push({ name, value, secret: false, use: 'managed' }); continue; }
      const secret = v.secret || looksSecret(name);
      if (secret && v.role === 'plain') { v.secret = true; v.role = 'secret'; }
      env.push({ name, value, secret, use: 'variable' });
    }
    if (env.some((e) => e.use === 'managed')) {
      warnings.push(`Cerebro sets ${env.filter((e) => e.use === 'managed').map((e) => e.name).join(', ')} per deployment (image tag / container name), so the Portainer value${env.filter((e) => e.use === 'managed').length > 1 ? 's are' : ' is'} not carried over.`);
    }

    return {
      stack: summary,
      name: stack.Name,
      source,
      compose,
      originalCompose,
      gitUrl: git?.url,
      gitRef: git?.ref,
      gitPath: git?.path || introspect?.composePath || undefined,
      introspect,
      variables,
      fixedPorts: introspect?.fixedPorts ?? [],
      env,
      changes,
      warnings,
      blockers,
    };
  }

  // ── Register ───────────────────────────────────────────────────────

  async register(instanceId: string, stackId: number, input: PortainerRegisterInput, actor: { actorId?: string; actorEmail?: string }): Promise<ReplicatorApp> {
    const inst = await this.portainerOrThrow(instanceId);
    const api = await this.apiFor(inst);
    const stack = await api.stack(stackId).catch(() => { throw new NotFoundException('That stack is no longer in Portainer.'); });
    if (stackTypeName(stack.Type) !== 'compose') throw new BadRequestException('Only Docker Compose stacks can be imported.');
    if (input.source !== 'git' && !input.compose?.trim()) throw new BadRequestException('The compose is empty.');
    const original = await api.stackFile(stackId).catch(() => '');
    const importedFrom: ReplicatorImportSource = {
      source: 'portainer', instanceId, stackId, stackName: stack.Name, endpointId: stack.EndpointId, importedAt: new Date().toISOString(),
      composeHash: original ? hashText(original) : null,
      envHash: hashEnv(stack.Env),
    };
    if (input.updateAppId) {
      // Re-import into the app that came from this stack: new compose and schema, same app.
      const existing = await this.prisma.replicatorApp.findUnique({ where: { id: input.updateAppId } });
      const src = existing?.importedFrom as unknown as ReplicatorImportSource | null;
      if (!existing || src?.source !== 'portainer' || src.instanceId !== instanceId || src.stackId !== stackId) {
        throw new BadRequestException('That app was not imported from this stack.');
      }
      if (input.source === 'git' ? !!existing.compose : !existing.compose) {
        throw new BadRequestException(input.source === 'git'
          ? 'The stack now deploys from Git but the app holds a pasted compose. Register it as a new app instead.'
          : 'The app deploys from Git, so its compose lives in the repo. Register it as a new app instead.');
      }
      const app = await this.replicator.updateApp(existing.id, input.source === 'git'
        ? { name: input.name, gitUrl: input.gitUrl, gitRef: input.gitRef, gitPath: input.gitPath, gitCredKey: input.gitCredKey ?? null, variables: input.variables, fixedPorts: input.fixedPorts }
        : { name: input.name, compose: input.compose ?? '', variables: input.variables, fixedPorts: input.fixedPorts });
      await this.prisma.replicatorApp.update({ where: { id: existing.id }, data: { importedFrom: importedFrom as unknown as object } });
      await this.audit.record({
        ...actor, action: 'replicator.reimport', target: app.name,
        meta: { from: 'portainer', portainer: inst.name, stackId, stackName: stack.Name, appId: app.id },
      }).catch(() => undefined);
      return { ...app, importedFrom };
    }
    const app = input.source === 'git'
      ? await this.replicator.registerApp({
        name: input.name, gitUrl: input.gitUrl, gitRef: input.gitRef, gitPath: input.gitPath, gitCredKey: input.gitCredKey ?? null,
        variables: input.variables, fixedPorts: input.fixedPorts,
      }, importedFrom)
      : await this.replicator.registerApp({
        name: input.name, compose: input.compose ?? '', variables: input.variables, fixedPorts: input.fixedPorts,
      }, importedFrom);
    await this.audit.record({
      ...actor, action: 'replicator.import', target: app.name,
      meta: { from: 'portainer', portainer: inst.name, stackId, stackName: stack.Name, appId: app.id },
    }).catch(() => undefined);
    return app;
  }

  /**
   * One stack with its client and summary (host match included) — what the adopt
   * in place flow (replicator-adopt/) starts from. Reads only.
   */
  async locate(instanceId: string, stackId: number): Promise<{ api: PortainerApi; stack: PortainerStack; summary: PortainerStackSummary; compose: string }> {
    const inst = await this.portainerOrThrow(instanceId);
    const api = await this.apiFor(inst);
    const stack = await api.stack(stackId).catch((e) => {
      throw new NotFoundException(e instanceof Error ? `That stack is no longer in Portainer: ${e.message}` : 'That stack is no longer in Portainer.');
    });
    const [eps, hosts, imported, compose] = await Promise.all([
      api.endpoints().catch(() => [] as PortainerEndpoint[]),
      this.dockerHosts(),
      this.importedIndex(),
      api.stackFile(stackId).catch(() => ''),
    ]);
    const engineIds = await this.engineIds(api, [stack.EndpointId]);
    const summary = this.summarize(inst, stack, eps, engineIds, hosts, imported);
    const prior = imported.get(`${inst.id}:${stack.Id}`);
    if (prior?.source.composeHash && compose) summary.changedSinceImport = driftOf(prior.source, compose, stack.Env);
    // Other environments on the same host and same-name stacks only show across the whole list.
    const all = await this.list().catch(() => null);
    const listed = all?.stacks.find((x) => x.instanceId === inst.id && x.stackId === stack.Id);
    if (listed) { summary.sharedHostWith = listed.sharedHostWith; summary.nameClashWith = listed.nameClashWith; }
    return { api, stack, summary, compose };
  }

  /** A Portainer client for an instance (used to put a stack back after an adopt). */
  async clientFor(instanceId: string): Promise<PortainerApi> {
    return this.apiFor(await this.portainerOrThrow(instanceId));
  }

  // ── Helpers ────────────────────────────────────────────────────────

  private summarize(
    inst: ConnectorInstance, s: PortainerStack, eps: PortainerEndpoint[], engineIds: Map<number, string | null>,
    hosts: DockerHost[], imported: Map<string, ImportedApp>,
  ): PortainerStackSummary {
    const ep = eps.find((e) => e.Id === s.EndpointId);
    const type = stackTypeName(s.Type);
    const git = s.GitConfig?.URL
      ? { url: s.GitConfig.URL, ref: shortGitRef(s.GitConfig.ReferenceName), path: s.GitConfig.ConfigFilePath || s.EntryPoint || '' }
      : null;
    const target = this.matchHost(engineIds.get(s.EndpointId) ?? null, ep, inst, hosts);
    const prior = imported.get(`${inst.id}:${s.Id}`);
    let state: PortainerStackSummary['state'] = 'ready';
    let reason: string | undefined;
    if (type !== 'compose') { state = 'unsupported'; reason = `${type === 'unknown' ? 'Unknown' : type[0].toUpperCase() + type.slice(1)} stacks can't be deployed by App Replicator.`; }
    else if (prior) { state = 'imported'; reason = `Registered as "${prior.name}".`; }
    else if (!ep) { state = 'needs_input'; reason = `Portainer didn't return environment ${s.EndpointId}: it was deleted, or the API token can't see it.`; }
    else if (!target) { state = 'needs_input'; reason = 'Its host isn\'t one of Cerebro\'s Docker connectors yet.'; }
    else if (!target.deployable) { state = 'needs_input'; reason = `${target.name} has no SSH set up in Cerebro.`; }
    else if (git?.url && s.GitConfig?.Authentication) { state = 'needs_input'; reason = 'Private Git repo: pick a Git credential.'; }
    return {
      instanceId: inst.id,
      instanceName: inst.name,
      stackId: s.Id,
      name: s.Name,
      type,
      status: stackStatusName(s.Status),
      endpointId: s.EndpointId,
      endpointName: ep?.Name ?? `Environment ${s.EndpointId}`,
      environment: environmentInfo(ep),
      git,
      envCount: s.Env?.length ?? 0,
      target,
      state,
      reason,
      importedAppId: prior?.id,
      importedAppName: prior?.name,
    };
  }

  /** Portainer environment → Cerebro Docker connector: by Docker engine id, else by host. */
  private matchHost(engineId: string | null, ep: PortainerEndpoint | undefined, inst: ConnectorInstance, hosts: DockerHost[]): PortainerStackSummary['target'] {
    const pick = (h: DockerHost, matchedBy: 'engine-id' | 'host') => ({ instanceId: h.instanceId, name: h.name, deployable: h.deployable, matchedBy });
    if (engineId) {
      const h = hosts.find((x) => x.engineId === engineId);
      if (h) return pick(h, 'engine-id');
    }
    // A local-socket environment is the Portainer server's own host.
    const host = hostOfUrl(ep?.URL) ?? (ep?.URL?.startsWith('unix:') ? hostOfUrl(String((inst.config as Record<string, unknown>)?.baseUrl ?? '')) : null);
    if (host) {
      const matches = hosts.filter((x) => x.hostIp.toLowerCase() === host);
      if (matches.length === 1) return pick(matches[0], 'host');
    }
    return null;
  }

  private async engineIds(api: PortainerApi, endpointIds: number[]): Promise<Map<number, string | null>> {
    const out = new Map<number, string | null>();
    await Promise.all(endpointIds.map(async (id) => {
      const info = await api.dockerInfo(id).catch(() => null);
      out.set(id, info?.ID ?? null);
    }));
    return out;
  }

  /** Cerebro's Docker connectors with their engine id (cached briefly — /info is cheap but N hosts add up). */
  private async dockerHosts(): Promise<DockerHost[]> {
    if (this.hostCache && Date.now() - this.hostCache.at < HOST_CACHE_MS) return this.hostCache.hosts;
    const insts = (await this.instances.list()).filter((i) => i.enabled && i.connectorId === 'docker');
    const hosts = await Promise.all(insts.map(async (inst): Promise<DockerHost> => {
      try {
        const ctx = await this.instances.contextFor(inst);
        const t = dockerTargetFrom(ctx);
        const info = await hostAccess(ctx, this.stacks).api.info().catch(() => null);
        return { instanceId: inst.id, name: inst.name, engineId: info?.ID ?? null, hostIp: t.hostIp, deployable: t.deployable };
      } catch {
        return { instanceId: inst.id, name: inst.name, engineId: null, hostIp: '', deployable: false };
      }
    }));
    this.hostCache = { at: Date.now(), hosts };
    return hosts;
  }

  /**
   * Resolve (service, container path) → the host path a container of this stack
   * uses, from the Engine API's view of the stack on its matched host. Null when
   * the host isn't known or the stack's containers can't be found there.
   */
  /**
   * A Portainer stack that builds its image (docs/portainer-import.md, "Stacks that
   * build their image"). The stack is running, so the image it built is on the host:
   * - an inline Dockerfile that needs no files (Cerebro's "Patch the base image") is
   *   kept as is: here compose finds the image already built, and a new host builds it;
   * - a build from source files (which a pasted compose doesn't have) is dropped so
   *   the app runs the image already on the host. Only that host has it, so a move or
   *   a copy elsewhere needs it in a registry (the move checks say so);
   * - with no image: name, compose's own tag (<project>-<service>) is used when the
   *   host has it; otherwise it's a blocker.
   */
  private async resolveBuilds(text: string, summary: PortainerStackSummary, stackName: string): Promise<{
    text: string; changes: PortainerComposeChange[]; warnings: string[]; blockers: string[];
  }> {
    const changes: PortainerComposeChange[] = [];
    const warnings: string[] = [];
    const blockers: string[] = [];
    const builds = composeBuilds(text);
    const host = summary.target?.name ?? 'the host';
    const inline = builds.filter((b) => b.selfContained);
    for (const b of inline) {
      changes.push({
        kind: 'build', service: b.service, from: 'build: (inline Dockerfile)', to: `kept: runs ${b.image ?? 'the image'} already on ${host}`,
      });
    }
    if (inline.length) {
      warnings.push(`${list(inline.map((b) => b.service))} ${inline.length > 1 ? 'build their images' : 'builds its image'} from an inline Dockerfile that needs no files, so Cerebro keeps the build: section. On ${host} the image built there is reused; on another host the deploy builds it, and a redeploy with Rebuild builds it fresh (picking up new base fixes).`);
    }
    const fromSource = builds.filter((b) => !b.selfContained);
    if (!fromSource.length) return { text, changes, warnings, blockers };

    // No image: name → compose tags the build <project>-<service>; use it if the host has it.
    const addImage: Record<string, string> = {};
    const unnamed = fromSource.filter((b) => !b.image);
    if (unnamed.length) {
      const api = await this.hostApi(summary);
      const project = composeProject(stackName);
      for (const b of unnamed) {
        for (const ref of [`${project}-${b.service}`, `${project}_${b.service}`]) {
          if (api && await api.imageExists(ref).catch(() => false)) { addImage[b.service] = ref; break; }
        }
      }
      const missing = unnamed.filter((b) => !addImage[b.service]);
      if (missing.length) {
        blockers.push(`${list(missing.map((b) => b.service))} ${missing.length > 1 ? 'build their images' : 'builds its image'} from source files and the compose doesn't name the image, ${summary.target ? `and Cerebro couldn't find it on ${host}` : "and the host isn't in Cerebro to look it up"}. Add the image the container runs now (image: …) to the compose, or point the app at the Git repo with the source.`);
        return { text, changes, warnings, blockers };
      }
    }
    try {
      text = stripSourceBuilds(text, fromSource.map((b) => b.service), addImage);
    } catch (e) {
      blockers.push(`${e instanceof Error ? e.message : "Couldn't remove the build: section."} Replace build: with the "image:" that is already on the host, or point the app at the Git repo.`);
      return { text, changes, warnings, blockers };
    }
    for (const b of fromSource) {
      const image = b.image ?? addImage[b.service];
      changes.push({
        kind: 'build', service: b.service, from: `build: (${b.why})`, to: `runs ${image}, already on ${host}`,
        note: `Only ${host} has this image. Deploying it anywhere else needs the image in a registry, or the app registered from its Git repo.`,
      });
    }
    return { text, changes, warnings, blockers };
  }

  private async hostApi(summary: PortainerStackSummary) {
    if (!summary.target) return null;
    try {
      const inst = await this.instances.get(summary.target.instanceId);
      const ctx = await this.instances.contextFor(inst);
      return hostAccess(ctx, this.stacks).api;
    } catch {
      return null;
    }
  }

  private async bindResolver(summary: PortainerStackSummary, stackName: string) {
    if (!summary.target) return null;
    try {
      const inst = await this.instances.get(summary.target.instanceId);
      const ctx = await this.instances.contextFor(inst);
      const { api } = hostAccess(ctx, this.stacks);
      // Compose lowercases project names; Portainer uses the stack name as the project.
      const insp = await inspectStack(api, stackName.toLowerCase()).catch(() => inspectStack(api, stackName));
      const byService = new Map<string, string>();
      const byTarget = new Map<string, Set<string>>();
      for (const c of insp.containers) {
        for (const m of c.mounts) {
          if (m.type !== 'bind' || !m.source || !m.destination) continue;
          if (c.service) byService.set(`${c.service}\u0000${m.destination}`, m.source);
          const set = byTarget.get(m.destination) ?? new Set<string>();
          set.add(m.source);
          byTarget.set(m.destination, set);
        }
      }
      return (service: string | null, target: string): string | undefined => {
        const t = target.replace(/\/+$/, '') || '/';
        const exact = service ? byService.get(`${service}\u0000${t}`) : undefined;
        if (exact) return exact;
        const any = byTarget.get(t);
        return any && any.size === 1 ? [...any][0] : undefined;
      };
    } catch {
      return null;
    }
  }

  private async importedIndex(): Promise<Map<string, ImportedApp>> {
    const rows = await this.prisma.replicatorApp.findMany({ select: { id: true, name: true, importedFrom: true } });
    const out = new Map<string, ImportedApp>();
    for (const r of rows) {
      const src = r.importedFrom as unknown as ReplicatorImportSource | null;
      if (src?.source === 'portainer') out.set(`${src.instanceId}:${src.stackId}`, { id: r.id, name: r.name, source: src });
    }
    return out;
  }

  private async portainerOrThrow(id: string): Promise<ConnectorInstance> {
    const inst = await this.instances.get(id).catch(() => null);
    if (!inst || inst.connectorId !== 'portainer') throw new NotFoundException('That Portainer connector no longer exists.');
    return inst;
  }

  private async apiFor(inst: ConnectorInstance): Promise<PortainerApi> {
    const ctx = await this.instances.contextFor(inst);
    return new PortainerApi({
      baseUrl: String(ctx.config.baseUrl ?? ''),
      apiToken: String(ctx.config.apiToken ?? ''),
      insecureSkipVerify: ctx.config.insecureSkipVerify === true || ctx.config.insecureSkipVerify === 'true',
    });
  }
}

