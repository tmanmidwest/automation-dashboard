import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { GatewayEndpoint, GatewayGrant, OAuthClient } from '@prisma/client';
import type {
  GatewayAccess,
  GatewayCallersView,
  GatewayClientView,
  GatewayConnectionView,
  GatewayDisconnectInput,
  GatewayGrantInput,
  GatewayGrantView,
  GatewayPrincipalType,
  SessionUser,
} from '@cerebro/shared';
import type { Request } from 'express';
import { PrismaService } from '../prisma/prisma.service';
import { AuthService } from '../auth/auth.service';
import { MCP_RESOURCE_PATH, AGENT_CATALOG_RESOURCE_PATH, resourcePath } from '../auth/oauth-token.service';
import { nameMatches } from './tool-resolution';

const PRINCIPALS: GatewayPrincipalType[] = ['user', 'api_token', 'oauth_client'];
const TOUCH_MS = 60_000;

/** The caller as the gateway sees it once its grant is found. */
export interface GatewayCaller {
  /** Whose permissions Cerebro's own tools run with (a machine client: its actAs user). */
  user: SessionUser;
  grant: GatewayGrant;
  principalType: 'session' | 'token' | 'oauth' | 'machine';
  principalId: string;
}

export type CallerResult = { ok: true; caller: GatewayCaller } | { ok: false; reason: string; message: string };

const isActive = (g: GatewayGrant, now = Date.now()) => !g.revokedAt && (!g.expiresAt || g.expiresAt.getTime() > now);

/**
 * Who may use which gateway endpoint (docs/mcp-gateway.md, "Callers and grants"). Deny by
 * default: a caller needs an active grant on the endpoint. Also holds the grants CRUD and the
 * Callers tab's view of OAuth clients.
 */
@Injectable()
export class GatewayAccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
  ) {}

  // ── request-time ───────────────────────────────────────────────

  /**
   * The caller's grant on `endpoint`. Order: a machine client's own grant; an API token's own
   * grant, else its owner's; a user's grant (session or OAuth). Token audience and an API
   * token's endpoint list are checked first.
   */
  async resolveCaller(endpoint: GatewayEndpoint, req: Request): Promise<CallerResult> {
    const user = req.user as SessionUser;
    const path = `/gw/${endpoint.slug}/mcp`;
    const aud = req.oauthAudience ?? null;
    if (aud && aud !== path && aud !== AGENT_CATALOG_RESOURCE_PATH && !(aud === MCP_RESOURCE_PATH && endpoint.builtIn)) {
      return { ok: false, reason: 'wrong_audience', message: `This token was issued for ${aud}, not for ${path}. Sign in again for this endpoint.` };
    }

    if (req.machineClient) {
      const clientId = req.oauthClientId!;
      const grant = await this.findGrant(endpoint.id, [['oauth_client', clientId]]);
      if (!grant) return { ok: false, reason: 'no_grant', message: 'This client has no grant on this endpoint.' };
      const actAs = grant.actAsUserId ? await this.auth.buildSessionUser(grant.actAsUserId) : null;
      if (!actAs) return { ok: false, reason: 'no_act_as', message: "The client's grant names no active user to act as." };
      return { ok: true, caller: { user: actAs, grant, principalType: 'machine', principalId: clientId } };
    }
    if (aud === AGENT_CATALOG_RESOURCE_PATH) {
      return { ok: false, reason: 'wrong_audience', message: `This token was issued for ${aud}, not for ${path}.` };
    }

    if (req.apiTokenId) {
      const token = await this.prisma.apiToken.findUnique({ where: { id: req.apiTokenId } });
      if (token?.endpointIds.length && !token.endpointIds.includes(endpoint.id)) {
        return { ok: false, reason: 'token_not_for_endpoint', message: 'This API token is limited to other gateway endpoints.' };
      }
      const grant = await this.findGrant(endpoint.id, [['api_token', req.apiTokenId], ['user', user.id]]);
      if (!grant) return { ok: false, reason: 'no_grant', message: 'You have no grant on this endpoint. Ask an admin to add one under MCP Gateway → Callers.' };
      return { ok: true, caller: { user, grant, principalType: 'token', principalId: req.apiTokenId } };
    }

    const grant = await this.findGrant(endpoint.id, [['user', user.id]]);
    if (!grant) return { ok: false, reason: 'no_grant', message: 'You have no grant on this endpoint. Ask an admin to add one under MCP Gateway → Callers.' };
    return {
      ok: true,
      caller: { user, grant, principalType: req.oauthClientId ? 'oauth' : 'session', principalId: req.oauthClientId ?? user.id },
    };
  }

  /** First active grant among the principals, in the order given. Stamps lastUsedAt. */
  private async findGrant(endpointId: string, principals: [GatewayPrincipalType, string][]): Promise<GatewayGrant | null> {
    const rows = await this.prisma.gatewayGrant.findMany({
      where: { endpointId, revokedAt: null, OR: principals.map(([t, id]) => ({ principalType: t, principalId: id })) },
      orderBy: { createdAt: 'asc' },
    });
    for (const [t, id] of principals) {
      const g = rows.find((r) => r.principalType === t && r.principalId === id && isActive(r));
      if (g) {
        if (!g.lastUsedAt || Date.now() - g.lastUsedAt.getTime() > TOUCH_MS) {
          await this.prisma.gatewayGrant.update({ where: { id: g.id }, data: { lastUsedAt: new Date() } }).catch(() => undefined);
        }
        return g;
      }
    }
    return null;
  }

  /** The user's active grant on an endpoint (consent screen), if any. */
  async userGrant(endpointId: string, userId: string): Promise<GatewayGrant | null> {
    const rows = await this.prisma.gatewayGrant.findMany({ where: { endpointId, principalType: 'user', principalId: userId, revokedAt: null } });
    return rows.find((g) => isActive(g)) ?? null;
  }

  // ── management ─────────────────────────────────────────────────

  async callers(): Promise<GatewayCallersView> {
    const [grants, clients, users, tokens, consents] = await Promise.all([
      this.listGrants(),
      this.prisma.oAuthClient.findMany({ orderBy: { createdAt: 'desc' } }),
      this.prisma.user.findMany({ include: { role: true }, orderBy: { email: 'asc' } }),
      this.prisma.apiToken.findMany({ include: { user: true }, orderBy: { createdAt: 'desc' } }),
      this.prisma.oAuthGrant.groupBy({ by: ['clientId'], where: { revokedAt: null }, _count: { _all: true } }),
    ]);
    const signedIn = new Map(consents.map((c) => [c.clientId, c._count._all]));
    return {
      grants,
      clients: clients.map((c) => clientView(c, signedIn.get(c.clientId) ?? 0)),
      users: users.map((u) => ({ id: u.id, email: u.email, displayName: u.displayName, roleName: u.role.name, disabled: u.disabled })),
      tokens: tokens.map((t) => ({
        id: t.id,
        name: t.name,
        prefix: t.prefix,
        ownerEmail: t.user.email,
        endpointIds: t.endpointIds,
        revoked: !!t.revokedAt,
        expiresAt: t.expiresAt?.toISOString() ?? null,
        lastUsedAt: t.lastUsedAt?.toISOString() ?? null,
      })),
    };
  }

  async listGrants(endpointId?: string): Promise<GatewayGrantView[]> {
    const rows = await this.prisma.gatewayGrant.findMany({
      where: endpointId ? { endpointId } : {},
      include: { endpoint: true },
      orderBy: [{ revokedAt: { sort: 'desc', nulls: 'first' } }, { createdAt: 'desc' }],
    });
    const labels = await this.labels(rows);
    return rows.map((g) => grantView(g, labels));
  }

  async createGrant(input: GatewayGrantInput, actor: SessionUser): Promise<GatewayGrantView> {
    const endpoint = await this.prisma.gatewayEndpoint.findUnique({ where: { id: input.endpointId } });
    if (!endpoint) throw new NotFoundException('Endpoint not found');
    if (!PRINCIPALS.includes(input.principalType)) throw new BadRequestException('Pick who the grant is for.');
    await this.assertPrincipal(input.principalType, input.principalId);
    let actAsUserId: string | null = null;
    if (input.principalType === 'oauth_client') {
      if (!input.actAsUserId) throw new BadRequestException('A machine client acts as a Cerebro user: pick one.');
      const u = await this.prisma.user.findUnique({ where: { id: input.actAsUserId } });
      if (!u) throw new BadRequestException('That user does not exist.');
      actAsUserId = u.id;
    }
    const dup = await this.prisma.gatewayGrant.findFirst({
      where: { endpointId: endpoint.id, principalType: input.principalType, principalId: input.principalId, revokedAt: null },
    });
    if (dup && isActive(dup)) throw new BadRequestException('That caller already has a grant on this endpoint; edit it instead.');
    const row = await this.prisma.gatewayGrant.create({
      data: {
        endpointId: endpoint.id,
        principalType: input.principalType,
        principalId: input.principalId,
        actAsUserId,
        ...cleanGrant(input),
        createdBy: actor.email,
      },
    });
    return this.grant(row.id);
  }

  async updateGrant(id: string, input: Partial<GatewayGrantInput>): Promise<GatewayGrantView> {
    const g = await this.prisma.gatewayGrant.findUnique({ where: { id } });
    if (!g) throw new NotFoundException('Grant not found');
    const data: Record<string, unknown> = cleanGrant(input);
    if (input.actAsUserId !== undefined && g.principalType === 'oauth_client') {
      if (!input.actAsUserId) throw new BadRequestException('A machine client acts as a Cerebro user: pick one.');
      data.actAsUserId = input.actAsUserId;
    }
    await this.prisma.gatewayGrant.update({ where: { id }, data });
    return this.grant(id);
  }

  async revokeGrant(id: string): Promise<GatewayGrantView> {
    const g = await this.prisma.gatewayGrant.findUnique({ where: { id } });
    if (!g) throw new NotFoundException('Grant not found');
    if (!g.revokedAt) await this.prisma.gatewayGrant.update({ where: { id }, data: { revokedAt: new Date() } });
    return this.grant(id);
  }

  async grant(id: string): Promise<GatewayGrantView> {
    const row = await this.prisma.gatewayGrant.findUnique({ where: { id }, include: { endpoint: true } });
    if (!row) throw new NotFoundException('Grant not found');
    return grantView(row, await this.labels([row]));
  }

  /** Approve or deny a self-registered client. Denying also ends its sign-ins. */
  async setClientStatus(id: string, status: 'active' | 'denied', actor: SessionUser): Promise<GatewayClientView> {
    const c = await this.prisma.oAuthClient.findUnique({ where: { id } });
    if (!c) throw new NotFoundException('Client not found');
    const row = await this.prisma.oAuthClient.update({
      where: { id },
      data: status === 'active' ? { status, approvedAt: new Date(), approvedBy: actor.email } : { status },
    });
    if (status === 'denied') {
      const now = new Date();
      await this.prisma.oAuthRefreshToken.updateMany({ where: { clientId: c.clientId, revokedAt: null }, data: { revokedAt: now } });
      await this.prisma.oAuthGrant.updateMany({ where: { clientId: c.clientId, revokedAt: null }, data: { revokedAt: now } });
    }
    const n = await this.prisma.oAuthGrant.count({ where: { clientId: c.clientId, revokedAt: null } });
    return clientView(row, n);
  }

  // ── connected apps (endpoint page → Callers) ───────────────────

  /**
   * Apps that can call this endpoint right now: OAuth sign-ins with a live refresh token bound
   * to the endpoint (or to no resource, for people with a grant here), API tokens that reach
   * it, and machine clients with an active grant.
   */
  async connections(endpointId: string): Promise<GatewayConnectionView[]> {
    const ep = await this.prisma.gatewayEndpoint.findUnique({ where: { id: endpointId } });
    if (!ep) throw new NotFoundException('Endpoint not found');
    const paths = new Set([`/gw/${ep.slug}/mcp`, ...(ep.builtIn ? [MCP_RESOURCE_PATH] : [])]);
    const now = new Date();
    const [grants, refresh, tokens, signouts, lastCalls] = await Promise.all([
      this.prisma.gatewayGrant.findMany({ where: { endpointId, revokedAt: null } }),
      this.prisma.oAuthRefreshToken.findMany({ where: { expiresAt: { gt: now } }, select: { userId: true, clientId: true, resource: true, createdAt: true, revokedAt: true, expiresAt: true } }),
      this.prisma.apiToken.findMany({ where: { revokedAt: null }, include: { user: true } }),
      this.prisma.oAuthSignout.findMany(),
      this.prisma.gatewayCall.groupBy({ by: ['principalType', 'principalId', 'userId'], where: { endpointId }, _max: { at: true } }),
    ]);
    const live = grants.filter((g) => isActive(g));
    const userGrant = new Set(live.filter((g) => g.principalType === 'user').map((g) => g.principalId));
    const tokenGrant = new Set(live.filter((g) => g.principalType === 'api_token').map((g) => g.principalId));
    const last = (type: string, principalId: string, userId?: string) => {
      let at: Date | null = null;
      for (const c of lastCalls) {
        if (c.principalType !== type || c.principalId !== principalId || (userId && c.userId !== userId)) continue;
        if (c._max.at && (!at || c._max.at > at)) at = c._max.at;
      }
      return at?.toISOString() ?? null;
    };

    // OAuth sign-ins, one per user + client + resource.
    type Sess = { userId: string; clientId: string; resource: string; first: Date; live: boolean };
    const sessions = new Map<string, Sess>();
    const cutoff = (userId: string, clientId: string, resource: string) =>
      signouts.find((x) => x.userId === userId && x.clientId === clientId && x.resource === resource)?.before ?? null;
    for (const r of refresh) {
      const path = resourcePath(r.resource);
      if (path ? !paths.has(path) : !userGrant.has(r.userId)) continue;
      const resource = path ?? '';
      const cut = cutoff(r.userId, r.clientId, resource);
      if (cut && r.createdAt <= cut) continue; // before the last disconnect
      const k = `${r.userId}|${r.clientId}|${resource}`;
      const s = sessions.get(k) ?? { userId: r.userId, clientId: r.clientId, resource, first: r.createdAt, live: false };
      if (r.createdAt < s.first) s.first = r.createdAt;
      if (!r.revokedAt && r.expiresAt > now) s.live = true;
      sessions.set(k, s);
    }
    const liveSessions = [...sessions.values()].filter((s) => s.live);
    const userIds = new Set(liveSessions.map((s) => s.userId));
    for (const g of live) if (g.actAsUserId) userIds.add(g.actAsUserId);
    const clientIds = new Set([...liveSessions.map((s) => s.clientId), ...live.filter((g) => g.principalType === 'oauth_client').map((g) => g.principalId)]);
    const [users, clients] = await Promise.all([
      this.prisma.user.findMany({ where: { id: { in: [...userIds] } }, select: { id: true, email: true } }),
      this.prisma.oAuthClient.findMany({ where: { clientId: { in: [...clientIds] } }, select: { clientId: true, name: true } }),
    ]);
    const email = new Map(users.map((u) => [u.id, u.email]));
    const clientName = new Map(clients.map((c) => [c.clientId, c.name]));

    const out: GatewayConnectionView[] = liveSessions.map((s) => ({
      key: `oauth:${s.userId}:${s.clientId}:${s.resource}`,
      kind: 'oauth',
      appName: clientName.get(s.clientId) ?? s.clientId,
      userEmail: email.get(s.userId) ?? null,
      detail: s.resource ? 'Signed in with Cerebro' : 'Signed in with Cerebro, not limited to one endpoint',
      anyEndpoint: !s.resource,
      connectedAt: s.first.toISOString(),
      lastActiveAt: last('oauth', s.clientId, s.userId),
      ref: { kind: 'oauth', userId: s.userId, clientId: s.clientId, resource: s.resource },
    }));

    for (const t of tokens) {
      if (t.expiresAt && t.expiresAt <= now) continue;
      const scoped = !t.endpointIds.length || t.endpointIds.includes(endpointId);
      if (!scoped || !(userGrant.has(t.userId) || tokenGrant.has(t.id))) continue;
      out.push({
        key: `token:${t.id}`,
        kind: 'api_token',
        appName: t.name,
        userEmail: t.user.email,
        detail: `API token cbro_${t.prefix}…`,
        anyEndpoint: t.endpointIds.length !== 1,
        connectedAt: t.createdAt.toISOString(),
        lastActiveAt: last('token', t.id),
        ref: { kind: 'api_token', tokenId: t.id },
      });
    }

    for (const g of live.filter((x) => x.principalType === 'oauth_client')) {
      out.push({
        key: `machine:${g.id}`,
        kind: 'machine',
        appName: clientName.get(g.principalId) ?? g.principalId,
        userEmail: g.actAsUserId ? (email.get(g.actAsUserId) ?? null) : null,
        detail: 'Machine client (client credentials)',
        anyEndpoint: false,
        connectedAt: g.createdAt.toISOString(),
        lastActiveAt: last('machine', g.principalId),
        ref: { kind: 'machine', grantId: g.id },
      });
    }
    const t = (v: string | null) => (v ? Date.parse(v) : 0);
    return out.sort((a, b) => t(b.lastActiveAt) - t(a.lastActiveAt) || a.appName.localeCompare(b.appName));
  }

  /**
   * Cut one connection off now. OAuth: revoke its refresh tokens and refuse any access token
   * issued before now (OAuthSignout), so the app has to sign in again. API token: revoke the
   * token (everywhere). Machine client: revoke its grant on this endpoint.
   */
  async disconnect(endpointId: string, input: GatewayDisconnectInput, actor: SessionUser): Promise<{ label: string }> {
    const ep = await this.prisma.gatewayEndpoint.findUnique({ where: { id: endpointId } });
    if (!ep) throw new NotFoundException('Endpoint not found');
    const now = new Date();
    if (input?.kind === 'oauth') {
      const { userId, clientId } = input;
      const resource = input.resource ?? '';
      if (!userId || !clientId) throw new BadRequestException('Say which sign-in to disconnect.');
      const allowed = new Set(['', `/gw/${ep.slug}/mcp`, ...(ep.builtIn ? [MCP_RESOURCE_PATH] : [])]);
      if (!allowed.has(resource)) throw new BadRequestException('That sign-in is not for this endpoint.');
      const rows = await this.prisma.oAuthRefreshToken.findMany({ where: { userId, clientId, revokedAt: null }, select: { id: true, resource: true } });
      const ids = rows.filter((r) => (resourcePath(r.resource) ?? '') === resource).map((r) => r.id);
      if (ids.length) await this.prisma.oAuthRefreshToken.updateMany({ where: { id: { in: ids } }, data: { revokedAt: now } });
      await this.prisma.oAuthSignout.upsert({
        where: { userId_clientId_resource: { userId, clientId, resource } },
        create: { userId, clientId, resource, before: now, createdBy: actor.email },
        update: { before: now, createdBy: actor.email },
      });
      const c = await this.prisma.oAuthClient.findUnique({ where: { clientId }, select: { name: true } });
      return { label: c?.name ?? clientId };
    }
    if (input?.kind === 'api_token') {
      const t = input.tokenId ? await this.prisma.apiToken.findUnique({ where: { id: input.tokenId } }) : null;
      if (!t) throw new NotFoundException('Token not found');
      if (!t.revokedAt) await this.prisma.apiToken.update({ where: { id: t.id }, data: { revokedAt: now } });
      return { label: t.name };
    }
    if (input?.kind === 'machine') {
      const g = input.grantId ? await this.prisma.gatewayGrant.findUnique({ where: { id: input.grantId } }) : null;
      if (!g || g.endpointId !== endpointId || g.principalType !== 'oauth_client') throw new NotFoundException('Grant not found');
      if (!g.revokedAt) await this.prisma.gatewayGrant.update({ where: { id: g.id }, data: { revokedAt: now } });
      return { label: g.principalId };
    }
    throw new BadRequestException('Unknown connection kind.');
  }

  /** Limit an API token to some endpoints (empty = any its owner has a grant on). */
  async setTokenEndpoints(tokenId: string, endpointIds: string[]): Promise<void> {
    const t = await this.prisma.apiToken.findUnique({ where: { id: tokenId } });
    if (!t) throw new NotFoundException('Token not found');
    const ids = [...new Set((endpointIds ?? []).filter((x) => typeof x === 'string'))];
    if (ids.length) {
      const n = await this.prisma.gatewayEndpoint.count({ where: { id: { in: ids } } });
      if (n !== ids.length) throw new BadRequestException('Unknown endpoint.');
    }
    await this.prisma.apiToken.update({ where: { id: tokenId }, data: { endpointIds: ids } });
  }

  // ── internals ──────────────────────────────────────────────────

  private async assertPrincipal(type: GatewayPrincipalType, id: string): Promise<void> {
    const found =
      type === 'user'
        ? await this.prisma.user.findUnique({ where: { id } })
        : type === 'api_token'
          ? await this.prisma.apiToken.findUnique({ where: { id } })
          : await this.prisma.oAuthClient.findFirst({ where: { clientId: id, type: 'machine' } });
    if (!found) throw new BadRequestException(type === 'oauth_client' ? 'Grants for OAuth clients are for machine clients; people signing in get a user grant.' : 'That caller does not exist.');
  }

  private async labels(rows: GatewayGrant[]): Promise<Labels> {
    const userIds = new Set<string>();
    const tokenIds = new Set<string>();
    const clientIds = new Set<string>();
    for (const g of rows) {
      if (g.principalType === 'user') userIds.add(g.principalId);
      if (g.principalType === 'api_token') tokenIds.add(g.principalId);
      if (g.principalType === 'oauth_client') clientIds.add(g.principalId);
      if (g.actAsUserId) userIds.add(g.actAsUserId);
    }
    const [users, tokens, clients] = await Promise.all([
      this.prisma.user.findMany({ where: { id: { in: [...userIds] } } }),
      this.prisma.apiToken.findMany({ where: { id: { in: [...tokenIds] } }, include: { user: true } }),
      this.prisma.oAuthClient.findMany({ where: { clientId: { in: [...clientIds] } } }),
    ]);
    return {
      users: new Map(users.map((u) => [u.id, u.email])),
      tokens: new Map(tokens.map((t) => [t.id, { name: t.name, owner: t.user.email, revoked: !!t.revokedAt }])),
      clients: new Map(clients.map((c) => [c.clientId, c.name])),
    };
  }
}

interface Labels {
  users: Map<string, string>;
  tokens: Map<string, { name: string; owner: string; revoked: boolean }>;
  clients: Map<string, string>;
}

function grantView(g: GatewayGrant & { endpoint: GatewayEndpoint }, l: Labels): GatewayGrantView {
  let label = g.principalId;
  let detail: string | null = null;
  if (g.principalType === 'user') {
    label = l.users.get(g.principalId) ?? '(deleted user)';
    detail = 'Person: their sign-ins and API tokens';
  } else if (g.principalType === 'api_token') {
    const t = l.tokens.get(g.principalId);
    label = t?.name ?? '(deleted token)';
    detail = t ? `API token of ${t.owner}${t.revoked ? ' (revoked)' : ''}` : null;
  } else {
    label = l.clients.get(g.principalId) ?? g.principalId;
    detail = 'Machine client';
  }
  return {
    id: g.id,
    endpointId: g.endpointId,
    endpointSlug: g.endpoint.slug,
    endpointName: g.endpoint.name,
    principalType: g.principalType as GatewayPrincipalType,
    principalId: g.principalId,
    principalLabel: label,
    principalDetail: detail,
    actAsUserId: g.actAsUserId,
    actAsEmail: g.actAsUserId ? (l.users.get(g.actAsUserId) ?? null) : null,
    access: g.access === 'read' ? 'read' : 'full',
    toolAllow: g.toolAllow,
    toolDeny: g.toolDeny,
    rateLimitPerMin: g.rateLimitPerMin,
    expiresAt: g.expiresAt?.toISOString() ?? null,
    note: g.note,
    createdBy: g.createdBy,
    createdAt: g.createdAt.toISOString(),
    revokedAt: g.revokedAt?.toISOString() ?? null,
    lastUsedAt: g.lastUsedAt?.toISOString() ?? null,
    active: isActive(g),
  };
}

export function clientView(c: OAuthClient, signedInUsers: number): GatewayClientView {
  return {
    id: c.id,
    clientId: c.clientId,
    name: c.name,
    type: c.type === 'machine' || c.type === 'confidential' ? c.type : 'public',
    source: c.source === 'dcr' || c.source === 'cimd' ? c.source : 'admin',
    status: c.status === 'pending' || c.status === 'denied' ? c.status : 'active',
    disabled: c.disabled,
    redirectUris: c.redirectUris,
    metadataUrl: c.metadataUrl,
    logoUri: c.logoUri,
    clientUri: c.clientUri,
    registeredFromIp: c.registeredFromIp,
    approvedAt: c.approvedAt?.toISOString() ?? null,
    approvedBy: c.approvedBy,
    signedInUsers,
    lastUsedAt: c.lastUsedAt?.toISOString() ?? null,
    createdAt: c.createdAt.toISOString(),
  };
}

function cleanGrant(input: Partial<GatewayGrantInput>) {
  const out: { access?: GatewayAccess; toolAllow?: string[]; toolDeny?: string[]; rateLimitPerMin?: number | null; expiresAt?: Date | null; note?: string | null } = {};
  if (input.access !== undefined) out.access = input.access === 'read' ? 'read' : 'full';
  const list = (v: unknown) =>
    Array.isArray(v) ? [...new Set(v.map((x) => String(x).trim()).filter(Boolean))].slice(0, 100) : [];
  if (input.toolAllow !== undefined) out.toolAllow = list(input.toolAllow);
  if (input.toolDeny !== undefined) out.toolDeny = list(input.toolDeny);
  for (const p of [...(out.toolAllow ?? []), ...(out.toolDeny ?? [])]) {
    if (!/^[a-zA-Z0-9_*-]{1,64}$/.test(p)) throw new BadRequestException(`"${p}" is not a tool name pattern (letters, digits, - _ and *).`);
    nameMatches(p, 'x');
  }
  if (input.rateLimitPerMin !== undefined) {
    if (input.rateLimitPerMin === null || (input.rateLimitPerMin as unknown) === '') out.rateLimitPerMin = null;
    else {
      const n = Math.trunc(Number(input.rateLimitPerMin));
      if (!Number.isFinite(n) || n < 0 || n > 10_000) throw new BadRequestException('Rate limit is 0 to 10000 calls a minute.');
      out.rateLimitPerMin = n;
    }
  }
  if (input.expiresAt !== undefined) {
    if (!input.expiresAt) out.expiresAt = null;
    else {
      const d = new Date(input.expiresAt);
      if (Number.isNaN(d.getTime())) throw new BadRequestException('Bad expiry date.');
      out.expiresAt = d;
    }
  }
  if (input.note !== undefined) out.note = input.note?.trim().slice(0, 200) || null;
  return out;
}
