import { Body, Controller, Delete, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { CurrentUser, RequirePermissions, SessionOnly } from '../auth/decorators';
import { ReplicatorService } from './replicator.service';
import { DeploymentService } from './deployment.service';
import { IngressService } from './ingress.service';
import { UpdateCheckService } from './update-check.service';
import { RemovedDeploymentsService } from './removed-deployments.service';
import { PortainerImportService } from './portainer-import.service';
import type {
  SessionUser, IntrospectRepoInput, RegisterAppInput, DeployInput, RedeployInput, AddIngressInput,
  PortainerDraftInput, PortainerRegisterInput,
} from '@cerebro/shared';

/**
 * App Replicator: register Git-repo apps and deploy them as isolated instances
 * onto a Docker host. Write routes are session-only (deploying runs infra — never
 * a bearer-token capability). See docs/app-replicator.md.
 */
@Controller('api/replicator')
export class AppReplicatorController {
  constructor(
    private readonly replicator: ReplicatorService,
    private readonly deployments: DeploymentService,
    private readonly ingress: IngressService,
    private readonly updates: UpdateCheckService,
    private readonly removed: RemovedDeploymentsService,
    private readonly portainer: PortainerImportService,
  ) {}

  // ── Catalog ──
  @Get('apps')
  @RequirePermissions('replicator:read')
  listApps() {
    return this.replicator.listApps();
  }

  @Get('apps/:id')
  @RequirePermissions('replicator:read')
  getApp(@Param('id') id: string) {
    return this.replicator.getApp(id);
  }

  @Post('introspect')
  @RequirePermissions('replicator:write')
  @SessionOnly()
  introspect(@Body() body: IntrospectRepoInput) {
    return this.replicator.introspect(body);
  }

  @Post('apps')
  @RequirePermissions('replicator:write')
  @SessionOnly()
  register(@Body() body: RegisterAppInput) {
    return this.replicator.registerApp(body);
  }

  @Patch('apps/:id')
  @RequirePermissions('replicator:write')
  @SessionOnly()
  update(@Param('id') id: string, @Body() body: Partial<RegisterAppInput>) {
    return this.replicator.updateApp(id, body);
  }

  @Post('apps/:id/refresh-schema')
  @RequirePermissions('replicator:write')
  @SessionOnly()
  refreshSchema(@Param('id') id: string) {
    return this.replicator.refreshSchema(id);
  }

  @Delete('apps/:id')
  @RequirePermissions('replicator:write')
  @SessionOnly()
  async removeApp(@Param('id') id: string) {
    await this.replicator.removeApp(id);
    return { ok: true };
  }

  // ── Import from Portainer (docs/portainer-import.md) ──
  @Get('import/portainer/stacks')
  @RequirePermissions('replicator:read')
  portainerStacks() {
    return this.portainer.list();
  }

  /** Read + map one stack into a draft app for review. Writes nothing. */
  @Post('import/portainer/:instanceId/stacks/:stackId/draft')
  @RequirePermissions('replicator:write')
  @SessionOnly()
  portainerDraft(@Param('instanceId') instanceId: string, @Param('stackId') stackId: string, @Body() body: PortainerDraftInput) {
    return this.portainer.draft(instanceId, Number(stackId), body ?? {});
  }

  @Post('import/portainer/:instanceId/stacks/:stackId/register')
  @RequirePermissions('replicator:write')
  @SessionOnly()
  portainerRegister(
    @Param('instanceId') instanceId: string, @Param('stackId') stackId: string,
    @Body() body: PortainerRegisterInput, @CurrentUser() user: SessionUser,
  ) {
    return this.portainer.register(instanceId, Number(stackId), body, { actorId: user.id, actorEmail: user.email });
  }

  // ── Targets / deploy planning ──
  @Get('targets')
  @RequirePermissions('replicator:read')
  targets() {
    return this.replicator.listTargets();
  }

  @Post('apps/:id/plan')
  @RequirePermissions('replicator:read')
  async plan(@Param('id') id: string, @Body() body: { dockerInstanceId: string }) {
    const app = await this.replicator.getApp(id);
    return this.deployments.targetInfo(body.dockerInstanceId, app.variables);
  }

  // ── Deployments ──
  @Get('deployments')
  @RequirePermissions('replicator:read')
  listAll() {
    return this.deployments.listAll();
  }

  @Get('apps/:id/deployments')
  @RequirePermissions('replicator:read')
  listForApp(@Param('id') id: string) {
    return this.deployments.listForApp(id);
  }

  @Post('apps/:id/deploy')
  @RequirePermissions('replicator:write')
  @SessionOnly()
  deploy(@Param('id') id: string, @Body() body: DeployInput, @CurrentUser() user: SessionUser) {
    return this.deployments.deploy(id, body, { actorId: user.id, actorEmail: user.email });
  }

  @Get('deployments/:id/env')
  @RequirePermissions('replicator:read')
  env(@Param('id') id: string) {
    return this.deployments.envView(id);
  }

  @Get('deployments/:id/env/drift')
  @RequirePermissions('replicator:read')
  envDrift(@Param('id') id: string) {
    return this.deployments.envDrift(id);
  }

  @Post('deployments/:id/redeploy')
  @RequirePermissions('replicator:write')
  @SessionOnly()
  redeploy(@Param('id') id: string, @Body() body: RedeployInput, @CurrentUser() user: SessionUser) {
    return this.deployments.redeploy(id, body ?? {}, { actorId: user.id, actorEmail: user.email });
  }

  @Get('deployments/:id/check-update')
  @RequirePermissions('replicator:read')
  checkUpdate(@Param('id') id: string) {
    return this.updates.checkOne(id);
  }

  /** Recompute "update available" across all deployments (manual refresh). */
  @Post('updates/check')
  @RequirePermissions('replicator:read')
  async checkUpdates() {
    const changed = await this.updates.checkAll();
    return { changed };
  }

  @Delete('deployments/:id')
  @RequirePermissions('replicator:write')
  @SessionOnly()
  remove(@Param('id') id: string, @Query('now') now: string | undefined, @CurrentUser() user: SessionUser) {
    // Starts the delayed-deletion hold (default 3 min); `?now=true` skips the wait.
    return this.deployments.requestRemove(id, { actorId: user.id, actorEmail: user.email }, { immediate: now === 'true' || now === '1' });
  }

  @Post('deployments/:id/cancel-delete')
  @RequirePermissions('replicator:write')
  @SessionOnly()
  cancelRemove(@Param('id') id: string, @CurrentUser() user: SessionUser) {
    return this.deployments.cancelRemove(id, { actorId: user.id, actorEmail: user.email });
  }

  // ── Recently removed (restore) ──
  @Get('removed')
  @RequirePermissions('replicator:read')
  listRemoved(@Query('checkVolumes') checkVolumes?: string) {
    return this.removed.list({ checkVolumes: checkVolumes !== 'false' });
  }

  @Post('removed/:id/restore')
  @RequirePermissions('replicator:write')
  @SessionOnly()
  restoreRemoved(@Param('id') id: string, @CurrentUser() user: SessionUser) {
    return this.removed.restore(id, { actorId: user.id, actorEmail: user.email });
  }

  @Delete('removed/:id')
  @RequirePermissions('replicator:write')
  @SessionOnly()
  forgetRemoved(@Param('id') id: string, @CurrentUser() user: SessionUser) {
    return this.removed.forget(id, { actorId: user.id, actorEmail: user.email });
  }

  // ── Ingress (Phase 2) ──
  @Get('ingress/targets')
  @RequirePermissions('replicator:read')
  ingressTargets() {
    return this.ingress.listTargets();
  }

  @Get('ingress/tunnels')
  @RequirePermissions('replicator:read')
  ingressTunnels(@Query('instanceId') instanceId: string) {
    return this.ingress.listTunnels(instanceId);
  }

  @Get('ingress/certs')
  @RequirePermissions('replicator:read')
  ingressCerts(@Query('instanceId') instanceId: string) {
    return this.ingress.listCerts(instanceId);
  }

  @Get('deployments/:id/ingress')
  @RequirePermissions('replicator:read')
  listIngress(@Param('id') id: string) {
    return this.ingress.listForDeployment(id);
  }

  /** Existing Cloudflare/NPM routes (made outside App Replicator) that point at this deployment. */
  @Get('deployments/:id/ingress/found')
  @RequirePermissions('replicator:read')
  foundIngress(@Param('id') id: string) {
    return this.ingress.findForDeployment(id);
  }

  /** Take found routes over as this deployment's routes (by key from /ingress/found). */
  @Post('deployments/:id/ingress/link')
  @RequirePermissions('replicator:write')
  @SessionOnly()
  linkIngress(@Param('id') id: string, @Body() body: { keys?: string[] }, @CurrentUser() user: SessionUser) {
    return this.ingress.linkByKeys(id, Array.isArray(body?.keys) ? body.keys.map(String) : [], { actorId: user.id, actorEmail: user.email });
  }

  @Post('deployments/:id/ingress')
  @RequirePermissions('replicator:write')
  @SessionOnly()
  addIngress(@Param('id') id: string, @Body() body: AddIngressInput, @CurrentUser() user: SessionUser) {
    return this.ingress.add(id, body, { actorId: user.id, actorEmail: user.email });
  }

  @Delete('ingress/:ingressId')
  @RequirePermissions('replicator:write')
  @SessionOnly()
  removeIngress(@Param('ingressId') ingressId: string, @CurrentUser() user: SessionUser) {
    return this.ingress.remove(ingressId, { actorId: user.id, actorEmail: user.email });
  }
}
