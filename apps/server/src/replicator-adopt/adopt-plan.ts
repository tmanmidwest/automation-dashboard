import type { ExtraEnvEntry, ReplicatorFixedPort, ReplicatorVariable } from '@cerebro/shared';
import { looksSecret } from '../app-replicator/portainer-compose';

/**
 * Pure helpers behind adopt in place (docs/portainer-import.md, step 2), kept
 * apart from the service so they can be tested without Docker or Portainer.
 */

/** Compose's project-name rules: lowercase, alphanumerics, dash and underscore. */
export function projectName(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
}

/**
 * Portainer's own folder for a stack, from the host paths its containers bind:
 * `/var/lib/docker/volumes/portainer_data/_data/compose/12/data` → `…/compose/12`.
 * Only the folder of this stack id counts. Null when nothing binds into it.
 */
export function portainerFolderOf(bindPaths: string[], stackId: number): string | null {
  const re = new RegExp(`^(.*/compose/${stackId})(?:/|$)`);
  for (const p of bindPaths) {
    const m = re.exec(p);
    if (m) return m[1];
  }
  return null;
}

/** Host paths that are plumbing, not app data (the Docker socket, time zone, /proc…). */
const PLUMBING = /^\/(var\/run\/docker\.sock|run\/docker\.sock|etc\/localtime|etc\/timezone|etc\/hosts|etc\/resolv\.conf|proc|sys|dev|run\/udev|lib\/modules)(\/|$)/;
export function isPlumbingBind(path: string): boolean {
  return PLUMBING.test(path);
}

/** Swap a folder prefix in a path (`/a/b` + `/a` → `/c` = `/c/b`); other paths unchanged. */
export function movePath(path: string, from: string, to: string): string {
  if (path === from) return to;
  return path.startsWith(`${from}/`) ? `${to}${path.slice(from.length)}` : path;
}

/** Replace every mention of a folder (as a whole path prefix) in compose text. */
export function moveInCompose(text: string, from: string, to: string): string {
  const esc = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(`${esc}(?=$|[/:"'\\s,\\]])`, 'gm'), to);
}

export interface AdoptDeployValues {
  values: Record<string, string>;
  secrets: Record<string, string>;
  ports: Record<string, number>;
  extraEnv: ExtraEnvEntry[];
  /** Required variables with no value from Portainer and no default. */
  missing: string[];
  /** Host ports the deployment would publish (host-network ports left out). */
  hostPorts: number[];
}

/**
 * Split a Portainer stack's env into what DeploymentService.deploy takes, so the
 * adopted deployment runs with exactly the values it ran with in Portainer — host
 * ports included, so routes and bookmarks keep working.
 */
export function deployValuesFrom(
  env: { name: string; value: string }[],
  variables: ReplicatorVariable[],
  fixedPorts: ReplicatorFixedPort[],
): AdoptDeployValues {
  const byName = new Map(variables.map((v) => [v.name, v]));
  const given = new Map<string, string>();
  for (const e of env) {
    const name = String(e?.name ?? '').trim();
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) given.set(name, e?.value == null ? '' : String(e.value));
  }
  const out: AdoptDeployValues = { values: {}, secrets: {}, ports: {}, extraEnv: [], missing: [], hostPorts: [] };
  for (const [name, value] of given) {
    const v = byName.get(name);
    if (!v) { out.extraEnv.push({ name, value, secret: looksSecret(name) }); continue; }
    if (v.role === 'image_tag' || v.role === 'container_name') continue;
    if (v.role === 'host_port') {
      const n = Number(value);
      if (Number.isInteger(n) && n > 0 && n < 65536) out.ports[name] = n;
      continue;
    }
    if (v.secret) out.secrets[name] = value; else out.values[name] = value;
  }
  for (const v of variables) {
    if (!v.required || v.role === 'host_port' || v.role === 'image_tag' || v.role === 'container_name') continue;
    const has = v.secret ? out.secrets[v.name] : out.values[v.name];
    if ((has == null || has === '') && v.default == null) out.missing.push(v.name);
  }
  const ports = new Set<number>();
  for (const v of variables.filter((x) => x.role === 'host_port')) {
    const p = out.ports[v.name] ?? Number(v.default ?? v.containerPort);
    if (Number.isInteger(p) && p > 0) ports.add(p);
  }
  // Host-network ports don't show up as published ports, so they can't be told
  // apart from someone else's listener; Compose reports those itself.
  for (const f of fixedPorts.filter((x) => x.mode !== 'host_network')) {
    const end = f.hostPortEnd ?? f.hostPort;
    for (let p = f.hostPort; p <= end && p - f.hostPort < 1000; p++) ports.add(p);
  }
  out.hostPorts = [...ports].sort((a, b) => a - b);
  return out;
}
