import type {
  ConnectorResource,
  ImageFix,
  ImageFixContainer,
  ImageFixLayer,
  ImageFixPlan,
  ImageFixVuln,
  TopologyGraph,
} from '@cerebro/shared';
import type { BuildInput } from './topology.builder';
import type { ImageScanResult, ImageVuln } from './image-scan.service';
import type { KevEntry } from '../vuln-intel/kev.service';
import { IMAGE_FIX_CANDIDATE_LABEL, type ImageFixCheck } from '@cerebro/shared';
import { judge, tagsUrl, type CandidateStore } from './fix-candidates';

/**
 * Fix cards (docs/act-now.md#fix-cards): one per container image with serious CVEs,
 * grouping every container that runs it. Each card says where the problems live (base
 * system, the app's libraries, or the product itself), whether a newer image is published
 * for the tag, how risky taking it is, and what to check. Pure, so it is tested against
 * fixture data. Built from what Cerebro already has: no outside lookups.
 */

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const SEV_ORDER: Record<string, number> = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3, UNKNOWN: 4 };

/** Images whose major versions change the on-disk data format (a major upgrade is a migration). */
const DATA_IMAGES = new Set([
  'postgres', 'postgis', 'timescaledb', 'mysql', 'mariadb', 'mongo', 'mongodb', 'redis', 'valkey', 'elasticsearch', 'opensearch',
  'influxdb', 'couchdb', 'cassandra', 'clickhouse-server', 'clickhouse', 'neo4j', 'rabbitmq', 'etcd', 'minio',
]);
/** Image name → names its own packages go by, for "the problem is in the product itself". */
const PRODUCT_PKGS: Record<string, string[]> = {
  postgres: ['postgresql', 'postgres', 'libpq'], mysql: ['mysql'], mariadb: ['mariadb'], mongo: ['mongodb', 'mongo'],
  nginx: ['nginx'], httpd: ['apache2', 'httpd'], node: ['node', 'nodejs'], python: ['python'], php: ['php'],
  redis: ['redis'], wordpress: ['wordpress'], traefik: ['traefik', 'github.com/traefik/traefik'], grafana: ['grafana', 'github.com/grafana/grafana'],
};
/** Tags that follow the newest release, whatever its major version. */
const FLOATING = new Set(['latest', 'stable', 'main', 'master', 'release', 'edge', 'nightly', 'develop', 'dev', 'beta']);

const LANG_NAME: Record<string, string> = {
  npm: 'Node.js packages', 'node-pkg': 'Node.js packages', yarn: 'Node.js packages', pnpm: 'Node.js packages',
  gobinary: 'Go binary', gomod: 'Go modules', jar: 'Java libraries', pom: 'Java libraries', gradle: 'Java libraries',
  'python-pkg': 'Python packages', pip: 'Python packages', pipenv: 'Python packages', poetry: 'Python packages',
  gemspec: 'Ruby gems', bundler: 'Ruby gems', composer: 'PHP packages', 'composer-vendor': 'PHP packages',
  rustbinary: 'Rust binary', cargo: 'Rust crates', nuget: '.NET packages', 'dotnet-core': '.NET packages', 'dotnet-deps': '.NET packages',
};

const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

/** "Alpine 3.20" from family "alpine", name "3.20.3". */
export function osLabel(os?: { family: string; name: string }): string | undefined {
  if (!os?.family) return undefined;
  const v = os.name.split('.').slice(0, 2).join('.');
  return `${cap(os.family)}${v ? ` ${v}` : ''}`;
}

/** Split what a container says it runs into repo and tag. */
export function parseRunning(image: string, repoDigest: string): { repo: string; tag: string | null; tagMoved: boolean; pinned: boolean } {
  const fromDigest = repoDigest.split('@')[0];
  if (!image || /^sha256:[0-9a-f]+$/i.test(image)) return { repo: tidyRepo(fromDigest), tag: null, tagMoved: true, pinned: false };
  if (image.includes('@')) return { repo: tidyRepo(image.split('@')[0].replace(/:[^/:]+$/, '')), tag: null, tagMoved: false, pinned: true };
  const slash = image.lastIndexOf('/');
  const colon = image.lastIndexOf(':');
  if (colon > slash) return { repo: tidyRepo(image.slice(0, colon)), tag: image.slice(colon + 1), tagMoved: false, pinned: false };
  return { repo: tidyRepo(image), tag: 'latest', tagMoved: false, pinned: false };
}

function tidyRepo(repo: string): string {
  return repo.replace(/^(docker\.io|registry-1\.docker\.io|index\.docker\.io)\//, '').replace(/^library\//, '');
}

/** Last path part, e.g. "ghcr.io/foo/signal-cli-rest-api" → "signal-cli-rest-api". */
export function productName(repo: string): string {
  return repo.slice(repo.lastIndexOf('/') + 1).toLowerCase();
}

function layerOf(v: ImageVuln, product: string, os?: string): { layer: ImageFixLayer; layerName: string } {
  const pkg = v.pkg.toLowerCase();
  const names = PRODUCT_PKGS[product] ?? [product];
  if (names.some((n) => pkg === n || pkg.startsWith(`${n}-`) || pkg.startsWith(`${n}1`) || pkg.startsWith(`${n}@`) || pkg === `${n}d`))
    return { layer: 'product', layerName: cap(product) };
  if (v.cls === 'lang') return { layer: 'app', layerName: LANG_NAME[v.type ?? ''] ?? (v.type ? `${v.type} packages` : 'App libraries') };
  if (v.cls === 'os') return { layer: 'base', layerName: os ?? (v.type ? cap(v.type) : 'Base system') };
  // Scans from before Cerebro kept the class: OS package types are the distro names.
  if (v.type && !LANG_NAME[v.type]) return { layer: 'base', layerName: os ?? cap(v.type) };
  return { layer: 'base', layerName: os ?? 'Base system' };
}

export interface ImageFixInput {
  input: Pick<BuildInput, 'docker'>;
  graph: Pick<TopologyGraph, 'nodes' | 'edges'>;
  scans: Record<string, ImageScanResult>;
  kev: Map<string, Pick<KevEntry, 'vulnerabilityName' | 'knownRansomwareCampaignUse'>> | null;
  /** Phase 2: what scanning newer images found (candidate-scan.service.ts). */
  candidates?: CandidateStore | null;
  /** Card keys with a check running now. */
  checking?: Set<string>;
}

export function buildImageFixes({ input, graph, scans, kev, candidates, checking }: ImageFixInput): ImageFix[] {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  // Same reach rule as the image CVE findings in posture.ts: a port forward or tunnel name lands on it.
  const fromInternet = new Set(graph.edges.filter((e) => e.source === 'internet' && (e.type === 'forwards' || e.type === 'resolves')).map((e) => e.target));
  for (const e of graph.edges) if (e.type === 'forwards' && fromInternet.has(e.source) && byId.get(e.source)?.type === 'dns_name') fromInternet.add(e.target);
  const isKev = (id: string) => !!kev?.has(id.toUpperCase());

  type Group = { repo: string; tag: string | null; pinned: boolean; containers: ImageFixContainer[]; scans: Map<string, ImageScanResult> };
  const groups = new Map<string, Group>();
  for (const d of input.docker)
    for (const c of d.containers) {
      if (c.status !== 'running' && c.details?.state !== 'running') continue;
      const digest = str(c.details?.repo_digest);
      const scan = digest ? scans[digest] : undefined;
      if (!digest || !scan || scan.error) continue;
      const p = parseRunning(str(c.details?.image) ?? '', digest);
      const key = `image:${p.repo}:${p.tag ?? (p.pinned ? 'pinned' : 'untagged')}`;
      const g: Group = groups.get(key) ?? { repo: p.repo, tag: p.tag, pinned: p.pinned, containers: [], scans: new Map() };
      const nodeId = `ctr:${d.inst.id}:${c.id.slice(0, 12)}`;
      const update = updateState(c);
      g.containers.push({
        name: c.name || c.id.slice(0, 12),
        containerId: c.id,
        instanceId: d.inst.id,
        host: d.inst.name,
        ...(byId.has(nodeId) ? { nodeId } : {}),
        exposed: fromInternet.has(nodeId),
        ...(str(c.details?.stack) ? { stack: str(c.details?.stack)! } : {}),
        digest,
        updateAvailable: update,
        tagMoved: p.tagMoved,
        updatable: !p.pinned && (update === true || p.tagMoved),
      });
      g.scans.set(digest, scan);
      groups.set(key, g);
    }

  const out: ImageFix[] = [];
  for (const [key, g] of groups) {
    const product = productName(g.repo);
    const scanList = [...g.scans.values()];
    const first = scanList[0];
    const os = osLabel(first.os);
    const vulns = new Map<string, ImageFixVuln>();
    const kevIds = new Set<string>();
    for (const s of scanList) {
      for (const id of s.ids) if (isKev(id)) kevIds.add(id.toUpperCase());
      for (const v of s.vulns) {
        const k = isKev(v.id);
        if (!k && v.severity !== 'CRITICAL' && v.severity !== 'HIGH') continue;
        const vk = `${v.id}|${v.pkg}`;
        if (vulns.has(vk)) continue;
        const entry = k ? kev!.get(v.id.toUpperCase()) : undefined;
        vulns.set(vk, {
          id: v.id, pkg: v.pkg, installed: v.installed, ...(v.fixed ? { fixed: v.fixed } : {}), severity: v.severity,
          ...layerOf(v, product, os),
          ...(v.status ? { status: v.status } : {}),
          ...(k ? { kev: true } : {}),
          ...(entry?.vulnerabilityName ? { kevName: entry.vulnerabilityName } : {}),
          ...(entry?.knownRansomwareCampaignUse === 'Known' ? { ransomware: true } : {}),
        });
      }
    }
    const list = [...vulns.values()].sort((a, b) => Number(!!b.kev) - Number(!!a.kev) || SEV_ORDER[a.severity] - SEV_ORDER[b.severity] || Number(!a.fixed) - Number(!b.fixed) || a.id.localeCompare(b.id) || a.pkg.localeCompare(b.pkg));
    if (!list.length && !kevIds.size) continue;
    const detailed = new Set(list.filter((v) => v.kev).map((v) => v.id.toUpperCase()));
    const kevWithoutDetail = [...kevIds].filter((id) => !detailed.has(id)).sort();
    const containers = g.containers.sort((a, b) => Number(b.exposed) - Number(a.exposed) || a.host.localeCompare(b.host) || a.name.localeCompare(b.name));
    const counts = {
      kev: kevIds.size,
      critical: new Set(list.filter((v) => v.severity === 'CRITICAL').map((v) => v.id)).size,
      high: new Set(list.filter((v) => v.severity === 'HIGH').map((v) => v.id)).size,
      fixable: new Set(list.filter((v) => v.fixed).map((v) => v.id)).size,
      base: list.filter((v) => v.layer === 'base').length,
      app: list.filter((v) => v.layer === 'app').length,
      product: list.filter((v) => v.layer === 'product').length,
    };
    const running = [...g.scans.keys()].sort();
    const currentIds = new Set(scanList.flatMap((s) => s.ids.map((x) => x.toUpperCase())));
    const check = judge({ stored: candidates?.byKey[key], scans: candidates?.scans ?? {}, running, vulns: list, kevWithoutDetail, currentIds, isKev, running_now: checking?.has(key) });
    const tu = tagsUrl(g.repo);
    const fix: Omit<ImageFix, 'plan'> = {
      key,
      image: g.tag ? `${g.repo}:${g.tag}` : g.repo,
      repo: g.repo,
      tag: g.tag,
      ...(os ? { os } : {}),
      ...(first.os?.eosl ? { osEnded: true } : {}),
      ...(first.appVersion ? { appVersion: first.appVersion } : {}),
      ...(first.source ? { sourceUrl: first.source } : {}),
      dataImage: DATA_IMAGES.has(product),
      containers,
      hosts: [...new Set(containers.map((c) => c.host))].sort(),
      exposed: containers.some((c) => c.exposed),
      vulns: list,
      kevWithoutDetail,
      counts,
      check,
      ...(tu ? { tagsUrl: tu } : {}),
      scannedAt: scanList.map((s) => s.scannedAt).sort()[0],
    };
    out.push({ ...fix, plan: planFor(fix, g.pinned) });
  }
  return out.sort((a, b) => b.counts.kev - a.counts.kev || Number(b.exposed) - Number(a.exposed) || b.counts.critical - a.counts.critical || a.image.localeCompare(b.image));
}

function updateState(c: ConnectorResource): boolean | null {
  if (c.tags?.updates === 'available') return true;
  // The connector only tags "available"; a resolved "up to date" shows as an image-update check with no tag.
  const u = c.details?.update_available;
  if (u === false || u === 'no') return false;
  if (u === true || u === 'yes') return true;
  return null;
}

/** The suggested fix, its risk and what to check, refined by what scanning newer images found. */
export function planFor(f: Omit<ImageFix, 'plan'>, pinned = false): ImageFixPlan {
  return applyCheck(basePlan(f, pinned), f, f.check);
}

type BasePlan = Omit<ImageFixPlan, 'oneClick' | 'targetTag'>;

/** Phase 1's plan, from the scan and the update check alone. */
function basePlan(f: Omit<ImageFix, 'plan'>, pinned = false): BasePlan {
  const serious = f.vulns;
  const urgent = serious.filter((v) => v.kev || v.severity === 'CRITICAL');
  const focus = urgent.length ? urgent : serious;
  const fixable = focus.filter((v) => v.fixed);
  const tagMoved = f.containers.some((c) => c.tagMoved);
  // No tag because Docker only shows the old image id: we don't know what it was started with.
  const tagUnknown = !f.tag && tagMoved;
  const floating = !tagUnknown && (!f.tag || FLOATING.has(f.tag.toLowerCase()));
  const anyUpdate = f.containers.some((c) => c.updateAvailable === true || c.tagMoved);
  const allNewest = f.containers.length > 0 && f.containers.every((c) => c.updateAvailable === false);
  const n = f.containers.length;
  const what = plural(n, 'container');
  const updatable = f.containers.filter((c) => c.updatable).length;
  const major = f.tag ? /^v?(\d+)/.exec(f.tag)?.[1] : undefined;
  const product = cap(productName(f.repo));

  const checks: string[] = [];
  const exposedNote = 'It is reachable from the internet. Until it is fixed, limit who can reach it (an access list in Nginx Proxy Manager, or a firewall rule).';
  const dataNote = `Back up the stack first. ${major ? `Stay on ${product} ${major}: ` : ''}moving to a new major version of a database needs a dump and restore, not just a new image.`;
  const pinNote = `Pin a version tag (for example ${f.repo}:<version>) so an update can't jump a major version without you choosing it.`;
  const layerNote = () => {
    const app = serious.filter((v) => v.layer === 'app');
    const prod = serious.filter((v) => v.layer === 'product');
    if (app.length) {
      const kinds = [...new Set(app.map((v) => v.layerName))].join(', ');
      checks.push(`${plural(new Set(app.map((v) => v.id)).size, 'problem is', 'problems are')} in libraries bundled into the image (${kinds}). Only a newer image that ships newer copies fixes ${app.length === 1 ? 'it' : 'those'}; updating the base system won't.`);
    }
    if (prod.length) {
      const fixedIn = [...new Set(prod.map((v) => v.fixed).filter(Boolean))];
      checks.push(`${plural(new Set(prod.map((v) => v.id)).size, 'problem is', 'problems are')} in ${product} itself${fixedIn.length ? `, fixed in ${fixedIn.slice(0, 3).join(', ')}` : ''}. Read the release notes before changing versions.`);
    }
  };
  const endNotes = () => {
    if (f.osEnded) checks.push(`The base system (${f.os ?? 'its OS'}) no longer gets security fixes. Only a newer tag built on a supported base fixes this.`);
    const wont = serious.filter((v) => v.status === 'will_not_fix' || v.status === 'fix_deferred');
    if (wont.length) checks.push(`The distro won't fix ${[...new Set(wont.map((v) => v.pkg))].slice(0, 3).join(', ')} in this release (${wont[0].id}${wont.length > 1 ? ` and ${wont.length - 1} more` : ''}).`);
    if (f.kevWithoutDetail.length) checks.push(`Package detail for ${f.kevWithoutDetail.slice(0, 3).join(', ')}${f.kevWithoutDetail.length > 3 ? ` and ${f.kevWithoutDetail.length - 3} more` : ''} arrives with the next scan.`);
  };

  // Nothing published fixes the serious ones.
  if (!fixable.length) {
    if (f.exposed) checks.push(exposedNote);
    layerNote();
    endNotes();
    checks.push('Cerebro rescans every night and this card changes when a fixed version is published.');
    return {
      action: 'wait',
      risk: 'low',
      riskWhy: 'Nothing to apply yet.',
      summary: `No published package version fixes ${focus.length === 1 ? 'this' : 'these'} yet, so there is nothing to update to. ${f.exposed ? 'Reduce who can reach it until a fix ships.' : 'Keep it where it is and check back.'}`,
      checks,
    };
  }

  if (pinned) {
    checks.push('It is pinned to an image digest, so it never changes on its own. Change the compose file to a newer tag or digest to update it.');
    if (f.dataImage) checks.push(dataNote);
    if (f.exposed) checks.push(exposedNote);
    layerNote();
    endNotes();
    return {
      action: 'investigate',
      risk: 'unknown',
      riskWhy: 'Pinned by digest: Cerebro can\'t tell what a newer one would be.',
      summary: `${plural(fixable.length, 'fix is', 'fixes are')} published, but ${n === 1 ? 'this container is' : 'these containers are'} pinned to one exact image. Move the pin to a newer image of the same release line.`,
      checks,
    };
  }

  if (anyUpdate) {
    const risk = floating || tagUnknown ? (f.dataImage ? 'high' : 'medium') : 'low';
    const pulled = f.containers.every((c) => !c.updatable || (c.tagMoved && c.updateAvailable !== true));
    const rest = n - updatable;
    if (tagMoved) checks.push(`The tag on ${[...new Set(f.containers.filter((c) => c.tagMoved).map((c) => c.host))].join(', ')} already points to a newer image than ${f.containers.filter((c) => c.tagMoved).length === 1 ? 'the container runs' : 'those containers run'}: it was pulled but the container was never recreated.`);
    if (f.dataImage) checks.push(dataNote);
    if (floating) checks.push(pinNote);
    layerNote();
    endNotes();
    checks.push('After the update Cerebro rescans the new image and this card shows what is left.');
    return {
      action: 'refresh',
      risk,
      riskWhy: tagUnknown
        ? `Docker only shows the old image's id, so Cerebro can't see which tag it was started with. The newer image may be a different version${f.dataImage ? ' of a database' : ''}.`
        : floating
          ? `"${f.tag ?? 'latest'}" follows the newest release, so the new image may be a new major version${f.dataImage ? ' of a database' : ''}.`
          : `Same tag (${f.tag}), so the same release line: usually rebuilt packages, not a new version of ${product}.`,
      summary: `${pulled ? `A newer ${f.image} is already pulled on the host.` : `A newer ${f.image} is published${tagMoved ? ' (on some hosts already pulled)' : ''}.`} ${pulled ? 'Recreate' : 'Pull it and recreate'} ${updatable === 1 ? (n === 1 ? 'the container' : '1 container') : `${updatable} containers`}${rest ? ` (${plural(rest, 'other already runs', 'others already run')} the newest or can't be checked)` : ''}. Cerebro hasn't checked yet whether the new image clears ${focus.length === 1 ? 'this problem' : 'these problems'}; it rescans after the update.`,
      checks,
    };
  }

  if (allNewest) {
    const base = fixable.filter((v) => v.layer === 'base').length;
    if (f.exposed) checks.push(exposedNote);
    if (f.dataImage) checks.push(dataNote);
    if (floating) checks.push(pinNote);
    layerNote();
    endNotes();
    return {
      action: 'newer-tag',
      risk: f.dataImage ? 'high' : 'medium',
      riskWhy: f.dataImage ? 'A different tag of a database image may change its data format.' : 'A different tag can be a different release of the app.',
      summary: `${n === 1 ? 'It already runs' : `All ${what} already run`} the newest ${f.image}, and ${fixable.length === 1 ? 'a fix exists' : 'fixes exist'} that ${fixable.length === 1 ? 'isn\'t' : 'aren\'t'} in it.${base ? ` The maintainer hasn't rebuilt this tag with the patched base packages yet: check again in a few days${floating ? '' : ', or move to a newer tag in the same line'}.` : floating ? ' The fix is in a release the maintainer hasn\'t published under this tag yet.' : ' The fix is in a newer release: look for a newer tag in the same line.'}`,
      checks,
    };
  }

  checks.push('Cerebro could not check the registry for this image: it may be built locally, in a private registry, or the check has not run yet.');
  if (f.dataImage) checks.push(dataNote);
  if (f.exposed) checks.push(exposedNote);
  layerNote();
  endNotes();
  return {
    action: 'investigate',
    risk: 'unknown',
    riskWhy: 'Cerebro can\'t see what newer images exist for it.',
    summary: `${plural(fixable.length, 'fix is', 'fixes are')} published for packages in this image. Check whether a newer ${f.image} exists and update to it.`,
    checks,
  };
}

const short = (ids: string[], n = 3) => `${ids.slice(0, n).join(', ')}${ids.length > n ? ` and ${ids.length - n} more` : ''}`;

/**
 * Phase 2: rewrite the plan with what scanning the newer images found. Only a scanned same-tag
 * rebuild that clears something, adds no known-exploited CVE and isn't high risk earns the
 * one-click Update; a tag change always goes through the compose file.
 */
export function applyCheck(p: BasePlan, f: Omit<ImageFix, 'plan'>, c: ImageFixCheck | undefined): ImageFixPlan {
  const checks = [...p.checks];
  const updatable = f.containers.filter((x) => x.updatable).length;
  if (!c || c.status === 'unchecked') {
    if (p.action === 'refresh') checks.unshift(c?.running ? 'Cerebro is scanning the newer image now.' : `Cerebro hasn't scanned the newer image yet. Press "Check the new image", or it runs with tonight's scan.${c?.note ? ` Last try: ${c.note}` : ''}`);
    return { ...p, checks, oneClick: false };
  }
  if (c.status === 'no-candidates') {
    if (c.note) checks.push(c.note);
    return { ...p, checks, oneClick: false };
  }
  const focusN = (c.candidates[0]?.clears.length ?? 0) + (c.candidates[0]?.remains.length ?? 0);
  if (c.status === 'none') {
    const scanned = c.candidates.filter((x) => !x.error);
    checks.push('Cerebro checks again every night and tells you when a newer image clears them (the "Image fix published" alert).');
    return {
      ...p,
      action: 'wait',
      summary: `Cerebro scanned ${scanned.length === 1 ? `the newer image (${scanned[0].ref}) and it doesn't clear` : `${scanned.length} newer images (${short(scanned.map((x) => x.tag))}) and none of them clears`} ${focusN === 1 ? 'this' : `these ${focusN}`} yet. ${f.exposed ? 'Reduce who can reach it until one does.' : 'There is nothing better to update to for now.'}`,
      checks,
      oneClick: false,
    };
  }

  const best = c.candidates[c.best ?? 0];
  const word = best.remains.length === 0 ? (focusN === 1 ? 'clears it' : `clears all ${focusN}`) : `clears ${best.clears.length} of ${focusN}`;
  const kind = f.counts.kev ? (f.counts.critical ? 'known-exploited and critical' : 'known-exploited') : 'critical';
  const what = focusN === 1 ? `${kind.replace(' and ', ' or ')} CVE` : `${kind} CVEs`;
  const left = best.remains.length ? ` Still there: ${short(best.remains)}.` : '';
  if (best.adds.length) checks.unshift(`That image has ${best.adds.length === 1 ? 'a' : best.adds.length} new known-exploited or critical CVE${best.adds.length === 1 ? '' : 's'} of its own (${short(best.adds)}).`);

  if (best.kind === 'rebuild') {
    const oneClick = updatable > 0 && best.clears.length > 0 && !best.adds.some((id) => f.vulns.some((v) => v.id === id && v.kev)) && p.risk !== 'high';
    return {
      ...p,
      action: 'refresh',
      summary: `Cerebro scanned the newest ${f.image} and it ${word} ${what}.${left} ${updatable ? `Update ${updatable === 1 ? (f.containers.length === 1 ? 'the container' : '1 container') : `${updatable} containers`} to it.` : ''}`.trim(),
      checks: checks.filter((x) => !x.startsWith('After the update Cerebro rescans')),
      oneClick,
    };
  }

  const rebuild = c.candidates.find((x) => x.kind === 'rebuild' && !x.error);
  const risk = best.kind === 'patch' ? 'low' : best.kind === 'minor' ? 'medium' : f.dataImage ? 'high' : 'medium';
  const riskWhy =
    best.kind === 'patch' ? 'A patch release in the same version line: usually fixes only.'
      : best.kind === 'minor' ? 'A minor release: new features as well as fixes, so read the release notes.'
        : f.dataImage ? 'A new major version of a database: its data needs a dump and restore, not just a new image.'
          : 'A new major version: read the upgrade notes for breaking changes first.';
  checks.unshift(`Change the image to ${best.ref} in the stack's compose file and redeploy it${f.dataImage ? ', after a backup' : ''}. Cerebro can't change the tag for you.`);
  return {
    ...p,
    action: 'newer-tag',
    risk,
    riskWhy,
    targetTag: best.tag,
    summary: `Move to ${best.ref} (${IMAGE_FIX_CANDIDATE_LABEL[best.kind].toLowerCase()}): Cerebro scanned it and it ${word} ${what}.${left}${rebuild ? ` The newest image for ${f.tag} clears ${rebuild.clears.length ? `only ${rebuild.clears.length}` : 'none of them'}.` : ''}`,
    checks,
    oneClick: false,
  };
}
