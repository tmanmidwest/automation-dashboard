import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ServeStaticModule } from '@nestjs/serve-static';
import { join } from 'path';

import { PrismaModule } from './prisma/prisma.module';
import { CommonModule } from './common/common.module';
import { LoggingModule } from './logging/logging.module';
import { SettingsModule } from './settings/settings.module';
import { AuthModule } from './auth/auth.module';
import { ProvidersModule } from './providers/providers.module';
import { UsersModule } from './users/users.module';
import { AccountModule } from './account/account.module';
import { TokensModule } from './tokens/tokens.module';
import { MailModule } from './mail/mail.module';
import { NotificationsModule } from './notifications/notifications.module';
import { ConnectorsModule } from './connectors/connectors.module';
import { MonitorsModule } from './monitors/monitors.module';
import { VersionModule } from './version/version.module';
import { SeedModule } from './seed/seed.module';
import { McpModule } from './mcp/mcp.module';
import { OAuthModule } from './oauth/oauth.module';
import { TimelineModule } from './timeline/timeline.module';
import { SecretsModule } from './secrets/secrets.module';
import { SecretsRevealModule } from './secrets/secrets-reveal.module';
import { AutomationsModule } from './automations/automations.module';
import { DockerFleetModule } from './docker-fleet/docker-fleet.module';
import { PlumbingModule } from './cerebro-plumbing/plumbing.module';
import { SystemBackupModule } from './system-backup/system-backup.module';
import { StackBackupModule } from './stack-backup/stack-backup.module';
import { StackMigrateModule } from './stack-migrate/stack-migrate.module';
import { ReplicatorAdoptModule } from './replicator-adopt/replicator-adopt.module';
import { SearchModule } from './search/search.module';
import { AppReplicatorModule } from './app-replicator/app-replicator.module';
import { FabricModule } from './fabric/fabric.module';
import { HealthModule } from './health/health.module';
import { OsUpdatesModule } from './os-updates/os-updates.module';
import { ToolsModule } from './tools/tools.module';
import { AssistantModule } from './assistant/assistant.module';
import { GatewayModule } from './gateway/gateway.module';
import { TopologyModule } from './topology/topology.module';
import { ActNowModule } from './act-now/act-now.module';

import { SessionAuthGuard } from './auth/auth.guard';
import { PermissionsGuard } from './auth/permissions.guard';

@Module({
  imports: [
    // Serve the built React UI. API routes are excluded so controllers win.
    ServeStaticModule.forRoot({
      rootPath: join(__dirname, '..', 'public'),
      // Exclude API/MCP/OAuth routes so controllers win over the SPA.
      exclude: ['/api/{*path}', '/mcp', '/gw/{*path}', '/oauth/{*path}', '/.well-known/{*path}'],
    }),
    PrismaModule,
    CommonModule,
    LoggingModule,
    SettingsModule,
    AuthModule,
    ProvidersModule,
    UsersModule,
    AccountModule,
    TokensModule,
    MailModule,
    NotificationsModule,
    ConnectorsModule,
    MonitorsModule,
    VersionModule,
    SeedModule,
    McpModule,
    OAuthModule,
    TimelineModule,
    SecretsModule,
    SecretsRevealModule,
    AutomationsModule,
    DockerFleetModule,
    PlumbingModule,
    SystemBackupModule,
    StackBackupModule,
    StackMigrateModule,
    ReplicatorAdoptModule,
    SearchModule,
    AppReplicatorModule,
    FabricModule,
    HealthModule,
    OsUpdatesModule,
    ToolsModule,
    AssistantModule,
    GatewayModule,
    TopologyModule,
    ActNowModule,
  ],
  providers: [
    // Order matters: authenticate first, then check permissions.
    { provide: APP_GUARD, useClass: SessionAuthGuard },
    { provide: APP_GUARD, useClass: PermissionsGuard },
  ],
})
export class AppModule {}
