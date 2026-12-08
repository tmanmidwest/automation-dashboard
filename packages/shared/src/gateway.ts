/**
 * MCP Gateway (docs/mcp-gateway.md). PR 1: targets and tool pinning. PR 2: endpoints.
 *
 * A target is an upstream MCP server (it began as the Computer's "MCP servers" registry). Each
 * tool it lists is pinned by a hash of its definition and offered only once approved.
 */
import type { McpAuthType } from './assistant';

/** The parts of a tool's definition that are pinned. Changing any of them needs re-approval. */
export interface GatewayToolDef {
  name: string;
  description: string;
  /** JSON Schema of the arguments, as the server advertised it. */
  inputSchema: Record<string, unknown>;
  /** The server's own destructiveHint / readOnlyHint (untrusted; shown and passed on). */
  destructive: boolean;
  readOnly: boolean;
}

/**
 * - approved: offered with its approved definition.
 * - pending: new (or never approved); not offered.
 * - changed: the server changed it since approval; the approved definition is still offered
 *   until someone reviews the change.
 * - removed: the server no longer lists it; not offered.
 * - blocked: someone said no; not offered, whatever the server lists.
 */
export type GatewayToolStatus = 'approved' | 'pending' | 'changed' | 'removed' | 'blocked';

export type GatewayTargetKind = 'http';
export type GatewayHealthStatus = 'unknown' | 'up' | 'degraded' | 'down';

export interface GatewayTargetToolView {
  id: string;
  name: string;
  status: GatewayToolStatus;
  /** The definition as the server lists it now. */
  current: GatewayToolDef;
  /** The definition that was approved (what callers get); null if never approved. */
  approved: GatewayToolDef | null;
  /** The change makes a read-only tool write, or a safe tool destructive. */
  escalates: boolean;
  approvedAt: string | null;
  approvedBy: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface GatewayHealthSampleView {
  at: string;
  ok: boolean;
  latencyMs: number | null;
  toolCount: number | null;
  error: string | null;
}

export interface GatewayTargetView {
  id: string;
  kind: GatewayTargetKind;
  name: string;
  description: string | null;
  enabled: boolean;
  url: string;
  authType: McpAuthType;
  authHeader: string | null;
  credentialSet: boolean;
  tools: GatewayTargetToolView[];
  /** Tools waiting for review (pending + changed). */
  reviewCount: number;
  /** Tools offered to callers (approved + changed). */
  servedCount: number;
  toolsRefreshedAt: string | null;
  lastError: string | null;
  health: {
    status: GatewayHealthStatus;
    lastCheckedAt: string | null;
    latencyMs: number | null;
    consecutiveFailures: number;
  };
  /** Most recent checks, newest first (up to 48). */
  samples: GatewayHealthSampleView[];
  /** Computer agents this target is attached to (names). */
  agents: string[];
  createdAt: string;
  updatedAt: string;
}

/** Result of POST /api/gateway/targets/:id/refresh. */
export interface GatewayRefreshResult {
  target: GatewayTargetView;
  added: string[];
  changed: string[];
  removed: string[];
  restored: string[];
}

/** Body of POST /api/gateway/targets/:id/tools/review. */
export interface GatewayToolReviewInput {
  /** Tool row ids, or omit with `all: true` to act on every tool waiting for review. */
  toolIds?: string[];
  all?: boolean;
  decision: 'approve' | 'block' | 'unblock';
}

// ── Endpoints (PR 2) ────────────────────────────────────────────────

/** 'prefixed' exposes tools as `<alias>__<tool>`; 'bare' keeps upstream names. */
export type GatewayNaming = 'prefixed' | 'bare';
/** 'cerebro' = Cerebro's own tools, run as the caller; 'http' = an upstream MCP target. */
export type GatewayBindingKind = 'cerebro' | 'http';
export type GatewayBindingMode = 'all' | 'selected';

export interface GatewayBindingView {
  id: string;
  kind: GatewayBindingKind;
  targetId: string | null;
  /** Target name, or "Cerebro" for the built-in tools. */
  targetName: string;
  targetEnabled: boolean;
  targetHealth: GatewayHealthStatus | null;
  alias: string;
  mode: GatewayBindingMode;
  enabled: boolean;
  order: number;
}

export interface GatewayEndpointView {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  enabled: boolean;
  builtIn: boolean;
  instructions: string | null;
  naming: GatewayNaming;
  confirmWrites: boolean;
  rateLimitPerMin: number;
  maxResultBytes: number;
  /** Path of the MCP endpoint, e.g. /gw/home/mcp. */
  path: string;
  /** Full URL when APP_URL is set, else null (the UI prefixes its own origin). */
  url: string | null;
  bindings: GatewayBindingView[];
  stats: { calls24h: number; denied24h: number; errors24h: number; lastCallAt: string | null };
  createdAt: string;
  updatedAt: string;
}

/** Body of POST/PUT /api/gateway/endpoints. */
export interface GatewayEndpointInput {
  slug: string;
  name: string;
  description?: string | null;
  enabled?: boolean;
  instructions?: string | null;
  naming?: GatewayNaming;
  confirmWrites?: boolean;
  rateLimitPerMin?: number;
  maxResultBytes?: number;
}

/** Body of POST /api/gateway/endpoints/:id/bindings (and PUT …/bindings/:bindingId). */
export interface GatewayBindingInput {
  kind: GatewayBindingKind;
  targetId?: string | null;
  alias?: string;
  mode?: GatewayBindingMode;
  enabled?: boolean;
  order?: number;
}

/** Why a tool on an endpoint isn't offered. */
export type GatewayHiddenReason = 'not_selected' | 'hidden' | 'collision' | 'binding_disabled' | 'target_disabled';

/** One tool as an endpoint resolves it for a given caller (the Tools list and its preview). */
export interface GatewayResolvedTool {
  bindingId: string;
  alias: string;
  /** Name on the target. */
  toolName: string;
  /** Name callers see. */
  exposedName: string;
  description: string;
  readOnly: boolean;
  destructive: boolean;
  /** Callers must pass confirm: true. */
  confirm: boolean;
  exposed: boolean;
  hiddenReason: GatewayHiddenReason | null;
  /** Per-tool settings saved on the endpoint, if any. */
  setting: { exposed: boolean; nameOverride: string | null; descriptionOverride: string | null; requireConfirm: boolean } | null;
}

/** Body of PUT /api/gateway/endpoints/:id/tools. */
export interface GatewayToolSettingInput {
  bindingId: string;
  toolName: string;
  exposed?: boolean;
  nameOverride?: string | null;
  descriptionOverride?: string | null;
  requireConfirm?: boolean;
}

export type GatewayCallDecision = 'allowed' | 'denied' | 'error';

export interface GatewayCallView {
  id: string;
  at: string;
  endpointId: string;
  endpointSlug: string;
  targetId: string | null;
  method: string;
  toolName: string | null;
  upstreamTool: string | null;
  principalType: string;
  principalId: string | null;
  userEmail: string | null;
  clientId: string | null;
  ip: string | null;
  userAgent: string | null;
  decision: GatewayCallDecision;
  denyReason: string | null;
  latencyMs: number | null;
  reqBytes: number | null;
  resBytes: number | null;
  argsPreview: unknown;
  errorText: string | null;
}

export interface GatewayCallPage {
  items: GatewayCallView[];
  /** Pass as `before` for the next (older) page; null at the end. */
  nextBefore: string | null;
}
