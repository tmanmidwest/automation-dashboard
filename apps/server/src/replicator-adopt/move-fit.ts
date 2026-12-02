import { load } from 'js-yaml';
import { platformLabel, platformRuns, type ManifestImage } from '../stack-backup/image-platform';

/**
 * Will a stack still work on the host it moves to? Pure helpers behind the move
 * checks in replicator-adopt (docs/portainer-import.md, "Moving to a different
 * kind of host"): images for the new CPU, images built on the old host,
 * database files across CPU types, and room on the new host.
 */

export type Platform = { os?: string; architecture?: string; variant?: string };
export interface FitCheck { status: 'ok' | 'warn' | 'fail'; detail: string }

/** Services whose compose has a `build:` section, so the new host can build them itself. */
export function servicesWithBuild(compose: string | null | undefined): Set<string> {
  const out = new Set<string>();
  if (!compose?.trim()) return out;
  try {
    const doc = load(compose) as { services?: Record<string, { build?: unknown } | null> } | null;
    for (const [name, svc] of Object.entries(doc?.services ?? {})) {
      if (svc && svc.build != null && svc.build !== '') out.add(name);
    }
  } catch { /* unparseable compose: nothing is known to build */ }
  return out;
}

/**
 * Per image: can the new host get it? An image built on the old host (no registry
 * digest) can't be pulled anywhere else unless compose builds it. Across CPU
 * types, a registry image needs a build for the new host's platform.
 * `platformsFor` returns the platforms a tag is published for (null = couldn't ask).
 */
export async function checkImages(
  images: ManifestImage[],
  opts: {
    buildable: Set<string>;
    src: { name: string; platform: { architecture: string; variant?: string } | null };
    dest: { name: string; platform: { architecture: string; variant?: string } | null };
    platformsFor: (ref: string) => Promise<Platform[] | null>;
  },
): Promise<{ local: FitCheck; arch: FitCheck | null }> {
  const { buildable, src, dest } = opts;
  const builds = (img: ManifestImage) => img.services.length > 0 && img.services.every((s) => buildable.has(s));
  const svc = (img: ManifestImage) => (img.services.length ? ` (${img.services.join(', ')})` : '');

  // Built on the old host: inspected, but pulled from nowhere (no registry digest).
  // An image that couldn't be inspected at all is treated as a registry image.
  const isLocal = (i: ManifestImage) => !i.repoDigests?.length && !!i.architecture;
  const local = images.filter(isLocal);
  const stuck: ManifestImage[] = [];
  const shadowed: ManifestImage[] = [];
  await Promise.all(local.filter((i) => !builds(i)).map(async (img) => {
    // The same name may exist in a registry (a local build tagged like upstream).
    const avail = await opts.platformsFor(img.ref).catch(() => null);
    if (avail && avail.length && (!dest.platform || avail.some((p) => platformRuns(p, dest.platform!)))) shadowed.push(img);
    else stuck.push(img);
  }));
  const they = (n: number, one: string, many: string) => (n > 1 ? many : one);
  let localCheck: FitCheck;
  if (stuck.length) {
    localCheck = { status: 'fail', detail: `${stuck.map((i) => `${i.ref}${svc(i)}`).join('; ')} ${they(stuck.length, 'was', 'were')} built on ${src.name} and ${they(stuck.length, "isn't", "aren't")} in any registry, so ${dest.name} can't pull ${they(stuck.length, 'it', 'them')}. Push ${they(stuck.length, 'it', 'them')} to a registry, or add a build: section to the app's compose so ${dest.name} builds ${they(stuck.length, 'it', 'them')}.` };
  } else if (shadowed.length) {
    localCheck = { status: 'warn', detail: `${shadowed.map((i) => `${i.ref}${svc(i)}`).join('; ')} ${they(shadowed.length, 'was', 'were')} built on ${src.name}. A registry has an image of the same name, so ${dest.name} would pull that one instead of the local build. Fine if they're the same app; otherwise add a build: section to the app's compose.` };
  } else if (local.length) {
    localCheck = { status: 'ok', detail: `${local.map((i) => i.ref).join(', ')} ${they(local.length, 'is', 'are')} built on ${src.name}; the compose builds ${they(local.length, 'it', 'them')} again on ${dest.name}.` };
  } else localCheck = { status: 'ok', detail: 'Every image comes from a registry.' };

  // CPU type.
  const sp = src.platform, dp = dest.platform;
  if (!sp || !dp) return { local: localCheck, arch: null };
  if (sp.architecture === dp.architecture && (sp.variant ?? '') === (dp.variant ?? '')) return { local: localCheck, arch: null };
  const missing: string[] = [];
  const unknown: string[] = [];
  const rebuilt: string[] = [];
  await Promise.all(images.filter((i) => !isLocal(i)).map(async (img) => {
    const avail = await opts.platformsFor(img.ref).catch(() => null);
    if (avail === null) { unknown.push(img.ref); return; }
    const real = avail.filter((p) => p.architecture && p.architecture !== 'unknown');
    // A single-platform image may not list one; then judge by what runs now.
    const fits = real.length ? real.some((p) => platformRuns(p, dp)) : platformRuns(img, dp);
    if (fits) return;
    if (builds(img)) rebuilt.push(img.ref);
    else missing.push(`${img.ref}${svc(img)}${real.length ? ` (published for ${real.map(platformLabel).join(', ')})` : ''}`);
  }));
  const label = `${src.name} is ${platformLabel(sp)}, ${dest.name} is ${platformLabel(dp)}.`;
  let arch: FitCheck;
  if (missing.length) arch = { status: 'fail', detail: `${label} No ${platformLabel(dp)} build of ${missing.join('; ')}. The stack wouldn't start there.` };
  else if (unknown.length) arch = { status: 'warn', detail: `${label} Couldn't ask the registry about ${unknown.join(', ')}; if ${unknown.length > 1 ? "they have" : "it has"} no ${platformLabel(dp)} build the deploy fails and rolls back.` };
  else arch = { status: 'ok', detail: `${label} Every image has a ${platformLabel(dp)} build${rebuilt.length ? ` (${rebuilt.join(', ')} built there from the compose)` : ''}.` };
  return { local: localCheck, arch };
}

const PG = /(^|[/:])(postgres|postgresql|postgis|timescaledb[\w-]*|pgvector|supabase\/postgres|bitnami\/postgresql|ankane\/pgvector)([:@]|$)/i;

/** Postgres keeps its files in a CPU-specific layout; across CPU types, warn (it often works, but isn't promised). */
export function databaseCheck(
  containers: { name: string; image?: string; service?: string }[],
  crossArch: boolean,
): FitCheck | null {
  if (!crossArch) return null;
  const pg = containers.filter((c) => c.image && PG.test(c.image.toLowerCase()));
  if (!pg.length) return null;
  return {
    status: 'warn',
    detail: `${pg.map((c) => c.service || c.name).join(', ')} ${pg.length > 1 ? 'run' : 'runs'} Postgres, whose data files are copied as they are. Between 64-bit Intel/AMD and ARM that usually works, but Postgres doesn't promise it. Safer: add a pg_dump hook to the stack's backup (Stack Backup), or move a copy first and check it.`,
  };
}

const GB = 1024 ** 3;
const size = (b: number) => (b >= GB ? `${(b / GB).toFixed(1)} GB` : `${Math.max(1, Math.round(b / 1024 ** 2))} MB`);

/**
 * Room on the new host. `need` is what the move writes per filesystem (volumes into
 * Docker's data folder, folders into the stacks folder); `avail` is free space there.
 * Memory: what the stack uses now against what the new host has free.
 */
export function roomCheck(input: {
  dest: string;
  disk: { label: string; need: number | null; avail: number | null }[];
  memUsed: number | null;
  memAvailable: number | null;
}): { disk: FitCheck | null; memory: FitCheck | null } {
  const short: string[] = [];
  const tight: string[] = [];
  const fine: string[] = [];
  for (const d of input.disk) {
    if (d.need == null || d.avail == null || d.need <= 0) continue;
    const msg = `${d.label}: needs ${size(d.need)}, ${size(d.avail)} free`;
    if (d.need > d.avail) short.push(msg);
    else if (d.need > d.avail * 0.8) tight.push(msg);
    else fine.push(msg);
  }
  const disk: FitCheck | null = short.length
    ? { status: 'fail', detail: `Not enough disk on ${input.dest}. ${short.join('; ')}.` }
    : tight.length
      ? { status: 'warn', detail: `${input.dest} would be nearly full afterwards. ${[...tight, ...fine].join('; ')}.` }
      : fine.length ? { status: 'ok', detail: fine.join('; ') } : null;

  let memory: FitCheck | null = null;
  if (input.memUsed != null && input.memAvailable != null && input.memUsed > 0) {
    const msg = `The stack uses about ${size(input.memUsed)} now; ${input.dest} has ${size(input.memAvailable)} free`;
    memory = input.memUsed > input.memAvailable
      ? { status: 'warn', detail: `${msg}. It may be killed for lack of memory there, or squeeze what already runs.` }
      : input.memUsed > input.memAvailable * 0.7
        ? { status: 'warn', detail: `${msg}. That leaves little headroom.` }
        : { status: 'ok', detail: `${msg}.` };
  }
  return { disk, memory };
}
