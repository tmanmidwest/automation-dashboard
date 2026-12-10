/**
 * Pure pieces of the Cerebro plumbing guarded update (docs/cerebro-plumbing.md):
 * the contract probe Cerebro runs against a socket proxy, the verdict it draws from
 * comparing the current proxy with a canary of the new image, and the canary's own
 * container spec. No I/O here, so it is unit-tested directly.
 */

import { CANARY_LABEL } from '../connectors/docker/cerebro-lifeline';

export type ProbeKind = 'read' | 'write';

export interface ProbeDef {
  id: string;
  label: string;
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  body?: unknown;
  kind: ProbeKind;
  timeoutMs?: number;
}

/** A container id that cannot exist: a write probe that reaches the daemon gets 404, a blocked one 403. */
export const PROBE_MISSING_ID = 'cerebro-contract-probe-does-not-exist';

/**
 * Every call the Docker connector depends on, as the proxy sees it. Reads must
 * return 2xx. Writes target a container that doesn't exist, so they are harmless:
 * a 404 means the proxy let the call through to the daemon (allowed), a 403 means
 * the proxy refused it.
 */
export function contractProbes(nowSec = Math.floor(Date.now() / 1000)): ProbeDef[] {
  const id = PROBE_MISSING_ID;
  return [
    { id: 'ping', label: 'Ping (/_ping)', method: 'GET', path: '/_ping', kind: 'read' },
    { id: 'version', label: 'Engine version (/version)', method: 'GET', path: '/version', kind: 'read' },
    { id: 'info', label: 'Host info (/info)', method: 'GET', path: '/info', kind: 'read' },
    { id: 'containers', label: 'List containers', method: 'GET', path: '/containers/json?all=1&limit=1', kind: 'read' },
    { id: 'images', label: 'List images', method: 'GET', path: '/images/json', kind: 'read' },
    { id: 'volumes', label: 'List volumes', method: 'GET', path: '/volumes', kind: 'read' },
    { id: 'networks', label: 'List networks', method: 'GET', path: '/networks', kind: 'read' },
    { id: 'system_df', label: 'Disk usage (/system/df)', method: 'GET', path: '/system/df', kind: 'read', timeoutMs: 45_000 },
    // A closed time window, so the event stream ends at once instead of following.
    { id: 'events', label: 'Live events (/events)', method: 'GET', path: `/events?since=${nowSec - 2}&until=${nowSec - 1}`, kind: 'read' },
    { id: 'container_start', label: 'Container actions (start/stop/recreate)', method: 'POST', path: `/containers/${id}/start`, kind: 'write' },
    // The proxy gates the shell on /exec/* (EXEC=1); creating an exec under /containers/* passes on CONTAINERS alone.
    { id: 'exec', label: 'Shell console (exec)', method: 'POST', path: `/exec/${id}/start`, body: { Detach: false, Tty: true }, kind: 'write' },
    { id: 'container_remove', label: 'Remove containers', method: 'DELETE', path: `/containers/${id}?force=1`, kind: 'write' },
  ];
}

export interface ProbeResult {
  id: string;
  label: string;
  status: number;
  ok: boolean;
}

/** Did the proxy let this call through? */
export function probePassed(def: Pick<ProbeDef, 'kind'>, status: number): boolean {
  if (status >= 200 && status < 300) return true;
  return def.kind === 'write' && status === 404;
}

export function allReadsPass(results: ProbeResult[], defs: ProbeDef[] = contractProbes()): boolean {
  const reads = new Set(defs.filter((d) => d.kind === 'read').map((d) => d.id));
  return results.filter((r) => reads.has(r.id)).every((r) => r.ok) && results.some((r) => reads.has(r.id));
}

/** Calls that work through the current proxy but not through the candidate. */
export function regressions(before: ProbeResult[], after: ProbeResult[]): ProbeResult[] {
  const a = new Map(after.map((r) => [r.id, r]));
  return before.filter((b) => b.ok && a.get(b.id)?.ok !== true).map((b) => a.get(b.id) ?? { ...b, ok: false, status: 0 });
}

/** Calls the candidate allows that the current proxy refuses: its permissions got wider. */
export function widened(before: ProbeResult[], after: ProbeResult[]): ProbeResult[] {
  const b = new Map(before.map((r) => [r.id, r]));
  return after.filter((r) => r.ok && b.get(r.id) && !b.get(r.id)!.ok);
}

/** KEY=VALUE env list → keys. */
export function envKeys(env: unknown): Set<string> {
  const out = new Set<string>();
  if (!Array.isArray(env)) return out;
  for (const e of env) if (typeof e === 'string' && e.includes('=')) out.add(e.slice(0, e.indexOf('=')));
  return out;
}

/**
 * Flags the operator set on the proxy that the old image declared but the new one
 * no longer does: the proxy may silently ignore them now (a renamed or removed
 * section flag). Only flags that look like proxy switches (UPPER_CASE) are judged.
 */
export function droppedFlags(containerEnv: unknown, oldImageEnv: unknown, newImageEnv: unknown): string[] {
  const set = envKeys(containerEnv);
  const oldK = envKeys(oldImageEnv);
  const newK = envKeys(newImageEnv);
  return [...set].filter((k) => /^[A-Z][A-Z0-9_]*$/.test(k) && oldK.has(k) && !newK.has(k)).sort();
}

/** Major component of a version label ("v0.3.0" → 0, "1.2" → 1), or null. */
export function majorOf(v: string | null | undefined): number | null {
  const m = /^v?(\d+)(?:\.(\d+))?/.exec((v ?? '').trim());
  if (!m) return null;
  // 0.x releases treat the minor as breaking, as semver allows.
  return Number(m[1]) === 0 && m[2] != null ? Number(`0.${m[2]}`) : Number(m[1]);
}

export const VERSION_LABEL = 'org.opencontainers.image.version';

export type Verdict = 'safe' | 'review' | 'blocked';

export interface VerdictInput {
  canaryStarted: boolean;
  canaryError?: string;
  before: ProbeResult[];
  canary: ProbeResult[];
  droppedFlags: string[];
  oldVersion?: string | null;
  newVersion?: string | null;
}

export interface VerdictResult {
  verdict: Verdict;
  reasons: string[];
}

/**
 * Safe = the new image passed every call the current proxy passes, with no sign of
 * a breaking change. Review = it passed, but something changed that a person should
 * look at. Blocked = it failed a call Cerebro needs, or never came up.
 */
export function judge(i: VerdictInput): VerdictResult {
  if (!i.canaryStarted) return { verdict: 'blocked', reasons: [`The new image did not start as a test proxy: ${i.canaryError ?? 'unknown error'}.`] };
  const lost = regressions(i.before, i.canary);
  if (lost.length) {
    return {
      verdict: 'blocked',
      reasons: lost.map((r) => `${r.label} works through the current proxy but fails through the new image (HTTP ${r.status || 'no answer'}).`),
    };
  }
  const reasons: string[] = [];
  for (const r of widened(i.before, i.canary)) reasons.push(`${r.label} is refused by the current proxy but allowed by the new image: its default permissions changed.`);
  if (i.droppedFlags.length) reasons.push(`The new image no longer declares ${i.droppedFlags.join(', ')}, which this proxy sets. It may ignore them now.`);
  const a = majorOf(i.oldVersion);
  const b = majorOf(i.newVersion);
  if (a != null && b != null && b > a) reasons.push(`Major version change ${i.oldVersion} → ${i.newVersion}. Read its release notes before updating.`);
  return reasons.length ? { verdict: 'review', reasons } : { verdict: 'safe', reasons: ['Every call Cerebro needs works through the new image.'] };
}

/** The connector endpoint with its port swapped for the canary's. */
export function canaryEndpoint(endpoint: string, port: number): string {
  const m = /^(tcp|https?):\/\/(\[[^\]]+\]|[^/:]+)(?::\d+)?(.*)$/i.exec(endpoint.trim());
  if (!m) throw new Error('This connector has no network endpoint to run a test proxy beside.');
  return `${m[1]}://${m[2]}:${port}${m[3] ?? ''}`;
}

export interface RawProxyInspect {
  Id?: string;
  Name?: string;
  Config?: Record<string, unknown>;
  HostConfig?: Record<string, unknown>;
}

/** The container port the connector's endpoint port is published from, e.g. "2375/tcp". */
export function publishedFrom(hostConfig: Record<string, unknown> | undefined, endpointPort: string): { key: string; hostIp: string } | null {
  const pb = (hostConfig?.PortBindings ?? {}) as Record<string, { HostIp?: string; HostPort?: string }[] | null>;
  for (const [key, binds] of Object.entries(pb)) {
    const hit = (binds ?? []).find((b) => b.HostPort === endpointPort);
    if (hit) return { key, hostIp: hit.HostIp ?? '' };
  }
  return null;
}

/**
 * The canary: the new image with the proxy's own operator settings (env, socket
 * mount, privileges), published on the canary port only, on the default bridge,
 * never restarted (so a reboot can't leave a second root-equivalent port open),
 * and without compose labels (so `docker compose` never adopts or removes it).
 */
export function canarySpec(opts: {
  inspect: RawProxyInspect;
  /** userConfig(inspect.Config, oldImageConfig): only what the operator set. */
  operatorConfig: Record<string, unknown>;
  image: string;
  endpointPort: string;
  canaryPort: number;
  now?: Date;
}): { body: Record<string, unknown>; error?: undefined } | { body?: undefined; error: string } {
  const hc = { ...(opts.inspect.HostConfig ?? {}) };
  const mode = typeof hc.NetworkMode === 'string' ? hc.NetworkMode : '';
  if (mode === 'host' || mode.startsWith('container:')) {
    return { error: `The proxy uses network mode "${mode}", so a second copy can't listen beside it.` };
  }
  const pub = publishedFrom(hc, opts.endpointPort);
  if (!pub) return { error: `The proxy doesn't publish port ${opts.endpointPort}, the port this connector uses.` };
  const name = String(opts.inspect.Name ?? '').replace(/^\//, '');
  const cfg: Record<string, unknown> = { ...opts.operatorConfig };
  delete cfg.Hostname;
  delete cfg.Domainname;
  const body: Record<string, unknown> = {
    ...cfg,
    Image: opts.image,
    Labels: { [CANARY_LABEL]: name, 'io.cerebro.canary-started': (opts.now ?? new Date()).toISOString() },
    ExposedPorts: { [pub.key]: {} },
    HostConfig: {
      Binds: hc.Binds,
      Mounts: hc.Mounts,
      Privileged: hc.Privileged,
      CapAdd: hc.CapAdd,
      CapDrop: hc.CapDrop,
      SecurityOpt: hc.SecurityOpt,
      ReadonlyRootfs: hc.ReadonlyRootfs,
      Tmpfs: hc.Tmpfs,
      GroupAdd: hc.GroupAdd,
      PortBindings: { [pub.key]: [{ HostIp: pub.hostIp, HostPort: String(opts.canaryPort) }] },
      RestartPolicy: { Name: 'no' },
      NetworkMode: 'bridge',
    },
  };
  return { body };
}

/** Name of the canary for a proxy. */
export function canaryName(proxyName: string): string {
  return `${proxyName}-cerebro-canary`;
}

/** The rollback tag that keeps the previous image from being pruned. */
export function rollbackTag(imageRef: string, imageId: string): { repo: string; tag: string } {
  const base = imageRef.replace(/@.*$/, '').replace(/:[^/:]+$/, '').split('/').pop() || 'image';
  return { repo: `cerebro-rollback/${base}`, tag: imageId.replace(/^sha256:/, '').slice(0, 12) || 'previous' };
}

/** "sha256:abcdef…" → "abcdef12". */
export function shortDigest(d: string | null | undefined): string | null {
  if (!d) return null;
  const at = d.indexOf('@');
  const s = at >= 0 ? d.slice(at + 1) : d;
  return s.replace(/^sha256:/, '').slice(0, 12) || null;
}

/** One host whose socket proxy has a newer image in its registry. */
export interface PendingProxyUpdate {
  instanceId: string;
  host: string;
  image: string;
  proxyName: string;
  local: string | null | undefined;
  remote: string;
}

/**
 * Which pending proxy updates are new since the last notice, and what to remember next.
 * `notified` maps instanceId → the newer digest the person was already told about.
 * Hosts that were checked and no longer have an update are forgotten (so a later image
 * notifies again); hosts that could not be checked keep their entry.
 */
export function freshProxyUpdates(
  pending: PendingProxyUpdate[],
  notified: Record<string, string>,
  checked: Set<string>,
): { fresh: PendingProxyUpdate[]; remember: Record<string, string> } {
  const remember: Record<string, string> = {};
  for (const [id, digest] of Object.entries(notified)) if (!checked.has(id)) remember[id] = digest;
  for (const p of pending) remember[p.instanceId] = p.remote;
  return { fresh: pending.filter((p) => notified[p.instanceId] !== p.remote), remember };
}

/** One notice for every host with a new proxy image, instead of one per host per hour. */
export function proxyUpdateNotice(fresh: PendingProxyUpdate[]): {
  title: string;
  body: string;
  dedupeKey: string;
  facts: { label: string; value: string }[];
  chips: string[];
} {
  const hosts = [...fresh].sort((a, b) => a.host.localeCompare(b.host));
  const images = [...new Set(hosts.map((p) => p.image))];
  const title = hosts.length === 1
    ? `New socket proxy image for ${hosts[0].host}`
    : `New socket proxy image for ${hosts.length} hosts`;
  const lines = hosts.map((p) => `• ${p.host}: ${p.proxyName} ${shortDigest(p.local) ?? 'unknown'} → ${shortDigest(p.remote) ?? 'new'}`);
  const body =
    `${images.join(', ')} has a newer image than the proxy Cerebro reaches ${hosts.length === 1 ? 'this host' : 'these hosts'} through:\n\n` +
    `${lines.join('\n')}\n\n` +
    'Open Docker Fleet → Cerebro plumbing to check it with a test proxy and update it safely. ' +
    'You will not be told about this image again; a later image sends one new notice.';
  const dedupeKey = `plumbing-update:${[...new Set(hosts.map((p) => p.remote))].sort().join(',')}`;
  const locals = [...new Set(hosts.map((p) => shortDigest(p.local) ?? 'unknown'))];
  const remotes = [...new Set(hosts.map((p) => shortDigest(p.remote) ?? 'new'))];
  const facts = [
    { label: 'Image', value: images.join(', ') },
    { label: 'Digest', value: `${locals.length === 1 ? locals[0] : `${locals.length} versions`} → ${remotes.join(', ')}` },
    { label: 'Risk', value: 'Low: checked with a test proxy first, rolled back on any failed check' },
  ];
  return { title, body, dedupeKey, facts, chips: hosts.map((p) => p.host) };
}
