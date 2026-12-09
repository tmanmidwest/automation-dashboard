import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { McpServersService } from '../../assistant/mcp-servers.service';
import { GatewayRedactor } from './gateway-redactor.service';
import { scanResult, visible, type Finding, type ResultScan } from './result-rules';

/** A finding ready to store, before it is tied to a call. */
export type FindingRow = Omit<Prisma.GatewayFindingUncheckedCreateInput, 'id' | 'at'>;

/**
 * Result scanning (docs/mcp-gateway.md, "Result scanning"). Every tool result, from a gateway
 * endpoint or a Computer agent, is scanned for prompt injection, hidden text, data-leaking
 * links and secrets before it is returned. This version only records what it finds ("Log"
 * mode): the result the model gets is never changed. `GATEWAY_RESULT_SCAN=off` turns it off.
 */
@Injectable()
export class GatewayGuardService implements OnModuleInit {
  private readonly logger = new Logger(GatewayGuardService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redactor: GatewayRedactor,
    private readonly targets: McpServersService,
  ) {}

  onModuleInit(): void {
    this.targets.setResultObserver(async ({ serverId, tool, result }) => {
      const names = await this.prisma.gatewayTargetTool
        .findMany({ where: { targetId: serverId, status: { in: ['approved', 'changed'] } }, select: { name: true } })
        .then((r) => r.map((x) => x.name))
        .catch(() => [] as string[]);
      const scan = await this.scan(result as { content?: unknown; structuredContent?: unknown }, names);
      if (!scan?.findings.length) return;
      await this.prisma.gatewayFinding
        .createMany({ data: toRows(scan.findings, { via: 'agent', targetId: serverId, toolName: tool }) })
        .catch((err) => this.logger.warn(`finding write failed: ${String(err)}`));
    });
  }

  enabled(): boolean {
    return (process.env.GATEWAY_RESULT_SCAN ?? '').trim().toLowerCase() !== 'off';
  }

  /** Scans one result. Null when scanning is off or failed (a scan never blocks a call). */
  async scan(result: { content?: unknown; structuredContent?: unknown }, toolNames: string[] = []): Promise<ResultScan | null> {
    if (!this.enabled()) return null;
    try {
      const secrets = await this.redactor.scrubOptions();
      return scanResult(result, { toolNames, secrets });
    } catch (err) {
      this.logger.warn(`result scan failed: ${String(err)}`);
      return null;
    }
  }
}

export function toRows(
  findings: Finding[],
  base: { via: 'endpoint' | 'agent'; endpointId?: string | null; endpointSlug?: string | null; targetId?: string | null; toolName?: string | null; callId?: string | null },
): FindingRow[] {
  return findings.map((f) => ({
    ...base,
    source: 'result',
    category: f.category,
    ruleId: f.ruleId.slice(0, 64),
    severity: f.severity,
    action: 'logged',
    excerpt: visible(f.excerpt.slice(0, 400)),
    count: f.count,
  }));
}
