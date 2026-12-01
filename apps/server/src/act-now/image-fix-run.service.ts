import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import type { ImageFix, ImageFixRun, SessionUser } from '@cerebro/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../logging/audit.service';
import { LoggingService } from '../logging/logging.service';
import { ConnectorInstanceService } from '../connectors/connector-instance.service';
import { StackBackupService } from '../stack-backup/stack-backup.service';
import { TopologyService } from '../topology/topology.service';
import { ActNowService } from './act-now.service';

const BACKUP_POLL_MS = 5_000;
const BACKUP_TIMEOUT_MS = 2 * 3600_000;
const KEEP_RUNS = 30;

export interface ImageFixBackupPlan {
  stacks: { instanceId: string; host: string; stack: string; policyId: string | null; target: string | null }[];
  /** Containers outside any compose stack (nothing to back up through Stack Backups). */
  loose: string[];
  /** Where a stack with no backup set up gets its one-off backup before the update. */
  targets: { id: string; name: string }[];
}

/** A stack the run backs up first, and the target a one-off backup goes to when it has no backup yet. */
type BackupStep = ImageFixBackupPlan['stacks'][number] & { oneOffTargetId: string | null };

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Act Now's Update button on a fix card (docs/act-now.md#fix-cards): optionally back up each
 * stack first, recreate every updatable container with a fresh pull (the Docker connector's
 * safe recreate: one per host at a time, rolled back if it won't stay up), then rescan the new
 * images and report what is left. Runs in the background; the page polls the run.
 */
@Injectable()
export class ImageFixRunService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly logging: LoggingService,
    private readonly instances: ConnectorInstanceService,
    private readonly backups: StackBackupService,
    private readonly topology: TopologyService,
    private readonly actNow: ActNowService,
  ) {}

  private runs = new Map<string, ImageFixRun>();
  /** Card keys with a run in progress (one at a time per card). */
  private active = new Set<string>();

  private async fix(user: SessionUser, key: string): Promise<ImageFix> {
    const item = (await this.actNow.list(user, { fresh: true })).items.find((i) => i.key === `image-fix:${key}`)
      ?? (await this.actNow.list(user)).snoozed.find((i) => i.key === `image-fix:${key}`);
    if (!item?.imageFix) throw new NotFoundException('That image is no longer on the list.');
    return item.imageFix;
  }

  /** Which stacks the card's updatable containers belong to, and whether each has a backup set up. */
  async backupPlan(user: SessionUser, key: string): Promise<ImageFixBackupPlan> {
    return this.planFor(await this.fix(user, key));
  }

  private async planFor(f: ImageFix): Promise<ImageFixBackupPlan> {
    const targets = f.containers.filter((c) => c.updatable);
    const pairs = new Map<string, { instanceId: string; host: string; stack: string }>();
    const loose: string[] = [];
    for (const c of targets) {
      if (c.stack) pairs.set(`${c.instanceId}/${c.stack}`, { instanceId: c.instanceId, host: c.host, stack: c.stack });
      else loose.push(c.name);
    }
    const policies = pairs.size
      ? await this.prisma.stackBackupPolicy.findMany({
        where: { OR: [...pairs.values()].map((p) => ({ connectorInstanceId: p.instanceId, stackName: p.stack })) },
        include: { target: { select: { name: true } } },
      })
      : [];
    const backupTargets = await this.prisma.stackBackupTarget.findMany({ select: { id: true, name: true }, orderBy: { createdAt: 'asc' } });
    return {
      targets: backupTargets,
      stacks: [...pairs.values()].map((p) => {
        const pol = policies.find((x) => x.connectorInstanceId === p.instanceId && x.stackName === p.stack);
        return { ...p, policyId: pol?.id ?? null, target: pol?.target.name ?? null };
      }),
      loose,
    };
  }

  /** Scan this card's newer images now; the card updates when it finishes. */
  async startCheck(user: SessionUser, key: string): Promise<{ started: boolean }> {
    await this.fix(user, key);
    if (this.pendingChecks.has(key) || this.topology.checkingImageFixes().includes(key)) return { started: false };
    this.pendingChecks.add(key);
    void this.topology.checkImageFix(key)
      .then(() => this.actNow.invalidate())
      .catch((err) => void this.logging.warn('act-now', `Fix check for ${key} failed: ${msg(err)}`))
      .finally(() => this.pendingChecks.delete(key));
    return { started: true };
  }

  /** Cards being checked: started here (until the rebuild after it is done) or by the background pass. */
  checking(): string[] {
    return [...new Set([...this.pendingChecks, ...this.topology.checkingImageFixes()])];
  }

  private pendingChecks = new Set<string>();

  get(id: string): ImageFixRun {
    const r = this.runs.get(id);
    if (!r) throw new NotFoundException('That run is not known (Cerebro may have restarted).');
    return r;
  }

  async start(user: SessionUser, key: string, backupFirst: boolean, targetId?: string): Promise<ImageFixRun> {
    if (!user.permissions.includes('connectors:action')) throw new ForbiddenException('You need the connectors:action permission to update containers.');
    if (backupFirst && !user.permissions.includes('backup:write')) throw new ForbiddenException('You need the backup:write permission to back up first. Untick "Back up first" or ask an admin.');
    if (this.active.has(key)) throw new BadRequestException('An update of this image is already running.');
    const f = await this.fix(user, key);
    const targets = f.containers.filter((c) => c.updatable);
    if (!targets.length) throw new BadRequestException('None of these containers has a newer image to update to.');
    const backups = backupFirst ? this.backupSteps(await this.planFor(f), targetId) : [];

    const run: ImageFixRun = {
      id: randomUUID(),
      key,
      image: f.image,
      status: 'running',
      steps: [
        ...backups.map((s) => ({
          label: s.policyId ? `Back up ${s.stack} on ${s.host}` : `Back up ${s.stack} on ${s.host} (one-off, to ${s.target})`,
          status: 'pending' as const,
        })),
        ...targets.map((c) => ({ label: `Update ${c.name} on ${c.host}`, status: 'pending' as const })),
        { label: 'Rescan the new images', status: 'pending' as const },
      ],
      startedAt: new Date().toISOString(),
    };
    this.runs.set(run.id, run);
    while (this.runs.size > KEEP_RUNS) this.runs.delete(this.runs.keys().next().value!);
    this.active.add(key);
    await this.audit.record({
      actorId: user.id, actorEmail: user.email, action: 'act-now.image_fix_started', target: f.image,
      meta: { runId: run.id, containers: targets.map((c) => `${c.host}/${c.name}`), backupFirst, oneOff: backups.filter((s) => !s.policyId).map((s) => `${s.host}/${s.stack}`) },
    });
    void this.execute(user, run, f, backups).finally(() => this.active.delete(key));
    return run;
  }

  /**
   * "Back up first" means every container is backed up before anything changes, so refuse
   * up front when that can't happen rather than quietly updating without one. A stack with
   * no backup set up gets a one-off backup (kept on Stack Backups as manual-only) to the
   * chosen target, or the only one there is.
   */
  backupSteps(plan: ImageFixBackupPlan, targetId?: string): BackupStep[] {
    if (plan.loose.length) {
      const names = plan.loose.join(', ');
      throw new BadRequestException(
        `${names} ${plan.loose.length === 1 ? 'isn\'t' : 'aren\'t'} part of a compose stack, so Cerebro can't back ${plan.loose.length === 1 ? 'it' : 'them'} up first. Untick "Back up first" to update without a backup.`,
      );
    }
    const missing = plan.stacks.filter((s) => !s.policyId);
    let target: { id: string; name: string } | null = null;
    if (missing.length) {
      if (targetId) {
        target = plan.targets.find((t) => t.id === targetId) ?? null;
        if (!target) throw new BadRequestException('That backup target no longer exists. Pick another one.');
      } else if (plan.targets.length === 1) {
        target = plan.targets[0];
      } else if (!plan.targets.length) {
        throw new BadRequestException(
          `No backup is set up for ${missing.map((s) => s.stack).join(', ')} and there is no backup target to save one to. Add a target on Stack Backups, or untick "Back up first" to update without a backup.`,
        );
      } else {
        throw new BadRequestException(`Pick where to save the one-off backup of ${missing.map((s) => s.stack).join(', ')}.`);
      }
    }
    return plan.stacks.map((s) => (s.policyId
      ? { ...s, oneOffTargetId: null }
      : { ...s, target: target!.name, oneOffTargetId: target!.id }));
  }

  /**
   * A manual-only stack backup for a stack that had none, so the pre-update backup is a normal
   * Stack Backups run: listed there, restorable from there. Stops the containers while it
   * copies (they are about to be recreated anyway) so a database's files are consistent, and
   * seals the .env with a passphrase Cerebro keeps in the vault.
   */
  private async oneOffPolicy(s: BackupStep): Promise<string> {
    // Someone may have set one up since the run started: use theirs, never overwrite it.
    const existing = await this.prisma.stackBackupPolicy.findUnique({
      where: { connectorInstanceId_stackName: { connectorInstanceId: s.instanceId, stackName: s.stack } },
      select: { id: true },
    });
    if (existing) return existing.id;
    const ssh = await this.backups.hostHasSsh(s.instanceId);
    const policy = await this.backups.savePolicy({
      connectorInstanceId: s.instanceId,
      stackName: s.stack,
      targetId: s.oneOffTargetId!,
      frequency: 'off',
      quiesce: 'stop',
      transfer: ssh ? 'direct' : 'relay',
      secretMode: 'embed',
      sealPassphrase: randomBytes(24).toString('base64url'),
    });
    return policy.id;
  }

  private async execute(user: SessionUser, run: ImageFixRun, f: ImageFix, backups: BackupStep[]): Promise<void> {
    let i = 0;
    const step = (status: ImageFixRun['steps'][number]['status'], message?: string) => {
      run.steps[i] = { ...run.steps[i], status, ...(message ? { message } : {}) };
    };
    const finish = (status: ImageFixRun['status'], message: string) => {
      run.status = status;
      run.message = message;
      run.finishedAt = new Date().toISOString();
      for (const s of run.steps) if (s.status === 'pending') s.status = 'skipped';
    };

    // 1. Back up each stack first. A failed backup stops the run before anything changes.
    for (const s of backups) {
      step('running');
      try {
        const policyId = s.policyId ?? await this.oneOffPolicy(s);
        const started = await this.backups.startBackup(policyId, undefined, 'manual');
        const result = await this.waitForBackup(started.id);
        if (result.status !== 'success' && result.status !== 'partial') {
          step('error', result.message ?? 'The backup failed.');
          finish('error', `The backup of ${s.stack} failed, so nothing was updated. ${result.message ?? ''}`.trim());
          return;
        }
        step('done', [
          s.target ? `Saved to ${s.target}${s.policyId ? '' : ' (listed on Stack Backups as a manual-only backup)'}` : null,
          result.status === 'partial' ? 'Incomplete: some files could not be read — see the run on Stack Backups' : null,
        ].filter(Boolean).join('. ') || undefined);
      } catch (err) {
        step('error', msg(err));
        finish('error', `Could not back up ${s.stack}, so nothing was updated: ${msg(err)}`);
        return;
      }
      i++;
    }

    // 2. Recreate each container with a fresh pull. The connector queues these one per host.
    const targets = f.containers.filter((c) => c.updatable);
    let ok = 0;
    for (const c of targets) {
      step('running');
      try {
        const r = await this.instances.runResourceOperationAwait(c.instanceId, 'recreate-container', c.containerId, { pullLatest: true, confirm: true });
        if (r.ok) {
          ok++;
          step('done', r.message);
        } else step('error', r.message);
      } catch (err) {
        step('error', msg(err));
      }
      i++;
    }

    // 3. Rescan what now runs and read the card again.
    step('running');
    let left = '';
    try {
      await this.topology.rescanAfterUpdate(targets.map((c) => c.instanceId));
      this.actNow.invalidate();
      const after = (await this.actNow.list(user, { fresh: true })).items.find((x) => x.key === `image-fix:${f.key}`)?.imageFix;
      left = !after
        ? 'Nothing serious is left on this image.'
        : `Still on the new image: ${[after.counts.kev && `${after.counts.kev} known-exploited`, after.counts.critical && `${after.counts.critical} critical`, after.counts.high && `${after.counts.high} high`].filter(Boolean).join(', ') || 'nothing serious'}.`;
      step('done', left);
    } catch (err) {
      step('error', `Rescan failed: ${msg(err)}. The nightly scan will pick the new images up.`);
    }
    const status = ok === targets.length ? 'success' : ok ? 'partial' : 'error';
    finish(status, `${ok} of ${targets.length} updated.${left ? ` ${left}` : ''}`);
    void this.logging.info('act-now', `Image fix ${f.image}: ${run.message}`);
    await this.audit.record({ actorId: user.id, actorEmail: user.email, action: 'act-now.image_fix_finished', target: f.image, meta: { runId: run.id, status, message: run.message } }).catch(() => undefined);
  }

  private async waitForBackup(runId: string): Promise<{ status: string; message: string | null }> {
    const until = Date.now() + BACKUP_TIMEOUT_MS;
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, BACKUP_POLL_MS));
      const r = await this.prisma.stackBackupRun.findUnique({ where: { id: runId }, select: { status: true, message: true } });
      if (r && r.status !== 'running') return r;
    }
    return { status: 'error', message: 'The backup did not finish within 2 hours.' };
  }
}
