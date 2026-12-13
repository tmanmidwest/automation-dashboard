import { hardwareAdvice, type HardwareAdvice, type HealthHardwareView, type HealthMachine, type HealthSample } from '@cerebro/shared';

/**
 * Shapes Health → Machines data for the MCP tools list_machine_health / get_machine_health
 * (docs/health-monitoring.md#mcp). Pure: no I/O, so it is unit-testable.
 */

const round = (n: number | undefined | null, d = 1): number | null =>
  typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : null;

/** Guidance for one machine (same as Health → Hardware "Get more from this machine"). */
export function machineAdvice(m: HealthMachine): HardwareAdvice {
  return hardwareAdvice({
    os: m.os,
    agentVersion: m.agentVersion,
    tools: m.hardware?.tools,
    inventory: m.inventory,
    fast: m.latest?.hw,
    driveCount: m.hardware?.drives.length,
    poolCount: m.hardware?.pools.length,
    hasEcc: !!m.hardware?.ecc,
  });
}

/** What the machine is missing to report hardware, in plain words with the command to fix it. */
export function hardwareGaps(a: HardwareAdvice): string[] {
  return a.steps.map((s) => `${s.title}${s.command ? `: \`${s.command}\`` : ''}${s.detail ? ` (${s.detail})` : ''}`);
}

/** The fullest watched disk on the latest sample. */
function worstDisk(s: HealthSample | null): { mount: string; pct: number; kind?: string } | null {
  const disks = (s?.disks ?? []).filter((d) => d.watched !== false);
  if (!disks.length) return null;
  const d = disks.reduce((a, b) => (b.pct > a.pct ? b : a));
  return { mount: d.mount, pct: round(d.pct)!, kind: d.kind };
}

function hardwareSummary(m: HealthMachine) {
  const hw = m.latest?.hw;
  const view: HealthHardwareView | null | undefined = m.hardware;
  const drives = view?.drives ?? [];
  return {
    cpuTempC: round(hw?.cpuTempC),
    cpuWatts: round(hw?.cpuWatts),
    powerWatts: round(hw?.powerWatts),
    inletC: round(hw?.inletC),
    fans: hw?.fans?.length ?? 0,
    psusFailing: (hw?.psus ?? []).filter((p) => !p.ok).map((p) => p.label),
    drives: {
      total: drives.length,
      warning: drives.filter((d) => d.status === 'warning').length,
      critical: drives.filter((d) => d.status === 'critical').length,
      // Healthy now but with old bad sectors / errors that aren't growing.
      watch: drives.filter((d) => d.status === 'ok' && d.watch?.length).map((d) => `${d.model ?? d.device} (${d.devType ?? d.device}): ${d.watch!.join(', ')}`),
    },
    pools: (view?.pools ?? []).map((p) => ({ name: p.name, state: p.state, capPct: p.capPct ?? null, errors: p.errors })),
    ecc: view?.ecc ?? null,
    reportAt: view?.at ?? null,
  };
}

/** One compact row per machine for list_machine_health. */
export function machineRow(m: HealthMachine) {
  const s = m.latest;
  return {
    agentId: m.agentId,
    name: m.name,
    status: m.status,
    score: m.score,
    online: m.online,
    role: m.role,
    os: [m.os, m.osVersion].filter(Boolean).join(' ') || null,
    virtual: m.hardware?.tools?.virtual ?? (m.inventory?.virtRole === 'guest' ? true : null),
    agentVersion: m.agentVersion ?? null,
    latestAt: m.latestAt ?? null,
    issues: m.issues.map((i) => `${i.severity}: ${i.message}`),
    cpuPct: round(s?.cpuPct),
    memPct: round(s?.memPct),
    swapPct: round(s?.swapPct),
    load1: round(s?.load1, 2),
    worstDisk: worstDisk(s),
    uptimeHours: s?.uptimeSec != null ? round(s.uptimeSec / 3600) : null,
    availability30dPct: round(m.availability.month.pct, 2),
    hardware: hardwareSummary(m),
    hardwareKind: machineAdvice(m).kind,
    hardwareGaps: hardwareGaps(machineAdvice(m)),
    hardwareNotes: machineAdvice(m).notes,
    updates: m.updates ? { pending: m.updates.total, security: m.updates.security, rebootRequired: m.updates.rebootRequired } : null,
  };
}

/** Full detail for get_machine_health: the Health page's machine minus the sparkline noise. */
export function machineDetail(m: HealthMachine) {
  const { spark: _spark, ...rest } = m;
  const advice = machineAdvice(m);
  return {
    ...rest,
    summary: machineRow(m),
    hardwareAdvice: advice,
    hardwareGaps: hardwareGaps(advice),
  };
}
