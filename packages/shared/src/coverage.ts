/**
 * Health → Coverage: every machine Cerebro can see on the network, and whether a Health
 * agent covers it. See docs/health-coverage.md.
 */

/**
 * - managed: a Health agent on it reported recently (workstations: within the quiet window).
 * - agent_silent: it has an agent, but the agent stopped reporting.
 * - needs_agent: no agent, and Cerebro depends on it (a VM, hypervisor, Docker host…) or you said so.
 * - review: no agent; looks like a computer, worth a look.
 * - not_needed: no agent and none expected (phones, TVs, IoT, appliances, or you said so).
 * - off: a stopped VM / container. Listed, never counted.
 * - gone: not seen by any source for a while. Kept with its decision, hidden by default.
 */
export type CoverageState = 'managed' | 'agent_silent' | 'needs_agent' | 'review' | 'not_needed' | 'off' | 'gone';

export const COVERAGE_STATES: CoverageState[] = ['needs_agent', 'agent_silent', 'review', 'managed', 'not_needed', 'off', 'gone'];

export type CoverageKind = 'vm' | 'lxc' | 'pve_node' | 'docker_host' | 'service_host' | 'client' | 'agent';

/** What you decided about a machine. "later" hides it until `until`. */
export type CoverageDecision = 'needs_agent' | 'not_needed' | 'later';

export type CoverageReason = 'appliance' | 'managed_elsewhere' | 'cant_run_agent' | 'decommissioned' | 'other';

export const COVERAGE_REASON_LABEL: Record<CoverageReason, string> = {
  appliance: 'Appliance',
  managed_elsewhere: 'Managed elsewhere',
  cant_run_agent: "Can't run the agent",
  decommissioned: 'Being retired',
  other: 'Other',
};

/** One "how we know it exists" chip. */
export interface CoverageEvidence {
  connectorId: string;
  /** Connector instance name, e.g. "Lab Proxmox". */
  source: string;
  instanceId?: string;
  /** e.g. "VM 44102 on proxmoxmain", "Wired · USW-24-PoE port 8". */
  text: string;
}

export interface CoverageMachine {
  key: string;
  label: string;
  kind: CoverageKind;
  state: CoverageState;
  /** Plain-words reason for the state, e.g. "Proxmox VM — Cerebro depends on it". */
  why: string;
  /** Rule id that set the state, e.g. "depends:vm", "type:Smart TV", "you". */
  rule: string;
  /** e.g. "VM 44102 on proxmoxmain". */
  what: string | null;
  ips: string[];
  macs: string[];
  network: string | null;
  deviceType: string | null;
  evidence: CoverageEvidence[];
  exposed: boolean;
  /** linux | windows | darwin — best guess, for the enroll dialog. */
  osGuess: string | null;
  /** Topology node id, for "Show on map". */
  nodeId: string | null;
  agent: { id: string; name: string; online: boolean; lastSeenAt: string | null; matchedBy: 'mac' | 'ip' | 'name' | 'enroll' | 'self'; agentVersion: string | null; role: 'server' | 'workstation' } | null;
  decision: { decision: CoverageDecision; reason: CoverageReason | null; until: string | null; note: string | null; setBy: string | null; setAt: string | null } | null;
  /** A pending agent made with Enroll, waiting for its first check-in. */
  /**
   * An install command was made for this machine and its agent hasn't checked in.
   * `expiresAt` = when that command's token stops working; `expired` = it has and
   * the box never used it (get a new command); `installed` = the installer ran
   * (token exchanged) but the agent hasn't connected yet.
   */
  enrolling: { agentId: string; since: string; expiresAt?: string | null; expired?: boolean; installed?: boolean } | null;
  firstSeenAt: string;
  lastSeenAt: string;
  stateSince: string;
  /** True while a newly seen machine is still inside its grace period (not counted yet). */
  inGrace: boolean;
}

export interface CoverageOverview {
  machines: CoverageMachine[];
  counts: Record<CoverageState, number>;
  /** Servers covered: managed / (managed + agent_silent + needs_agent). */
  covered: { managed: number; total: number };
  /** When the machine list was last worked out; null before the first run. */
  builtAt: string | null;
  /** When the architecture map data it used was built. */
  mapBuiltAt: string | null;
  /** Set when the map isn't built yet or a source failed. */
  note: string | null;
  settings: CoverageSettings;
}

export interface CoverageSettings {
  graceHours: number;
  goneDays: number;
  workstationQuietDays: number;
  /** Name patterns (case-insensitive substrings) that mark an appliance that can't run the agent. */
  applianceNames: string[];
}

export const DEFAULT_COVERAGE_SETTINGS: CoverageSettings = {
  graceHours: 24,
  goneDays: 30,
  workstationQuietDays: 14,
  applianceNames: ['haos', 'homeassistant', 'home-assistant', 'truenas', 'unraid', 'pfsense', 'opnsense', 'unas', 'synology', 'diskstation', 'qnap'],
};

export interface CoverageDecisionInput {
  /** null clears your decision (back to automatic). */
  decision: CoverageDecision | null;
  reason?: CoverageReason | null;
  /** "later" only: days until it comes back (1–365). */
  days?: number;
  note?: string | null;
}

export interface CoverageEnrollInput {
  name?: string;
  os?: 'linux' | 'windows' | 'darwin';
}
