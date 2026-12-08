import { Body, Controller, Delete, Get, Param, Post, Put, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import type {
  GatewayRefreshResult,
  GatewayTargetView,
  GatewayToolReviewInput,
  McpServerInput,
  SessionUser,
} from '@cerebro/shared';
import { CurrentUser, RequirePermissions, SessionOnly } from '../auth/decorators';
import { AuditService } from '../logging/audit.service';
import { McpServersService } from '../assistant/mcp-servers.service';

const actor = (u: SessionUser) => ({ actorId: u.id, actorEmail: u.email });

/**
 * MCP Gateway targets: upstream MCP servers, their pinned tools and health
 * (docs/mcp-gateway.md). Reading needs `gateway:read`; adding, changing, refreshing and
 * reviewing tools needs `gateway:manage`. Session-only: a token can never approve a tool.
 */
@Controller('api/gateway/targets')
@SessionOnly()
export class GatewayTargetsController {
  constructor(
    private readonly targets: McpServersService,
    private readonly audit: AuditService,
  ) {}

  @Get()
  @RequirePermissions('gateway:read')
  list(): Promise<GatewayTargetView[]> {
    return this.targets.listTargets();
  }

  @Get(':id')
  @RequirePermissions('gateway:read')
  get(@Param('id') id: string): Promise<GatewayTargetView> {
    return this.targets.getTarget(id);
  }

  /** Add a target, then list its tools right away; they all arrive pending. */
  @Post()
  @RequirePermissions('gateway:manage')
  async create(
    @CurrentUser() user: SessionUser,
    @Body() body: McpServerInput & { credential?: string },
  ): Promise<GatewayRefreshResult> {
    const { credential, ...input } = body ?? ({} as McpServerInput);
    const created = await this.targets.create(input, credential || undefined, actor(user));
    const result = await this.targets.refresh(created.id);
    await this.record(user, 'gateway.target_created', result.target, { tools: result.added.length });
    return result;
  }

  @Put(':id')
  @RequirePermissions('gateway:manage')
  async update(
    @CurrentUser() user: SessionUser,
    @Param('id') id: string,
    @Body() body: Partial<McpServerInput> & { credential?: string },
  ): Promise<GatewayTargetView> {
    const { credential, ...patch } = body ?? {};
    await this.targets.update(id, patch, credential, actor(user));
    const view = await this.targets.getTarget(id);
    await this.record(user, 'gateway.target_updated', view, { credentialChanged: credential !== undefined });
    return view;
  }

  @Delete(':id')
  @RequirePermissions('gateway:manage')
  async remove(@CurrentUser() user: SessionUser, @Param('id') id: string): Promise<{ ok: true }> {
    const view = await this.targets.getTarget(id);
    await this.targets.remove(id, actor(user));
    await this.record(user, 'gateway.target_deleted', view);
    return { ok: true };
  }

  /**
   * "Sign in" on an 'oauth_user' target: returns the server's sign-in page to send the browser
   * to (empty when the stored sign-in still works). The server sends it back to the callback.
   */
  @Post(':id/oauth/start')
  @RequirePermissions('gateway:manage')
  startSignIn(@CurrentUser() user: SessionUser, @Param('id') id: string, @Req() req: Request): Promise<{ url: string }> {
    return this.targets.startSignIn(id, user.email, `${req.protocol}://${req.get('host')}`);
  }

  /** Where the upstream's sign-in page sends the browser back to. Ends on the target panel. */
  @Get('oauth/callback')
  @RequirePermissions('gateway:manage')
  async signInCallback(
    @CurrentUser() user: SessionUser,
    @Query('state') state: string | undefined,
    @Query('code') code: string | undefined,
    @Query('error') error: string | undefined,
    @Query('error_description') errorDescription: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const out = await this.targets.finishSignIn(
      typeof state === 'string' ? state : '',
      typeof code === 'string' ? code : undefined,
      typeof error === 'string' ? [error, typeof errorDescription === 'string' ? errorDescription : ''].filter(Boolean).join(': ') : undefined,
      user.email,
    );
    if (out.targetId) {
      await this.audit
        .record({ ...actor(user), action: out.error ? 'gateway.target_sign_in_failed' : 'gateway.target_signed_in', target: out.targetId, meta: out.error ? { error: out.error } : {} })
        .catch(() => undefined);
    }
    const q = new URLSearchParams({ tab: 'targets', ...(out.targetId ? { target: out.targetId } : {}), ...(out.error ? { oauth_error: out.error.slice(0, 300) } : { oauth: 'signed_in' }) });
    res.redirect(302, `/gateway?${q.toString()}`);
  }

  /** Forget the stored sign-in (tokens) of an OAuth target. */
  @Post(':id/oauth/signout')
  @RequirePermissions('gateway:manage')
  async signOut(@CurrentUser() user: SessionUser, @Param('id') id: string): Promise<GatewayTargetView> {
    const t = await this.targets.signOut(id);
    await this.audit.record({ ...actor(user), action: 'gateway.target_signed_out', target: id }).catch(() => undefined);
    return t;
  }

  /** List the target's tools again and compare them with what was approved. */
  @Post(':id/refresh')
  @RequirePermissions('gateway:manage')
  async refresh(@CurrentUser() user: SessionUser, @Param('id') id: string): Promise<GatewayRefreshResult> {
    const result = await this.targets.refresh(id);
    await this.record(user, 'gateway.target_refreshed', result.target, {
      added: result.added,
      changed: result.changed,
      removed: result.removed,
      restored: result.restored,
      error: result.target.lastError,
    });
    return result;
  }

  /** Approve (pin the definition the server lists now), block, or unblock tools. */
  @Post(':id/tools/review')
  @RequirePermissions('gateway:manage')
  async review(
    @CurrentUser() user: SessionUser,
    @Param('id') id: string,
    @Body() body: GatewayToolReviewInput,
  ): Promise<GatewayTargetView> {
    const { target, names } = await this.targets.review(id, body, user.email);
    if (names.length) {
      const action = body.decision === 'approve' ? 'gateway.tool_approved' : body.decision === 'block' ? 'gateway.tool_blocked' : 'gateway.tool_unblocked';
      await this.record(user, action, target, { tools: names });
    }
    return target;
  }

  private record(user: SessionUser, action: string, view: GatewayTargetView, extra: Record<string, unknown> = {}) {
    return this.audit
      .record({
        actorId: user.id,
        actorEmail: user.email,
        action,
        target: view.id,
        meta: { name: view.name, url: view.url, authType: view.authType, ...extra },
      })
      .catch(() => undefined);
  }
}
