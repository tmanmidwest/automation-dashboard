import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import type { GatewayEndpoint, Prisma } from '@prisma/client';
import type { GatewayGuardAction, GatewayGuardException, GatewayGuardPolicy, GatewayGuardTestResult, GatewayToolDef } from '@cerebro/shared';
import { PrismaService } from '../../prisma/prisma.service';
import { McpServersService } from '../../assistant/mcp-servers.service';
import { SettingsService } from '../../settings/settings.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { GatewayRedactor } from './gateway-redactor.service';
import { scanResult, visible, type Finding, type ResultScan } from './result-rules';
import { applyGuard, cleanExceptions, cleanPolicy, exemptFor, type ActedFinding } from './guard-actions';
import type { ScrubOptions } from './secret-rules';
import { DEF_RULES_VERSION, scanToolDef, type StoredDefFindings } from './def-rules';
import { ToolCatalogService } from '../../tools/tool-catalog.service';
import { BUILTIN_ROLES, type Permission, type SessionUser } from '@cerebro/shared';

/** A finding ready to store, before it is tied to a call. */
export type FindingRow = Omit<Prisma.GatewayFindingUncheckedCreateInput, 'id' | 'at'>;

type ToolResult = { content?: unknown; isError?: boolean; structuredContent?: unknown; [k: string]: unknown };

export interface GuardContext {
  via: 'endpoint' | 'agent';
  /** The endpoint (its policy and exceptions); none for Computer agents. */
  endpoint?: GatewayEndpoint | null;
  /** The name the caller used, and the upstream name (exceptions match either). */
  toolName: string;
  upstreamTool?: string | null;
  targetId?: string | null;
  /** Tools the result could tell the model to call. */
  toolNames: string[];
}

export interface GuardRun {
  result: ToolResult;
  action: GatewayGuardAction;
  scan: ResultScan;
  findings: ActedFinding[];
}

const SETTINGS_KEY = 'gateway.settings';
const CACHE_MS = 30_000;
const NO_PII = { cards: false, ssn: false, phone: false, email: false };

/**
 * Result scanning (docs/mcp-gateway.md, "Result scanning"). Every tool result, from a gateway
 * endpoint or a Computer agent, is scanned for prompt injection, hidden text, data-leaking
 * links and secrets before it is returned, and the policy (the endpoint's, else the gateway
 * default) decides per category: off, log, warn, redact or block. Exceptions leave a tool out of
 * some categories. `GATEWAY_RESULT_SCAN=off` turns scanning off.
 */
@Injectable()
export class GatewayGuardService implements OnModuleInit {
  private readonly logger = new Logger(GatewayGuardService.name);
  private defaults: { policy: GatewayGuardPolicy; exceptions: GatewayGuardException[]; at: number } | null = null;
  /** Alert keys already sent (they carry the date, so this is once a day each). */
  private readonly sent = new Set<string>();

  private once(key: string): boolean {
    if (this.sent.has(key)) return false;
    if (this.sent.size > 5000) this.sent.clear();
    this.sent.add(key);
    return true;
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly redactor: GatewayRedactor,
    private readonly targets: McpServersService,
    private readonly settings: SettingsService,
    private readonly notifications: NotificationsService,
    private readonly catalog: ToolCatalogService,
  ) {}

  /** Names of Cerebro's own tools (as an admin sees them), for tool-shadowing checks. */
  private cerebroNames: string[] | null = null;

  private ownToolNames(): string[] {
    if (this.cerebroNames) return this.cerebroNames;
    try {
      const admin: SessionUser = { id: 'def-scan', email: 'def-scan@cerebro.local', displayName: 'Definition scan', roleSlug: 'admin', roleName: 'Admin', permissions: [...BUILTIN_ROLES.admin.permissions] as Permission[], authProvider: 'local' };
      this.cerebroNames = this.catalog.build(admin).map((t) => t.name);
    } catch (err) {
      this.logger.warn(`could not list Cerebro tools for definition scanning: ${String(err)}`);
      return [];
    }
    return this.cerebroNames;
  }

  defScanEnabled(): boolean {
    return (process.env.GATEWAY_TOOL_SCAN ?? '').trim().toLowerCase() !== 'off';
  }

  /**
   * Definition scanning (tool poisoning) for one target's listed tools. Tool names on other
   * targets and Cerebro's own count as shadowing when a description names them.
   */
  async scanDefs(targetId: string, defs: { name: string; current: GatewayToolDef; approved: GatewayToolDef | null }[]): Promise<Map<string, StoredDefFindings> | null> {
    if (!this.defScanEnabled()) return null;
    const { detect, excerpt } = await this.options();
    const others = await this.prisma.gatewayTargetTool
      .findMany({ where: { targetId: { not: targetId }, status: { not: 'removed' } }, select: { name: true } })
      .then((r) => r.map((x) => x.name))
      .catch(() => [] as string[]);
    const own = new Set(defs.map((d) => d.name));
    const otherToolNames = [...new Set([...others, ...this.ownToolNames()])].filter((n) => !own.has(n));
    const ctx = { otherToolNames, secrets: detect, excerpt };
    const out = new Map<string, StoredDefFindings>();
    for (const d of defs) {
      out.set(d.name, { v: DEF_RULES_VERSION, current: scanToolDef(d.current, ctx), approved: d.approved ? scanToolDef(d.approved, ctx) : null });
    }
    return out;
  }

  onModuleInit(): void {
    this.targets.setDefScanner(({ targetId, defs }) => this.scanDefs(targetId, defs));
    // Computer agents: the gateway default policy and its exceptions (by upstream tool name).
    this.targets.setResultObserver(async ({ serverId, tool, result }) => {
      const names = await this.prisma.gatewayTargetTool
        .findMany({ where: { targetId: serverId, status: { in: ['approved', 'changed'] } }, select: { name: true } })
        .then((r) => r.map((x) => x.name))
        .catch(() => [] as string[]);
      const run = await this.guard(result as ToolResult, { via: 'agent', toolName: tool, upstreamTool: tool, targetId: serverId, toolNames: names });
      if (!run) return result;
      if (run.findings.length) {
        await this.prisma.gatewayFinding
          .createMany({ data: toRows(run.findings, { via: 'agent', targetId: serverId, toolName: tool }) })
          .catch((err) => this.logger.warn(`finding write failed: ${String(err)}`));
        await this.alert(run, { toolName: tool, targetId: serverId, where: 'a Computer agent' });
      }
      return run.result as typeof result;
    });
  }

  enabled(): boolean {
    return (process.env.GATEWAY_RESULT_SCAN ?? '').trim().toLowerCase() !== 'off';
  }

  /** Forget the cached gateway default (after settings change). */
  invalidate(): void {
    this.defaults = null;
  }

  private async gatewayDefaults(): Promise<{ policy: GatewayGuardPolicy; exceptions: GatewayGuardException[] }> {
    if (this.defaults && Date.now() - this.defaults.at < CACHE_MS) return this.defaults;
    const raw = (await this.settings.get<{ guardPolicy?: unknown; guardExceptions?: unknown }>(SETTINGS_KEY).catch(() => undefined)) ?? {};
    this.defaults = { policy: cleanPolicy(raw.guardPolicy), exceptions: cleanExceptions(raw.guardExceptions), at: Date.now() };
    return this.defaults;
  }

  /** The policy and exceptions that apply: the endpoint's own, else the gateway default. */
  async policyFor(endpoint?: GatewayEndpoint | null): Promise<{ policy: GatewayGuardPolicy; exceptions: GatewayGuardException[] }> {
    const d = await this.gatewayDefaults();
    if (!endpoint) return d;
    return {
      policy: endpoint.guardPolicy ? cleanPolicy(endpoint.guardPolicy, d.policy) : d.policy,
      exceptions: cleanExceptions(endpoint.guardExceptions),
    };
  }

  private async options(): Promise<{ detect: ScrubOptions; excerpt: ScrubOptions }> {
    const excerpt = await this.redactor.scrubOptions();
    // Personal data is a call-log matter: results keep it (a CRM returning a client's SSN is
    // doing its job), but stored excerpts are scrubbed like the rest of the call log.
    return { detect: { ...excerpt, pii: NO_PII }, excerpt };
  }

  /**
   * Scans one result and applies the policy. Null when scanning is off or failed: a scan never
   * blocks a call, and on failure the result goes through as it came.
   */
  async guard(result: ToolResult, ctx: GuardContext): Promise<GuardRun | null> {
    if (!this.enabled()) return null;
    try {
      const [{ detect, excerpt }, { policy, exceptions }] = await Promise.all([this.options(), this.policyFor(ctx.endpoint)]);
      const scan = scanResult(result, { toolNames: ctx.toolNames, secrets: detect, excerpt });
      const exempt = exemptFor(exceptions, [ctx.toolName, ctx.upstreamTool]);
      const out = applyGuard(result, scan.findings, policy, exempt, { toolName: ctx.toolName, detect });
      return { result: out.result, action: out.action, scan, findings: out.findings };
    } catch (err) {
      this.logger.warn(`result scan failed: ${String(err)}`);
      return null;
    }
  }

  /** The "Test" box: what the policy would find and do with some text. Nothing is stored. */
  async test(text: string, endpoint: GatewayEndpoint | null, toolNames: string[]): Promise<GatewayGuardTestResult> {
    const { detect, excerpt } = await this.options();
    const { policy } = await this.policyFor(endpoint);
    const scan = scanResult({ content: [{ type: 'text', text }] }, { toolNames, secrets: detect, excerpt });
    const out = applyGuard({ content: [{ type: 'text', text }] }, scan.findings, policy, new Set(), { toolName: 'test', detect });
    const output = (Array.isArray(out.result.content) ? (out.result.content as { text?: string }[]) : []).map((c) => c.text ?? '').join('\n\n');
    return {
      action: out.action,
      findings: out.findings.map((f) => ({ category: f.category, ruleId: f.ruleId, severity: f.severity, action: f.action, count: f.count, excerpt: f.excerpt })),
      output: visible(output).slice(0, 4000),
    };
  }

  /**
   * Alerts: a withheld result (once per tool a day) and medium-or-higher injection or hidden
   * text (once per target and rule a day), through the usual notification dedupe.
   */
  async alert(run: GuardRun, where: { toolName: string; targetId?: string | null; endpointSlug?: string | null; where?: string }): Promise<void> {
    const day = new Date().toISOString().slice(0, 10);
    try {
      const target = where.targetId
        ? (await this.prisma.mcpServer.findUnique({ where: { id: where.targetId }, select: { name: true } }))?.name ?? 'a target'
        : "Cerebro's own tools";
      const via = where.endpointSlug ? `/gw/${where.endpointSlug}/mcp` : where.where ?? 'the gateway';
      const lines = (fs: ActedFinding[]) => fs.slice(0, 8).map((f) => `- ${f.severity} ${f.category} (${f.ruleId}${f.count > 1 ? ` ×${f.count}` : ''}): ${f.excerpt.slice(0, 160)}`);
      if (run.action === 'blocked' && this.once(`gateway:blocked:${where.targetId ?? 'cerebro'}:${where.toolName}:${day}`)) {
        await this.notifications.dispatchAlert('gateway.result_blocked', {
          title: `MCP result withheld: ${where.toolName} on ${target}`,
          body: [`The gateway withheld a result from ${where.toolName} (${target}) via ${via}.`, '', ...lines(run.findings.filter((f) => f.action === 'blocked')), '', 'The tool did run. Details under MCP Gateway → Activity.'].join('\n'),
          dedupeKey: `gateway:blocked:${where.targetId ?? 'cerebro'}:${where.toolName}:${day}`,
        });
      }
      const inj = run.findings.filter((f) => (f.category === 'injection' || f.category === 'hidden_text') && f.severity !== 'low');
      const key = `gateway:injection:${where.targetId ?? 'cerebro'}:${day}`;
      if (inj.length && this.once(key)) {
        const rules = [...new Set(inj.map((f) => f.ruleId.replace(/_/g, ' ')))];
        const did = run.action === 'blocked' ? 'withheld the result' : run.action === 'warned' ? 'warned the model' : run.action === 'redacted' ? 'cleaned the result' : 'only logged it';
        await this.notifications.dispatchAlert('gateway.injection_seen', {
          title: `Possible prompt injection from ${target}: ${rules.slice(0, 3).join(', ')}${rules.length > 3 ? '…' : ''}`,
          body: [
            `A result from ${where.toolName} (${target}) via ${via} contained text aimed at the model. The gateway ${did}.`,
            '',
            ...lines(inj),
            '',
            'If this target should never return text like this, it may be compromised or passing on content from someone else. Details under MCP Gateway → Activity. Further results from this target today are still scanned but not emailed.',
          ].join('\n'),
          dedupeKey: key,
        });
      }
    } catch (err) {
      this.logger.warn(`gateway alert failed: ${String(err)}`);
    }
  }
}

export function toRows(
  findings: (Finding & { action?: string })[],
  base: { via: 'endpoint' | 'agent'; endpointId?: string | null; endpointSlug?: string | null; targetId?: string | null; toolName?: string | null; callId?: string | null },
): FindingRow[] {
  return findings.map((f) => ({
    ...base,
    source: 'result',
    category: f.category,
    ruleId: f.ruleId.slice(0, 64),
    severity: f.severity,
    action: f.action ?? 'logged',
    excerpt: visible(f.excerpt.slice(0, 400)),
    count: f.count,
  }));
}
