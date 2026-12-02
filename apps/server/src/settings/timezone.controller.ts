import { Body, Controller, Get, Put } from '@nestjs/common';
import { IsString, MaxLength } from 'class-validator';
import type { AppTimeZoneInfo, SessionUser } from '@cerebro/shared';
import { TimezoneService } from './timezone.service';
import { AuditService } from '../logging/audit.service';
import { CurrentUser, Public, RequirePermissions } from '../auth/decorators';

class TimeZoneDto {
  @IsString() @MaxLength(64) timeZone!: string;
}

/**
 * Cerebro's time zone. Reading is public — a zone name is not sensitive, and the
 * web app loads it before sign-in so even the login page shows local times.
 * Changing it needs settings:write.
 */
@Controller('api/settings/timezone')
export class TimezoneController {
  constructor(
    private readonly tz: TimezoneService,
    private readonly audit: AuditService,
  ) {}

  @Get()
  @Public()
  get(): Promise<AppTimeZoneInfo> {
    return this.tz.info();
  }

  @Put()
  @RequirePermissions('settings:write')
  async put(@Body() dto: TimeZoneDto, @CurrentUser() user: SessionUser): Promise<AppTimeZoneInfo> {
    const before = (await this.tz.info()).timeZone;
    const info = await this.tz.set(dto.timeZone);
    await this.audit.record({ actorId: user.id, actorEmail: user.email, action: 'settings.timezone_changed', target: 'app.timezone', meta: { from: before, to: info.timeZone } });
    return info;
  }
}
