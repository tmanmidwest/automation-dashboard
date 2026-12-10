import type { PostureFinding, TopoNode } from '@cerebro/shared';

/**
 * Health → Coverage rows as Posture findings and map badges (docs/health-coverage.md#posture-act-now-and-the-map).
 * Pure: topology.service.ts reads the stored rows and hands them over.
 *
 * - "no-agent-exposed" (high): internet-facing machines that should have an agent. High
 *   puts it on Act Now.
 * - "no-agent" (medium): the other machines that should have one.
 * - "agent-silent" (medium): an agent was installed but stopped reporting.
 *
 * Rows still in their first-day grace, or that you asked to be reminded about later, are left out.
 */

export interface CoverageFindingRow {
  key: string;
  label: string;
  state: string;
  decision: string | null;
  until: Date | null;
  snapshot: unknown;
}

interface Snap {
  why?: string;
  exposed?: boolean;
  inGrace?: boolean;
  nodeId?: string | null;
}

export type NodeCoverage = NonNullable<TopoNode['coverage']>;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const coverageLink = (key: string) => `/health?tab=coverage&m=${encodeURIComponent(key)}`;

export function coverageFindings(rows: CoverageFindingRow[], nodeIds: Set<string>, now: Date = new Date()): { findings: PostureFinding[]; nodes: Map<string, NodeCoverage> } {
  const live = rows.filter((r) => {
    const s = (r.snapshot ?? {}) as Snap;
    if (r.state !== 'needs_agent' && r.state !== 'agent_silent') return false;
    if (s.inGrace) return false;
    if (r.decision === 'later' && r.until && r.until > now) return false;
    return true;
  });

  const nodes = new Map<string, NodeCoverage>();
  const item = (r: CoverageFindingRow) => {
    const s = (r.snapshot ?? {}) as Snap;
    const nodeId = s.nodeId && nodeIds.has(s.nodeId) ? s.nodeId : undefined;
    if (nodeId) nodes.set(nodeId, { state: r.state as NodeCoverage['state'], key: r.key, exposed: !!s.exposed });
    return { label: r.label, nodeId, note: s.why || undefined, exposed: !!s.exposed || undefined, url: nodeId ? undefined : coverageLink(r.key) };
  };

  const exposed = live.filter((r) => r.state === 'needs_agent' && (r.snapshot as Snap | null)?.exposed);
  const quiet = live.filter((r) => r.state === 'needs_agent' && !(r.snapshot as Snap | null)?.exposed);
  const silent = live.filter((r) => r.state === 'agent_silent');
  const out: PostureFinding[] = [];

  if (exposed.length)
    out.push({
      id: 'no-agent-exposed',
      severity: 'high',
      category: 'exposure',
      title: `${plural(exposed.length, 'internet-facing machine has', 'internet-facing machines have')} no Cerebro agent`,
      why: 'Something on the internet can reach these, but Cerebro can\'t see their OS updates, known-exploited CVEs, disk or health. A hole here would go unnoticed.',
      fix: 'Open Health → Coverage and press Enroll to get the install command. If an agent can\'t run on it (an appliance, say), mark it "Doesn\'t need one" there.',
      affected: exposed.map(item),
      hosts: exposed.map((r) => r.label),
      source: 'Health coverage',
    });
  if (quiet.length)
    out.push({
      id: 'no-agent',
      severity: 'medium',
      category: 'hygiene',
      title: `${plural(quiet.length, 'machine', 'machines')} Cerebro depends on ${quiet.length === 1 ? 'has' : 'have'} no agent`,
      why: 'Without the agent, Cerebro can\'t see these machines\' OS updates, CVEs, disk or memory, so problems show up only when something breaks.',
      fix: 'Open Health → Coverage and press Enroll to get the install command, or mark the machine "Doesn\'t need one" there.',
      affected: quiet.map(item),
      hosts: quiet.map((r) => r.label),
      source: 'Health coverage',
    });
  if (silent.length)
    out.push({
      id: 'agent-silent',
      severity: 'medium',
      category: 'hygiene',
      title: `${plural(silent.length, 'agent has', 'agents have')} stopped reporting`,
      why: 'The agent was installed but has gone quiet, so updates, CVEs and health on these machines are out of date.',
      fix: 'Check the machine is on, then restart the agent service (cerebro-agent). If the machine is retired, remove the agent in Fabric.',
      affected: silent.map(item),
      hosts: silent.map((r) => r.label),
      source: 'Health coverage',
    });
  return { findings: out, nodes };
}
