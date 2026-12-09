import { All, Controller, Param, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { GatewayEndpoint, GatewayGrant } from '@prisma/client';
import type { GatewayGuardAction, SessionUser } from '@cerebro/shared';
import { AuditService } from '../logging/audit.service';
import { LoggingService } from '../logging/logging.service';
import { McpServersService, TargetUnavailableError } from '../assistant/mcp-servers.service';
import { GatewayEndpointsService, type RuntimeTool } from './gateway-endpoints.service';
import { argsPreview, grantHides, MinuteLimiter } from './tool-resolution';
import { GatewayAccessService } from './gateway-access.service';
import { McpServerFactory } from '../mcp/mcp-server.factory';
import { GatewayRedactor } from './guard/gateway-redactor.service';
import { GatewayGuardService, toRows, type FindingRow } from './guard/gateway-guard.service';

type ToolResult = { content: { type: string; text?: string; [k: string]: unknown }[]; isError?: boolean; structuredContent?: unknown };

interface CallCtx {
  endpoint: GatewayEndpoint;
  user: SessionUser;
  principalType: string;
  principalId: string;
  tokenId?: string;
  clientId?: string;
  ip: string | null;
  userAgent: string | null;
  /** The caller's grant on the endpoint, once found. */
  grant?: GatewayGrant;
}

/**
 * The gateway's MCP endpoints, `/gw/<slug>/mcp` (docs/mcp-gateway.md, "Request path").
 * Stateless Streamable HTTP: a fresh low-level MCP server per request, listing and calling
 * the endpoint's resolved tools. Cerebro tools run in-process as the caller; upstream tools
 * go through McpServersService (pinned definitions only).
 *
 * Who may connect: the global auth guard has resolved the caller from a session, API token,
 * OAuth token or machine client, and the caller needs an active grant on the endpoint
 * (GatewayAccessService). The grant can narrow the tools further; Cerebro's own tools stay
 * limited to the credential's scopes.
 *
 * `/mcp` (PR 6) is an alias of the built-in endpoint: same tools, but with grants, the call log,
 * health and the confirm gate of the gateway. `GATEWAY_MCP_ALIAS=off` puts back the old direct
 * handler (scopes only, no grant needed) as a way back.
 */
@Controller()
export class GatewayMcpController {
  private readonly limiter = new MinuteLimiter();

  constructor(
    private readonly endpoints: GatewayEndpointsService,
    private readonly targets: McpServersService,
    private readonly access: GatewayAccessService,
    private readonly audit: AuditService,
    private readonly logging: LoggingService,
    private readonly legacy: McpServerFactory,
    private readonly redactor: GatewayRedactor,
    private readonly guard: GatewayGuardService,
  ) {}

  @All('gw/:slug/mcp')
  async handle(@Param('slug') slug: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    await this.serve(await this.endpoints.findBySlug(slug), `/gw/${slug}/mcp`, req, res);
  }

  /** `/mcp`: the built-in endpoint under its old address, so existing clients keep working. */
  @All('mcp')
  async handleAlias(@Req() req: Request, @Res() res: Response): Promise<void> {
    if ((process.env.GATEWAY_MCP_ALIAS ?? '').trim().toLowerCase() === 'off') return this.serveLegacy(req, res);
    await this.serve(await this.endpoints.findBuiltIn(), '/mcp', req, res);
  }

  private async serve(endpoint: GatewayEndpoint | null, path: string, req: Request, res: Response): Promise<void> {
    const user = req.user as SessionUser;
    const body = req.body as { method?: string; id?: unknown } | undefined;
    const method = typeof body?.method === 'string' ? body.method : req.method;
    const ua = req.headers['user-agent'];
    const slug = endpoint?.slug ?? path;

    const principalId = req.apiTokenId ?? req.oauthClientId ?? user.id;
    const ctx: CallCtx | null = endpoint
      ? {
          endpoint,
          user,
          principalType: req.machineClient ? 'machine' : req.apiTokenId ? 'token' : req.oauthClientId ? 'oauth' : (req.principalType ?? 'session'),
          principalId,
          tokenId: req.apiTokenId,
          clientId: req.oauthClientId,
          ip: req.ip ?? null,
          userAgent: typeof ua === 'string' ? ua.slice(0, 200) : null,
        }
      : null;

    if (!endpoint || !ctx) {
      res.status(404).json({ error: `No gateway endpoint at ${path}.` });
      return;
    }
    const deny = async (status: number, reason: string, message: string) => {
      await this.log(ctx, { method, decision: 'denied', denyReason: reason, errorText: message });
      this.logging.warn('gateway', `Refused ${method} on ${path}: ${message}`, { user: user.email, principal: ctx.principalType });
      res.status(status).json({ jsonrpc: '2.0', id: body?.id ?? null, error: { code: -32001, message } });
    };
    if (!endpoint.enabled) return deny(403, 'endpoint_disabled', `The gateway endpoint "${slug}" is turned off${path === '/mcp' ? ' (/mcp is its other address)' : ''}.`);

    // Deny by default: the caller needs an active grant on this endpoint.
    const found = await this.access.resolveCaller(endpoint, req);
    if (!found.ok) return deny(403, found.reason, found.message);
    ctx.user = found.caller.user;
    ctx.grant = found.caller.grant;
    ctx.principalType = found.caller.principalType;
    ctx.principalId = found.caller.principalId;

    const server = this.buildServer(ctx);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      transport.close().catch(() => undefined);
      server.close().catch(() => undefined);
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  }

  /** The pre-gateway /mcp handler: Cerebro's tools limited by the credential's scopes, no grant. */
  private async serveLegacy(req: Request, res: Response): Promise<void> {
    const user = req.user as SessionUser;
    if (req.machineClient) {
      res.status(403).json({ error: 'Machine clients can use /mcp only through the gateway.' });
      return;
    }
    const body = req.body as { method?: string } | undefined;
    this.logging.info('mcp', `request: ${body?.method ?? req.method}`, {
      user: user.email, principal: req.principalType, tokenId: req.apiTokenId, clientId: req.oauthClientId,
    });
    const server = this.legacy.build(user, { tokenId: req.apiTokenId, oauthClientId: req.oauthClientId });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      transport.close().catch(() => undefined);
      server.close().catch(() => undefined);
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  }

  private buildServer(ctx: CallCtx): Server {
    const { endpoint } = ctx;
    const server = new Server(
      { name: `cerebro-gw-${endpoint.slug}`, version: '1.0.0' },
      { capabilities: { tools: {} }, ...(endpoint.instructions ? { instructions: endpoint.instructions } : {}) },
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const started = Date.now();
      const { runtime } = await this.endpoints.resolve(endpoint, ctx.user);
      const tools = [...runtime.entries()].filter(([, t]) => !this.hiddenByGrant(ctx, t)).map(([name, t]) => ({
        name,
        description: t.resolved.description,
        inputSchema: t.inputSchema as { type: 'object'; [k: string]: unknown },
        annotations: { readOnlyHint: t.resolved.readOnly, destructiveHint: t.resolved.destructive },
      }));
      await this.log(ctx, { method: 'tools/list', decision: 'allowed', latencyMs: Date.now() - started, resBytes: JSON.stringify(tools).length });
      return { tools };
    });

    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const started = Date.now();
      const name = request.params.name;
      const args = (request.params.arguments ?? {}) as Record<string, unknown>;
      const reqBytes = JSON.stringify(args).length;
      const base = { method: 'tools/call', toolName: name, reqBytes };

      const refuse = async (reason: string, text: string, extra: Record<string, unknown> = {}): Promise<ToolResult> => {
        await this.log(ctx, { ...base, ...extra, decision: 'denied', denyReason: reason, errorText: text, latencyMs: Date.now() - started });
        return { isError: true, content: [{ type: 'text', text }] };
      };

      const limit = ctx.grant?.rateLimitPerMin ?? endpoint.rateLimitPerMin;
      if (!this.limiter.allow(`${endpoint.id}:${ctx.principalType}:${ctx.principalId}`, limit)) {
        return refuse('rate_limited', `Refused: more than ${limit} calls a minute on this endpoint. Wait a moment and retry.`);
      }

      const { runtime } = await this.endpoints.resolve(endpoint, ctx.user);
      const tool = runtime.get(name);
      if (!tool) return refuse('unknown_tool', `Unknown tool "${name}" on this endpoint.`);
      const hidden = this.hiddenByGrant(ctx, tool);
      if (hidden) {
        const why = hidden === 'read_only_grant' ? 'your access to this endpoint is read-only' : 'your grant on this endpoint does not include it';
        return refuse('grant_denies', `Refused: "${name}" is not available to you (${why}).`, { targetId: tool.binding.targetId, upstreamTool: tool.resolved.toolName });
      }

      const targetId = tool.binding.targetId;
      const extra = { targetId, upstreamTool: tool.resolved.toolName, argsPreview: argsPreview(args, tool.cerebro?.redactKeys) };
      const { confirm, ...rest } = args;
      if (tool.resolved.confirm && confirm !== true) {
        return refuse('needs_confirm', `Refused: "${name}" changes state. Re-call with confirm: true to proceed. (${tool.resolved.description.slice(0, 300)})`, extra);
      }
      // Pass `confirm` upstream only when the upstream tool declares it itself.
      const upstreamArgs = tool.upstream && hasOwnConfirm(tool.upstream.inputSchema) ? args : rest;

      try {
        const result = tool.cerebro ? await this.runCerebro(ctx, tool, rest) : await this.runUpstream(ctx, tool, upstreamArgs);
        // Result scanning (watch-only): the whole result, before the size cut, is checked for
        // injection, hidden text, leaking links and secrets. Findings are recorded; the result
        // the caller gets is unchanged.
        const toolNames = [...new Set([...runtime.keys(), ...[...runtime.values()].map((t) => t.resolved.toolName)])];
        // list_gateway_findings returns the excerpts scanning already flagged; scanning it again
        // would only record the same findings once more.
        const run = tool.cerebro && SCAN_SKIP.has(tool.cerebro.name)
          ? null
          : await this.guard.guard(result, { via: 'endpoint', endpoint, toolName: name, upstreamTool: tool.resolved.toolName, targetId, toolNames });
        // A withheld result is logged as allowed (the tool ran); guardAction says it was blocked.
        const limited = limitResult((run?.result ?? result) as ToolResult, endpoint.maxResultBytes);
        const resBytes = JSON.stringify(limited.content).length;
        const blocked = run?.action === 'blocked';
        const errorText = limited.isError && !blocked ? firstText(limited).slice(0, 1000) : blocked ? 'Result withheld by result scanning.' : null;
        const findings = run?.findings.length ? toRows(run.findings, { via: 'endpoint', targetId, toolName: name }) : [];
        const severity = run?.findings.reduce<string | null>((a, f) => (a === 'high' || f.severity === 'high' ? 'high' : a === 'medium' || f.severity === 'medium' ? 'medium' : 'low'), null) ?? null;
        await this.log(
          ctx,
          {
            ...base, ...extra, decision: limited.isError && !blocked ? 'error' : 'allowed', errorText, latencyMs: Date.now() - started, resBytes,
            ...(run ? { guardAction: run.action, findingCount: findings.length, findingSeverity: severity } : {}),
          },
          findings,
        );
        if (run?.findings.length) void this.guard.alert(run, { toolName: name, targetId, endpointSlug: endpoint.slug });
        return limited;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const unavailable = err instanceof TargetUnavailableError;
        await this.log(ctx, { ...base, ...extra, decision: 'error', ...(unavailable ? { denyReason: 'target_unavailable' } : {}), errorText: message.slice(0, 1000), latencyMs: Date.now() - started });
        if (!unavailable) {
          const scrubbed = await this.redactor.scrubber().then((sc) => sc.text(message)).catch(() => '[message not shown: redaction failed]');
          this.logging.warn('gateway', `tool ${name} on /gw/${endpoint.slug}/mcp failed: ${scrubbed}`, { user: ctx.user.email });
        }
        return { isError: true, content: [{ type: 'text', text: `Error: ${message}` }] };
      }
    });

    return server;
  }

  private hiddenByGrant(ctx: CallCtx, t: RuntimeTool) {
    return ctx.grant ? grantHides(ctx.grant, { exposedName: t.resolved.exposedName, readOnly: t.resolved.readOnly }) : null;
  }

  /** A Cerebro catalog tool, validated against its zod shape, run as the caller. */
  private async runCerebro(ctx: CallCtx, tool: RuntimeTool, args: Record<string, unknown>): Promise<ToolResult> {
    const t = tool.cerebro!;
    const parsed = z.object(t.inputSchema).safeParse(args);
    if (!parsed.success) {
      return { isError: true, content: [{ type: 'text', text: `Invalid arguments: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}` }] };
    }
    const data = await t.run(parsed.data as Record<string, unknown>);
    if (t.kind === 'action') {
      const meta: Record<string, unknown> = { ...(parsed.data as Record<string, unknown>) };
      for (const key of t.redactKeys ?? []) delete meta[key];
      const target = String(meta.resourceId ?? meta.monitorId ?? meta.ruleId ?? meta.operationId ?? meta.jobId ?? meta.instanceId ?? meta.deploymentId ?? meta.appId ?? '');
      // Secrets in argument values (not only under secret-named keys) stay out of the audit trail.
      const safeMeta = await this.redactor.scrubber().then((sc) => sc.deep(meta)).catch(() => ({ arguments: '[not stored: redaction failed]' }));
      await this.audit
        .record({
          actorId: ctx.user.id,
          actorEmail: ctx.user.email,
          action: `mcp.${t.name}`,
          target: target || null,
          meta: { ...safeMeta, via: 'gateway', endpoint: ctx.endpoint.slug, tokenId: ctx.tokenId, oauthClientId: ctx.clientId },
        })
        .catch(() => undefined);
    }
    return { content: [{ type: 'text', text: JSON.stringify(data) }] };
  }

  /** An upstream tool. State-changing calls go to the audit trail (names only, never args). */
  private async runUpstream(ctx: CallCtx, tool: RuntimeTool, args: Record<string, unknown>): Promise<ToolResult> {
    const targetId = tool.binding.targetId!;
    const result = (await this.targets.callToolRaw(targetId, tool.resolved.toolName, args)) as ToolResult;
    if (!tool.resolved.readOnly) {
      await this.audit
        .record({
          actorId: ctx.user.id,
          actorEmail: ctx.user.email,
          action: 'gateway.call',
          target: targetId,
          meta: {
            via: 'gateway',
            endpoint: ctx.endpoint.slug,
            tool: tool.resolved.exposedName,
            upstreamTool: tool.resolved.toolName,
            isError: result.isError === true,
            tokenId: ctx.tokenId,
            oauthClientId: ctx.clientId,
          },
        })
        .catch(() => undefined);
    }
    return { content: Array.isArray(result.content) ? result.content : [], isError: result.isError === true, ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}) };
  }

  private async log(
    ctx: CallCtx,
    e: {
      method: string;
      decision: 'allowed' | 'denied' | 'error';
      toolName?: string;
      upstreamTool?: string;
      targetId?: string | null;
      denyReason?: string;
      errorText?: string | null;
      latencyMs?: number;
      reqBytes?: number;
      resBytes?: number;
      argsPreview?: unknown;
      guardAction?: GatewayGuardAction;
      findingCount?: number;
      findingSeverity?: string | null;
    },
    findings: FindingRow[] = [],
  ): Promise<void> {
    await this.endpoints.logCall({
      endpointId: ctx.endpoint.id,
      endpointSlug: ctx.endpoint.slug,
      targetId: e.targetId ?? null,
      method: e.method.slice(0, 64),
      toolName: e.toolName?.slice(0, 128) ?? null,
      upstreamTool: e.upstreamTool ?? null,
      principalType: ctx.principalType,
      principalId: ctx.principalId,
      userId: ctx.user.id,
      userEmail: ctx.user.email,
      clientId: ctx.clientId ?? null,
      ip: ctx.ip,
      userAgent: ctx.userAgent,
      decision: e.decision,
      denyReason: e.denyReason ?? null,
      latencyMs: e.latencyMs ?? null,
      reqBytes: e.reqBytes ?? null,
      resBytes: e.resBytes ?? null,
      argsPreview: (e.argsPreview ?? undefined) as object | undefined,
      errorText: e.errorText ?? null,
      guardAction: e.guardAction ?? null,
      findingCount: e.findingCount ?? 0,
      findingSeverity: e.findingSeverity ?? null,
    }, findings);
  }
}

/** Cerebro tools whose results are not scanned (they report earlier findings). */
const SCAN_SKIP = new Set(['list_gateway_findings']);

function hasOwnConfirm(schema: Record<string, unknown>): boolean {
  const props = schema?.properties as Record<string, unknown> | undefined;
  return !!props && Object.prototype.hasOwnProperty.call(props, 'confirm');
}

function firstText(r: ToolResult): string {
  const t = r.content.find((c) => c.type === 'text');
  return typeof t?.text === 'string' ? t.text : '';
}

/** Cuts text content so the whole result stays under `max` bytes, with a note saying so. */
export function limitResult(r: ToolResult, max: number): ToolResult {
  const size = JSON.stringify(r.content).length + (r.structuredContent !== undefined ? JSON.stringify(r.structuredContent).length : 0);
  if (size <= max) return r;
  let budget = max;
  const content: ToolResult['content'] = [];
  for (const c of r.content) {
    if (budget <= 0) break;
    if (c.type === 'text' && typeof c.text === 'string') {
      const text = c.text.length > budget ? c.text.slice(0, budget) : c.text;
      content.push({ ...c, text });
      budget -= text.length;
    } else {
      const s = JSON.stringify(c).length;
      if (s > budget) continue;
      content.push(c);
      budget -= s;
    }
  }
  content.push({ type: 'text', text: `[Result cut to ${max.toLocaleString('en-US')} bytes by the gateway; it was ${size.toLocaleString('en-US')} bytes. Narrow the request to see the rest.]` });
  return { content, isError: r.isError };
}
