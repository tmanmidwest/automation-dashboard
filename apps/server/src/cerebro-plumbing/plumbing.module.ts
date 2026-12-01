import { Module } from '@nestjs/common';
import { ConnectorsModule } from '../connectors/connectors.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { SettingsModule } from '../settings/settings.module';
import { PlumbingService } from './plumbing.service';
import { PlumbingController } from './plumbing.controller';

/** Guarded updates of Cerebro's own plumbing (the per-host socket proxies). See docs/cerebro-plumbing.md. */
@Module({
  imports: [ConnectorsModule, NotificationsModule, SettingsModule],
  controllers: [PlumbingController],
  providers: [PlumbingService],
  exports: [PlumbingService],
})
export class PlumbingModule {}
