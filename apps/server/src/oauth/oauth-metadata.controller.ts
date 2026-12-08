import { Controller, Get, NotFoundException, Param, Req } from '@nestjs/common';
import { cimdHosts } from './client-registration.service';
import type { Request } from 'express';
import { GRANTABLE_TOKEN_SCOPES } from '@cerebro/shared';
import { Public } from '../auth/decorators';
import { PrismaService } from '../prisma/prisma.service';

/** Scopes an OAuth token may request — the grantable catalog (read + action scopes). */
const SUPPORTED_SCOPES = GRANTABLE_TOKEN_SCOPES;

/**
 * OAuth 2.1 discovery metadata. Public (unauthenticated) so MCP clients can bootstrap the flow.
 * Clients register themselves with a Client ID Metadata Document or at `/oauth/register`; either
 * way a new client waits for an admin's approval before it can sign anyone in.
 */
@Public()
@Controller('.well-known')
export class OAuthMetadataController {
  constructor(private readonly prisma: PrismaService) {}

  /** APP_URL if set, else derived from the request (honours the reverse-proxy X-Forwarded-* via `trust proxy`). */
  private baseUrl(req: Request): string {
    const configured = process.env.APP_URL;
    if (configured) return configured.replace(/\/$/, '');
    return `${req.protocol}://${req.get('host')}`;
  }

  @Get('oauth-authorization-server')
  authorizationServer(@Req() req: Request) {
    const base = this.baseUrl(req);
    return {
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      revocation_endpoint: `${base}/oauth/revoke`,
      registration_endpoint: `${base}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token', 'client_credentials'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      scopes_supported: SUPPORTED_SCOPES,
      client_id_metadata_document_supported: cimdHosts().length > 0,
      // RFC 9207 `iss` on the redirect needs a fixed issuer, so only with APP_URL set.
      authorization_response_iss_parameter_supported: !!process.env.APP_URL,
    };
  }

  @Get('oauth-protected-resource')
  protectedResource(@Req() req: Request) {
    const base = this.baseUrl(req);
    return {
      resource: `${base}/mcp`,
      authorization_servers: [base],
      scopes_supported: SUPPORTED_SCOPES,
      bearer_methods_supported: ['header'],
    };
  }

  /** RFC 9728 path form: the metadata of one gateway endpoint, so tokens are bound to it. */
  @Get('oauth-protected-resource/gw/:slug/mcp')
  async gatewayResource(@Param('slug') slug: string, @Req() req: Request) {
    const endpoint = await this.prisma.gatewayEndpoint.findUnique({ where: { slug } });
    if (!endpoint) throw new NotFoundException();
    const base = this.baseUrl(req);
    return {
      resource: `${base}/gw/${endpoint.slug}/mcp`,
      resource_name: `Cerebro · ${endpoint.name}`,
      authorization_servers: [base],
      scopes_supported: SUPPORTED_SCOPES,
      bearer_methods_supported: ['header'],
    };
  }
}
