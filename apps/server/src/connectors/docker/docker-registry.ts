import * as https from 'https';
import { URL } from 'url';

/**
 * Minimal OCI/Docker Registry v2 client — resolves the *current* manifest digest
 * for an image tag, so the connector can tell whether a running container's image
 * has a newer version available. Uses the standard anonymous pull-token challenge
 * (works for Docker Hub, GHCR, lscr.io, quay, …). Private registries without
 * credentials, digest-pinned refs, and locally-built images resolve to null
 * ("unknown"). See docs/connectors/docker.md.
 */

const DOCKER_HUB_HOST = 'registry-1.docker.io';
const MANIFEST_ACCEPT = [
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
].join(', ');

interface ParsedRef {
  host: string;
  repo: string;
  tag: string;
}

/** Parse "repo:tag", "user/repo:tag", "ghcr.io/o/i:tag" into host/repo/tag. */
export function parseImageRef(ref: string): ParsedRef | null {
  const s = (ref || '').trim();
  // Digest-pinned images have no "newer tag" to compare against.
  if (!s || s.includes('@')) return null;

  let host = DOCKER_HUB_HOST;
  let rest = s;
  const slash = s.indexOf('/');
  if (slash > 0) {
    const first = s.slice(0, slash);
    // A registry host has a dot or port (or is localhost); otherwise it's a Hub user.
    if (first.includes('.') || first.includes(':') || first === 'localhost') {
      host = first;
      rest = s.slice(slash + 1);
    }
  }

  let repo = rest;
  let tag = 'latest';
  const colon = rest.lastIndexOf(':');
  if (colon > rest.lastIndexOf('/')) {
    repo = rest.slice(0, colon);
    tag = rest.slice(colon + 1);
  }
  // Docker Hub official images live under library/.
  if (host === DOCKER_HUB_HOST && !repo.includes('/')) repo = `library/${repo}`;
  return { host, repo, tag };
}

/** The registry's current manifest digest for an image tag, or null if unknown. */
export async function remoteDigest(ref: string): Promise<string | null> {
  const p = parseImageRef(ref);
  if (!p) return null;
  try {
    const res = await authedManifestReq(p, encodeURIComponent(p.tag));
    if (res.status >= 200 && res.status < 300 && res.digest) return res.digest;
    return null;
  } catch {
    return null;
  }
}

/**
 * Whether the image tag's registry holds a manifest with this exact digest. True = it was
 * published there (pulled), false = the registry has never heard of it (built on the host and
 * only *named* like the published image), null = couldn't tell (auth, offline, rate limit).
 */
export async function registryHasDigest(ref: string, digest: string): Promise<boolean | null> {
  const p = parseImageRef(ref);
  if (!p || !/^sha256:[a-f0-9]{64}$/.test(digest)) return null;
  try {
    const res = await authedManifestReq(p, digest);
    if (res.status >= 200 && res.status < 300) return true;
    if (res.status === 404) return false;
    return null;
  } catch {
    return null;
  }
}

/**
 * How a running image compares with its tag in the registry:
 * - `update`  — the tag now points at a different, published image (a pull would change it)
 * - `current` — the running image is what the tag points at
 * - `local`   — the running image was never published under that name (compose `build:` /
 *               `docker build -t` on the host), so the registry tag says nothing about it
 * - `unknown` — couldn't reach / authenticate to the registry
 */
export type ImageUpdateState = 'update' | 'current' | 'local' | 'unknown';

export async function imageUpdateState(ref: string, localDigest: string): Promise<ImageUpdateState> {
  const remote = await remoteDigest(ref);
  if (!remote) return 'unknown';
  if (remote === localDigest) return 'current';
  // Digests differ. Only call it an update when the running image really came from this registry;
  // a locally built image tagged like the upstream one (e.g. ghcr.io/maziggy/bambuddy:latest built
  // from git by App Replicator) never matches, and "pulling the update" would swap the build out.
  const published = await registryHasDigest(ref, localDigest);
  if (published === false) return 'local';
  return published === true ? 'update' : 'unknown';
}

async function authedManifestReq(p: ParsedRef, reference: string): Promise<ManifestRes> {
  let res = await manifestReq(p, reference, undefined);
  if (res.status === 401 && res.authenticate) {
    const token = await fetchToken(res.authenticate);
    if (token) res = await manifestReq(p, reference, token);
  }
  return res;
}

/**
 * Every tag the registry lists for an image's repository (follows `Link` pagination, up to
 * `maxPages` pages of 1000). Null when the registry can't be read (private, offline, no tag API).
 * Used by fix cards to find a newer tag in the same release line (topology/fix-candidates.ts).
 */
export async function listTags(ref: string, maxPages = 5): Promise<string[] | null> {
  const p = parseImageRef(ref);
  if (!p) return null;
  const tags: string[] = [];
  let path: string | null = `/v2/${p.repo}/tags/list?n=1000`;
  let token: string | undefined;
  try {
    for (let page = 0; path && page < maxPages; page++) {
      let res = await jsonReq(p.host, path, token);
      if (res.status === 401 && res.authenticate && !token) {
        token = (await fetchToken(res.authenticate)) ?? undefined;
        if (token) res = await jsonReq(p.host, path, token);
      }
      if (res.status < 200 || res.status >= 300 || !res.body) return page ? tags : null;
      const t = (res.body as { tags?: unknown }).tags;
      if (Array.isArray(t)) for (const x of t) if (typeof x === 'string') tags.push(x);
      // Link: </v2/…/tags/list?last=…&n=1000>; rel="next"
      const next = res.link ? /<([^>]+)>;\s*rel="?next"?/.exec(res.link)?.[1] : undefined;
      path = next ? (next.startsWith('http') ? new URL(next).pathname + new URL(next).search : next) : null;
    }
    return tags;
  } catch {
    return tags.length ? tags : null;
  }
}

function jsonReq(host: string, path: string, token?: string): Promise<{ status: number; body: Record<string, unknown> | null; authenticate?: string; link?: string }> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return new Promise((resolve, reject) => {
    const req = https.request({ method: 'GET', hostname: host, path, headers, timeout: 15000 }, (r) => {
      const chunks: Buffer[] = [];
      r.on('data', (c) => chunks.push(c));
      r.on('end', () => {
        let body: Record<string, unknown> | null = null;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          body = null;
        }
        resolve({ status: r.statusCode ?? 0, body, authenticate: (r.headers['www-authenticate'] as string) || undefined, link: (r.headers.link as string) || undefined });
      });
    });
    req.on('timeout', () => req.destroy(new Error('registry timeout')));
    req.on('error', reject);
    req.end();
  });
}

interface ManifestRes {
  status: number;
  digest?: string;
  authenticate?: string;
}

function manifestReq(p: ParsedRef, reference: string, token?: string): Promise<ManifestRes> {
  const headers: Record<string, string> = { Accept: MANIFEST_ACCEPT };
  if (token) headers.Authorization = `Bearer ${token}`;
  return new Promise((resolve, reject) => {
    const req = https.request(
      { method: 'GET', hostname: p.host, path: `/v2/${p.repo}/manifests/${reference}`, headers, timeout: 15000 },
      (r) => {
        // Drain the body; we only need the digest header.
        r.on('data', () => {});
        r.on('end', () =>
          resolve({
            status: r.statusCode ?? 0,
            digest: (r.headers['docker-content-digest'] as string) || undefined,
            authenticate: (r.headers['www-authenticate'] as string) || undefined,
          }),
        );
      },
    );
    req.on('timeout', () => req.destroy(new Error('registry timeout')));
    req.on('error', reject);
    req.end();
  });
}

/** Parse a `Bearer realm="…",service="…",scope="…"` challenge and fetch a pull token. */
async function fetchToken(authenticate: string): Promise<string | null> {
  if (!/^Bearer/i.test(authenticate)) return null;
  const params: Record<string, string> = {};
  for (const m of authenticate.slice(6).matchAll(/(\w+)="([^"]*)"/g)) params[m[1]] = m[2];
  if (!params.realm) return null;
  const url = new URL(params.realm);
  if (params.service) url.searchParams.set('service', params.service);
  if (params.scope) url.searchParams.set('scope', params.scope);

  const body = await getJson(url).catch(() => null);
  return (body?.token as string) || (body?.access_token as string) || null;
}

function getJson(url: URL): Promise<Record<string, unknown> | null> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      { method: 'GET', hostname: url.hostname, path: url.pathname + url.search, headers: { Accept: 'application/json' }, timeout: 15000 },
      (r) => {
        const chunks: Buffer[] = [];
        r.on('data', (c) => chunks.push(c));
        r.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch {
            resolve(null);
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('token timeout')));
    req.on('error', reject);
    req.end();
  });
}
