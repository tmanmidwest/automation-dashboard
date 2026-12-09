import { Body, Controller, Delete, Get, Header, Param, Post, Put, Query } from '@nestjs/common';
import type {
  GatewayBindingInput,
  GatewayCallPage,
  GatewayEndpointInput,
  GatewayEndpointStats,
  GatewayHistory,
  GatewaySettings,
  GatewayPrivacyStatus,
  GatewayFindingView,
  GatewayGuardTestResult,
  GatewayEndpointView,
  GatewayResolvedTool,
  GatewayToolSettingInput,
  SessionUser,
} from '@cerebro/shared';
import { CurrentUser, RequirePermissions, SessionOnly } from '../auth/decorators';
import { AuditService } from '../logging/audit.service';
import { GatewayEndpointsService } from './gateway-endpoints.service';
import { GatewayAccessService } from './gateway-access.service';
import { GatewayRedactor } from './guard/gateway-redactor.service';
import { GatewayGuardService } from './guard/gateway-guard.service';

/**
 * MCP Gateway endpoints (virtual MCP servers), their bound targets and per-tool settings,
 * plus the call log (docs/mcp-gateway.md). Reading needs `gateway:read`; changes need
 * `gateway:manage`. Session-only.
 */
@Controller('api/gateway')
@SessionOnly()
export class GatewayEndpointsController {
  constructor(
    private readonly endpoints: GatewayEndpointsService,
    private readonly access: GatewayAccessService,
    private readonly audit: AuditService,
    private readonly redactor: GatewayRedactor,
    private readonly guard: GatewayGuardService,
  ) {}

  @Get('endpoints')
  @RequirePermissions('gateway:read')
  list(): Promise<GatewayEndpointView[]> {
    return this.endpoints.list();
  }

  @Get('endpoints/:id')
  @RequirePermissions('gateway:read')
  get(@Param('id') id: string): Promise<GatewayEndpointView> {
    return this.endpoints.get(id);
  }

  @Get('settings')
  @RequirePermissions('gateway:read')
  settings(): Promise<GatewaySettings> {
    return this.endpoints.getSettings();
  }

  @Put('settings')
  @RequirePermissions('gateway:manage')
  async setSettings(@Body() body: Partial<GatewaySettings>, @CurrentUser() user: SessionUser): Promise<GatewaySettings> {
    const s = await this.endpoints.setSettings(body ?? {});
    await this.record(user, 'gateway.settings_update', 'gateway', { ...s });
    return s;
  }

  /** The call log's scrubbing state: rule version, rows waiting for a re-scrub, last run. */
  @Get('settings/privacy')
  @RequirePermissions('gateway:read')
  privacy(): Promise<GatewayPrivacyStatus> {
    return this.redactor.status();
  }

  /** Re-scrub stored calls with the current rules now (runs in the background). */
  @Post('settings/privacy/rescrub')
  @RequirePermissions('gateway:manage')
  async rescrub(@CurrentUser() user: SessionUser): Promise<GatewayPrivacyStatus> {
    const started = this.redactor.startRescrub();
    if (started) await this.record(user, 'gateway.call_log_rescrub', 'gateway', {});
    return this.redactor.status();
  }

  /** Result scanning's Test box: what the endpoint's (or the default) policy finds and does. */
  @Post('guard/test')
  @RequirePermissions('gateway:read')
  async guardTest(@Body() body: { text?: string; endpointId?: string | null }, @CurrentUser() user: SessionUser): Promise<GatewayGuardTestResult> {
    const text = typeof body?.text === 'string' ? body.text.slice(0, 200_000) : '';
    if (!body?.endpointId) return this.guard.test(text, null, []);
    const { endpoint, tools } = await this.endpoints.resolve(body.endpointId, user);
    return this.guard.test(text, endpoint, [...new Set([...tools.map((t) => t.exposedName), ...tools.map((t) => t.toolName)])]);
  }

  @Get('endpoints/:id/stats')
  @RequirePermissions('gateway:read')
  stats(@Param('id') id: string): Promise<GatewayEndpointStats> {
    return this.endpoints.dayStats(id);
  }

  /** Every tool on the endpoint, as the signed-in user would see it, hidden ones marked. */
  @Get('endpoints/:id/tools')
  @RequirePermissions('gateway:read')
  async tools(@Param('id') id: string, @CurrentUser() user: SessionUser): Promise<GatewayResolvedTool[]> {
    return (await this.endpoints.resolve(id, user)).tools;
  }

  @Post('endpoints')
  @RequirePermissions('gateway:manage')
  async create(@Body() body: GatewayEndpointInput, @CurrentUser() user: SessionUser): Promise<GatewayEndpointView> {
    const ep = await this.endpoints.create(body);
    await this.record(user, 'gateway.endpoint_create', ep.id, { slug: ep.slug, name: ep.name });
    // Deny by default would lock out the person who just made it: grant them full access.
    const g = await this.access.createGrant({ endpointId: ep.id, principalType: 'user', principalId: user.id, access: 'full', note: 'Created the endpoint.' }, user);
    await this.record(user, 'gateway.grant_created', g.id, { endpoint: ep.slug, principalType: 'user', principal: user.email, access: 'full' });
    return ep;
  }

  @Put('endpoints/:id')
  @RequirePermissions('gateway:manage')
  async update(@Param('id') id: string, @Body() body: Partial<GatewayEndpointInput>, @CurrentUser() user: SessionUser): Promise<GatewayEndpointView> {
    const ep = await this.endpoints.update(id, body);
    await this.record(user, 'gateway.endpoint_update', id, { slug: ep.slug, changed: Object.keys(body ?? {}) });
    return ep;
  }

  @Delete('endpoints/:id')
  @RequirePermissions('gateway:manage')
  async remove(@Param('id') id: string, @CurrentUser() user: SessionUser): Promise<{ ok: true }> {
    const ep = await this.endpoints.remove(id);
    await this.record(user, 'gateway.endpoint_delete', id, { slug: ep.slug, name: ep.name });
    return { ok: true };
  }

  @Post('endpoints/:id/bindings')
  @RequirePermissions('gateway:manage')
  async addBinding(@Param('id') id: string, @Body() body: GatewayBindingInput, @CurrentUser() user: SessionUser): Promise<GatewayEndpointView> {
    const ep = await this.endpoints.addBinding(id, body);
    await this.record(user, 'gateway.endpoint_target_add', id, { slug: ep.slug, kind: body.kind, targetId: body.targetId ?? null, alias: body.alias ?? null });
    return ep;
  }

  @Put('endpoints/:id/bindings/:bindingId')
  @RequirePermissions('gateway:manage')
  async updateBinding(
    @Param('id') id: string,
    @Param('bindingId') bindingId: string,
    @Body() body: Partial<GatewayBindingInput>,
    @CurrentUser() user: SessionUser,
  ): Promise<GatewayEndpointView> {
    const ep = await this.endpoints.updateBinding(id, bindingId, body);
    await this.record(user, 'gateway.endpoint_target_update', id, { slug: ep.slug, bindingId, changed: Object.keys(body ?? {}) });
    return ep;
  }

  @Delete('endpoints/:id/bindings/:bindingId')
  @RequirePermissions('gateway:manage')
  async removeBinding(@Param('id') id: string, @Param('bindingId') bindingId: string, @CurrentUser() user: SessionUser): Promise<GatewayEndpointView> {
    const b = await this.endpoints.removeBinding(id, bindingId);
    await this.record(user, 'gateway.endpoint_target_remove', id, { bindingId, kind: b.kind, targetId: b.targetId, alias: b.alias });
    return this.endpoints.get(id);
  }

  @Put('endpoints/:id/tools')
  @RequirePermissions('gateway:manage')
  async setTools(@Param('id') id: string, @Body() body: GatewayToolSettingInput[] | { tools: GatewayToolSettingInput[] }, @CurrentUser() user: SessionUser): Promise<GatewayResolvedTool[]> {
    const inputs = Array.isArray(body) ? body : (body?.tools ?? []);
    await this.endpoints.setToolSettings(id, inputs);
    await this.record(user, 'gateway.endpoint_tools', id, { tools: inputs.map((t) => t.toolName).slice(0, 100) });
    return (await this.endpoints.resolve(id, user)).tools;
  }

  @Get('calls')
  @RequirePermissions('gateway:read')
  calls(@Query() q: Record<string, string | undefined>): Promise<GatewayCallPage> {
    return this.endpoints.calls(callQuery(q));
  }

  /** The same filters as /calls, as a CSV download (at most 50,000 rows). */
  @Get('calls.csv')
  @RequirePermissions('gateway:read')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="gateway-calls.csv"')
  callsCsv(@Query() q: Record<string, string | undefined>): Promise<string> {
    return this.endpoints.callsCsv(callQuery(q));
  }

  /** Result-scanning findings, newest first (gateway calls and Computer agents). */
  @Get('findings')
  @RequirePermissions('gateway:read')
  findings(@Query() q: Record<string, string | undefined>): Promise<GatewayFindingView[]> {
    return this.endpoints.findings({
      endpointId: q.endpointId, targetId: q.targetId, category: q.category, severity: q.severity, via: q.via, before: q.before,
      limit: q.limit ? Number(q.limit) : undefined,
    });
  }

  @Get('calls/:id/findings')
  @RequirePermissions('gateway:read')
  callFindings(@Param('id') id: string): Promise<GatewayFindingView[]> {
    return this.endpoints.findings({ callId: id, limit: 100 });
  }

  @Get('endpoints/:id/history')
  @RequirePermissions('gateway:read')
  history(@Param('id') id: string, @Query() q: Record<string, string | undefined>): Promise<GatewayHistory> {
    return this.endpoints.history(id, { range: q.range, tz: q.tz, tool: q.tool, callerKey: q.callerKey, decision: q.decision });
  }

  private record(user: SessionUser, action: string, target: string, meta: Record<string, unknown>) {
    return this.audit.record({ actorId: user.id, actorEmail: user.email, action, target, meta }).catch(() => undefined);
  }
}

function callQuery(q: Record<string, string | undefined>) {
  const one = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  return {
    endpointId: one(q.endpointId),
    targetId: one(q.targetId),
    decision: one(q.decision),
    tool: one(q.tool),
    toolExact: one(q.toolExact),
    caller: one(q.caller),
    callerKey: one(q.callerKey),
    q: one(q.q),
    toolsOnly: q.toolsOnly === '1' || q.toolsOnly === 'true',
    findings: q.findings === '1' || q.findings === 'true',
    before: one(q.before),
    since: one(q.since),
    limit: one(q.limit) ? Number(q.limit) : undefined,
  };
}
