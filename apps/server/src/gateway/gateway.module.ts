import { Module } from '@nestjs/common';
import { AssistantModule } from '../assistant/assistant.module';
import { AuthModule } from '../auth/auth.module';
import { ToolsModule } from '../tools/tools.module';
import { GatewayTargetsController } from './gateway-targets.controller';
import { GatewayEndpointsController } from './gateway-endpoints.controller';
import { GatewayEndpointsService } from './gateway-endpoints.service';
import { GatewayMcpController } from './gateway-mcp.controller';

/**
 * MCP Gateway (docs/mcp-gateway.md). Targets and tool pinning (PR 1); endpoints, the
 * /gw/<slug>/mcp runtime and the call log (PR 2). The target registry and MCP client live in
 * McpServersService (assistant module), which Computer agents also use. AuditService and
 * LoggingService come from LoggingModule (global).
 */
@Module({
  imports: [AssistantModule, AuthModule, ToolsModule],
  controllers: [GatewayTargetsController, GatewayEndpointsController, GatewayMcpController],
  providers: [GatewayEndpointsService],
})
export class GatewayModule {}
