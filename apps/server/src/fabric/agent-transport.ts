import type { IncomingHttpHeaders } from 'http';
import type { PostureFinding } from '@cerebro/shared';

/**
 * Is an agent's connection to Cerebro encrypted? (docs/fabric-remote-access.md#encrypted-connection)
 *
 * Pure. Cerebro listens on plain HTTP; TLS normally ends at a tunnel or reverse proxy
 * in front of it (Cloudflare tunnel, NPM, Traefik…), which tells us the scheme the
 * agent used via `CF-Visitor` / `X-Forwarded-Proto`. A connection with neither header
 * came straight to Cerebro's port, so it's plaintext unless the socket itself is TLS.
 *
 * The agent (0.14+) also reports the scheme of its own CEREBRO_URL. Either signal
 * saying "http" makes the connection count as unencrypted.
 */

export interface DetectedTransport {
  secure: boolean;
  via: string;
  peer: string;
}

const first = (v: string | string[] | undefined): string => (Array.isArray(v) ? v[0] ?? '' : v ?? '').split(',')[0].trim().toLowerCase();

const isLoopback = (ip: string) => ip === '127.0.0.1' || ip === '::1' || ip.startsWith('127.');

export function detectTransport(input: { encrypted?: boolean; headers: IncomingHttpHeaders; remoteAddress?: string | null }): DetectedTransport {
  const peer = (input.remoteAddress ?? '').replace(/^::ffff:/, '');
  if (input.encrypted) return { secure: true, via: 'direct TLS', peer };

  let cfScheme = '';
  const cfv = first(input.headers['cf-visitor']);
  if (cfv) {
    try {
      cfScheme = String((JSON.parse(cfv) as { scheme?: unknown }).scheme ?? '').toLowerCase();
    } catch {
      /* malformed header: ignore */
    }
  }
  const xfp = first(input.headers['x-forwarded-proto']);
  const scheme = cfScheme || xfp;
  const name = input.headers['cf-ray'] || cfScheme ? 'Cloudflare' : 'proxy';
  if (scheme === 'https' || scheme === 'wss') return { secure: true, via: `${name} (HTTPS)`, peer };
  if (scheme === 'http' || scheme === 'ws') return { secure: false, via: `${name} (HTTP)`, peer };
  if (isLoopback(peer)) return { secure: true, via: 'this machine', peer };
  return { secure: false, via: 'direct HTTP', peer };
}

/** Fold in the agent's own report of its CEREBRO_URL scheme. */
export function combineTransport(d: DetectedTransport | null | undefined, urlScheme: string | null | undefined): { secure: boolean | null; via: string | null } {
  if (!d && !urlScheme) return { secure: null, via: null };
  if (urlScheme === 'http' && d?.via !== 'this machine') return { secure: false, via: d ? `${d.via}; agent URL is http://` : 'agent URL is http://' };
  return { secure: d ? d.secure : urlScheme === 'https' ? true : null, via: d?.via ?? null };
}

/** The stored Agent columns as the API shape. */
export function agentConnection(a: {
  transportSecure?: boolean | null;
  transportVia?: string | null;
  transportPeer?: string | null;
  urlScheme?: string | null;
  transportAt?: Date | null;
}): { secure: boolean | null; via: string | null; peer: string | null; urlScheme: string | null; at: string | null } {
  return {
    secure: a.transportSecure ?? null,
    via: a.transportVia ?? null,
    peer: a.transportPeer ?? null,
    urlScheme: a.urlScheme ?? null,
    at: a.transportAt?.toISOString() ?? null,
  };
}

export interface TransportFindingRow {
  id: string;
  name: string;
  transportSecure: boolean | null;
  transportVia: string | null;
  transportPeer: string | null;
  urlScheme: string | null;
}

/**
 * Posture finding for agents whose last connection to Cerebro was plaintext. High, so it
 * also lands on Act Now: the agent's credential and every tunnelled byte cross the network
 * unencrypted, and anyone on that path could impersonate Cerebro to it.
 */
export function transportFindings(rows: TransportFindingRow[]): PostureFinding[] {
  const bad = rows.filter((r) => r.transportSecure === false);
  if (!bad.length) return [];
  const n = bad.length;
  return [
    {
      id: 'agent-unencrypted',
      severity: 'high',
      category: 'encryption',
      title: `${n} Cerebro ${n === 1 ? 'agent connects' : 'agents connect'} without encryption`,
      why: 'These agents reach Cerebro over plain http/ws. Their credential, health data and every Fabric session through them cross the network in the clear, and anything on that path could pose as Cerebro.',
      fix: 'On each machine, set CEREBRO_URL in /etc/cerebro-agent/config.env (Windows: C:\\ProgramData\\CerebroAgent\\config.env) to the https:// address of Cerebro and restart the agent. Then stop Cerebro answering plain HTTP on the LAN (bind port 3000 to localhost or firewall it to the tunnel host).',
      affected: bad.map((r) => ({
        label: r.name,
        note: [r.transportVia, r.transportPeer ? `from ${r.transportPeer}` : null, r.urlScheme === 'http' ? 'CEREBRO_URL is http://' : null].filter(Boolean).join(' · '),
        url: `/health/${encodeURIComponent(r.id)}`,
      })),
      hosts: bad.map((r) => r.name),
      source: 'Fabric',
    },
  ];
}
