import type { PortainerComposeChange } from '@cerebro/shared';

/**
 * Text rewrites that make a Portainer stack's compose behave the same under App
 * Replicator (docs/portainer-import.md). Line-based on purpose, like
 * compose-port-remap.ts: the operator's comments, ordering and `${VAR}`s stay
 * exactly as they wrote them in Portainer's editor.
 */

/** Track which top-level service each line belongs to (null outside `services:`). */
function serviceOfLines(lines: string[]): (string | null)[] {
  const out: (string | null)[] = [];
  let inServices = false;
  let serviceIndent = -1;
  let current: string | null = null;
  for (const line of lines) {
    const blank = !line.trim() || /^\s*#/.test(line);
    if (blank) { out.push(inServices ? current : null); continue; }
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      inServices = /^services\s*:\s*(#.*)?$/.test(line);
      serviceIndent = -1;
      current = null;
      out.push(null);
      continue;
    }
    if (inServices) {
      if (serviceIndent < 0) serviceIndent = indent;
      if (indent === serviceIndent) {
        const m = /^\s*["']?([A-Za-z0-9._-]+)["']?\s*:\s*(#.*)?$/.exec(line);
        current = m ? m[1] : current;
      }
    }
    out.push(inServices ? current : null);
  }
  return out;
}

/**
 * Portainer writes a stack's env to `stack.env` beside the compose, and composes
 * load it with `env_file: stack.env`. App Replicator writes the deployment's
 * values to `.env` in the same place, so point those references there. Each
 * service keeps getting the file only if it asked for it.
 */
export function rewriteStackEnvFile(text: string): { text: string; changes: PortainerComposeChange[] } {
  const lines = text.split('\n');
  const services = serviceOfLines(lines);
  const changes: PortainerComposeChange[] = [];
  const re = /^(\s*(?:-\s*|env_file\s*:\s*|path\s*:\s*))(["']?)(?:\.\/)?stack\.env\2(\s*(?:#.*)?)$/;
  for (let i = 0; i < lines.length; i++) {
    const m = re.exec(lines[i]);
    if (!m || !services[i]) continue;
    // A bare "- stack.env" list item only counts under an env_file key.
    if (!/env_file|path/.test(m[1]) && !isUnderKey(lines, i, 'env_file')) continue;
    lines[i] = `${m[1]}${m[2]}.env${m[2]}${m[3]}`;
    changes.push({ kind: 'env-file', service: services[i], from: 'stack.env', to: '.env' });
  }
  return { text: lines.join('\n'), changes };
}

/** True when line `i` is an item in a list that belongs to `key:` (walks up to the parent key). */
function isUnderKey(lines: string[], i: number, key: string): boolean {
  const indent = lines[i].length - lines[i].trimStart().length;
  for (let j = i - 1; j >= 0; j--) {
    const l = lines[j];
    if (!l.trim() || /^\s*#/.test(l)) continue;
    const ind = l.length - l.trimStart().length;
    if (ind < indent || (ind === indent && !/^\s*-/.test(l))) return new RegExp(`^\\s*${key}\\s*:`).test(l);
  }
  return false;
}

/** Looks up the host path a running container uses for `target` in `service`. */
export type BindResolver = (service: string | null, target: string) => string | undefined;

/** Portainer's own per-stack folder, e.g. /data/compose/12/… or …/portainer_data/_data/compose/12/… */
export function insidePortainerFolder(path: string): boolean {
  return /\/compose\/\d+(\/|$)/.test(path);
}

/**
 * Relative bind mounts (`./config:/config`) resolve against the compose file's
 * folder. Under Portainer that is Portainer's own stack folder; under App
 * Replicator it would be `<stacksDir>/<stack>/`, so the app would start on an
 * empty folder. Rewrite each one to the absolute host path the running container
 * actually uses. Ones that can't be resolved (stack not on a known host, container
 * gone) are left alone and reported.
 */
export function rewriteRelativeBinds(text: string, resolve: BindResolver): {
  text: string; changes: PortainerComposeChange[]; unresolved: { service: string | null; from: string }[];
} {
  const lines = text.split('\n');
  const services = serviceOfLines(lines);
  const changes: PortainerComposeChange[] = [];
  const unresolved: { service: string | null; from: string }[] = [];
  // Short syntax: - ./src:/target[:ro]
  const short = /^(\s*-\s*)(["']?)(\.{1,2}(?:\/[^:"'#\s]*)?):([^:"'#\s]+)((?::[A-Za-z,]+)?)\2(\s*(?:#.*)?)$/;
  // Long syntax: source: ./src (target on a sibling line)
  const long = /^(\s*(?:-\s*)?source\s*:\s*)(["']?)(\.{1,2}(?:\/[^"'#\s]*)?)\2(\s*(?:#.*)?)$/;

  for (let i = 0; i < lines.length; i++) {
    const svc = services[i];
    if (!svc) continue;
    let m = short.exec(lines[i]);
    if (m && isUnderKey(lines, i, 'volumes')) {
      const [, pre, q, src, target, mode, tail] = m;
      const abs = resolve(svc, target);
      if (!abs) { unresolved.push({ service: svc, from: `${src}:${target}` }); continue; }
      lines[i] = `${pre}${q}${abs}:${target}${mode}${q}${tail}`;
      changes.push({ kind: 'relative-bind', service: svc, from: `${src}:${target}`, to: `${abs}:${target}`, note: insidePortainerFolder(abs) ? PORTAINER_FOLDER_NOTE : undefined });
      continue;
    }
    m = long.exec(lines[i]);
    if (m) {
      const target = siblingTarget(lines, i);
      const [, pre, q, src, tail] = m;
      const abs = target ? resolve(svc, target) : undefined;
      if (!abs || !target) { unresolved.push({ service: svc, from: target ? `${src}:${target}` : src }); continue; }
      lines[i] = `${pre}${q}${abs}${q}${tail}`;
      changes.push({ kind: 'relative-bind', service: svc, from: `${src}:${target}`, to: `${abs}:${target}`, note: insidePortainerFolder(abs) ? PORTAINER_FOLDER_NOTE : undefined });
    }
  }
  return { text: lines.join('\n'), changes, unresolved };
}

export const PORTAINER_FOLDER_NOTE =
  "This data lives inside Portainer's own stack folder. Deleting the stack in Portainer deletes it, so copy it somewhere else before you ever remove the stack there.";

/** The `target:` of the long-syntax mount `source:` on line i belongs to. */
function siblingTarget(lines: string[], i: number): string | undefined {
  const keyIndent = (l: string) => l.replace(/^(\s*)-\s*/, '$1  ').length - l.replace(/^(\s*)-\s*/, '$1  ').trimStart().length;
  const indent = keyIndent(lines[i]);
  const re = /^\s*(?:-\s*)?target\s*:\s*["']?([^"'#\s]+)/;
  for (const dir of [1, -1]) {
    for (let j = i + dir; j >= 0 && j < lines.length && Math.abs(j - i) <= 8; j += dir) {
      const l = lines[j];
      if (!l.trim()) continue;
      const ind = keyIndent(l);
      if (ind < indent) break;
      // A new list item at our level starts another mount.
      if (dir === 1 && /^\s*-/.test(l) && ind === indent) break;
      const m = re.exec(l);
      if (m && ind === indent) return m[1];
      if (dir === -1 && /^\s*-/.test(l)) break;
    }
  }
  return undefined;
}

const SECRET_NAME = /(secret|passw|(^|_)pass(_|$)|passphrase|pwd|token|api[_-]?key|apikey|private[_-]?key|credential|_key$|^key$|auth)/i;

/** Name-based guess for whether an env value is a secret (the reviewer can flip it). */
export function looksSecret(name: string): boolean {
  return SECRET_NAME.test(name);
}

/** The compose runs Portainer itself (server or agent) — never offered for import. */
export function isPortainerItself(compose: string): boolean {
  return /^\s*image\s*:\s*["']?(?:docker\.io\/)?portainer\/(?:portainer(?:-ce|-ee)?|agent)\b/m.test(compose);
}

/** The compose builds an image (`build:`), which a pasted-compose app can't do. */
export function hasBuild(compose: string): boolean {
  return /^\s+build\s*:/m.test(compose);
}

/** The compose has relative bind mounts (short or long syntax). */
export function hasRelativeBinds(compose: string): boolean {
  return /^\s*-\s*["']?\.{1,2}(\/[^:]*)?:/m.test(compose) || /^\s*(?:-\s*)?source\s*:\s*["']?\.{1,2}(\/|["'\s]|$)/m.test(compose);
}
