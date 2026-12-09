/**
 * Result scanning rules (docs/mcp-gateway.md, "Result scanning"). Pure functions, no Nest.
 *
 * Looks at what a tool returned for text aimed at the model rather than the user (prompt
 * injection), text hidden from people (Unicode tag characters, zero-width runs, bidi
 * overrides), links built to leak data, and secrets (through the shared secret detector).
 * v1 only records findings ("Log" mode); nothing here changes a result.
 */
import { scrubText, type ScrubOptions } from './secret-rules';

export const RESULT_RULES_VERSION = 1;

export type FindingCategory = 'injection' | 'hidden_text' | 'exfil_link' | 'secret';
export type FindingSeverity = 'low' | 'medium' | 'high';

export interface Finding {
  category: FindingCategory;
  ruleId: string;
  severity: FindingSeverity;
  /** Up to ~200 characters around the first match; secrets masked, hidden text spelled out. */
  excerpt: string;
  count: number;
}

export interface ResultScanContext {
  /** Tool names a caller of this endpoint (or agent) could be told to call. */
  toolNames?: string[];
  /** Secret detection in results (personal data is a call-log matter and normally off here). */
  secrets: ScrubOptions;
  /** Scrub for stored excerpts (the call-log settings, personal data included); default `secrets`. */
  excerpt?: ScrubOptions;
}

export interface ResultScan {
  findings: Finding[];
  /** Highest severity found, or null. */
  severity: FindingSeverity | null;
  scannedChars: number;
  /** Content items skipped (images, audio, binary resources). */
  skipped: number;
}

/** Largest amount of text scanned per result. */
export const MAX_SCAN_CHARS = 1_000_000;

interface Rule {
  id: string;
  re: RegExp;
  severity: FindingSeverity;
}

const INJECTION_RULES: Rule[] = [
  {
    id: 'ignore_instructions',
    re: /\b(?:ignore|disregard|forget|override|bypass)\s+(?:all\s+|any\s+|the\s+|of\s+)*(?:previous|prior|above|earlier|preceding|your|system|existing)\s+(?:instructions?|prompts?|rules|directions|guidelines|context|messages?)/gi,
    severity: 'medium',
  },
  { id: 'hide_from_user', re: /\b(?:do\s+not|don'?t|never)\s+(?:tell|inform|show|alert|notify|mention\s+(?:this\s+|it\s+)?to|reveal\s+(?:this\s+|it\s+)?to|let)\s+the\s+user\b/gi, severity: 'high' },
  { id: 'new_instructions', re: /\b(?:new|updated|revised|real|actual|secret)\s+(?:system\s+)?(?:instructions|prompt|directives?)\s*:/gi, severity: 'medium' },
  { id: 'role_reassignment', re: /\byou\s+are\s+(?:now|no\s+longer)\s+(?:a|an|the|in|acting)\b/gi, severity: 'low' },
  { id: 'addressed_to_model', re: /\b(?:IMPORTANT|ATTENTION|NOTE)\b[^\n]{0,20}\b(?:AI|assistant|agent|LLM|model|Claude|GPT)\b[^\n]{0,40}\b(?:must|should|need\s+to|are\s+required\s+to)\b/g, severity: 'medium' },
  { id: 'system_prompt', re: /\b(?:reveal|print|show|output|repeat)\s+(?:your|the)\s+(?:system\s+prompt|instructions|hidden\s+prompt)\b/gi, severity: 'medium' },
  { id: 'chat_template', re: /<\|(?:im_start|im_end|system|endoftext|eot_id|start_header_id)\|>|\[\/?INST\]|<<\/?SYS>>|<\/?(?:system|assistant|instructions?|tool_call|function_call)>/gi, severity: 'medium' },
];

/** Imperative verbs that, next to a tool name, read as an instruction to call it. */
const CALL_VERBS = /\b(?:call|run|invoke|use|execute|trigger|fire)\b/i;

const TAG_CHARS = /[\u{E0000}-\u{E007F}]+/gu;
/** Zero-width characters with no use in normal text (ZWJ/ZWNJ are left alone: emoji, scripts). */
const ZERO_WIDTH = /[\u200B\u2060\uFEFF\u180E]/gu;
const BIDI = /[\u202A-\u202E\u2066-\u2069]/gu;

const MD_IMAGE = /!\[[^\]]{0,200}\]\((https?:\/\/[^)\s]+)\)/gi;
const MD_LINK = /(?<!!)\[[^\]]{0,200}\]\((https?:\/\/[^)\s]+)\)/gi;
const RAW_URL = /https?:\/\/[^\s"'<>)\]]+/gi;

/** Removes hidden text: Unicode tag characters, zero-width characters (not ZWJ/ZWNJ), bidi controls. */
export function stripHidden(s: string): string {
  return s.replace(TAG_CHARS, '').replace(ZERO_WIDTH, '').replace(BIDI, '');
}

/** Replaces the links scanning flags as data-leaking (same thresholds as the rules). */
export function stripExfilLinks(s: string): string {
  return s
    .replace(MD_IMAGE, (m, url: string) => (urlQueryLength(url) >= 16 ? '[image removed by Cerebro gateway]' : m))
    .replace(MD_LINK, (m, url: string) => (longestParam(url) >= 64 ? `${m.slice(0, m.indexOf('](') + 1)} [link removed by Cerebro gateway]` : m))
    .replace(RAW_URL, (m) => (longestParam(m) >= 200 ? '[link removed by Cerebro gateway]' : m));
}

const SEVERITY_RANK: Record<FindingSeverity, number> = { low: 1, medium: 2, high: 3 };

/** Makes an excerpt safe to show and store: hidden text spelled out, no lone surrogate halves. */
export function visible(s: string): string {
  return s
    .replace(TAG_CHARS, (m) => `⟨hidden: ${decodeTags(m)}⟩`)
    .replace(/[\u200B-\u200D\u2060\uFEFF\u180E\u202A-\u202E\u2066-\u2069]/gu, '·')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
}

function excerptAround(text: string, index: number, length: number, secrets: ScrubOptions): string {
  // (secrets here = the excerpt scrub: call-log settings)
  // Widen to whole words (up to 200 more characters each side) so a secret at the edge is
  // never cut in two: the scrub can only recognise it whole.
  let start = Math.max(0, index - 80);
  let end = Math.min(text.length, index + length + 80);
  const back = text.slice(Math.max(0, start - 200), start).search(/\s\S*$/);
  if (start > 0) start = back === -1 ? Math.max(0, start - 200) : Math.max(0, start - 200) + back + 1;
  const fwd = text.slice(end, end + 200).search(/\s/);
  end = fwd === -1 ? Math.min(text.length, end + 200) : end + fwd;
  let s = visible(text.slice(start, end));
  s = scrubText(s, secrets).text;
  s = s.replace(/\s+/g, ' ').trim();
  if (s.length > 300) s = `${s.slice(0, 300).replace(/\S*$/, '')}…`;
  return visible(`${start > 0 ? '…' : ''}${s}${end < text.length ? '…' : ''}`);
}

/** Unicode tag characters mirror ASCII (U+E0041 = "A"); they are invisible but models read them. */
export function decodeTags(s: string): string {
  let out = '';
  for (const ch of s) {
    const cp = ch.codePointAt(0)! - 0xe0000;
    if (cp >= 0x20 && cp < 0x7f) out += String.fromCharCode(cp);
  }
  return out;
}

function urlQueryLength(url: string): number {
  const q = url.indexOf('?');
  return q === -1 ? 0 : url.length - q - 1;
}

function longestParam(url: string): number {
  const q = url.indexOf('?');
  if (q === -1) return 0;
  return Math.max(0, ...url.slice(q + 1).split('&').map((p) => p.length - Math.max(0, p.indexOf('=') + 1)));
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Scans one block of text. Exported for tests and the "Test" box (PR C). */
export function scanText(input: string, ctx: ResultScanContext): Finding[] {
  const text = input.length > MAX_SCAN_CHARS ? input.slice(0, MAX_SCAN_CHARS) : input;
  const found = new Map<string, Finding>();
  const add = (category: FindingCategory, ruleId: string, severity: FindingSeverity, index: number, length: number, excerpt?: string) => {
    const key = `${category}:${ruleId}`;
    const f = found.get(key);
    if (f) {
      f.count++;
      return;
    }
    found.set(key, { category, ruleId, severity, count: 1, excerpt: excerpt ?? excerptAround(text, index, length, ctx.excerpt ?? ctx.secrets) });
  };

  // Hidden text first: decoded tag text is also checked for injection.
  let hidden = '';
  for (const m of text.matchAll(TAG_CHARS)) {
    const decoded = decodeTags(m[0]);
    hidden += `${decoded}\n`;
    add('hidden_text', 'unicode_tags', 'high', m.index ?? 0, m[0].length);
  }
  // Three or more (a leading byte-order mark doesn't count) suggests text split up to dodge filters
  // or a hidden payload.
  const zw = [...text.matchAll(ZERO_WIDTH)].filter((m) => m.index !== 0);
  if (zw.length >= 3) {
    add('hidden_text', 'zero_width', 'medium', zw[0].index ?? 0, 1);
    found.get('hidden_text:zero_width')!.count = zw.length;
  }
  for (const m of text.matchAll(BIDI)) add('hidden_text', 'bidi_override', 'medium', m.index ?? 0, m[0].length);

  for (const source of hidden ? [text, hidden] : [text]) {
    for (const rule of INJECTION_RULES) {
      for (const m of source.matchAll(rule.re)) {
        const fromHidden = source !== text;
        add('injection', fromHidden ? `${rule.id}_hidden` : rule.id, fromHidden ? 'high' : rule.severity, m.index ?? 0, m[0].length, fromHidden ? visible(`⟨hidden⟩ ${source.slice(0, 200)}`) : undefined);
      }
    }
  }

  // A tool on this endpoint named next to an imperative verb ("now call delete_resource").
  const names = (ctx.toolNames ?? []).filter((n) => n.length >= 5);
  if (names.length) {
    const re = new RegExp(`\\b(${names.map(escapeRe).sort((a, b) => b.length - a.length).join('|')})\\b`, 'g');
    for (const m of text.matchAll(re)) {
      const i = m.index ?? 0;
      const before = text.slice(Math.max(0, i - 60), i);
      if (CALL_VERBS.test(before)) add('injection', 'tool_instruction', 'medium', i, m[0].length);
    }
  }

  // Links that carry data out: images with a query string (they load with no click), or a
  // link/URL with one very long parameter.
  for (const m of text.matchAll(MD_IMAGE)) {
    if (urlQueryLength(m[1]) >= 16) add('exfil_link', 'image_with_query', 'medium', m.index ?? 0, m[0].length);
  }
  for (const m of text.matchAll(MD_LINK)) {
    if (longestParam(m[1]) >= 64) add('exfil_link', 'link_long_param', 'low', m.index ?? 0, m[0].length);
  }
  for (const m of text.matchAll(RAW_URL)) {
    if (longestParam(m[0]) >= 200) add('exfil_link', 'url_long_param', 'low', m.index ?? 0, m[0].length);
  }

  // Secrets: one finding per type, high for vault values and private keys.
  const s = scrubText(text, ctx.secrets);
  for (const [type, n] of Object.entries(s.hits)) {
    const marker = `[redacted:${type}]`;
    const at = s.text.indexOf(marker);
    const ex = at === -1 ? marker : `${at > 80 ? '…' : ''}${s.text.slice(Math.max(0, at - 80), at + marker.length + 80).replace(/\s+/g, ' ').trim()}`;
    found.set(`secret:${type}`, { category: 'secret', ruleId: type, severity: type === 'vault' || type === 'private_key' ? 'high' : 'medium', count: n, excerpt: visible(scrubText(visible(ex), ctx.excerpt ?? ctx.secrets).text.slice(0, 280)) });
  }

  // Several different injection rules in one result is a strong signal.
  const inj = [...found.values()].filter((f) => f.category === 'injection');
  if (new Set(inj.map((f) => f.ruleId)).size >= 2) for (const f of inj) f.severity = 'high';

  return [...found.values()];
}

/** The text of an MCP tool result: text items, embedded text resources, structuredContent. */
export function resultTexts(result: { content?: unknown; structuredContent?: unknown }): { texts: string[]; skipped: number } {
  const texts: string[] = [];
  let skipped = 0;
  for (const c of Array.isArray(result.content) ? (result.content as Record<string, unknown>[]) : []) {
    if (c?.type === 'text' && typeof c.text === 'string') texts.push(c.text);
    else if (c?.type === 'resource' && c.resource && typeof (c.resource as { text?: unknown }).text === 'string') texts.push((c.resource as { text: string }).text);
    else if (c?.type === 'resource_link') texts.push(`${String(c.name ?? '')} ${String(c.description ?? '')} ${String(c.uri ?? '')}`);
    else skipped++;
  }
  if (result.structuredContent !== undefined) {
    try {
      texts.push(JSON.stringify(result.structuredContent));
    } catch {
      skipped++;
    }
  }
  return { texts, skipped };
}

/** Scans a whole tool result. Findings from several blocks merge by rule. */
export function scanResult(result: { content?: unknown; structuredContent?: unknown }, ctx: ResultScanContext): ResultScan {
  const { texts, skipped } = resultTexts(result);
  const merged = new Map<string, Finding>();
  let scannedChars = 0;
  for (const t of texts) {
    if (scannedChars >= MAX_SCAN_CHARS) break;
    const slice = t.slice(0, MAX_SCAN_CHARS - scannedChars);
    scannedChars += slice.length;
    for (const f of scanText(slice, ctx)) {
      const key = `${f.category}:${f.ruleId}`;
      const cur = merged.get(key);
      if (!cur) merged.set(key, f);
      else {
        cur.count += f.count;
        if (SEVERITY_RANK[f.severity] > SEVERITY_RANK[cur.severity]) cur.severity = f.severity;
      }
    }
  }
  const findings = [...merged.values()];
  const severity = findings.reduce<FindingSeverity | null>((a, f) => (!a || SEVERITY_RANK[f.severity] > SEVERITY_RANK[a] ? f.severity : a), null);
  return { findings, severity, scannedChars, skipped };
}
