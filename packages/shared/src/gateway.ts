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

export type GatewayTargetKind = 'http' | 'container';

/** Which bridge image a container target runs: npx (node), uvx (python) or deno. */
export type GatewayContainerRuntime = 'node' | 'python' | 'deno';
export const GATEWAY_CONTAINER_RUNTIMES: GatewayContainerRuntime[] = ['node', 'python', 'deno'];
export type GatewayContainerState = 'deploying' | 'running' | 'failed' | 'removing';

/** What to run for a container target (create and update). */
export interface GatewayContainerInput {
  /** Docker connector instance to run it on (needs SSH, like App Replicator). */
  dockerInstanceId: string;
  runtime: GatewayContainerRuntime;
  /** The stdio server's command line, e.g. `npx -y @modelcontextprotocol/server-everything`. */
  command: string;
  /** Plain environment variables. */
  env?: Record<string, string>;
  /** Secret environment variables. A null value keeps the stored one (update only). */
  secretEnv?: Record<string, string | null>;
  /** Memory cap in MB (64–8192, default 512). */
  memoryMb?: number;
}

export interface GatewayContainerView {
  dockerInstanceId: string;
  dockerInstanceName: string | null;
  /** Host it runs on, and the published port of its bridge. */
  host: string | null;
  hostPort: number | null;
  project: string;
  runtime: GatewayContainerRuntime;
  image: string;
  command: string;
  env: Record<string, string>;
  /** Names only; values stay in the vault. */
  secretEnv: string[];
  memoryMb: number;
  state: GatewayContainerState;
  /** Progress while deploying, or why it failed. */
  phase: string | null;
  error: string | null;
  deployedAt: string | null;
}

/** A Docker host a container target can run on. */
export interface GatewayDockerHost {
  id: string;
  name: string;
  host: string;
  /** False when the connector has no SSH set (container targets deploy over SSH). */
  deployable: boolean;
}

/** GET /api/gateway/targets/:id/container/logs */
export interface GatewayContainerLogs {
  lines: string;
  at: string;
}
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
  /** Definition scanning of the listed (current) definition. */
  findings: GatewayDefFinding[];
  /** Definition scanning of the definition callers get (the approved one), when it differs. */
  servedFindings: GatewayDefFinding[];
  /** Highest severity in `findings`, or null. "Approve all" skips tools at 'high'. */
  flag: 'low' | 'medium' | 'high' | null;
  approvedAt: string | null;
  approvedBy: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface GatewayTargetOAuthView {
  clientId: string | null;
  scopes: string | null;
  /** 'manual' (client id entered here), 'dynamic' (Cerebro registered itself), or null (not yet). */
  registration: 'manual' | 'dynamic' | 'metadata' | null;
  /** A token is stored. */
  signedIn: boolean;
  /** A refresh token is stored (the sign-in renews itself). */
  canRefresh: boolean;
  /** ISO: when the stored access token expires, when known. */
  expiresAt: string | null;
  /** Who signed in, and when (oauth_user). */
  signedInBy: string | null;
  signedInAt: string | null;
  /** When not signed in: when and why the last sign-in stopped working on its own. */
  lostAt?: string | null;
  lostReason?: string | null;
}

/** One hour of health checks: how many passed and failed (both 0 = not checked). */
export interface GatewayHealthHour {
  hour: string;
  ok: number;
  failed: number;
}

/** Background check intervals offered in the UI (seconds; 0 = off). */
export const GATEWAY_HEALTH_INTERVALS = [0, 30, 60, 300, 900, 3600] as const;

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
  /** Tools whose definition scan has a medium or high finding. */
  flaggedCount: number;
  toolsRefreshedAt: string | null;
  lastError: string | null;
  health: {
    status: GatewayHealthStatus;
    lastCheckedAt: string | null;
    latencyMs: number | null;
    consecutiveFailures: number;
    /** ISO: start of the current outage (first failed check in a row), when not up. */
    downSince: string | null;
  };
  /** OAuth state for oauth_client / oauth_user targets, else null. */
  oauth: GatewayTargetOAuthView | null;
  /** The container Cerebro runs this server in (kind 'container'), else null. */
  container: GatewayContainerView | null;
  /** Seconds between background checks; 0 = no background checks. */
  healthIntervalSec: number;
  /** Share of checks in the last 24 h that succeeded (0–1), or null with no checks. */
  uptime24h: number | null;
  /** The last 24 hours, one entry per hour, oldest first. */
  hourly: GatewayHealthHour[];
  /** Most recent checks, newest first (up to 48). */
  samples: GatewayHealthSampleView[];
  /** Computer agents this target is attached to (names). */
  agents: string[];
  /** Gateway endpoints this target is attached to. */
  endpoints: { id: string; slug: string; name: string; enabled: boolean }[];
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
  /** Tools whose definition scan has new medium or high findings since the last check. */
  flagged: string[];
}

/**
 * A definition-scanning finding (tool poisoning): text in a tool's description or input schema
 * aimed at the model. Same categories and rules as result scanning, plus definition-only rules.
 */
export interface GatewayDefFinding {
  category: 'injection' | 'hidden_text' | 'exfil_link' | 'secret';
  ruleId: string;
  severity: 'low' | 'medium' | 'high';
  /** Where it was found: `description`, `inputSchema.properties.path.description`, … */
  field: string;
  excerpt: string;
  count: number;
}

/** Body of POST /api/gateway/targets/:id/tools/review → reply. */
export interface GatewayToolReviewResult {
  target: GatewayTargetView;
  names: string[];
  /** With `all`: tools left for their own Approve because the definition scan rated them high. */
  skipped: string[];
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
  /** Result scanning policy for this endpoint; null = the gateway default. */
  guardPolicy: GatewayGuardPolicy | null;
  guardExceptions: GatewayGuardException[];
  /** Path of the MCP endpoint, e.g. /gw/home/mcp. */
  path: string;
  /** Full URL when APP_URL is set, else null (the UI prefixes its own origin). */
  url: string | null;
  bindings: GatewayBindingView[];
  /**
   * Rolled up from the enabled upstream targets: 'down' when all are down, 'degraded' when
   * some are down or slow, 'up' otherwise (Cerebro's own tools are always up).
   */
  health: GatewayHealthStatus;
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
  /** null = use the gateway default. */
  guardPolicy?: GatewayGuardPolicy | null;
  guardExceptions?: GatewayGuardException[];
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
  /** Secrets and personal data removed from what was stored (preview and message). */
  redactions: number;
  /** Result scanning: 'none' | 'logged'; null = not scanned. */
  guardAction: GatewayGuardAction | null;
  findingCount: number;
  findingSeverity: GatewayFindingSeverity | null;
}

/** What result scanning did to a call's result (the strongest action taken). */
export type GatewayGuardAction = 'none' | 'logged' | 'redacted' | 'warned' | 'blocked';

/** What to do when result scanning finds something of a category. */
export type GatewayGuardSetting = 'off' | 'log' | 'warn' | 'redact' | 'block';

/** One action per finding category. Injection and hidden text can't be "redact". */
export interface GatewayGuardPolicy {
  secret: GatewayGuardSetting;
  injection: GatewayGuardSetting;
  hidden_text: GatewayGuardSetting;
  exfil_link: GatewayGuardSetting;
}

/** Tools (exposed name, or upstream name for Computer agents; `*` wildcards) left out of some categories. */
export interface GatewayGuardException {
  tool: string;
  categories: GatewayFindingCategory[];
}

export const GATEWAY_DEFAULT_GUARD_POLICY: GatewayGuardPolicy = { secret: 'redact', injection: 'warn', hidden_text: 'warn', exfil_link: 'warn' };

/** Settings allowed for each category. */
export const GATEWAY_GUARD_CHOICES: Record<keyof GatewayGuardPolicy, GatewayGuardSetting[]> = {
  secret: ['off', 'log', 'warn', 'redact', 'block'],
  injection: ['off', 'log', 'warn', 'block'],
  hidden_text: ['off', 'log', 'warn', 'block'],
  exfil_link: ['off', 'log', 'warn', 'redact', 'block'],
};

/** POST /api/gateway/guard/test: what scanning would find and do with some text. */
export interface GatewayGuardTestResult {
  action: GatewayGuardAction;
  findings: { category: GatewayFindingCategory; ruleId: string; severity: GatewayFindingSeverity; action: string; count: number; excerpt: string }[];
  /** The text the model would get (first 4,000 characters), or the refusal when blocked. */
  output: string;
}
export type GatewayFindingCategory = 'injection' | 'hidden_text' | 'exfil_link' | 'secret';
export type GatewayFindingSeverity = 'low' | 'medium' | 'high';

/** GET /api/gateway/findings, /api/gateway/calls/:id/findings: one result-scanning finding. */
export interface GatewayFindingView {
  id: string;
  at: string;
  callId: string | null;
  /** 'endpoint' (a gateway call) | 'agent' (a Computer agent calling a target). */
  via: 'endpoint' | 'agent';
  endpointId: string | null;
  endpointSlug: string | null;
  targetId: string | null;
  targetName: string | null;
  toolName: string | null;
  source: string;
  category: GatewayFindingCategory;
  ruleId: string;
  severity: GatewayFindingSeverity;
  action: string;
  excerpt: string | null;
  count: number;
}

/** Time ranges the call history offers. */
export type GatewayHistoryRange = '24h' | '7d' | '30d' | '90d' | 'all';

/** GET /api/gateway/endpoints/:id/history: tool calls over time, and who and what made them. */
export interface GatewayHistory {
  range: GatewayHistoryRange;
  /** Hours for 24h, days (in the caller's time zone) otherwise. */
  bucket: 'hour' | 'day';
  from: string;
  to: string;
  /** Every bucket in the range, oldest first, zeros included. */
  buckets: { start: string; ok: number; refused: number; failed: number }[];
  totals: { calls: number; refused: number; failed: number; medianMs: number | null };
  /** Most-called tools, with their refusals and failures and the commonest reason. */
  tools: { name: string; calls: number; refused: number; failed: number; reason: string | null }[];
  /** Who called: an OAuth app for a person, an API token, a machine client. `key` filters. */
  callers: { key: string; label: string; detail: string; calls: number }[];
  /** Days the log keeps calls. */
  retentionDays: number;
}

/** GET|PUT /api/gateway/settings: gateway-wide settings. */
export interface GatewaySettings {
  /** Days the call log keeps each call (1–730). */
  callRetentionDays: number;
  /**
   * Personal data removed from the call log, server log and audit trail, besides secrets
   * (always removed). Defaults: cards and SSNs on, phone numbers and emails off.
   */
  redactPii: GatewayPiiSwitches;
  /** Result scanning: the default for every endpoint and the policy for Computer agents. */
  guardPolicy: GatewayGuardPolicy;
  /** Computer agents only: upstream tool names (wildcards) left out of some categories. */
  guardExceptions: GatewayGuardException[];
}

export interface GatewayPiiSwitches {
  /** Payment card numbers (Luhn-checked). */
  cards: boolean;
  /** US Social Security numbers (123-45-6789). */
  ssn: boolean;
  phone: boolean;
  email: boolean;
}

/** GET /api/gateway/settings/privacy: the call log's scrubbing state. */
export interface GatewayPrivacyStatus {
  /** The secret rule set built into this server. */
  rulesVersion: number;
  /** Rule set plus personal-data switches, as stamped on each row. */
  version: number;
  /** Rows scrubbed under another version, waiting for the re-scrub. */
  pending: number;
  running: boolean;
  lastRun: { at: string; scanned: number; changed: number; ms: number } | null;
  redactPii: GatewayPiiSwitches;
}
export const GATEWAY_DEFAULT_CALL_RETENTION_DAYS = 90;

/** GET /api/gateway/endpoints/:id/stats: the last 24 hours. */
export interface GatewayEndpointStats {
  calls: number;
  denied: number;
  errors: number;
  /** Median reply time of allowed tool calls, ms; null with none. */
  medianMs: number | null;
}

export interface GatewayCallPage {
  items: GatewayCallView[];
  /** Pass as `before` for the next (older) page; null at the end. */
  nextBefore: string | null;
}

// ── Callers and grants (PR 3) ──────────────────────────────────────

/** Who a grant is for: a person (any of their sign-ins and tokens), one API token, or a
 *  machine OAuth client (client_credentials), which acts as a named user. */
export type GatewayPrincipalType = 'user' | 'api_token' | 'oauth_client';
export type GatewayAccess = 'read' | 'full';

export interface GatewayGrantView {
  id: string;
  endpointId: string;
  endpointSlug: string;
  endpointName: string;
  principalType: GatewayPrincipalType;
  principalId: string;
  /** e.g. the user's email, the token's name, the client's name. */
  principalLabel: string;
  /** e.g. "API token of trevor@…", "Machine client". */
  principalDetail: string | null;
  actAsUserId: string | null;
  actAsEmail: string | null;
  access: GatewayAccess;
  toolAllow: string[];
  toolDeny: string[];
  rateLimitPerMin: number | null;
  expiresAt: string | null;
  note: string | null;
  createdBy: string | null;
  createdAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
  /** Not revoked and not expired. */
  active: boolean;
}

/** Body of POST /api/gateway/grants (PUT takes the same fields, minus who and where). */
export interface GatewayGrantInput {
  endpointId: string;
  principalType: GatewayPrincipalType;
  principalId: string;
  actAsUserId?: string | null;
  access?: GatewayAccess;
  toolAllow?: string[];
  toolDeny?: string[];
  rateLimitPerMin?: number | null;
  expiresAt?: string | null;
  note?: string | null;
}

export type GatewayClientSource = 'admin' | 'dcr' | 'cimd';
export type GatewayClientStatus = 'active' | 'pending' | 'denied';

/** An OAuth client as the gateway's Callers tab shows it. */
export interface GatewayClientView {
  id: string;
  clientId: string;
  name: string;
  type: 'public' | 'confidential' | 'machine';
  source: GatewayClientSource;
  status: GatewayClientStatus;
  disabled: boolean;
  redirectUris: string[];
  metadataUrl: string | null;
  logoUri: string | null;
  clientUri: string | null;
  registeredFromIp: string | null;
  approvedAt: string | null;
  approvedBy: string | null;
  /** People who have signed in with it (remembered consent). */
  signedInUsers: number;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface GatewayCallerOptions {
  users: { id: string; email: string; displayName: string; roleName: string; disabled: boolean }[];
  tokens: { id: string; name: string; prefix: string; ownerEmail: string; endpointIds: string[]; revoked: boolean; expiresAt: string | null; lastUsedAt: string | null }[];
}

/** GET /api/gateway/callers */
export interface GatewayCallersView extends GatewayCallerOptions {
  grants: GatewayGrantView[];
  clients: GatewayClientView[];
}

/** An app that can call an endpoint right now: an OAuth sign-in, an API token or a machine
 *  client (GET /api/gateway/endpoints/:id/connections). */
export type GatewayConnectionKind = 'oauth' | 'api_token' | 'machine';

export interface GatewayConnectionView {
  /** Stable key for the list. */
  key: string;
  kind: GatewayConnectionKind;
  /** The app's name (OAuth client name, token name). */
  appName: string;
  /** The person it acts for (machine clients: the user it acts as). */
  userEmail: string | null;
  /** e.g. "Signed in with Cerebro", "API token cbro_ab12…". */
  detail: string;
  /** Not limited to this endpoint: Disconnect also ends it on the others. */
  anyEndpoint: boolean;
  connectedAt: string | null;
  lastActiveAt: string | null;
  /** What to send back to disconnect it. */
  ref: GatewayDisconnectInput;
}

/** POST /api/gateway/endpoints/:id/connections/disconnect */
export interface GatewayDisconnectInput {
  kind: GatewayConnectionKind;
  userId?: string;
  clientId?: string;
  /** OAuth: the resource path the sign-in is bound to; '' = not bound (any endpoint). */
  resource?: string;
  tokenId?: string;
  grantId?: string;
}

/** What the consent screen shows about a gateway endpoint the client asks for. */
export interface GatewayConsentEndpoint {
  slug: string;
  name: string;
  description: string | null;
  /** The signing-in user has an active grant on it. */
  hasGrant: boolean;
  access: GatewayAccess | null;
  /** Tools the user will get through this client (names, write/destructive flags). */
  tools: { name: string; readOnly: boolean; destructive: boolean }[];
}
