import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import type { PortainerAdoptInput, PortainerAdoptQueueInput, SessionUser } from '@cerebro/shared';
import { CurrentUser, RequirePermissions, SessionOnly } from '../auth/decorators';
import { ReplicatorAdoptService } from './replicator-adopt.service';

/** Adopt a Portainer stack in place (docs/portainer-import.md, step 2). */
@Controller('api/replicator/adopt')
export class ReplicatorAdoptController {
  constructor(private readonly adopt: ReplicatorAdoptService) {}

  /** The checks and what would happen. Changes nothing. */
  @Post('plan')
  @RequirePermissions('replicator:write')
  @SessionOnly()
  plan(@Body() body: { instanceId: string; stackId: number; appId?: string; repoTargetId?: string; destInstanceId?: string | null; copyBinds?: boolean; unmanagedRoutes?: string[] }) {
    return this.adopt.plan(String(body?.instanceId ?? ''), Number(body?.stackId), {
      appId: body?.appId, repoTargetId: body?.repoTargetId, destInstanceId: body?.destInstanceId, copyBinds: !!body?.copyBinds,
      unmanagedRoutes: Array.isArray(body?.unmanagedRoutes) ? body.unmanagedRoutes.map(String) : undefined,
    });
  }

  /** Start: backs up, deletes the stack in Portainer, deploys it with App Replicator. */
  @Post('start')
  @RequirePermissions('replicator:write')
  @SessionOnly()
  start(@Body() body: PortainerAdoptInput & { instanceId: string; stackId: number }, @CurrentUser() user: SessionUser) {
    return this.adopt.start(String(body?.instanceId ?? ''), Number(body?.stackId), body, { actorId: user.id, actorEmail: user.email });
  }

  /** Adopt several stacks one after another (stops at the first failure). */
  @Post('queue')
  @RequirePermissions('replicator:write')
  @SessionOnly()
  queue(@Body() body: PortainerAdoptQueueInput, @CurrentUser() user: SessionUser) {
    return this.adopt.startQueue(body, { actorId: user.id, actorEmail: user.email });
  }

  @Get('runs')
  @RequirePermissions('replicator:read')
  runs(@Query('limit') limit?: string) {
    return this.adopt.listRuns(limit ? Number(limit) : 20);
  }

  @Get('runs/:id')
  @RequirePermissions('replicator:read')
  run(@Param('id') id: string) {
    return this.adopt.getRun(id);
  }

  /** Undo a failed or interrupted adopt: recreate the stack in Portainer (in place) or start the old one again (move). */
  @Post('runs/:id/put-back')
  @RequirePermissions('replicator:write')
  @SessionOnly()
  putBack(@Param('id') id: string, @CurrentUser() user: SessionUser) {
    return this.adopt.putBack(id, { actorId: user.id, actorEmail: user.email });
  }
}
