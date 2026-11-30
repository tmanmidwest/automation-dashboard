import { Body, Controller, Delete, Get, Param, Post, Query } from '@nestjs/common';
import { IsBoolean, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import type { ActNowList, ActNowSummary, ImageFixRun, SessionUser } from '@cerebro/shared';
import { CurrentUser } from '../auth/decorators';
import { AuditService } from '../logging/audit.service';
import { ActNowService } from './act-now.service';
import { ImageFixRunService, type ImageFixBackupPlan } from './image-fix-run.service';
import { RequirePermissions, SessionOnly } from '../auth/decorators';

class SnoozeDto {
  @IsString()
  @MaxLength(500)
  key!: string;

  /** Required unless untilRelease. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(90)
  days?: number;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;

  /** Fix cards: hide until a newer image that clears something is published (at most 180 days). */
  @IsOptional()
  @IsBoolean()
  untilRelease?: boolean;
}

class ImageFixCheckDto {
  @IsString()
  @MaxLength(500)
  key!: string;
}

class ImageFixApplyDto {
  @IsString()
  @MaxLength(500)
  key!: string;

  @IsBoolean()
  backupFirst!: boolean;

  /** Where a stack with no backup set up gets its one-off backup (needed when there is more than one target). */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  targetId?: string;
}

/**
 * Act Now worklist (docs/act-now.md). Open to anyone signed in; each source is read only
 * with its own permission (fabric:read updates, connectors:read posture, backup:read backups).
 */
@Controller('api/act-now')
export class ActNowController {
  constructor(
    private readonly actNow: ActNowService,
    private readonly audit: AuditService,
    private readonly imageFixes: ImageFixRunService,
  ) {}

  /** Fix card: which stacks the Update button would back up first, and whether each has a backup. */
  @Get('image-fix/backups')
  @RequirePermissions('connectors:read')
  imageFixBackups(@Query('key') key: string, @CurrentUser() user: SessionUser): Promise<ImageFixBackupPlan> {
    return this.imageFixes.backupPlan(user, key);
  }

  /** Fix card's Update button: back up (optional), recreate with a fresh pull, rescan. Returns the run to poll. */
  @Post('image-fix/apply')
  @RequirePermissions('connectors:action')
  @SessionOnly()
  applyImageFix(@Body() dto: ImageFixApplyDto, @CurrentUser() user: SessionUser): Promise<ImageFixRun> {
    return this.imageFixes.start(user, dto.key, dto.backupFirst, dto.targetId);
  }

  /** Fix card "Check the new image": scan the newer images for this card now (runs in the background). */
  @Post('image-fix/check')
  @RequirePermissions('connectors:action')
  async checkImageFix(@Body() dto: ImageFixCheckDto, @CurrentUser() user: SessionUser) {
    const r = await this.imageFixes.startCheck(user, dto.key);
    await this.audit.record({ actorId: user.id, actorEmail: user.email, action: 'act-now.image_fix_checked', target: dto.key });
    return r;
  }

  /** Card keys whose check is running. */
  @Get('image-fix/checking')
  @RequirePermissions('connectors:read')
  checking(): { keys: string[] } {
    return { keys: this.imageFixes.checking() };
  }

  @Get('image-fix/runs/:id')
  @RequirePermissions('connectors:read')
  imageFixRun(@Param('id') id: string): ImageFixRun {
    return this.imageFixes.get(id);
  }

  @Get()
  list(@CurrentUser() user: SessionUser, @Query('refresh') refresh?: string): Promise<ActNowList> {
    return this.actNow.list(user, { fresh: refresh === '1' });
  }

  /** Counts and the top three, for the sidebar badge and the Dashboard tile. */
  @Get('summary')
  summary(@CurrentUser() user: SessionUser): Promise<ActNowSummary> {
    return this.actNow.summary(user);
  }

  /** Snooze an update or backup item (needs fabric:manage or backup:write, checked per item). */
  @Post('snooze')
  async snooze(@Body() dto: SnoozeDto, @CurrentUser() user: SessionUser) {
    const r = await this.actNow.snooze(user, dto.key, dto.days, dto.note, dto.untilRelease === true);
    await this.audit.record({ actorId: user.id, actorEmail: user.email, action: 'act-now.snoozed', target: dto.key, meta: { days: dto.days ?? null, untilRelease: dto.untilRelease === true, note: dto.note ?? null } });
    return r;
  }

  @Delete('snooze/:key')
  async unsnooze(@Param('key') key: string, @CurrentUser() user: SessionUser) {
    const r = await this.actNow.unsnooze(user, key);
    await this.audit.record({ actorId: user.id, actorEmail: user.email, action: 'act-now.reopened', target: key });
    return r;
  }
}
