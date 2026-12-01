import { Body, Controller, Get, Param, Post, Put, Query } from '@nestjs/common';
import type { SessionUser } from '@cerebro/shared';
import { CurrentUser, RequirePermissions } from '../auth/decorators';
import { PlumbingService } from './plumbing.service';

/**
 * Cerebro plumbing: the socket proxies Cerebro reaches each Docker host through,
 * and their guarded check/update (docs/cerebro-plumbing.md). Check and update run
 * as connector jobs, polled at /api/connectors/instances/:id/jobs/:jobId.
 */
@Controller('api/docker/plumbing')
export class PlumbingController {
  constructor(private readonly plumbing: PlumbingService) {}

  @Get()
  @RequirePermissions('connectors:read')
  overview() {
    return this.plumbing.overview();
  }

  @Get('history')
  @RequirePermissions('connectors:read')
  history(@Query('instanceId') instanceId?: string, @Query('limit') limit?: string) {
    return this.plumbing.history(instanceId || undefined, Number(limit) || 30);
  }

  /** Pull the new image, run it as a test proxy, probe it, put everything back. Changes nothing that runs. */
  @Post('hosts/:instanceId/check')
  @RequirePermissions('connectors:action')
  check(@Param('instanceId') instanceId: string, @CurrentUser() user: SessionUser) {
    return this.plumbing.start(instanceId, { apply: false, actor: user?.email });
  }

  /** The guarded update: canary handoff with automatic rollback. `acceptReview` confirms a Needs-review verdict. */
  @Post('hosts/:instanceId/update')
  @RequirePermissions('connectors:action')
  update(@Param('instanceId') instanceId: string, @Body() body: { acceptReview?: boolean }, @CurrentUser() user: SessionUser) {
    return this.plumbing.start(instanceId, { apply: true, acceptReview: body?.acceptReview === true, actor: user?.email });
  }

  /**
   * Proxy rescue: ask the health agent on the host's machine to bring the proxy
   * back (restore the previous one, start it, or restart it) when Cerebro can't reach the host.
   */
  @Post('hosts/:instanceId/rescue')
  @RequirePermissions('connectors:action')
  rescue(@Param('instanceId') instanceId: string, @CurrentUser() user: SessionUser) {
    return this.plumbing.rescue(instanceId, user?.email);
  }

  /** Pick the health agent that rescues this host (null = match automatically). */
  @Put('hosts/:instanceId/rescue-agent')
  @RequirePermissions('connectors:write')
  setRescueAgent(@Param('instanceId') instanceId: string, @Body() body: { agentId?: string | null }) {
    return this.plumbing.setRescueAgent(instanceId, body?.agentId ? String(body.agentId) : null);
  }

  @Put('policy')
  @RequirePermissions('connectors:write')
  async setPolicy(@Body() body: { policy?: string }) {
    return { policy: await this.plumbing.setPolicy(String(body?.policy ?? '')) };
  }
}
