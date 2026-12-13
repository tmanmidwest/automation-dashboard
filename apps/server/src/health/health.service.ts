import { BadRequestException, Injectable, NotFoundException, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  DEFAULT_HEALTH_INTERVAL_SEC,
  DEFAULT_HEALTH_THRESHOLDS,
  annotateDisks,
  driveKey,
  type DiskOverrideMode,
  type FabricHealthFrame,
  type HealthDiskOverride,
  type HealthFleet,
  type HealthInventory,
  type HealthMachine,
  type HealthRange,
  type HealthRole,
  type HealthSample,
  type HealthSeries,
  type HealthSeriesPoint,
  type HealthSettings,
  type HealthStatus,
  type HealthThresholds,
  type HealthHardware,
  type HealthHwBaseline,
} from '@cerebro/shared';
import { PrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import { AgentRegistryService } from '../fabric/agent-registry.service';
import { SameBoxService } from '../fabric/same-box.service';
import { agentConnection } from '../fabric/agent-transport';
import {
  assess,
  availability,
  detectRole,
  normalizeRole,
  sanitizeInventory,
  sanitizeSample,
  worstDiskPct,
  type Assessment,
  type RecentPoint,
} from './health-assess';
import { toUpdateStatus, type StoredStatus } from '../os-updates/os-updates.logic';
import { acknowledge, hardwareIssues, hardwareView, isGuest, nextBaseline, sanitizeHardware, type TempPoint } from './hardware-assess';

const SETTINGS_KEY = 'health.settings';
/** Samples older than this (a very long offline backlog) are dropped on ingest. */
const MAX_BACKLOG_MS = 24 * 3_600_000;
/** Most samples accepted from one frame. */
const MAX_SAMPLES_PER_FRAME = 500;

const STATUS_ORDER: Record<HealthStatus, number> = { critical: 0, warning: 1, unknown: 2, ok: 3, offline: 4 };

function hourStart(t: number): Date {
  return new Date(Math.floor(t / 3_600_000) * 3_600_000);
}

type AgentWithHealth = Prisma.AgentGetPayload<{ include: { health: true; updateStatus: true } }>;

/**
 * Health monitoring (docs/health-monitoring.md): ingests the agent's `health`
 * frames, keeps the latest snapshot + raw samples, and serves the Health page
 * (fleet list, machine detail, chart series, availability).
 */
@Injectable()
export class HealthService implements OnModuleInit {
  private settingsCache: HealthSettings = {
    intervalSec: DEFAULT_HEALTH_INTERVAL_SEC,
    thresholds: { ...DEFAULT_HEALTH_THRESHOLDS },
  };
  /** Your per-disk Ignore/Watch choices: agentId → mount → mode. Small; kept in memory. */
  private diskOverrides = new Map<string, Map<string, DiskOverrideMode>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly registry: AgentRegistryService,
    private readonly sameBox: SameBoxService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.loadSettings().catch(() => undefined);
    await this.loadDiskOverrides().catch(() => undefined);
    this.registry.setHealthHooks({
      ingest: (agentId, frame) => this.ingest(agentId, frame),
      intervalMs: (agentId) => this.intervalFor(agentId),
      quietOffline: async (agentId) => (await this.roleOf(agentId)) === 'workstation',
    });
    // A Waypoint that starts (or stops) deferring to an agent on the same box gets
    // its new cadence right away: 0 = off while it defers.
    this.sameBox.onChange((ids) => {
      for (const id of ids) this.registry.sendHealthInterval(id, this.intervalFor(id));
    });
  }

  /**
   * Health cadence for one agent. A Waypoint sharing its machine with an endpoint
   * agent reports nothing (the endpoint agent covers the box), so the machine isn't
   * sampled, listed or alerted on twice. See docs/health-monitoring.md.
   */
  private intervalFor(agentId: string): number {
    return this.sameBox.isDeferring(agentId) ? 0 : this.settingsCache.intervalSec * 1000;
  }

  // ── Settings ──────────────────────────────────────────────────────────────

  private async loadSettings(): Promise<void> {
    const saved = await this.settings.get<Partial<HealthSettings>>(SETTINGS_KEY);
    this.settingsCache = {
      intervalSec: typeof saved?.intervalSec === 'number' ? saved.intervalSec : DEFAULT_HEALTH_INTERVAL_SEC,
      thresholds: { ...DEFAULT_HEALTH_THRESHOLDS, ...(saved?.thresholds ?? {}) },
    };
  }

  getSettings(): HealthSettings {
    return { intervalSec: this.settingsCache.intervalSec, thresholds: { ...this.settingsCache.thresholds } };
  }

  async updateSettings(input: Partial<HealthSettings>): Promise<HealthSettings> {
    const next = this.getSettings();
    if (input.intervalSec !== undefined) {
      const v = Number(input.intervalSec);
      if (!Number.isInteger(v) || (v !== 0 && (v < 5 || v > 600))) {
        throw new BadRequestException('Reporting interval must be 0 (off) or 5–600 seconds.');
      }
      next.intervalSec = v;
    }
    if (input.thresholds) {
      const t = { ...next.thresholds };
      for (const k of Object.keys(DEFAULT_HEALTH_THRESHOLDS) as (keyof HealthThresholds)[]) {
        const raw = (input.thresholds as Partial<HealthThresholds>)[k];
        if (raw === undefined) continue;
        const v = Number(raw);
        const isPct = k.endsWith('Pct');
        const isTemp = k.endsWith('C');
        if (!Number.isFinite(v) || v < 1 || (isPct ? v > 100 : isTemp ? v > 150 : v > 1440)) {
          throw new BadRequestException(`Invalid value for ${k}.`);
        }
        t[k] = v;
      }
      if (t.diskWarnPct > t.diskCritPct) throw new BadRequestException('Disk warning must be at or below disk critical.');
      if (t.memWarnPct > t.memCritPct) throw new BadRequestException('Memory warning must be at or below memory critical.');
      if (t.driveWearWarnPct > t.driveWearCritPct) throw new BadRequestException('Drive wear warning must be at or below drive wear critical.');
      next.thresholds = t;
    }
    const intervalChanged = next.intervalSec !== this.settingsCache.intervalSec;
    await this.settings.set(SETTINGS_KEY, next);
    this.settingsCache = next;
    if (intervalChanged) this.registry.broadcastHealthInterval(next.intervalSec * 1000);
    return this.getSettings();
  }

  // ── Ingest ────────────────────────────────────────────────────────────────

  async ingest(agentId: string, frame: FabricHealthFrame): Promise<void> {
    const now = Date.now();
    const intervalSec = this.settingsCache.intervalSec || DEFAULT_HEALTH_INTERVAL_SEC;
    // One sample can't claim to cover more than ~2 intervals (or a minute), so a
    // long gap never inflates online time.
    const maxSpan = Math.max(intervalSec * 2, 60);
    const samples = (Array.isArray(frame.samples) ? frame.samples : [])
      .slice(-MAX_SAMPLES_PER_FRAME)
      .map(sanitizeSample)
      .filter((s): s is HealthSample => !!s)
      .map((s) => ({ ...s, at: s.at > now + 60_000 ? now : s.at, spanSec: Math.min(s.spanSec, maxSpan) }))
      .filter((s) => s.at >= now - MAX_BACKLOG_MS);
    const inventory = sanitizeInventory(frame.inventory);
    const hardware = sanitizeHardware(frame.hardware);
    // A Waypoint deferring to an agent on the same machine: keep its inventory (so the
    // pairing stays current) but drop samples an older agent may still send.
    const deferring = this.sameBox.isDeferring(agentId);
    if (deferring) samples.length = 0;

    if (samples.length) {
      const row = await this.prisma.agent.findUnique({
        where: { id: agentId },
        select: { os: true, health: { select: { inventory: true, hardware: true } } },
      });
      // Inside a VM/container any sensor readings are the host's (agents before 0.16 in an LXC sent them).
      const guest = isGuest(hardware ?? sanitizeHardware(row?.health?.hardware), inventory ?? (row?.health?.inventory as HealthInventory | null));
      if (guest) for (const s of samples) delete s.hw;
      // The flat "disk %" column keeps only disks Health watches (no simulator images / NAS shares).
      const os = row?.os ?? null;
      const overrides = this.diskOverrides.get(agentId);
      await this.prisma.agentHealthSample.createMany({
        skipDuplicates: true,
        data: samples.map((s) => ({
          agentId,
          at: new Date(s.at),
          spanSec: s.spanSec,
          cpuPct: s.cpuPct ?? null,
          cpuMaxPct: s.cpuMaxPct ?? null,
          memPct: s.memPct ?? null,
          swapPct: s.swapPct ?? null,
          diskPct: worstDiskPct({ ...s, disks: annotateDisks(s.disks, os, overrides) }),
          load1: s.load1 ?? null,
          netRxBps: s.netRxBps ?? null,
          netTxBps: s.netTxBps ?? null,
          diskReadBps: s.diskReadBps ?? null,
          diskWriteBps: s.diskWriteBps ?? null,
          disks: s.disks?.length ? Object.fromEntries(s.disks.map((d) => [d.mount, d.pct])) : Prisma.JsonNull,
          cpuTempC: s.hw?.cpuTempC ?? null,
          cpuWatts: s.hw?.cpuWatts ?? null,
          powerWatts: s.hw?.powerWatts ?? null,
        })),
      });
    }

    const latest = samples.reduce<HealthSample | null>((a, s) => (!a || s.at > a.at ? s : a), null);
    const hw = deferring ? null : hardware;
    if (!latest && !inventory && !hw) return;
    const existing = await this.prisma.agentHealth.findUnique({ where: { agentId }, select: { at: true, hardwareBaseline: true } });
    const useLatest = latest && (!existing || latest.at >= existing.at.getTime());
    const invData = inventory
      ? { inventory: inventory as unknown as Prisma.InputJsonValue, inventoryAt: new Date(), autoRole: detectRole(inventory) }
      : {};
    const sampleData = useLatest ? { at: new Date(latest.at), sample: latest as unknown as Prisma.InputJsonValue } : {};
    const hwData = hw
      ? {
          hardware: hw as unknown as Prisma.InputJsonValue,
          hardwareAt: new Date(),
          hardwareBaseline: nextBaseline(existing?.hardwareBaseline as HealthHwBaseline | null, hw) as unknown as Prisma.InputJsonValue,
        }
      : {};
    await this.prisma.agentHealth.upsert({
      where: { agentId },
      update: { ...sampleData, ...invData, ...hwData },
      // Inventory can arrive before the first sample: store an empty sample at epoch.
      create: { agentId, at: new Date(0), sample: {}, ...sampleData, ...invData, ...hwData },
    });
    // New inventory can pair (or unpair) a Waypoint with an agent on the same box.
    if (inventory) void this.sameBox.refresh().catch(() => undefined);
  }

  // ── Roles ─────────────────────────────────────────────────────────────────

  async roleOf(agentId: string): Promise<HealthRole> {
    const a = await this.prisma.agent.findUnique({
      where: { id: agentId },
      select: { healthRole: true, os: true, health: { select: { autoRole: true, inventory: true } } },
    });
    if (!a) return 'server';
    return (
      normalizeRole(a.healthRole) ??
      normalizeRole(a.health?.autoRole) ??
      detectRole(a.health?.inventory as HealthInventory | null, a.os)
    );
  }

  async setRole(agentId: string, role: HealthRole | null): Promise<HealthMachine> {
    if (role !== null && !normalizeRole(role)) throw new BadRequestException('Role must be "server", "workstation" or null (auto).');
    const a = await this.prisma.agent.findUnique({ where: { id: agentId }, select: { id: true } });
    if (!a) throw new NotFoundException('Machine not found');
    await this.prisma.agent.update({ where: { id: agentId }, data: { healthRole: role } });
    return this.machine(agentId);
  }

  // ── Disks: Ignore / Watch ────────────────────────────────────────────────

  private async loadDiskOverrides(): Promise<void> {
    const rows = await this.prisma.agentDiskOverride.findMany({ select: { agentId: true, mount: true, mode: true } });
    const next = new Map<string, Map<string, DiskOverrideMode>>();
    for (const r of rows) {
      if (r.mode !== 'ignore' && r.mode !== 'watch') continue;
      const m = next.get(r.agentId) ?? new Map<string, DiskOverrideMode>();
      m.set(r.mount, r.mode);
      next.set(r.agentId, m);
    }
    this.diskOverrides = next;
  }

  /** Ignore a disk, watch it, or (mode null) go back to its kind's default. */
  async setDiskOverride(agentId: string, mount: string, mode: DiskOverrideMode | null, by: string | null): Promise<HealthMachine> {
    if (typeof mount !== 'string' || !mount || mount.length > 200) throw new BadRequestException('mount is required.');
    if (mode !== null && mode !== 'ignore' && mode !== 'watch') throw new BadRequestException('mode must be "ignore", "watch" or null.');
    const a = await this.prisma.agent.findUnique({ where: { id: agentId }, select: { id: true, health: { select: { sample: true } } } });
    if (!a) throw new NotFoundException('Machine not found');
    if (mode === null) {
      await this.prisma.agentDiskOverride.deleteMany({ where: { agentId, mount } });
    } else {
      const disk = ((a.health?.sample as HealthSample | null)?.disks ?? []).find((d) => d.mount === mount);
      const totalBytes = disk?.totalBytes ? BigInt(Math.round(disk.totalBytes)) : null;
      await this.prisma.agentDiskOverride.upsert({
        where: { agentId_mount: { agentId, mount } },
        update: { mode, totalBytes, createdBy: by, createdAt: new Date() },
        create: { agentId, mount, mode, totalBytes, createdBy: by },
      });
    }
    await this.loadDiskOverrides();
    return this.machine(agentId);
  }

  /** Every saved per-disk choice, newest first (Settings → Health → Ignored disks). */
  async listDiskOverrides(): Promise<HealthDiskOverride[]> {
    const rows = await this.prisma.agentDiskOverride.findMany({
      include: { agent: { select: { name: true } } },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((r) => ({
      agentId: r.agentId,
      machineName: r.agent.name,
      mount: r.mount,
      mode: r.mode === 'watch' ? 'watch' : 'ignore',
      totalBytes: r.totalBytes == null ? null : Number(r.totalBytes),
      createdAt: r.createdAt.toISOString(),
      createdBy: r.createdBy,
    }));
  }

  refresh(agentId: string): { requested: boolean } {
    return { requested: this.registry.requestHealthNow(agentId) };
  }

  /** Ask the agent to re-read drives, ZFS pools and ECC now (agent 0.15+). */
  checkHardware(agentId: string): { requested: boolean } {
    return { requested: this.registry.requestHardwareCheck(agentId) };
  }

  /**
   * "Mark as seen": a drive's (or the ECC) error counters as they stand now become the
   * baseline, so the issue clears until they go up again.
   */
  async acknowledgeHardware(agentId: string, what: { drive?: string; ecc?: boolean }): Promise<HealthMachine> {
    const row = await this.prisma.agentHealth.findUnique({ where: { agentId }, select: { hardware: true, hardwareBaseline: true } });
    if (!row?.hardware) throw new NotFoundException('No hardware report from this machine yet.');
    const hw = sanitizeHardware(row.hardware);
    if (what.drive && !(hw?.drives ?? []).some((d) => driveKey(d) === what.drive)) throw new NotFoundException('Drive not found on this machine.');
    const next = acknowledge(row.hardwareBaseline as HealthHwBaseline | null, hw, what);
    await this.prisma.agentHealth.update({ where: { agentId }, data: { hardwareBaseline: next as unknown as Prisma.InputJsonValue } });
    return this.machine(agentId);
  }

  // ── Read side ─────────────────────────────────────────────────────────────

  async fleet(): Promise<HealthFleet> {
    const machines = await this.buildMachines();
    machines.sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || (a.score ?? 101) - (b.score ?? 101) || a.name.localeCompare(b.name));
    const totals = { machines: machines.length, ok: 0, warning: 0, critical: 0, offline: 0, unknown: 0 };
    for (const m of machines) totals[m.status]++;
    return { machines, totals, settings: this.getSettings() };
  }

  async machine(agentId: string): Promise<HealthMachine> {
    const [m] = await this.buildMachines(agentId);
    if (!m) throw new NotFoundException('Machine not found');
    return m;
  }

  /**
   * Current assessment for every reporting machine — used by the alert loop so it
   * evaluates exactly what the page shows.
   */
  async assessments(): Promise<Array<{ agentId: string; name: string; hostname: string | null; role: HealthRole; assessment: Assessment; unwatchedMounts: Set<string> }>> {
    const ms = await this.buildMachines();
    return ms.map((m) => ({
      agentId: m.agentId,
      name: m.name,
      hostname: m.hostname ?? null,
      role: m.role,
      // Disks Health doesn't watch (ignored, virtual, NAS): an open alert on one closes quietly.
      unwatchedMounts: new Set((m.latest?.disks ?? []).filter((d) => d.watched === false).map((d) => d.mount)),
      assessment: { status: m.status, score: m.score, issues: m.issues },
    }));
  }

  private async buildMachines(onlyAgentId?: string): Promise<HealthMachine[]> {
    const now = new Date();
    const t = this.settingsCache.thresholds;
    const agents: AgentWithHealth[] = await this.prisma.agent.findMany({
      where: { status: { notIn: ['pending', 'revoked', 'deleting'] }, ...(onlyAgentId ? { id: onlyAgentId } : {}) },
      include: { health: true, updateStatus: true },
      orderBy: { name: 'asc' },
    });
    // One row per machine: a Waypoint deferring to an endpoint agent on the same box
    // is left out of the list (and so out of alerts). Its own page still opens.
    const visible = onlyAgentId ? agents : agents.filter((a) => !this.sameBox.isDeferring(a.id));
    agents.splice(0, agents.length, ...visible);
    if (!agents.length) return [];
    const ids = agents.map((a) => a.id);
    const idFilter = { agentId: { in: ids } };

    // Raw samples for the sustained checks — and at least the last 16 min, which also
    // fills the sparkline past the newest 5-minute rollup.
    const recentSince = new Date(now.getTime() - (Math.max(t.memMinutes, t.cpuMinutes, t.cpuTempMinutes, 15) + 1) * 60_000);
    const sparkCutoff = new Date(Math.floor((now.getTime() - 10 * 60_000) / 300_000) * 300_000);
    const daySince = new Date(now.getTime() - 86_400_000);
    const weekSince = hourStart(now.getTime() - 7 * 86_400_000);
    const monthSince = hourStart(now.getTime() - 30 * 86_400_000);
    // Hourly rollups are rebuilt every 5 min, so the current hour (and the first few
    // minutes after a new one starts) come from raw samples instead.
    const rollupCutoff = hourStart(now.getTime() - 10 * 60_000);

    const [recent, day, week, month, sinceCutoff, spark] = await Promise.all([
      this.prisma.agentHealthSample.findMany({
        where: { ...idFilter, at: { gte: recentSince } },
        select: { agentId: true, at: true, cpuPct: true, memPct: true, cpuTempC: true },
        orderBy: { at: 'asc' },
      }),
      this.prisma.agentHealthSample.groupBy({ by: ['agentId'], where: { ...idFilter, at: { gte: daySince } }, _sum: { spanSec: true } }),
      this.prisma.agentHealthRollup.groupBy({ by: ['agentId'], where: { ...idFilter, res: '1h', bucket: { gte: weekSince, lt: rollupCutoff } }, _sum: { onlineSec: true } }),
      this.prisma.agentHealthRollup.groupBy({ by: ['agentId'], where: { ...idFilter, res: '1h', bucket: { gte: monthSince, lt: rollupCutoff } }, _sum: { onlineSec: true } }),
      this.prisma.agentHealthSample.groupBy({ by: ['agentId'], where: { ...idFilter, at: { gte: rollupCutoff } }, _sum: { spanSec: true } }),
      this.prisma.agentHealthRollup.findMany({
        where: { ...idFilter, res: '5m', bucket: { gte: daySince, lt: sparkCutoff } },
        select: { agentId: true, bucket: true, cpuAvg: true, memAvg: true },
        orderBy: { bucket: 'asc' },
      }),
    ]);

    const recentBy = new Map<string, RecentPoint[]>();
    for (const r of recent) {
      const arr = recentBy.get(r.agentId) ?? [];
      arr.push({ at: r.at, cpuPct: r.cpuPct, memPct: r.memPct, cpuTempC: r.cpuTempC });
      recentBy.set(r.agentId, arr);
    }
    const sum = (rows: Array<{ agentId: string; _sum: Record<string, number | null> }>) =>
      new Map(rows.map((r) => [r.agentId, Object.values(r._sum)[0] ?? 0]));
    const dayBy = sum(day as never);
    const weekBy = sum(week as never);
    const monthBy = sum(month as never);
    const recentOnlineBy = sum(sinceCutoff as never);
    const sparkBy = new Map<string, HealthMachine['spark']>();
    {
      // 30-minute bins over the last 24 h.
      const BIN = 30 * 60_000;
      const acc = new Map<string, Map<number, { c: number[]; m: number[] }>>();
      const rows = [
        ...spark,
        ...recent.filter((r) => r.at >= sparkCutoff).map((r) => ({ agentId: r.agentId, bucket: r.at, cpuAvg: r.cpuPct, memAvg: r.memPct })),
      ];
      for (const r of rows) {
        const k = Math.floor(r.bucket.getTime() / BIN) * BIN;
        const byBin = acc.get(r.agentId) ?? new Map();
        const b = byBin.get(k) ?? { c: [], m: [] };
        if (r.cpuAvg != null) b.c.push(r.cpuAvg);
        if (r.memAvg != null) b.m.push(r.memAvg);
        byBin.set(k, b);
        acc.set(r.agentId, byBin);
      }
      const avg = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : null);
      for (const [agentId, byBin] of acc) {
        sparkBy.set(
          agentId,
          [...byBin.entries()].sort((a, b) => a[0] - b[0]).map(([k, b]) => ({ at: new Date(k).toISOString(), cpu: avg(b.c), mem: avg(b.m) })),
        );
      }
    }

    return agents.map((a) => {
      const h = a.health;
      const inventory = (h?.inventory as HealthInventory | null) ?? null;
      const rawSample = h?.sample as HealthSample | Record<string, never> | undefined;
      const rawLatest = rawSample && typeof (rawSample as HealthSample).at === 'number' ? (rawSample as HealthSample) : null;
      // Each disk gets its kind (main / extra / network / virtual) and whether Health watches it.
      const hwReport = h?.hardware ? sanitizeHardware(h.hardware) : null;
      const guest = isGuest(hwReport, inventory);
      const latest = rawLatest
        ? {
            ...rawLatest,
            disks: annotateDisks(rawLatest.disks, inventory?.os ?? a.os, this.diskOverrides.get(a.id)),
            // Sensors seen from inside a VM/container belong to the host.
            hw: guest ? undefined : rawLatest.hw,
          }
        : null;
      const latestAt = latest && h ? h.at : null;
      const override = normalizeRole(a.healthRole);
      const role = override ?? normalizeRole(h?.autoRole) ?? detectRole(inventory, a.os);
      const online = this.registry.statusOf(a.id, a.status) === 'online';
      const baseline = (h?.hardwareBaseline as HealthHwBaseline | null) ?? null;
      const recent = recentBy.get(a.id) ?? [];
      const hwIssues = hardwareIssues({
        hardware: hwReport,
        baseline,
        fast: latest?.hw,
        recent: recent.map<TempPoint>((p) => ({ at: p.at, cpuTempC: p.cpuTempC ?? null })),
        thresholds: t,
        intervalSec: this.settingsCache.intervalSec,
        now,
      });
      const assessment = assess({
        role,
        online,
        lastSeenAt: a.lastSeenAt,
        latest,
        latestAt,
        recent,
        thresholds: t,
        hardwareIssues: hwIssues,
        intervalSec: this.settingsCache.intervalSec,
        agentVersion: a.agentVersion,
        now,
      });
      return {
        agentId: a.id,
        name: a.name,
        hostname: a.hostname,
        os: a.os,
        osVersion: a.osVersion,
        localIp: a.localIp,
        tags: a.tags,
        online,
        lastSeenAt: a.lastSeenAt?.toISOString() ?? null,
        role,
        roleOverridden: !!override,
        status: assessment.status,
        score: assessment.score,
        issues: assessment.issues,
        latest,
        latestAt: latestAt?.toISOString() ?? null,
        inventory,
        agentVersion: a.agentVersion,
        connection: agentConnection(a),
        spark: sparkBy.get(a.id) ?? [],
        availability: {
          day: availability(86_400, dayBy.get(a.id) ?? 0, now, a.createdAt),
          week: availability(7 * 86_400, (weekBy.get(a.id) ?? 0) + (recentOnlineBy.get(a.id) ?? 0), now, a.createdAt),
          month: availability(30 * 86_400, (monthBy.get(a.id) ?? 0) + (recentOnlineBy.get(a.id) ?? 0), now, a.createdAt),
        },
        hardware: hardwareView(hwReport, baseline, t),
        updates: toUpdateStatus(a.updateStatus as StoredStatus | null),
        mode: a.mode,
        alsoRunning: this.sameBox.companionsOf(a.id),
        deferredTo: this.sameBox.deferredTo(a.id),
      };
    });
  }

  async series(agentId: string, range: HealthRange): Promise<HealthSeries> {
    const now = Date.now();
    const exists = await this.prisma.agent.findUnique({ where: { id: agentId }, select: { id: true } });
    if (!exists) throw new NotFoundException('Machine not found');
    const r1 = (v: number | null | undefined) => (v == null ? null : Math.round(v * 10) / 10);
    const r0 = (v: number | null | undefined) => (v == null ? null : Math.round(v));
    const disksOf = (v: Prisma.JsonValue | null) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, number>) : null);

    if (range === '1h') {
      const rows = await this.prisma.agentHealthSample.findMany({
        where: { agentId, at: { gte: new Date(now - 3_600_000) } },
        orderBy: { at: 'asc' },
      });
      return {
        range,
        resolution: 'raw',
        points: rows.map<HealthSeriesPoint>((r) => ({
          at: r.at.toISOString(),
          cpu: r1(r.cpuPct),
          cpuMax: r1(r.cpuMaxPct),
          mem: r1(r.memPct),
          swap: r1(r.swapPct),
          disk: r1(r.diskPct),
          netRx: r.netRxBps,
          netTx: r.netTxBps,
          read: r.diskReadBps,
          write: r.diskWriteBps,
          disks: disksOf(r.disks),
          cpuTemp: r1(r.cpuTempC),
          cpuWatts: r1(r.cpuWatts),
          power: r0(r.powerWatts),
        })),
      };
    }
    const spec = range === '24h' ? { res: '5m', width: 300_000, ms: 86_400_000 } : range === '7d' ? { res: '1h', width: 3_600_000, ms: 7 * 86_400_000 } : { res: '1h', width: 3_600_000, ms: 30 * 86_400_000 };
    // Rollups are rebuilt every 5 min; the newest buckets are computed here from raw
    // samples so the chart is never behind (and a brand-new machine shows data at once).
    const cutoff = new Date(Math.floor((now - 10 * 60_000) / spec.width) * spec.width);
    const [rows, raw] = await Promise.all([
      this.prisma.agentHealthRollup.findMany({
        where: { agentId, res: spec.res, bucket: { gte: new Date(now - spec.ms), lt: cutoff } },
        orderBy: { bucket: 'asc' },
      }),
      this.prisma.agentHealthSample.findMany({ where: { agentId, at: { gte: cutoff } }, orderBy: { at: 'asc' } }),
    ]);
    const points = rows.map<HealthSeriesPoint>((r) => ({
      at: r.bucket.toISOString(),
      cpu: r1(r.cpuAvg),
      cpuMax: r1(r.cpuMax),
      mem: r1(r.memAvg),
      swap: r1(r.swapMax),
      disk: r1(r.diskMax),
      netRx: r0(r.netRxAvg),
      netTx: r0(r.netTxAvg),
      read: r0(r.readAvg),
      write: r0(r.writeAvg),
      disks: disksOf(r.disks),
      cpuTemp: r1(r.cpuTempMax),
      cpuWatts: r1(r.cpuWattsAvg),
      power: r0(r.powerAvg),
    }));
    const bins = new Map<number, typeof raw>();
    for (const r of raw) {
      const k = Math.floor(r.at.getTime() / spec.width) * spec.width;
      const arr = bins.get(k) ?? [];
      arr.push(r);
      bins.set(k, arr);
    }
    const avg = (xs: (number | null)[]) => {
      const v = xs.filter((x): x is number => x != null);
      return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
    };
    const max = (xs: (number | null)[]) => {
      const v = xs.filter((x): x is number => x != null);
      return v.length ? Math.max(...v) : null;
    };
    for (const [k, b] of [...bins.entries()].sort((a, c) => a[0] - c[0])) {
      const lastDisks = [...b].reverse().find((r) => r.disks != null)?.disks ?? null;
      points.push({
        at: new Date(k).toISOString(),
        cpu: r1(avg(b.map((r) => r.cpuPct))),
        cpuMax: r1(max(b.map((r) => r.cpuMaxPct ?? r.cpuPct))),
        mem: r1(avg(b.map((r) => r.memPct))),
        swap: r1(max(b.map((r) => r.swapPct))),
        disk: r1(max(b.map((r) => r.diskPct))),
        netRx: r0(avg(b.map((r) => r.netRxBps))),
        netTx: r0(avg(b.map((r) => r.netTxBps))),
        read: r0(avg(b.map((r) => r.diskReadBps))),
        write: r0(avg(b.map((r) => r.diskWriteBps))),
        disks: disksOf(lastDisks),
        cpuTemp: r1(max(b.map((r) => r.cpuTempC))),
        cpuWatts: r1(avg(b.map((r) => r.cpuWatts))),
        power: r0(avg(b.map((r) => r.powerWatts))),
      });
    }
    return { range, resolution: spec.res, points };
  }
}
