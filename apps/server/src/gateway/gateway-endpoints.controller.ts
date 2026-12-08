import { Body, Controller, Delete, Get, Param, Post, Put, Query } from '@nestjs/common';
import type {
  GatewayBindingInput,
  GatewayCallPage,
  GatewayEndpointInput,
  GatewayEndpointStats,
  GatewaySettings,
  GatewayEndpointView,
  GatewayResolvedTool,
  GatewayToolSettingInput,
  SessionUser,
} from '@cerebro/shared';
import { CurrentUser, RequirePermissions, SessionOnly } from '../auth/decorators';
import { AuditService } from '../logging/audit.service';
import { GatewayEndpointsService } from './gateway-endpoints.service';
import { GatewayAccessService } from './gateway-access.service';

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
  calls(
    @Query('endpointId') endpointId?: string,
    @Query('targetId') targetId?: string,
    @Query('decision') decision?: string,
    @Query('tool') tool?: string,
    @Query('caller') caller?: string,
    @Query('before') before?: string,
    @Query('since') since?: string,
    @Query('limit') limit?: string,
  ): Promise<GatewayCallPage> {
    return this.endpoints.calls({ endpointId, targetId, decision, tool, caller, before, since, limit: limit ? Number(limit) : undefined });
  }

  private record(user: SessionUser, action: string, target: string, meta: Record<string, unknown>) {
    return this.audit.record({ actorId: user.id, actorEmail: user.email, action, target, meta }).catch(() => undefined);
  }
}
