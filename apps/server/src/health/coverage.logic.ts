import type {
  CoverageDecision,
  CoverageEvidence,
  CoverageKind,
  CoverageReason,
  CoverageSettings,
  CoverageState,
  ExposureEntry,
  TopoNode,
} from '@cerebro/shared';
import { normHostname, physicalMac } from '../fabric/same-box';

/**
 * Health → Coverage (docs/health-coverage.md). Pure: takes the architecture map's machines
 * and the Cerebro agents and works out, for each machine, whether an agent covers it and,
 * if not, whether one is expected. No I/O, so it runs against captured live data.
 *
 * Matching an agent to a machine, strongest first:
 *   1. a physical MAC the agent reports is on the machine (works for VMs without a guest
 *      agent: the Proxmox NIC MAC is the MAC inside the VM);
 *   2. the agent's LAN address is the machine's (laptops whose Wi-Fi uses a private MAC);
 *   3. one hostname that exactly one machine and one agent share, when no MAC disagrees.
 * Names come last on purpose: UniFi keeps stale client names (it still called
 * ubuPortainer02's address "ubunextcloud01").
 */

// ── inputs ─────────────────────────────────────────────────────────────────

export interface CoverageAgentIn {
  id: string;
  name: string;
  hostname: string | null;
  /** Hostname from the agent's inventory, when it sent one. */
  invHostname: string | null;
  localIp: string | null;
  os: string | null;
  role: 'server' | 'workstation';
  online: boolean;
  lastSeenAt: Date | null;
  agentVersion: string | null;
  macs: string[];
  ips: string[];
  /** A Waypoint deferring to an endpoint agent on the same box (same-box.ts): never matched itself. */
  deferring: boolean;
}

export interface CoveragePrev {
  key: string;
  aliases: string[];
  label: string;
  kind: string;
  state: string;
  stateSince: Date;
  firstSeenAt: Date;
  lastSeenAt: Date;
  decision: string | null;
  decisionReason: string | null;
  until: Date | null;
  note: string | null;
  setBy: string | null;
  setAt: Date | null;
  enrollAgentId: string | null;
  enrollAt: Date | null;
  /** Last computed row, so a machine that dropped out of the map still shows. */
  snapshot: unknown;
}

export interface CoverageInput {
  nodes: TopoNode[];
  exposure: ExposureEntry[];
  agents: CoverageAgentIn[];
  prev: CoveragePrev[];
  /** Hosts of curated Fabric routes (a Waypoint reaches them): Cerebro depends on those. */
  routeHosts: string[];
  settings: CoverageSettings;
  /** When coverage first ran; machines already there then get no grace period. */
  baselineAt: Date;
  now: Date;
}

// ── output ─────────────────────────────────────────────────────────────────

export interface CoverageRowOut {
  key: string;
  aliases: string[];
  label: string;
  kind: CoverageKind;
  state: CoverageState;
  rule: string;
  why: string;
  what: string | null;
  macs: string[];
  ips: string[];
  network: string | null;
  deviceType: string | null;
  evidence: CoverageEvidence[];
  exposed: boolean;
  osGuess: string | null;
  nodeId: string | null;
  agentId: string | null;
  matchedBy: 'mac' | 'ip' | 'name' | 'enroll' | 'self' | null;
  /** The matched agent is a laptop / desktop: not counted in "servers covered". */
  workstation: boolean;
  firstSeenAt: Date;
  lastSeenAt: Date;
  stateSince: Date;
  inGrace: boolean;
  /** Still in the map this run (false = kept from an earlier run). */
  seen: boolean;
  /** Carry-overs from the stored row. */
  decision: CoverageDecision | null;
  decisionReason: CoverageReason | null;
  until: Date | null;
  note: string | null;
  setBy: string | null;
  setAt: Date | null;
  enrollAgentId: string | null;
  enrollAt: Date | null;
}

// ── rules ──────────────────────────────────────────────────────────────────

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** A server agent counts as reporting if it was seen within this. */
const SERVER_FRESH_MS = HOUR;
/** A machine that dropped out of every source is called gone after this. */
const MISSING_TO_GONE_MS = DAY;

/** Roles the map gives machines Cerebro depends on. */
const DEPENDS_ROLES: [RegExp, CoverageKind, string][] = [
  [/^Proxmox node$/, 'pve_node', 'Proxmox node'],
  [/^VM$/, 'vm', 'Proxmox VM'],
  [/^LXC$/, 'lxc', 'Proxmox container'],
  [/^Docker host$/, 'docker_host', 'Docker host Cerebro manages'],
  [/NPM|Technitium|Nextcloud/, 'service_host', 'Runs a service Cerebro connects to'],
];

/** UniFi / guessed device types that look like a computer that could run the agent. */
const COMPUTER_TYPE = /computer|desktop|laptop|notebook|workstation|raspberry|single board|motherboard|thin client|virtual machine|server|mac ?mini|imac|macbook/i;
/** Names that say it's a phone or tablet, even when UniFi's fingerprint says "Desktop/Laptop". */
const NEVER_NAME = /tablet|ipad|iphone|phone|pixel|galaxy|kindle/i;
/** Types that never run the agent, even when a name says "computer". */
const NEVER_TYPE = /nas\b|storage|phone|tablet|handheld|tv|set-top|streaming|camera|doorbell|speaker|audio|printer|peripheral|console|watch|thermostat|lighting|bulb|plug|socket|outlet|hvac|air condition|appliance|vacuum|garage|coffee|security system|smart device|smart home|iot|ubiquiti|unifi|switch|access point|voip/i;

const SKIP_TYPES = new Set(['host', 'pve_node']);

function isLan(ip: string): boolean {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  if (ip.startsWith('127.')) return false;
  // Docker's default bridges (172.17–31.x.1) show up on every Docker host: never an identity.
  if (p[0] === 172 && p[1] >= 17 && p[1] <= 31) return false;
  return p[0] === 10 || (p[0] === 192 && p[1] === 168) || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 100 && p[1] >= 64 && p[1] <= 127);
}

function macsOf(list: string[]): string[] {
  return [...new Set(list.map((m) => physicalMac(m)).filter((m): m is string => !!m))];
}

function fmtDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

// ── build ──────────────────────────────────────────────────────────────────

interface Cand {
  node: TopoNode;
  keys: string[];
  kind: CoverageKind;
  dependsWhy: string | null;
  macs: string[];
  ips: string[];
  names: string[];
  evidence: CoverageEvidence[];
  what: string | null;
}

export function buildCoverage(input: CoverageInput): CoverageRowOut[] {
  const { now, settings } = input;
  const nodeById = new Map(input.nodes.map((n) => [n.id, n]));

  // Exposure: every hop's host (walking container → stack → host).
  const hostOf = (id: string): string | null => {
    let n = nodeById.get(id);
    for (let i = 0; n && i < 5; i++) {
      if (SKIP_TYPES.has(n.type)) return n.id;
      n = n.parent ? nodeById.get(n.parent) : undefined;
    }
    return null;
  };
  const exposed = new Set<string>();
  for (const e of input.exposure) {
    for (const id of [e.nodeId, ...e.paths.flatMap((p) => p.hops.map((h) => h.nodeId))]) {
      const h = id ? hostOf(id) : null;
      if (h) exposed.add(h);
    }
  }
  const routeHosts = new Set(input.routeHosts.map((h) => h.toLowerCase()));

  // Candidate machines: hosts and hypervisors that something other than an agent reports.
  const cands: Cand[] = [];
  for (const n of input.nodes) {
    if (!SKIP_TYPES.has(n.type)) continue;
    const others = n.sources.filter((s) => s.connectorId !== 'fabric');
    if (!others.length) continue;
    // A service address with no LAN IP or MAC (Nextcloud's public name, say) isn't a machine of
    // its own: the map couldn't tie the name to the VM it runs on. The VM is listed on its own.
    if (others.every((s) => !s.kind) && !macsOf(n.macs).length && !n.ips.some(isLan)) continue;
    const guest = others.find((s) => s.connectorId === 'proxmox' && (s.kind === 'qemu' || s.kind === 'lxc') && s.resourceId);
    const macs = macsOf(n.macs);
    const ips = n.ips.filter(isLan);
    const keys: string[] = [];
    if (guest) keys.push(`pve:${guest.instanceId}:${guest.resourceId}`);
    if (n.type === 'pve_node') {
      const pve = others.find((s) => s.connectorId === 'proxmox');
      keys.push(`pvenode:${pve?.instanceId ?? ''}:${n.label.toLowerCase()}`);
    }
    for (const m of macs) keys.push(`mac:${m}`);
    for (const s of others) if (s.connectorId === 'docker' && s.kind === 'docker_host' && s.instanceId) keys.push(`docker:${s.instanceId}`);
    if (!keys.length) keys.push(ips[0] ? `ip:${ips[0]}` : `name:${normHostname(n.label) || n.id}`);

    let kind: CoverageKind = 'client';
    let dependsWhy: string | null = null;
    if (n.type === 'pve_node') { kind = 'pve_node'; dependsWhy = 'Proxmox node'; }
    else {
      for (const [re, k, why] of DEPENDS_ROLES) {
        if (n.roles.some((r) => re.test(r))) { kind = k; dependsWhy = why; break; }
      }
    }
    if (!dependsWhy && ips.some((ip) => routeHosts.has(ip)) ) dependsWhy = 'A Fabric route reaches it';
    if (!dependsWhy && kind === 'client' && n.infra) kind = 'service_host';

    const evidence: CoverageEvidence[] = [];
    let what: string | null = null;
    const seen = new Set<string>();
    for (const s of others) {
      let text: string;
      switch (s.kind) {
        case 'qemu': text = `VM ${s.resourceId}`; break;
        case 'lxc': text = `LXC ${s.resourceId}`; break;
        case 'client': text = 'Network client'; break;
        case 'docker_host': text = 'Docker host'; break;
        case 'dhcp_lease': text = 'DHCP lease'; break;
        default: text = s.connectorId === 'proxmox' ? 'Proxmox node' : (n.roles.find((r) => DEPENDS_ROLES[4][0].test(r)) ?? 'Seen here');
      }
      const k = `${s.instanceId ?? s.connectorId}|${text}`;
      if (seen.has(k)) continue;
      seen.add(k);
      const nodeName = s.connectorId === 'proxmox' && (s.kind === 'qemu' || s.kind === 'lxc')
        ? n.details.find((d) => d.source === s.name)?.items.find((i) => i.label === 'Node')?.value
        : undefined;
      if (nodeName) text += ` on ${nodeName}`;
      if (!what && (s.kind === 'qemu' || s.kind === 'lxc')) what = text;
      evidence.push({ connectorId: s.connectorId, source: s.name, instanceId: s.instanceId, text });
    }
    if (!what) what = kind === 'pve_node' ? 'Proxmox hypervisor' : kind === 'docker_host' ? 'Docker host' : n.deviceType?.name ?? null;

    cands.push({
      node: n, keys, kind, dependsWhy, macs, ips, evidence, what,
      names: [n.label, ...n.details.flatMap((d) => d.items.filter((i) => /^(hostname|name)$/i.test(i.label)).map((i) => i.value))]
        .map((x) => normHostname(x)).filter(Boolean),
    });
  }

  // ── match agents ──
  const agents = input.agents.filter((a) => !a.deferring);
  const agentMacs = new Map(agents.map((a) => [a.id, new Set(macsOf(a.macs))]));
  const agentIps = new Map(agents.map((a) => [a.id, new Set([...a.ips, ...(a.localIp ? [a.localIp] : [])].filter(isLan))]));
  const match = new Map<Cand, { a: CoverageAgentIn; by: 'mac' | 'ip' | 'name' | 'enroll' }>();
  const used = new Set<string>();
  const assign = (c: Cand, a: CoverageAgentIn, by: 'mac' | 'ip' | 'name' | 'enroll') => { match.set(c, { a, by }); used.add(a.id); };

  // 1. MAC (an agent may match only one machine; the first, strongest wins).
  for (const c of cands) {
    const a = agents.find((x) => !used.has(x.id) && c.macs.some((m) => agentMacs.get(x.id)!.has(m)));
    if (a) assign(c, a, 'mac');
  }
  // 2. Enroll link: a pending agent made from this row has checked in.
  const prevByKey = new Map<string, CoveragePrev>();
  for (const p of input.prev) for (const k of [p.key, ...p.aliases]) if (!prevByKey.has(k)) prevByKey.set(k, p);
  const prevOf = (c: Cand) => c.keys.map((k) => prevByKey.get(k)).find(Boolean) ?? null;
  for (const c of cands) {
    if (match.has(c)) continue;
    const p = prevOf(c);
    const a = p?.enrollAgentId ? agents.find((x) => x.id === p.enrollAgentId && !used.has(x.id)) : undefined;
    if (a) assign(c, a, 'enroll');
  }
  // 3. LAN address.
  for (const c of cands) {
    if (match.has(c)) continue;
    const a = agents.find((x) => !used.has(x.id) && c.ips.some((ip) => agentIps.get(x.id)!.has(ip)));
    if (a) assign(c, a, 'ip');
  }
  // 4. One shared hostname, nothing contradicting it.
  for (const c of cands) {
    if (match.has(c)) continue;
    const hits = agents.filter((x) => !used.has(x.id) && [x.hostname, x.invHostname, x.name].some((h) => h && c.names.includes(normHostname(h))));
    if (hits.length !== 1) continue;
    const a = hits[0];
    const am = agentMacs.get(a.id)!;
    if (c.macs.length && am.size && !c.macs.some((m) => am.has(m))) continue;
    const others = cands.filter((o) => o !== c && !match.has(o) && [a.hostname, a.invHostname, a.name].some((h) => h && o.names.includes(normHostname(h))));
    if (others.length) continue;
    assign(c, a, 'name');
  }

  const fresh = (a: CoverageAgentIn) => {
    if (a.online) return true;
    const seen = a.lastSeenAt?.getTime() ?? 0;
    return now.getTime() - seen < (a.role === 'workstation' ? settings.workstationQuietDays * DAY : SERVER_FRESH_MS);
  };

  const out: CoverageRowOut[] = [];
  const keysDone = new Set<string>();

  for (const c of cands) {
    const n = c.node;
    const p = prevOf(c);
    const m = match.get(c);
    const decision = p?.decision as CoverageDecision | null ?? null;
    const laterActive = decision === 'later' && !!p?.until && p.until > now;
    const deviceType = n.deviceType?.name ?? null;
    const isExposed = exposed.has(n.id);
    // A covered machine goes by its agent's name, as on the Health page.
    const label = m ? m.a.name : n.label;
    const lowerNames = [label, ...c.names].map((x) => x.toLowerCase());
    const appliance = settings.applianceNames.find((a) => a && lowerNames.some((x) => x.includes(a.toLowerCase())));

    let state: CoverageState;
    let rule: string;
    let why: string;
    if (m) {
      const ok = fresh(m.a);
      state = ok ? 'managed' : 'agent_silent';
      rule = `agent:${m.by}`;
      const how = { mac: 'same MAC address', ip: 'same LAN address', name: 'same hostname', enroll: 'enrolled from here' }[m.by];
      why = ok ? `Agent ${m.a.name} reports from here (${how})` : `Agent ${m.a.name} stopped reporting (last seen ${m.a.lastSeenAt ? fmtDay(m.a.lastSeenAt) : 'never'})`;
    } else if (decision === 'needs_agent') {
      state = 'needs_agent'; rule = 'you'; why = 'You said it needs an agent';
    } else if (decision === 'not_needed') {
      state = 'not_needed'; rule = 'you'; why = "You said it doesn't need one";
    } else if (n.status === 'off' && (c.kind === 'vm' || c.kind === 'lxc')) {
      state = 'off'; rule = 'off'; why = `Stopped ${c.kind === 'vm' ? 'VM' : 'container'}`;
    } else if (n.deviceType?.source === 'You' && NEVER_TYPE.test(deviceType ?? '')) {
      state = 'not_needed'; rule = `type:${deviceType}`; why = `You set its type: ${deviceType}`;
    } else if (c.dependsWhy && appliance) {
      state = 'review'; rule = `appliance:${appliance}`; why = `${c.dependsWhy}, but looks like an appliance (${appliance}) that can't run the agent`;
    } else if (c.dependsWhy) {
      state = 'needs_agent'; rule = `depends:${c.kind}`; why = `${c.dependsWhy}: Cerebro depends on it`;
    } else if (appliance) {
      state = 'not_needed'; rule = `appliance:${appliance}`; why = `Likely appliance (${appliance})`;
    } else if (isExposed && COMPUTER_TYPE.test(deviceType ?? '') && !NEVER_TYPE.test(deviceType ?? '')) {
      state = 'needs_agent'; rule = 'exposed'; why = 'Reachable from the internet';
    } else if (deviceType && COMPUTER_TYPE.test(deviceType) && !NEVER_TYPE.test(deviceType) && !NEVER_NAME.test(n.label)) {
      // Before the private-MAC rule: a laptop on its private Wi-Fi address (macOS, iOS and
      // Windows do this by default) is still a laptop, and laptops are worth a look.
      state = 'review'; rule = `type:${deviceType}`; why = `Looks like a computer (${deviceType})`;
    } else if (n.macs.length && !c.macs.length) {
      state = 'not_needed'; rule = 'private-mac'; why = 'Private (randomized) MAC: likely a phone or tablet';
    } else if (isExposed) {
      state = 'review'; rule = 'exposed'; why = 'Reachable from the internet';
    } else {
      state = 'not_needed'; rule = `type:${deviceType ?? 'unknown'}`; why = deviceType ? `${deviceType}: doesn't run the agent` : 'Unknown device type';
    }
    if (laterActive && state !== 'managed') why += ` (snoozed until ${fmtDay(p!.until!)})`;

    const firstSeenAt = p?.firstSeenAt ?? now;
    const inGrace = state === 'needs_agent' && rule !== 'you' && firstSeenAt.getTime() > input.baselineAt.getTime() + 1000
      && now.getTime() - firstSeenAt.getTime() < settings.graceHours * HOUR;

    const osGuess = m?.a.os
      ?? (/apple|mac|darwin|imac|macbook/i.test(`${deviceType ?? ''} ${label}`) ? 'darwin'
        : /windows|win-|winserver|\bpc\b/i.test(`${deviceType ?? ''} ${label}`) ? 'windows' : 'linux');

    const allKeys = [...new Set([...(p ? [p.key, ...p.aliases] : []), ...c.keys])];
    const key = p?.key ?? c.keys[0];
    allKeys.forEach((k) => keysDone.add(k));
    out.push({
      key,
      aliases: allKeys.filter((k) => k !== key),
      label,
      kind: c.kind,
      state,
      rule,
      why,
      what: c.what,
      macs: c.macs,
      ips: c.ips,
      network: n.parent ? nodeById.get(n.parent)?.label ?? null : null,
      deviceType,
      evidence: c.evidence,
      exposed: isExposed,
      osGuess,
      nodeId: n.id,
      agentId: m?.a.id ?? null,
      matchedBy: m?.by ?? null,
      workstation: m?.a.role === 'workstation',
      firstSeenAt,
      lastSeenAt: now,
      stateSince: p && p.state === state ? p.stateSince : now,
      inGrace,
      seen: true,
      ...carry(p, now),
    });
  }

  // Agents with no machine on the map (a cloud VM, a laptop away from home).
  for (const a of agents) {
    if (used.has(a.id)) continue;
    const key = `agent:${a.id}`;
    const p = prevByKey.get(key) ?? null;
    keysDone.add(key);
    const ok = fresh(a);
    out.push({
      key,
      aliases: [],
      label: a.name,
      kind: 'agent',
      state: ok ? 'managed' : 'agent_silent',
      rule: 'agent:self',
      why: ok ? 'Agent reports, but no network source sees this machine (off-site or cloud)' : `Agent stopped reporting (last seen ${a.lastSeenAt ? fmtDay(a.lastSeenAt) : 'never'})`,
      what: a.os ? `${a.os === 'darwin' ? 'macOS' : a.os === 'windows' ? 'Windows' : 'Linux'} ${a.role}` : null,
      macs: macsOf(a.macs),
      ips: [...agentIps.get(a.id)!],
      network: null,
      deviceType: null,
      evidence: [{ connectorId: 'fabric', source: 'Cerebro agent', text: `Agent ${a.name}${a.agentVersion ? ` ${a.agentVersion}` : ''}` }],
      exposed: false,
      osGuess: a.os,
      nodeId: null,
      agentId: a.id,
      matchedBy: 'self',
      workstation: a.role === 'workstation',
      firstSeenAt: p?.firstSeenAt ?? now,
      lastSeenAt: ok ? now : a.lastSeenAt ?? p?.lastSeenAt ?? now,
      stateSince: p && p.state === (ok ? 'managed' : 'agent_silent') ? p.stateSince : now,
      inGrace: false,
      seen: true,
      ...carry(p, now),
    });
  }

  // Machines no source reports any more: keep the last state for a day, then "gone".
  for (const p of input.prev) {
    if (keysDone.has(p.key) || p.aliases.some((k) => keysDone.has(k))) continue;
    if (p.key.startsWith('agent:')) continue; // the agent was removed
    // A service-name row from before name-only addresses were skipped: drop it now.
    const old = (p.snapshot ?? {}) as Partial<CoverageRowOut>;
    if (p.key.startsWith('name:') && !p.decision && !old.ips?.length && !old.macs?.length) continue;
    const missing = now.getTime() - p.lastSeenAt.getTime() > MISSING_TO_GONE_MS;
    const snap = (p.snapshot ?? {}) as Partial<CoverageRowOut>;
    const state: CoverageState = missing ? 'gone' : (p.state as CoverageState);
    out.push({
      key: p.key,
      aliases: p.aliases,
      label: p.label,
      kind: p.kind as CoverageKind,
      state,
      rule: missing ? 'gone' : snap.rule ?? 'kept',
      why: missing ? `No source has seen it since ${fmtDay(p.lastSeenAt)}` : snap.why ?? 'Not in the latest map; keeping its last state',
      what: snap.what ?? null,
      macs: snap.macs ?? [],
      ips: snap.ips ?? [],
      network: snap.network ?? null,
      deviceType: snap.deviceType ?? null,
      evidence: snap.evidence ?? [],
      exposed: false,
      osGuess: snap.osGuess ?? null,
      nodeId: null,
      agentId: snap.agentId ?? null,
      matchedBy: snap.matchedBy ?? null,
      workstation: !!snap.workstation,
      firstSeenAt: p.firstSeenAt,
      lastSeenAt: p.lastSeenAt,
      stateSince: p.state === state ? p.stateSince : now,
      inGrace: false,
      seen: false,
      ...carry(p, now),
    });
  }
  return out;
}

function carry(p: CoveragePrev | null, now: Date) {
  // A "later" that has run out is dropped, so the machine comes back.
  const expired = p?.decision === 'later' && (!p.until || p.until <= now);
  return {
    decision: expired ? null : ((p?.decision as CoverageDecision | null) ?? null),
    decisionReason: expired ? null : ((p?.decisionReason as CoverageReason | null) ?? null),
    until: expired ? null : p?.until ?? null,
    note: p?.note ?? null,
    setBy: p?.setBy ?? null,
    setAt: p?.setAt ?? null,
    enrollAgentId: p?.enrollAgentId ?? null,
    enrollAt: p?.enrollAt ?? null,
  };
}

/** Counts per state and the "servers covered" figure. Grace-period and snoozed machines don't count against you. */
export function summarize(rows: Pick<CoverageRowOut, 'state' | 'inGrace' | 'decision' | 'until' | 'workstation'>[], now: Date) {
  const counts = { managed: 0, agent_silent: 0, needs_agent: 0, review: 0, not_needed: 0, off: 0, gone: 0 } as Record<CoverageState, number>;
  let managed = 0;
  let total = 0;
  for (const r of rows) {
    const snoozed = r.decision === 'later' && !!r.until && r.until > now;
    if (r.inGrace || (snoozed && r.state !== 'managed')) continue;
    counts[r.state]++;
    if (r.workstation) continue;
    if (r.state === 'managed') { managed++; total++; }
    if (r.state === 'agent_silent' || r.state === 'needs_agent') total++;
  }
  return { counts, covered: { managed, total } };
}
