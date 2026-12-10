import { BadRequestException, Body, Controller, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import type {
  CoverageDecisionInput, CoverageEnrollInput, CoverageMachine, CoverageOverview, CoverageSettings, FabricEnrollmentDto,
  HealthFleet, HealthMachine, HealthRange, HealthSeries, HealthSettings, SessionUser,
} from '@cerebro/shared';
import { CurrentUser, RequirePermissions } from '../auth/decorators';
import { HealthService } from './health.service';
import { CoverageService } from './coverage.service';

const RANGES: HealthRange[] = ['1h', '24h', '7d', '30d'];

/** Health monitoring API (docs/health-monitoring.md). Not /api/health — that's the container liveness probe. Reads use fabric:read; changes fabric:manage. */
@Controller('api/machine-health')
export class HealthController {
  constructor(
    private readonly health: HealthService,
    private readonly coverage: CoverageService,
  ) {}

  @Get()
  @RequirePermissions('fabric:read')
  fleet(): Promise<HealthFleet> {
    return this.health.fleet();
  }

  @Get('settings')
  @RequirePermissions('fabric:read')
  getSettings(): HealthSettings {
    return this.health.getSettings();
  }

  @Put('settings')
  @RequirePermissions('fabric:manage')
  updateSettings(@Body() body: Partial<HealthSettings>): Promise<HealthSettings> {
    if (!body || typeof body !== 'object') throw new BadRequestException('Body required.');
    return this.health.updateSettings(body);
  }

  // ── Coverage: machines on the network and whether an agent covers them (docs/health-coverage.md) ──
  // Declared before ':agentId' so "coverage" isn't read as an agent id.

  @Get('coverage')
  @RequirePermissions('fabric:read')
  coverageOverview(): Promise<CoverageOverview> {
    return this.coverage.overview();
  }

  @Post('coverage/refresh')
  @RequirePermissions('fabric:read')
  async coverageRefresh(): Promise<CoverageOverview> {
    await this.coverage.refresh();
    return this.coverage.overview();
  }

  @Put('coverage/settings')
  @RequirePermissions('fabric:manage')
  coverageSettings(@Body() body: Partial<CoverageSettings>): Promise<CoverageSettings> {
    if (!body || typeof body !== 'object') throw new BadRequestException('Body required.');
    return this.coverage.updateSettings(body);
  }

  /** Set (or clear, with decision null) what you decided about a machine. Keys can contain ":" — sent URL-encoded. */
  @Post('coverage/:key/decision')
  @RequirePermissions('fabric:manage')
  coverageDecide(@Param('key') key: string, @Body() body: CoverageDecisionInput, @CurrentUser() user: SessionUser): Promise<CoverageMachine> {
    if (!body || !('decision' in body)) throw new BadRequestException('decision is required (needs_agent, not_needed, later or null).');
    return this.coverage.decide(key, body, user);
  }

  /** Make a pending agent for this machine and return its one-line install commands. */
  @Post('coverage/:key/enroll')
  @RequirePermissions('fabric:manage')
  coverageEnroll(@Param('key') key: string, @Body() body: CoverageEnrollInput, @CurrentUser() user: SessionUser): Promise<{ machine: CoverageMachine; enrollment: FabricEnrollmentDto }> {
    return this.coverage.enroll(key, body ?? {}, user);
  }

  @Get(':agentId')
  @RequirePermissions('fabric:read')
  machine(@Param('agentId') agentId: string): Promise<HealthMachine> {
    return this.health.machine(agentId);
  }

  @Get(':agentId/series')
  @RequirePermissions('fabric:read')
  series(@Param('agentId') agentId: string, @Query('range') range?: string): Promise<HealthSeries> {
    const r = (range ?? '24h') as HealthRange;
    if (!RANGES.includes(r)) throw new BadRequestException(`range must be one of ${RANGES.join(', ')}`);
    return this.health.series(agentId, r);
  }

  /** Set (or clear with null) whether this machine is a server or a workstation. */
  @Patch(':agentId')
  @RequirePermissions('fabric:manage')
  setRole(@Param('agentId') agentId: string, @Body() body: { role?: 'server' | 'workstation' | null }): Promise<HealthMachine> {
    if (!body || !('role' in body)) throw new BadRequestException('role is required (server, workstation or null).');
    return this.health.setRole(agentId, body.role ?? null);
  }

  /** Ask the agent for a fresh sample now. */
  @Post(':agentId/refresh')
  @RequirePermissions('fabric:read')
  refresh(@Param('agentId') agentId: string): { requested: boolean } {
    return this.health.refresh(agentId);
  }
}
