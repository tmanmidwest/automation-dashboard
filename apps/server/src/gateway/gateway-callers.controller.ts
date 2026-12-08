import { Body, Controller, Delete, Get, Param, Post, Put, Query } from '@nestjs/common';
import type { GatewayCallersView, GatewayClientView, GatewayConnectionView, GatewayDisconnectInput, GatewayGrantInput, GatewayGrantView, SessionUser } from '@cerebro/shared';
import { CurrentUser, RequirePermissions, SessionOnly } from '../auth/decorators';
import { AuditService } from '../logging/audit.service';
import { GatewayAccessService } from './gateway-access.service';

/**
 * MCP Gateway callers: grants (who may use which endpoint), self-registered OAuth clients
 * waiting for approval, and API tokens' endpoint limits (docs/mcp-gateway.md). Reading needs
 * `gateway:read`; changes need `gateway:manage`. Session-only: a token can never grant itself.
 */
@Controller('api/gateway')
@SessionOnly()
export class GatewayCallersController {
  constructor(
    private readonly access: GatewayAccessService,
    private readonly audit: AuditService,
  ) {}

  @Get('callers')
  @RequirePermissions('gateway:read')
  callers(): Promise<GatewayCallersView> {
    return this.access.callers();
  }

  @Get('grants')
  @RequirePermissions('gateway:read')
  grants(@Query('endpointId') endpointId?: string): Promise<GatewayGrantView[]> {
    return this.access.listGrants(endpointId || undefined);
  }

  @Post('grants')
  @RequirePermissions('gateway:manage')
  async create(@Body() body: GatewayGrantInput, @CurrentUser() user: SessionUser): Promise<GatewayGrantView> {
    const g = await this.access.createGrant(body, user);
    await this.record(user, 'gateway.grant_created', g);
    return g;
  }

  @Put('grants/:id')
  @RequirePermissions('gateway:manage')
  async update(@Param('id') id: string, @Body() body: Partial<GatewayGrantInput>, @CurrentUser() user: SessionUser): Promise<GatewayGrantView> {
    const g = await this.access.updateGrant(id, body);
    await this.record(user, 'gateway.grant_updated', g, { changed: Object.keys(body ?? {}) });
    return g;
  }

  @Delete('grants/:id')
  @RequirePermissions('gateway:manage')
  async revoke(@Param('id') id: string, @CurrentUser() user: SessionUser): Promise<GatewayGrantView> {
    const g = await this.access.revokeGrant(id);
    await this.record(user, 'gateway.grant_revoked', g);
    return g;
  }

  @Post('clients/:id/approve')
  @RequirePermissions('gateway:manage')
  async approve(@Param('id') id: string, @CurrentUser() user: SessionUser): Promise<GatewayClientView> {
    const c = await this.access.setClientStatus(id, 'active', user);
    await this.audit.record({ actorId: user.id, actorEmail: user.email, action: 'gateway.client_approved', target: c.clientId, meta: { name: c.name, source: c.source } }).catch(() => undefined);
    return c;
  }

  @Post('clients/:id/deny')
  @RequirePermissions('gateway:manage')
  async deny(@Param('id') id: string, @CurrentUser() user: SessionUser): Promise<GatewayClientView> {
    const c = await this.access.setClientStatus(id, 'denied', user);
    await this.audit.record({ actorId: user.id, actorEmail: user.email, action: 'gateway.client_denied', target: c.clientId, meta: { name: c.name, source: c.source } }).catch(() => undefined);
    return c;
  }

  /** Apps that can call this endpoint right now (endpoint page → Callers). */
  @Get('endpoints/:id/connections')
  @RequirePermissions('gateway:read')
  connections(@Param('id') id: string): Promise<GatewayConnectionView[]> {
    return this.access.connections(id);
  }

  /** Cut one of them off at once. */
  @Post('endpoints/:id/connections/disconnect')
  @RequirePermissions('gateway:manage')
  async disconnect(@Param('id') id: string, @Body() body: GatewayDisconnectInput, @CurrentUser() user: SessionUser): Promise<{ ok: true }> {
    const r = await this.access.disconnect(id, body, user);
    await this.audit
      .record({ actorId: user.id, actorEmail: user.email, action: 'gateway.connection_disconnected', target: id, meta: { kind: body?.kind, app: r.label, userId: body?.userId, resource: body?.resource } })
      .catch(() => undefined);
    return { ok: true };
  }

  @Put('tokens/:id/endpoints')
  @RequirePermissions('gateway:manage')
  async tokenEndpoints(@Param('id') id: string, @Body() body: { endpointIds: string[] }, @CurrentUser() user: SessionUser): Promise<{ ok: true }> {
    await this.access.setTokenEndpoints(id, body?.endpointIds ?? []);
    await this.audit.record({ actorId: user.id, actorEmail: user.email, action: 'gateway.token_endpoints', target: id, meta: { endpointIds: body?.endpointIds ?? [] } }).catch(() => undefined);
    return { ok: true };
  }

  private record(user: SessionUser, action: string, g: GatewayGrantView, extra: Record<string, unknown> = {}) {
    return this.audit
      .record({
        actorId: user.id,
        actorEmail: user.email,
        action,
        target: g.id,
        meta: { endpoint: g.endpointSlug, principalType: g.principalType, principal: g.principalLabel, access: g.access, ...extra },
      })
      .catch(() => undefined);
  }
}
