import { Module } from '@nestjs/common';
import { SettingsService } from './settings.service';
import { ViewscreenController } from './viewscreen.controller';
import { TimezoneController } from './timezone.controller';
import { TimezoneService } from './timezone.service';

@Module({
  controllers: [ViewscreenController, TimezoneController],
  providers: [SettingsService, TimezoneService],
  exports: [SettingsService, TimezoneService],
})
export class SettingsModule {}
