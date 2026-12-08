/**
 * MCP Gateway (docs/mcp-gateway.md). PR 1: targets and tool pinning.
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
