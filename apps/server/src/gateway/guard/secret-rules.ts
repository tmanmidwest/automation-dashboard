/**
 * The gateway's shared secret detector (docs/mcp-gateway.md, "Call log privacy").
 *
 * Pure functions, no Nest: finds credentials and (optionally) personal data in text and
 * replaces each with `[redacted:<type>]`. Used today to scrub what the call log, the server
 * log and the audit trail keep about a gateway call; result scanning (next PRs) reuses it.
 *
 * Three kinds of rule:
 *  - token formats (AWS, GitHub, Slack, Stripe, JWTs, PEM private keys, …), always on;
 *  - context rules (`password=…`, `Authorization: Bearer …`, `https://user:pw@host`,
 *    `?api_key=…`), always on; they keep the label and replace only the value;
 *  - personal data (card numbers, US SSNs, phone numbers, email addresses), each a switch.
 * Plus exact matches against Cerebro's own vault values, through a keyed-digest lookup the
 * caller supplies (the detector never sees the vault's plaintext).
 *
 * Bump SECRET_RULES_VERSION whenever a rule is added or changed: stored rows are re-scrubbed
 * until they carry the current version.
 */

export const SECRET_RULES_VERSION = 1;

export interface PiiSwitches {
  cards: boolean;
  ssn: boolean;
  phone: boolean;
  email: boolean;
}

export const DEFAULT_PII: PiiSwitches = { cards: true, ssn: true, phone: false, email: false };

/** The version stamped on a scrubbed row: rule set plus which personal-data switches were on. */
export function redactVersion(pii: PiiSwitches): number {
  const mask = (pii.cards ? 1 : 0) | (pii.ssn ? 2 : 0) | (pii.phone ? 4 : 0) | (pii.email ? 8 : 0);
  return SECRET_RULES_VERSION * 16 + mask;
}

export interface ScrubOptions {
  pii: PiiSwitches;
  /** True when this exact string is a value held in Cerebro's vault. */
  isVaultValue?: (candidate: string) => boolean;
}

export interface ScrubResult {
  text: string;
  /** Redactions made, by type. */
  hits: Record<string, number>;
  count: number;
}

const mark = (type: string) => `[redacted:${type}]`;

interface TokenRule {
  type: string;
  re: RegExp;
  /** Extra check on the match (e.g. Luhn); false keeps the text. */
  valid?: (m: string) => boolean;
}

/** Whole-match rules: the entire match is a secret. Order matters (most specific first). */
const TOKEN_RULES: TokenRule[] = [
  { type: 'private_key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g },
  { type: 'github_token', re: /\bgithub_pat_[A-Za-z0-9_]{40,}\b/g },
  { type: 'github_token', re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g },
  { type: 'gitlab_token', re: /\bglpat-[A-Za-z0-9_-]{20,}\b/g },
  { type: 'slack_webhook', re: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]{20,}/g },
  { type: 'slack_token', re: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g },
  { type: 'stripe_key', re: /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}\b/g },
  { type: 'anthropic_key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { type: 'openai_key', re: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}\b/g },
  { type: 'google_api_key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { type: 'aws_access_key', re: /\b(?:AKIA|ASIA|AGPA|AIDA|AROA)[0-9A-Z]{16}\b/g },
  { type: 'npm_token', re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { type: 'docker_token', re: /\bdckr_pat_[A-Za-z0-9_-]{20,}\b/g },
  { type: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
];

interface ContextRule {
  type: string;
  re: RegExp;
  /** Extra check on the value; false keeps the text. */
  valid?: (value: string) => boolean;
}

/** A value that looks generated rather than a word: 12+ characters with a digit or mixed case. */
const looksGenerated = (v: string) => v.length >= 12 && (/\d/.test(v) || (/[a-z]/.test(v) && /[A-Z]/.test(v)));

/**
 * Label-plus-value rules: group 1 is the label kept as is, group 2 the value replaced.
 * The value must look like a credential (4+ characters) so prose like "password: see vault"
 * is still caught but "password=" alone is left.
 */
const CONTEXT_RULES: ContextRule[] = [
  { type: 'bearer_token', re: /(\b(?:Bearer|Basic|Token)\s+)([A-Za-z0-9._~+/=-]{16,})/g },
  { type: 'url_password', re: /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@"']+:)([^\s@/"']{1,})(?=@)/gi },
  {
    type: 'url_secret',
    re: /([?&](?:api[_-]?key|apikey|key|token|access[_-]?token|refresh[_-]?token|id[_-]?token|secret|client[_-]?secret|password|passwd|pwd|sig|signature|auth|code)=)([^&\s"'#<>]{4,})/gi,
  },
  {
    type: 'password',
    re: /(\b(?:password|passwd|pwd|pass|passphrase)\b["']?\s*[:=]\s*["']?)([^\s"',;&}\]]{4,})/gi,
  },
  {
    type: 'secret',
    re: /(\b(?:secret|client[_-]?secret|api[_-]?key|apikey|access[_-]?key|secret[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|token)\b["']?\s*[:=]\s*["']?)([^\s"',;&}\]]{6,})/gi,
    valid: looksGenerated,
  },
];

function luhn(digits: string): boolean {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

/** Card numbers: 15–16 digits starting 3–6 (Amex, Visa, Mastercard, Discover), Luhn-valid. */
const CARD_RULE: TokenRule = {
  type: 'card_number',
  re: /(?<![\d.])[3-6]\d{2,3}(?:[ -]?\d){11,12}(?![\d.])/g,
  valid: (m) => {
    const d = m.replace(/[ -]/g, '');
    return (d.length === 15 || d.length === 16) && luhn(d);
  },
};
const SSN_RULE: TokenRule = { type: 'ssn', re: /(?<!\d)(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?!\d)/g };
const PHONE_RULE: TokenRule = {
  type: 'phone',
  re: /(?<![\w+])(?:\+?1[ .-]?)?(?:\(\d{3}\)\s?|\d{3}[ .-])\d{3}[ .-]\d{4}(?!\d)/g,
};
const EMAIL_RULE: TokenRule = { type: 'email', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g };

/** Splits text into candidates for the vault lookup. */
const OUTER_SPLIT = /[\s"'`,;()<>[\]{}|\\]+/;
const INNER_SPLIT = /[=&:@/?#]+/;
const MIN_VAULT_LEN = 8;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Scrubs one string. Never throws on odd input; non-strings come back unchanged. */
export function scrubText(input: string, opts: ScrubOptions): ScrubResult {
  const hits: Record<string, number> = {};
  const add = (type: string, n = 1) => {
    hits[type] = (hits[type] ?? 0) + n;
  };
  if (typeof input !== 'string' || input.length === 0) return { text: input, hits, count: 0 };
  let text = input;

  for (const rule of TOKEN_RULES) {
    text = text.replace(rule.re, (m) => {
      if (rule.valid && !rule.valid(m)) return m;
      add(rule.type);
      return mark(rule.type);
    });
  }
  for (const rule of CONTEXT_RULES) {
    text = text.replace(rule.re, (m, label: string, value: string) => {
      if (value.startsWith('[redacted:') || (rule.valid && !rule.valid(value))) return m;
      add(rule.type);
      return `${label}${mark(rule.type)}`;
    });
  }

  if (opts.isVaultValue) {
    const found = new Set<string>();
    for (const outer of text.split(OUTER_SPLIT)) {
      if (outer.length < MIN_VAULT_LEN || outer.startsWith('[redacted:') || outer.startsWith('redacted:')) continue;
      if (opts.isVaultValue(outer)) {
        found.add(outer);
        continue;
      }
      for (const inner of outer.split(INNER_SPLIT)) {
        if (inner.length >= MIN_VAULT_LEN && inner !== outer && opts.isVaultValue(inner)) found.add(inner);
      }
    }
    for (const value of [...found].sort((a, b) => b.length - a.length)) {
      const re = new RegExp(escapeRe(value), 'g');
      text = text.replace(re, () => {
        add('vault');
        return mark('vault');
      });
    }
  }

  const pii: TokenRule[] = [];
  if (opts.pii.cards) pii.push(CARD_RULE);
  if (opts.pii.ssn) pii.push(SSN_RULE);
  if (opts.pii.phone) pii.push(PHONE_RULE);
  if (opts.pii.email) pii.push(EMAIL_RULE);
  for (const rule of pii) {
    text = text.replace(rule.re, (m) => {
      if (rule.valid && !rule.valid(m)) return m;
      add(rule.type);
      return mark(rule.type);
    });
  }

  const count = Object.values(hits).reduce((a, b) => a + b, 0);
  return { text, hits, count };
}

/**
 * Scrubs every string inside a JSON-like value (object keys are kept). Returns a new value;
 * the input is not changed.
 */
export function scrubDeep(value: unknown, opts: ScrubOptions): { value: unknown; hits: Record<string, number>; count: number } {
  const hits: Record<string, number> = {};
  let count = 0;
  const walk = (v: unknown, depth: number): unknown => {
    if (typeof v === 'string') {
      const r = scrubText(v, opts);
      if (r.count) {
        count += r.count;
        for (const [k, n] of Object.entries(r.hits)) hits[k] = (hits[k] ?? 0) + n;
      }
      return r.text;
    }
    if (depth > 8 || v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = walk(x, depth + 1);
    return out;
  };
  return { value: walk(value, 0), hits, count };
}
