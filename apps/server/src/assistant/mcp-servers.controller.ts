import { Controller, Get, Param } from '@nestjs/common';
import type { McpServerView } from '@cerebro/shared';
import { RequirePermissions, SessionOnly } from '../auth/decorators';
import { McpServersService } from './mcp-servers.service';

/**
 * MCP servers (gateway targets) as the agent editor sees them: each with only its approved
 * tools. Read-only; targets are added, refreshed and reviewed on the Gateway page
 * (`/api/gateway/targets`, gateway/gateway-targets.controller.ts). Session-only.
 */
@Controller('api/assistant/mcp-servers')
@SessionOnly()
@RequirePermissions('agents:manage')
export class McpServersController {
  constructor(private readonly servers: McpServersService) {}

  @Get()
  list(): Promise<McpServerView[]> {
    return this.servers.list();
  }

  @Get(':id')
  get(@Param('id') id: string): Promise<McpServerView> {
    return this.servers.getView(id);
  }
}
