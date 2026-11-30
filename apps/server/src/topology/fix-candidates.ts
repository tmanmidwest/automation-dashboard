import type { ImageFixCandidate, ImageFixCandidateKind, ImageFixCheck, ImageFixCheckStatus, ImageFixVuln } from '@cerebro/shared';
import type { ImageScanResult } from './image-scan.service';

/**
 * Phase 2 of fix cards (docs/act-now.md#verifying-a-fix): which newer images to scan before
 * you update, and what scanning them found. Pure, so it is tested against fixture tag lists
 * and scans; candidate-scan.service.ts does the registry calls and the Trivy runs.
 */

/** What Cerebro stored about one card's last check. */
export interface StoredCheck {
  checkedAt: string;
  /** Digests the containers ran when it was checked; a different set means check again. */
  running: string[];
  candidates: { kind: ImageFixCandidateKind; tag: string; ref: string; digest?: string; error?: string }[];
  note?: string;
  /** Status at the last check, for the "a fix has been published" alert. */
  status?: ImageFixCheckStatus;
  /** Other tags that are the same image as what runs (docs/act-now.md#when-no-update-fixes-it). */
  aliases?: string[];
  newestStable?: string;
  /** Newest pre-release newer than anything stable ("3.0.0-alpha.524"). */
  prerelease?: string;
}

export interface CandidateStore {
  byKey: Record<string, StoredCheck>;
  /** Trivy results for candidate images, keyed by "repo@sha256:…". */
  scans: Record<string, ImageScanResult>;
}

const PRERELEASE = /(^|[-_.])(rc|beta|alpha|dev|preview|nightly|snapshot|canary|edge|test|unstable)\d*([-_.]|$)/i;

export interface ParsedTag {
  prefix: string;
  nums: number[];
  suffix: string;
  /** Suffix with its version numbers blanked: "-alpine3.20" and "-alpine3.21" are one variant. */
  variant: string;
}

/** "16.4-alpine3.20" → { prefix: "", nums: [16, 4], suffix: "-alpine3.20", variant: "-alpine#" }. Null for "latest", pre-releases, dates. */
export function parseTag(tag: string): ParsedTag | null {
  const m = /^(v?)(\d+(?:\.\d+){0,3})(.*)$/i.exec(tag);
  if (!m) return null;
  const nums = m[2].split('.').map(Number);
  // Date-like tags (20241130, 2024.11.30) aren't release lines.
  if (nums[0] >= 1000) return null;
  if (PRERELEASE.test(m[3])) return null;
  return { prefix: m[1].toLowerCase(), nums, suffix: m[3], variant: m[3].replace(/\d+(?:\.\d+)*/g, '#') };
}

/** Like parseTag, but keeps pre-releases: "3.0.0-alpha.5" → nums [3, 0, 0], pre: true. */
export function parseAnyTag(tag: string): (ParsedTag & { pre: boolean }) | null {
  const m = /^(v?)(\d+(?:\.\d+){0,3})(.*)$/i.exec(tag);
  if (!m) return null;
  const nums = m[2].split('.').map(Number);
  if (nums[0] >= 1000) return null;
  return { prefix: m[1].toLowerCase(), nums, suffix: m[3], variant: m[3].replace(/\d+(?:\.\d+)*/g, '#'), pre: PRERELEASE.test(m[3]) };
}

function cmp(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/**
 * Newer images to scan, lowest risk first: the same tag rebuilt (when the registry has a newer
 * digest for it), the newest patch and minor release in the same line, and the newest release of
 * the next major. Only tags with the same shape (same number of version parts, same prefix, same
 * variant such as "-alpine") count, so "16-alpine" never jumps to "16.6-bookworm".
 */
export function pickCandidates(tag: string | null, tags: string[], rebuildAvailable: boolean): { kind: ImageFixCandidateKind; tag: string }[] {
  if (!tag) return [];
  const out: { kind: ImageFixCandidateKind; tag: string }[] = [];
  if (rebuildAvailable) out.push({ kind: 'rebuild', tag });
  const cur = parseTag(tag);
  if (!cur) return out;
  // A short tag ("3") whose more specific tags are all pre-releases ("3.0.0-alpha.5") points at a
  // pre-release: never offer it as an upgrade.
  const any = tags.map((t) => parseAnyTag(t)).filter((x): x is NonNullable<typeof x> => !!x && x.prefix === cur.prefix);
  const backed = (p: ParsedTag) => {
    const deeper = any.filter((a) => a.nums.length > p.nums.length && p.nums.every((n, i) => a.nums[i] === n));
    return !deeper.length || deeper.some((a) => !a.pre);
  };
  const same = tags
    .map((t) => ({ t, p: parseTag(t) }))
    .filter((x): x is { t: string; p: ParsedTag } => !!x.p && x.p.prefix === cur.prefix && x.p.variant === cur.variant && x.p.nums.length === cur.nums.length && cmp(x.p.nums, cur.nums) > 0 && backed(x.p));
  const firstDiff = (n: number[]) => n.findIndex((v, i) => v !== cur.nums[i]);
  const newest = (xs: typeof same) => xs.sort((a, b) => cmp(b.p.nums, a.p.nums) || a.t.length - b.t.length || a.t.localeCompare(b.t))[0];
  const patch = newest(same.filter((x) => firstDiff(x.p.nums) >= 2));
  if (patch) out.push({ kind: 'patch', tag: patch.t });
  const minor = newest(same.filter((x) => firstDiff(x.p.nums) === 1));
  if (minor) out.push({ kind: 'minor', tag: minor.t });
  // Only the next major line, never several majors ahead.
  const majors = same.filter((x) => firstDiff(x.p.nums) === 0);
  const nextMajor = majors.length ? Math.min(...majors.map((x) => x.p.nums[0])) : null;
  const major = nextMajor != null ? newest(majors.filter((x) => x.p.nums[0] === nextMajor)) : undefined;
  if (major) out.push({ kind: 'major', tag: major.t });
  return out;
}

/**
 * Which tags to compare with what runs, to say "latest is the same image as 2.5.312": the newest
 * stable version tag of the same variant, its "major" and "major.minor" tags, and "latest".
 * Also the newest pre-release that is newer than anything stable. At most 4 probes.
 */
export function releaseProbes(tag: string, tags: string[]): { probes: string[]; newestStable?: string; prerelease?: string } {
  const cur = parseTag(tag);
  const variant = cur?.variant ?? '';
  const prefix = cur?.prefix;
  const parsed = tags.map((t) => ({ t, p: parseAnyTag(t) })).filter((x): x is { t: string; p: NonNullable<ReturnType<typeof parseAnyTag>> } => !!x.p && (prefix === undefined || x.p.prefix === prefix));
  // "3" with only "3.0.0-alpha.*" under it is a pre-release line, not the newest stable.
  const backed = (p: ParsedTag) => {
    const deeper = parsed.filter((a) => a.p.nums.length > p.nums.length && p.nums.every((n, i) => a.p.nums[i] === n));
    return !deeper.length || deeper.some((a) => !a.p.pre);
  };
  const stable = parsed.filter((x) => !x.p.pre && x.p.variant === variant && backed(x.p));
  const byVersion = (a: { t: string; p: ParsedTag }, b: { t: string; p: ParsedTag }) => cmp(b.p.nums, a.p.nums) || b.p.nums.length - a.p.nums.length || a.t.localeCompare(b.t);
  const newest = [...stable].sort(byVersion)[0];
  const pre = parsed
    .filter((x) => x.p.pre && (!newest || cmp(x.p.nums, newest.p.nums) > 0))
    .sort((a, b) => cmp(b.p.nums, a.p.nums) || b.t.localeCompare(a.t, undefined, { numeric: true }))[0];
  const probes: string[] = [];
  const add = (t: string | undefined) => {
    if (t && t !== tag && tags.includes(t) && !probes.includes(t) && probes.length < 4) probes.push(t);
  };
  if (newest) {
    add(newest.t);
    const pre0 = newest.p.prefix;
    const suf = newest.p.suffix;
    if (newest.p.nums.length > 1) add(`${pre0}${newest.p.nums[0]}${suf}`);
    if (newest.p.nums.length > 2) add(`${pre0}${newest.p.nums.slice(0, 2).join('.')}${suf}`);
  }
  add('latest');
  return { probes, ...(newest ? { newestStable: newest.t } : {}), ...(pre ? { prerelease: pre.t } : {}) };
}

const KIND_ORDER: Record<ImageFixCandidateKind, number> = { rebuild: 0, patch: 1, minor: 2, major: 3 };

/**
 * Compare each scanned candidate with what runs. "Focus" is the card's known-exploited and
 * critical CVEs; a candidate clears the ones it no longer has. The recommended candidate is the
 * lowest-risk one that clears all of them and brings no new known-exploited CVE, else the one
 * that clears the most.
 */
export function judge(opts: {
  stored: StoredCheck | undefined;
  scans: Record<string, ImageScanResult>;
  running: string[];
  vulns: ImageFixVuln[];
  kevWithoutDetail: string[];
  /** Every CVE id in the images that run now. */
  currentIds: Set<string>;
  isKev: (id: string) => boolean;
  running_now?: boolean;
}): ImageFixCheck {
  const { stored, scans, vulns, kevWithoutDetail, currentIds, isKev } = opts;
  const base = opts.running_now ? { running: true } : {};
  const same = !!stored && stored.running.length === opts.running.length && stored.running.every((d) => opts.running.includes(d));
  if (!stored || !same) return { status: 'unchecked', candidates: [], ...base };

  const focus = [...new Set([...vulns.filter((v) => v.kev || v.severity === 'CRITICAL').map((v) => v.id.toUpperCase()), ...kevWithoutDetail.map((x) => x.toUpperCase())])].sort();
  const candidates: ImageFixCandidate[] = stored.candidates
    .map((c) => {
      const scan = c.digest ? scans[scanKey(c.ref, c.digest)] : undefined;
      if (!scan || scan.error) return { kind: c.kind, tag: c.tag, ref: c.ref, ...(c.digest ? { digest: c.digest } : {}), error: c.error ?? scan?.error ?? 'Not scanned', clears: [], remains: focus, adds: [] };
      const ids = new Set(scan.ids.map((x) => x.toUpperCase()));
      const crit = new Set(scan.vulns.filter((v) => v.severity === 'CRITICAL').map((v) => v.id.toUpperCase()));
      const adds = [...ids].filter((id) => (isKev(id) || crit.has(id)) && !currentIds.has(id)).sort();
      return {
        kind: c.kind, tag: c.tag, ref: c.ref, digest: c.digest, scannedAt: scan.scannedAt,
        clears: focus.filter((id) => !ids.has(id)),
        remains: focus.filter((id) => ids.has(id)),
        adds,
      };
    })
    .sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);

  const scanned = candidates.filter((c) => !c.error);
  if (!candidates.length) return { status: 'no-candidates', checkedAt: stored.checkedAt, candidates, ...(stored.note ? { note: stored.note } : {}), ...base };
  if (!scanned.length) return { status: 'unchecked', checkedAt: stored.checkedAt, candidates, note: candidates[0].error, ...base };

  const newKev = (c: ImageFixCandidate) => c.adds.some(isKev);
  const full = scanned.find((c) => c.remains.length === 0 && c.clears.length > 0 && !newKev(c));
  // Otherwise: no new known-exploited CVE beats clearing more, then most cleared, then lowest risk.
  const most = [...scanned].sort((a, b) => Number(newKev(a)) - Number(newKev(b)) || b.clears.length - a.clears.length || KIND_ORDER[a.kind] - KIND_ORDER[b.kind])[0];
  const best = full ?? (most.clears.length ? most : undefined);
  const status: ImageFixCheckStatus = full ? 'verified' : best ? 'partial' : 'none';
  return { status, checkedAt: stored.checkedAt, candidates, ...(best ? { best: candidates.indexOf(best) } : {}), ...(stored.note ? { note: stored.note } : {}), ...base };
}

/** Where a candidate's Trivy result is stored: "repo@sha256:…" (repo without the tag). */
export function scanKey(ref: string, digest: string): string {
  const slash = ref.lastIndexOf('/');
  const colon = ref.lastIndexOf(':');
  return `${colon > slash ? ref.slice(0, colon) : ref}@${digest}`;
}

/** The registry's tag page for a repo, where Cerebro knows the URL scheme. */
export function tagsUrl(repo: string): string | undefined {
  if (/^quay\.io\//.test(repo)) return `https://quay.io/repository/${repo.slice('quay.io/'.length)}?tab=tags`;
  if (/^lscr\.io\//.test(repo)) return `https://hub.docker.com/r/${repo.slice('lscr.io/'.length)}/tags`;
  if (repo.split('/')[0].includes('.') || repo.split('/')[0].includes(':')) return undefined;
  return repo.includes('/') ? `https://hub.docker.com/r/${repo}/tags` : `https://hub.docker.com/_/${repo}/tags`;
}
