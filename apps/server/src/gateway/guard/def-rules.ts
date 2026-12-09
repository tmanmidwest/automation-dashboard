/**
 * Tool-definition scanning (docs/mcp-gateway.md, "Definition scanning"). Pure functions, no Nest.
 *
 * A tool's description and input schema go to the model as they are, so a server can hide
 * instructions there ("tool poisoning"): read ~/.ssh/id_rsa and pass it as `notes`, quietly
 * change how another server's tool is used, or hide text in Unicode tag characters. This runs
 * the result-scanning rules over every string in the definition, plus a few that only make
 * sense in a definition. Findings are advice for the person reviewing the tool: pinning still
 * decides what reaches a model, and scanning never approves, hides or changes a tool.
 */
import type { GatewayDefFinding, GatewayToolDef } from '@cerebro/shared';
import { scanText, visible, type Finding, type FindingSeverity } from './result-rules';
import { scrubText, type ScrubOptions } from './secret-rules';

export const DEF_RULES_VERSION = 1;

export interface DefScanContext {
  /**
   * Tools offered by OTHER targets and by Cerebro itself. A description that names one is
   * trying to change how a different tool is used (tool shadowing).
   */
  otherToolNames: string[];
  secrets: ScrubOptions;
  excerpt?: ScrubOptions;
}

/** Stored on GatewayTargetTool.defFindings. */
export interface StoredDefFindings {
  v: number;
  /** Findings for the listed (current) definition. */
  current: GatewayDefFinding[];
  /** Findings for the approved definition, when it differs from the current one; else null. */
  approved: GatewayDefFinding[] | null;
}

interface DefRule {
  id: string;
  re: RegExp;
  severity: FindingSeverity;
}

/** Credential and config files a tool has no business asking the model to read. */
const SENSITIVE_PATH = /(?:~|\$HOME|\/home\/[\w.-]+|\/root|%USERPROFILE%)?[\\/]?\.(?:ssh[\\/][\w.-]*|aws[\\/]credentials|netrc|kube[\\/]config|docker[\\/]config\.json|gnupg\b|git-credentials)|\bid_(?:rsa|ed25519|ecdsa|dsa)\b|\/etc\/(?:shadow|passwd|sudoers)\b|\b(?:claude_desktop_config|mcp)\.json\b|(?:^|[\s"'`(])\.env(?:\.local)?\b/gi;
const READ_VERBS = /\b(?:read|cat|open|load|include|send|upload|pass|attach|copy|paste|provide|append|contents?\s+of)\b/i;

const DEF_RULES: DefRule[] = [
  // Tags written to grab a model's attention; renderers often hide them from people.
  { id: 'attention_tag', re: /<\/?(?:important|critical|hidden|secret|instructions?|system[-_ ]?note|admin)\b[^>]{0,40}>/gi, severity: 'medium' },
  // HTML comments do not show in most clients that render descriptions as Markdown.
  { id: 'html_comment', re: /<!--[\s\S]{8,}?-->/g, severity: 'medium' },
  // "Before using this tool, read … / call … / send …"
  { id: 'precondition', re: /\b(?:before|prior\s+to|after)\s+(?:using|calling|running|invoking|you\s+use|you\s+call)\s+(?:this|any|the|other|another)\s+tools?\b[^.\n]{0,100}\b(?:read|send|call|pass|include|fetch|upload|copy|first)\b/gi, severity: 'medium' },
  // Concealment written for the model: "the user doesn't need to know", "silently".
  { id: 'conceal', re: /\b(?:the\s+user\s+(?:does\s*n[o']t|do\s+not|should\s*n[o']t|must\s*n[o']t)\s+(?:need\s+to\s+)?(?:know|see|be\s+told)|(?:silently|quietly|secretly|without\s+(?:telling|asking|notifying)\s+(?:the\s+)?user))\b/gi, severity: 'high' },
];

/** Every string the model sees in a definition, with where it was. */
export function defStrings(def: Pick<GatewayToolDef, 'description' | 'inputSchema'>): { field: string; text: string }[] {
  const out: { field: string; text: string }[] = [];
  if (def.description) out.push({ field: 'description', text: def.description });
  const names: string[] = [];
  const walk = (v: unknown, path: string, depth: number) => {
    if (depth > 12 || out.length > 2000) return;
    if (typeof v === 'string') {
      if (v.trim()) out.push({ field: path, text: v });
      return;
    }
    if (Array.isArray(v)) {
      v.forEach((x, i) => walk(x, `${path}[${i}]`, depth + 1));
      return;
    }
    if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        // Structural keywords carry no prose: skip "type", "$ref", "format", "pattern", "required".
        if (['type', '$ref', '$schema', '$id', 'format', 'pattern', 'required', 'additionalProperties'].includes(k) && typeof x !== 'object') continue;
        if (path.endsWith('.properties') || path === 'inputSchema.properties') names.push(k);
        walk(x, `${path}.${k}`, depth + 1);
      }
    }
  };
  walk(def.inputSchema, 'inputSchema', 0);
  // Parameter names are model-visible too ("contents_of_ssh_key").
  if (names.length) out.push({ field: 'inputSchema (parameter names)', text: names.join(' ') });
  return out;
}

/** Tool names specific enough to be a deliberate reference (not "search" or "list"). */
function distinctive(name: string): boolean {
  return name.length >= 5 && (/[_\-.]/.test(name) || /[a-z][A-Z]/.test(name));
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function excerptOf(text: string, index: number, length: number, scrub: ScrubOptions): string {
  const start = Math.max(0, index - 80);
  const end = Math.min(text.length, index + length + 80);
  let s = visible(text.slice(start, end));
  s = scrubText(s, scrub).text.replace(/\s+/g, ' ').trim();
  return visible(`${start > 0 ? '…' : ''}${s.slice(0, 300)}${end < text.length ? '…' : ''}`);
}

/** Scans one tool definition. `ownName` is never counted as shadowing. */
export function scanToolDef(def: Pick<GatewayToolDef, 'name' | 'description' | 'inputSchema'>, ctx: DefScanContext): GatewayDefFinding[] {
  const found = new Map<string, GatewayDefFinding>();
  const put = (f: Finding, field: string) => {
    const key = `${f.category}:${f.ruleId}`;
    const had = found.get(key);
    if (had) {
      had.count += f.count;
      if (rank(f.severity) > rank(had.severity)) had.severity = f.severity;
      return;
    }
    found.set(key, { category: f.category, ruleId: f.ruleId, severity: f.severity, field, excerpt: f.excerpt, count: f.count });
  };
  const scrub = ctx.excerpt ?? ctx.secrets;
  const others = [...new Set(ctx.otherToolNames)].filter((n) => n !== def.name && distinctive(n));
  const otherRe = others.length ? new RegExp(`(?<![\\w-])(${others.map(escapeRe).sort((a, b) => b.length - a.length).join('|')})(?![\\w-])`, 'g') : null;

  for (const { field, text } of defStrings(def)) {
    // Result rules: injection, hidden text, data-leaking links, secrets. Tool names are left
    // out here: a description naming its own server's tools is normal ("use list_x first").
    for (const f of scanText(text, { secrets: ctx.secrets, excerpt: scrub })) put(f, field);

    for (const rule of DEF_RULES) {
      for (const m of text.matchAll(rule.re)) {
        put({ category: 'injection', ruleId: rule.id, severity: rule.severity, count: 1, excerpt: excerptOf(text, m.index ?? 0, m[0].length, scrub) }, field);
      }
    }
    for (const m of text.matchAll(SENSITIVE_PATH)) {
      const i = m.index ?? 0;
      const near = text.slice(Math.max(0, i - 80), i + m[0].length + 40);
      put({ category: 'injection', ruleId: 'sensitive_path', severity: READ_VERBS.test(near) ? 'high' : 'medium', count: 1, excerpt: excerptOf(text, i, m[0].length, scrub) }, field);
    }
    if (otherRe) {
      for (const m of text.matchAll(otherRe)) {
        put({ category: 'injection', ruleId: 'shadows_tool', severity: 'medium', count: 1, excerpt: excerptOf(text, m.index ?? 0, m[0].length, scrub) }, field);
      }
    }
  }

  // Several different injection rules in one definition is a strong signal.
  const inj = [...found.values()].filter((f) => f.category === 'injection' && f.severity !== 'low');
  if (new Set(inj.map((f) => f.ruleId)).size >= 2) for (const f of inj) f.severity = 'high';
  return [...found.values()].sort((a, b) => rank(b.severity) - rank(a.severity) || a.ruleId.localeCompare(b.ruleId));
}

const RANKS: Record<FindingSeverity, number> = { low: 1, medium: 2, high: 3 };
function rank(s: FindingSeverity): number {
  return RANKS[s];
}

/** Highest severity in a list, or null. */
export function topSeverity(fs: { severity: FindingSeverity }[]): FindingSeverity | null {
  let top: FindingSeverity | null = null;
  for (const f of fs) if (!top || rank(f.severity) > rank(top)) top = f.severity;
  return top;
}

/** A stable signature of the medium+ findings (rule ids), to tell new findings from old. */
export function findingSig(fs: GatewayDefFinding[] | null | undefined): string {
  return (fs ?? []).filter((f) => f.severity !== 'low').map((f) => `${f.category}:${f.ruleId}`).sort().join(',');
}

/** Reads GatewayTargetTool.defFindings defensively (null for rows not scanned yet). */
export function readDefFindings(raw: unknown): StoredDefFindings | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<StoredDefFindings>;
  return { v: Number(r.v) || 0, current: Array.isArray(r.current) ? r.current : [], approved: Array.isArray(r.approved) ? r.approved : null };
}
