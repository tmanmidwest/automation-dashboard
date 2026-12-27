import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import type { ConnectorInstance } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import type {
  AutomationRuleInput,
  ConnectorInstanceSummary,
  MonitorInput,
  NotificationChannelId,
  NotificationSeverity,
  Permission,
  SessionUser,
  TimelineKind,
} from '@cerebro/shared';
import { TIMELINE_KINDS } from '@cerebro/shared';
import { ConnectorRegistry } from '../connectors/connector-registry.service';
import { ConnectorInstanceService } from '../connectors/connector-instance.service';
import { MonitorsService } from '../monitors/monitors.service';
import { TimelineService } from '../timeline/timeline.service';
import { AutomationsService } from '../automations/automations.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ReplicatorService } from '../app-replicator/replicator.service';
import { PortainerImportService } from '../app-replicator/portainer-import.service';
import { DeploymentService } from '../app-replicator/deployment.service';
import { UpdateCheckService } from '../app-replicator/update-check.service';
import { IngressService } from '../app-replicator/ingress.service';
import { RemovedDeploymentsService } from '../app-replicator/removed-deployments.service';
import { StackBackupService } from '../stack-backup/stack-backup.service';
import { StackBackupSetService } from '../stack-backup/stack-backup-set.service';
import { StackBackupScheduler } from '../stack-backup/stack-backup-scheduler.service';
import { StackRestoreService } from '../stack-backup/stack-restore.service';
import { OsUpdatesService } from '../os-updates/os-updates.service';
import { ActNowService } from '../act-now/act-now.service';
import { TopologyService } from '../topology/topology.service';
import { CoverageService } from '../health/coverage.service';
import { HealthService } from '../health/health.service';
import { machineDetail, machineRow } from '../health/health-mcp';

/**
 * One tool in the shared catalog: a name, an LLM-facing description, a zod input shape,
 * the permission that gates it, and the body that actually runs it against Cerebro's
 * services. Both the MCP server ({@link ../mcp/mcp-server.factory}) and the in-app
 * assistant ({@link ../assistant/assistant.service}) consume this list, so there is
 * exactly one definition of each tool. Transport concerns — JSON wrapping, logging,
 * the confirm gate, and audit — stay in each consumer's wrapper, not here.
 */
export interface CatalogTool {
  name: string;
  description: string;
  /** Zod raw shape ({} when the tool takes no arguments). */
  inputSchema: z.ZodRawShape;
  permission: Permission;
  /** 'read' tools are side-effect-free; 'action' tools change state. */
  kind: 'read' | 'action';
  /** action only: hints a destructive change (delete/reboot/…). */
  destructive?: boolean;
  /** action only: require an explicit confirm before running (default true). */
  confirm?: boolean;
  /** action only: arg keys to strip before the call is written to the audit trail
   *  (e.g. plaintext secrets). Honoured by both the MCP factory and the assistant. */
  redactKeys?: string[];
  /** A tool from an external source (an MCP server): its arguments are given as JSON Schema
   *  in `jsonSchema` instead of zod, and its arg values are never written to the audit trail. */
  jsonSchema?: Record<string, unknown>;
  external?: boolean;
  run: (args: Record<string, unknown>) => Promise<unknown>;
}

/**
 * Builds the tool catalog for a single caller. Tools are included only when the caller
 * holds the required permission, so the user's role decides which tools exist — the same
 * model the REST API and MCP server enforce. Tool bodies call the underlying services
 * directly (no HTTP self-call).
 */
@Injectable()
export class ToolCatalogService {
  constructor(
    private readonly registry: ConnectorRegistry,
    private readonly instances: ConnectorInstanceService,
    private readonly monitors: MonitorsService,
    private readonly timeline: TimelineService,
    private readonly automations: AutomationsService,
    private readonly notifications: NotificationsService,
    private readonly replicator: ReplicatorService,
    private readonly deployments: DeploymentService,
    private readonly updateCheck: UpdateCheckService,
    private readonly ingress: IngressService,
    private readonly removedDeployments: RemovedDeploymentsService,
    private readonly stackBackups: StackBackupService,
    private readonly stackRestores: StackRestoreService,
    private readonly stackBackupSets: StackBackupSetService,
    private readonly stackBackupScheduler: StackBackupScheduler,
    private readonly osUpdates: OsUpdatesService,
    private readonly actNow: ActNowService,
    private readonly topology: TopologyService,
    private readonly portainerImport: PortainerImportService,
    private readonly prisma: PrismaService,
    private readonly coverage: CoverageService,
    private readonly health: HealthService,
  ) {}

  /** Every tool the given user is permitted to use. */
  build(user: SessionUser): CatalogTool[] {
    const has = (p: Permission) => user.permissions.includes(p);
    const tools: CatalogTool[] = [];
    const read = (t: Omit<CatalogTool, 'kind'>) => tools.push({ ...t, kind: 'read' });
    const action = (t: Omit<CatalogTool, 'kind'>) => tools.push({ ...t, kind: 'action' });

    // ── Connectors (connectors:read) ──
    if (has('connectors:read')) {
      read({
        name: 'list_connectors',
        description: 'List all configured connector instances (Proxmox, AWS, …) with their status.',
        permission: 'connectors:read',
        inputSchema: {},
        run: async () => {
          const rows = await this.instances.list();
          return rows.map((r) => this.summary(r));
        },
      });

      read({
        name: 'get_overview',
        description:
          'Aggregate dashboard telemetry across all connectors: totals, per-connector reachability, metrics, and guests.',
        permission: 'connectors:read',
        inputSchema: {},
        run: () => this.instances.dashboardOverview(),
      });

      read({
        name: 'get_connector_overview',
        description: 'Metrics and guests for one connector instance.',
        permission: 'connectors:read',
        inputSchema: { instanceId: z.string().describe('Connector instance id') },
        run: ({ instanceId }) => this.instances.connectorOverview(instanceId as string),
      });

      read({
        name: 'list_resources',
        description: 'List resources of a given kind (e.g. "vm", "ec2", "bucket") for one connector instance.',
        permission: 'connectors:read',
        inputSchema: {
          instanceId: z.string().describe('Connector instance id'),
          kind: z.string().describe('Resource kind, as reported by the connector'),
        },
        run: ({ instanceId, kind }) => this.instances.listResources(instanceId as string, kind as string),
      });

      read({
        name: 'list_connector_nodes',
        description:
          'The hosts behind one connector instance — Proxmox nodes, Docker engines, UniFi devices — with status, CPU %, memory, vCPUs and uptime. Proxmox nodes also carry load average, I/O wait %, swap, root disk, CPU model / sockets / cores, kernel, PVE version and guests running / total on that node (detailError says when the API token lacks Sys.Audit). Connectors without hosts return [].',
        permission: 'connectors:read',
        inputSchema: { instanceId: z.string().describe('Connector instance id') },
        run: ({ instanceId }) => this.instances.listNodes(instanceId as string),
      });

      read({
        name: 'list_resource_kinds',
        description:
          'List the resource kinds a connector instance exposes (id + label), e.g. Azure "vm" / "storage_account" or Microsoft 365 "service_health" / "user". Use this to discover valid `kind` values for list_resources — especially for read-only connectors, whose kinds carry no actions and so never appear in list_actions.',
        permission: 'connectors:read',
        inputSchema: { instanceId: z.string().describe('Connector instance id') },
        run: async ({ instanceId }) => {
          const inst = await this.instances.get(instanceId as string);
          const manifest = this.registry.get(inst.connectorId)?.manifest;
          return (manifest?.resourceKinds ?? []).map((k) => ({ id: k.id, label: k.label, category: k.category }));
        },
      });

      read({
        name: 'list_actions',
        description:
          'Discover the actions and operations available for a connector — resource actions (start/stop/…) with their mutating/destructive/confirm metadata, and parameterized operations with their form fields. Use before run_action / run_operation.',
        permission: 'connectors:read',
        inputSchema: {
          instanceId: z.string().describe('Connector instance id'),
          kind: z.string().optional().describe('Optional resource kind to filter by'),
        },
        run: ({ instanceId, kind }) => this.listActions(instanceId as string, kind as string | undefined),
      });

      read({
        name: 'get_job',
        description: 'Status of an async operation job started by run_operation (steps, progress, result).',
        permission: 'connectors:read',
        inputSchema: {
          instanceId: z.string().describe('Connector instance id'),
          jobId: z.string().describe('Job id returned by run_operation'),
        },
        run: ({ instanceId, jobId }) => {
          const job = this.instances.getJob(jobId as string);
          if (!job || job.instanceId !== instanceId) throw new Error('Job not found.');
          return Promise.resolve({
            id: job.id,
            label: job.label,
            status: job.status,
            steps: job.steps,
            message: job.message,
            createdResourceId: job.createdResourceId,
          });
        },
      });
    }

    // ── Connector actions (connectors:action) ──
    if (has('connectors:action')) {
      action({
        name: 'run_action',
        description: 'Perform a resource action (e.g. start/stop/reboot). Discover valid actionIds with list_actions. May be destructive.',
        permission: 'connectors:action',
        destructive: true,
        inputSchema: {
          instanceId: z.string().describe('Connector instance id'),
          kind: z.string().describe('Resource kind'),
          resourceId: z.string().describe('Resource id'),
          actionId: z.string().describe('Action id from list_actions'),
        },
        run: ({ instanceId, kind, resourceId, actionId }) =>
          this.instances.performAction(instanceId as string, kind as string, resourceId as string, actionId as string),
      });

      action({
        name: 'run_operation',
        description: 'Start a parameterized operation (create/deploy/backup, etc.). Returns a jobId to poll with get_job. Discover operationIds and their fields with list_actions. May be destructive.',
        permission: 'connectors:action',
        destructive: true,
        inputSchema: {
          instanceId: z.string().describe('Connector instance id'),
          operationId: z.string().describe('Operation id from list_actions'),
          resourceId: z.string().optional().describe('Target resource id, for resource-scoped operations'),
          values: z.record(z.string(), z.unknown()).optional().describe('Operation field values (see list_actions fields)'),
        },
        run: async ({ instanceId, operationId, resourceId, values }) => {
          const jobId = await this.instances.startOperation(
            instanceId as string,
            operationId as string,
            resourceId as string | undefined,
            (values as Record<string, unknown>) ?? {},
          );
          return { jobId };
        },
      });

      action({
        name: 'cancel_job',
        description: 'Cancel a running operation job.',
        permission: 'connectors:action',
        inputSchema: {
          instanceId: z.string().describe('Connector instance id'),
          jobId: z.string().describe('Job id to cancel'),
        },
        run: ({ instanceId, jobId }) =>
          Promise.resolve({ ok: this.instances.cancelJob(instanceId as string, jobId as string) }),
      });

      action({
        name: 'delete_resource',
        description:
          'Delete/remove a resource whose kind is deletable — e.g. forget a Jellyfin device, remove a Docker container. Check list_resources / the connector to confirm the kind is deletable. Irreversible.',
        permission: 'connectors:action',
        destructive: true,
        inputSchema: {
          instanceId: z.string().describe('Connector instance id'),
          kind: z.string().describe('Resource kind (must be deletable for this connector)'),
          resourceId: z.string().describe('Resource id to delete'),
        },
        run: ({ instanceId, kind, resourceId }) =>
          this.instances.deleteResource(instanceId as string, kind as string, resourceId as string),
      });
    }

    // ── Monitors (monitors:read) ──
    if (has('monitors:read')) {
      read({
        name: 'list_monitors',
        description: 'List all uptime monitors with their current status, latency, uptime and certificate expiry. Recent check history is left out to keep this small; get_monitor has it for one monitor.',
        permission: 'monitors:read',
        inputSchema: {},
        // The page's list carries each monitor's last 50 checks for its health strip; over MCP
        // that was ~93% of the reply (145 KB for 14 monitors). Leave it to get_monitor.
        run: async () => (await this.monitors.list()).map(({ recentBeats: _beats, ...m }) => m),
      });

      read({
        name: 'get_monitor',
        description: 'Full detail for one uptime monitor, including recent status.',
        permission: 'monitors:read',
        inputSchema: { monitorId: z.string().describe('Monitor id') },
        run: ({ monitorId }) => this.monitors.get(monitorId as string),
      });

      read({
        name: 'get_monitor_stats',
        description: 'Aggregate uptime-monitor statistics (counts up/down/paused, etc.).',
        permission: 'monitors:read',
        inputSchema: {},
        run: () => this.monitors.stats(),
      });

      read({
        name: 'list_monitor_types',
        description:
          'List the available monitor probe types (http, ping, tcp, dns, …) and each one\'s config fields. Use before create_monitor / update_monitor to build a valid `type` + `config`.',
        permission: 'monitors:read',
        inputSchema: {},
        run: () => Promise.resolve(this.monitors.types()),
      });
    }

    // ── Monitor management (monitors:write) ──
    if (has('monitors:write')) {
      action({
        name: 'create_monitor',
        description:
          'Create an uptime monitor. `type` is a probe id (e.g. "http", "ping", "tcp", "dns") and `config` holds that probe\'s fields — discover both with list_monitor_types. Interval/retry/timeout fields are optional and default sensibly.',
        permission: 'monitors:write',
        inputSchema: monitorInputShape(),
        run: (a) => this.monitors.create(toMonitorInput(a)),
      });

      action({
        name: 'update_monitor',
        description:
          'Update an uptime monitor. This replaces the monitor\'s settings (PUT semantics), so pass the full desired config — read the current one with get_monitor first.',
        permission: 'monitors:write',
        inputSchema: { monitorId: z.string().describe('Monitor id'), ...monitorInputShape() },
        run: (a) => this.monitors.update(a.monitorId as string, toMonitorInput(a)),
      });

      action({
        name: 'delete_monitor',
        description: 'Delete an uptime monitor and its history. Irreversible.',
        permission: 'monitors:write',
        destructive: true,
        inputSchema: { monitorId: z.string().describe('Monitor id') },
        run: async ({ monitorId }) => {
          await this.monitors.remove(monitorId as string);
          return { ok: true };
        },
      });

      action({
        name: 'pause_monitor',
        description: 'Pause a monitor (stop probing it).',
        permission: 'monitors:write',
        inputSchema: { monitorId: z.string().describe('Monitor id') },
        run: ({ monitorId }) => this.monitors.setEnabled(monitorId as string, false),
      });

      action({
        name: 'resume_monitor',
        description: 'Resume a paused monitor.',
        permission: 'monitors:write',
        inputSchema: { monitorId: z.string().describe('Monitor id') },
        run: ({ monitorId }) => this.monitors.setEnabled(monitorId as string, true),
      });

      // A trigger, not a state change — no confirm required.
      action({
        name: 'check_monitor_now',
        description: 'Trigger an immediate check of a monitor and return the result.',
        permission: 'monitors:write',
        confirm: false,
        inputSchema: { monitorId: z.string().describe('Monitor id') },
        run: ({ monitorId }) => this.monitors.checkNow(monitorId as string),
      });
    }

    // ── Timeline / Ship's Log (logs:read) ──
    if (has('logs:read')) {
      read({
        name: 'get_timeline',
        description:
          "Recent events across all of Cerebro (the \"Ship's Log\"): audit actions, app logs, delivered alerts, connector jobs, and monitor state changes — newest first. Filter by kind, severity, source (connectorId / monitor id / 'auth'), actor, or a text substring; page older with `before` (pass a prior nextCursor). Use this to answer \"what happened recently?\" or investigate an incident.",
        permission: 'logs:read',
        inputSchema: {
          kinds: z.array(z.string()).optional().describe(`Filter to these kinds. Any of: ${TIMELINE_KINDS.join(', ')}.`),
          severities: z.array(z.string()).optional().describe('Filter to these severities: info, success, warning, critical.'),
          source: z.string().optional().describe("Match an event's source (connectorId, monitor id, 'auth', 'system', …)"),
          actorId: z.string().optional().describe('Only events by this actor id'),
          text: z.string().optional().describe('Case-insensitive substring over title/detail'),
          before: z.string().optional().describe('ISO cursor — return events strictly older than this (from a prior nextCursor)'),
          limit: z.number().optional().describe('Max events (default 100, max 500)'),
        },
        run: (args) => {
          // Mirror the controller's audit gate: a caller without audit:read never
          // sees the who-did-what stream, so drop 'audit' from the requested kinds.
          const requested = ((args.kinds as string[] | undefined) ?? []).filter((k): k is TimelineKind =>
            (TIMELINE_KINDS as string[]).includes(k),
          );
          let kinds: TimelineKind[] | undefined = requested.length ? requested : undefined;
          if (!has('audit:read')) {
            const base = kinds ?? TIMELINE_KINDS;
            kinds = base.filter((k) => k !== 'audit');
          }
          return this.timeline.query({
            kinds,
            severities: args.severities as ('info' | 'success' | 'warning' | 'critical')[] | undefined,
            source: args.source as string | undefined,
            actorId: args.actorId as string | undefined,
            text: args.text as string | undefined,
            before: args.before as string | undefined,
            limit: args.limit as number | undefined,
          });
        },
      });
    }

    // ── Act Now (any of fabric:read / connectors:read / backup:read) — docs/act-now.md ──
    const actNowPerm = (['fabric:read', 'connectors:read', 'backup:read', 'gateway:read'] as Permission[]).find(has);
    if (actNowPerm) {
      read({
        name: 'list_act_now',
        description:
          'The Act Now worklist: what to fix today, worst first, across OS updates, security posture, backups and the MCP gateway. Tiers: 1 exploited & exposed (CISA known-exploited and reachable from the internet), 2 known exploited (internal), 3 backups broken (repository/data check, failing backup, failed test restore, failed system backup), 4 critical / high (critical updates, high posture findings, stale backups, new stacks with no backup, MCP gateway targets that are down or have tool changes to review). Each item has a reason line, why/fix text, CVEs, EPSS/CVSS, overdue flag, evidence and the in-app page to fix it on. Only sources the caller can read are included; `sources` says which and how fresh. Also returns snoozed items and counts of what was left off on purpose.',
        permission: actNowPerm,
        inputSchema: {
          limit: z.number().optional().describe('How many items to return (default 25, max 200)'),
          refresh: z.boolean().optional().describe('Rebuild the list now instead of using the copy from the last minute'),
        },
        run: async ({ limit, refresh }) => {
          const l = await this.actNow.list(user, { fresh: refresh === true });
          const n = Math.min(Math.max(Number(limit) || 25, 1), 200);
          // Fix cards carry every serious CVE; keep the list short and point at get_image_fix.
          const slim = (i: (typeof l.items)[number]) => (i.imageFix ? { ...i, imageFix: { ...i.imageFix, vulns: i.imageFix.vulns.slice(0, 8), moreVulns: Math.max(0, i.imageFix.vulns.length - 8) } } : i);
          return { ...l, items: l.items.slice(0, n).map(slim), snoozed: l.snoozed.map(slim), more: Math.max(0, l.items.length - n) };
        },
      });
    }

    // ── MCP Gateway (gateway:read) — docs/mcp-gateway.md ──
    if (has('gateway:read')) {
      read({
        name: 'list_gateway_targets',
        description:
          "The MCP gateway's upstream servers (targets): URL, enabled, health (up / degraded / down / unknown, latency, failed checks in a row, last error, when the outage began), uptime over the last 24 hours, how often it is checked, how many tools are live, which tools wait for review (new or changed definitions) and which endpoints use it.",
        permission: 'gateway:read',
        inputSchema: {},
        run: async () => {
          const since = new Date(Date.now() - 24 * 3_600_000);
          const rows = await this.prisma.mcpServer.findMany({
            orderBy: { name: 'asc' },
            include: {
              toolRows: { select: { name: true, status: true } },
              bindings: { select: { enabled: true, endpoint: { select: { slug: true } } } },
            },
          });
          const day = await this.prisma.gatewayHealthSample.groupBy({ by: ['targetId', 'ok'], where: { at: { gte: since } }, _count: { _all: true } });
          return rows.map((r) => {
            const ok = day.find((d) => d.targetId === r.id && d.ok)?._count._all ?? 0;
            const bad = day.find((d) => d.targetId === r.id && !d.ok)?._count._all ?? 0;
            return {
              id: r.id,
              name: r.name,
              url: r.url,
              enabled: r.enabled,
              health: r.healthStatus,
              latencyMs: r.latencyMs,
              failedChecksInARow: r.consecutiveFailures,
              lastCheckedAt: r.lastCheckedAt?.toISOString() ?? null,
              lastError: r.lastError,
              checkEverySec: r.healthIntervalSec,
              uptime24h: ok + bad ? Math.round((ok / (ok + bad)) * 1000) / 10 : null,
              toolsLive: r.toolRows.filter((t) => t.status === 'approved' || t.status === 'changed').length,
              toolsChanged: r.toolRows.filter((t) => t.status === 'changed').map((t) => t.name),
              toolsNew: r.toolRows.filter((t) => t.status === 'pending').map((t) => t.name),
              endpoints: r.bindings.filter((b) => b.enabled).map((b) => b.endpoint.slug),
            };
          });
        },
      });
      read({
        name: 'list_gateway_calls',
        description:
          'Recent calls through the MCP gateway, newest first: when, endpoint, tool, who (person, token, app), decision (allowed / denied / error) with the reason, latency and sizes. Arguments are never stored. Filter by endpoint slug, decision or tool name.',
        permission: 'gateway:read',
        inputSchema: {
          endpoint: z.string().optional().describe('Endpoint slug, e.g. "cerebro"'),
          decision: z.enum(['allowed', 'denied', 'error']).optional(),
          tool: z.string().optional().describe('Exposed tool name (exact)'),
          limit: z.number().optional().describe('How many (default 50, max 200)'),
        },
        run: async ({ endpoint, decision, tool, limit }) => {
          const n = Math.min(Math.max(Number(limit) || 50, 1), 200);
          const rows = await this.prisma.gatewayCall.findMany({
            where: {
              ...(endpoint ? { endpointSlug: String(endpoint) } : {}),
              ...(decision ? { decision: String(decision) } : {}),
              ...(tool ? { toolName: String(tool) } : {}),
            },
            orderBy: { at: 'desc' },
            take: n,
          });
          return rows.map((c) => ({
            at: c.at.toISOString(),
            endpoint: c.endpointSlug,
            method: c.method,
            tool: c.toolName,
            upstreamTool: c.upstreamTool,
            who: c.userEmail ?? c.principalId,
            via: c.principalType,
            app: c.clientId,
            decision: c.decision,
            reason: c.denyReason,
            error: c.errorText,
            latencyMs: c.latencyMs,
            resBytes: c.resBytes,
            findings: c.findingCount || undefined,
          }));
        },
      });
      read({
        name: 'list_gateway_findings',
        description:
          'What MCP gateway result scanning found in tool results, newest first: prompt injection (text telling the model to ignore instructions, call tools or hide things from the user), hidden text (Unicode tag characters, zero-width runs, bidi overrides), links built to leak data, and secrets. Covers gateway endpoint calls and Computer agents. Each finding has the tool, target, rule, severity, what the gateway did (logged, warned, redacted or blocked), a short excerpt (secrets masked) and how many times it matched.',
        permission: 'gateway:read',
        inputSchema: {
          endpoint: z.string().optional().describe('Endpoint slug, e.g. "cerebro"'),
          category: z.enum(['injection', 'hidden_text', 'exfil_link', 'secret']).optional(),
          severity: z.enum(['medium', 'high']).optional().describe('Minimum severity'),
          tool: z.string().optional().describe('Tool name as called (exact)'),
          limit: z.number().optional().describe('How many (default 50, max 200)'),
        },
        run: async ({ endpoint, category, severity, tool, limit }) => {
          const n = Math.min(Math.max(Number(limit) || 50, 1), 200);
          const rows = await this.prisma.gatewayFinding.findMany({
            where: {
              ...(endpoint ? { endpointSlug: String(endpoint) } : {}),
              ...(category ? { category: String(category) } : {}),
              ...(severity === 'high' ? { severity: 'high' } : severity === 'medium' ? { severity: { in: ['medium', 'high'] } } : {}),
              ...(tool ? { toolName: String(tool) } : {}),
            },
            orderBy: { at: 'desc' },
            take: n,
          });
          return rows.map((f) => ({
            at: f.at.toISOString(),
            via: f.via,
            endpoint: f.endpointSlug,
            targetId: f.targetId,
            tool: f.toolName,
            category: f.category,
            rule: f.ruleId,
            severity: f.severity,
            action: f.action,
            count: f.count,
            excerpt: f.excerpt,
          }));
        },
      });
    }

    // ── Fix cards for vulnerable container images (connectors:read) — docs/act-now.md#fix-cards ──
    if (has('connectors:read')) {
      read({
        name: 'get_image_fix',
        description:
          'The fix card for one vulnerable container image: every container running it (host, stack, internet-facing, whether a newer image is published for its tag), every known-exploited, critical and high CVE with its package, installed and fixed version and where it lives (base system, app libraries, or the product itself), and the suggested plan (refresh / newer-tag / wait / investigate) with its risk and what to check. Pass the image as shown on Act Now (e.g. "postgres:16-alpine") or a card key. Without an image, lists every card in one line each.',
        permission: 'connectors:read',
        inputSchema: { image: z.string().optional().describe('Image name ("postgres:16-alpine") or card key ("image:postgres:16-alpine")') },
        run: async ({ image }) => {
          const peek = await this.topology.peek();
          if (!peek) return { message: 'The security checks are still building. Try again in a minute or two.' };
          const fixes = peek.graph.imageFixes ?? [];
          const q = String(image ?? '').trim().toLowerCase();
          if (!q) return fixes.map((f) => ({ key: f.key, image: f.image, containers: f.containers.length, hosts: f.hosts, exposed: f.exposed, counts: f.counts, action: f.plan.action, risk: f.plan.risk }));
          const hit = fixes.find((f) => f.key.toLowerCase() === q || f.image.toLowerCase() === q) ?? fixes.find((f) => f.image.toLowerCase().includes(q));
          return hit ?? { message: `No fix card for "${image}". Call get_image_fix without an image to list them.` };
        },
      });
    }

    // ── Machine health (fabric:read) — docs/health-monitoring.md#mcp ──
    if (has('fabric:read')) {
      read({
        name: 'list_machine_health',
        description:
          'Health → Machines: every machine running the Cerebro agent, worst first. Per machine: status (ok / warning / critical / offline / unknown), 0–100 score, open issues, latest CPU / memory / swap %, load, fullest watched disk, uptime, 30-day availability, hardware summary (agent 0.15+, Linux: CPU temperature, CPU and whole-system watts, inlet temperature, failing power supplies, drives by status, ZFS pools, ECC errors), hardwareKind (server / pc / sbc such as a Raspberry Pi / virtual), hardwareGaps (what to install for more hardware readings, e.g. ipmitool only on servers with a management chip, smartmontools only where a drive can report SMART), hardwareNotes (limits no install fixes, e.g. SD cards have no SMART, no wall-power meter so use a Home Assistant smart plug), and pending OS updates. Pass status to filter. Use get_machine_health for one machine in full.',
        permission: 'fabric:read',
        inputSchema: {
          status: z.enum(['ok', 'warning', 'critical', 'offline', 'unknown']).optional().describe('Only machines in this state'),
        },
        run: async ({ status }) => {
          const f = await this.health.fleet();
          const rank = { critical: 0, warning: 1, offline: 2, unknown: 3, ok: 4 } as const;
          const rows = f.machines
            .filter((m) => !status || m.status === status)
            .sort((a, b) => rank[a.status] - rank[b.status] || (a.score ?? 101) - (b.score ?? 101) || a.name.localeCompare(b.name))
            .map(machineRow);
          return { totals: f.totals, thresholds: f.settings.thresholds, machines: rows };
        },
      });

      read({
        name: 'get_machine_health',
        description:
          'One machine on Health in full: status, score and issues; the latest sample (CPU, memory, swap, load, every disk with its kind and whether it is watched, network and disk I/O, uptime, and on agent 0.15+ Linux the hardware readings: every temperature sensor, fan and power supply from hwmon and the local IPMI chip, CPU and whole-system watts); every drive\'s SMART health (wear, temperature, power-on hours, reallocated / pending / uncorrectable sectors, media errors, problems and which counters are rising); ZFS pools; ECC memory errors; which hardware helpers are installed, hardwareAdvice (kind of box, what is read, steps to read more, limits) and hardwareGaps (what to install); inventory (CPU model, cores, memory, kernel, virtualisation); availability over 24 h / 7 d / 30 d; connection; OS update status. Pass range (1h, 24h, 7d, 30d) to also get the chart points (CPU, memory, disk, network, CPU temperature, watts). Pass the agent id or the machine name.',
        permission: 'fabric:read',
        inputSchema: {
          machine: z.string().describe('Agent id, or the machine name as shown on Health (case-insensitive)'),
          range: z.enum(['1h', '24h', '7d', '30d']).optional().describe('Also return chart points over this range'),
        },
        run: async ({ machine, range }) => {
          const id = await this.healthAgentId(String(machine ?? ''));
          const m = machineDetail(await this.health.machine(id));
          if (!range) return m;
          return { ...m, series: await this.health.series(id, range as '1h' | '24h' | '7d' | '30d') };
        },
      });
    }

    // ── Health coverage (fabric:read / fabric:manage) — docs/health-coverage.md ──
    if (has('fabric:read')) {
      read({
        name: 'list_machine_coverage',
        description:
          'Health → Coverage: every machine Cerebro can see on the network (UniFi clients, Proxmox VMs/containers/nodes, Docker hosts, DNS) and whether a Cerebro Health agent covers it. States: needs_agent (no agent, and Cerebro depends on it: a VM, hypervisor, Docker host, service host, or you said so), agent_silent (has an agent that stopped reporting), review (no agent, looks like a computer), managed, not_needed (phones, TVs, IoT, appliances, or you said so), off (stopped VM), gone (no source has seen it for a day). Each machine has why, what it is, IPs, MACs, evidence (which sources see it), exposed (reachable from the internet), its agent and how it was matched (mac, ip, name, enroll), and your decision. Also counts and "servers covered". Pass state to filter.',
        permission: 'fabric:read',
        inputSchema: {
          state: z.enum(['needs_agent', 'agent_silent', 'review', 'managed', 'not_needed', 'off', 'gone']).optional().describe('Only machines in this state'),
        },
        run: async ({ state }) => {
          const o = await this.coverage.overview();
          return { ...o, machines: state ? o.machines.filter((m) => m.state === state) : o.machines };
        },
      });
    }
    if (has('fabric:manage')) {
      action({
        name: 'set_machine_coverage',
        description:
          'Record what you decided about a machine in Health → Coverage: needs_agent (it should have a Health agent), not_needed (it does not; give a reason: appliance, managed_elsewhere, cant_run_agent, decommissioned, other), later (hide it for `days`), or clear (back to automatic). Pass the machine key from list_machine_coverage, or its exact name or IP.',
        permission: 'fabric:manage',
        confirm: false,
        inputSchema: {
          machine: z.string().describe('Machine key, exact name or IP from list_machine_coverage'),
          decision: z.enum(['needs_agent', 'not_needed', 'later', 'clear']),
          reason: z.enum(['appliance', 'managed_elsewhere', 'cant_run_agent', 'decommissioned', 'other']).optional(),
          days: z.number().optional().describe('later only: days to hide it (default 7)'),
          note: z.string().optional(),
        },
        run: async ({ machine, decision, reason, days, note }) => {
          const row = await this.coverage.find(String(machine ?? ''));
          return this.coverage.decide(row.key, {
            decision: decision === 'clear' ? null : (decision as 'needs_agent' | 'not_needed' | 'later'),
            reason: (reason as never) ?? null,
            days: days as number | undefined,
            note: (note as string | undefined) ?? null,
          }, user);
        },
      });
    }

    // ── OS updates (fabric:read) — docs/os-updates.md ──
    if (has('fabric:read')) {
      read({
        name: 'list_os_updates',
        description:
          'OS updates across every machine running the Cerebro agent (Health → Updates): per machine the pending, security and held-back counts, update priority (patch-now = fixes a CISA known-exploited CVE, critical, important, security, regular), CVE count, known-exploited CVEs (kevCves), restart needed and why, package manager, agent version and last run; plus the most recent install/restart runs (status, message, who started it), update schedules and totals. Use get_os_update_machine for one machine\'s packages and get_os_update_run for a run\'s full output.',
        permission: 'fabric:read',
        inputSchema: {
          runs: z.number().optional().describe('How many recent runs to include (default 20, max 100)'),
        },
        run: async ({ runs }) => {
          const o = await this.osUpdates.overview();
          return { ...o, runs: o.runs.slice(0, Math.min(Math.max(Number(runs) || 20, 1), 100)) };
        },
      });

      read({
        name: 'get_os_update_machine',
        description:
          'One machine\'s OS updates: status (counts, restart reason, errors, Proxmox guest for snapshots), every pending package (version, security, held back, priority, CVEs it fixes, advisories, max CVSS, EPSS, known exploited), details per CVE (CVSS, EPSS, CISA KEV due date) and its last 30 install/restart runs with their result messages (e.g. why a Proxmox snapshot failed). Pass the agent id or the machine name.',
        permission: 'fabric:read',
        inputSchema: { machine: z.string().describe('Agent id, or the machine name as shown on Health (case-insensitive)') },
        run: async ({ machine }) => this.osUpdates.machineDetail(await this.osUpdateAgentId(String(machine ?? ''))),
      });

      read({
        name: 'get_os_update_run',
        description:
          'One OS update install/restart run: status, options (scope, restart, snapshot), result message, snapshot note, installed / pending counts, timings, and the package manager output the agent streamed (last `lines` lines). Run ids come from list_os_updates or get_os_update_machine.',
        permission: 'fabric:read',
        inputSchema: {
          runId: z.string().describe('Run id'),
          lines: z.number().optional().describe('How many output lines to return, from the end (default 300, max 5000)'),
        },
        run: async ({ runId, lines }) => {
          const r = await this.osUpdates.run(String(runId));
          const n = Math.min(Math.max(Number(lines) || 300, 1), 5000);
          const log = r.log ?? [];
          return { ...r, log: log.slice(-n), logTruncated: log.length > n ? log.length - n : 0 };
        },
      });
    }

    // ── Automations (automations:read) ──
    if (has('automations:read')) {
      read({
        name: 'list_automations',
        description: 'List automation rules (WHEN a trigger → IF conditions → DO actions) with their enabled state, trigger, and last-fired time.',
        permission: 'automations:read',
        inputSchema: {},
        run: () => this.automations.list(),
      });

      read({
        name: 'get_automation',
        description: 'Full detail for one automation rule: trigger, conditions, actions, cooldown.',
        permission: 'automations:read',
        inputSchema: { ruleId: z.string().describe('Automation rule id') },
        run: async ({ ruleId }) => {
          const rule = await this.automations.get(ruleId as string);
          if (!rule) throw new Error('Rule not found.');
          return rule;
        },
      });

      read({
        name: 'get_automation_runs',
        description: 'Recent automation run history (status + message per firing), optionally for one rule.',
        permission: 'automations:read',
        inputSchema: {
          ruleId: z.string().optional().describe('Optional rule id to filter by'),
          limit: z.number().optional().describe('Max runs (default 100)'),
        },
        run: ({ ruleId, limit }) => this.automations.runs(ruleId as string | undefined, limit as number | undefined),
      });
    }

    // ── Automation management (automations:write) ──
    if (has('automations:write')) {
      const actor = { actorId: user.id, actorEmail: user.email };

      action({
        name: 'create_automation',
        description:
          'Create an automation rule: WHEN a trigger fires, IF conditions hold, DO actions. ' +
          "trigger is either {type:'event', kinds?, severities?, source?, textContains?} or {type:'schedule', cron:'m h dom mon dow'}. " +
          "actions is an array; each is one of: {type:'notify', title, body?}, {type:'connector_action', instanceId, kind, resourceId, actionId}, {type:'connector_operation', instanceId, operationId, resourceId?, values?}, {type:'pause_monitor', monitorId}, {type:'resume_monitor', monitorId}, {type:'webhook', url, method?, body?}, {type:'ask_computer', prompt, title?}. " +
          "conditions (optional, AND'd) each: {type:'severity_at_least', severity}, {type:'time_window', start, end}, {type:'meta_threshold', path, op, value}, {type:'monitor_state', monitorId, state}. Discover connector ids/actions with list_connectors + list_actions.",
        permission: 'automations:write',
        inputSchema: automationInputShape(),
        run: (a) => this.automations.create(toAutomationInput(a), actor),
      });

      action({
        name: 'update_automation',
        description:
          'Update an automation rule. Only the fields you pass are changed; omit a field to leave it as-is. Pass a full replacement for `trigger`, `conditions`, or `actions` when you change them (they are not merged element-wise).',
        permission: 'automations:write',
        inputSchema: {
          ruleId: z.string().describe('Automation rule id'),
          ...automationInputShape({ partial: true }),
        },
        run: (a) => this.automations.update(a.ruleId as string, toAutomationInput(a), actor),
      });

      action({
        name: 'delete_automation',
        description: 'Delete an automation rule. Irreversible.',
        permission: 'automations:write',
        destructive: true,
        inputSchema: { ruleId: z.string().describe('Automation rule id') },
        run: async ({ ruleId }) => {
          await this.automations.remove(ruleId as string, actor);
          return { ok: true };
        },
      });

      action({
        name: 'set_automation_enabled',
        description: 'Enable or disable an automation rule.',
        permission: 'automations:write',
        inputSchema: {
          ruleId: z.string().describe('Automation rule id'),
          enabled: z.boolean().describe('true to enable, false to disable'),
        },
        run: ({ ruleId, enabled }) =>
          this.automations.update(ruleId as string, { enabled: enabled as boolean }, { actorId: user.id, actorEmail: user.email }),
      });

      action({
        name: 'test_automation',
        description: 'Run an automation rule now (fires its actions, ignoring the trigger and cooldown). May be destructive depending on the rule.',
        permission: 'automations:write',
        destructive: true,
        inputSchema: { ruleId: z.string().describe('Automation rule id') },
        run: ({ ruleId }) => this.automations.test(ruleId as string),
      });
    }

    // ── Stack backups (backup:read / backup:write / backup:restore) ──
    if (has('backup:read')) {
      read({
        name: 'list_stack_backups',
        description:
          'List the configured Compose-stack backups: which stack on which Docker host, its repository, schedule, consistency mode, and the outcome and time of its last run.',
        permission: 'backup:read',
        inputSchema: {},
        run: () => this.stackBackups.listPolicies(),
      });

      read({
        name: 'get_stack_backup_coverage',
        description:
          'Every Compose stack on every Docker host and how well it is backed up: protected, manual-only, stale, failing, disabled, unprotected (no backup), ignored on purpose, or missing (backed up but no longer on the host). Also lists bind-mount paths each stack uses that its backup does not capture, and each host\'s CPU architecture.',
        permission: 'backup:read',
        inputSchema: {},
        run: () => this.stackBackupSets.coverage(),
      });

      read({
        name: 'list_stack_backup_sets',
        description:
          'List backup sets — groups of stack backups sharing one schedule and settings, optionally scoped to one Docker host with auto-include of every stack on it — with their member stacks.',
        permission: 'backup:read',
        inputSchema: {},
        run: () => this.stackBackupSets.listSets(),
      });

      read({
        name: 'list_stack_backup_runs',
        description:
          'Recent stack backup runs with status, snapshot id, bytes added and duration. Status is running, success, partial or error; "partial" means a snapshot was saved but some files could not be read (listed in `unreadable`), so it is not a clean restore point. Poll this after backup_stack_now until status stops being "running".',
        permission: 'backup:read',
        inputSchema: {
          policyId: z.string().optional().describe('Only runs for this stack backup'),
          limit: z.number().optional().describe('How many runs to return (default 25)'),
        },
        run: ({ policyId, limit }) => this.stackBackups.listRuns(policyId as string | undefined, limit as number | undefined),
      });

      read({
        name: 'list_stack_snapshots',
        description:
          'List the stack snapshots in a backup repository, newest first, with the stack and host each came from. Use list_stack_backup_targets for repository ids.',
        permission: 'backup:read',
        inputSchema: {
          targetId: z.string().describe('Backup repository (target) id'),
          stack: z.string().optional().describe('Only snapshots of this compose stack'),
        },
        run: ({ targetId, stack }) => this.stackRestores.listSnapshots(targetId as string, stack as string | undefined),
      });

      read({
        name: 'list_stack_backup_targets',
        description: 'List the restic repositories stack backups are written to, with their retention and last check result.',
        permission: 'backup:read',
        inputSchema: {},
        run: () => this.stackBackups.listTargets(),
      });

      read({
        name: 'get_stack_secrets',
        description:
          "What the vault knows about one stack's credentials: each environment variable, whether the vault holds that exact value, and whether the stack is ready for vault-reference backups. Never returns a secret value.",
        permission: 'backup:read',
        inputSchema: {
          connectorInstanceId: z.string().describe('Docker connector instance id (the host)'),
          stackName: z.string().describe('Compose project name'),
        },
        run: ({ connectorInstanceId, stackName }) =>
          this.stackBackups.secretsReport(connectorInstanceId as string, stackName as string),
      });
    }

    if (has('backup:write')) {
      action({
        name: 'unlock_stack_backup_target',
        description:
          'Clear stale restic locks on a stack backup repository — locks left by a restic run that is no longer alive (not refreshed for 30 minutes). A live run\'s lock is never removed. Retention, integrity checks, backups and restores already clear stale locks on their own when blocked; use this when a repository still reports "locked".',
        permission: 'backup:write',
        inputSchema: { targetId: z.string().describe('Backup repository (target) id, from list_stack_backup_targets') },
        run: ({ targetId }) => this.stackBackupScheduler.unlockTarget(targetId as string),
      });

      action({
        name: 'backup_stack_now',
        description:
          'Start a backup of one configured stack immediately. Returns as soon as the run is created — poll list_stack_backup_runs for the outcome.',
        permission: 'backup:write',
        inputSchema: {
          policyId: z.string().describe('Stack backup id, from list_stack_backups'),
          passphrase: z.string().optional().describe('Only when the stack seals its secrets and no passphrase is stored on the policy'),
        },
        redactKeys: ['passphrase'],
        run: ({ policyId, passphrase }) =>
          this.stackBackups.startBackup(policyId as string, passphrase as string | undefined, 'manual'),
      });
    }

    if (has('backup:restore')) {
      action({
        name: 'verify_stack_backup',
        description:
          'Prove a snapshot restores: bring it up on a Docker host under a throwaway name with no published ports, wait for it to report healthy, then tear it down. Use this to check a backup is actually usable — it does not touch the real stack.',
        permission: 'backup:restore',
        inputSchema: {
          targetId: z.string().describe('Backup repository (target) id'),
          snapshotId: z.string().describe('Snapshot id, from list_stack_snapshots'),
          destInstanceId: z.string().describe('Docker host to run the trial on'),
          passphrase: z.string().optional().describe('Only when the snapshot seals its secrets'),
        },
        redactKeys: ['passphrase'],
        run: ({ targetId, snapshotId, destInstanceId, passphrase }) =>
          this.stackRestores.startVerify({
            targetId: targetId as string,
            snapshotId: snapshotId as string,
            destInstanceId: destInstanceId as string,
            passphrase: passphrase as string | undefined,
          }),
      });

      read({
        name: 'plan_stack_restore',
        description:
          'Dry-run a restore: what volumes and bind paths would be written where, which secrets resolve against the vault, which host ports are taken, and what conflicts block it. Writes nothing.',
        permission: 'backup:restore',
        inputSchema: {
          targetId: z.string().describe('Backup repository (target) id'),
          snapshotId: z.string().describe('Snapshot id'),
          destInstanceId: z.string().describe('Docker host to restore onto'),
          destStackName: z.string().optional().describe('Restore under a different stack name (a copy)'),
        },
        run: ({ targetId, snapshotId, destInstanceId, destStackName }) =>
          this.stackRestores.plan({
            targetId: targetId as string,
            snapshotId: snapshotId as string,
            destInstanceId: destInstanceId as string,
            destStackName: destStackName as string | undefined,
          }),
      });
    }

    // ── App Replicator (replicator:read) ──
    if (has('replicator:read')) {
      read({
        name: 'list_replicator_apps',
        description:
          'List the apps registered in the App Replicator (a Git-repo app that can be materialized as many isolated instances), with their variable/port/secret schema.',
        permission: 'replicator:read',
        inputSchema: {},
        run: () => this.replicator.listApps(),
      });

      read({
        name: 'list_portainer_stacks',
        description:
          'List the stacks in every connected Portainer instance as candidates for App Replicator import: type (compose/swarm/kubernetes), running or stopped, Portainer environment and the Cerebro Docker connector it maps to, Git source, and import state (ready, needs_input, unsupported, imported) with the reason. Read-only.',
        permission: 'replicator:read',
        inputSchema: {},
        run: () => this.portainerImport.list(),
      });

      read({
        name: 'get_replicator_app',
        description: 'Full detail for one registered App Replicator app: repo, compose schema, variables, ports, secrets, and deploy target.',
        permission: 'replicator:read',
        inputSchema: { appId: z.string().describe('Replicator app id') },
        run: ({ appId }) => this.replicator.getApp(appId as string),
      });

      read({
        name: 'list_replicator_deployments',
        description:
          'List App Replicator deployments (materialized instances) with their status, host, and update availability: `updateAvailable` = new Git commits; `images.updates` = newer published registry images (pull), moved base images (base), newer pinned tags (newer) or images that could not be checked (unknown), from the Docker Fleet registry check; `links` = browser links to the deployed commit and the waiting changes. Optionally filter to one app.',
        permission: 'replicator:read',
        inputSchema: { appId: z.string().optional().describe('Optional app id to filter by') },
        run: ({ appId }) =>
          appId ? this.deployments.listForApp(appId as string) : this.deployments.listAll(),
      });

      read({
        name: 'check_replicator_update',
        description:
          "Check one deployment against its app's Git repo tip and report whether a newer commit is available to redeploy. Git only: newer published images are in list_replicator_deployments' `images`, and a newer release tag for an app pinned to a version is the app's `newerRelease` (get_replicator_app).",
        permission: 'replicator:read',
        inputSchema: { deploymentId: z.string().describe('Replicator deployment id') },
        run: ({ deploymentId }) => this.updateCheck.checkOne(deploymentId as string),
      });

      read({
        name: 'get_replicator_deployment',
        description:
          'Full detail for one App Replicator deployment — status, live phase, resolved values, ports, ingress, update news (`updateAvailable` for Git commits, `images.updates` for newer registry images) and `links` to the commit / changes. Poll this after deploy/redeploy until status is "deployed" or "error".',
        permission: 'replicator:read',
        inputSchema: { deploymentId: z.string().describe('Replicator deployment id') },
        run: async ({ deploymentId }) => {
          const all = await this.deployments.listAll();
          const dep = all.find((d) => d.id === deploymentId);
          if (!dep) throw new Error('Deployment not found.');
          return dep;
        },
      });

      read({
        name: 'list_replicator_targets',
        description:
          'List the deploy targets an app can be materialized onto (Docker hosts and AWS/ECS connector instances), with each target\'s reachability and whether it can accept a deploy.',
        permission: 'replicator:read',
        inputSchema: {},
        run: () => this.replicator.listTargets(),
      });

      read({
        name: 'get_replicator_deploy_plan',
        description:
          'Plan a deploy of an app onto a target: returns the host IP, ports already in use, and a suggested free host port per published-port variable. Use to pick ports before deploy_replicator_instance.',
        permission: 'replicator:read',
        inputSchema: {
          appId: z.string().describe('Replicator app id'),
          dockerInstanceId: z.string().describe('Target connector instance id (from list_replicator_targets)'),
        },
        run: async ({ appId, dockerInstanceId }) => {
          const app = await this.replicator.getApp(appId as string);
          return this.deployments.targetInfo(dockerInstanceId as string, app.variables);
        },
      });

      read({
        name: 'list_removed_replicator_deployments',
        description:
          'List App Replicator deployments that were removed and can be put back with restore_replicator_deployment: app, host, project name, when, which values/secrets would come back (names only), whether its data volumes are still on the host, and anything blocking a restore. Includes deployments removed before restore snapshots existed, rebuilt from the stack\'s deploy history.',
        permission: 'replicator:read',
        inputSchema: {},
        run: () => this.removedDeployments.list(),
      });

      read({
        name: 'list_replicator_ingress_options',
        description:
          'For a Cloudflare or NPM connector instance, list the ingress options a deployment can be fronted with: Cloudflare tunnels and NPM certificates. Use before add_replicator_ingress.',
        permission: 'replicator:read',
        inputSchema: { instanceId: z.string().describe('Cloudflare or NPM connector instance id') },
        run: async ({ instanceId }) => ({
          tunnels: await this.ingress.listTunnels(instanceId as string),
          certs: await this.ingress.listCerts(instanceId as string),
        }),
      });
    }

    // ── App Replicator writes (replicator:write) — Computer-only; deploying runs
    //    infra, so this scope is deliberately NOT in GRANTABLE_TOKEN_SCOPES (no bearer
    //    token holds it — only the owner's in-app assistant session does). ──
    if (has('replicator:write')) {
      const actor = { actorId: user.id, actorEmail: user.email };

      action({
        name: 'deploy_replicator_instance',
        description:
          'Deploy a registered app as a new isolated instance on a target host. Validates synchronously (name/port clash, missing required values) then builds in the background — poll get_replicator_deployment until status is "deployed" or "error". Discover ids with list_replicator_apps + list_replicator_targets, and free ports with get_replicator_deploy_plan.',
        permission: 'replicator:write',
        destructive: true,
        redactKeys: ['secrets'],
        inputSchema: {
          appId: z.string().describe('Registered app id'),
          dockerInstanceId: z.string().describe('Target connector instance id (Docker host, or AWS for an ECS deploy)'),
          name: z.string().describe('Operator-chosen instance name (sanitized into the compose project name)'),
          values: z.record(z.string(), z.string()).optional().describe('Non-secret variable values keyed by name (omit → repo default)'),
          secrets: z.record(z.string(), z.string()).optional().describe('Secret variable values keyed by name (plaintext, one-time; stored encrypted in the vault)'),
          ports: z.record(z.string(), z.number()).optional().describe('Chosen host port per host_port variable name'),
          forceRebuild: z.boolean().optional().describe('docker compose build --no-cache (for repos that build their own image)'),
          targetKind: z.enum(['docker', 'ecs']).optional().describe("Deploy backend (default 'docker')"),
          taskCpu: z.string().optional().describe('ECS only: Fargate task CPU units (default 256)'),
          taskMemory: z.string().optional().describe('ECS only: Fargate task memory MiB (default 512)'),
        },
        run: (a) =>
          this.deployments.deploy(
            a.appId as string,
            {
              dockerInstanceId: a.dockerInstanceId as string,
              name: a.name as string,
              values: (a.values as Record<string, string>) ?? {},
              secrets: (a.secrets as Record<string, string>) ?? {},
              ports: (a.ports as Record<string, number>) ?? {},
              forceRebuild: a.forceRebuild as boolean | undefined,
              targetKind: a.targetKind as 'docker' | 'ecs' | undefined,
              taskCpu: a.taskCpu as string | undefined,
              taskMemory: a.taskMemory as string | undefined,
            },
            actor,
          ),
      });

      action({
        name: 'restore_replicator_deployment',
        description:
          'Put a removed App Replicator deployment back (id from list_removed_replicator_deployments): deploys it again on the same host under the same project name with its saved values and secrets, which reattaches its data volumes. Runs in the background; poll get_replicator_deployment.',
        permission: 'replicator:write',
        inputSchema: { removedId: z.string().describe('Id from list_removed_replicator_deployments (snap_… or hist_…)') },
        run: (a) => this.removedDeployments.restore(a.removedId as string, actor),
      });

      action({
        name: 'redeploy_replicator_deployment',
        description:
          'Redeploy an existing deployment. With edit omitted/false it re-runs the stored config (pull latest / rebuild) — the way to apply an available update. With edit:true the supplied maps are merged over the stored config first (change a value, rotate a secret, move a host port). Runs in the background; poll get_replicator_deployment.',
        permission: 'replicator:write',
        redactKeys: ['secrets'],
        inputSchema: {
          deploymentId: z.string().describe('Deployment id'),
          forceRebuild: z.boolean().optional().describe('docker compose build --no-cache'),
          edit: z.boolean().optional().describe('Apply the maps below before redeploying (an edit), rather than reusing the stored config'),
          values: z.record(z.string(), z.string()).optional().describe('Edited non-secret values (name→value); omit a key to keep the stored value'),
          secrets: z.record(z.string(), z.string()).optional().describe('Rotated secrets (name→value); omit or blank a key to keep the stored secret'),
          ports: z.record(z.string(), z.number()).optional().describe('Edited host ports (host_port var name→port); omit a key to keep the stored port'),
        },
        run: (a) =>
          this.deployments.redeploy(
            a.deploymentId as string,
            {
              forceRebuild: a.forceRebuild as boolean | undefined,
              edit: a.edit as boolean | undefined,
              values: a.values as Record<string, string> | undefined,
              secrets: a.secrets as Record<string, string> | undefined,
              ports: a.ports as Record<string, number> | undefined,
            },
            actor,
          ),
      });

      action({
        name: 'teardown_replicator_deployment',
        description:
          'Schedule a deployment for teardown. Nothing is removed right away: a 3-minute hold starts (shown as a countdown in the UI) and can be undone with cancel_replicator_deletion. When the hold runs out Cerebro stops and removes the stack, removes any ingress routes fronting it, and deletes its vault secrets — irreversible from then on. Calling it again during the hold keeps the original timer.',
        permission: 'replicator:write',
        destructive: true,
        inputSchema: { deploymentId: z.string().describe('Deployment id') },
        run: ({ deploymentId }) => this.deployments.requestRemove(deploymentId as string, actor),
      });

      action({
        name: 'cancel_replicator_deletion',
        description:
          'Cancel a pending teardown started by teardown_replicator_deployment (or the Delete button) while its hold is still counting down. The deployment is left exactly as it was.',
        permission: 'replicator:write',
        inputSchema: { deploymentId: z.string().describe('Deployment id') },
        run: ({ deploymentId }) => this.deployments.cancelRemove(deploymentId as string, actor),
      });

      action({
        name: 'add_replicator_ingress',
        description:
          'Expose a deployment\'s published port to the outside via a Cloudflare tunnel or an NPM proxy host. Discover the instanceId and its tunnels/certs with list_replicator_ingress_options; the service + hostPort come from the deployment\'s ports (get_replicator_deployment).',
        permission: 'replicator:write',
        inputSchema: {
          deploymentId: z.string().describe('Deployment id'),
          kind: z.enum(['cloudflare', 'npm']).describe('Ingress backend'),
          instanceId: z.string().describe('Cloudflare or NPM connector instance id'),
          service: z.string().describe('The compose service whose published port this fronts'),
          hostPort: z.number().describe('The published host port to route to'),
          hostname: z.string().describe('Public hostname, e.g. demo.example.com'),
          tunnelId: z.string().optional().describe('Cloudflare: the tunnel to add the public-hostname route to'),
          certificateId: z.number().optional().describe('NPM: existing certificate id (0/omitted = HTTP-only)'),
          sslForced: z.boolean().optional().describe('NPM: force SSL when a cert is attached'),
        },
        run: (a) =>
          this.ingress.add(
            a.deploymentId as string,
            {
              kind: a.kind as 'cloudflare' | 'npm',
              instanceId: a.instanceId as string,
              service: a.service as string,
              hostPort: a.hostPort as number,
              hostname: a.hostname as string,
              tunnelId: a.tunnelId as string | undefined,
              certificateId: a.certificateId as number | undefined,
              sslForced: a.sslForced as boolean | undefined,
            },
            actor,
          ),
      });

      action({
        name: 'remove_replicator_ingress',
        description: 'Remove one ingress route fronting a deployment (Cloudflare tunnel route or NPM proxy host). Irreversible.',
        permission: 'replicator:write',
        destructive: true,
        inputSchema: { ingressId: z.string().describe('Ingress route id (from get_replicator_deployment / list ingress)') },
        run: ({ ingressId }) => this.ingress.remove(ingressId as string, actor),
      });
    }

    // ── Notifications (notifications:send) ──
    if (has('notifications:send')) {
      action({
        name: 'send_notification',
        description:
          "Send a notification with a custom title and body through Cerebro's configured channels (email / SMS / Signal). Honours channel enablement, quiet hours, and throttling. Set delivery to 'digest' to add it to the next morning digest instead of sending it now. Use for a one-off message; for a recurring condition, create an automation rule instead.",
        permission: 'notifications:send',
        inputSchema: {
          title: z.string().describe('Short notification title/subject'),
          body: z.string().describe('Notification body text'),
          severity: z
            .enum(['info', 'success', 'warning', 'critical'])
            .optional()
            .describe('Severity (default info)'),
          channels: z
            .array(z.enum(['email', 'textbelt', 'signal']))
            .optional()
            .describe('Channels to send through (default: all configured). textbelt = SMS.'),
          delivery: z
            .enum(['now', 'digest'])
            .optional()
            .describe("'now' (default) sends it right away; 'digest' adds it to the next morning digest."),
        },
        run: ({ title, body, severity, channels, delivery }) =>
          this.notifications.sendMessage({
            title: title as string,
            body: body as string,
            severity: severity as NotificationSeverity | undefined,
            channels: channels as NotificationChannelId[] | undefined,
            delivery: delivery === 'digest' ? 'digest' : 'now',
          }),
      });
    }

    return tools;
  }

  /** Discover the resource actions and operations available for an instance (optionally by kind). */
  private async listActions(instanceId: string, kind?: string) {
    const inst = await this.instances.get(instanceId);
    const manifest = this.registry.get(inst.connectorId)?.manifest;
    const resourceActions = (manifest?.resourceKinds ?? [])
      .filter((k) => !kind || k.id === kind)
      .flatMap((k) =>
        k.actions.map((a) => ({
          kind: k.id,
          id: a.id,
          label: a.label,
          mutating: a.mutating,
          intent: a.intent ?? 'default',
          confirm: a.confirm,
          showWhenStatus: a.showWhenStatus,
        })),
      );
    const operations = this.instances
      .operations(inst)
      .filter((o) => !kind || o.kind === kind)
      .map((o) => ({ id: o.id, label: o.label, description: o.description, scope: o.scope, kind: o.kind, intent: o.intent ?? 'default', fields: o.fields }));
    return { resourceActions, operations };
  }

  /** Mirror of ConnectorsController.summary — keeps tool output identical to the REST API. */
  /** Agent id from an id or a Health machine name (exact id, then exact name, then one partial match). */
  private async healthAgentId(machine: string): Promise<string> {
    const q = machine.trim();
    if (!q) throw new Error('Pass a machine name or agent id.');
    const { machines } = await this.health.fleet();
    const lc = q.toLowerCase();
    const hit = machines.find((m) => m.agentId === q)
      ?? machines.find((m) => m.name.toLowerCase() === lc)
      ?? machines.find((m) => (m.hostname ?? '').toLowerCase() === lc);
    if (hit) return hit.agentId;
    const close = machines.filter((m) => m.name.toLowerCase().includes(lc));
    if (close.length === 1) return close[0].agentId;
    if (!close.length) throw new Error(`No machine on Health called "${q}". Call list_machine_health to see them.`);
    throw new Error(`"${q}" matches several machines: ${close.map((m) => m.name).join(', ')}. Use the full name or the agent id.`);
  }

  /** Agent id from an id or a machine name (exact id first, then case-insensitive name). */
  private async osUpdateAgentId(machine: string): Promise<string> {
    const q = machine.trim();
    if (!q) throw new Error('Pass a machine name or agent id.');
    const { machines } = await this.osUpdates.overview();
    const hit = machines.find((m) => m.agentId === q) ?? machines.find((m) => m.name.toLowerCase() === q.toLowerCase());
    if (hit) return hit.agentId;
    const close = machines.filter((m) => m.name.toLowerCase().includes(q.toLowerCase())).map((m) => m.name);
    if (close.length === 1) return machines.find((m) => m.name === close[0])!.agentId;
    // Not in the list (e.g. a Waypoint covered by an agent on the same box): try it as an id.
    if (!close.length) return q;
    throw new Error(`"${q}" matches several machines: ${close.join(', ')}. Use the full name or the agent id.`);
  }
  private summary(inst: ConnectorInstance): ConnectorInstanceSummary {
    const manifest = this.registry.get(inst.connectorId)?.manifest;
    return {
      id: inst.id,
      connectorId: inst.connectorId,
      connectorName: manifest?.name ?? inst.connectorId,
      icon: manifest?.icon ?? 'generic',
      name: inst.name,
      enabled: inst.enabled,
      createdAt: inst.createdAt.toISOString(),
      lastSyncedAt: this.instances.lastSyncedAt(inst.id),
      refreshIntervalSec:
        (inst as ConnectorInstance & { refreshIntervalSec?: number }).refreshIntervalSec ?? 30,
    };
  }
}

// ── Tool input helpers ────────────────────────────────────────────
//
// The structured payloads (monitor config, automation rule) are validated and
// defaulted by their own services, so these zod shapes stay deliberately loose
// (a `config` / `trigger` bag) with rich descriptions to guide the LLM. The
// `to*Input` casts hand the args straight to the typed service methods.

/** Zod shape for a monitor create/update payload. Numeric knobs are optional — the
 *  service clamps and defaults them (see MonitorsService.normalize). */
function monitorInputShape(): z.ZodRawShape {
  return {
    name: z.string().describe('Display name'),
    type: z.string().describe('Probe type id from list_monitor_types, e.g. "http", "ping", "tcp", "dns"'),
    config: z.record(z.string(), z.unknown()).describe('Probe config — the fields that probe type declares (see list_monitor_types)'),
    enabled: z.boolean().optional().describe('Start enabled (default true)'),
    intervalSec: z.number().optional().describe('Seconds between checks (default 60)'),
    retries: z.number().optional().describe('Retries before marking down (default 1)'),
    retryIntervalSec: z.number().optional().describe('Seconds between retries (default 60)'),
    timeoutSec: z.number().optional().describe('Per-check timeout in seconds (default 10)'),
    resendEveryN: z.number().optional().describe('Re-alert every N repeated failures (0 = alert once)'),
    upsideDown: z.boolean().optional().describe('Invert: treat a reachable target as down'),
    description: z.string().optional(),
    tags: z.array(z.string()).optional().describe('Free-form tags'),
  };
}

/** Assemble a MonitorInput from validated tool args. Missing numeric knobs are left
 *  undefined for the service to default; the cast satisfies the required-field type. */
function toMonitorInput(a: Record<string, unknown>): MonitorInput {
  return {
    name: a.name as string,
    type: a.type as string,
    config: (a.config as Record<string, unknown>) ?? {},
    enabled: a.enabled as boolean | undefined,
    intervalSec: a.intervalSec as number,
    retries: a.retries as number,
    retryIntervalSec: a.retryIntervalSec as number,
    timeoutSec: a.timeoutSec as number,
    resendEveryN: a.resendEveryN as number,
    upsideDown: a.upsideDown as boolean,
    description: a.description as string | undefined,
    tags: a.tags as string[] | undefined,
  };
}

/** Zod shape for an automation rule. `partial` makes name/trigger optional for updates. */
function automationInputShape(opts?: { partial?: boolean }): z.ZodRawShape {
  const partial = opts?.partial ?? false;
  const name = z.string().describe('Rule name');
  const trigger = z
    .record(z.string(), z.unknown())
    .describe("When to fire: {type:'event', kinds?, severities?, source?, textContains?} or {type:'schedule', cron}");
  return {
    name: partial ? name.optional() : name,
    enabled: z.boolean().optional().describe('Whether the rule is active (default true)'),
    trigger: partial ? trigger.optional() : trigger,
    conditions: z.array(z.record(z.string(), z.unknown())).optional().describe("Conditions (AND'd). See create_automation for shapes."),
    actions: z.array(z.record(z.string(), z.unknown())).optional().describe('Actions to run in order. See create_automation for shapes.'),
    cooldownSec: z.number().optional().describe("Don't re-fire within this many seconds (default 60)"),
  };
}

/** Copy only the defined rule fields from tool args. Safe for both create (schema
 *  guarantees name+trigger) and update (the service applies only present keys). */
function toAutomationInput(a: Record<string, unknown>): AutomationRuleInput {
  const out: Record<string, unknown> = {};
  for (const key of ['name', 'enabled', 'trigger', 'conditions', 'actions', 'cooldownSec']) {
    if (a[key] !== undefined) out[key] = a[key];
  }
  return out as unknown as AutomationRuleInput;

}
