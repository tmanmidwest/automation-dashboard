import { runSsh, shellQuote, type SshConfig } from '../docker/docker-ssh';

/**
 * Nextcloud's command-line tool (`occ`) over SSH, for the few things the HTTP API
 * can't do: the admin "Security & setup warnings", maintenance mode, a cron pass, and
 * reading the tail of Nextcloud's own log file (nextcloud.log).
 *
 * Least privilege: Cerebro logs in as an ordinary user (e.g. `cerebro`) whose ONLY
 * power is a sudoers rule naming these exact commands as the web-server user — no shell
 * as www-data, no other occ commands. `sudoersSnippet()` prints that rule. Every command
 * Cerebro sends is one of OCC_COMMANDS, built from fixed strings plus the paths in the
 * connector settings (validated, then shell-quoted). See docs/connectors/nextcloud.md.
 */

export interface OccSettings {
  /** Absolute path to occ, e.g. /var/www/nextcloud/occ. */
  occPath: string;
  /** Absolute path to php, e.g. /usr/bin/php. */
  phpPath: string;
  /** The web-server user that owns Nextcloud's files, e.g. www-data. */
  webUser: string;
  /** Nextcloud's log file (config.php `logfile`, default <datadirectory>/nextcloud.log). */
  logPath: string;
}

export const OCC_DEFAULTS: OccSettings = { occPath: '/var/www/nextcloud/occ', phpPath: '/usr/bin/php', webUser: 'www-data', logPath: '/var/www/nextcloud/data/nextcloud.log' };

/** How many log lines one read takes (the sudoers rule names this exact number). */
export const LOG_TAIL_LINES = 5000;
const TAIL_BIN = '/usr/bin/tail';

/** The only commands Cerebro ever runs: the binary (php or tail) and its exact arguments.
 *  `{occ}` / `{cron}` / `{log}` are the configured paths. */
export const OCC_COMMANDS = {
  setupchecks: { bin: 'php', args: ['{occ}', 'setupchecks', '--output=json'] },
  status: { bin: 'php', args: ['{occ}', 'status', '--output=json'] },
  maintenanceOn: { bin: 'php', args: ['{occ}', 'maintenance:mode', '--on'] },
  maintenanceOff: { bin: 'php', args: ['{occ}', 'maintenance:mode', '--off'] },
  cron: { bin: 'php', args: ['-f', '{cron}'] },
  logTail: { bin: 'tail', args: ['-n', String(LOG_TAIL_LINES), '{log}'] },
} as const;
export type OccCommand = keyof typeof OCC_COMMANDS;

const SAFE_PATH = /^\/[A-Za-z0-9._\-/]+$/;
const SAFE_USER = /^[a-z_][a-z0-9_.-]{0,31}$/i;

/** Settings from connector config, with defaults; throws a readable error on anything unsafe. */
export function occSettings(config: Record<string, unknown>): OccSettings {
  const s = (k: string) => (typeof config[k] === 'string' ? (config[k] as string).trim() : '');
  const out: OccSettings = {
    occPath: s('occPath') || OCC_DEFAULTS.occPath,
    phpPath: s('phpPath') || OCC_DEFAULTS.phpPath,
    webUser: s('webUser') || OCC_DEFAULTS.webUser,
    logPath: s('logPath') || OCC_DEFAULTS.logPath,
  };
  if (!SAFE_PATH.test(out.occPath) || out.occPath.includes('..') || !/\/occ$/.test(out.occPath)) throw new Error('The occ path must be an absolute path ending in /occ, e.g. /var/www/nextcloud/occ.');
  if (!SAFE_PATH.test(out.phpPath) || out.phpPath.includes('..')) throw new Error('The php path must be an absolute path, e.g. /usr/bin/php.');
  if (!SAFE_USER.test(out.webUser)) throw new Error('The web-server user must be a plain user name, e.g. www-data.');
  if (!SAFE_PATH.test(out.logPath) || out.logPath.includes('..') || !/\.log$/.test(out.logPath)) throw new Error('The log path must be an absolute path ending in .log, e.g. /var/www/nextcloud/data/nextcloud.log.');
  return out;
}

/** cron.php sits next to occ. */
function cronPath(s: OccSettings): string {
  return s.occPath.replace(/\/occ$/, '/cron.php');
}

/** Binary + arguments for one command, paths filled in. */
function argv(cmd: OccCommand, s: OccSettings): string[] {
  const c = OCC_COMMANDS[cmd];
  const bin = c.bin === 'tail' ? TAIL_BIN : s.phpPath;
  return [bin, ...c.args.map((a) => (a === '{occ}' ? s.occPath : a === '{cron}' ? cronPath(s) : a === '{log}' ? s.logPath : a))];
}

/** The exact shell line sent over SSH. `sudo -n` never prompts: a missing rule fails fast. */
export function occCommandLine(cmd: OccCommand, s: OccSettings): string {
  return ['sudo', '-n', '-u', s.webUser, ...argv(cmd, s)].map(shellQuote).join(' ');
}

/** The sudoers rule to install on the Nextcloud box (visudo -f /etc/sudoers.d/cerebro-nextcloud). */
export function sudoersSnippet(sshUser: string, s: OccSettings): string {
  // sudoers treats , : = \ in arguments as special, so escape them.
  const esc = (a: string) => a.replace(/([,:=\\])/g, '\\$1');
  const user = SAFE_USER.test(sshUser) ? sshUser : 'cerebro';
  const lines = (Object.keys(OCC_COMMANDS) as OccCommand[]).map((c) => `${user} ALL=(${s.webUser}) NOPASSWD: ${argv(c, s).map(esc).join(' ')}`);
  return ['# Cerebro: read Nextcloud setup checks and log, toggle maintenance mode, run cron. Nothing else.', ...lines].join('\n');
}

export interface OccResult { ok: boolean; stdout: string; message: string }

/** Run one allow-listed command. Never throws for a non-zero exit; throws on SSH failure. */
export async function runOcc(ssh: SshConfig, cmd: OccCommand, s: OccSettings, timeoutMs = 120_000): Promise<OccResult> {
  const r = await runSsh(ssh, occCommandLine(cmd, s), undefined, timeoutMs);
  if (r.code === 0) return { ok: true, stdout: r.stdout, message: r.stdout.trim().split('\n').slice(-1)[0] ?? '' };
  const err = (r.stderr || r.stdout).trim();
  if (/a password is required|not allowed to execute|may not run sudo|sorry, user/i.test(err)) {
    return { ok: false, stdout: r.stdout, message: `The SSH user isn't allowed to run this. Install the sudoers rule from the Nextcloud connector's setup notes. (${err.split('\n')[0]})` };
  }
  return { ok: false, stdout: r.stdout, message: err.split('\n').slice(-3).join(' ').slice(0, 400) || `exit code ${r.code}` };
}

// ── setup checks ───────────────────────────────────────────────────

export type SetupSeverity = 'success' | 'info' | 'warning' | 'error';
export interface SetupCheck {
  id: string;
  category: string;
  name: string;
  severity: SetupSeverity;
  description: string;
  link?: string;
}

/**
 * Parse `occ setupchecks --output=json`. Expected shape (Nextcloud 28+):
 * `{ "<category>": { "<check id>": { name, severity, description, linkToDoc } } }`.
 * Parsed tolerantly — any nested object carrying a `severity` counts — so a shape
 * change between versions degrades to fewer checks rather than a crash.
 */
export function parseSetupChecks(stdout: string): SetupCheck[] {
  const start = stdout.indexOf('{');
  if (start < 0) throw new Error('occ setupchecks printed no JSON (needs Nextcloud 28 or later).');
  let root: unknown;
  try {
    root = JSON.parse(stdout.slice(start));
  } catch {
    throw new Error('Could not parse occ setupchecks output as JSON.');
  }
  const out: SetupCheck[] = [];
  const walk = (node: unknown, path: string[]) => {
    if (!node || typeof node !== 'object') return;
    const o = node as Record<string, unknown>;
    if (typeof o.severity === 'string') {
      const sev = normSeverity(o.severity);
      const id = path.join('/') || String(o.name ?? 'check');
      out.push({
        id,
        category: path.length > 1 ? path[0] : 'system',
        name: str(o.name) || path[path.length - 1] || 'Check',
        severity: sev,
        description: stripTags(str(o.description) || str(o.message) || ''),
        ...(str(o.linkToDoc) || str(o.link) ? { link: str(o.linkToDoc) || str(o.link) } : {}),
      });
      return;
    }
    for (const [k, v] of Object.entries(o)) walk(v, [...path, k]);
  };
  walk(root, []);
  return out;
}

function normSeverity(v: string): SetupSeverity {
  const s = v.toLowerCase();
  return s === 'error' ? 'error' : s === 'warning' ? 'warning' : s === 'info' ? 'info' : 'success';
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** Descriptions can carry {placeholders} or a little HTML; keep the text readable. One pass
 *  over the characters drops everything from a `<` to the next `>`, and no angle bracket
 *  survives, so nested tricks like "<scr<b>ipt>" leave no markup. */
function stripTags(v: string): string {
  let out = '';
  let depth = 0;
  for (const ch of v) {
    if (ch === '<') { depth++; continue; }
    if (ch === '>') { if (depth > 0) depth--; continue; }
    if (depth === 0) out += ch;
  }
  return out.replace(/\s+/g, ' ').trim();
}

// ── log (nextcloud.log, one JSON object per line) ──────────────────

/** Nextcloud log levels: 0 debug, 1 info, 2 warning, 3 error, 4 fatal. */
export type LogLevel = 'warning' | 'error' | 'fatal';

export interface LogGroup {
  /** Stable, URL-safe id for the group (app + message). */
  id: string;
  level: LogLevel;
  app: string;
  message: string;
  count: number;
  /** Entries in the last 24 hours (relative to `now` passed to the parser). */
  count24h: number;
  firstSeen: string;
  lastSeen: string;
  /** The newest entry's extra context, for the detail drawer. */
  sample: { user?: string; url?: string; method?: string; remoteAddr?: string; exception?: string; file?: string; version?: string; reqId?: string };
}

/**
 * Parse the tail of nextcloud.log (JSON lines) into groups of warnings/errors with the
 * same app + message, newest first. Lines that aren't JSON (a rotated file's header, a
 * stray PHP notice) are skipped. Numbers in messages (ids, sizes, timestamps) are
 * blanked for grouping, so "Lock wait 1234 ms" and "Lock wait 98 ms" count together.
 */
export function parseNextcloudLog(text: string, now: Date = new Date(), minLevel = 2): { groups: LogGroup[]; lines: number; from?: string; to?: string } {
  const dayAgo = now.getTime() - 86_400_000;
  const groups = new Map<string, LogGroup>();
  let lines = 0;
  let from: string | undefined;
  let to: string | undefined;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line.startsWith('{')) continue;
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    lines++;
    const time = str(e.time);
    if (time) {
      if (!from || time < from) from = time;
      if (!to || time > to) to = time;
    }
    const lvl = Number(e.level);
    if (!Number.isFinite(lvl) || lvl < minLevel) continue;
    const level: LogLevel = lvl >= 4 ? 'fatal' : lvl === 3 ? 'error' : 'warning';
    const app = str(e.app) || 'core';
    const { message, exception, file } = logMessage(e);
    const norm = message.replace(/\b[0-9a-f]{8,}\b/gi, '#').replace(/\d+/g, '#').slice(0, 300);
    const key = `${level}|${app}|${norm}`;
    const recent = time && Date.parse(time) >= dayAgo ? 1 : 0;
    const g = groups.get(key);
    const sample = {
      user: str(e.user) && str(e.user) !== '--' ? str(e.user) : undefined,
      url: str(e.url) || undefined,
      method: str(e.method) || undefined,
      remoteAddr: str(e.remoteAddr) || undefined,
      exception,
      file,
      version: str(e.version) || undefined,
      reqId: str(e.reqId) || undefined,
    };
    if (!g) {
      groups.set(key, { id: groupId(key), level, app, message: message.slice(0, 500), count: 1, count24h: recent, firstSeen: time, lastSeen: time, sample });
    } else {
      g.count++;
      g.count24h += recent;
      if (time && (!g.firstSeen || time < g.firstSeen)) g.firstSeen = time;
      if (time && (!g.lastSeen || time >= g.lastSeen)) { g.lastSeen = time; g.message = message.slice(0, 500); g.sample = sample; }
    }
  }
  const rank: Record<LogLevel, number> = { fatal: 0, error: 1, warning: 2 };
  return {
    groups: [...groups.values()].sort((a, b) => rank[a.level] - rank[b.level] || b.lastSeen.localeCompare(a.lastSeen) || b.count - a.count),
    lines,
    from,
    to,
  };
}

/** The readable message of one entry: plain string, or the exception's Message/Exception. */
function logMessage(e: Record<string, unknown>): { message: string; exception?: string; file?: string } {
  const m = e.message;
  const ex = (e.exception && typeof e.exception === 'object' ? e.exception : m && typeof m === 'object' ? m : null) as Record<string, unknown> | null;
  if (ex) {
    const cls = str(ex.Exception) || str(ex.exception);
    const msg = str(ex.Message) || str(ex.message) || (typeof m === 'string' ? m : '');
    const file = str(ex.File) ? `${str(ex.File)}${ex.Line ? `:${ex.Line}` : ''}` : undefined;
    return { message: stripTags(msg || cls || 'Exception'), exception: cls || undefined, file };
  }
  return { message: stripTags(typeof m === 'string' ? m : JSON.stringify(m ?? '')) };
}

/** A short, URL-safe id from the group key (FNV-1a). */
function groupId(key: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `log-${h.toString(16)}`;
}
