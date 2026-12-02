import { Module, OnModuleInit } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { SettingsModule } from '../settings/settings.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { SecretsModule } from '../secrets/secrets.module';
import { ConnectorRegistry } from './connector-registry.service';
import { ConnectorInstanceService } from './connector-instance.service';
import { ConnectionMonitorService } from './connection-monitor.service';
import { ResourceMonitorService } from './resource-monitor.service';
import { MetricThresholdMonitorService } from './metric-threshold-monitor.service';
import { JobService } from './job.service';
import { ConsoleService } from './console.service';
import { ConnectorsController } from './connectors.controller';
import { ProxmoxConnector } from './proxmox/proxmox.connector';
import { AwsConnector } from './aws/aws.connector';
import { HomeAssistantConnector } from './home-assistant/home-assistant.connector';
import { CloudflareConnector } from './cloudflare/cloudflare.connector';
import { DockerConnector } from './docker/docker.connector';
import { DockerStackService } from './docker/docker-stack.service';
import { JellyfinConnector } from './jellyfin/jellyfin.connector';
import { NginxProxyManagerConnector } from './nginx-proxy-manager/nginx-proxy-manager.connector';
import { TechnitiumConnector } from './technitium/technitium.connector';
import { UniFiConnector } from './unifi/unifi.connector';
import { PortainerConnector } from './portainer/portainer.connector';
import { NextcloudConnector } from './nextcloud/nextcloud.connector';
import { NpmAuditPollService } from './nginx-proxy-manager/npm-audit-poll.service';
import { BackblazeConnector } from './backblaze/backblaze.connector';
import { AzureConnector } from './azure/azure.connector';
import { O365Connector } from './o365/o365.connector';
import { BackupRunService } from './backblaze/backup-run.service';
import { BackupSchedulerService } from './backblaze/backup-scheduler.service';
import { BackupStateService } from './backblaze/backup-state.service';
import { VmNameService } from './backblaze/vm-name.service';

@Module({
  imports: [SettingsModule, NotificationsModule, SecretsModule, ScheduleModule.forRoot()],
  controllers: [ConnectorsController],
  providers: [
    ConnectorRegistry, ConnectorInstanceService, ConnectionMonitorService, ResourceMonitorService, MetricThresholdMonitorService, JobService, ConsoleService,
    BackupRunService, BackupSchedulerService, BackupStateService, VmNameService,
    DockerStackService, NpmAuditPollService,
  ],
  exports: [ConnectorRegistry, ConnectorInstanceService, ConsoleService, DockerStackService, JobService],
})
export class ConnectorsModule implements OnModuleInit {
  constructor(
    private readonly registry: ConnectorRegistry,
    private readonly backupRuns: BackupRunService,
    private readonly backupState: BackupStateService,
    private readonly vmNames: VmNameService,
    private readonly dockerStacks: DockerStackService,
  ) {}

  /** Register the built-in connectors with the extension host. */
  onModuleInit() {
    this.registry.register(new ProxmoxConnector());
    this.registry.register(new AwsConnector());
    this.registry.register(new HomeAssistantConnector());
    this.registry.register(new CloudflareConnector());
    this.registry.register(new DockerConnector(this.dockerStacks));
    this.registry.register(new JellyfinConnector());
    this.registry.register(new NginxProxyManagerConnector());
    this.registry.register(new TechnitiumConnector());
    this.registry.register(new UniFiConnector());
    // Optional SSH (occ allow-list) shares the Docker hosts' TOFU host-key pins.
    this.registry.register(new NextcloudConnector((ssh) => this.dockerStacks.withHostPin({ ssh, stacksDir: '' }).ssh));
    // Read-only: feeds App Replicator's Import from Portainer (docs/portainer-import.md).
    this.registry.register(new PortainerConnector());
    // Azure + O365 share one Microsoft Entra auth foundation (client-credentials token).
    this.registry.register(new AzureConnector());
    this.registry.register(new O365Connector());
    // The Backblaze connector reads restore history, a durable state mirror, and VM names.
    this.registry.register(new BackblazeConnector(this.backupRuns, this.backupState, this.vmNames));
  }
}
