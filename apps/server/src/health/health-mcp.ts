import type { HealthHardwareView, HealthHwTools, HealthMachine, HealthSample } from '@cerebro/shared';

/**
 * Shapes Health → Machines data for the MCP tools list_machine_health / get_machine_health
 * (docs/health-monitoring.md#mcp). Pure: no I/O, so it is unit-testable.
 */

const round = (n: number | undefined | null, d = 1): number | null =>
  typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : null;

/** What the machine is missing to report hardware, in plain words with the command to fix it. */
export function hardwareGaps(tools: HealthHwTools | null | undefined, os: string | null | undefined, agentVersion: string | null | undefined): string[] {
  if ((os ?? '').toLowerCase() !== 'linux') return [];
  if (!tools) {
    return [agentVersion && !versionAtLeast(agentVersion, '0.15.0')
      ? `Agent ${agentVersion} is too old to read hardware; it needs 0.15.0 or newer.`
      : 'No hardware report yet (the agent sends one within a few minutes of connecting, then every 30 minutes).'];
  }
  if (tools.virtual) return [];
  const out: string[] = [];
  if (!tools.smartctl) out.push('smartctl is missing, so drive health (SMART) is not read: `apt install smartmontools`.');
  if (!tools.ipmitool) out.push('ipmitool is missing, so fans, inlet temperature and power supplies are not read: `apt install ipmitool`.');
  else if (!tools.ipmiDevice) out.push('ipmitool is installed but /dev/ipmi0 is missing (no BMC, or the ipmi_si / ipmi_devintf modules did not load).');
  if (!tools.sensors) out.push('No kernel temperature sensors found (hwmon), so the CPU temperature may be missing.');
  return out;
}

function versionAtLeast(v: string, min: string): boolean {
  const a = v.replace(/^v/, '').split('.').map((x) => parseInt(x, 10) || 0);
  const b = min.split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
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
    drives: { total: drives.length, warning: drives.filter((d) => d.status === 'warning').length, critical: drives.filter((d) => d.status === 'critical').length },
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
    hardwareGaps: hardwareGaps(m.hardware?.tools, m.os, m.agentVersion),
    updates: m.updates ? { pending: m.updates.total, security: m.updates.security, rebootRequired: m.updates.rebootRequired } : null,
  };
}

/** Full detail for get_machine_health: the Health page's machine minus the sparkline noise. */
export function machineDetail(m: HealthMachine) {
  const { spark: _spark, ...rest } = m;
  return {
    ...rest,
    summary: machineRow(m),
    hardwareGaps: hardwareGaps(m.hardware?.tools, m.os, m.agentVersion),
  };
}
