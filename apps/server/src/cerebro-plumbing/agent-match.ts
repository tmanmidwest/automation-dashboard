/**
 * Which Cerebro health agent runs on the same machine as a Docker host's socket
 * proxy. Proxy rescue (docs/cerebro-plumbing.md) sends its command to that agent,
 * which acts on its own local Docker socket — so the match has to be right.
 *
 * A match needs either an IP the connector endpoint points at that the agent
 * reports as its own, or the same short hostname. Several equally good matches
 * are ambiguous and match nothing; the person picks the agent instead.
 */

export interface MatchAgent {
  id: string;
  name: string;
  hostname: string | null;
  localIp: string | null;
  /** From the agent's health inventory. */
  ips?: string[] | null;
  invHostname?: string | null;
  status: string;
  online: boolean;
  /** "endpoint" (the per-machine health agent) or "waypoint" (a Fabric network gateway). */
  mode?: string;
}

export type MatchKind = 'ip' | 'hostname' | 'chosen';

export interface MatchResult {
  agent: MatchAgent | null;
  match: MatchKind | null;
  /** Agents that matched equally well when nothing could be picked. */
  ambiguous: MatchAgent[];
}

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/** Host part of a connector endpoint like http://192.168.44.21:2375. */
export function endpointHost(endpoint: string): string | null {
  try {
    const u = new URL(endpoint.replace(/^tcp:/i, 'http:'));
    return u.hostname.replace(/^\[|\]$/g, '') || null;
  } catch {
    return null;
  }
}

export function shortHost(h: string | null | undefined): string {
  return (h ?? '').trim().toLowerCase().replace(/\.$/, '').split('.')[0];
}

function isLoopback(h: string): boolean {
  return h === 'localhost' || h.startsWith('127.') || h === '::1';
}

function agentIps(a: MatchAgent): Set<string> {
  const out = new Set<string>();
  for (const raw of [a.localIp, ...(a.ips ?? [])]) {
    if (typeof raw !== 'string') continue;
    const ip = raw.replace(/\/\d+$/, '').trim();
    if (ip && !isLoopback(ip)) out.add(ip);
  }
  return out;
}

/**
 * @param host        the connector endpoint's host (IP or name)
 * @param resolved    what that host resolves to (IPv4s), when it is a name
 * @param chosenId    an agent the person picked for this host, if any
 */
export function matchAgent(host: string | null, resolved: string[], agents: MatchAgent[], chosenId?: string | null): MatchResult {
  const usable = agents.filter((a) => a.status !== 'revoked' && a.status !== 'deleting');
  if (chosenId) {
    const chosen = usable.find((a) => a.id === chosenId);
    if (chosen) return { agent: chosen, match: 'chosen', ambiguous: [] };
  }
  if (!host || isLoopback(host)) return { agent: null, match: null, ambiguous: [] };

  const ips = new Set([...(IPV4.test(host) ? [host] : []), ...resolved].filter((ip) => !isLoopback(ip)));
  const byIp = usable.filter((a) => [...agentIps(a)].some((ip) => ips.has(ip)));
  const pick = (list: MatchAgent[], kind: MatchKind): MatchResult | null => {
    if (list.length === 1) return { agent: list[0], match: kind, ambiguous: [] };
    if (list.length > 1) {
      // A Waypoint and a health agent on the same machine: prefer the health agent.
      const endpoints = list.filter((a) => a.mode !== 'waypoint');
      if (endpoints.length === 1) return { agent: endpoints[0], match: kind, ambiguous: [] };
      // Otherwise prefer the one that is online when only one is.
      const online = list.filter((a) => a.online);
      if (online.length === 1) return { agent: online[0], match: kind, ambiguous: [] };
      return { agent: null, match: null, ambiguous: list };
    }
    return null;
  };
  const ipHit = pick(byIp, 'ip');
  if (ipHit) return ipHit;

  if (!IPV4.test(host)) {
    const want = shortHost(host);
    const byName = usable.filter((a) => want && (shortHost(a.hostname) === want || shortHost(a.invHostname) === want || shortHost(a.name) === want));
    const nameHit = pick(byName, 'hostname');
    if (nameHit) return nameHit;
  }
  return { agent: null, match: null, ambiguous: [] };
}
