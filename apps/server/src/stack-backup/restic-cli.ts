import { spawn } from 'node:child_process';
import type { BackupTargetKind } from '@cerebro/shared';

/**
 * Restic invocation shared by both execution sites: the server itself (probe,
 * init, snapshots, and — from Phase 4 — forget/prune with the full credential),
 * and the helper container on a Docker host (backup/restore, which needs the
 * volumes mounted). Only the environment differs, so it is built once here.
 *
 * See docs/stack-backup.md.
 */
export interface ResticRepoAuth {
  kind: BackupTargetKind;
  /** e.g. "b2:trevor-stacks:/" or "s3:https://nas:9000/stacks". */
  repository: string;
  password: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export class ResticError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
    this.name = 'ResticError';
  }
}

/**
 * The environment restic needs. Credentials only ever travel as environment
 * variables — never as command-line arguments, which are world-readable in the
 * process list on both the server and the Docker host.
 */
export function resticEnv(auth: ResticRepoAuth): Record<string, string> {
  const env: Record<string, string> = {
    RESTIC_REPOSITORY: auth.repository,
    RESTIC_PASSWORD: auth.password,
    // Non-interactive: never try to prompt, never emit progress spam into the run log.
    RESTIC_PROGRESS_FPS: '0',
  };
  if (auth.kind === 'b2') {
    env.B2_ACCOUNT_ID = auth.accessKeyId;
    env.B2_ACCOUNT_KEY = auth.secretAccessKey;
  } else {
    env.AWS_ACCESS_KEY_ID = auth.accessKeyId;
    env.AWS_SECRET_ACCESS_KEY = auth.secretAccessKey;
  }
  return env;
}

/** Turn a restic failure into something an operator can act on. */
export function friendlyRestic(err: unknown): ResticError {
  const e = err as { code?: string | number; stderr?: string; stdout?: string; message?: string } | undefined;
  const msg = (e?.stderr || '').toString() || e?.message || String(err);
  if ((e?.code as string) === 'ENOENT' && /restic/.test(e?.message || '')) {
    return new ResticError('The restic binary is not installed in the server image.', 'ENOENT');
  }
  if (/wrong password|invalid password|unable to open repository|decrypt/i.test(msg)) {
    return new ResticError('Restic could not decrypt the repository — check the repository password.', 'auth');
  }
  if (/unable to open config file|Is there a repository|repository .* does not exist|config: no such/i.test(msg)) {
    return new ResticError('No restic repository at that location yet.', 'norepo');
  }
  if (/b2_(authorize_account|list)|401|unauthorized|bad_?auth|InvalidAccessKeyId|SignatureDoesNotMatch/i.test(msg)) {
    return new ResticError('The storage provider rejected the credentials.', 'credentials');
  }
  if (isLockedOutput(msg)) {
    return new ResticError('The repository is locked by another restic run.', 'locked');
  }
  if (/no such host|dial tcp|timeout|connection refused|network is unreachable/i.test(msg)) {
    return new ResticError('Could not reach the backup repository — network or DNS problem.', 'network');
  }
  const first = msg.split('\n').map((l) => l.trim()).filter(Boolean)[0] || 'restic command failed.';
  return new ResticError(first);
}

/**
 * restic flag for commands that only READ the repository (snapshots, ls, dump,
 * cat). They then take no lock at all, so a slow listing can never block a
 * backup or prune, and a listing that is cut off can never strand a lock.
 */
export const NO_LOCK = '--no-lock';

/** How long a timed-out restic gets to remove its lock and exit before SIGKILL. */
const CANCEL_GRACE_MS = 60_000;

interface ResticExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/**
 * Run restic and wait for it to exit. On timeout restic is CANCELLED, not killed:
 * it gets SIGINT (restic's "clean up and exit", which removes its repository
 * lock) and its output pipes stay open while it does so, with SIGKILL only if it
 * has not exited within a grace period.
 *
 * Node's execFile `timeout` is not used on purpose: it closes the child's pipes
 * before signalling, so restic dies of SIGPIPE writing "cleaning up" and leaves
 * its lock behind — which then blocks retention, prune and checks until someone
 * unlocks the repository (seen live 2026-12-01).
 */
function spawnRestic(auth: ResticRepoAuth, args: string[], timeoutMs: number, maxBuffer: number): Promise<ResticExit> {
  return new Promise((resolve, reject) => {
    const child = spawn('restic', args, {
      env: { ...process.env, ...resticEnv(auth) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outLen = 0;
    let errLen = 0;
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill('SIGINT');
      killTimer = setTimeout(() => child.kill('SIGKILL'), CANCEL_GRACE_MS);
      killTimer.unref?.();
    };
    // Past maxBuffer the output is dropped (and the run cancelled if it is stdout,
    // which callers parse) rather than letting one huge listing exhaust memory.
    child.stdout.on('data', (b: Buffer) => {
      outLen += b.length;
      if (outLen <= maxBuffer) out.push(b);
      else cancel();
    });
    child.stderr.on('data', (b: Buffer) => {
      errLen += b.length;
      if (errLen <= maxBuffer) err.push(b);
    });
    const timer = setTimeout(() => { timedOut = true; cancel(); }, timeoutMs);
    timer.unref?.();
    child.on('error', (e) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      reject(e);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      const stdout = Buffer.concat(out).toString();
      const stderr = Buffer.concat(err).toString();
      if (outLen > maxBuffer && !timedOut) {
        reject(new ResticError(`restic produced more output than Cerebro keeps (${Math.round(maxBuffer / 1048576)} MiB).`));
        return;
      }
      resolve({ code, signal, stdout, stderr, timedOut });
    });
  });
}

function timeoutError(args: string[], timeoutMs: number): ResticError {
  return new ResticError(
    `restic ${args.find((a) => !a.startsWith('-')) ?? ''} did not finish within ${fmtDuration(timeoutMs)} and was cancelled.`,
    'timeout',
  );
}

/** Run restic on the Cerebro server itself. Used for probe/init and (Phase 4) prune. */
export async function runResticLocal(
  auth: ResticRepoAuth,
  args: string[],
  timeoutMs = 120_000,
): Promise<string> {
  let r: ResticExit;
  try {
    r = await spawnRestic(auth, args, timeoutMs, 32 * 1024 * 1024);
  } catch (err) {
    throw err instanceof ResticError ? err : friendlyRestic(err);
  }
  if (r.timedOut) throw timeoutError(args, timeoutMs);
  if (r.code !== 0) {
    throw friendlyRestic({ stderr: r.stderr, stdout: r.stdout, message: `restic exited ${r.code ?? r.signal}` });
  }
  return r.stdout;
}

/**
 * Run restic locally but hand back the exit code instead of throwing on it, so a
 * caller can treat restic's exit 3 ("snapshot written, some files unreadable")
 * as the warning it is. Still throws when restic cannot be run at all, is killed,
 * or times out.
 */
export async function runResticLocalTolerant(
  auth: ResticRepoAuth,
  args: string[],
  timeoutMs = 6 * 60 * 60 * 1000,
): Promise<{ code: number; stdout: string; stderr: string }> {
  let r: ResticExit;
  try {
    r = await spawnRestic(auth, args, timeoutMs, 64 * 1024 * 1024);
  } catch (err) {
    throw err instanceof ResticError ? err : friendlyRestic(err);
  }
  if (r.timedOut) throw timeoutError(args, timeoutMs);
  if (r.code === null) {
    throw friendlyRestic({ stderr: r.stderr, message: `restic was stopped by ${r.signal ?? 'a signal'}` });
  }
  return { code: r.code, stdout: r.stdout, stderr: r.stderr };
}

// ── Repository locks ────────────────────────────────────────────────

/** Does restic output say the repository is locked by someone else? */
export function isLockedOutput(text: string): boolean {
  return /repository is already locked|locked exclusively|unable to create lock/i.test(text);
}

/**
 * Remove STALE locks only — never a live one. restic calls a lock stale when it
 * has not been refreshed for 30 minutes (a running restic refreshes its lock
 * every 5) or when its process is gone on this same machine. So this is safe to
 * run at any time, even while another backup is genuinely running: that run's
 * lock is fresh and is left alone. `--remove-all` is deliberately never used.
 *
 * Needs the FULL credential (it deletes lock files); the append-only key Docker
 * hosts hold cannot do this, which is why it always runs on the server.
 */
export async function clearStaleLocks(auth: ResticRepoAuth): Promise<boolean> {
  const out = await runResticLocal(auth, ['unlock'], 2 * 60_000);
  // restic prints "successfully removed N locks" (newer) or "successfully removed locks".
  return /removed\s+[1-9]\d*\s+lock|successfully removed locks/i.test(out);
}

/**
 * Run a restic command; if it fails only because the repository is locked, clear
 * stale locks and try exactly once more. A lock that survives the clear belongs
 * to a run that is still alive, and the second failure says so.
 */
export async function withStaleLockRetry<T>(
  auth: ResticRepoAuth,
  fn: () => Promise<T>,
  onCleared?: (removed: boolean) => void,
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (!(err instanceof ResticError && err.code === 'locked')) throw err;
    const removed = await clearStaleLocks(auth).catch(() => false);
    onCleared?.(removed);
    try {
      return await fn();
    } catch (again) {
      if (again instanceof ResticError && again.code === 'locked') throw lockedByLiveRun();
      throw again;
    }
  }
}

/**
 * The same recovery for commands that report an exit code instead of throwing
 * (backup and restore, local or in a helper container on a Docker host). If the
 * run failed only because of a lock, stale locks are cleared with the FULL
 * credential — always from the server, since a host's append-only key cannot
 * delete lock files — and the run is repeated once.
 */
export async function retryIfStaleLocked<R extends { code: number; stdout: string; stderr: string }>(
  fullAuth: () => Promise<ResticRepoAuth>,
  run: () => Promise<R>,
  say?: (line: string) => void,
): Promise<R> {
  const first = await run();
  if (first.code === 0 || first.code === 3 || !isLockedOutput(`${first.stderr}\n${first.stdout}`)) return first;
  let removed = false;
  try {
    removed = await clearStaleLocks(await fullAuth());
  } catch (err) {
    say?.(`The repository is locked and Cerebro could not check it for stale locks: ${(err as Error).message}`);
    return first;
  }
  if (!removed) {
    say?.('The repository is locked by another restic run that is still active (or stopped under 30 minutes ago); not retrying.');
    return first;
  }
  say?.('The repository had a stale lock from a restic run that is no longer running; cleared it and retrying.');
  return run();
}

/** The error for a lock that is still being refreshed — i.e. a real, running restic. */
export function lockedByLiveRun(): ResticError {
  return new ResticError(
    'The repository is locked by another restic run that is still active (or stopped less than 30 minutes ago, before restic treats its lock as stale), so Cerebro left the lock alone.',
    'locked',
  );
}

function fmtDuration(ms: number): string {
  if (ms >= 3_600_000) return `${Math.round(ms / 3_600_000)} h`;
  if (ms >= 60_000) return `${Math.round(ms / 60_000)} min`;
  return `${Math.round(ms / 1000)} s`;
}

/** Does the repository exist and do the credentials open it? */
export async function probeRepo(auth: ResticRepoAuth): Promise<{ exists: boolean; message: string }> {
  try {
    await runResticLocal(auth, [NO_LOCK, 'cat', 'config'], 2 * 60_000);
    return { exists: true, message: 'Repository opened.' };
  } catch (err) {
    if (err instanceof ResticError && err.code === 'norepo') {
      return { exists: false, message: 'No repository there yet — it can be initialized.' };
    }
    throw err;
  }
}

/** Create the repository. Safe to call only after probeRepo reports it is missing. */
export async function initRepo(auth: ResticRepoAuth): Promise<void> {
  await runResticLocal(auth, ['init'], 120_000);
}

/** restic's `--json` backup output: the one line that matters is the summary. */
export interface ResticBackupSummary {
  snapshotId?: string;
  filesNew?: number;
  filesTotal?: number;
  bytesAdded?: number;
  bytesTotal?: number;
}

/**
 * Pull the summary out of a `restic backup --json` stream. restic emits one JSON
 * object per line; with RESTIC_PROGRESS_FPS=0 that is essentially just the final
 * `summary`, but errors and verbose lines can appear alongside it.
 */
export function parseBackupSummary(stdout: string): ResticBackupSummary {
  const out: ResticBackupSummary = {};
  for (const line of stdout.split('\n')) {
    const s = line.trim();
    if (!s.startsWith('{')) continue;
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(s) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (o.message_type !== 'summary') continue;
    out.snapshotId = typeof o.snapshot_id === 'string' ? o.snapshot_id : out.snapshotId;
    out.filesNew = num(o.files_new) ?? out.filesNew;
    out.filesTotal = num(o.total_files_processed) ?? out.filesTotal;
    out.bytesAdded = num(o.data_added) ?? out.bytesAdded;
    out.bytesTotal = num(o.total_bytes_processed) ?? out.bytesTotal;
  }
  return out;
}

/** One source path restic could not read during `backup` (exit code 3). */
export interface UnreadablePath {
  path: string;
  error: string;
}

/** How many unreadable paths a run keeps; the count is kept separately. */
export const MAX_UNREADABLE = 50;

/**
 * The files restic skipped on a backup that exited 3 ("snapshot written, but some
 * source files could not be read"). Newer restic reports them as `--json` error
 * lines on stdout (`{"message_type":"error","error":{"message":…},"during":"archival","item":…}`);
 * older versions print `error: open /x: permission denied` on stderr. Both are read,
 * de-duplicated by path, and `strip` (the capture root) is removed from the front so
 * the paths read the way the user knows them.
 */
export function parseUnreadable(stdout: string, stderr: string, strip?: string): { paths: UnreadablePath[]; total: number } {
  const seen = new Map<string, string>();
  const add = (path: string, error: string) => {
    const p = path.trim();
    if (!p || seen.has(p)) return;
    seen.set(p, error.trim() || 'could not be read');
  };
  for (const line of `${stdout}\n${stderr}`.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    if (s.startsWith('{')) {
      let o: Record<string, unknown>;
      try {
        o = JSON.parse(s) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (o.message_type !== 'error') continue;
      const e = o.error as { message?: unknown } | string | undefined;
      const message = typeof e === 'string' ? e : typeof e?.message === 'string' ? e.message : '';
      const item = typeof o.item === 'string' ? o.item : '';
      // The message usually repeats the path ("open /x: permission denied"); keep the reason.
      const reason = item && message.includes(item) ? message.slice(message.indexOf(item) + item.length).replace(/^:\s*/, '') : message;
      const path = item || /\s(\/\S.*?):\s/.exec(message)?.[1] || '';
      if (path) add(path, reason);
      continue;
    }
    // Plain-text form: "error: open /data/x/y: permission denied" (also lstat, read, readdirnames…).
    const m = /^error:\s+(?:[a-z]+\s+)?(\/.+?):\s+(.+)$/i.exec(s);
    if (m) add(m[1], m[2]);
  }
  const root = strip ? strip.replace(/\/+$/, '') : '';
  const paths = [...seen.entries()].map(([path, error]) => ({
    path: root && path.startsWith(`${root}/`) ? path.slice(root.length) : path,
    error,
  }));
  return { paths: paths.slice(0, MAX_UNREADABLE), total: paths.length };
}

/**
 * A capture-root path made readable: `/volumes/<name>/x` → `volume <name>: /x`,
 * `/binds/<slug>/x` → `bind <slug>: /x`; anything else is returned as is.
 */
export function describeUnreadablePath(path: string): string {
  const m = /^\/(volumes|binds)\/([^/]+)(\/.*)?$/.exec(path);
  if (!m) return path;
  return `${m[1] === 'volumes' ? 'volume' : 'bind'} ${m[2]}${m[3] ? `: ${m[3].replace(/^\/_data(?=\/|$)/, '') || '/'}` : ''}`;
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** Listing snapshots reads every index file on a cold cache; 2 min was not enough on B2. */
export const SNAPSHOT_LIST_TIMEOUT_MS = 10 * 60_000;

/** One snapshot as restic reports it, with Cerebro's tags already decoded. */
export interface ResticSnapshot {
  id: string;
  shortId: string;
  time: string;
  hostname?: string;
  tags: string[];
}

/**
 * List Cerebro's stack snapshots, newest first. Note restic's tag semantics: a
 * comma-separated `--tag a,b` matches snapshots carrying BOTH, while repeating
 * `--tag` is an OR — so the filters below intentionally build one comma list.
 */
export async function listSnapshots(
  auth: ResticRepoAuth,
  filter: { stackName?: string; hostId?: string } = {},
): Promise<ResticSnapshot[]> {
  const tags = ['cerebro', 'type:stack'];
  if (filter.stackName) tags.push(`stack:${filter.stackName}`);
  if (filter.hostId) tags.push(`host:${filter.hostId}`);

  // Read-only, so no lock; and long enough for a cold cache on a large B2
  // repository (the first listing after a redeploy downloads every index file).
  const raw = await runResticLocal(auth, [NO_LOCK, 'snapshots', '--json', '--tag', tags.join(',')], SNAPSHOT_LIST_TIMEOUT_MS);
  const arr = JSON.parse(raw || '[]') as {
    id: string; short_id?: string; time: string; hostname?: string; tags?: string[];
  }[];
  return arr
    .map((s) => ({
      id: s.id,
      shortId: s.short_id || s.id.slice(0, 8),
      time: s.time,
      hostname: s.hostname,
      tags: s.tags ?? [],
    }))
    .sort((a, b) => (b.time > a.time ? 1 : -1));
}

/** Read one file out of a snapshot, from the server. Used to plan a restore
 *  without touching the destination host. */
export async function dumpFile(auth: ResticRepoAuth, snapshotId: string, path: string): Promise<string> {
  return runResticLocal(auth, [NO_LOCK, 'dump', snapshotId, path], 10 * 60_000);
}

/** One entry from `restic ls`. */
export interface ResticLsEntry {
  path: string;
  name: string;
  type: string;
  size?: number;
}

/**
 * List one level of a snapshot's contents. `--recursive=false` is explicit rather
 * than relying on the default: a recursive listing of a volume with a million
 * files would blow the output buffer and is useless to render anyway.
 */
export async function listFiles(
  auth: ResticRepoAuth,
  snapshotId: string,
  subtree?: string,
): Promise<ResticLsEntry[]> {
  const args = [NO_LOCK, 'ls', '--json', '--recursive=false', snapshotId];
  if (subtree) args.push(subtree);
  const raw = await runResticLocal(auth, args, 10 * 60_000);
  const out: ResticLsEntry[] = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      const o = JSON.parse(t) as { struct_type?: string; message_type?: string; path?: string; name?: string; type?: string; size?: number };
      // The first line is the snapshot header; only node records carry a path.
      if ((o.struct_type ?? o.message_type) !== 'node' || !o.path) continue;
      out.push({ path: o.path, name: o.name ?? o.path.split('/').pop() ?? o.path, type: o.type ?? 'file', size: o.size });
    } catch {
      /* not a node line */
    }
  }
  return out;
}

/** Pull `stack:` / `host:` / `policy:` / `run:` back out of a snapshot's tags. */
export function decodeTags(tags: string[]): {
  stackName?: string; hostId?: string; policyId?: string; runId?: string; preRestore: boolean; restoreRunId?: string;
} {
  const find = (prefix: string) => tags.find((t) => t.startsWith(prefix))?.slice(prefix.length);
  return {
    stackName: find('stack:'),
    hostId: find('host:'),
    policyId: find('policy:'),
    runId: find('run:'),
    preRestore: tags.includes(PRE_RESTORE_TAG),
    restoreRunId: find('restore:'),
  };
}

/** Tag on the safety copy a restore takes of what it is about to overwrite. */
export const PRE_RESTORE_TAG = 'kind:pre-restore';
