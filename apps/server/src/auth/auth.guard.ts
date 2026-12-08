import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { IS_PUBLIC_KEY, SESSION_ONLY_KEY } from './decorators';
import { AuthService } from './auth.service';
import { TokenAuthService } from './token-auth.service';
import { LoggingService } from '../logging/logging.service';

/**
 * Global guard: resolves the caller to a SessionUser and attaches it to the request.
 * Two credential types are accepted — an interactive session cookie, or an
 * `Authorization: Bearer` API token — and both produce the same `req.user` shape so
 * downstream permission checks are identical. Routes marked @Public() bypass auth;
 * routes marked @SessionOnly() reject bearer tokens (credential management).
 */
const CATALOG_PATH = '/api/v1/agents';

function isCatalogPath(path: string): boolean {
  return path === CATALOG_PATH || path.startsWith(`${CATALOG_PATH}/`);
}

/** A gateway endpoint (`/gw/<slug>/mcp`): machine clients may call one they hold a grant on
 *  (the gateway checks the grant). */
const GATEWAY_ENDPOINT = /^\/gw\/[^/]+\/mcp\/?$/;
/** /mcp, the built-in gateway endpoint's other address (grants apply there too). */
const MCP_ALIAS = /^\/mcp\/?$/;

@Injectable()
export class SessionAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly authService: AuthService,
    private readonly tokenAuth: TokenAuthService,
    private readonly logging: LoggingService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const sessionOnly = this.reflector.getAllAndOverride<boolean>(SESSION_ONLY_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    const req = context.switchToHttp().getRequest<Request>();

    // 1. Interactive session takes precedence.
    const userId = req.session?.userId;
    if (userId) {
      const user = await this.authService.buildSessionUser(userId);
      if (!user) {
        // Stale session (user deleted/disabled) — clear it.
        req.session?.destroy(() => undefined);
        this.logging.warn('auth', `Rejected ${req.method} ${req.path}: session no longer valid (user deleted or disabled).`, requestMeta(req));
        throw new UnauthorizedException('Session no longer valid');
      }
      req.user = user;
      req.principalType = 'session';
      return true;
    }

    // 2. Fall back to a bearer API token.
    const principal = await this.tokenAuth.resolve(req.headers.authorization, req.ip);
    if (principal) {
      // A machine client has no user behind it: it may only read the agent catalog, so it
      // can't reach routes that check authentication but no particular permission.
      if (principal.machineClient && !isCatalogPath(req.path) && !GATEWAY_ENDPOINT.test(req.path) && !MCP_ALIAS.test(req.path)) {
        this.logging.warn('auth', `Rejected ${req.method} ${req.path}: machine OAuth clients may only call /api/v1/agents and gateway endpoints.`, requestMeta(req));
        throw new ForbiddenException('This client may only read the agent catalog (/api/v1/agents) or use gateway endpoints it holds a grant on.');
      }
      if (sessionOnly) {
        this.logging.warn('auth', `Rejected ${req.method} ${req.path}: this route requires an interactive session, not a bearer token.`, requestMeta(req));
        throw new ForbiddenException('This action requires an interactive session, not an API token.');
      }
      req.user = principal.user;
      req.principalType = 'token';
      req.apiTokenId = principal.tokenId;
      req.oauthClientId = principal.oauthClientId;
      req.machineClient = !!principal.machineClient;
      req.oauthAudience = principal.audience ?? null;
      return true;
    }

    // Rejected. Log at the request level (tokenAuth.resolve already logged the *why* for a
    // presented bearer). A request with no credential at all is a normal discovery probe.
    if (req.headers.authorization) {
      this.logging.warn('auth', `Rejected ${req.method} ${req.path}: credential presented but not accepted (see the preceding reason).`, requestMeta(req));
    } else {
      this.logging.debug('auth', `Unauthenticated ${req.method} ${req.path}: no credential — sent discovery challenge.`);
    }

    // No credentials: advertise the OAuth flow (RFC 9728) so MCP clients can discover it.
    this.setResourceMetadataChallenge(context, req);
    throw new UnauthorizedException('Not authenticated');
  }

  /** Sets `WWW-Authenticate: Bearer resource_metadata=…` so clients find the auth server. */
  private setResourceMetadataChallenge(context: ExecutionContext, req: Request): void {
    const res = context.switchToHttp().getResponse<{ setHeader?: (k: string, v: string) => void }>();
    if (typeof res.setHeader !== 'function') return;
    const base = (process.env.APP_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
    // A gateway endpoint names its own metadata document (RFC 9728 path form), so the client
    // asks for a token bound to that endpoint.
    const gw = GATEWAY_ENDPOINT.test(req.path) ? req.path.replace(/\/$/, '') : '';
    res.setHeader(
      'WWW-Authenticate',
      `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource${gw}"`,
    );
  }
}

/**
 * Who made a rejected request — shown on the log entry's detail view so an operator can
 * tell which client or machine is behind it. Never includes the credential itself.
 */
function requestMeta(req: Request): Record<string, unknown> {
  const ua = req.headers['user-agent'];
  return {
    method: req.method,
    path: req.path,
    ip: req.ip ?? null,
    userAgent: typeof ua === 'string' ? ua.slice(0, 200) : null,
  };
}
