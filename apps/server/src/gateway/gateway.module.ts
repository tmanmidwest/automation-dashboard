import { Module } from '@nestjs/common';
import { AssistantModule } from '../assistant/assistant.module';
import { GatewayTargetsController } from './gateway-targets.controller';

/**
 * MCP Gateway (docs/mcp-gateway.md). PR 1: targets and tool pinning. The target registry and
 * MCP client live in McpServersService (assistant module), which Computer agents also use.
 * AuditService comes from LoggingModule (global).
 */
@Module({
  imports: [AssistantModule],
  controllers: [GatewayTargetsController],
})
export class GatewayModule {}
