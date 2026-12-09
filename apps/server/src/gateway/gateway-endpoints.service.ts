import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import type { GatewayCall, GatewayEndpoint, GatewayEndpointTarget, GatewayEndpointTool, McpServer } from '@prisma/client';
import type {
  GatewayBindingInput,
  GatewayBindingView,
  GatewayCallDecision,
  GatewayCallPage,
  GatewayEndpointStats,
  GatewayFindingView,
  GatewayHistory,
  GatewayHistoryRange,
  GatewaySettings,
  GatewayCallView,
  GatewayEndpointInput,
  GatewayEndpointView,
  GatewayHealthStatus,
  GatewayNaming,
  GatewayResolvedTool,
  GatewayToolSettingInput,
  SessionUser,
} from '@cerebro/shared';
import { z } from 'zod';
import { PrismaService } from '../prisma/prisma.service';
import { toParameterSchema } from '../assistant/zod-to-schema';
import { ToolCatalogService, type CatalogTool } from '../tools/tool-catalog.service';
import { servedTools } from '../assistant/mcp-servers.service';
import { GATEWAY_DEFAULT_CALL_RETENTION_DAYS, type McpToolInfo } from '@cerebro/shared';
import { SettingsService } from '../settings/settings.service';
import { resolveTools, sanitizeToolName, type CandidateTool, type ResolveBinding } from './tool-resolution';
import { GatewayRedactor, parsePii } from './guard/gateway-redactor.service';
import { GatewayGuardService, type FindingRow } from './guard/gateway-guard.service';
import { cleanExceptions, cleanPolicy, validPolicy } from './guard/guard-actions';

const SLUG = /^[a-z0-9][a-z0-9-]{1,39}$/;
const ALIAS = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,23}$/;
const SETTINGS_KEY = 'gateway.settings';

type BindingRow = GatewayEndpointTarget & { target: McpServer | null };
type EndpointRow = GatewayEndpoint & { bindings: BindingRow[] };
type BindingWithTools = GatewayEndpointTarget & { target: (McpServer & { toolRows: Prisma.GatewayTargetToolGetPayload<object>[] }) | null };

/** A tool the runtime can call, keyed by its exposed name. */
export interface RuntimeTool {
  resolved: GatewayResolvedTool;
  binding: GatewayEndpointTarget;
  /** JSON Schema shown to callers (with `confirm` added when the gate applies). */
  inputSchema: Record<string, unknown>;
  /** Cerebro tools: the catalog entry (zod shape, run, redactKeys). */
  cerebro?: CatalogTool;
  /** HTTP tools: the pinned upstream definition. */
  upstream?: McpToolInfo;
}

export interface ResolvedEndpoint {
  endpoint: GatewayEndpoint;
  tools: GatewayResolvedTool[];
  runtime: Map<string, RuntimeTool>;
}

/**
 * Gateway endpoints: virtual MCP servers at /gw/<slug>/mcp, each a set of bound targets with
 * per-tool exposure (docs/mcp-gateway.md). Also owns the call log (query + nightly cleanup after the configured number of days).
 */
@Injectable()
export class GatewayEndpointsService {
  private readonly logger = new Logger(GatewayEndpointsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly catalog: ToolCatalogService,
    private readonly settingsStore: SettingsService,
    private readonly redactor: GatewayRedactor,
    private readonly guard: GatewayGuardService,
  ) {}

  // ── gateway-wide settings ──────────────────────────────────────

  async getSettings(): Promise<GatewaySettings> {
    const raw = (await this.settingsStore.get<Partial<GatewaySettings>>(SETTINGS_KEY)) ?? {};
    const days = Number(raw.callRetentionDays);
    return {
      callRetentionDays: Number.isInteger(days) && days >= 1 && days <= 730 ? days : GATEWAY_DEFAULT_CALL_RETENTION_DAYS,
      redactPii: parsePii(raw.redactPii),
      guardPolicy: cleanPolicy(raw.guardPolicy),
      guardExceptions: cleanExceptions(raw.guardExceptions),
    };
  }

  async setSettings(input: Partial<GatewaySettings>): Promise<GatewaySettings> {
    const cur = await this.getSettings();
    if (input.callRetentionDays !== undefined) {
      const n = Number(input.callRetentionDays);
      if (!Number.isInteger(n) || n < 1 || n > 730) throw new BadRequestException('Keep calls for 1 to 730 days.');
      cur.callRetentionDays = n;
    }
    if (input.redactPii !== undefined) {
      if (!input.redactPii || typeof input.redactPii !== 'object') throw new BadRequestException('redactPii must be an object of switches.');
      cur.redactPii = parsePii({ ...cur.redactPii, ...input.redactPii });
    }
    if (input.guardPolicy !== undefined) {
      const merged = { ...cur.guardPolicy, ...(input.guardPolicy ?? {}) };
      if (!validPolicy(merged)) throw new BadRequestException('Each scanning category takes off, log, warn or block (secrets and links also redact).');
      cur.guardPolicy = cleanPolicy(merged);
    }
    if (input.guardExceptions !== undefined) cur.guardExceptions = cleanExceptions(input.guardExceptions);
    await this.settingsStore.set(SETTINGS_KEY, cur);
    this.redactor.invalidate();
    this.guard.invalidate();
    return cur;
  }

  // ── endpoints ──────────────────────────────────────────────────

  async list(): Promise<GatewayEndpointView[]> {
    const rows = await this.prisma.gatewayEndpoint.findMany({
      include: { bindings: { include: { target: true } } },
      orderBy: [{ builtIn: 'desc' }, { name: 'asc' }],
    });
    const stats = await this.stats();
    return rows.map((r) => this.view(r, stats.get(r.id)));
  }

  async get(id: string): Promise<GatewayEndpointView> {
    const row = await this.row(id);
    const stats = await this.stats(id);
    return this.view(row, stats.get(id));
  }

  async findBySlug(slug: string): Promise<GatewayEndpoint | null> {
    return this.prisma.gatewayEndpoint.findUnique({ where: { slug } });
  }

  /** The built-in endpoint (`cerebro`), which `/mcp` is also an address of. */
  async findBuiltIn(): Promise<GatewayEndpoint | null> {
    return this.prisma.gatewayEndpoint.findFirst({ where: { builtIn: true }, orderBy: { createdAt: 'asc' } });
  }

  async create(input: GatewayEndpointInput): Promise<GatewayEndpointView> {
    const data = cleanEndpoint(input, true);
    try {
      const row = await this.prisma.gatewayEndpoint.create({ data: data as Prisma.GatewayEndpointCreateInput });
      return this.get(row.id);
    } catch (err) {
      throw uniqueAsConflict(err, `An endpoint with the slug "${data.slug}" already exists.`);
    }
  }

  async update(id: string, input: Partial<GatewayEndpointInput>): Promise<GatewayEndpointView> {
    const row = await this.row(id);
    const data = cleanEndpoint(input, false);
    if (row.builtIn && data.slug && data.slug !== row.slug) throw new BadRequestException('The built-in endpoint keeps its slug.');
    try {
      await this.prisma.gatewayEndpoint.update({ where: { id }, data });
    } catch (err) {
      throw uniqueAsConflict(err, `An endpoint with the slug "${data.slug}" already exists.`);
    }
    return this.get(id);
  }

  async remove(id: string): Promise<GatewayEndpoint> {
    const row = await this.row(id);
    if (row.builtIn) throw new BadRequestException('The built-in endpoint can be turned off but not deleted.');
    await this.prisma.gatewayEndpoint.delete({ where: { id } });
    return row;
  }

  // ── bindings ───────────────────────────────────────────────────

  async addBinding(endpointId: string, input: GatewayBindingInput): Promise<GatewayEndpointView> {
    const ep = await this.row(endpointId);
    const kind = input.kind === 'cerebro' ? 'cerebro' : 'http';
    let alias = input.alias?.trim();
    if (kind === 'cerebro') {
      if (ep.bindings.some((b) => b.kind === 'cerebro')) throw new ConflictException("Cerebro's tools are already on this endpoint.");
      alias ||= 'cerebro';
    } else {
      if (!input.targetId) throw new BadRequestException('Pick a target.');
      const target = await this.prisma.mcpServer.findUnique({ where: { id: input.targetId } });
      if (!target) throw new NotFoundException('Target not found');
      if (ep.bindings.some((b) => b.targetId === target.id)) throw new ConflictException(`"${target.name}" is already on this endpoint.`);
      alias ||= defaultAlias(target.name);
    }
    if (!ALIAS.test(alias)) throw new BadRequestException('The prefix is 1–24 letters, digits, "-" or "_".');
    const order = input.order ?? (ep.bindings.reduce((m, b) => Math.max(m, b.order), -1) + 1);
    try {
      await this.prisma.gatewayEndpointTarget.create({
        data: {
          endpointId,
          kind,
          targetId: kind === 'http' ? input.targetId! : null,
          alias,
          mode: input.mode === 'selected' ? 'selected' : 'all',
          enabled: input.enabled ?? true,
          order,
        },
      });
    } catch (err) {
      throw uniqueAsConflict(err, `The prefix "${alias}" is already used on this endpoint.`);
    }
    return this.get(endpointId);
  }

  async updateBinding(endpointId: string, bindingId: string, input: Partial<GatewayBindingInput>): Promise<GatewayEndpointView> {
    await this.binding(endpointId, bindingId);
    const data: Prisma.GatewayEndpointTargetUpdateInput = {};
    if (input.alias !== undefined) {
      const alias = input.alias.trim();
      if (!ALIAS.test(alias)) throw new BadRequestException('The prefix is 1–24 letters, digits, "-" or "_".');
      data.alias = alias;
    }
    if (input.mode !== undefined) data.mode = input.mode === 'selected' ? 'selected' : 'all';
    if (input.enabled !== undefined) data.enabled = !!input.enabled;
    if (input.order !== undefined) data.order = Math.trunc(Number(input.order)) || 0;
    try {
      await this.prisma.gatewayEndpointTarget.update({ where: { id: bindingId }, data });
    } catch (err) {
      throw uniqueAsConflict(err, `The prefix "${String(input.alias)}" is already used on this endpoint.`);
    }
    return this.get(endpointId);
  }

  async removeBinding(endpointId: string, bindingId: string): Promise<GatewayEndpointTarget> {
    const b = await this.binding(endpointId, bindingId);
    await this.prisma.gatewayEndpointTarget.delete({ where: { id: bindingId } });
    return b;
  }

  // ── per-tool settings ──────────────────────────────────────────

  /** Upsert per-tool settings. A setting equal to the defaults is deleted. */
  async setToolSettings(endpointId: string, inputs: GatewayToolSettingInput[]): Promise<void> {
    if (!Array.isArray(inputs) || inputs.length === 0) return;
    const ep = await this.row(endpointId);
    const bindingIds = new Set(ep.bindings.map((b) => b.id));
    const existing = await this.prisma.gatewayEndpointTool.findMany({ where: { endpointId } });
    const byKey = new Map(existing.map((t) => [`${t.bindingId}\u0000${t.toolName}`, t]));

    await this.prisma.$transaction(async (tx) => {
      for (const input of inputs) {
        if (!bindingIds.has(input.bindingId)) throw new BadRequestException('That target is not on this endpoint.');
        const toolName = String(input.toolName ?? '').trim();
        if (!toolName) throw new BadRequestException('Tool name is required.');
        const prev = byKey.get(`${input.bindingId}\u0000${toolName}`);
        const next = {
          exposed: input.exposed ?? prev?.exposed ?? true,
          nameOverride: input.nameOverride !== undefined ? cleanOverride(input.nameOverride, 64) : (prev?.nameOverride ?? null),
          descriptionOverride:
            input.descriptionOverride !== undefined ? cleanOverride(input.descriptionOverride, 2000) : (prev?.descriptionOverride ?? null),
          requireConfirm: input.requireConfirm ?? prev?.requireConfirm ?? false,
        };
        if (next.nameOverride && sanitizeToolName(next.nameOverride) !== next.nameOverride) {
          throw new BadRequestException('A tool name may use letters, digits, "-" and "_" only (64 at most).');
        }
        const isDefault = next.exposed && !next.nameOverride && !next.descriptionOverride && !next.requireConfirm;
        const binding = ep.bindings.find((b) => b.id === input.bindingId)!;
        // In 'selected' mode an exposed row is what selects the tool, so keep it.
        if (isDefault && binding.mode !== 'selected') {
          if (prev) await tx.gatewayEndpointTool.delete({ where: { id: prev.id } });
          continue;
        }
        await tx.gatewayEndpointTool.upsert({
          where: { bindingId_toolName: { bindingId: input.bindingId, toolName } },
          create: { endpointId, bindingId: input.bindingId, toolName, ...next },
          update: next,
        });
      }
    });
  }

  // ── resolution ─────────────────────────────────────────────────

  /**
   * Every tool on the endpoint as `user` would see it, with hidden ones marked. Cerebro tools
   * come from the catalog filtered to the caller's permissions; upstream tools are the
   * approved definitions (a changed tool keeps serving its approved one).
   */
  async resolve(endpointOrId: GatewayEndpoint | string, user: SessionUser): Promise<ResolvedEndpoint> {
    const endpoint = typeof endpointOrId === 'string' ? await this.rowPlain(endpointOrId) : endpointOrId;
    const bindings: BindingWithTools[] = await this.prisma.gatewayEndpointTarget.findMany({
      where: { endpointId: endpoint.id },
      include: { target: { include: { toolRows: true } } },
    });
    const settings: GatewayEndpointTool[] = await this.prisma.gatewayEndpointTool.findMany({ where: { endpointId: endpoint.id } });

    const cerebroTools = bindings.some((b) => b.kind === 'cerebro') ? this.catalog.build(user) : [];
    const cerebroByName = new Map(cerebroTools.map((t) => [t.name, t]));
    const upstreamByBinding = new Map<string, Map<string, McpToolInfo>>();

    const groups = bindings.map((b) => {
      const binding: ResolveBinding = {
        id: b.id,
        kind: b.kind === 'cerebro' ? 'cerebro' : 'http',
        alias: b.alias,
        mode: b.mode === 'selected' ? 'selected' : 'all',
        enabled: b.enabled,
        order: b.order,
        targetEnabled: b.kind === 'cerebro' ? true : !!b.target?.enabled,
      };
      let tools: CandidateTool[];
      if (b.kind === 'cerebro') {
        tools = cerebroTools.map((t) => ({
          name: t.name,
          description: t.description,
          readOnly: t.kind === 'read',
          destructive: !!t.destructive,
          nativeConfirm: t.kind === 'action' && t.confirm !== false,
        }));
      } else {
        const served = b.target ? servedTools(b.target.toolRows) : [];
        upstreamByBinding.set(b.id, new Map(served.map((t) => [t.name, t])));
        tools = served.map((t) => ({ name: t.name, description: t.description, readOnly: t.readOnly, destructive: t.destructive }));
      }
      return { binding, tools };
    });

    const resolved = resolveTools({ naming: endpoint.naming as GatewayNaming, confirmWrites: endpoint.confirmWrites }, groups, settings);
    const runtime = new Map<string, RuntimeTool>();
    const bindingById = new Map(bindings.map((b) => [b.id, b]));
    for (const r of resolved) {
      if (!r.exposed) continue;
      const binding = bindingById.get(r.bindingId)!;
      if (binding.kind === 'cerebro') {
        const cerebro = cerebroByName.get(r.toolName)!;
        runtime.set(r.exposedName, { resolved: r, binding, cerebro, inputSchema: withConfirm(cerebroSchema(cerebro), r.confirm) });
      } else {
        const upstream = upstreamByBinding.get(r.bindingId)!.get(r.toolName)!;
        runtime.set(r.exposedName, { resolved: r, binding, upstream, inputSchema: withConfirm(upstream.inputSchema, r.confirm) });
      }
    }
    return { endpoint, tools: resolved, runtime };
  }

  // ── call log ───────────────────────────────────────────────────

  /**
   * Writes one call-log row, scrubbed first: secrets (and the personal data switched on) are
   * removed from the argument preview and the message. If scrubbing fails, neither is kept.
   */
  async logCall(data: Prisma.GatewayCallUncheckedCreateInput, findings: FindingRow[] = []): Promise<void> {
    let row: Prisma.GatewayCallUncheckedCreateInput;
    try {
      const s = await this.redactor.scrubber();
      row = {
        ...data,
        argsPreview: data.argsPreview === undefined || data.argsPreview === null ? data.argsPreview : (s.deep(data.argsPreview) as Prisma.InputJsonValue),
        errorText: s.text(data.errorText),
        redactions: s.count,
        redactVersion: s.version,
      };
    } catch (err) {
      this.logger.warn(`call log scrub failed, storing without arguments or message: ${String(err)}`);
      row = { ...data, argsPreview: undefined, errorText: data.errorText ? '[not stored: redaction failed]' : null, redactVersion: 0 };
    }
    try {
      const call = await this.prisma.gatewayCall.create({ data: row, select: { id: true } });
      if (findings.length) {
        await this.prisma.gatewayFinding.createMany({
          data: findings.map((f) => ({ ...f, callId: call.id, endpointId: row.endpointId, endpointSlug: row.endpointSlug })),
        });
      }
    } catch (err) {
      this.logger.warn(`call log write failed: ${String(err)}`);
    }
  }

  /** Result-scanning findings, newest first (gateway calls and Computer agents). */
  async findings(q: { callId?: string; endpointId?: string; targetId?: string; category?: string; severity?: string; via?: string; before?: string; limit?: number }): Promise<GatewayFindingView[]> {
    const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 500);
    const where: Prisma.GatewayFindingWhereInput = {};
    if (q.callId) where.callId = q.callId;
    if (q.endpointId) where.endpointId = q.endpointId;
    if (q.targetId) where.targetId = q.targetId;
    if (q.category) where.category = q.category;
    if (q.severity === 'high') where.severity = 'high';
    if (q.severity === 'medium') where.severity = { in: ['medium', 'high'] };
    if (q.via === 'endpoint' || q.via === 'agent') where.via = q.via;
    if (q.before) {
      const d = new Date(q.before);
      if (!Number.isNaN(d.getTime())) where.at = { lt: d };
    }
    const rows = await this.prisma.gatewayFinding.findMany({ where, orderBy: { at: 'desc' }, take: limit });
    const targetIds = [...new Set(rows.map((r) => r.targetId).filter((x): x is string => !!x))];
    const names = new Map(
      (targetIds.length ? await this.prisma.mcpServer.findMany({ where: { id: { in: targetIds } }, select: { id: true, name: true } }) : []).map((t) => [t.id, t.name]),
    );
    return rows.map((r) => ({
      id: r.id,
      at: r.at.toISOString(),
      callId: r.callId,
      via: r.via === 'agent' ? 'agent' : 'endpoint',
      endpointId: r.endpointId,
      endpointSlug: r.endpointSlug,
      targetId: r.targetId,
      targetName: r.targetId ? names.get(r.targetId) ?? null : null,
      toolName: r.toolName,
      source: r.source,
      category: r.category as GatewayFindingView['category'],
      ruleId: r.ruleId,
      severity: r.severity as GatewayFindingView['severity'],
      action: r.action,
      excerpt: r.excerpt,
      count: r.count,
    }));
  }

  async calls(q: {
    endpointId?: string;
    targetId?: string;
    decision?: string;
    tool?: string;
    /** Caller: matches the email, or the token / client id, exactly or in part. */
    caller?: string;
    /** Exact exposed tool name (history's Tools list). */
    toolExact?: string;
    /** `<principalType>:<principalId>[:<userId>]` from the history's Callers list. */
    callerKey?: string;
    /** Free text: tool, caller email, client id or error. */
    q?: string;
    /** Only tools/call (leave out tools/list and the like). */
    toolsOnly?: boolean;
    /** Only calls whose result scanning found something. */
    findings?: boolean;
    before?: string;
    /** Only calls at or after this time. */
    since?: string;
    limit?: number;
  }): Promise<GatewayCallPage> {
    const limit = Math.min(Math.max(Number(q.limit) || 100, 1), 500);
    const where: Prisma.GatewayCallWhereInput = {};
    if (q.endpointId) where.endpointId = q.endpointId;
    if (q.targetId) where.targetId = q.targetId;
    if (q.decision === 'allowed' || q.decision === 'denied' || q.decision === 'error') where.decision = q.decision;
    if (q.decision === 'problems') where.decision = { in: ['denied', 'error'] };
    if (q.tool) where.toolName = { contains: q.tool, mode: 'insensitive' };
    if (q.caller?.trim()) {
      const c = q.caller.trim();
      where.OR = [
        { userEmail: { contains: c, mode: 'insensitive' } },
        { principalId: c },
        { clientId: { contains: c, mode: 'insensitive' } },
      ];
    }
    const and: Prisma.GatewayCallWhereInput[] = [];
    if (q.toolExact) where.toolName = q.toolExact;
    if (q.toolsOnly) where.method = 'tools/call';
    if (q.findings) where.findingCount = { gt: 0 };
    if (q.callerKey) and.push(callerWhere(q.callerKey));
    if (q.q?.trim()) {
      const t = q.q.trim();
      and.push({ OR: [
        { toolName: { contains: t, mode: 'insensitive' } },
        { userEmail: { contains: t, mode: 'insensitive' } },
        { clientId: { contains: t, mode: 'insensitive' } },
        { errorText: { contains: t, mode: 'insensitive' } },
      ] });
    }
    if (and.length) where.AND = and;
    const at: Prisma.DateTimeFilter = {};
    if (q.before) {
      const d = new Date(q.before);
      if (!Number.isNaN(d.getTime())) at.lt = d;
    }
    if (q.since) {
      const d = new Date(q.since);
      if (!Number.isNaN(d.getTime())) at.gte = d;
    }
    if (at.lt || at.gte) where.at = at;
    const rows = await this.prisma.gatewayCall.findMany({ where, orderBy: { at: 'desc' }, take: limit + 1 });
    const more = rows.length > limit;
    const items = rows.slice(0, limit).map(callView);
    return { items, nextBefore: more ? items[items.length - 1].at : null };
  }

  /**
   * Tool calls on one endpoint over a range: per hour (24h) or per day in `tz`, totals, the
   * most-called tools and the callers. `tool` / `callerKey` narrow everything but their own list.
   */
  async history(endpointId: string, q: { range?: string; tz?: string; tool?: string; callerKey?: string; decision?: string }): Promise<GatewayHistory> {
    await this.rowPlain(endpointId);
    const range: GatewayHistoryRange = (['24h', '7d', '30d', '90d', 'all'] as const).find((r) => r === q.range) ?? '30d';
    const { callRetentionDays } = await this.getSettings();
    const tz = validTz(q.tz) ? q.tz! : 'UTC';
    const bucket: 'hour' | 'day' = range === '24h' ? 'hour' : 'day';
    const now = new Date();
    const days = range === '7d' ? 7 : range === '30d' ? 30 : range === '90d' ? 90 : range === 'all' ? callRetentionDays : 1;
    const from = new Date(now.getTime() - days * 86_400_000);

    const base: Prisma.GatewayCallWhereInput = { endpointId, method: 'tools/call', at: { gte: from } };
    if (q.decision === 'allowed' || q.decision === 'denied' || q.decision === 'error') base.decision = q.decision;
    const byTool: Prisma.GatewayCallWhereInput = q.tool ? { toolName: q.tool } : {};
    const byCaller: Prisma.GatewayCallWhereInput = q.callerKey ? callerWhere(q.callerKey) : {};
    const all: Prisma.GatewayCallWhereInput = { AND: [base, byTool, byCaller] };

    // "at" is a UTC timestamp without zone. Hours: truncate in UTC. Days: local midnight in tz.
    const bucketExpr = bucket === 'hour'
      ? Prisma.sql`(date_trunc('hour', "at") AT TIME ZONE 'UTC')`
      : Prisma.sql`(date_trunc('day', ("at" AT TIME ZONE 'UTC') AT TIME ZONE ${tz}) AT TIME ZONE ${tz})`;
    const conds: Prisma.Sql[] = [Prisma.sql`"endpointId" = ${endpointId}`, Prisma.sql`"method" = 'tools/call'`, Prisma.sql`"at" >= ${from}`];
    if (base.decision) conds.push(Prisma.sql`"decision" = ${base.decision as string}`);
    if (q.tool) conds.push(Prisma.sql`"toolName" = ${q.tool}`);
    if (q.callerKey) {
      const [type, id, user] = splitCallerKey(q.callerKey);
      conds.push(Prisma.sql`"principalType" = ${type}`);
      conds.push(id === null ? Prisma.sql`"principalId" IS NULL` : Prisma.sql`"principalId" = ${id}`);
      if (user) conds.push(Prisma.sql`"userId" = ${user}`);
    }
    const [series, byDecision, latencies, toolGroups, toolReasons, callerGroups] = await Promise.all([
      this.prisma.$queryRaw<{ b: Date; decision: string; n: bigint }[]>(Prisma.sql`
        SELECT ${bucketExpr} AS b, "decision", count(*) AS n
        FROM "GatewayCall" WHERE ${Prisma.join(conds, ' AND ')} GROUP BY 1, 2`),
      this.prisma.gatewayCall.groupBy({ by: ['decision'], where: all, _count: { _all: true } }),
      this.prisma.gatewayCall.findMany({ where: { AND: [all, { decision: 'allowed', latencyMs: { not: null } }] }, select: { latencyMs: true }, orderBy: { latencyMs: 'asc' }, take: 20000 }),
      this.prisma.gatewayCall.groupBy({ by: ['toolName', 'decision'], where: { AND: [base, byCaller] }, _count: { _all: true } }),
      this.prisma.gatewayCall.groupBy({ by: ['toolName', 'denyReason', 'errorText'], where: { AND: [base, byCaller, { decision: { not: 'allowed' } }] }, _count: { _all: true } }),
      this.prisma.gatewayCall.groupBy({ by: ['principalType', 'principalId', 'userId', 'userEmail', 'clientId'], where: { AND: [base, byTool] }, _count: { _all: true } }),
    ]);

    // Every bucket in the range, zeros included.
    const counts = new Map<number, { ok: number; refused: number; failed: number }>();
    for (const r of series) {
      const k = new Date(r.b).getTime();
      const c = counts.get(k) ?? { ok: 0, refused: 0, failed: 0 };
      const n = Number(r.n);
      if (r.decision === 'denied') c.refused += n; else if (r.decision === 'error') c.failed += n; else c.ok += n;
      counts.set(k, c);
    }
    const starts = bucketStarts(from, now, bucket, tz);
    const buckets = starts.map((t) => ({ start: new Date(t).toISOString(), ...(counts.get(t) ?? { ok: 0, refused: 0, failed: 0 }) }));

    const n = (d: string) => byDecision.find((x) => x.decision === d)?._count._all ?? 0;
    const tools = new Map<string, { name: string; calls: number; refused: number; failed: number; reason: string | null; reasonN: number }>();
    for (const g of toolGroups) {
      const name = g.toolName ?? '(unknown)';
      const t = tools.get(name) ?? { name, calls: 0, refused: 0, failed: 0, reason: null, reasonN: 0 };
      t.calls += g._count._all;
      if (g.decision === 'denied') t.refused += g._count._all;
      if (g.decision === 'error') t.failed += g._count._all;
      tools.set(name, t);
    }
    for (const g of toolReasons) {
      const t = tools.get(g.toolName ?? '(unknown)');
      if (t && g._count._all > t.reasonN) { t.reasonN = g._count._all; t.reason = g.denyReason ?? (g.errorText ? g.errorText.slice(0, 120) : null); }
    }

    const clientIds = [...new Set(callerGroups.map((g) => g.clientId).filter((x): x is string => !!x))];
    const tokenIds = [...new Set(callerGroups.filter((g) => g.principalType === 'token' && g.principalId).map((g) => g.principalId!))];
    const [clients, tokens] = await Promise.all([
      this.prisma.oAuthClient.findMany({ where: { clientId: { in: clientIds } }, select: { clientId: true, name: true } }),
      this.prisma.apiToken.findMany({ where: { id: { in: tokenIds } }, select: { id: true, name: true } }),
    ]);
    const clientName = new Map(clients.map((c) => [c.clientId, c.name]));
    const tokenName = new Map(tokens.map((t) => [t.id, t.name]));
    const callers = new Map<string, { key: string; label: string; detail: string; calls: number }>();
    for (const g of callerGroups) {
      const key = [g.principalType, g.principalId ?? '', g.principalType === 'oauth' ? (g.userId ?? '') : ''].join(':').replace(/:$/, '');
      const c = callers.get(key) ?? {
        key,
        label:
          g.principalType === 'oauth' ? clientName.get(g.clientId ?? '') ?? 'OAuth app'
          : g.principalType === 'token' ? tokenName.get(g.principalId ?? '') ?? 'API token'
          : g.principalType === 'machine' ? clientName.get(g.principalId ?? '') ?? 'Machine client'
          : 'Signed-in session',
        detail: [g.userEmail, g.principalType === 'token' ? 'API token' : g.principalType === 'machine' ? 'machine client' : null].filter(Boolean).join(' · ') || 'unknown',
        calls: 0,
      };
      c.calls += g._count._all;
      callers.set(key, c);
    }

    return {
      range,
      bucket,
      from: from.toISOString(),
      to: now.toISOString(),
      buckets,
      totals: {
        calls: byDecision.reduce((a, x) => a + x._count._all, 0),
        refused: n('denied'),
        failed: n('error'),
        medianMs: latencies.length ? (latencies[Math.floor(latencies.length / 2)].latencyMs ?? null) : null,
      },
      tools: [...tools.values()].sort((a, b) => b.calls - a.calls).slice(0, 25).map(({ reasonN: _n, ...t }) => t),
      callers: [...callers.values()].sort((a, b) => b.calls - a.calls).slice(0, 25),
      retentionDays: callRetentionDays,
    };
  }

  /** CSV of the calls matching the filters, newest first, at most 50,000 rows. */
  async callsCsv(q: Parameters<GatewayEndpointsService['calls']>[0]): Promise<string> {
    const head = ['time', 'endpoint', 'method', 'tool', 'upstream_tool', 'outcome', 'reason', 'caller', 'principal_type', 'client_id', 'ip', 'latency_ms', 'bytes_in', 'bytes_out', 'error'];
    const lines = [head.join(',')];
    let before: string | undefined = q.before;
    for (let i = 0; i < 100 && lines.length <= 50_000; i++) {
      const page = await this.calls({ ...q, before, limit: 500 });
      for (const c of page.items) {
        lines.push([c.at, c.endpointSlug, c.method, c.toolName, c.upstreamTool, c.decision, c.denyReason, c.userEmail, c.principalType, c.clientId, c.ip, c.latencyMs, c.reqBytes, c.resBytes, c.errorText].map(csvCell).join(','));
      }
      if (!page.nextBefore) break;
      before = page.nextBefore;
    }
    return lines.join('\n') + '\n';
  }

  /** The endpoint page's one line of numbers: the last 24 hours. */
  async dayStats(endpointId: string): Promise<GatewayEndpointStats> {
    await this.rowPlain(endpointId);
    const since = new Date(Date.now() - 86_400_000);
    const [byDecision, latencies] = await Promise.all([
      this.prisma.gatewayCall.groupBy({ by: ['decision'], where: { endpointId, at: { gte: since } }, _count: { _all: true } }),
      this.prisma.gatewayCall.findMany({
        where: { endpointId, at: { gte: since }, decision: 'allowed', method: 'tools/call', latencyMs: { not: null } },
        select: { latencyMs: true },
        orderBy: { latencyMs: 'asc' },
        take: 5000,
      }),
    ]);
    const n = (d: string) => byDecision.find((x) => x.decision === d)?._count._all ?? 0;
    return {
      calls: byDecision.reduce((a, x) => a + x._count._all, 0),
      denied: n('denied'),
      errors: n('error'),
      medianMs: latencies.length ? (latencies[Math.floor(latencies.length / 2)].latencyMs ?? null) : null,
    };
  }

  /** Nightly: drop call-log rows older than the configured retention (default 90 days). */
  @Cron('0 30 3 * * *')
  async cleanupCalls(): Promise<number> {
    const { callRetentionDays } = await this.getSettings();
    const cutoff = new Date(Date.now() - callRetentionDays * 86_400_000);
    const { count } = await this.prisma.gatewayCall.deleteMany({ where: { at: { lt: cutoff } } });
    await this.prisma.gatewayFinding.deleteMany({ where: { at: { lt: cutoff } } });
    if (count) this.logger.log(`Removed ${count} gateway call-log rows older than ${callRetentionDays} days.`);
    return count;
  }

  // ── internals ──────────────────────────────────────────────────

  private async row(id: string): Promise<EndpointRow> {
    const row = await this.prisma.gatewayEndpoint.findUnique({ where: { id }, include: { bindings: { include: { target: true } } } });
    if (!row) throw new NotFoundException('Endpoint not found');
    return row;
  }

  private async rowPlain(id: string): Promise<GatewayEndpoint> {
    const row = await this.prisma.gatewayEndpoint.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Endpoint not found');
    return row;
  }

  private async binding(endpointId: string, bindingId: string): Promise<GatewayEndpointTarget> {
    const b = await this.prisma.gatewayEndpointTarget.findUnique({ where: { id: bindingId } });
    if (!b || b.endpointId !== endpointId) throw new NotFoundException('That target is not on this endpoint.');
    return b;
  }

  private async stats(endpointId?: string): Promise<Map<string, GatewayEndpointView['stats']>> {
    const since = new Date(Date.now() - 86_400_000);
    const groups = await this.prisma.gatewayCall.groupBy({
      by: ['endpointId', 'decision'],
      where: { at: { gte: since }, method: 'tools/call', ...(endpointId ? { endpointId } : {}) },
      _count: { _all: true },
      _max: { at: true },
    });
    const out = new Map<string, GatewayEndpointView['stats']>();
    for (const g of groups) {
      const s = out.get(g.endpointId) ?? { calls24h: 0, denied24h: 0, errors24h: 0, lastCallAt: null };
      s.calls24h += g._count._all;
      if (g.decision === 'denied') s.denied24h += g._count._all;
      if (g.decision === 'error') s.errors24h += g._count._all;
      const max = g._max.at?.toISOString() ?? null;
      if (max && (!s.lastCallAt || max > s.lastCallAt)) s.lastCallAt = max;
      out.set(g.endpointId, s);
    }
    return out;
  }

  private view(r: EndpointRow, stats?: GatewayEndpointView['stats']): GatewayEndpointView {
    const path = `/gw/${r.slug}/mcp`;
    const base = (process.env.APP_URL ?? '').replace(/\/$/, '');
    return {
      id: r.id,
      slug: r.slug,
      name: r.name,
      description: r.description,
      enabled: r.enabled,
      builtIn: r.builtIn,
      instructions: r.instructions,
      naming: r.naming as GatewayNaming,
      guardPolicy: r.guardPolicy ? cleanPolicy(r.guardPolicy) : null,
      guardExceptions: cleanExceptions(r.guardExceptions),
      confirmWrites: r.confirmWrites,
      rateLimitPerMin: r.rateLimitPerMin,
      maxResultBytes: r.maxResultBytes,
      path,
      url: base ? `${base}${path}` : null,
      bindings: [...r.bindings].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id)).map(bindingView),
      health: rollupHealth(
        r.bindings
          .filter((b) => b.enabled && (b.kind === 'cerebro' || b.target?.enabled))
          .map((b) => (b.kind === 'cerebro' ? 'up' : ((b.target?.healthStatus as GatewayHealthStatus) ?? 'unknown'))),
      ),
      stats: stats ?? { calls24h: 0, denied24h: 0, errors24h: 0, lastCallAt: null },
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    };
  }
}

/**
 * An endpoint's health from its enabled upstream targets: down only when every one is down
 * (Cerebro's own tools never are), degraded when some are down or slow, unknown when none has
 * been checked yet. An endpoint with one target of three down keeps serving the other two.
 */
export function rollupHealth(statuses: GatewayHealthStatus[]): GatewayHealthStatus {
  if (statuses.length === 0) return 'up';
  if (statuses.every((s) => s === 'down')) return 'down';
  if (statuses.some((s) => s === 'down' || s === 'degraded')) return 'degraded';
  if (statuses.every((s) => s === 'unknown')) return 'unknown';
  if (statuses.some((s) => s === 'unknown')) return statuses.some((s) => s === 'up') ? 'up' : 'unknown';
  return 'up';
}

function bindingView(b: BindingRow): GatewayBindingView {
  return {
    id: b.id,
    kind: b.kind === 'cerebro' ? 'cerebro' : 'http',
    targetId: b.targetId,
    targetName: b.kind === 'cerebro' ? 'Cerebro' : (b.target?.name ?? '(deleted target)'),
    targetEnabled: b.kind === 'cerebro' ? true : !!b.target?.enabled,
    targetHealth: b.kind === 'cerebro' ? null : ((b.target?.healthStatus as GatewayHealthStatus) ?? 'unknown'),
    alias: b.alias,
    mode: b.mode === 'selected' ? 'selected' : 'all',
    enabled: b.enabled,
    order: b.order,
  };
}

/** `<type>:<principalId>[:<userId>]` → its parts ('' principalId = none). */
function splitCallerKey(key: string): [string, string | null, string | null] {
  const [type = '', id = '', user = ''] = key.split(':');
  return [type, id || null, user || null];
}

function callerWhere(key: string): Prisma.GatewayCallWhereInput {
  const [type, id, user] = splitCallerKey(key);
  return { principalType: type, principalId: id, ...(user ? { userId: user } : {}) };
}

function validTz(tz: string | undefined): boolean {
  if (!tz || tz.length > 64 || !/^[A-Za-z0-9_+\-/]+$/.test(tz)) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

/** Starts of each hour or local day from `from` to `to` (as epoch ms, matching date_trunc in `tz`). */
function bucketStarts(from: Date, to: Date, bucket: 'hour' | 'day', tz: string): number[] {
  const out: number[] = [];
  if (bucket === 'hour') {
    const h = 3_600_000;
    for (let t = Math.floor(from.getTime() / h) * h; t <= to.getTime(); t += h) out.push(t);
    return out;
  }
  // Local midnight in tz for each calendar day touched by the range.
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  const seen = new Set<string>();
  for (let t = from.getTime(); t <= to.getTime() + 86_400_000; t += 3_600_000) {
    if (t > to.getTime()) break;
    const d = fmt.format(new Date(t));
    if (seen.has(d)) continue;
    seen.add(d);
    out.push(localMidnight(d, tz));
  }
  return out;
}

/** Epoch ms of 00:00 on calendar day `ymd` (YYYY-MM-DD) in `tz`. */
function localMidnight(ymd: string, tz: string): number {
  const [y, m, d] = ymd.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d);
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(guess));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asLocal = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'));
  return guess - (asLocal - guess);
}

function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // no formulas when opened in a spreadsheet
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function callView(c: GatewayCall): GatewayCallView {
  return {
    id: c.id,
    at: c.at.toISOString(),
    endpointId: c.endpointId,
    endpointSlug: c.endpointSlug,
    targetId: c.targetId,
    method: c.method,
    toolName: c.toolName,
    upstreamTool: c.upstreamTool,
    principalType: c.principalType,
    principalId: c.principalId,
    userEmail: c.userEmail,
    clientId: c.clientId,
    ip: c.ip,
    userAgent: c.userAgent,
    decision: c.decision as GatewayCallDecision,
    denyReason: c.denyReason,
    latencyMs: c.latencyMs,
    reqBytes: c.reqBytes,
    resBytes: c.resBytes,
    argsPreview: c.argsPreview ?? null,
    redactions: c.redactions,
    guardAction: (c.guardAction as GatewayCallView['guardAction']) ?? null,
    findingCount: c.findingCount,
    findingSeverity: (c.findingSeverity as GatewayCallView['findingSeverity']) ?? null,
    errorText: c.errorText,
  };
}

/** JSON Schema for a Cerebro catalog tool (zod v4 native conversion; same shapes /mcp lists). */
export function cerebroSchema(t: CatalogTool): Record<string, unknown> {
  if (t.jsonSchema) return t.jsonSchema;
  try {
    const schema = z.toJSONSchema(z.object(t.inputSchema), { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
    delete schema.$schema;
    return schema;
  } catch {
    return toParameterSchema(t.inputSchema);
  }
}

/** Adds the gateway's `confirm` argument to a tool's input schema when the gate applies. */
export function withConfirm(schema: Record<string, unknown>, confirm: boolean): Record<string, unknown> {
  const base = schema && typeof schema === 'object' ? schema : { type: 'object', properties: {} };
  if (!confirm) return base;
  const properties = { ...((base.properties as Record<string, unknown>) ?? {}) };
  if (!properties.confirm) {
    properties.confirm = { type: 'boolean', description: 'Must be set to true to run this state-changing tool.' };
  }
  return { ...base, type: 'object', properties };
}

function cleanEndpoint(input: Partial<GatewayEndpointInput>, creating: boolean): Prisma.GatewayEndpointUpdateInput & { slug?: string } {
  const out: Prisma.GatewayEndpointUpdateInput & { slug?: string } = {};
  if (input.slug !== undefined || creating) {
    const slug = String(input.slug ?? '').trim().toLowerCase();
    if (!SLUG.test(slug)) throw new BadRequestException('The slug is 2–40 lowercase letters, digits and "-", starting with a letter or digit.');
    out.slug = slug;
  }
  if (input.name !== undefined || creating) {
    const name = String(input.name ?? '').trim();
    if (!name) throw new BadRequestException('Name is required.');
    out.name = name.slice(0, 80);
  }
  if (input.description !== undefined) out.description = input.description?.trim() || null;
  if (input.instructions !== undefined) out.instructions = input.instructions?.trim().slice(0, 4000) || null;
  if (input.enabled !== undefined) out.enabled = !!input.enabled;
  if (input.naming !== undefined) out.naming = input.naming === 'bare' ? 'bare' : 'prefixed';
  if (input.confirmWrites !== undefined) out.confirmWrites = !!input.confirmWrites;
  if (input.rateLimitPerMin !== undefined) {
    const n = Math.trunc(Number(input.rateLimitPerMin));
    if (!Number.isFinite(n) || n < 0 || n > 10_000) throw new BadRequestException('Rate limit is 0 (no limit) to 10000 calls a minute.');
    out.rateLimitPerMin = n;
  }
  if (input.maxResultBytes !== undefined) {
    const n = Math.trunc(Number(input.maxResultBytes));
    if (!Number.isFinite(n) || n < 1000 || n > 5_000_000) throw new BadRequestException('Largest result is 1,000 to 5,000,000 bytes.');
    out.maxResultBytes = n;
  }
  if (input.guardPolicy !== undefined) {
    if (input.guardPolicy === null) out.guardPolicy = Prisma.DbNull;
    else if (!validPolicy(input.guardPolicy) || Object.keys(input.guardPolicy).length !== 4) {
      throw new BadRequestException('Give all four scanning categories: off, log, warn or block (secrets and links also redact).');
    } else out.guardPolicy = cleanPolicy(input.guardPolicy) as unknown as Prisma.InputJsonValue;
  }
  if (input.guardExceptions !== undefined) out.guardExceptions = cleanExceptions(input.guardExceptions) as unknown as Prisma.InputJsonValue;
  return out;
}

function cleanOverride(v: string | null, max: number): string | null {
  const s = (v ?? '').trim();
  return s ? s.slice(0, max) : null;
}

function defaultAlias(name: string): string {
  const a = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24);
  return a || 'target';
}

function uniqueAsConflict(err: unknown, message: string): unknown {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return new ConflictException(message);
  return err;
}
