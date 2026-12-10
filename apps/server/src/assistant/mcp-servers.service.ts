import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { createHash } from 'crypto';
import type { GatewayTargetTool, McpServer, Prisma } from '@prisma/client';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type {
  GatewayHealthStatus,
  GatewayRefreshResult,
  GatewayTargetOAuthView,
  GatewayTargetToolView,
  GatewayTargetView,
  GatewayToolDef,
  GatewayToolReviewInput,
  GatewayToolReviewResult,
  GatewayToolStatus,
  McpAuthType,
  GatewayContainerRuntime,
  GatewayContainerState,
  GatewayContainerView,
  McpServerInput,
  McpServerView,
  McpToolInfo,
} from '@cerebro/shared';
import { PrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import type { ActorCtx } from '../secrets/secrets.service';
import type { CatalogTool } from '../tools/tool-catalog.service';
import {
  auth as sdkAuth,
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
} from '@modelcontextprotocol/sdk/client/auth.js';
import { randomBytes } from 'crypto';
import { guardTokenRefresh, SignInNeededError, UpstreamOAuthProvider, type UpstreamOAuthState } from './upstream-oauth';
import { escalates, hashToolDef, isServed, needsReview, planRefresh, type PinSummary } from '../gateway/tool-pinning';
import { findingSig, readDefFindings, topSeverity, type StoredDefFindings } from '../gateway/guard/def-rules';

const AUTH_TYPES: McpAuthType[] = ['none', 'bearer', 'header', 'oauth_client', 'oauth_user'];
/** A sign-in started from the target panel must finish within this long. */
const SIGN_IN_TTL_MS = 10 * 60_000;
/** Timeouts for talking to a remote server: a slow one must not stall the chat. */
const LIST_TIMEOUT_MS = 15_000;
const CALL_TIMEOUT_MS = 60_000;
/** Caps on what a remote server can push into the model's context. */
const MAX_DESCRIPTION = 1_000;
const MAX_RESULT = 20_000;
const MAX_TOOLS = 100;
/** A check slower than this marks the target degraded. */
const SLOW_MS = 3_000;
/** Consecutive failed checks before a target is down. */
const DOWN_AFTER = 3;
/** Health samples kept per target. */
const SAMPLE_DAYS = 7;
const SAMPLES_SHOWN = 48;

type TargetRow = McpServer & { toolRows: GatewayTargetTool[] };

type Connection = { client: Client; key: string };

/** What a finished check looked like, for the gateway's alerts (gateway-health.service.ts). */
export interface TargetCheckEvent {
  target: TargetRow;
  /** Health before this check. */
  prevStatus: GatewayHealthStatus;
  /** Whether the target had any tools before (a first listing is not drift). */
  hadTools: boolean;
  summary: PinSummary;
  /** Tools whose definition scan found something new (medium or high) in this check. */
  flagged: FlaggedTool[];
  ok: boolean;
  error: string | null;
}

export interface FlaggedTool {
  name: string;
  status: GatewayToolStatus;
  severity: 'medium' | 'high';
  rules: string[];
  /** The finding is on the definition callers get now (approved, or changed with a flagged approved one). */
  served: boolean;
}

/**
 * MCP Gateway targets (upstream MCP servers): the registry (CRUD, credential in the vault),
 * tool discovery with definition pinning (`refresh` lists the server's tools and compares each
 * one's hash with the approved one; `review` approves or blocks), and the client that calls
 * approved tools over Streamable HTTP. Used by Computer agents today and gateway endpoints
 * next. Remote tools are untrusted: for agents they are always approval-required actions,
 * never in headless runs, and only approved definitions are ever offered.
 * See docs/mcp-gateway.md and docs/assistant-computer.md.
 */
type CallResult = Awaited<ReturnType<Client['callTool']>>;

/**
 * Sees each result Computer agents get from a target and may change it (the gateway's result
 * scanner: warn, redact or withhold). Returns the result to use.
 */
/**
 * Scans tool definitions (set by the gateway's guard service). Gets the target and the listed
 * definitions; returns the stored findings per tool name, or null when scanning is off.
 */
export type DefScanner = (e: { targetId: string; defs: { name: string; current: GatewayToolDef; approved: GatewayToolDef | null }[] }) => Promise<Map<string, StoredDefFindings> | null>;

export type ResultObserver = (e: { serverId: string; tool: string; result: CallResult }) => Promise<CallResult>;

@Injectable()
export class McpServersService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(McpServersService.name);
  /** Live client sessions, reused across calls and dropped on error or config change. */
  private readonly connections = new Map<string, Connection>();
  /** Sign-ins in progress, by OAuth state. */
  private readonly signIns = new Map<string, { targetId: string; userEmail: string; redirectUrl: string; expires: number }>();
  private readonly checkListeners: ((e: TargetCheckEvent) => void | Promise<void>)[] = [];

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
  ) {}

  /**
   * Tools carried over by migration 0068 have no hash yet (SQL can't reproduce the canonical
   * JSON hash). Fill them from the stored definition so the first refresh compares correctly.
   */
  async onModuleInit() {
    try {
      const rows = await this.prisma.gatewayTargetTool.findMany({ where: { defHash: '' } });
      for (const r of rows) {
        const hash = hashToolDef(asDef(r.currentDef, r.name));
        await this.prisma.gatewayTargetTool.update({
          where: { id: r.id },
          data: {
            defHash: hash,
            ...(r.approvedDef && !r.approvedHash ? { approvedHash: hashToolDef(asDef(r.approvedDef, r.name)) } : {}),
          },
        });
      }
      if (rows.length) this.logger.log(`Pinned ${rows.length} carried-over MCP tool definition(s).`);
    } catch (err) {
      this.logger.warn(`Could not backfill MCP tool hashes: ${errorText(err)}`);
    }
  }

  /** Called after every check (background or "Check tools"); used for alerts. */
  onChecked(fn: (e: TargetCheckEvent) => void | Promise<void>): void {
    this.checkListeners.push(fn);
  }

  async onModuleDestroy() {
    await Promise.all([...this.connections.keys()].map((id) => this.disconnect(id)));
  }

  // ── Registry ───────────────────────────────────────────────────

  async list(): Promise<McpServerView[]> {
    const rows = await this.prisma.mcpServer.findMany({ orderBy: { name: 'asc' }, include: { toolRows: true } });
    return Promise.all(rows.map((r) => this.view(r)));
  }

  async get(id: string): Promise<TargetRow> {
    const row = await this.prisma.mcpServer.findUnique({ where: { id }, include: { toolRows: true } });
    if (!row) throw new NotFoundException('MCP server not found.');
    return row;
  }

  /** Every target in gateway form, with each tool's pinning state and recent health. */
  async listTargets(): Promise<GatewayTargetView[]> {
    const rows = await this.prisma.mcpServer.findMany({ orderBy: { name: 'asc' }, include: { toolRows: true } });
    return Promise.all(rows.map((r) => this.targetView(r)));
  }

  async getTarget(id: string): Promise<GatewayTargetView> {
    return this.targetView(await this.get(id));
  }

  async getView(id: string): Promise<McpServerView> {
    return this.view(await this.get(id));
  }

  async create(input: McpServerInput, credential?: string, actor?: ActorCtx): Promise<McpServerView> {
    if (input.kind && input.kind !== 'http') throw new BadRequestException('Add container targets through the gateway.');
    const data = clean(input, true);
    if (data.authType === 'oauth_client' && !(data.oauthConfig as { clientId?: string } | undefined)?.clientId) {
      throw new BadRequestException('Enter the OAuth client id for client credentials.');
    }
    const created = await this.prisma.mcpServer.create({
      data: { ...data, name: data.name!, url: data.url! },
    });
    if (credential) await this.settings.setSecret(secretKey(created.id), credential, actor);
    return this.view(await this.get(created.id));
  }

  /**
   * Add a container target (kind 'container'). GatewayContainersService owns the container; the
   * row starts with a placeholder URL until the bridge is up, and Cerebro's own random key as the
   * bearer credential, which the bridge requires on every request.
   */
  async createContainerTarget(input: McpServerInput, spec: StoredContainerSpec, apiKey: string, actor?: ActorCtx): Promise<TargetRow> {
    const data = clean({ name: input.name, description: input.description, enabled: input.enabled, healthIntervalSec: input.healthIntervalSec }, false);
    if (!data.name) throw new BadRequestException('A name is required.');
    const created = await this.prisma.mcpServer.create({
      data: { ...data, name: data.name, kind: 'container', url: CONTAINER_PENDING_URL, authType: 'bearer', containerSpec: spec as unknown as Prisma.InputJsonValue },
    });
    await this.settings.setSecret(secretKey(created.id), apiKey, actor);
    return this.get(created.id);
  }

  /** Save a container target's spec (and its URL once the bridge has a port); drops the open session. */
  async setContainerSpec(id: string, spec: StoredContainerSpec, url?: string): Promise<void> {
    await this.prisma.mcpServer.update({
      where: { id },
      data: { containerSpec: spec as unknown as Prisma.InputJsonValue, ...(url ? { url } : {}) },
    });
    await this.disconnect(id);
  }

  async update(id: string, patch: Partial<McpServerInput>, credential?: string, actor?: ActorCtx): Promise<McpServerView> {
    const before = await this.get(id);
    if (before.kind === 'container') {
      // Cerebro picks the URL and key of a container target; only the basics are editable here.
      const bad = (['url', 'authType', 'authHeader', 'oauthClientId', 'oauthScopes'] as const).filter((k) => patch[k] !== undefined);
      if (bad.length || credential !== undefined) throw new BadRequestException('Cerebro sets the address and key of a container target itself.');
    }
    const data = clean(patch, false, oauthCfg(before));
    if ((data.authType ?? before.authType) === 'oauth_client' && !(data.oauthConfig ? (data.oauthConfig as { clientId?: string }).clientId : oauthCfg(before).clientId)) {
      throw new BadRequestException('Enter the OAuth client id for client credentials.');
    }
    await this.prisma.mcpServer.update({ where: { id }, data });
    // A different server, sign-in method or client makes the stored tokens worthless.
    const after = await this.get(id);
    if (after.url !== before.url || after.authType !== before.authType || oauthCfg(after).clientId !== oauthCfg(before).clientId) {
      if (await this.settings.hasSecret(oauthKey(id))) await this.settings.deleteSecret(oauthKey(id), actor);
    }
    if (credential !== undefined) {
      if (credential) await this.settings.setSecret(secretKey(id), credential, actor);
      else if (await this.settings.hasSecret(secretKey(id))) await this.settings.deleteSecret(secretKey(id), actor);
    }
    await this.disconnect(id); // URL/auth may have changed
    return this.view(await this.get(id));
  }

  async remove(id: string, actor?: ActorCtx): Promise<void> {
    await this.get(id);
    await this.disconnect(id);
    if (await this.settings.hasSecret(oauthKey(id))) await this.settings.deleteSecret(oauthKey(id), actor);
    // Detach from every agent, then delete the server and its credential.
    const agents = await this.prisma.assistantAgent.findMany({ where: { mcpServerIds: { has: id } } });
    for (const a of agents) {
      await this.prisma.assistantAgent.update({
        where: { id: a.id },
        data: { mcpServerIds: a.mcpServerIds.filter((s) => s !== id) },
      });
    }
    await this.prisma.mcpServer.delete({ where: { id } });
    if (await this.settings.hasSecret(secretKey(id))) await this.settings.deleteSecret(secretKey(id), actor);
  }

  /**
   * Connect, list the server's tools, and compare each with its pinned definition. New tools
   * arrive pending and changed ones are held back (the approved definition keeps serving), so
   * nothing a server adds or rewrites reaches a model until someone approves it with `review`.
   * Counts as a health check.
   */
  async refresh(id: string): Promise<GatewayRefreshResult> {
    const row = await this.get(id);
    // Nobody has signed in yet: say so, without counting it as a failed check.
    if (!(await this.readyToConnect(row))) {
      const c = containerSpec(row);
      const why = !c ? 'Not signed in yet. Press Sign in on this target.'
        : c.state === 'failed' ? `The container did not start: ${c.error ?? 'see its logs'}`
        : c.state === 'removing' ? 'The container is being removed.'
        : 'The container is still starting.';
      const waiting = await this.prisma.mcpServer.update({
        where: { id },
        data: { lastError: why, healthStatus: 'unknown', consecutiveFailures: 0 },
        include: { toolRows: true },
      });
      return { target: await this.targetView(waiting), added: [], changed: [], removed: [], restored: [], flagged: [] };
    }
    const started = Date.now();
    let summary: PinSummary = { added: [], changed: [], removed: [], restored: [] };
    const flagged: FlaggedTool[] = [];
    let ok = false;
    let error: string | null = null;
    // A separate session, so a check never cuts off calls in flight on the shared one.
    let client: Client | null = null;
    try {
      client = await this.openClient(row);
      const listed: GatewayToolDef[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor ? { cursor } : undefined, { timeout: LIST_TIMEOUT_MS });
        for (const t of page.tools) {
          if (listed.length >= MAX_TOOLS) break;
          listed.push({
            name: t.name,
            description: (t.description ?? t.title ?? '').slice(0, MAX_DESCRIPTION),
            inputSchema: (t.inputSchema as Record<string, unknown>) ?? { type: 'object', properties: {} },
            destructive: t.annotations?.destructiveHint === true,
            readOnly: t.annotations?.readOnlyHint === true,
          });
        }
        cursor = listed.length < MAX_TOOLS ? page.nextCursor : undefined;
      } while (cursor);
      const latency = Date.now() - started;

      const plan = planRefresh(
        row.toolRows.map((r) => ({ id: r.id, name: r.name, status: r.status as GatewayToolStatus, defHash: r.defHash, approvedHash: r.approvedHash })),
        listed,
      );
      summary = plan.summary;
      // Definition scanning: every listed tool, every check (cheap, and rules may change).
      const prior = new Map(row.toolRows.map((r) => [r.name, r]));
      let scans: Map<string, StoredDefFindings> | null = null;
      try {
        scans = this.defScanner
          ? await this.defScanner({
              targetId: id,
              defs: listed.map((d) => {
                const p = prior.get(d.name);
                const hash = hashToolDef(d);
                return { name: d.name, current: d, approved: p?.approvedDef && p.approvedHash && p.approvedHash !== hash ? asDef(p.approvedDef, d.name) : null };
              }),
            })
          : null;
      } catch (err) {
        this.logger.warn(`Definition scan failed for "${row.name}": ${errorText(err)}`);
      }
      const defFindings = (name: string) => (scans?.has(name) ? { defFindings: scans.get(name) as unknown as Prisma.InputJsonValue } : {});
      if (scans) {
        for (const op of plan.ops) {
          if (op.kind === 'remove') continue;
          const next = scans.get(op.name);
          if (!next) continue;
          const before = readDefFindings(prior.get(op.name)?.defFindings);
          const servedNow = op.status === 'approved' ? next.current : op.status === 'changed' ? (next.approved ?? next.current) : [];
          const servedBefore = before ? (before.approved ?? before.current) : [];
          const curNew = findingSig(next.current) && findingSig(next.current) !== findingSig(before?.current);
          const servedNew = findingSig(servedNow) && findingSig(servedNow) !== findingSig(servedBefore);
          if (!curNew && !servedNew) continue;
          const fs = (servedNew ? servedNow : next.current).filter((f) => f.severity !== 'low');
          const top = topSeverity(fs);
          if (!top || top === 'low') continue;
          flagged.push({ name: op.name, status: op.status, severity: top, rules: [...new Set(fs.map((f) => f.ruleId))], served: !!servedNew && op.status !== 'blocked' && op.status !== 'pending' });
        }
      }
      const now = new Date();
      await this.prisma.$transaction([
        ...plan.ops.map((op) => {
          if (op.kind === 'create') {
            return this.prisma.gatewayTargetTool.create({
              data: { targetId: id, name: op.name, currentDef: op.def as unknown as Prisma.InputJsonValue, defHash: op.hash, status: op.status, firstSeenAt: now, lastSeenAt: now, ...defFindings(op.name) },
            });
          }
          if (op.kind === 'update') {
            return this.prisma.gatewayTargetTool.update({
              where: { id: op.id },
              data: { currentDef: op.def as unknown as Prisma.InputJsonValue, defHash: op.hash, status: op.status, lastSeenAt: now, ...defFindings(op.name) },
            });
          }
          return this.prisma.gatewayTargetTool.update({ where: { id: op.id }, data: { status: 'removed' } });
        }),
        this.prisma.mcpServer.update({
          where: { id },
          data: {
            toolsRefreshedAt: now,
            lastError: null,
            healthStatus: (latency > SLOW_MS ? 'degraded' : 'up') satisfies GatewayHealthStatus,
            lastCheckedAt: now,
            latencyMs: latency,
            consecutiveFailures: 0,
          },
        }),
        this.prisma.gatewayHealthSample.create({ data: { targetId: id, at: now, ok: true, latencyMs: latency, toolCount: listed.length } }),
      ]);
      ok = true;
    } catch (err) {
      const message = errorText(err);
      error = message;
      const failures = row.consecutiveFailures + 1;
      const now = new Date();
      await this.prisma.$transaction([
        this.prisma.mcpServer.update({
          where: { id },
          data: {
            lastError: message,
            healthStatus: (failures >= DOWN_AFTER ? 'down' : 'degraded') satisfies GatewayHealthStatus,
            lastCheckedAt: now,
            latencyMs: null,
            consecutiveFailures: failures,
          },
        }),
        this.prisma.gatewayHealthSample.create({ data: { targetId: id, at: now, ok: false, error: message } }),
      ]);
    }
    await client?.close().catch(() => undefined);
    await this.prisma.gatewayHealthSample
      .deleteMany({ where: { targetId: id, at: { lt: new Date(Date.now() - SAMPLE_DAYS * 86_400_000) } } })
      .catch(() => undefined);
    const after = await this.get(id);
    const event: TargetCheckEvent = {
      target: after,
      prevStatus: row.healthStatus as GatewayHealthStatus,
      hadTools: row.toolRows.length > 0,
      summary,
      flagged,
      ok,
      error,
    };
    for (const fn of this.checkListeners) {
      try {
        await fn(event);
      } catch (err) {
        this.logger.warn(`Check listener failed for "${row.name}": ${errorText(err)}`);
      }
    }
    return { target: await this.targetView(after), ...summary, flagged: flagged.map((f) => f.name) };
  }

  /**
   * Approve, block or unblock tools. Approving pins the tool's CURRENT definition (what the
   * server lists now) as the one callers get. Returns the names acted on.
   */
  async review(targetId: string, input: GatewayToolReviewInput, actorEmail: string): Promise<GatewayToolReviewResult> {
    const row = await this.get(targetId);
    const decision = input?.decision;
    if (decision !== 'approve' && decision !== 'block' && decision !== 'unblock') {
      throw new BadRequestException('decision must be approve, block or unblock.');
    }
    let tools: GatewayTargetTool[];
    if (input.all) {
      tools = row.toolRows.filter((t) => needsReview(t.status as GatewayToolStatus));
    } else {
      const ids = new Set(Array.isArray(input.toolIds) ? input.toolIds : []);
      if (ids.size === 0) throw new BadRequestException('Pick at least one tool.');
      tools = row.toolRows.filter((t) => ids.has(t.id));
      if (tools.length !== ids.size) throw new BadRequestException('Some of those tools are not on this target.');
    }
    const now = new Date();
    const acted: string[] = [];
    const skipped: string[] = [];
    for (const t of tools) {
      const status = t.status as GatewayToolStatus;
      if (decision === 'approve') {
        if (status === 'removed') continue; // nothing listed to approve
        // A definition the scan rates high needs its own Approve click, never a bulk one.
        if (input.all && topSeverity(readDefFindings(t.defFindings)?.current ?? []) === 'high') {
          skipped.push(t.name);
          continue;
        }
        await this.prisma.gatewayTargetTool.update({
          where: { id: t.id },
          data: { status: 'approved', approvedDef: t.currentDef as Prisma.InputJsonValue, approvedHash: t.defHash, approvedAt: now, approvedBy: actorEmail },
        });
      } else if (decision === 'block') {
        await this.prisma.gatewayTargetTool.update({ where: { id: t.id }, data: { status: 'blocked' } });
      } else {
        if (status !== 'blocked') continue;
        // Back to where review left it: approved if the listing still matches, else pending/changed.
        const next: GatewayToolStatus = !t.approvedHash ? 'pending' : t.approvedHash === t.defHash ? 'approved' : 'changed';
        await this.prisma.gatewayTargetTool.update({ where: { id: t.id }, data: { status: next } });
      }
      acted.push(t.name);
    }
    return { target: await this.getTarget(targetId), names: acted, skipped };
  }

  /**
   * The pinned tools of the given (enabled) servers as catalog tools, minus the agent's
   * `disabled` ones. Every one is an approval-required action unless the agent auto-approves
   * it, and a tool the server marks destructive always needs approval. Names are namespaced
   * `mcp_<server>__<tool>` (≤ 64 chars, the strictest provider limit). Policy keys are
   * `<serverId>:<toolName>`.
   */
  async catalogTools(
    serverIds: string[],
    policy: { disabled?: string[]; autoApprove?: string[] } = {},
  ): Promise<CatalogTool[]> {
    const disabled = new Set(policy.disabled ?? []);
    const autoApprove = new Set(policy.autoApprove ?? []);
    if (serverIds.length === 0) return [];
    const rows = await this.prisma.mcpServer.findMany({ where: { id: { in: serverIds }, enabled: true }, include: { toolRows: true } });
    const out: CatalogTool[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      const prefix = `mcp_${slug(row.name).slice(0, 16)}_${row.id.slice(-4)}__`;
      for (const t of servedTools(row.toolRows)) {
        const key = `${row.id}:${t.name}`;
        if (disabled.has(key)) continue;
        const name = `${prefix}${t.name.replace(/[^a-zA-Z0-9_-]/g, '_')}`.slice(0, 64);
        if (seen.has(name)) continue;
        seen.add(name);
        out.push({
          name,
          description: `[External MCP server "${row.name}"] ${t.description}`,
          inputSchema: {},
          jsonSchema: t.inputSchema,
          permission: 'assistant:use',
          kind: 'action',
          confirm: t.destructive || !autoApprove.has(key),
          destructive: t.destructive,
          external: true,
          run: (args) => this.callTool(row.id, t.name, args),
        });
      }
    }
    return out;
  }

  /**
   * Set by the gateway's result scanner (GatewayGuardService) so Computer agents' calls are
   * scanned too: it sees every result `callTool` returns and can warn, redact or withhold it
   * (gateway default policy). The gateway's own endpoint calls use `callToolRaw` and scan
   * there. If it fails, the result is used as it came.
   */
  private resultObserver: ResultObserver | null = null;
  private defScanner: DefScanner | null = null;

  setDefScanner(fn: DefScanner | null): void {
    this.defScanner = fn;
  }

  setResultObserver(fn: ResultObserver | null): void {
    this.resultObserver = fn;
  }

  /** Call one tool, reconnecting once if the session dropped. Returns the result as text. */
  async callTool(serverId: string, tool: string, args: Record<string, unknown>): Promise<string> {
    let result = await this.callToolRaw(serverId, tool, args);
    if (this.resultObserver) {
      const raw = result;
      result = await this.resultObserver({ serverId, tool, result: raw }).catch(() => raw);
    }
    const text = resultText(result);
    if (result.isError) throw new Error(text || 'The MCP tool reported an error.');
    return text;
  }

  /**
   * Call one tool and return the upstream result as is (content blocks, structuredContent,
   * isError), for the gateway to pass through. Refuses tools that aren't approved.
   */
  async callToolRaw(serverId: string, tool: string, args: Record<string, unknown>): Promise<Awaited<ReturnType<Client['callTool']>>> {
    const row = await this.get(serverId);
    if (!row.enabled) throw new Error(`The MCP server "${row.name}" is disabled.`);
    // Circuit breaker: while the background checks say it's down, fail fast instead of waiting
    // for a timeout. The next successful check (every 30 s while down) closes it again.
    if (row.healthStatus === 'down') {
      throw new TargetUnavailableError(`The MCP server "${row.name}" is unavailable (its last ${row.consecutiveFailures} checks failed${row.lastError ? `: ${row.lastError}` : ''}). Cerebro keeps checking it and will use it again as soon as it answers.`);
    }
    // Defence in depth: only a tool whose definition is approved may be called.
    const pinned = row.toolRows.find((t) => t.name === tool);
    if (!pinned || !isServed(pinned.status as GatewayToolStatus)) {
      throw new Error(`The tool "${tool}" on "${row.name}" is not approved.`);
    }
    let attempt = 0;
    for (;;) {
      try {
        const { client } = await this.connect(row);
        return await client.callTool({ name: tool, arguments: args }, undefined, { timeout: CALL_TIMEOUT_MS });
      } catch (err) {
        await this.disconnect(serverId);
        if (attempt++ > 0 || !isTransportError(err)) throw new Error(`MCP server "${row.name}": ${errorText(err)}`);
      }
    }
  }

  // ── Upstream OAuth (docs/mcp-gateway.md, "Upstream OAuth") ──────

  /**
   * Start signing in to an 'oauth_user' target: discover the server's authorization server,
   * register Cerebro there if no client id was entered, and return the URL to send the browser
   * to. The callback (`finishSignIn`) must come back within 10 minutes, as the same person.
   */
  async startSignIn(id: string, userEmail: string, origin: string): Promise<{ url: string }> {
    const row = await this.get(id);
    if (row.authType !== 'oauth_user') throw new BadRequestException('This target does not use "OAuth: sign in".');
    const raw = process.env.APP_URL || origin;
    let end = raw.length;
    while (end > 0 && raw.charCodeAt(end - 1) === 47) end--; // trailing '/', no regex: origin comes from the Host header
    const base = raw.slice(0, end);
    const redirectUrl = `${base}/api/gateway/targets/oauth/callback`;
    const state = randomBytes(24).toString('base64url');
    let url: URL | null = null;
    const store = this.oauthStore(id);
    // A fresh sign-in: drop old tokens and verifier (keep a registered client).
    const prev = await store.load();
    await store.save({ client: prev.client, redirectUrl });
    const provider = this.oauthProvider(row, await this.settings.getSecret(secretKey(id)), { redirectUrl, state, onRedirect: (u) => { url = u; } });
    const scope = oauthCfg(row).scopes ?? (await signInScope(row.url));
    try {
      const result = await sdkAuth(provider, { serverUrl: row.url, ...(scope ? { scope } : {}) });
      if (result === 'AUTHORIZED') {
        await store.save({ ...(await store.load()), signedInBy: userEmail, signedInAt: new Date().toISOString() });
        return { url: '' };
      }
    } catch (err) {
      throw new BadRequestException(`Could not start the sign-in to "${row.name}": ${errorText(err)}`);
    }
    if (!url) throw new BadRequestException(`"${row.name}" did not offer a sign-in page.`);
    this.pruneSignIns();
    this.signIns.set(state, { targetId: id, userEmail, redirectUrl, expires: Date.now() + SIGN_IN_TTL_MS });
    return { url: (url as URL).toString() };
  }

  /** The browser came back from the server's sign-in page: trade the code for tokens. */
  async finishSignIn(state: string, code: string | undefined, error: string | undefined, userEmail: string): Promise<{ targetId: string | null; error: string | null }> {
    this.pruneSignIns();
    const pending = this.signIns.get(state);
    if (!pending) return { targetId: null, error: 'This sign-in expired or was already used. Start it again from the target.' };
    if (pending.userEmail !== userEmail) return { targetId: null, error: 'The sign-in was started by someone else.' };
    this.signIns.delete(state);
    if (error || !code) return { targetId: pending.targetId, error: error ? `The server refused: ${error}` : 'No authorization code came back.' };
    const row = await this.get(pending.targetId);
    const provider = this.oauthProvider(row, await this.settings.getSecret(secretKey(row.id)), { redirectUrl: pending.redirectUrl, state });
    try {
      const result = await sdkAuth(provider, { serverUrl: row.url, authorizationCode: code, ...(oauthCfg(row).scopes ? { scope: oauthCfg(row).scopes! } : {}) });
      if (result !== 'AUTHORIZED') return { targetId: row.id, error: 'The server did not issue a token.' };
    } catch (err) {
      return { targetId: row.id, error: `Could not finish the sign-in: ${errorText(err)}` };
    }
    const store = this.oauthStore(row.id);
    const st = await store.load();
    delete st.verifier;
    await store.save({ ...st, signedInBy: userEmail, signedInAt: new Date().toISOString() });
    await this.disconnect(row.id);
    await this.refresh(row.id).catch(() => undefined);
    return { targetId: row.id, error: null };
  }

  /** Forget the stored tokens (the registered client is kept for the next sign-in). */
  async signOut(id: string): Promise<GatewayTargetView> {
    const row = await this.get(id);
    const store = this.oauthStore(id);
    const st = await store.load();
    await store.save({ client: st.client, redirectUrl: st.redirectUrl });
    await this.disconnect(id);
    return this.targetView(row);
  }

  private async containerView(row: McpServer): Promise<GatewayContainerView | null> {
    const c = containerSpec(row);
    if (!c) return null;
    const inst = await this.prisma.connectorInstance.findUnique({ where: { id: c.dockerInstanceId }, select: { name: true } }).catch(() => null);
    return {
      dockerInstanceId: c.dockerInstanceId,
      dockerInstanceName: inst?.name ?? null,
      host: c.host ?? null,
      hostPort: c.hostPort ?? null,
      project: c.project,
      runtime: c.runtime,
      image: c.image,
      command: c.command,
      env: c.env ?? {},
      secretEnv: c.secretEnv ?? [],
      memoryMb: c.memoryMb,
      state: c.state,
      phase: c.phase ?? null,
      error: c.error ?? null,
      deployedAt: c.deployedAt ?? null,
    };
  }

  /** Whether a target can connect without someone signing in first. */
  async readyToConnect(row: Pick<McpServer, 'id' | 'authType'> & Partial<Pick<McpServer, 'kind' | 'containerSpec'>>): Promise<boolean> {
    // A container target is reachable only once its bridge is up.
    if (row.kind === 'container') return containerSpec(row)?.state === 'running';
    if (row.authType !== 'oauth_user') return true;
    return !!(await this.oauthStore(row.id).load()).tokens;
  }

  private pruneSignIns() {
    const now = Date.now();
    for (const [k, v] of this.signIns) if (v.expires < now) this.signIns.delete(k);
  }

  private oauthStore(id: string) {
    const key = oauthKey(id);
    return {
      load: async (): Promise<UpstreamOAuthState> => {
        const raw = await this.settings.getSecret(key);
        if (!raw) return {};
        try { return JSON.parse(raw) as UpstreamOAuthState; } catch { return {}; }
      },
      save: async (st: UpstreamOAuthState): Promise<void> => {
        await this.settings.setSecret(key, JSON.stringify(st));
      },
    };
  }

  private oauthProvider(row: McpServer, secret: string | null, interactive?: { redirectUrl: string; state: string; onRedirect?: (u: URL) => void }) {
    const cfg = oauthCfg(row);
    return new UpstreamOAuthProvider({
      mode: row.authType === 'oauth_client' ? 'client' : 'user',
      targetName: row.name,
      store: this.oauthStore(row.id),
      key: oauthKey(row.id),
      clientId: cfg.clientId,
      clientSecret: secret,
      scopes: cfg.scopes,
      ...(interactive ?? {}),
    });
  }

  private async oauthView(row: McpServer): Promise<GatewayTargetOAuthView | null> {
    if (!isOAuth(row.authType)) return null;
    const cfg = oauthCfg(row);
    const st = await this.oauthStore(row.id).load();
    const expiresIn = st.tokens?.expires_in;
    return {
      clientId: cfg.clientId ?? null,
      scopes: cfg.scopes ?? null,
      registration: cfg.clientId ? 'manual' : st.client ? (/^https:/.test(st.client.client_id) ? 'metadata' : 'dynamic') : null,
      signedIn: !!st.tokens,
      canRefresh: !!st.tokens?.refresh_token,
      expiresAt: st.tokens && st.tokensAt && expiresIn ? new Date(new Date(st.tokensAt).getTime() + expiresIn * 1000).toISOString() : null,
      signedInBy: st.signedInBy ?? null,
      signedInAt: st.signedInAt ?? null,
      lostAt: st.tokens ? null : st.lostAt ?? null,
      lostReason: st.tokens ? null : st.lostReason ?? null,
    };
  }

  // ── internals ──────────────────────────────────────────────────

  private async connect(row: McpServer): Promise<Connection> {
    const credential = row.authType === 'none' ? null : await this.settings.getSecret(secretKey(row.id));
    const key = createHash('sha256')
      .update(`${row.url}\n${row.authType}\n${row.authHeader ?? ''}\n${credential ?? ''}`)
      .digest('hex');
    const existing = this.connections.get(row.id);
    if (existing?.key === key) return existing;
    if (existing) await this.disconnect(row.id);

    const client = await this.openClient(row, credential);
    const conn = { client, key };
    this.connections.set(row.id, conn);
    return conn;
  }

  /** A new client session to the server (the caller closes it, or keeps it as the shared one). */
  private async openClient(row: McpServer, credential?: string | null): Promise<Client> {
    const cred = credential !== undefined ? credential : row.authType === 'none' ? null : await this.settings.getSecret(secretKey(row.id));
    const headers: Record<string, string> = {};
    if (row.authType === 'bearer' && cred) headers.Authorization = `Bearer ${cred}`;
    if (row.authType === 'header' && cred && row.authHeader) headers[row.authHeader] = cred;
    const client = new Client({ name: 'cerebro-computer', version: '1.0.0' });
    const authProvider = isOAuth(row.authType) ? this.oauthProvider(row, cred) : undefined;
    const transport = new StreamableHTTPClientTransport(new URL(row.url), {
      requestInit: { headers },
      ...(authProvider ? { authProvider, fetch: guardTokenRefresh(oauthKey(row.id), this.oauthStore(row.id)) } : {}),
    });
    try {
      await client.connect(transport, { timeout: LIST_TIMEOUT_MS });
    } catch (err) {
      await client.close().catch(() => undefined);
      throw err;
    }
    return client;
  }

  private async disconnect(id: string): Promise<void> {
    const conn = this.connections.get(id);
    this.connections.delete(id);
    await conn?.client.close().catch(() => undefined);
  }

  private async agentNames(id: string): Promise<string[]> {
    const agents = await this.prisma.assistantAgent.findMany({
      where: { mcpServerIds: { has: id } },
      select: { name: true },
      orderBy: { name: 'asc' },
    });
    return agents.map((a) => a.name);
  }

  /** The agent-editor view: only the tools callers get (approved definitions). */
  private async view(row: TargetRow): Promise<McpServerView> {
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      enabled: row.enabled,
      url: row.url,
      authType: row.authType as McpAuthType,
      authHeader: row.authHeader,
      credentialSet: await this.settings.hasSecret(secretKey(row.id)),
      tools: servedTools(row.toolRows),
      toolsRefreshedAt: row.toolsRefreshedAt?.toISOString() ?? null,
      lastError: row.lastError,
      agents: await this.agentNames(row.id),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  /** When the current run of failed checks began (null if the last check passed). */
  async outageStart(targetId: string): Promise<Date | null> {
    const lastOk = await this.prisma.gatewayHealthSample.findFirst({ where: { targetId, ok: true }, orderBy: { at: 'desc' }, select: { at: true } });
    const firstFail = await this.prisma.gatewayHealthSample.findFirst({
      where: { targetId, ok: false, ...(lastOk ? { at: { gt: lastOk.at } } : {}) },
      orderBy: { at: 'asc' },
      select: { at: true },
    });
    return firstFail?.at ?? null;
  }

  private async targetView(row: TargetRow): Promise<GatewayTargetView> {
    const samples = await this.prisma.gatewayHealthSample.findMany({
      where: { targetId: row.id },
      orderBy: { at: 'desc' },
      take: SAMPLES_SHOWN,
    });
    const day = await this.prisma.gatewayHealthSample.findMany({
      where: { targetId: row.id, at: { gte: new Date(Date.now() - 24 * 3_600_000) } },
      select: { at: true, ok: true },
    });
    const { uptime24h, hourly } = healthDay(day, new Date());
    const tools = [...row.toolRows].sort(byReviewThenName).map(toolView);
    return {
      id: row.id,
      kind: row.kind === 'container' ? 'container' : 'http',
      name: row.name,
      description: row.description,
      enabled: row.enabled,
      url: row.url,
      authType: row.authType as McpAuthType,
      authHeader: row.authHeader,
      credentialSet: await this.settings.hasSecret(secretKey(row.id)),
      tools,
      reviewCount: tools.filter((t) => needsReview(t.status)).length,
      servedCount: tools.filter((t) => isServed(t.status)).length,
      flaggedCount: tools.filter((t) => t.status !== 'removed' && (t.flag === 'medium' || t.flag === 'high' || t.servedFindings.some((f) => f.severity !== 'low'))).length,
      toolsRefreshedAt: row.toolsRefreshedAt?.toISOString() ?? null,
      lastError: row.lastError,
      health: {
        status: row.healthStatus as GatewayHealthStatus,
        lastCheckedAt: row.lastCheckedAt?.toISOString() ?? null,
        latencyMs: row.latencyMs,
        consecutiveFailures: row.consecutiveFailures,
        downSince: row.healthStatus === 'up' || row.healthStatus === 'unknown' ? null : (await this.outageStart(row.id))?.toISOString() ?? null,
      },
      oauth: await this.oauthView(row),
      container: await this.containerView(row),
      healthIntervalSec: row.healthIntervalSec,
      uptime24h,
      hourly,
      samples: samples.map((x) => ({ at: x.at.toISOString(), ok: x.ok, latencyMs: x.latencyMs, toolCount: x.toolCount, error: x.error })),
      agents: await this.agentNames(row.id),
      endpoints: await this.endpointsUsing(row.id),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private async endpointsUsing(targetId: string) {
    const rows = await this.prisma.gatewayEndpointTarget.findMany({
      where: { targetId },
      select: { enabled: true, endpoint: { select: { id: true, slug: true, name: true, enabled: true } } },
    });
    const seen = new Map<string, { id: string; slug: string; name: string; enabled: boolean }>();
    for (const r of rows) seen.set(r.endpoint.id, { ...r.endpoint, enabled: r.endpoint.enabled && r.enabled });
    return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
  }
}

function secretKey(id: string): string {
  return `mcp.${id}.credential`;
}

function slug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'server';
}

/** Read a stored definition defensively (JSON from the database). */
export function asDef(json: unknown, name: string): GatewayToolDef {
  const d = (json && typeof json === 'object' ? json : {}) as Partial<GatewayToolDef>;
  return {
    name: typeof d.name === 'string' ? d.name : name,
    description: typeof d.description === 'string' ? d.description : '',
    inputSchema: d.inputSchema && typeof d.inputSchema === 'object' ? d.inputSchema : { type: 'object', properties: {} },
    destructive: d.destructive === true,
    readOnly: d.readOnly === true,
  };
}

/** The tools callers get: approved ones (and changed ones, still on their approved definition). */
export function servedTools(rows: GatewayTargetTool[]): McpToolInfo[] {
  return rows
    .filter((r) => isServed(r.status as GatewayToolStatus) && r.approvedDef)
    .map((r) => asDef(r.approvedDef, r.name))
    .sort((a, b) => a.name.localeCompare(b.name));
}

const REVIEW_ORDER: Record<GatewayToolStatus, number> = { changed: 0, pending: 1, approved: 2, blocked: 3, removed: 4 };

function byReviewThenName(a: GatewayTargetTool, b: GatewayTargetTool): number {
  return (REVIEW_ORDER[a.status as GatewayToolStatus] ?? 9) - (REVIEW_ORDER[b.status as GatewayToolStatus] ?? 9) || a.name.localeCompare(b.name);
}

function toolView(r: GatewayTargetTool): GatewayTargetToolView {
  const current = asDef(r.currentDef, r.name);
  const approved = r.approvedDef ? asDef(r.approvedDef, r.name) : null;
  const scan = readDefFindings(r.defFindings);
  return {
    id: r.id,
    name: r.name,
    status: r.status as GatewayToolStatus,
    current,
    approved,
    escalates: r.status === 'changed' && escalates(approved, current),
    findings: scan?.current ?? [],
    servedFindings: !isServed(r.status as GatewayToolStatus) ? [] : r.approvedHash === r.defHash ? (scan?.current ?? []) : (scan?.approved ?? []),
    flag: topSeverity(scan?.current ?? []),
    approvedAt: r.approvedAt?.toISOString() ?? null,
    approvedBy: r.approvedBy,
    firstSeenAt: r.firstSeenAt.toISOString(),
    lastSeenAt: r.lastSeenAt.toISOString(),
  };
}

/** Flatten an MCP tool result into text for the model (structured content wins). */
function resultText(result: Awaited<ReturnType<Client['callTool']>>): string {
  let text: string;
  if (result.structuredContent) {
    text = JSON.stringify(result.structuredContent);
  } else {
    const parts = Array.isArray(result.content) ? (result.content as { type: string; text?: string }[]) : [];
    text = parts.map((p) => (p.type === 'text' ? (p.text ?? '') : `[${p.type} content omitted]`)).join('\n');
  }
  return text.length > MAX_RESULT ? `${text.slice(0, MAX_RESULT)}… [truncated]` : text;
}

/** Network/session failures worth one reconnect (not a tool's own error). */
function isTransportError(err: unknown): boolean {
  const msg = errorText(err).toLowerCase();
  return /fetch failed|econnreset|econnrefused|socket|session|not connected|404|connection closed/.test(msg);
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 500);
}

/** Validate and normalize an input; on a create, name and URL are required. */
function clean(input: Partial<McpServerInput>, creating: boolean, prevOAuth: { clientId: string | null; scopes: string | null } = { clientId: null, scopes: null }) {
  const out: Partial<Pick<McpServer, 'name' | 'description' | 'enabled' | 'url' | 'authType' | 'authHeader' | 'healthIntervalSec'>> & { oauthConfig?: Prisma.InputJsonValue } = {};
  if (input.oauthClientId !== undefined || input.oauthScopes !== undefined) {
    const clientId = input.oauthClientId !== undefined ? String(input.oauthClientId ?? '').trim() || null : prevOAuth.clientId;
    const scopes = input.oauthScopes !== undefined ? String(input.oauthScopes ?? '').trim().replace(/\s+/g, ' ') || null : prevOAuth.scopes;
    if (clientId && clientId.length > 500) throw new BadRequestException('The OAuth client id is too long.');
    if (scopes && scopes.length > 1000) throw new BadRequestException('The OAuth scopes are too long.');
    out.oauthConfig = { ...(clientId ? { clientId } : {}), ...(scopes ? { scopes } : {}) };
  }
  if (input.healthIntervalSec !== undefined) {
    const n = Number(input.healthIntervalSec);
    if (!Number.isInteger(n) || (n !== 0 && (n < 30 || n > 86_400))) {
      throw new BadRequestException('Check every must be off (0) or between 30 seconds and a day.');
    }
    out.healthIntervalSec = n;
  }
  if (input.name !== undefined || creating) {
    const name = String(input.name ?? '').trim();
    if (!name) throw new BadRequestException('A name is required.');
    if (name.length > 80) throw new BadRequestException('The name is too long (80 characters max).');
    out.name = name;
  }
  if (input.description !== undefined) out.description = input.description ? String(input.description).slice(0, 500) : null;
  if (input.enabled !== undefined) out.enabled = input.enabled === true;
  if (input.url !== undefined || creating) {
    const url = String(input.url ?? '').trim();
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new BadRequestException('Enter the server URL, e.g. https://mcp.example.com/mcp.');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new BadRequestException('The URL must start with http:// or https://.');
    }
    out.url = url;
  }
  if (input.authType !== undefined) {
    if (!AUTH_TYPES.includes(input.authType)) throw new BadRequestException(`Unknown auth type "${input.authType}".`);
    out.authType = input.authType;
  }
  if (input.authHeader !== undefined) {
    const h = input.authHeader ? String(input.authHeader).trim() : '';
    if (h && !/^[A-Za-z0-9-]+$/.test(h)) throw new BadRequestException('The header name may only contain letters, digits and dashes.');
    out.authHeader = h || null;
  }
  if ((out.authType ?? input.authType) === 'header' && creating && !out.authHeader) {
    throw new BadRequestException('Enter the header name for header authentication.');
  }
  return out;
}

/** Raised by the circuit breaker: the target is down, so the call was not attempted. */
export class TargetUnavailableError extends Error {}

/** Uptime and the per-hour strip for the last 24 hours (24 entries, oldest first). */
export function healthDay(samples: { at: Date; ok: boolean }[], now: Date): { uptime24h: number | null; hourly: { hour: string; ok: number; failed: number }[] } {
  const top = new Date(now);
  top.setMinutes(0, 0, 0);
  const start = top.getTime() - 23 * 3_600_000;
  const hourly = Array.from({ length: 24 }, (_, i) => ({ hour: new Date(start + i * 3_600_000).toISOString(), ok: 0, failed: 0 }));
  let ok = 0;
  for (const x of samples) {
    if (x.ok) ok++;
    const i = Math.floor((x.at.getTime() - start) / 3_600_000);
    if (i < 0 || i > 23) continue;
    if (x.ok) hourly[i].ok++;
    else hourly[i].failed++;
  }
  return { uptime24h: samples.length ? ok / samples.length : null, hourly };
}

/**
 * The scope to ask for when none is entered on the target: what the server lists for itself,
 * plus `offline_access` when its sign-in server offers that. Some servers only issue a refresh
 * token (the thing that lets Cerebro renew the sign-in on its own) when it is asked for.
 * Undefined leaves the choice to the SDK, as before.
 */
async function signInScope(serverUrl: string): Promise<string | undefined> {
  try {
    const prm = await discoverOAuthProtectedResourceMetadata(serverUrl).catch(() => undefined);
    const asUrl = prm?.authorization_servers?.[0] ?? new URL('/', serverUrl).toString();
    const meta = await discoverAuthorizationServerMetadata(asUrl);
    if (!meta?.scopes_supported?.includes('offline_access')) return undefined;
    const own = prm?.scopes_supported ?? [];
    if (own.includes('offline_access')) return undefined;
    return [...own, 'offline_access'].join(' ');
  } catch {
    return undefined;
  }
}

function isOAuth(t: string): boolean {
  return t === 'oauth_client' || t === 'oauth_user';
}

function oauthKey(id: string): string {
  return `mcp.${id}.oauth`;
}

function oauthCfg(row: Pick<McpServer, 'oauthConfig'>): { clientId: string | null; scopes: string | null } {
  const c = (row.oauthConfig ?? {}) as { clientId?: unknown; scopes?: unknown };
  return { clientId: typeof c.clientId === 'string' && c.clientId ? c.clientId : null, scopes: typeof c.scopes === 'string' && c.scopes ? c.scopes : null };
}

/** URL of a container target whose bridge has no port yet (never connected to). */
export const CONTAINER_PENDING_URL = 'http://container.invalid/mcp';

/** What Cerebro stores for a container target (McpServer.containerSpec). */
export interface StoredContainerSpec {
  dockerInstanceId: string;
  project: string;
  runtime: GatewayContainerRuntime;
  image: string;
  command: string;
  env: Record<string, string>;
  secretEnv: string[];
  memoryMb: number;
  host: string | null;
  hostPort: number | null;
  state: GatewayContainerState;
  phase: string | null;
  error: string | null;
  deployedAt: string | null;
}

export function containerSpec(row: Partial<Pick<McpServer, 'kind' | 'containerSpec'>>): StoredContainerSpec | null {
  if (row.kind !== 'container' || !row.containerSpec || typeof row.containerSpec !== 'object') return null;
  return row.containerSpec as unknown as StoredContainerSpec;
}
