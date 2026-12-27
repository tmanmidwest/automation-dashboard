import { parseTag } from '../topology/fix-candidates';

/**
 * Pure helpers over `git ls-remote` output, for the App Replicator update check.
 * See docs/app-replicator.md#update-checks.
 */

/** `git ls-remote` lines → [sha, refname] pairs (malformed lines dropped). */
export function parseLsRemote(out: string): { sha: string; ref: string }[] {
  return out
    .split('\n')
    .map((l) => l.trim().split(/\s+/))
    .filter((p) => p.length >= 2 && /^[0-9a-f]{40}$/i.test(p[0]))
    .map(([sha, ref]) => ({ sha: sha.toLowerCase(), ref }));
}

/**
 * The COMMIT a ref points at, from `git ls-remote <url> <ref> <ref>^{}` output.
 *
 * An annotated tag lists twice: `refs/tags/v1.2` is the tag object's own id, and
 * `refs/tags/v1.2^{}` is the commit it points at. A deploy records the checked-out
 * commit (`git rev-parse HEAD`), so comparing against the tag object id would say
 * "update available" forever. Prefer, in order: the branch, the peeled tag, a
 * lightweight tag, an exact ref match (HEAD, refs/…), then whatever matched first.
 * ls-remote patterns match trailing path parts, so `main` can also hit
 * `refs/heads/feature/main` — exact names win over those.
 */
export function pickRefCommit(out: string, ref: string): string | null {
  const rows = parseLsRemote(out);
  if (!rows.length) return null;
  const r = ref.trim() || 'HEAD';
  const bare = r.replace(/^refs\/(heads|tags)\//, '');
  const find = (name: string) => rows.find((x) => x.ref === name)?.sha;
  return (
    (r.startsWith('refs/tags/') ? undefined : find(`refs/heads/${bare}`)) ??
    find(`refs/tags/${bare}^{}`) ??
    find(`refs/tags/${bare}`) ??
    find(r) ??
    // Something like refs/heads/feature/main only matched by suffix: take the first
    // non-peeled line, but its peeled twin if it has one.
    (() => {
      const first = rows.find((x) => !x.ref.endsWith('^{}'));
      if (!first) return rows[0].sha;
      return rows.find((x) => x.ref === `${first.ref}^{}`)?.sha ?? first.sha;
    })()
  );
}

/** Is this ref a version tag we can compare releases against ("v1.4.2", "2.0")? */
export function isVersionRef(ref: string | null | undefined): boolean {
  const r = (ref ?? '').trim().replace(/^refs\/tags\//, '');
  return !!r && !!parseTag(r);
}

function cmp(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/**
 * The newest STABLE release tag newer than `current`, in the same style: same
 * `v` prefix and the same suffix variant ("-alpine", none, …). Pre-releases (rc,
 * beta…) and date tags are ignored (parseTag). `tags` are bare names or
 * `refs/tags/…` (peeled `^{}` entries ignored). Null when `current` isn't a
 * version tag or nothing newer exists.
 */
export function newerReleaseTag(current: string, tags: string[]): string | null {
  const curName = current.trim().replace(/^refs\/tags\//, '');
  const cur = parseTag(curName);
  if (!cur) return null;
  let best: { t: string; nums: number[] } | null = null;
  for (const raw of tags) {
    if (raw.endsWith('^{}')) continue;
    const t = raw.replace(/^refs\/tags\//, '');
    const p = parseTag(t);
    if (!p || p.prefix !== cur.prefix || p.variant !== cur.variant) continue;
    if (cmp(p.nums, cur.nums) <= 0) continue;
    if (!best || cmp(p.nums, best.nums) > 0 || (cmp(p.nums, best.nums) === 0 && t.length < best.t.length)) best = { t, nums: p.nums };
  }
  return best?.t ?? null;
}

/**
 * Browser links for a Git repo on GitHub / GitLab / Bitbucket / Gitea / Forgejo:
 * the repo page, a commit, a compare view, and a release (tag) page. Null when the
 * URL isn't https (ssh / git@ / file) or the host isn't one we know the layout of.
 */
export function repoWebLinks(gitUrl: string | null | undefined): {
  repo: string;
  commit: (sha: string) => string;
  compare: (from: string, to: string) => string;
  release: (tag: string) => string;
  releases: string;
} | null {
  if (!gitUrl) return null;
  let u: URL;
  try { u = new URL(gitUrl.trim()); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const path = u.pathname.replace(/\.git$/, '').replace(/\/+$/, '');
  if (!/^\/[^/]+\/[^/]+/.test(path)) return null;
  const base = `https://${u.host}${path}`;
  const host = u.hostname.toLowerCase();
  const enc = encodeURIComponent;
  if (host === 'gitlab.com' || host.startsWith('gitlab.')) {
    return {
      repo: base,
      commit: (sha) => `${base}/-/commit/${sha}`,
      compare: (a, b) => `${base}/-/compare/${a}...${b}`,
      release: (tag) => `${base}/-/releases/${enc(tag)}`,
      releases: `${base}/-/releases`,
    };
  }
  if (host === 'bitbucket.org') {
    return {
      repo: base,
      commit: (sha) => `${base}/commits/${sha}`,
      compare: (a, b) => `${base}/branches/compare/${b}%0D${a}`,
      release: (tag) => `${base}/src/${enc(tag)}`,
      releases: `${base}/downloads/?tab=tags`,
    };
  }
  // GitHub, and Gitea/Forgejo (Codeberg), which copy its URL layout. Any other host:
  // no links, rather than ones that might 404.
  if (host !== 'github.com' && host !== 'codeberg.org' && !/gitea|forgejo/.test(host)) return null;
  return {
    repo: base,
    commit: (sha) => `${base}/commit/${sha}`,
    compare: (a, b) => `${base}/compare/${a}...${b}`,
    release: (tag) => `${base}/releases/tag/${enc(tag)}`,
    releases: `${base}/releases`,
  };
}
