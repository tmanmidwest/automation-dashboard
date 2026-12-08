import { BadRequestException, Body, Controller, ForbiddenException, Get, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { IsBoolean, IsOptional, IsString } from 'class-validator';
import type { GatewayConsentEndpoint, SessionUser } from '@cerebro/shared';
import { CurrentUser, SessionOnly } from '../auth/decorators';
import { AuditService } from '../logging/audit.service';
import { OAuthFlowService, OAuthFlowError } from './oauth-flow.service';
import { GATEWAY_RESOURCE_PATH, MCP_RESOURCE_PATH, resourcePath } from '../auth/oauth-token.service';
import { GatewayEndpointsService } from '../gateway/gateway-endpoints.service';
import { GatewayAccessService } from '../gateway/gateway-access.service';
import { grantHides } from '../gateway/tool-resolution';

class DecisionDto {
  @IsString() client_id!: string;
  @IsString() redirect_uri!: string;
  @IsOptional() @IsString() scope?: string;
  @IsOptional() @IsString() state?: string;
  @IsString() code_challenge!: string;
  @IsOptional() @IsString() code_challenge_method?: string;
  @IsOptional() @IsString() response_type?: string;
  @IsOptional() @IsString() resource?: string;
  @IsBoolean() approve!: boolean;
}

/**
 * Backs the consent screen. Session-only: a bearer token can never approve an authorization.
 * `consent-info` describes what is being asked; `authorize/decision` records the grant (on
 * approve) and returns the URL the browser should navigate to next.
 */
@SessionOnly()
@Controller('api/oauth')
export class OAuthConsentController {
  constructor(
    private readonly flow: OAuthFlowService,
    private readonly audit: AuditService,
    private readonly endpoints: GatewayEndpointsService,
    private readonly access: GatewayAccessService,
  ) {}

  @Get('consent-info')
  async consentInfo(
    @Query('client_id') clientId: string,
    @Query('redirect_uri') redirectUri: string,
    @Query('scope') scope: string | undefined,
    @Query('resource') resource: string | undefined,
    @CurrentUser() user: SessionUser,
  ) {
    const client = await this.flow.getClient(clientId);
    if (!client) throw new BadRequestException('Unknown or disabled client.');
    if (!redirectUri || !this.flow.redirectUriMatches(client.redirectUris, redirectUri)) {
      throw new BadRequestException('redirect_uri is not registered for this client.');
    }
    const scopes = this.flow.effectiveScopes(user.permissions, this.flow.parseScopes(scope));
    const pending = client.status !== 'active';
    return {
      clientId: client.clientId,
      clientName: client.name,
      scopes,
      // A self-registered client the first time anyone signs in with it: an admin approves it here.
      needsApproval: pending,
      canApprove: user.permissions.includes('gateway:manage'),
      source: client.source,
      metadataUrl: client.metadataUrl,
      clientUri: client.clientUri,
      logoUri: client.logoUri,
      redirectHost: safeHost(redirectUri),
      registeredFromIp: client.registeredFromIp,
      endpoint: await this.endpointInfo(resource, user),
    };
  }

  /** The gateway endpoint a resource names, as this user would get it. */
  private async endpointInfo(resource: string | undefined, user: SessionUser): Promise<GatewayConsentEndpoint | null> {
    const path = resourcePath(resource);
    // /mcp is the built-in endpoint's other address (PR 6).
    const alias = path === MCP_RESOURCE_PATH && (process.env.GATEWAY_MCP_ALIAS ?? '').trim().toLowerCase() !== 'off';
    if (!path || (!alias && !GATEWAY_RESOURCE_PATH.test(path))) return null;
    const endpoint = alias ? await this.endpoints.findBuiltIn() : await this.endpoints.findBySlug(path.split('/')[2]);
    if (!endpoint) return null;
    const grant = await this.access.userGrant(endpoint.id, user.id);
    let tools: GatewayConsentEndpoint['tools'] = [];
    if (grant) {
      const { tools: resolved } = await this.endpoints.resolve(endpoint, user);
      tools = resolved
        .filter((t) => t.exposed && !grantHides(grant, { exposedName: t.exposedName, readOnly: t.readOnly }))
        .map((t) => ({ name: t.exposedName, readOnly: t.readOnly, destructive: t.destructive }));
    }
    return { slug: endpoint.slug, name: endpoint.name, description: endpoint.description, hasGrant: !!grant, access: grant ? (grant.access === 'read' ? 'read' : 'full') : null, tools };
  }

  @Post('authorize/decision')
  async decide(@Body() dto: DecisionDto, @CurrentUser() user: SessionUser, @Req() req: Request) {
    let redirectUri: string;
    try {
      ({ redirectUri } = await this.flow.validateAuthorize(dto, `${req.protocol}://${req.get('host')}`));
    } catch (err) {
      const message = err instanceof OAuthFlowError ? err.description : 'Invalid request.';
      throw new BadRequestException(message);
    }

    const client = await this.flow.getClient(dto.client_id);
    if (dto.approve && client && client.status !== 'active') {
      // First sign-in with a self-registered client: approving the sign-in approves the client.
      if (!user.permissions.includes('gateway:manage')) {
        throw new ForbiddenException('This app is waiting for an administrator to approve it. Ask an admin to approve it under MCP Gateway → Callers, then try again.');
      }
      await this.flow.approveClient(client.clientId, user.email);
      await this.audit.record({ actorId: user.id, actorEmail: user.email, action: 'gateway.client_approved', target: client.clientId, meta: { name: client.name, source: client.source, via: 'consent' } });
    }

    if (!dto.approve) {
      await this.audit.record({ actorId: user.id, actorEmail: user.email, action: 'oauth.consent_denied', target: dto.client_id });
      return { redirectTo: this.flow.buildRedirect(redirectUri, { error: 'access_denied', error_description: 'The user denied the request.', state: dto.state }) };
    }

    const scopes = this.flow.effectiveScopes(user.permissions, this.flow.parseScopes(dto.scope));
    if (scopes.length === 0) {
      return { redirectTo: this.flow.buildRedirect(redirectUri, { error: 'invalid_scope', error_description: 'None of the requested scopes are available to you.', state: dto.state }) };
    }

    await this.flow.rememberGrant(user.id, dto.client_id, scopes);
    const code = await this.flow.issueCode({
      clientId: dto.client_id,
      userId: user.id,
      scopes,
      redirectUri,
      codeChallenge: dto.code_challenge,
      resource: dto.resource,
    });
    await this.audit.record({
      actorId: user.id,
      actorEmail: user.email,
      action: 'oauth.consent_granted',
      target: dto.client_id,
      meta: { scopes },
    });
    return { redirectTo: this.flow.buildRedirect(redirectUri, { code, state: dto.state }) };
  }
}

function safeHost(uri: string): string | null {
  try {
    return new URL(uri).host;
  } catch {
    return null;
  }
}
