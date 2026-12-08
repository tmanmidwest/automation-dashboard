import { Module } from '@nestjs/common';
import { ToolsModule } from '../tools/tools.module';
import { McpServerFactory } from './mcp-server.factory';

@Module({
  // ToolsModule exports the shared ToolCatalogService the factory registers from.
  // AuditService + LoggingService come from LoggingModule (global).
  imports: [ToolsModule],
  // /mcp itself is served by the gateway (GatewayMcpController) as an alias of the built-in
  // endpoint; the factory stays for GATEWAY_MCP_ALIAS=off.
  providers: [McpServerFactory],
  exports: [McpServerFactory],
})
export class McpModule {}
