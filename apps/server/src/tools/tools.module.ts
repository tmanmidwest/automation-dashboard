import { TopologyModule } from '../topology/topology.module';
import { Module } from '@nestjs/common';
import { ConnectorsModule } from '../connectors/connectors.module';
import { MonitorsModule } from '../monitors/monitors.module';
import { TimelineModule } from '../timeline/timeline.module';
import { AutomationsModule } from '../automations/automations.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { AppReplicatorModule } from '../app-replicator/app-replicator.module';
import { StackBackupModule } from '../stack-backup/stack-backup.module';
import { OsUpdatesModule } from '../os-updates/os-updates.module';
import { ActNowModule } from '../act-now/act-now.module';
import { HealthModule } from '../health/health.module';
import { ToolCatalogService } from './tool-catalog.service';

/**
 * The shared tool catalog — the single source of truth for the tools both the MCP
 * server and the in-app assistant expose. Imports the same service modules the tool
 * bodies call into. See docs/assistant-computer.md.
 */
@Module({
  imports: [ConnectorsModule, MonitorsModule, TimelineModule, AutomationsModule, NotificationsModule, AppReplicatorModule, StackBackupModule, OsUpdatesModule, ActNowModule, TopologyModule, HealthModule],
  providers: [ToolCatalogService],
  exports: [ToolCatalogService],
})
export class ToolsModule {}
