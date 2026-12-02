import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { Cron, CronExpression } from '@nestjs/schedule';
import type { Subscription } from 'rxjs';
import { PrismaService } from '../prisma/prisma.service';
import { ASSISTANT_AUTOMATION_PORT, type AssistantAutomationPort } from '../assistant/assistant.port';
import { LoggingService } from '../logging/logging.service';
import { AuditService } from '../logging/audit.service';
import { TimelineBus } from '../timeline/timeline-bus';
import { NotificationsService } from '../notifications/notifications.service';
import { ConnectorInstanceService } from '../connectors/connector-instance.service';
import { MonitorsService } from '../monitors/monitors.service';
import { hostBlockedReason, isBlockedAddress, allowLocalTargets } from '../monitors/probes/ssrf-guard';
import { isIP } from 'net';
import { lookup } from 'dns/promises';
import type {
  AutomationRule,
  AutomationRuleInput,
  RuleAction,
  RuleCondition,
  RuleTrigger,
  TimelineEvent,
} from '@cerebro/shared';
import { localDay } from '../common/timezone';

interface ActorCtx {
  actorId?: string | null;
  actorEmail?: string | null;
}

/**
 * The rules engine: WHEN a timeline event (or schedule) fires, IF the conditions
 * hold, DO the actions. Subscribes to the in-process TimelineBus for event
 * triggers and a per-minute cron for schedule triggers. See docs/automations.md.
 */
@Injectable()
export class AutomationsService implements OnModuleInit, OnModuleDestroy {
  private sub?: Subscription;
  /** Enabled rules cached in memory (events can be frequent); refreshed on CRUD. */
  private cache: AutomationRule[] = [];
  /** ruleId → last fired epoch ms (cooldown guard). */
  private readonly lastFired = new Map<string, number>();
  /** Last wall-clock minute each schedule rule fired in (DST fall-back guard). */
  private readonly lastScheduleWall = new Map<string, string>();
  /** ruleId → recent match epoch ms (occurrences/debounce window). */
  private readonly recentMatches = new Map<string, number[]>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly logging: LoggingService,
    private readonly audit: AuditService,
    private readonly bus: TimelineBus,
    private readonly notifications: NotificationsService,
    private readonly instances: ConnectorInstanceService,
    private readonly monitors: MonitorsService,
    private readonly moduleRef: ModuleRef,
  ) {}

  async onModuleInit() {
    await this.refresh().catch(() => {});
    this.sub = this.bus.stream({}).subscribe((e) => void this.onEvent(e));
  }
  onModuleDestroy() {
    this.sub?.unsubscribe();
  }

  // ── CRUD ────────────────────────────────────────────────────────

  private toRule = (r: {
    id: string; name: string; enabled: boolean; trigger: unknown; conditions: unknown; actions: unknown;
    cooldownSec: number; lastFiredAt: Date | null; createdAt: Date; updatedAt: Date;
  }): AutomationRule => ({
    id: r.id,
    name: r.name,
    enabled: r.enabled,
    trigger: r.trigger as RuleTrigger,
    conditions: (r.conditions as RuleCondition[]) ?? [],
    actions: (r.actions as RuleAction[]) ?? [],
    cooldownSec: r.cooldownSec,
    lastFiredAt: r.lastFiredAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  });

  async list(): Promise<AutomationRule[]> {
    const rows = await this.prisma.automationRule.findMany({ orderBy: { createdAt: 'asc' } });
    return rows.map(this.toRule);
  }

  async get(id: string): Promise<AutomationRule | null> {
    const r = await this.prisma.automationRule.findUnique({ where: { id } });
    return r ? this.toRule(r) : null;
  }

  async create(input: AutomationRuleInput, ctx?: ActorCtx): Promise<AutomationRule> {
    const r = await this.prisma.automationRule.create({
      data: {
        name: input.name.trim(),
        enabled: input.enabled ?? true,
        trigger: input.trigger as object,
        conditions: (input.conditions ?? []) as object,
        actions: (input.actions ?? []) as object,
        cooldownSec: clampCooldown(input.cooldownSec),
      },
    });
    await this.refresh();
    await this.record(ctx, 'automation.rule_created', r.name);
    return this.toRule(r);
  }

  async update(id: string, input: Partial<AutomationRuleInput>, ctx?: ActorCtx): Promise<AutomationRule> {
    const r = await this.prisma.automationRule.update({
      where: { id },
      data: {
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.trigger !== undefined ? { trigger: input.trigger as object } : {}),
        ...(input.conditions !== undefined ? { conditions: input.conditions as object } : {}),
        ...(input.actions !== undefined ? { actions: input.actions as object } : {}),
        ...(input.cooldownSec !== undefined ? { cooldownSec: clampCooldown(input.cooldownSec) } : {}),
      },
    });
    await this.refresh();
    await this.record(ctx, 'automation.rule_updated', r.name);
    return this.toRule(r);
  }

  async remove(id: string, ctx?: ActorCtx): Promise<void> {
    const r = await this.prisma.automationRule.findUnique({ where: { id } });
    await this.prisma.automationRule.delete({ where: { id } });
    this.lastFired.delete(id);
    await this.refresh();
    if (r) await this.record(ctx, 'automation.rule_deleted', r.name);
  }

  async runs(ruleId?: string, limit = 100): Promise<import('@cerebro/shared').AutomationRun[]> {
    const rows = await this.prisma.automationRun.findMany({
      where: ruleId ? { ruleId } : undefined,
      orderBy: { createdAt: 'desc' },
      take: Math.min(limit, 500),
    });
    return rows.map((r) => ({
      id: r.id, ruleId: r.ruleId, ruleName: r.ruleName, trigger: r.trigger,
      status: r.status as import('@cerebro/shared').AutomationRunStatus, message: r.message, createdAt: r.createdAt.toISOString(),
    }));
  }

  /** Run a rule's actions on demand (build/verify), regardless of trigger/cooldown. */
  async test(id: string): Promise<{ status: string; message: string }> {
    const rule = await this.get(id);
    if (!rule) throw new Error('Rule not found.');
    return this.fire(rule, 'Manual test', true);
  }

  private async refresh() {
    this.cache = (await this.list()).filter((r) => r.enabled);
  }

  // ── Evaluation ──────────────────────────────────────────────────

  private async onEvent(event: TimelineEvent): Promise<void> {
    // Loop guard: never react to events an automation itself produced.
    if ((event.meta as { automation?: unknown } | null)?.automation) return;
    for (const rule of this.cache) {
      if (rule.trigger.type !== 'event') continue;
      if (!matchesEvent(rule.trigger, event)) continue;
      if (!(await this.holds(rule.conditions, event))) continue;
      // Debounce: require `count` matches within `windowSec` before firing.
      if (!this.occurrencesReached(rule.id, rule.trigger.occurrences)) continue;
      void this.fire(rule, describeEvent(event), false, event);
    }
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async scheduleTick(): Promise<void> {
    const now = new Date();
    // Wall-clock minute in Cerebro's zone. The autumn DST change repeats an hour of
    // wall time; remembering the last minute each rule fired keeps it to one run.
    const wall = `${localDay(now)} ${now.getHours()}:${now.getMinutes()}`;
    for (const rule of this.cache) {
      if (rule.trigger.type !== 'schedule') continue;
      if (!matchCron(rule.trigger.cron, now) || this.lastScheduleWall.get(rule.id) === wall) continue;
      if (!(await this.holds(rule.conditions, syntheticEvent()))) continue;
      this.lastScheduleWall.set(rule.id, wall);
      void this.fire(rule, `Schedule ${rule.trigger.cron}`, false);
    }
  }

  /** Track match timestamps; return true once `count` land within `windowSec`. No qualifier = always true. */
  private occurrencesReached(ruleId: string, occ?: { count: number; windowSec: number }): boolean {
    if (!occ || occ.count <= 1 || occ.windowSec <= 0) return true;
    const now = Date.now();
    const cutoff = now - occ.windowSec * 1000;
    const hits = (this.recentMatches.get(ruleId) ?? []).filter((t) => t >= cutoff);
    hits.push(now);
    this.recentMatches.set(ruleId, hits);
    if (hits.length < occ.count) return false;
    this.recentMatches.set(ruleId, []); // reset so the next burst starts fresh
    return true;
  }

  /** Execute a rule's actions (honouring cooldown unless forced), record the run. */
  private async fire(rule: AutomationRule, triggerDesc: string, forced: boolean, event?: TimelineEvent): Promise<{ status: string; message: string }> {
    if (!forced) {
      const last = this.lastFired.get(rule.id) ?? 0;
      if (Date.now() - last < rule.cooldownSec * 1000) return { status: 'skipped', message: 'cooldown' };
    }
    this.lastFired.set(rule.id, Date.now());

    const results: { ok: boolean; msg: string }[] = [];
    for (const action of rule.actions) {
      try {
        results.push({ ok: true, msg: await this.runAction(action, rule, event) });
      } catch (err) {
        results.push({ ok: false, msg: err instanceof Error ? err.message : 'action failed' });
      }
    }

    const okCount = results.filter((r) => r.ok).length;
    const status = results.length === 0 ? 'skipped' : okCount === results.length ? 'success' : okCount === 0 ? 'error' : 'partial';
    const message = results.map((r) => `${r.ok ? '✓' : '✗'} ${r.msg}`).join(' · ') || 'no actions';

    await this.prisma.automationRun
      .create({ data: { ruleId: rule.id, ruleName: rule.name, trigger: triggerDesc.slice(0, 300), status, message: message.slice(0, 1000) } })
      .catch(() => {});
    await this.prisma.automationRule.update({ where: { id: rule.id }, data: { lastFiredAt: new Date() } }).catch(() => {});
    // Audit (tagged automation:true so it never re-triggers a rule).
    await this.audit
      .record({ action: `automation.${status}`, target: rule.name, meta: { automation: true, ruleId: rule.id, trigger: triggerDesc } })
      .catch(() => {});
    void this.logging.info('automations', `Rule "${rule.name}" (${triggerDesc}) → ${status}: ${message}`);
    return { status, message };
  }

  /** SSRF guard for a rule's webhook action: the engine runs unscoped, so a webhook
   *  must not be usable to reach loopback/link-local/cloud-metadata. RFC1918 internal
   *  targets stay allowed (a rule notifying an internal system is legitimate), matching
   *  the monitor/stream-proxy policy. Honors MONITOR_ALLOW_LOCAL_TARGETS. */
  private async assertWebhookAllowed(rawUrl: string): Promise<void> {
    if (allowLocalTargets()) return;
    let url: URL;
    try { url = new URL(rawUrl); } catch { throw new Error('webhook URL is invalid'); }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('webhook URL must be http(s)');
    const host = url.hostname.replace(/^\[/, '').replace(/\]$/, '');
    const literal = hostBlockedReason(host);
    if (literal) throw new Error(literal);
    if (!isIP(host)) {
      // Resolve the name and reject if ANY address is blocked (a hostname pointing at
      // loopback/metadata).
      const addrs = await lookup(host, { all: true }).catch(() => [] as { address: string }[]);
      for (const a of addrs) {
        if (isBlockedAddress(a.address)) {
          throw new Error(`Blocked webhook target ${a.address} (loopback/link-local/metadata).`);
        }
      }
    }
  }

  private async runAction(action: RuleAction, rule: AutomationRule, event?: TimelineEvent): Promise<string> {
    switch (action.type) {
      case 'notify':
        await this.notifications.dispatchAlert('automation.notify', {
          title: action.title,
          body: action.body ?? '',
          dedupeKey: `automation.notify:${action.title}`,
        });
        return `notified: ${action.title}`;
      case 'connector_action': {
        const res = await this.instances.performAction(action.instanceId, action.kind, action.resourceId, action.actionId);
        if (!res.ok) throw new Error(`action ${action.actionId}: ${res.message}`);
        return `${action.actionId} ${action.resourceId}`;
      }
      case 'connector_operation': {
        const jobId = await this.instances.startOperation(action.instanceId, action.operationId, action.resourceId, action.values ?? {});
        return `operation ${action.operationId} (job ${jobId.slice(0, 8)})`;
      }
      case 'pause_monitor': {
        const m = await this.monitors.setEnabled(action.monitorId, false);
        return `paused monitor ${m.name}`;
      }
      case 'resume_monitor': {
        const m = await this.monitors.setEnabled(action.monitorId, true);
        return `resumed monitor ${m.name}`;
      }
      case 'webhook': {
        await this.assertWebhookAllowed(action.url);
        const method = action.method ?? 'POST';
        const body = method === 'POST' ? renderTemplate(action.body ?? '', rule, event) : undefined;
        const res = await fetch(action.url, {
          method,
          headers: body ? { 'Content-Type': 'application/json' } : undefined,
          body,
          signal: AbortSignal.timeout(10000),
        });
        if (!res.ok) throw new Error(`webhook ${res.status}`);
        return `webhook ${method} ${res.status}`;
      }
      case 'ask_computer': {
        let assistant: AssistantAutomationPort;
        try {
          assistant = this.moduleRef.get<AssistantAutomationPort>(ASSISTANT_AUTOMATION_PORT, { strict: false });
        } catch {
          throw new Error('the Computer is not available');
        }
        const context = event
          ? `kind=${event.kind}; severity=${event.severity}; title=${event.title}; ` +
            `source=${event.source ?? ''}; detail=${event.detail ?? ''}`
          : undefined;
        const answer = await assistant.summarizeForAutomation(action.prompt, context, action.agentId || undefined);
        await this.notifications.dispatchAlert('automation.ask_computer', {
          title: action.title ?? 'Computer',
          body: answer || '(no answer)',
          dedupeKey: `automation.ask_computer:${rule.id}`,
        });
        return `computer replied (${answer.length} chars)`;
      }
      default:
        throw new Error('unknown action type');
    }
  }

  private record(ctx: ActorCtx | undefined, action: string, target: string) {
    if (!ctx?.actorId && !ctx?.actorEmail) return Promise.resolve();
    return this.audit.record({ actorId: ctx.actorId, actorEmail: ctx.actorEmail, action, target }).catch(() => {});
  }

  /** Evaluate all conditions against the event (AND). Some conditions query live state, so this is async. */
  private async holds(conditions: RuleCondition[], event: TimelineEvent): Promise<boolean> {
    for (const c of conditions) {
      if (c.type === 'severity_at_least') {
        if ((SEV_RANK[event.severity] ?? 0) < (SEV_RANK[c.severity] ?? 0)) return false;
      } else if (c.type === 'time_window') {
        if (!inTimeWindow(c.start, c.end)) return false;
      } else if (c.type === 'meta_threshold') {
        if (!metaThresholdHolds(c, event.meta)) return false;
      } else if (c.type === 'monitor_state') {
        const m = await this.prisma.monitor.findUnique({ where: { id: c.monitorId }, select: { status: true } }).catch(() => null);
        const actual = m?.status === 'paused' ? 'paused' : m?.status === 'up' ? 'up' : m?.status === 'down' ? 'down' : null;
        if (actual !== c.state) return false;
      }
    }
    return true;
  }
}

// ── Pure helpers ──────────────────────────────────────────────────

const SEV_RANK: Record<string, number> = { success: 0, info: 0, warning: 1, critical: 2 };

function matchesEvent(t: Extract<RuleTrigger, { type: 'event' }>, e: TimelineEvent): boolean {
  if (t.kinds?.length && !t.kinds.includes(e.kind)) return false;
  if (t.severities?.length && !t.severities.includes(e.severity)) return false;
  if (t.source && !(e.source ?? '').toLowerCase().includes(t.source.toLowerCase())) return false;
  if (t.textContains) {
    const hay = `${e.title} ${e.detail ?? ''}`.toLowerCase();
    if (!hay.includes(t.textContains.toLowerCase())) return false;
  }
  return true;
}

/** A minimal event stand-in for schedule-triggered condition checks (no real event). */
function syntheticEvent(): TimelineEvent {
  return { id: 'schedule', ts: new Date().toISOString(), kind: 'audit', severity: 'info', title: 'schedule', meta: {} };
}

/** Read a dotted path (e.g. "cpu.usage") out of an object. */
function getPath(obj: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((acc, key) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[key] : undefined), obj);
}

/** Compare a value from event.meta against the threshold. Missing value → condition fails. */
function metaThresholdHolds(c: { path: string; op: string; value: number | string }, meta: Record<string, unknown> | null | undefined): boolean {
  const raw = getPath(meta ?? {}, c.path);
  if (raw == null) return false;
  const num = typeof raw === 'number' ? raw : Number(raw);
  const target = typeof c.value === 'number' ? c.value : Number(c.value);
  const numeric = Number.isFinite(num) && Number.isFinite(target);
  switch (c.op) {
    case '>': return numeric && num > target;
    case '>=': return numeric && num >= target;
    case '<': return numeric && num < target;
    case '<=': return numeric && num <= target;
    case '==': return numeric ? num === target : String(raw) === String(c.value);
    case '!=': return numeric ? num !== target : String(raw) !== String(c.value);
    default: return false;
  }
}

/** Fill {{token}} placeholders in a webhook body from the rule + triggering event. */
function renderTemplate(tpl: string, rule: AutomationRule, event?: TimelineEvent): string {
  const tokens: Record<string, string> = {
    ruleName: rule.name,
    title: event?.title ?? '',
    detail: event?.detail ?? '',
    severity: event?.severity ?? '',
    source: event?.source ?? '',
    kind: event?.kind ?? '',
  };
  return tpl.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k: string) => tokens[k] ?? '');
}

/** True if the current time (Cerebro's time zone) is within [start,end] (HH:MM), wrapping past midnight. */
function inTimeWindow(start: string, end: string): boolean {
  const now = new Date();
  const cur = now.getHours() * 60 + now.getMinutes();
  const s = toMinutes(start);
  const e = toMinutes(end);
  if (s == null || e == null) return true;
  return s <= e ? cur >= s && cur <= e : cur >= s || cur <= e;
}
function toMinutes(hhmm: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** Minimal 5-field cron match (min hour dom month dow): supports wildcards, step (slash-N), ranges, and comma lists. */
function matchCron(cron: string, date: Date): boolean {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const fields = [date.getMinutes(), date.getHours(), date.getDate(), date.getMonth() + 1, date.getDay()];
  return parts.every((spec, i) => matchCronField(spec, fields[i]));
}
function matchCronField(spec: string, value: number): boolean {
  if (spec === '*') return true;
  return spec.split(',').some((part) => {
    const step = part.includes('/') ? Number(part.split('/')[1]) : 1;
    const range = part.split('/')[0];
    if (range === '*') return step > 0 && value % step === 0;
    if (range.includes('-')) {
      const [a, b] = range.split('-').map(Number);
      return value >= a && value <= b && (value - a) % (step || 1) === 0;
    }
    return Number(range) === value;
  });
}

function describeEvent(e: TimelineEvent): string {
  return `${e.kind}/${e.severity}: ${e.title}`.slice(0, 200);
}

function clampCooldown(v?: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(86400, Math.floor(n))) : 60;
}
