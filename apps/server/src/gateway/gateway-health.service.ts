import type { Prisma } from '@prisma/client';
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { createHash } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { McpServersService, type TargetCheckEvent } from '../assistant/mcp-servers.service';
import { NotificationsService } from '../notifications/notifications.service';
import { duration } from '../monitors/monitor-scheduler.service';
import { localDateTime } from '../common/timezone';

/** How often the scheduler looks for targets that are due. */
const TICK_MS = 10_000;
/** While a target is failing, check it at least this often (also how fast it recovers). */
const FAILING_INTERVAL_SEC = 30;
/** Checks running at once. */
const MAX_PARALLEL = 4;

/**
 * Background health checks for gateway targets, and the alerts they raise (docs/mcp-gateway.md,
 * "Health and alerts"). Each enabled target is checked every `healthIntervalSec` (0 = never;
 * every 30 s while it is failing). A check lists the server's tools, so it also catches tool
 * drift. Alerts go through the usual notifications (with their dedupe):
 * gateway.target_down after 3 failed checks, gateway.target_up when it answers again, and
 * gateway.tool_drift when tools are added or changed. Manual "Check tools" raises the same ones.
 * Set GATEWAY_HEALTH_CHECKS=off to stop the background checks.
 */
@Injectable()
export class GatewayHealthService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(GatewayHealthService.name);
  private timer: NodeJS.Timeout | null = null;
  private readonly inFlight = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly targets: McpServersService,
    private readonly notifications: NotificationsService,
  ) {}

  onModuleInit() {
    this.targets.onChecked((e) => this.raiseAlerts(e));
    if (process.env.GATEWAY_HEALTH_CHECKS === 'off') {
      this.logger.log('Background MCP target checks are off (GATEWAY_HEALTH_CHECKS=off).');
      return;
    }
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Start the checks that are due. Exposed for tests. */
  async tick(now = Date.now()): Promise<void> {
    let rows: { id: string; authType: string; kind: string; containerSpec: Prisma.JsonValue; healthIntervalSec: number; lastCheckedAt: Date | null; consecutiveFailures: number }[];
    try {
      rows = await this.prisma.mcpServer.findMany({
        where: { enabled: true, healthIntervalSec: { gt: 0 } },
        select: { id: true, authType: true, kind: true, containerSpec: true, healthIntervalSec: true, lastCheckedAt: true, consecutiveFailures: true },
      });
    } catch (err) {
      this.logger.warn(`Could not read targets: ${err instanceof Error ? err.message : err}`);
      return;
    }
    const due = rows
      .filter((r) => !this.inFlight.has(r.id) && isDue(r, now))
      .sort((a, b) => (a.lastCheckedAt?.getTime() ?? 0) - (b.lastCheckedAt?.getTime() ?? 0));
    for (const r of due) {
      if (this.inFlight.size >= MAX_PARALLEL) break;
      // A target nobody has signed in to yet isn't failing; it's waiting.
      if (!(await this.targets.readyToConnect(r))) continue;
      this.inFlight.add(r.id);
      void this.targets
        .refresh(r.id)
        .catch((err) => this.logger.warn(`Check of target ${r.id} failed: ${err instanceof Error ? err.message : err}`))
        .finally(() => this.inFlight.delete(r.id));
    }
  }

  private async raiseAlerts(e: TargetCheckEvent): Promise<void> {
    const t = e.target;
    const now = t.healthStatus;
    if (now === 'down' && e.prevStatus !== 'down') {
      const since = await this.targets.outageStart(t.id);
      await this.notifications.dispatchAlert('gateway.target_down', {
        title: `MCP target down: ${t.name}`,
        body: [
          t.url,
          `The last ${t.consecutiveFailures} checks failed${since ? ` (since ${localDateTime(since)})` : ''}: ${e.error ?? t.lastError ?? 'no answer'}.`,
          'Calls to its tools fail fast until it answers again; Cerebro keeps checking every 30 seconds.',
          'MCP Gateway → Targets.',
        ].join('\n'),
        dedupeKey: `gateway:target:${t.id}:down`,
        subject: `gateway:${t.id}`,
      });
    } else if (e.prevStatus === 'down' && (now === 'up' || now === 'degraded')) {
      const last = await this.prisma.gatewayHealthSample.findFirst({ where: { targetId: t.id, ok: true }, orderBy: { at: 'desc' }, select: { at: true } });
      const outage = await this.outageLength(t.id, last?.at ?? new Date());
      await this.notifications.dispatchAlert('gateway.target_up', {
        title: `MCP target back up: ${t.name}`,
        body: `${t.url}\nAnswering again${outage ? ` after ${outage}` : ''}${t.latencyMs != null ? ` (${t.latencyMs} ms)` : ''}.`,
        dedupeKey: `gateway:target:${t.id}:up`,
        subject: `gateway:${t.id}`,
      });
    }

    // Definition scanning: new findings on a tool's description or schema. Served ones matter
    // most (callers already get that text); ones waiting for review are named in the drift
    // alert too, so they are only sent here when there's no drift alert for them.
    const flaggedByName = new Map(e.flagged.map((f) => [f.name, f]));
    const driftNames = new Set([...e.summary.changed, ...e.summary.added]);
    const solo = e.flagged.filter((f) => f.served || !(e.hadTools && driftNames.has(f.name)));
    if (e.ok && solo.length) {
      const lines = solo.map((f) => `${f.severity === 'high' ? 'HIGH' : 'medium'}: ${f.name} (${f.served ? 'callers get this definition now' : f.status === 'blocked' ? 'blocked' : 'waiting for review'}): ${f.rules.map((r) => r.replace(/_/g, ' ')).join(', ')}`);
      const digest = createHash('sha256').update(solo.map((f) => `${f.name}:${f.rules.slice().sort().join(',')}`).sort().join('\n')).digest('hex').slice(0, 12);
      const served = solo.filter((f) => f.served).length;
      await this.notifications.dispatchAlert('gateway.tool_def_flagged', {
        title: `Suspicious MCP tool description${solo.length === 1 ? '' : 's'} on ${t.name}: ${solo.slice(0, 3).map((f) => f.name).join(', ')}${solo.length > 3 ? '…' : ''}`,
        body: [
          ...lines.slice(0, 20),
          ...(lines.length > 20 ? [`…and ${lines.length - 20} more`] : []),
          '',
          served
            ? 'Callers already get the flagged text for the tools marked "callers get this definition now". If it is not something this server should say, Block the tool under MCP Gateway → Targets.'
            : 'Nothing has reached a model: these tools wait for review. "Approve all" skips high-severity ones; read the description before approving.',
        ].join('\n'),
        dedupeKey: `gateway:target:${t.id}:defscan:${digest}`,
      });
    }

    const drift = [...e.summary.changed, ...e.summary.added];
    if (e.ok && e.hadTools && drift.length > 0) {
      const note = (n: string) => {
        const f = flaggedByName.get(n);
        return f ? ` ⚠ ${f.severity === 'high' ? 'HIGH' : 'medium'}: ${f.rules.map((r) => r.replace(/_/g, ' ')).join(', ')}` : '';
      };
      const lines = [
        ...e.summary.changed.map((n) => `changed: ${n}${note(n)}`),
        ...e.summary.added.map((n) => `new: ${n}${note(n)}`),
      ];
      const digest = createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 12);
      await this.notifications.dispatchAlert('gateway.tool_drift', {
        title: `MCP tools ${e.summary.changed.length ? 'changed' : 'added'} on ${t.name}: ${drift.length} to review${drift.some((n) => flaggedByName.has(n)) ? ` (${drift.filter((n) => flaggedByName.has(n)).length} flagged by definition scanning)` : ''}`,
        body: [
          ...lines.slice(0, 20),
          ...(lines.length > 20 ? [`…and ${lines.length - 20} more`] : []),
          '',
          'Nothing reaches a model until you approve it: changed tools keep serving their approved version, new ones stay hidden.',
          'Review under MCP Gateway → Targets.',
        ].join('\n'),
        dedupeKey: `gateway:target:${t.id}:drift:${digest}`,
      });
    }
  }

  /** How long the outage that ended at `endedAt` lasted, e.g. "4m". */
  private async outageLength(targetId: string, endedAt: Date): Promise<string | null> {
    const prevOk = await this.prisma.gatewayHealthSample.findFirst({ where: { targetId, ok: true, at: { lt: endedAt } }, orderBy: { at: 'desc' }, select: { at: true } });
    const firstFail = await this.prisma.gatewayHealthSample.findFirst({
      where: { targetId, ok: false, at: { lt: endedAt, ...(prevOk ? { gt: prevOk.at } : {}) } },
      orderBy: { at: 'asc' },
      select: { at: true },
    });
    return firstFail ? duration(endedAt.getTime() - firstFail.at.getTime()) : null;
  }
}

/** Due when never checked, or its interval (30 s while failing) has passed. */
export function isDue(r: { healthIntervalSec: number; lastCheckedAt: Date | null; consecutiveFailures: number }, now: number): boolean {
  if (r.healthIntervalSec <= 0) return false;
  if (!r.lastCheckedAt) return true;
  const every = r.consecutiveFailures > 0 ? Math.min(FAILING_INTERVAL_SEC, r.healthIntervalSec) : r.healthIntervalSec;
  return now - r.lastCheckedAt.getTime() >= every * 1000 - 500;
}
