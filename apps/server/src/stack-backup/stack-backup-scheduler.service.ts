import { Injectable, NotFoundException } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { LoggingService } from '../logging/logging.service';
import { NotificationsService } from '../notifications/notifications.service';
import { StackBackupService } from './stack-backup.service';
import { BackupTargetService } from './backup-target.service';
import { runResticLocal, ResticError, listSnapshots, clearStaleLocks, withStaleLockRetry } from './restic-cli';
import { orphanRetentionGroups } from './orphan-retention';
import { describeSchedule, intervalMs } from '../common/backup-schedule';
import { SNAPSHOT_STATUSES } from './run-status';
import { minuteSlot } from '../common/timezone';

/** How long after a schedule's own interval a missing backup becomes an alert. */
const STALE_FACTOR = 2.5;
/** A nightly retention pass that finds the repository busy is retried this often… */
const RETENTION_RETRY_MS = 60 * 60_000;
/** …this many times before it alerts. */
const RETENTION_RETRIES = 3;

function isLocked(err: unknown): boolean {
  return err instanceof ResticError && err.code === 'locked';
}

/**
 * Runs stack backups on their schedule, applies retention, and notices when a
 * scheduled backup has quietly stopped happening.
 *
 * Three cadences, deliberately separated: a minute tick that fires due policies,
 * a nightly maintenance pass that prunes (expensive, and it takes a repository
 * lock), and an hourly staleness check. Single-process, in line with the rest of
 * the app. See docs/stack-backup.md.
 */
@Injectable()
export class StackBackupScheduler {
  /** Repositories with work in flight — restic locks anyway, but queueing avoids the churn. */
  private readonly busyTargets = new Set<string>();
  /** Minute slot already fired per policy, so one tick can't double-fire. */
  private readonly lastSlot = new Map<string, string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly backups: StackBackupService,
    private readonly targets: BackupTargetService,
    private readonly notifications: NotificationsService,
    private readonly logging: LoggingService,
  ) {}

  // ── The minute tick ───────────────────────────────────────────────

  @Cron(CronExpression.EVERY_MINUTE)
  async tick(): Promise<void> {
    const now = new Date();
    const slot = String(minuteSlot(now)); // epoch minute: a fall-back hour can't repeat it

    let due: Awaited<ReturnType<StackBackupService['duePolicies']>>;
    try {
      due = await this.backups.duePolicies(now);
    } catch (err) {
      void this.logging.error('stack-backup', `Scheduler could not load policies: ${msg(err)}`);
      return;
    }

    for (const policy of due) {
      if (this.lastSlot.get(policy.id) === slot) continue;
      this.lastSlot.set(policy.id, slot);

      // Restart-safe: a redeploy mid-minute must not re-run a backup that already
      // started, so check the durable record rather than trusting process memory.
      const minuteStart = new Date(now);
      minuteStart.setSeconds(0, 0);
      const already = await this.prisma.stackBackupRun.count({
        where: { policyId: policy.id, startedAt: { gte: minuteStart } },
      }).catch(() => 0);
      if (already) continue;

      // Serialize per repository: concurrent backups to one restic repo spend their
      // time fighting over the lock instead of moving data. Queue rather than drop —
      // a backup set fires a dozen stacks in the same minute, and skipping all but
      // one until tomorrow would quietly leave the rest unprotected.
      this.enqueue(policy.id, policy.targetId, policy.stackName, 'schedule', describeSchedule(this.backups.scheduleOf(policy)));
    }
  }

  /** Stacks waiting for their repository, in order, per target. */
  private readonly queues = new Map<string, QueuedRun[]>();
  /** Every policy currently queued or running through the queue. */
  private readonly queued = new Set<string>();

  /**
   * Put a backup in line behind whatever is using its repository. Returns false
   * when that stack is already waiting or running — a second copy would only
   * capture the same thing twice.
   */
  enqueue(policyId: string, targetId: string, stackName: string, trigger: 'manual' | 'schedule', when: string): boolean {
    if (this.queued.has(policyId)) return false;
    this.queued.add(policyId);
    const q = this.queues.get(targetId) ?? [];
    q.push({ policyId, stackName, trigger, when });
    this.queues.set(targetId, q);
    if (this.busyTargets.has(targetId)) {
      void this.logging.info('stack-backup', `[${stackName}] Backup queued — another backup is using that repository.`);
    }
    void this.drain(targetId);
    return true;
  }

  /**
   * Run `fn` while holding a repository the way a backup does, so a long
   * repository check never fights a backup for the lock. Returns false without
   * running when the repository is busy; queued backups resume afterwards.
   */
  async exclusive(targetId: string, fn: () => Promise<void>): Promise<boolean> {
    if (this.busyTargets.has(targetId)) return false;
    this.busyTargets.add(targetId);
    try {
      await fn();
    } finally {
      this.busyTargets.delete(targetId);
      if (this.queues.get(targetId)?.length) void this.drain(targetId);
    }
    return true;
  }

  /** How many stacks are waiting (not yet started) per repository — for the UI. */
  queuedPolicyIds(): string[] {
    return [...this.queued];
  }

  /** Run a repository's queue one stack at a time. Re-entrant calls while busy are no-ops. */
  private async drain(targetId: string): Promise<void> {
    if (this.busyTargets.has(targetId)) return;
    this.busyTargets.add(targetId);
    try {
      for (;;) {
        const next = this.queues.get(targetId)?.shift();
        if (!next) break;
        try {
          await this.runOne(next);
        } finally {
          this.queued.delete(next.policyId);
        }
      }
    } finally {
      this.queues.delete(targetId);
      this.busyTargets.delete(targetId);
    }
  }

  private async runOne(job: QueuedRun): Promise<void> {
    const { policyId, stackName, trigger, when } = job;
    try {
      void this.logging.info('stack-backup', `[${stackName}] ${trigger === 'schedule' ? 'Scheduled' : 'Queued'} backup started (${when}).`);
      const run = await this.backups.startBackup(policyId, undefined, trigger);
      // startBackup returns as soon as the row exists; wait for it so the repository
      // stays reserved for the duration of the actual work.
      await this.awaitRun(run.id);
    } catch (err) {
      void this.logging.error('stack-backup', `[${stackName}] ${trigger === 'schedule' ? 'Scheduled' : 'Queued'} backup could not start: ${msg(err)}`);
    }
  }

  /** Poll a run to completion. Cheap (one indexed row) and bounded by the run itself. */
  private async awaitRun(runId: string): Promise<void> {
    const deadline = Date.now() + 8 * 60 * 60 * 1000;
    for (;;) {
      await sleep(5000);
      const row = await this.prisma.stackBackupRun.findUnique({
        where: { id: runId },
        select: { status: true },
      }).catch(() => null);
      if (!row || row.status !== 'running') return;
      if (Date.now() > deadline) return;
    }
  }

  // ── Nightly retention ─────────────────────────────────────────────

  /**
   * Apply each policy's retention, then reclaim space once per repository.
   *
   * `forget` is metadata-only and runs per policy so each stack keeps its own N
   * snapshots rather than N shared across every stack; `prune` is the expensive,
   * lock-taking part and runs once at the end. Both use the FULL credential —
   * Docker hosts only ever get the append-only one, so a compromised host can add
   * snapshots but never delete history.
   */
  @Cron('0 30 2 * * *')
  async maintenance(): Promise<void> {
    const targets = await this.prisma.stackBackupTarget.findMany().catch(() => []);
    for (const target of targets) {
      if (!retentionFlags(target).length) continue; // no retention configured — never delete anything
      await this.maintainTarget(target.id, 0);
    }
  }

  /** Pending "try retention again later" timers, per target — at most one each. */
  private readonly retentionRetries = new Map<string, ReturnType<typeof setTimeout>>();

  /**
   * Retention for one repository. When the repository is genuinely in use (a
   * backup in this process, or a live restic elsewhere holding a fresh lock) it
   * is not a failure: the pass is retried an hour later, up to
   * RETENTION_RETRIES times, and only alerts if it still cannot run.
   */
  private async maintainTarget(targetId: string, attempt: number): Promise<void> {
    this.retentionRetries.delete(targetId);
    const target = await this.prisma.stackBackupTarget.findUnique({ where: { id: targetId } }).catch(() => null);
    if (!target) return;
    const keep = retentionFlags(target);
    if (!keep.length) return;

    if (this.busyTargets.has(target.id)) {
      this.retryRetentionLater(target, attempt, 'a backup is using the repository');
      return;
    }

    this.busyTargets.add(target.id);
    try {
      const auth = await this.targets.authFor(target.id);

      // A restic that was killed (timeout, redeploy, crash) can leave its lock
      // behind, and every forget/prune below would then fail with "locked".
      // Clearing STALE locks first never touches a live run's lock.
      try {
        if (await clearStaleLocks(auth)) {
          void this.logging.info('stack-backup', `Cleared a stale restic lock on "${target.name}" before retention.`);
        }
      } catch (err) {
        void this.logging.warn('stack-backup', `Could not check "${target.name}" for stale locks: ${msg(err)}`);
      }
      const restic = (args: string[], timeoutMs: number) =>
        withStaleLockRetry(auth, () => runResticLocal(auth, args, timeoutMs));

      const policies = await this.prisma.stackBackupPolicy.findMany({ where: { targetId: target.id } });
      let forgotten = 0;
      for (const policy of policies) {
        try {
          // --group-by host,paths (restic's default) puts a single policy's
          // snapshots in one group. Grouping by tags would NOT work: every
          // snapshot carries a unique run:<id> tag, so each would be its own
          // group and nothing would ever be forgotten.
          const out = await restic(['forget', '--tag', `policy:${policy.id}`, '--group-by', 'host,paths', ...keep], 30 * 60_000);
          forgotten += (out.match(/^remove \d+ snapshots/gim) ?? []).length;
        } catch (err) {
          if (isLocked(err)) throw err; // the whole repository is busy — retry the pass later
          void this.logging.warn('stack-backup', `Retention failed for "${policy.stackName}": ${msg(err)}`);
        }
      }

      // Snapshots whose policy no longer exists. Stack Migrate captures through a
      // scratch policy it deletes when the move finishes, and deleting a stack's
      // backup leaves its history behind the same way — the loop above never
      // names those tags, so without this pass they would pile up forever.
      // Each stack (host + stack name) is thinned on its own with the target's
      // keep counts; restic always keeps the newest snapshot of a group, so the
      // latest copy of every stack survives.
      let orphanStacks = 0;
      try {
        const snapshots = await listSnapshots(auth);
        // Read the live policies AFTER listing: any snapshot in that list was
        // written by a policy that existed before the read, so one still alive
        // (e.g. a migration in flight) is always seen as live here.
        const live = await this.prisma.stackBackupPolicy.findMany({ select: { id: true } });
        const groups = orphanRetentionGroups(snapshots, new Set(live.map((p) => p.id)));
        for (const group of groups) {
          try {
            // Repeated --tag is an OR, so this selects exactly this stack's
            // orphaned snapshots and never a live policy's or a safety copy.
            const out = await restic(
              ['forget', ...group.policyIds.flatMap((id) => ['--tag', `policy:${id}`]), '--group-by', 'host,paths', ...keep],
              30 * 60_000,
            );
            if (/^remove \d+ snapshots/im.test(out)) {
              forgotten += 1;
              orphanStacks += 1;
            }
          } catch (err) {
            if (isLocked(err)) throw err;
            void this.logging.warn('stack-backup', `Retention failed for leftover snapshots of "${group.stackName}": ${msg(err)}`);
          }
        }
      } catch (err) {
        if (isLocked(err)) throw err;
        void this.logging.warn('stack-backup', `Could not list snapshots on "${target.name}" to tidy leftover (migration / deleted-policy) snapshots: ${msg(err)}`);
      }

      // Safety copies a restore took of what it overwrote belong to no policy, so
      // the per-policy pass never touches them. They are undo points, not history:
      // keep 30 days of them on any repository that has retention at all.
      try {
        await restic(['forget', '--tag', 'kind:pre-restore', '--group-by', 'host,paths', '--keep-within', '30d'], 30 * 60_000);
      } catch (err) {
        if (isLocked(err)) throw err;
        void this.logging.warn('stack-backup', `Retention for restore safety copies failed on "${target.name}": ${msg(err)}`);
      }

      await restic(['prune'], 4 * 60 * 60 * 1000);
      void this.logging.info(
        'stack-backup',
        `Retention applied to "${target.name}" across ${policies.length} stack(s)${orphanStacks ? ` and ${orphanStacks} stack(s) with leftover migration/deleted-policy snapshots` : ''}${forgotten ? `; ${forgotten} forget pass(es) removed snapshots` : ''}, then pruned.`,
      );
    } catch (err) {
      if (isLocked(err) && attempt < RETENTION_RETRIES) {
        this.retryRetentionLater(target, attempt, 'another restic run is still using the repository');
        return;
      }
      const message = msg(err);
      void this.logging.error('stack-backup', `Retention/prune failed for "${target.name}": ${message}`);
      await this.notifications.dispatchAlert('retention.failure', {
        title: `Backup retention failed: ${target.name}`,
        body: isLocked(err)
          ? `${message} Cerebro cleared any stale locks and retried ${RETENTION_RETRIES} time(s) over ${RETENTION_RETRIES} hour(s), but a restic run kept the repository busy the whole time. If nothing should be running, use Unlock on the repository (Stack Backups → Repositories).`
          : message,
        dedupeKey: `stack-backup:retention:${target.id}`,
      }).catch(() => { /* never let alerting break maintenance */ });
    } finally {
      this.busyTargets.delete(target.id);
      // Anything that queued up behind the prune gets its turn now.
      if (this.queues.get(target.id)?.length) void this.drain(target.id);
    }
  }

  private retryRetentionLater(target: { id: string; name: string }, attempt: number, why: string): void {
    if (attempt >= RETENTION_RETRIES) {
      void this.logging.warn('stack-backup', `Retention for "${target.name}" skipped tonight — ${why}. It runs again at the next nightly pass.`);
      return;
    }
    if (this.retentionRetries.has(target.id)) return;
    void this.logging.info('stack-backup', `Retention for "${target.name}" postponed — ${why}. Retrying in ${RETENTION_RETRY_MS / 60_000} min (${attempt + 1}/${RETENTION_RETRIES}).`);
    const timer = setTimeout(() => { void this.maintainTarget(target.id, attempt + 1); }, RETENTION_RETRY_MS);
    timer.unref?.();
    this.retentionRetries.set(target.id, timer);
  }

  /**
   * The repository's Unlock button: clear stale locks (never a live run's). Runs
   * through the same per-repository queue as backups, so Cerebro's own work is
   * never interrupted.
   */
  async unlockTarget(targetId: string): Promise<{ removed: boolean; message: string }> {
    const target = await this.prisma.stackBackupTarget.findUnique({ where: { id: targetId } });
    if (!target) throw new NotFoundException('Backup target not found.');
    if (this.busyTargets.has(targetId)) {
      return { removed: false, message: 'Cerebro is using this repository right now, so its lock is live and was left alone.' };
    }
    let removed = false;
    await this.exclusive(targetId, async () => {
      removed = await clearStaleLocks(await this.targets.authFor(targetId));
    });
    void this.logging.info('stack-backup', `Unlock on "${target.name}": ${removed ? 'removed stale lock(s)' : 'no stale locks found'}.`);
    return {
      removed,
      message: removed
        ? 'Removed stale lock(s) left by a restic run that is no longer running.'
        : 'No stale locks found. Any lock still on the repository belongs to a run that is still active.',
    };
  }

  // ── Staleness ─────────────────────────────────────────────────────

  /**
   * A backup that silently stopped running is worse than one that fails loudly —
   * nothing alerts, and the gap is only discovered when it is needed. The
   * threshold comes from the schedule itself, so a daily backup is chased after
   * two and a half days while a monthly one is not.
   */
  @Cron(CronExpression.EVERY_HOUR)
  async staleness(): Promise<void> {
    const policies = await this.prisma.stackBackupPolicy
      .findMany({ where: { enabled: true, frequency: { not: 'off' } } })
      .catch(() => []);

    for (const policy of policies) {
      const window = intervalMs(this.backups.scheduleOf(policy)) * STALE_FACTOR;
      if (!window) continue;

      const lastGood = await this.prisma.stackBackupRun.findFirst({
        where: { policyId: policy.id, status: { in: SNAPSHOT_STATUSES } },
        orderBy: { startedAt: 'desc' },
        select: { startedAt: true },
      }).catch(() => null);

      const since = lastGood ? Date.now() - lastGood.startedAt.getTime() : Date.now() - policy.createdAt.getTime();
      if (since < window) continue;

      const days = Math.floor(since / 86_400_000);
      await this.notifications.dispatchAlert('backup.stale', {
        title: `No recent backup: ${policy.stackName}`,
        body: lastGood
          ? `The last successful backup of "${policy.stackName}" was ${days} day(s) ago, but it is scheduled ${lowerFirst(describeSchedule(this.backups.scheduleOf(policy)))}.`
          : `"${policy.stackName}" is scheduled ${lowerFirst(describeSchedule(this.backups.scheduleOf(policy)))} but has never completed a successful backup.`,
        // One alert per policy per day, not one per hourly sweep.
        dedupeKey: `stack-backup:stale:${policy.id}:${new Date().toISOString().slice(0, 10)}`,
        connectorId: policy.connectorInstanceId,
      }).catch(() => { /* never let alerting break the sweep */ });
    }
  }
}

/** Translate a target's keep-* columns into restic forget flags. Empty = no retention. */
function retentionFlags(t: {
  keepLast: number | null; keepDaily: number | null; keepWeekly: number | null;
  keepMonthly: number | null; keepWithinDays: number | null;
}): string[] {
  const flags: string[] = [];
  if (t.keepLast) flags.push('--keep-last', String(t.keepLast));
  if (t.keepDaily) flags.push('--keep-daily', String(t.keepDaily));
  if (t.keepWeekly) flags.push('--keep-weekly', String(t.keepWeekly));
  if (t.keepMonthly) flags.push('--keep-monthly', String(t.keepMonthly));
  if (t.keepWithinDays) flags.push('--keep-within', `${t.keepWithinDays}d`);
  return flags;
}

interface QueuedRun {
  policyId: string;
  stackName: string;
  trigger: 'manual' | 'schedule';
  when: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** "Daily at 03:00 CST" → "daily at 03:00 CST" (keeps the zone's capitals). */
const lowerFirst = (t: string) => t.charAt(0).toLowerCase() + t.slice(1);
