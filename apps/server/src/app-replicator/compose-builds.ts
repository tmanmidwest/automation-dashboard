import { load } from 'js-yaml';

/**
 * `build:` sections in a pasted compose (an app with no Git repo). A pasted
 * compose has no source tree beside it, so a build only works when it needs no
 * files: an inline Dockerfile (`dockerfile_inline`) that doesn't COPY/ADD from the
 * build context — e.g. Cerebro's own "Patch the base image" recipe
 * (topology/image-fix.ts). Anything else needs the repo, or the image that's
 * already on the host (see stripSourceBuilds).
 */
export interface ComposeBuild {
  service: string;
  /** The service's `image:` (the tag the build produces), if it names one. */
  image: string | null;
  /** True when the build needs no files: it can run beside a pasted compose on any host. */
  selfContained: boolean;
  /** Why it isn't self-contained (for messages). */
  why?: string;
}

type Svc = { image?: unknown; build?: unknown; pull_policy?: unknown } | null;

function services(text: string): Record<string, Svc> {
  try {
    const doc = load(String(text ?? '').replace(/\r\n/g, '\n')) as { services?: Record<string, Svc> } | null;
    return doc && typeof doc.services === 'object' && doc.services ? doc.services : {};
  } catch {
    return {};
  }
}

/** Does this inline Dockerfile read files from the build context? (`COPY --from=` / `ADD <url>` don't.) */
function readsContext(dockerfile: string): boolean {
  return dockerfile.split('\n').some((raw) => {
    const l = raw.trim();
    const m = /^(COPY|ADD)\s+(.*)$/i.exec(l);
    if (!m) return false;
    const args = m[2].split(/\s+/);
    if (args.some((a) => /^--from=/i.test(a))) return false;
    if (m[1].toUpperCase() === 'ADD') {
      const srcs = args.filter((a) => !a.startsWith('--')).slice(0, -1);
      if (srcs.length && srcs.every((s) => /^(https?|git):\/\//i.test(s) || /^git@/.test(s))) return false;
    }
    return true;
  });
}

function judge(build: unknown): { selfContained: boolean; why?: string } {
  if (typeof build === 'string') return { selfContained: false, why: `builds from the folder "${build}"` };
  if (!build || typeof build !== 'object') return { selfContained: false, why: 'has a build: section Cerebro can\'t read' };
  const b = build as Record<string, unknown>;
  const inline = typeof b.dockerfile_inline === 'string' ? b.dockerfile_inline : '';
  if (!inline.trim()) return { selfContained: false, why: `builds from ${typeof b.dockerfile === 'string' ? `the Dockerfile "${b.dockerfile}"` : 'a Dockerfile in its source folder'}` };
  const ctx = b.context == null ? '.' : String(b.context).trim();
  if (!['.', './', ''].includes(ctx)) return { selfContained: false, why: `builds with the folder "${ctx}"` };
  if (b.additional_contexts != null) return { selfContained: false, why: 'uses additional build contexts' };
  if (b.secrets != null) return { selfContained: false, why: 'uses build secrets' };
  if (readsContext(inline)) return { selfContained: false, why: 'copies files from its source folder (COPY/ADD)' };
  return { selfContained: true };
}

/** Every service with a `build:` section, and whether a pasted compose can run it. */
export function composeBuilds(text: string): ComposeBuild[] {
  const out: ComposeBuild[] = [];
  for (const [service, svc] of Object.entries(services(text))) {
    if (!svc || svc.build == null || svc.build === '') continue;
    const image = typeof svc.image === 'string' && svc.image.trim() ? svc.image.trim() : null;
    out.push({ service, image, ...judge(svc.build) });
  }
  return out;
}

/**
 * Services that run an image only found locally: no `build:`, and a pull_policy of
 * `missing`/`never` (what stripSourceBuilds writes). `docker compose up --pull
 * always` would fail on them (the CLI flag overrides the service's policy), so the
 * deploy pulls the other services by name and ups with `--pull missing` instead.
 */
export function localImageServices(text: string): { local: string[]; pullable: string[] } {
  const local: string[] = [];
  const pullable: string[] = [];
  for (const [service, svc] of Object.entries(services(text))) {
    const hasBuild = !!svc && svc.build != null && svc.build !== '';
    const policy = String(svc?.pull_policy ?? '').trim().toLowerCase();
    if (hasBuild) continue; // compose builds it when it's missing; a failed pull of it is ignored
    if (['missing', 'never', 'if_not_present'].includes(policy)) local.push(service);
    else pullable.push(service);
  }
  return { local, pullable };
}

const indentOf = (l: string) => /^ */.exec(l)![0].length;
const isBlankOrComment = (l: string) => !l.trim() || /^\s*#/.test(l);

/**
 * Drop the `build:` section of the given services so they run the image already on
 * the host, and pin `pull_policy: missing` (never try a registry for a local build).
 * `addImage` names the image for a service whose compose had none (compose's own
 * default tag, checked on the host by the caller). Line-based, so comments and
 * layout elsewhere survive; the result is re-parsed to prove the edit took.
 */
export function stripSourceBuilds(text: string, targets: string[], addImage: Record<string, string> = {}): string {
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  const top = lines.findIndex((l) => /^services\s*:\s*(#.*)?$/.test(l));
  if (top < 0) throw new Error('No top-level services: block.');
  let end = lines.length;
  for (let i = top + 1; i < lines.length; i++) {
    if (!isBlankOrComment(lines[i]) && indentOf(lines[i]) === 0) { end = i; break; }
  }
  const svcIndent = (() => {
    for (let i = top + 1; i < end; i++) if (!isBlankOrComment(lines[i])) return indentOf(lines[i]);
    return 2;
  })();

  const want = new Set(targets);
  const out: string[] = [];
  out.push(...lines.slice(0, top + 1));
  let i = top + 1;
  while (i < end) {
    const l = lines[i];
    const m = new RegExp(`^ {${svcIndent}}(["']?)([^\\s"':#]+)\\1\\s*:\\s*(#.*)?$`).exec(l);
    if (!m || !want.has(m[2])) { out.push(l); i++; continue; }
    // One target service: lines up to the next service key (or end of services:).
    const name = m[2];
    let j = i + 1;
    while (j < end && (isBlankOrComment(lines[j]) || indentOf(lines[j]) > svcIndent)) j++;
    const body = lines.slice(i + 1, j);
    const first = body.find((b) => !isBlankOrComment(b));
    const keyIndent = first ? indentOf(first) : svcIndent + 2;
    const pad = ' '.repeat(keyIndent);
    const kept: string[] = [];
    let hadPolicy = false;
    let hadImage = false;
    for (let k = 0; k < body.length; k++) {
      const b = body[k];
      if (!isBlankOrComment(b) && indentOf(b) === keyIndent && /^\s*build\s*:/.test(b)) {
        // Skip the build key and everything nested under it.
        while (k + 1 < body.length && (!body[k + 1].trim() || indentOf(body[k + 1]) > keyIndent)) k++;
        continue;
      }
      if (!isBlankOrComment(b) && indentOf(b) === keyIndent && /^\s*pull_policy\s*:/.test(b)) {
        kept.push(`${pad}pull_policy: missing`);
        hadPolicy = true;
        continue;
      }
      if (!isBlankOrComment(b) && indentOf(b) === keyIndent && /^\s*image\s*:/.test(b)) hadImage = true;
      kept.push(b);
    }
    const head: string[] = [];
    if (!hadImage && addImage[name]) head.push(`${pad}image: ${addImage[name]}`);
    if (!hadPolicy) head.push(`${pad}pull_policy: missing`);
    out.push(l, ...head, ...kept);
    i = j;
  }
  out.push(...lines.slice(end));
  const result = out.join('\n');

  const parsed = services(result);
  for (const t of targets) {
    const s = parsed[t];
    if (!s || (s.build != null && s.build !== '') || typeof s.image !== 'string' || !s.image.trim()) {
      throw new Error(`Couldn't remove the build: section of "${t}" cleanly.`);
    }
  }
  return result;
}
