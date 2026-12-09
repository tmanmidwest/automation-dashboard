import { NotificationsModule } from '../notifications/notifications.module';
import { GatewayHealthService } from './gateway-health.service';
import { Module } from '@nestjs/common';
import { AssistantModule } from '../assistant/assistant.module';
import { AuthModule } from '../auth/auth.module';
import { ToolsModule } from '../tools/tools.module';
import { GatewayTargetsController } from './gateway-targets.controller';
import { GatewayEndpointsController } from './gateway-endpoints.controller';
import { GatewayEndpointsService } from './gateway-endpoints.service';
import { GatewayMcpController } from './gateway-mcp.controller';
import { GatewayAccessService } from './gateway-access.service';
import { GatewayCallersController } from './gateway-callers.controller';
import { GatewayContainersService } from './gateway-containers.service';
import { ConnectorsModule } from '../connectors/connectors.module';
import { AppReplicatorModule } from '../app-replicator/app-replicator.module';
import { SettingsModule } from '../settings/settings.module';
import { McpModule } from '../mcp/mcp.module';
import { GatewayRedactor } from './guard/gateway-redactor.service';
import { GatewayGuardService } from './guard/gateway-guard.service';

/**
 * MCP Gateway (docs/mcp-gateway.md). Targets and tool pinning (PR 1); endpoints, the
 * /gw/<slug>/mcp runtime and the call log (PR 2). The target registry and MCP client live in
 * McpServersService (assistant module), which Computer agents also use. Callers and grants
 * (PR 3): GatewayAccessService. Container targets (PR 5b): GatewayContainersService; the OAuth module imports this one for the consent screen. AuditService and
 * LoggingService come from LoggingModule (global).
 */
@Module({
  imports: [AssistantModule, AuthModule, ToolsModule, NotificationsModule, ConnectorsModule, AppReplicatorModule, SettingsModule, McpModule],
  controllers: [GatewayTargetsController, GatewayEndpointsController, GatewayMcpController, GatewayCallersController],
  providers: [GatewayEndpointsService, GatewayAccessService, GatewayHealthService, GatewayContainersService, GatewayRedactor, GatewayGuardService],
  exports: [GatewayEndpointsService, GatewayAccessService, GatewayRedactor, GatewayGuardService],
})
export class GatewayModule {}
