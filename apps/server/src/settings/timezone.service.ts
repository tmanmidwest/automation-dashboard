import { BadRequestException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { CronTime } from 'cron';
import type { AppTimeZoneInfo } from '@cerebro/shared';
import { SettingsService } from './settings.service';
import {
  TIMEZONE_SETTING_KEY,
  applyTimeZone,
  currentTimeZone,
  envTimeZone,
  formatOffset,
  isValidTimeZone,
  zoneAbbrev,
  zoneOffsetMinutes,
} from '../common/timezone';

/**
 * Owns Cerebro's time zone (see common/timezone.ts). Loads the saved zone before
 * any @Cron job is mounted (onModuleInit runs before onApplicationBootstrap), and
 * on a change re-times every cron job so fixed jobs like the 02:30 retention pass
 * move to the new zone without a restart.
 */
@Injectable()
export class TimezoneService implements OnModuleInit {
  private readonly logger = new Logger(TimezoneService.name);

  constructor(
    private readonly settings: SettingsService,
    private readonly scheduler: SchedulerRegistry,
  ) {}

  async onModuleInit(): Promise<void> {
    const saved = await this.settings.get<string>(TIMEZONE_SETTING_KEY).catch(() => undefined);
    const tz = isValidTimeZone(saved) ? saved : envTimeZone().timeZone;
    applyTimeZone(tz);
    this.logger.log(`Schedules run in ${tz} (${zoneAbbrev()}, ${formatOffset(zoneOffsetMinutes())}).`);
  }

  async info(): Promise<AppTimeZoneInfo> {
    const saved = await this.settings.get<string>(TIMEZONE_SETTING_KEY).catch(() => undefined);
    const env = envTimeZone();
    const now = new Date();
    return {
      timeZone: currentTimeZone(),
      source: isValidTimeZone(saved) ? 'setting' : env.source,
      abbreviation: zoneAbbrev(now),
      offset: formatOffset(zoneOffsetMinutes(now)),
      now: now.toISOString(),
    };
  }

  async set(tz: string): Promise<AppTimeZoneInfo> {
    const clean = tz?.trim();
    if (!isValidTimeZone(clean)) throw new BadRequestException(`"${tz}" isn't a time zone this server knows. Use a name like America/Chicago.`);
    await this.settings.set(TIMEZONE_SETTING_KEY, clean);
    applyTimeZone(clean);
    this.retimeCronJobs();
    this.logger.log(`Time zone changed: schedules now run in ${clean}.`);
    return this.info();
  }

  /** A CronTime fixes its zone when built, so rebuild each one from its expression. */
  private retimeCronJobs(): void {
    for (const [name, job] of this.scheduler.getCronJobs()) {
      const source = job.cronTime.source;
      if (typeof source !== 'string') continue; // one-shot Date jobs are absolute instants
      try {
        job.setTime(new CronTime(source));
      } catch (e) {
        this.logger.warn(`Could not re-time cron job ${name}: ${e instanceof Error ? e.message : e}`);
      }
    }
  }
}
