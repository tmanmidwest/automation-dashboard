import { BadRequestException, Injectable, NotFoundException, type OnModuleInit } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import type { MachineCoverage, Prisma } from '@prisma/client';
import {
  COVERAGE_STATES,
  DEFAULT_COVERAGE_SETTINGS,
  type CoverageDecisionInput,
  type CoverageEnrollInput,
  type CoverageMachine,
  type CoverageOverview,
  type CoverageReason,
  type CoverageSettings,
  type FabricEnrollmentDto,
  type HealthInventory,
  type SessionUser,
} from '@cerebro/shared';
import { PrismaService } from '../prisma/prisma.service';
import { LoggingService } from '../logging/logging.service';
import { AuditService } from '../logging/audit.service';
import { SettingsService } from '../settings/settings.service';
import { TopologyService } from '../topology/topology.service';
import { AgentRegistryService } from '../fabric/agent-registry.service';
import { SameBoxService } from '../fabric/same-box.service';
import { FabricService } from '../fabric/fabric.service';
import { detectRole, normalizeRole } from './health-assess';
import { NotificationsService } from '../notifications/notifications.service';
import { coverageLink } from './coverage.findings';
import { buildCoverage, summarize, type CoveragePrev, type CoverageRowOut } from './coverage.logic';

const SETTINGS_KEY = 'coverage.settings';
const BASELINE_KEY = 'coverage.baselineAt';
/** Rows gone this long with no decision of yours are deleted. */
const PURGE_DAYS_DEFAULT = DEFAULT_COVERAGE_SETTINGS.goneDays;
const REASONS: CoverageReason[] = ['appliance', 'managed_elsewhere', 'cant_run_agent', 'decommissioned', 'other'];

/**
 * Health → Coverage (docs/health-coverage.md): every few minutes, compares the machines on
 * the architecture map with the Cerebro agents and stores which ones an agent covers.
 * The rules live in coverage.logic.ts; this only gathers the inputs and saves the rows.
 */
@Injectable()
export class CoverageService implements OnModuleInit {
  private running: Promise<void> | null = null;
  private builtAt: Date | null = null;
  private mapBuiltAt: Date | null = null;
  private note: string | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly topology: TopologyService,
    private readonly registry: AgentRegistryService,
    private readonly sameBox: SameBoxService,
    private readonly fabric: FabricService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    private readonly logging: LoggingService,
    private readonly notifications: NotificationsService,
  ) {}

  onModuleInit(): void {
    // First run once the map has had a chance to build.
    setTimeout(() => void this.refresh().catch(() => undefined), 90_000).unref?.();
  }

  @Cron(CronExpression.EVERY_5_MINUTES)
  async tick(): Promise<void> {
    await this.refresh().catch((err) => void this.logging.warn('coverage', `Coverage check failed: ${err instanceof Error ? err.message : err}`));
  }

  async getSettings(): Promise<CoverageSettings> {
    const s = (await this.settings.get<Partial<CoverageSettings>>(SETTINGS_KEY)) ?? {};
    const num = (v: unknown, d: number, min: number, max: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(Math.max(Math.round(v), min), max) : d);
    return {
      graceHours: num(s.graceHours, DEFAULT_COVERAGE_SETTINGS.graceHours, 0, 24 * 14),
      goneDays: num(s.goneDays, PURGE_DAYS_DEFAULT, 1, 365),
      workstationQuietDays: num(s.workstationQuietDays, DEFAULT_COVERAGE_SETTINGS.workstationQuietDays, 1, 90),
      applianceNames: Array.isArray(s.applianceNames)
        ? s.applianceNames.filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim().toLowerCase()).slice(0, 100)
        : DEFAULT_COVERAGE_SETTINGS.applianceNames,
    };
  }

  async updateSettings(input: Partial<CoverageSettings>): Promise<CoverageSettings> {
    const cur = await this.getSettings();
    await this.settings.set(SETTINGS_KEY, { ...cur, ...input });
    const next = await this.getSettings();
    void this.refresh().catch(() => undefined);
    return next;
  }

  /** Work the list out again now (joins a run in progress). */
  refresh(): Promise<void> {
    if (!this.running) this.running = this.run().finally(() => { this.running = null; });
    return this.running;
  }

  private async run(): Promise<void> {
    const peek = await this.topology.peek();
    if (!peek) {
      this.note = 'The architecture map is still building; coverage follows in a few minutes.';
      return;
    }
    const now = new Date();
    const [settings, agents, routes, prevRows] = await Promise.all([
      this.getSettings(),
      this.prisma.agent.findMany({
        where: { status: { notIn: ['pending', 'revoked', 'deleting'] } },
        select: { id: true, name: true, hostname: true, localIp: true, os: true, status: true, lastSeenAt: true, agentVersion: true, healthRole: true, health: { select: { inventory: true, autoRole: true } } },
      }),
      this.prisma.agentTarget.findMany({ where: { source: 'curated' }, select: { host: true } }),
      this.prisma.machineCoverage.findMany(),
    ]);
    let baselineRaw = await this.settings.get<string>(BASELINE_KEY);
    if (!baselineRaw) {
      baselineRaw = now.toISOString();
      await this.settings.set(BASELINE_KEY, baselineRaw);
    }

    const rows = buildCoverage({
      nodes: peek.graph.nodes,
      exposure: peek.graph.exposure ?? [],
      agents: agents.map((a) => {
        const inv = (a.health?.inventory as HealthInventory | null) ?? null;
        return {
          id: a.id,
          name: a.name,
          hostname: a.hostname,
          invHostname: inv?.hostname ?? null,
          localIp: a.localIp,
          os: a.os,
          role: normalizeRole(a.healthRole) ?? normalizeRole(a.health?.autoRole) ?? detectRole(inv, a.os),
          online: this.registry.statusOf(a.id, a.status) === 'online',
          lastSeenAt: a.lastSeenAt,
          agentVersion: a.agentVersion,
          macs: inv?.macs ?? [],
          ips: inv?.ips ?? [],
          deferring: this.sameBox.isDeferring(a.id),
        };
      }),
      prev: prevRows.map(toPrev),
      routeHosts: routes.map((r) => r.host),
      settings,
      baselineAt: new Date(baselineRaw),
      now,
    });

    // Save: upsert every row; drop stored rows whose key was folded into another row
    // (now an alias), and long-gone rows you never made a decision about.
    const keep = new Set(rows.map((r) => r.key));
    const purgeBefore = new Date(now.getTime() - settings.goneDays * 86_400_000);
    const drop = prevRows
      .filter((p) => !keep.has(p.key) || (p.state === 'gone' && !p.decision && p.lastSeenAt < purgeBefore))
      .map((p) => p.key);
    const changed: string[] = [];
    const prevByKey = new Map(prevRows.map((p) => [p.key, p]));
    await this.prisma.$transaction([
      ...(drop.length ? [this.prisma.machineCoverage.deleteMany({ where: { key: { in: drop } } })] : []),
      ...rows.filter((r) => !drop.includes(r.key)).map((r) => {
        const p = prevByKey.get(r.key);
        if (p && p.state !== r.state) changed.push(`${r.label}: ${p.state} → ${r.state}`);
        const data = {
          aliases: r.aliases,
          label: r.label,
          kind: r.kind,
          state: r.state,
          rule: r.rule,
          agentId: r.agentId,
          snapshot: snapshotOf(r) as unknown as Prisma.InputJsonValue,
          firstSeenAt: r.firstSeenAt,
          lastSeenAt: r.lastSeenAt,
          stateSince: r.stateSince,
          // Decisions are only written by decide(); a run only clears a "later" that ran out.
          ...(p?.decision === 'later' && !r.decision ? { decision: null, decisionReason: null, until: null } : {}),
          // An enroll link is cleared once its agent is matched here.
          ...(r.enrollAgentId && r.agentId === r.enrollAgentId ? { enrollAgentId: null, enrollAt: null } : {}),
        };
        return this.prisma.machineCoverage.upsert({
          where: { key: r.key },
          update: data,
          // A new key that inherited a decision from an alias row keeps it.
          create: { key: r.key, ...data, decision: r.decision, decisionReason: r.decisionReason, until: r.until, note: r.note, setBy: r.setBy, setAt: r.setAt, enrollAgentId: r.enrollAgentId, enrollAt: r.enrollAt },
        });
      }),
    ]);
    for (const c of changed.slice(0, 20)) void this.logging.info('coverage', c);
    await this.announce(rows, prevByKey);
    this.builtAt = now;
    this.mapBuiltAt = peek.builtAt;
    this.note = null;
  }

  /**
   * One digest row per machine that has just started needing an agent: a known row that
   * moved into "should have an agent", or a new one whose first day ran out. Never on the
   * first run, nor for machines you marked yourself.
   */
  private async announce(rows: CoverageRowOut[], prevByKey: Map<string, MachineCoverage>): Promise<void> {
    for (const r of rows) {
      if (r.state !== 'needs_agent' || r.inGrace || r.rule === 'you') continue;
      const p = prevByKey.get(r.key);
      if (!p) continue;
      const wasGrace = !!(p.snapshot as { inGrace?: boolean } | null)?.inGrace;
      if (p.state === 'needs_agent' && !wasGrace) continue;
      await this.notifications
        .dispatchAlert('health.coverage_new', {
          title: `Should have an agent: ${r.label}`,
          body: [
            `${r.label} has no Cerebro agent. ${r.why}.`,
            r.exposed ? 'It is reachable from the internet.' : null,
            'Enroll it from Health → Coverage, or mark it as not needing one.',
          ].filter(Boolean).join('\n'),
          dedupeKey: `health.coverage_new:${r.key}`,
          subject: r.key,
          facts: [
            ...(r.what ? [{ label: 'What', value: r.what }] : []),
            ...(r.ips.length ? [{ label: 'IP', value: r.ips.join(', ') }] : []),
            ...(r.network ? [{ label: 'Network', value: r.network }] : []),
          ],
          link: { label: 'Open Coverage', path: coverageLink(r.key) },
        })
        .catch(() => undefined);
    }
  }

  /** What toMachine needs to fill in each row's agent and enroll status. */
  private async context(): Promise<Ctx> {
    const agents = await this.prisma.agent.findMany({
      select: { id: true, name: true, status: true, os: true, lastSeenAt: true, agentVersion: true, healthRole: true, enrollExpires: true, credHash: true, health: { select: { inventory: true, autoRole: true } } },
    });
    const byId = new Map<string, NonNullable<CoverageMachine['agent']> & { pending: boolean; enrollExpires: Date | null; installed: boolean }>();
    for (const a of agents) {
      const inv = (a.health?.inventory as HealthInventory | null) ?? null;
      byId.set(a.id, {
        id: a.id,
        name: a.name,
        online: this.registry.statusOf(a.id, a.status) === 'online',
        lastSeenAt: a.lastSeenAt?.toISOString() ?? null,
        matchedBy: 'mac',
        agentVersion: a.agentVersion,
        role: normalizeRole(a.healthRole) ?? normalizeRole(a.health?.autoRole) ?? detectRole(inv, a.os),
        pending: a.status === 'pending',
        enrollExpires: a.enrollExpires,
        installed: !!a.credHash,
      });
    }
    return { agents: byId, now: new Date() };
  }

  async overview(): Promise<CoverageOverview> {
    if (!this.builtAt) await this.refresh().catch(() => undefined);
    const [rows, settings, ctx] = await Promise.all([this.prisma.machineCoverage.findMany(), this.getSettings(), this.context()]);
    const now = ctx.now;
    const machines = rows.map((r) => toMachine(r, ctx));
    const order = new Map(COVERAGE_STATES.map((s, i) => [s, i]));
    machines.sort((a, b) => (order.get(a.state)! - order.get(b.state)!) || Number(b.exposed) - Number(a.exposed) || a.label.localeCompare(b.label));
    const { counts, covered } = summarize(
      machines.map((m) => ({ state: m.state, inGrace: m.inGrace, decision: m.decision?.decision ?? null, until: m.decision?.until ? new Date(m.decision.until) : null, workstation: m.agent?.role === 'workstation' })),
      now,
    );
    return {
      machines,
      counts,
      covered,
      builtAt: this.builtAt?.toISOString() ?? null,
      mapBuiltAt: this.mapBuiltAt?.toISOString() ?? null,
      note: this.note,
      settings,
    };
  }

  private async row(key: string): Promise<MachineCoverage> {
    const r = await this.prisma.machineCoverage.findUnique({ where: { key } })
      ?? await this.prisma.machineCoverage.findFirst({ where: { aliases: { has: key } } });
    if (!r) throw new NotFoundException('No such machine in Coverage. It may have been merged with another; reload the list.');
    return r;
  }

  /** Find a row by key, or by its name / IP (MCP). */
  async find(q: string): Promise<MachineCoverage> {
    const s = q.trim();
    if (!s) throw new BadRequestException('machine is required.');
    const byKey = await this.prisma.machineCoverage.findUnique({ where: { key: s } });
    if (byKey) return byKey;
    const all = await this.prisma.machineCoverage.findMany();
    const lower = s.toLowerCase();
    const hits = all.filter((r) => r.label.toLowerCase() === lower || ((r.snapshot as { ips?: string[] })?.ips ?? []).includes(s) || r.aliases.includes(s));
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) throw new BadRequestException(`"${s}" matches ${hits.length} machines; pass the key: ${hits.map((h) => h.key).join(', ')}`);
    throw new NotFoundException(`No machine "${s}" in Coverage.`);
  }

  async decide(key: string, input: CoverageDecisionInput, user: SessionUser): Promise<CoverageMachine> {
    const r = await this.row(key);
    const d = input.decision;
    if (d !== null && d !== 'needs_agent' && d !== 'not_needed' && d !== 'later') throw new BadRequestException('decision must be needs_agent, not_needed, later or null.');
    const reason = input.reason ?? null;
    if (reason !== null && !REASONS.includes(reason)) throw new BadRequestException(`reason must be one of ${REASONS.join(', ')}.`);
    let until: Date | null = null;
    if (d === 'later') {
      const days = Number(input.days ?? 7);
      if (!Number.isFinite(days) || days < 1 || days > 365) throw new BadRequestException('days must be 1–365.');
      until = new Date(Date.now() + days * 86_400_000);
    }
    const who = user.displayName || user.email;
    await this.prisma.machineCoverage.update({
      where: { key: r.key },
      data: d === null
        ? { decision: null, decisionReason: null, until: null, note: null, setBy: who, setAt: new Date() }
        : { decision: d, decisionReason: d === 'not_needed' ? reason : null, until, note: input.note?.trim().slice(0, 1000) || null, setBy: who, setAt: new Date() },
    });
    await this.audit.record({ actorId: user.id, actorEmail: user.email, action: 'health.coverage.decision', target: r.key, meta: { label: r.label, decision: d, reason, until: until?.toISOString() ?? null } });
    // A run already going read the old decision: let it finish, then work it out again.
    if (this.running) await this.running.catch(() => undefined);
    await this.refresh();
    return this.machine(r.key);
  }

  /** Make a pending agent for this machine and return its install commands. */
  async enroll(key: string, input: CoverageEnrollInput, user: SessionUser): Promise<{ machine: CoverageMachine; enrollment: FabricEnrollmentDto }> {
    const r = await this.row(key);
    if (r.agentId && r.state === 'managed') throw new BadRequestException(`${r.label} already has an agent.`);
    const os = input.os ?? ((r.snapshot as { osGuess?: string })?.osGuess as CoverageEnrollInput['os']) ?? 'linux';
    if (!['linux', 'windows', 'darwin'].includes(os)) throw new BadRequestException('os must be linux, windows or darwin.');
    // Enrolling again (e.g. picked the wrong OS): drop the earlier never-used
    // pending agent so it doesn't linger on Fabric as "Awaiting enrollment".
    if (r.enrollAgentId) {
      const prev = await this.prisma.agent.findUnique({ where: { id: r.enrollAgentId }, select: { status: true, credHash: true } });
      if (prev?.status === 'pending' && !prev.credHash) await this.fabric.deleteAgent(r.enrollAgentId, user);
    }
    const enrollment = await this.fabric.createAgent({ name: (input.name?.trim() || r.label).slice(0, 100), os, tags: [] }, user);
    await this.prisma.machineCoverage.update({ where: { key: r.key }, data: { enrollAgentId: enrollment.agent.id, enrollAt: new Date() } });
    await this.audit.record({ actorId: user.id, actorEmail: user.email, action: 'health.coverage.enroll', target: r.key, meta: { label: r.label, agentId: enrollment.agent.id, os } });
    return { machine: await this.machine(r.key), enrollment };
  }

  async machine(key: string): Promise<CoverageMachine> {
    const r = await this.row(key);
    return toMachine(r, await this.context());
  }
}

function toPrev(r: MachineCoverage): CoveragePrev {
  return {
    key: r.key, aliases: r.aliases, label: r.label, kind: r.kind, state: r.state, stateSince: r.stateSince,
    firstSeenAt: r.firstSeenAt, lastSeenAt: r.lastSeenAt, decision: r.decision, decisionReason: r.decisionReason,
    until: r.until, note: r.note, setBy: r.setBy, setAt: r.setAt, enrollAgentId: r.enrollAgentId, enrollAt: r.enrollAt, snapshot: r.snapshot,
  };
}

/** What's kept in the row's snapshot column: the computed fields that have no column of their own. */
function snapshotOf(r: CoverageRowOut) {
  return {
    rule: r.rule, why: r.why, what: r.what, macs: r.macs, ips: r.ips, network: r.network, deviceType: r.deviceType,
    evidence: r.evidence, exposed: r.exposed, osGuess: r.osGuess, nodeId: r.nodeId, agentId: r.agentId, matchedBy: r.matchedBy,
    workstation: r.workstation, inGrace: r.inGrace, seen: r.seen,
  };
}

interface Snap {
  why?: string; what?: string | null; macs?: string[]; ips?: string[]; network?: string | null; deviceType?: string | null;
  evidence?: CoverageMachine['evidence']; exposed?: boolean; osGuess?: string | null; nodeId?: string | null;
  matchedBy?: NonNullable<CoverageMachine['agent']>['matchedBy'] | null; workstation?: boolean; inGrace?: boolean;
}

interface Ctx {
  agents: Map<string, NonNullable<CoverageMachine['agent']> & { pending: boolean; enrollExpires: Date | null; installed: boolean }>;
  now: Date;
}

function toMachine(r: MachineCoverage, ctx: Ctx): CoverageMachine {
  const now = ctx.now;
  const s = (r.snapshot ?? {}) as Snap;
  const a = r.agentId ? ctx.agents.get(r.agentId) : undefined;
  const enrollAgent = r.enrollAgentId ? ctx.agents.get(r.enrollAgentId) : undefined;
  const later = r.decision === 'later' && r.until && r.until > now;
  return {
    key: r.key,
    label: r.label,
    kind: r.kind as CoverageMachine['kind'],
    state: r.state as CoverageMachine['state'],
    why: s.why ?? '',
    rule: r.rule ?? '',
    what: s.what ?? null,
    ips: s.ips ?? [],
    macs: s.macs ?? [],
    network: s.network ?? null,
    deviceType: s.deviceType ?? null,
    evidence: s.evidence ?? [],
    exposed: !!s.exposed,
    osGuess: s.osGuess ?? null,
    nodeId: s.nodeId ?? null,
    agent: a ? { id: a.id, name: a.name, online: a.online, lastSeenAt: a.lastSeenAt, matchedBy: s.matchedBy ?? 'mac', agentVersion: a.agentVersion, role: a.role } : null,
    decision: r.decision && (r.decision !== 'later' || later)
      ? { decision: r.decision as 'needs_agent' | 'not_needed' | 'later', reason: (r.decisionReason as CoverageReason | null) ?? null, until: r.until?.toISOString() ?? null, note: r.note, setBy: r.setBy, setAt: r.setAt?.toISOString() ?? null }
      : null,
    enrolling: r.enrollAgentId && enrollAgent?.pending
      ? {
          agentId: r.enrollAgentId,
          since: (r.enrollAt ?? r.setAt ?? now).toISOString(),
          expiresAt: enrollAgent.enrollExpires?.toISOString() ?? null,
          expired: !enrollAgent.installed && (!enrollAgent.enrollExpires || enrollAgent.enrollExpires <= now),
          installed: enrollAgent.installed,
        }
      : null,
    firstSeenAt: r.firstSeenAt.toISOString(),
    lastSeenAt: r.lastSeenAt.toISOString(),
    stateSince: r.stateSince.toISOString(),
    inGrace: !!s.inGrace,
  };
}
