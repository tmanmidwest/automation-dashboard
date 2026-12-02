import { BadGatewayException, BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { lookup, reverse } from 'dns/promises';
import { heldMessage } from './deletion-hold';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../logging/audit.service';
import { ConnectorInstanceService } from '../connectors/connector-instance.service';
import { IngressOps } from './ingress-ops.service';
import { dockerTargetFrom } from './docker-target';
import type {
  AddIngressInput, IngressTarget, CfTunnelOption, NpmCertOption, ReplicatorIngress, ReplicatorPort, ReplicatorIngressKind,
  ReplicatorFoundRoute,
  TargetKind, EcsDeploymentRefs,
} from '@cerebro/shared';
import type { ReplicatorDeployment as DeploymentRow } from '@prisma/client';
import type { ActorCtx } from '../secrets/secrets.service';
import type { ReplicatorIngress as IngressRow } from '@prisma/client';

const CF = 'cloudflare';
const NPM = 'nginx-proxy-manager';

/**
 * App Replicator Phase 2 — expose a deployment's published port through a
 * Cloudflare tunnel public-hostname route or an Nginx Proxy Manager proxy host,
 * by driving those connectors' own operations. CF's add/delete-route are
 * resource-scoped (the tunnel is the resourceId); NPM's create is a `create` op
 * and its delete is `deleteResource('proxy_host', id)`. See docs/app-replicator.md.
 */
@Injectable()
export class IngressService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly instances: ConnectorInstanceService,
    private readonly audit: AuditService,
    private readonly ops: IngressOps,
  ) {}

  /** Cloudflare + NPM connector instances that can front a deployment. */
  async listTargets(): Promise<IngressTarget[]> {
    const list = await this.instances.list();
    return list
      .filter((i) => i.enabled && (i.connectorId === CF || i.connectorId === NPM))
      .map((i) => ({ instanceId: i.id, name: i.name, kind: (i.connectorId === CF ? 'cloudflare' : 'npm') as ReplicatorIngressKind }));
  }

  /** Tunnels offered by a Cloudflare instance (for the ingress picker). */
  async listTunnels(instanceId: string): Promise<CfTunnelOption[]> {
    const res = await this.instances.listResources(instanceId, 'tunnel').catch(() => []);
    // Editability (local vs remote) is enforced by the connector op; surfaced there if a
    // local tunnel is chosen. We list all and let the add guard reject a local one.
    return res.map((r) => ({ id: r.id, name: r.name, editable: true }));
  }

  /** Certificates offered by an NPM instance (id 0 = None / HTTP-only). */
  async listCerts(instanceId: string): Promise<NpmCertOption[]> {
    const opts = await this.instances.resolveOptions(instanceId, 'npm-certs', {}).catch(() => []);
    return opts.map((o) => ({ id: Number(o.value) || 0, name: o.label }));
  }

  async listForDeployment(deploymentId: string): Promise<ReplicatorIngress[]> {
    const rows = await this.prisma.replicatorIngress.findMany({ where: { deploymentId }, orderBy: { createdAt: 'asc' } });
    const names = await this.instanceNames();
    return rows.map((r) => this.map(r, names.get(r.instanceId)));
  }

  // ── Add ────────────────────────────────────────────────────────────

  async add(deploymentId: string, input: AddIngressInput, actor: ActorCtx): Promise<ReplicatorIngress> {
    const dep = await this.prisma.replicatorDeployment.findUnique({ where: { id: deploymentId } });
    if (!dep) throw new NotFoundException('Deployment not found.');
    if (dep.deleteAt || dep.status === 'deleting') throw new BadRequestException(heldMessage(dep.project));

    const hostname = input.hostname?.trim();
    if (!hostname) throw new BadRequestException('A hostname is required.');

    // ECS deployments front their ALB with a Cloudflare DNS record, not a tunnel/NPM.
    if (((dep.targetKind as TargetKind) ?? 'docker') === 'ecs') {
      return this.addEcs(dep, input, hostname, actor);
    }

    const ports = (dep.ports as unknown as ReplicatorPort[]) ?? [];
    if (!ports.some((p) => p.hostPort === input.hostPort)) {
      throw new BadRequestException('That port is not published by this deployment.');
    }

    const hostIp = await this.hostIpFor(dep.dockerInstanceId);
    if (!hostIp) throw new BadRequestException('Could not determine the deployment host IP from its Docker connector.');

    // The actual route create is shared with the stack migrator via IngressOps;
    // IngressService keeps the deployment/row bookkeeping around it.
    let ref: string;
    if (input.kind === 'cloudflare') {
      if (!input.tunnelId) throw new BadRequestException('Pick a Cloudflare tunnel.');
      await this.ops.cfAddRoute(input.instanceId, input.tunnelId, hostname, hostIp, input.hostPort, true);
      ref = input.tunnelId; // delete needs the tunnel id + hostname (stored in its column)
    } else if (input.kind === 'npm') {
      ref = await this.ops.npmCreateHost(input.instanceId, hostname, hostIp, input.hostPort, input.certificateId ?? 0, !!input.sslForced);
    } else {
      throw new BadRequestException('Unknown ingress kind.');
    }

    const row = await this.prisma.replicatorIngress.create({
      data: { deploymentId, kind: input.kind, instanceId: input.instanceId, service: portService(ports, input.hostPort), hostPort: input.hostPort, hostname, ref },
    });
    await this.audit.record({ ...actor, action: 'replicator.ingress_add', target: `${dep.project} → ${hostname}`, meta: { kind: input.kind } });
    const names = await this.instanceNames();
    return this.map(row, names.get(row.instanceId));
  }

  /**
   * ECS ingress: add an ALB host-header rule (hostname → the deployment's target
   * group) on its AWS connector, plus a proxied Cloudflare CNAME (hostname → the
   * ALB DNS name) on the chosen CF connector. Both handles are stored so teardown
   * can undo them. Best-effort rollback of the rule if the DNS step fails.
   */
  private async addEcs(dep: DeploymentRow, input: AddIngressInput, hostname: string, actor: ActorCtx): Promise<ReplicatorIngress> {
    const refs = (dep.ecs as unknown as EcsDeploymentRefs | null) ?? null;
    if (!refs?.albListenerArn || !refs.targetGroupArn || !refs.albDnsName) {
      throw new BadRequestException('This ECS deployment has no load balancer to route to — it has no published port, or no ALB security group was configured on the AWS connector.');
    }
    if (input.kind !== 'cloudflare') throw new BadRequestException('ECS deployments are exposed via a Cloudflare DNS record — choose a Cloudflare target.');

    // 1. ALB listener rule on the deployment's AWS connector.
    const ruleRes = await this.instances.runResourceOperationAwait(dep.dockerInstanceId, 'alb-create-rule', undefined, {
      rule: { listenerArn: refs.albListenerArn, hostname, targetGroupArn: refs.targetGroupArn },
    });
    if (!ruleRes.ok) throw new BadGatewayException(ruleRes.message || 'Could not add the ALB listener rule.');
    const ruleArn = String(ruleRes.data?.ruleArn ?? '');

    // 2. Resolve the CF zone for the hostname, then create a proxied CNAME → ALB.
    const zoneId = await this.resolveZone(input.instanceId, hostname);
    if (!zoneId) {
      await this.instances.runResourceOperationAwait(dep.dockerInstanceId, 'alb-delete-rule', undefined, { ruleArn }).catch(() => {});
      throw new BadRequestException('No Cloudflare zone on that connector matches the hostname.');
    }
    const dnsRes = await this.instances.runResourceOperationAwait(input.instanceId, 'create-dns-record', undefined, {
      zone: zoneId, type: 'CNAME', name: hostname, content: refs.albDnsName, proxied: true,
    });
    if (!dnsRes.ok || !dnsRes.createdResourceId) {
      await this.instances.runResourceOperationAwait(dep.dockerInstanceId, 'alb-delete-rule', undefined, { ruleArn }).catch(() => {});
      throw new BadGatewayException(dnsRes.message || 'Cloudflare rejected the DNS record.');
    }

    const ports = (dep.ports as unknown as ReplicatorPort[]) ?? [];
    const row = await this.prisma.replicatorIngress.create({
      data: {
        deploymentId: dep.id,
        kind: 'cloudflare',
        instanceId: input.instanceId,
        service: ports[0]?.service ?? 'app',
        hostPort: refs.routedContainerPort ?? 0,
        hostname,
        ref: dnsRes.createdResourceId, // "zoneId:recordId" — the CF teardown handle
        meta: { ruleArn, awsInstanceId: dep.dockerInstanceId },
      },
    });
    await this.audit.record({ ...actor, action: 'replicator.ingress_add', target: `${dep.project} → ${hostname}`, meta: { kind: 'ecs-alb' } });
    const names = await this.instanceNames();
    return this.map(row, names.get(row.instanceId));
  }

  /** Longest-suffix match of a hostname against the CF connector's zones → zone id. */
  private async resolveZone(cfInstanceId: string, hostname: string): Promise<string | null> {
    const zones = await this.instances.listResources(cfInstanceId, 'zone').catch(() => []);
    let bestId: string | null = null;
    let bestLen = -1;
    for (const z of zones) {
      const n = z.name;
      if (n && (hostname === n || hostname.endsWith(`.${n}`)) && n.length > bestLen) { bestId = z.id; bestLen = n.length; }
    }
    return bestId;
  }

  // ── Remove ─────────────────────────────────────────────────────────

  async remove(ingressId: string, actor: ActorCtx): Promise<{ ok: boolean; message: string }> {
    const row = await this.prisma.replicatorIngress.findUnique({ where: { id: ingressId } });
    if (!row) throw new NotFoundException('Ingress not found.');
    const problem = await this.teardown(row);
    await this.prisma.replicatorIngress.delete({ where: { id: row.id } });
    await this.audit.record({ ...actor, action: 'replicator.ingress_remove', target: row.hostname, meta: { kind: row.kind, problem } });
    return problem
      ? { ok: true, message: `Removed the ingress record. The route may need manual cleanup: ${problem}` }
      : { ok: true, message: `Removed ingress for ${row.hostname}.` };
  }

  /** Tear down every ingress for a deployment (called during deployment teardown). */
  async removeAllForDeployment(deploymentId: string): Promise<string[]> {
    const rows = await this.prisma.replicatorIngress.findMany({ where: { deploymentId } });
    const problems: string[] = [];
    for (const row of rows) {
      const p = await this.teardown(row);
      if (p) problems.push(`${row.hostname}: ${p}`);
    }
    // Rows themselves cascade-delete with the deployment; nothing else to do here.
    return problems;
  }

  /**
   * Re-point every (tunnel/NPM) ingress route of a deployment at a new upstream host
   * — used when the stack migrator moves a replicator deployment to another host, so
   * the public hostnames follow. In-place upsert via IngressOps (CF edit-route / NPM
   * edit-proxy-host), keyed by hostname; the stored `ref`/`hostPort` are unchanged.
   * ECS/ALB ingress is skipped (its routing is ALB-based, not a host IP). Best-effort;
   * returns problem strings.
   */
  /**
   * Point every route of a deployment at a new upstream host — used on a stack
   * migration's cutover/rollback. `portMap` (old host port → new) remaps a route
   * whose published port changed in the migration, so the route follows the port as
   * well as the host; the stored `ReplicatorIngress.hostPort` is updated to match so
   * a later re-point (and the record itself) stays correct.
   */
  async repointForDeployment(deploymentId: string, upstreamHost: string, portMap?: Record<number, number>): Promise<string[]> {
    const rows = await this.prisma.replicatorIngress.findMany({ where: { deploymentId } });
    const problems: string[] = [];
    for (const row of rows) {
      const meta = (row.meta as unknown as { ruleArn?: string; scheme?: string } | null) ?? null;
      if (meta?.ruleArn) continue; // ECS/ALB route — not a host-IP upstream
      const newPort = portMap?.[row.hostPort] ?? row.hostPort;
      try {
        await this.ops.setRoute({
          instanceId: row.instanceId,
          hostname: row.hostname,
          upstreamHost,
          port: newPort,
          tunnelId: row.kind === 'cloudflare' ? row.ref : undefined, // CF ref is the tunnel id
          scheme: meta?.scheme, // a linked route that talks https to the app keeps it
        });
        if (newPort !== row.hostPort) {
          await this.prisma.replicatorIngress.update({ where: { id: row.id }, data: { hostPort: newPort } }).catch(() => undefined);
        }
      } catch (e) {
        problems.push(`${row.hostname}: ${e instanceof Error ? e.message : e}`);
      }
    }
    return problems;
  }

  /** Best-effort: remove the actual route/proxy host. Returns a problem string or null. */
  private async teardown(row: IngressRow): Promise<string | null> {
    const meta = (row.meta as unknown as { ruleArn?: string; awsInstanceId?: string } | null) ?? null;
    try {
      // ECS/ALB ingress: remove the CF DNS record + the ALB listener rule.
      if (meta?.ruleArn) {
        const problems: string[] = [];
        const dns = await this.instances.deleteResource(row.instanceId, 'dns_record', row.ref).catch((e) => ({ ok: false, message: e instanceof Error ? e.message : 'DNS delete failed' }));
        if (!dns.ok) problems.push(dns.message);
        if (meta.awsInstanceId) {
          const rule = await this.instances.runResourceOperationAwait(meta.awsInstanceId, 'alb-delete-rule', undefined, { ruleArn: meta.ruleArn }).catch((e) => ({ ok: false, message: e instanceof Error ? e.message : 'rule delete failed' }));
          if (!rule.ok) problems.push(rule.message);
        }
        return problems.length ? problems.join('; ') : null;
      }
      if (row.kind === 'cloudflare') {
        const res = await this.ops.cfDeleteRoute(row.instanceId, row.ref, row.hostname);
        return res.ok ? null : res.message;
      }
      const res = await this.ops.npmDeleteHost(row.instanceId, row.ref);
      return res.ok ? null : res.message;
    } catch (err) {
      return err instanceof Error ? err.message : 'route teardown failed';
    }
  }

  // ── Existing routes (made outside App Replicator) ─────────────────

  /**
   * Every Cloudflare tunnel route and NPM proxy host that points at a stack: its
   * upstream is one of `hosts` (the Docker host's IP/name) on one of `ports`, or a
   * container/service name of the stack (`names`, any port — cloudflared or NPM on
   * the same Docker network). A connector that can't be read is skipped.
   */
  async findRoutes(spec: { hosts: string[]; ports: number[]; names?: string[]; deploymentId?: string }): Promise<ReplicatorFoundRoute[]> {
    const hosts = new Set(spec.hosts.map((h) => h.trim().toLowerCase()).filter(Boolean));
    // A route may name the host by IP where Cerebro has its name (or the other way round).
    await Promise.all([...hosts].map(async (h) => {
      if (/^[\d.]+$/.test(h) || h.includes(':')) {
        const names = await withTimeout(reverse(h), 3000).catch(() => [] as string[]);
        for (const n of names) { hosts.add(n.toLowerCase()); hosts.add(n.toLowerCase().split('.')[0]); }
      } else {
        const addrs = await withTimeout(lookup(h, { all: true }), 3000).catch(() => [] as { address: string }[]);
        for (const a of addrs) hosts.add(a.address.toLowerCase());
      }
    }));
    const ports = new Set(spec.ports);
    const names = new Set((spec.names ?? []).map((n) => n.trim().toLowerCase()).filter(Boolean));
    if (!hosts.size && !names.size) return [];
    const parse = (svc: string): { scheme: string; host: string; port: number } | null => {
      const m = /^([a-z][a-z0-9+.-]*):\/\/\[?([^\]:/]+)\]?(?::(\d+))?/i.exec(svc.trim());
      if (!m) return null;
      const scheme = m[1].toLowerCase();
      return { scheme, host: m[2].toLowerCase(), port: m[3] ? Number(m[3]) : scheme === 'https' ? 443 : 80 };
    };
    const match = (u: { host: string; port: number } | null): 'host' | 'name' | null => {
      if (!u) return null;
      if (hosts.has(u.host) && ports.has(u.port)) return 'host';
      if (names.has(u.host)) return 'name';
      return null;
    };
    const linked = await this.prisma.replicatorIngress.findMany({ select: { id: true, deploymentId: true, instanceId: true, hostname: true } });
    const depIds = [...new Set(linked.map((l) => l.deploymentId))];
    const projects = new Map((await this.prisma.replicatorDeployment.findMany({ where: { id: { in: depIds } }, select: { id: true, project: true } })).map((d) => [d.id, d.project]));
    const link = (instanceId: string, hostname: string) => {
      const row = linked.find((l) => l.instanceId === instanceId && l.hostname.toLowerCase() === hostname.toLowerCase());
      if (!row) return {};
      return row.deploymentId === spec.deploymentId ? { linkedIngressId: row.id } : { linkedElsewhere: projects.get(row.deploymentId) ?? 'another deployment' };
    };

    const out: ReplicatorFoundRoute[] = [];
    const seen = new Set<string>();
    const push = (r: Omit<ReplicatorFoundRoute, 'key'>) => {
      const key = `${r.kind}|${r.instanceId}|${r.hostname.toLowerCase()}|${r.path ?? ''}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ key, ...r, ...link(r.instanceId, r.hostname) });
    };
    for (const t of await this.listTargets().catch(() => [])) {
      try {
        if (t.kind === 'npm') {
          for (const r of await this.instances.listResources(t.instanceId, 'proxy_host')) {
            const u = parse(String(r.details?.forward ?? ''));
            const how = match(u);
            if (!how || !u) continue;
            for (const hostname of String(r.name ?? '').split(/[\s,]+/).filter(Boolean)) {
              push({ kind: 'npm', instanceId: t.instanceId, instanceName: t.name, hostname, proxyHostId: r.id, scheme: u.scheme, upstreamHost: u.host, port: u.port, byName: how === 'name' });
            }
          }
        } else {
          for (const tun of await this.instances.listResources(t.instanceId, 'tunnel')) {
            const routes = await this.instances.listSubResources(t.instanceId, 'tunnel', tun.id, 'route').catch(() => []);
            for (const r of routes) {
              const u = parse(String(r.details?.service ?? ''));
              const how = match(u);
              if (!how || !u) continue;
              const path = r.details?.path != null && String(r.details.path) ? String(r.details.path) : undefined;
              push({
                kind: 'cloudflare', instanceId: t.instanceId, instanceName: t.name, hostname: String(r.details?.hostname ?? r.id),
                path, tunnelId: tun.id, tunnelName: tun.name, scheme: u.scheme, upstreamHost: u.host, port: u.port, byName: how === 'name',
              });
            }
          }
        }
      } catch { /* a connector that can't be read doesn't block the rest */ }
    }
    return out.sort((a, b) => a.hostname.localeCompare(b.hostname, undefined, { sensitivity: 'base' }));
  }

  /** Existing routes pointing at a deployment's host and published ports (or its container names). */
  async findForDeployment(deploymentId: string): Promise<ReplicatorFoundRoute[]> {
    const dep = await this.prisma.replicatorDeployment.findUnique({ where: { id: deploymentId } });
    if (!dep) throw new NotFoundException('Deployment not found.');
    if (((dep.targetKind as TargetKind) ?? 'docker') === 'ecs') return [];
    const ports = ((dep.ports as unknown as ReplicatorPort[]) ?? []).filter((p) => p.mode !== 'host_network').map((p) => p.hostPort);
    const hostIp = await this.hostIpFor(dep.dockerInstanceId);
    const services = ((dep.ports as unknown as ReplicatorPort[]) ?? []).map((p) => p.service);
    return this.findRoutes({ hosts: [hostIp], ports, names: [...services, ...services.map((s) => `${dep.project}-${s}-1`)], deploymentId });
  }

  /**
   * Take found routes over as this deployment's routes: rows only, the routes
   * themselves are left as they are (point them first with `repointFound`). Path
   * rules, routes by container name and routes another deployment owns are skipped.
   * Once linked, removing the deployment removes the route, like any other.
   */
  async linkRoutes(deploymentId: string, routes: ReplicatorFoundRoute[], actor: ActorCtx | null): Promise<{ linked: string[]; skipped: string[] }> {
    const dep = await this.prisma.replicatorDeployment.findUnique({ where: { id: deploymentId } });
    if (!dep) throw new NotFoundException('Deployment not found.');
    const ports = (dep.ports as unknown as ReplicatorPort[]) ?? [];
    const linked: string[] = [];
    const skipped: string[] = [];
    const refs = new Set<string>();
    for (const r of routes) {
      const label = `${r.hostname}${r.path ?? ''}`;
      if (r.linkedIngressId) continue;
      // One NPM proxy host can serve several domains: it's one route (one row), not several.
      if (r.kind === 'npm' && r.proxyHostId) {
        if (refs.has(`npm:${r.instanceId}:${r.proxyHostId}`)) continue;
        refs.add(`npm:${r.instanceId}:${r.proxyHostId}`);
      }
      if (r.linkedElsewhere) { skipped.push(`${label} (already a route of ${r.linkedElsewhere})`); continue; }
      if (r.byName) { skipped.push(`${label} (points at a container name)`); continue; }
      if (r.path) { skipped.push(`${label} (path rule: left unmanaged so removing the deployment can't drop the whole hostname)`); continue; }
      await this.prisma.replicatorIngress.create({
        data: {
          deploymentId, kind: r.kind, instanceId: r.instanceId, service: portService(ports, r.port), hostPort: r.port,
          hostname: r.hostname, ref: r.kind === 'cloudflare' ? r.tunnelId! : r.proxyHostId!,
          meta: { linked: true, scheme: r.scheme } as object,
        },
      });
      linked.push(label);
    }
    if (linked.length && actor) {
      await this.audit.record({ ...actor, action: 'replicator.ingress_link', target: `${dep.project} → ${linked.join(', ')}` }).catch(() => undefined);
    }
    return { linked, skipped };
  }

  /** Link the found routes picked by key (recomputed server-side, never trusted from the client). */
  async linkByKeys(deploymentId: string, keys: string[], actor: ActorCtx): Promise<{ linked: string[]; skipped: string[] }> {
    const want = new Set(keys);
    const found = (await this.findForDeployment(deploymentId)).filter((r) => want.has(r.key));
    return this.linkRoutes(deploymentId, found, actor);
  }

  /**
   * Point found routes at another host (same port and scheme), e.g. after a move.
   * Routes by container name are left alone. Returns the ones done and the problems.
   */
  async repointFound(routes: ReplicatorFoundRoute[], upstreamHost: string): Promise<{ done: ReplicatorFoundRoute[]; problems: string[] }> {
    const done: ReplicatorFoundRoute[] = [];
    const problems: string[] = [];
    const seen = new Set<string>();
    for (const r of routes) {
      if (r.byName) continue;
      const once = r.kind === 'npm' ? `npm:${r.instanceId}:${r.proxyHostId}` : `cf:${r.instanceId}:${r.tunnelId}:${r.hostname}:${r.path ?? ''}`;
      if (seen.has(once)) { done.push(r); continue; }
      seen.add(once);
      try {
        if (r.kind === 'cloudflare') {
          const ok = await this.ops.cfEditRoute(r.instanceId, r.tunnelId!, r.hostname, upstreamHost, r.port, r.path, r.scheme);
          if (!ok) throw new Error('Cloudflare refused the edit');
        } else {
          await this.ops.npmEditHost(r.instanceId, r.proxyHostId!, upstreamHost, r.port, r.scheme);
        }
        done.push(r);
      } catch (e) {
        problems.push(`${r.hostname}${r.path ?? ''}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return { done, problems };
  }

  // ── Helpers ────────────────────────────────────────────────────────

  async hostIpOf(dockerInstanceId: string): Promise<string> {
    return this.hostIpFor(dockerInstanceId);
  }

  private async hostIpFor(dockerInstanceId: string): Promise<string> {
    const instance = await this.instances.get(dockerInstanceId).catch(() => null);
    if (!instance) return '';
    const ctx = await this.instances.contextFor(instance);
    return dockerTargetFrom(ctx).hostIp;
  }

  private async instanceNames(): Promise<Map<string, string>> {
    const list = await this.instances.list().catch(() => []);
    return new Map(list.map((i) => [i.id, i.name]));
  }

  private map(row: IngressRow, instanceName?: string): ReplicatorIngress {
    return {
      id: row.id,
      deploymentId: row.deploymentId,
      kind: row.kind as ReplicatorIngressKind,
      instanceId: row.instanceId,
      instanceName,
      service: row.service,
      hostPort: row.hostPort,
      hostname: row.hostname,
      ref: row.ref,
      url: `https://${row.hostname}`,
      createdAt: row.createdAt.toISOString(),
    };
  }
}

function portService(ports: ReplicatorPort[], hostPort: number): string {
  return ports.find((p) => p.hostPort === hostPort)?.service ?? 'app';
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timed out')), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}
