import type { GatewayHiddenReason, GatewayNaming, GatewayResolvedTool } from '@cerebro/shared';

/**
 * Which tools an endpoint offers, under which names (docs/mcp-gateway.md, "Policy" steps 1–2
 * and "Tool naming"). Pure, so the runtime and the UI preview agree and it can be tested alone.
 *
 * Inputs are already filtered by step 1 (only approved upstream tools) and step 5 (Cerebro
 * tools the caller's permissions allow); this decides exposure, names, collisions and confirm.
 */

export interface ResolveEndpoint {
  naming: GatewayNaming;
  confirmWrites: boolean;
}

export interface ResolveBinding {
  id: string;
  kind: 'cerebro' | 'http';
  alias: string;
  mode: 'all' | 'selected';
  enabled: boolean;
  order: number;
  /** The target itself is enabled (always true for Cerebro). */
  targetEnabled: boolean;
}

export interface CandidateTool {
  name: string;
  description: string;
  readOnly: boolean;
  destructive: boolean;
  /** Cerebro tools: the catalog's own confirm rule (action tools default to true). */
  nativeConfirm?: boolean;
}

export interface ToolSetting {
  bindingId: string;
  toolName: string;
  exposed: boolean;
  nameOverride: string | null;
  descriptionOverride: string | null;
  requireConfirm: boolean;
}

/** MCP clients cap tool names at 64 and some accept only these characters. */
export function sanitizeToolName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

export function exposedNameFor(naming: GatewayNaming, alias: string, toolName: string, override: string | null | undefined): string {
  if (override && override.trim()) return sanitizeToolName(override.trim());
  return sanitizeToolName(naming === 'prefixed' ? `${alias}__${toolName}` : toolName);
}

/**
 * Resolve every candidate on every binding. Bindings are taken in `order` (then id), so when two
 * tools would get the same exposed name, the earlier binding keeps it and the later one is hidden
 * as a collision.
 */
export function resolveTools(
  endpoint: ResolveEndpoint,
  bindings: { binding: ResolveBinding; tools: CandidateTool[] }[],
  settings: ToolSetting[],
): GatewayResolvedTool[] {
  const byKey = new Map(settings.map((s) => [`${s.bindingId}\u0000${s.toolName}`, s]));
  const taken = new Set<string>();
  const out: GatewayResolvedTool[] = [];
  const ordered = [...bindings].sort((a, b) => a.binding.order - b.binding.order || a.binding.id.localeCompare(b.binding.id));

  for (const { binding, tools } of ordered) {
    for (const t of [...tools].sort((a, b) => a.name.localeCompare(b.name))) {
      const setting = byKey.get(`${binding.id}\u0000${t.name}`) ?? null;
      const exposedName = exposedNameFor(endpoint.naming, binding.alias, t.name, setting?.nameOverride);

      let hiddenReason: GatewayHiddenReason | null = null;
      if (!binding.enabled) hiddenReason = 'binding_disabled';
      else if (!binding.targetEnabled) hiddenReason = 'target_disabled';
      else if (binding.mode === 'selected' && !(setting?.exposed)) hiddenReason = 'not_selected';
      else if (setting && !setting.exposed) hiddenReason = 'hidden';
      else if (taken.has(exposedName)) hiddenReason = 'collision';
      if (!hiddenReason) taken.add(exposedName);

      const writes = !t.readOnly;
      const confirm =
        (setting?.requireConfirm ?? false) ||
        (binding.kind === 'cerebro' ? t.nativeConfirm === true : endpoint.confirmWrites && writes);

      out.push({
        bindingId: binding.id,
        alias: binding.alias,
        toolName: t.name,
        exposedName,
        description: setting?.descriptionOverride?.trim() || t.description,
        readOnly: t.readOnly,
        destructive: t.destructive,
        confirm,
        exposed: hiddenReason === null,
        hiddenReason,
        setting: setting
          ? { exposed: setting.exposed, nameOverride: setting.nameOverride, descriptionOverride: setting.descriptionOverride, requireConfirm: setting.requireConfirm }
          : null,
      });
    }
  }
  return out;
}

/** Keys whose values never reach the call log. */
const SECRET_KEY = /pass(word)?|secret|token|api[-_]?key|authorization|credential|private/i;

/** A small, redacted copy of a call's arguments for the call log (2 KB cap). */
export function argsPreview(args: Record<string, unknown>, extraKeys: string[] = []): unknown {
  const extra = new Set(extraKeys);
  const redact = (v: unknown, depth: number): unknown => {
    if (depth > 4) return '…';
    if (Array.isArray(v)) return v.slice(0, 20).map((x) => redact(x, depth + 1));
    if (v && typeof v === 'object') {
      const o: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        o[k] = SECRET_KEY.test(k) || extra.has(k) ? '[redacted]' : redact(x, depth + 1);
      }
      return o;
    }
    if (typeof v === 'string' && v.length > 200) {
      // Cut at the end of the token running past 200 (up to 400) so a secret is never split
      // in two: the call log's scrubber can only recognise it whole.
      const end = v.slice(200, 400).search(/[\s"',;&]/);
      return `${v.slice(0, end === -1 ? 400 : 200 + end)}…`;
    }
    return v;
  };
  const out = redact(args, 0);
  const text = JSON.stringify(out);
  return text.length > 2048 ? { truncated: true, preview: text.slice(0, 2000) } : out;
}

/** Fixed-window per-minute limiter, in memory (one server process). */
export class MinuteLimiter {
  private readonly hits = new Map<string, number[]>();

  /** Records a hit and says whether it is within `limit` per minute (0 = unlimited). */
  allow(key: string, limit: number, now = Date.now()): boolean {
    if (!limit || limit <= 0) return true;
    const since = now - 60_000;
    const list = (this.hits.get(key) ?? []).filter((t) => t > since);
    if (list.length >= limit) {
      this.hits.set(key, list);
      return false;
    }
    list.push(now);
    this.hits.set(key, list);
    if (this.hits.size > 5000) for (const [k, v] of this.hits) if (!v.some((t) => t > since)) this.hits.delete(k);
    return true;
  }
}

/** `*` wildcard match on a tool name (case-sensitive, whole name). */
export function nameMatches(pattern: string, name: string): boolean {
  if (!pattern.includes('*')) return pattern === name;
  const re = new RegExp(`^${pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
  return re.test(name);
}

/** Why a caller's grant hides a tool, or null when the grant allows it. */
export function grantHides(
  grant: { access: string; toolAllow: string[]; toolDeny: string[] },
  tool: { exposedName: string; readOnly: boolean },
): 'read_only_grant' | 'not_allowed' | 'denied_by_grant' | null {
  if (grant.access === 'read' && !tool.readOnly) return 'read_only_grant';
  if (grant.toolAllow.length && !grant.toolAllow.some((p) => nameMatches(p, tool.exposedName))) return 'not_allowed';
  if (grant.toolDeny.some((p) => nameMatches(p, tool.exposedName))) return 'denied_by_grant';
  return null;
}
