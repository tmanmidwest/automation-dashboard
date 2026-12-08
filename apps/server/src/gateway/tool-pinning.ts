import { createHash } from 'crypto';
import type { GatewayToolDef, GatewayToolStatus } from '@cerebro/shared';

/**
 * Tool-definition pinning for MCP Gateway targets (docs/mcp-gateway.md, "Pinning and drift").
 *
 * Every tool a target lists is reduced to a definition and hashed. A tool is offered only once
 * someone approves that exact hash; if the target later changes the tool's description, schema
 * or hints, it goes to 'changed' and the previously approved definition keeps being served until
 * the change is reviewed. This blocks the "rug pull" where a server rewrites a tool description
 * (which a model reads as instructions) after it was approved.
 *
 * Everything here is pure so it can be tested without a database.
 */

/** Stable JSON: object keys sorted at every level, so the hash doesn't depend on key order. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

/** The sha256 (hex) of a definition's canonical form. */
export function hashToolDef(def: GatewayToolDef): string {
  return createHash('sha256')
    .update(
      canonicalJson({
        name: def.name,
        description: def.description,
        inputSchema: def.inputSchema,
        destructive: def.destructive,
        readOnly: def.readOnly,
      }),
    )
    .digest('hex');
}

/** The fields of a stored tool row the planner reads. */
export interface PinnedToolRow {
  id: string;
  name: string;
  status: GatewayToolStatus;
  defHash: string;
  approvedHash: string | null;
}

/** What to do with one tool after a refresh. */
export type PinOp =
  | { kind: 'create'; name: string; def: GatewayToolDef; hash: string; status: GatewayToolStatus }
  | { kind: 'update'; id: string; name: string; def: GatewayToolDef; hash: string; status: GatewayToolStatus }
  | { kind: 'remove'; id: string; name: string };

/** Counts for the refresh summary and the audit entry. */
export interface PinSummary {
  added: string[];
  changed: string[];
  removed: string[];
  restored: string[];
}

/**
 * Compare a fresh listing against the stored rows.
 *
 * - New tool → 'pending'.
 * - Same hash as approved → 'approved' (also brings back a 'changed' or 'removed' tool whose
 *   definition returned to the approved one).
 * - Different hash from the approved one → 'changed' (the approved definition keeps serving).
 * - Never approved → stays 'pending' with the new definition.
 * - 'blocked' stays blocked whatever the listing says.
 * - Listed before, missing now → 'removed'.
 */
export function planRefresh(existing: PinnedToolRow[], listed: GatewayToolDef[]): { ops: PinOp[]; summary: PinSummary } {
  const byName = new Map(existing.map((r) => [r.name, r]));
  const seen = new Set<string>();
  const ops: PinOp[] = [];
  const summary: PinSummary = { added: [], changed: [], removed: [], restored: [] };

  for (const def of listed) {
    if (seen.has(def.name)) continue; // a server listing the same name twice: first one wins
    seen.add(def.name);
    const hash = hashToolDef(def);
    const row = byName.get(def.name);
    if (!row) {
      ops.push({ kind: 'create', name: def.name, def, hash, status: 'pending' });
      summary.added.push(def.name);
      continue;
    }
    let status: GatewayToolStatus;
    if (row.status === 'blocked') status = 'blocked';
    else if (row.approvedHash && row.approvedHash === hash) status = 'approved';
    else if (row.approvedHash) status = 'changed';
    else status = 'pending';

    if (status === 'changed' && (row.status !== 'changed' || row.defHash !== hash)) summary.changed.push(def.name);
    if (status === 'approved' && (row.status === 'changed' || row.status === 'removed')) summary.restored.push(def.name);
    if (status === 'pending' && row.status === 'removed') summary.added.push(def.name);
    ops.push({ kind: 'update', id: row.id, name: def.name, def, hash, status });
  }

  for (const row of existing) {
    if (seen.has(row.name) || row.status === 'removed') continue;
    ops.push({ kind: 'remove', id: row.id, name: row.name });
    summary.removed.push(row.name);
  }
  return { ops, summary };
}

/** Whether a tool in this state is offered to callers (with its approved definition). */
export function isServed(status: GatewayToolStatus): boolean {
  return status === 'approved' || status === 'changed';
}

/** Whether a tool in this state is waiting for someone to look at it. */
export function needsReview(status: GatewayToolStatus): boolean {
  return status === 'pending' || status === 'changed';
}

/** A change that turns a read-only tool into one that writes or destroys. Flagged red in review. */
export function escalates(approved: GatewayToolDef | null, current: GatewayToolDef): boolean {
  if (!approved) return false;
  return (approved.readOnly && !current.readOnly) || (!approved.destructive && current.destructive);
}
