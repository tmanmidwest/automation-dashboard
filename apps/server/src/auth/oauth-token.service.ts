import { Injectable, Logger } from '@nestjs/common';
import { randomBytes } from 'crypto';
import * as jwt from 'jsonwebtoken';
import type { Permission } from '@cerebro/shared';
import { SettingsService } from '../settings/settings.service';

/** Vault key holding the HS256 signing secret for OAuth access tokens. */
const JWT_SECRET_KEY = 'oauth:jwtSecret';
/** Access-token lifetime (Phase 3 default). */
const ACCESS_TOKEN_TTL_SEC = 60 * 60; // 60 minutes
/** Machine (client_credentials) tokens: short-lived, and no refresh token. */
export const MACHINE_TOKEN_TTL_SEC = 15 * 60;
/** Resource paths a token's audience may name (RFC 8707), relative to APP_URL. */
export const MCP_RESOURCE_PATH = '/mcp';
export const AGENT_CATALOG_RESOURCE_PATH = '/api/v1/agents';
/** MCP Gateway endpoints are resources too: `/gw/<slug>/mcp`. */
export const GATEWAY_RESOURCE_PATH = /^\/gw\/[a-z0-9][a-z0-9-]{1,39}\/mcp$/;

/**
 * The path part of a resource indicator or audience (`https://host/gw/home/mcp` → `/gw/home/mcp`),
 * without a trailing slash. Only the path is compared: every token is signed with this server's
 * own key, so the host only names which of this server's addresses the client used (APP_URL and
 * the public hostname behind a tunnel can differ).
 */
export function resourcePath(resource: unknown): string | null {
  // Query and form values can arrive as arrays (?resource=a&resource=b): only a string counts.
  if (typeof resource !== 'string' || !resource) return null;
  try {
    return trimTrailingSlashes(new URL(resource).pathname) || '/';
  } catch {
    return resource.startsWith('/') ? trimTrailingSlashes(resource) : null;
  }
}

/** Drops trailing slashes (a loop, not a regex, so a long run of slashes costs linear time). */
function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end--;
  return s.slice(0, end);
}

/**
 * Whether a resource indicator names this server: its host is APP_URL's or the one the request
 * came in on (a tunnel's public hostname), and its path is a known resource. Checked when a
 * token is requested; verification later compares only the path.
 */
export function isOwnResource(resource: string, requestOrigin: string | null): boolean {
  let u: URL;
  try {
    u = new URL(resource);
  } catch {
    return false;
  }
  const hosts = new Set<string>();
  for (const o of [process.env.APP_URL, requestOrigin]) {
    try {
      if (o) hosts.add(new URL(o).host.toLowerCase());
    } catch {
      /* ignore */
    }
  }
  return hosts.has(u.host.toLowerCase()) && isKnownResourcePath(resourcePath(resource));
}

/** Whether a resource path names something on this server a token may be bound to. */
export function isKnownResourcePath(path: string | null): boolean {
  if (!path) return false;
  return path === MCP_RESOURCE_PATH || path === AGENT_CATALOG_RESOURCE_PATH || GATEWAY_RESOURCE_PATH.test(path);
}

export interface AccessTokenClaims {
  sub: string; // Cerebro user id, or the client_id for a machine client
  /** 'client' when the subject is a machine OAuth client rather than a user. */
  sub_type?: 'client';
  scope: string; // space-delimited Permission strings
  client_id: string;
  aud?: string; // resource indicator (RFC 8707)
  /** Issued-at, seconds since the epoch (set by jwt.sign). */
  iat?: number;
}

/**
 * Issues and validates OAuth access tokens. Access tokens are stateless HS256 JWTs — the
 * resource server (our bearer guard) verifies them locally with no DB round trip. The
 * signing secret lives in the encrypted `Secret` vault and is generated on first use, so
 * it survives restarts and is shared across all app instances that read the same vault.
 */
@Injectable()
export class OAuthTokenService {
  private readonly logger = new Logger(OAuthTokenService.name);
  private secretCache: string | null = null;

  constructor(private readonly settings: SettingsService) {}

  private get issuer(): string | undefined {
    return process.env.APP_URL || undefined;
  }

  private async signingSecret(): Promise<string> {
    if (this.secretCache) return this.secretCache;
    let secret = await this.settings.getSecret(JWT_SECRET_KEY);
    if (!secret) {
      secret = randomBytes(32).toString('base64');
      await this.settings.setSecret(JWT_SECRET_KEY, secret);
      this.logger.log('Generated a new OAuth JWT signing secret.');
    }
    this.secretCache = secret;
    return secret;
  }

  /** Mint a signed access token. Returns the JWT and its lifetime in seconds. */
  async signAccessToken(input: {
    userId: string;
    clientId: string;
    scopes: Permission[];
    resource?: string;
    /** A machine client token: `userId` is then the client_id. */
    machine?: boolean;
    ttlSec?: number;
  }): Promise<{ token: string; expiresInSec: number }> {
    const secret = await this.signingSecret();
    const ttl = input.ttlSec ?? ACCESS_TOKEN_TTL_SEC;
    const payload: AccessTokenClaims = {
      sub: input.userId,
      scope: input.scopes.join(' '),
      client_id: input.clientId,
    };
    if (input.machine) payload.sub_type = 'client';
    if (input.resource) payload.aud = input.resource;

    const token = jwt.sign(payload, secret, {
      algorithm: 'HS256',
      expiresIn: ttl,
      jwtid: randomBytes(12).toString('hex'),
      ...(this.issuer ? { issuer: this.issuer } : {}),
    });
    return { token, expiresInSec: ttl };
  }

  /** The audience for a resource path on this server, or undefined without APP_URL. */
  audienceFor(path: string): string | undefined {
    return this.issuer ? `${this.issuer.replace(/\/$/, '')}${path}` : undefined;
  }

  /**
   * Verify a bearer string as one of our access tokens. Returns the claims, or null if it
   * is not a valid, unexpired token we signed. Never throws.
   */
  async verifyAccessToken(token: string): Promise<AccessTokenClaims | null> {
    try {
      const secret = await this.signingSecret();
      const decoded = jwt.verify(token, secret, {
        algorithms: ['HS256'],
        ...(this.issuer ? { issuer: this.issuer } : {}),
      });
      if (typeof decoded !== 'object' || !decoded.sub || typeof decoded.sub !== 'string') {
        return null;
      }
      const claims = decoded as jwt.JwtPayload & AccessTokenClaims;
      const aud = typeof claims.aud === 'string' ? claims.aud : undefined;
      // A token that carries a resource audience (RFC 8707) must name a resource on THIS
      // server: /mcp, the agent catalog or a gateway endpoint. Which endpoint it may be used
      // on is checked by the gateway itself. Tokens with no `aud` are accepted as before.
      if (aud && !isKnownResourcePath(resourcePath(aud))) {
        return null; // token minted for a different resource
      }
      return {
        sub: claims.sub,
        ...(claims.sub_type === 'client' ? { sub_type: 'client' as const } : {}),
        scope: typeof claims.scope === 'string' ? claims.scope : '',
        client_id: claims.client_id,
        aud,
        ...(typeof claims.iat === 'number' ? { iat: claims.iat } : {}),
      };
    } catch {
      return null; // bad signature, expired, wrong issuer, malformed — all "not our token"
    }
  }
}
