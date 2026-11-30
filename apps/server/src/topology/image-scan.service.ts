import { Injectable } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { execFile } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ImageScanSummary } from '@cerebro/shared';
import { SettingsService } from '../settings/settings.service';
import { LoggingService } from '../logging/logging.service';
import { ConnectorInstanceService } from '../connectors/connector-instance.service';
import { KevService } from '../vuln-intel/kev.service';
import { remoteDigest } from '../connectors/docker/docker-registry';

/**
 * CVE scan of the container images that are running, with Trivy (bundled in the Cerebro
 * image). Scans by "repo@sha256:…" digest straight from the registry, so it checks the exact
 * image each container runs without touching the Docker hosts. Locally built images have no
 * registry digest and are skipped. Runs once a day (and on demand); results are kept in
 * settings so a restart doesn't lose them. See docs/architecture-map.md#posture-findings.
 */

export const IMAGE_SCAN_ENABLED_KEY = 'posture.imageScan.enabled';
const RESULTS_KEY = 'posture.imageScan.results';
/** Rescan an unchanged digest after this long (the CVE database moves even when the image doesn't). */
const RESCAN_MS = 24 * 3600_000;
const SCAN_TIMEOUT_MS = 5 * 60_000;
/** Keep detail for this many critical/high CVEs per image (worst first); counts are always complete. */
const KEEP_VULNS = 150;
/**
 * Bumped when a scan keeps new fields. Results from an older format are rescanned on the next
 * run, so fix cards get package detail without waiting for the 24h rescan.
 */
export const SCAN_FORMAT = 3;

export interface ImageVuln {
  id: string;
  pkg: string;
  installed: string;
  fixed?: string;
  severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW' | 'UNKNOWN';
  title?: string;
  /** Trivy's class: OS packages from the base image, or language packages (the app's own libraries). */
  cls?: 'os' | 'lang';
  /** Trivy's type: "alpine", "debian", "npm", "gobinary", "jar", "python-pkg"… */
  type?: string;
  /** Trivy's status: "fixed", "affected", "will_not_fix", "fix_deferred", "end_of_life". */
  status?: string;
}

export interface ImageScanResult {
  ref: string;
  scannedAt: string;
  counts: { critical: number; high: number; medium: number; low: number; fixable: number };
  vulns: ImageVuln[];
  /** Every CVE id found (any severity), for the CISA KEV cross-check. */
  ids: string[];
  error?: string;
  /** SCAN_FORMAT the result was written with (absent on the first format). */
  v?: number;
  /** Base OS, e.g. { family: "alpine", name: "3.20.3" }; eosl when it no longer gets fixes. */
  os?: { family: string; name: string; eosl?: boolean };
  /** org.opencontainers.image.version / .source labels. */
  appVersion?: string;
  source?: string;
  /** The image's USER (empty: root). The "Patch the base image" recipe switches back to it. */
  user?: string;
}

interface Stored {
  lastRunAt?: string;
  results: Record<string, ImageScanResult>;
  /**
   * Patched local builds (label cerebro.patched-from): "repo:tag" they were built from → the
   * upstream "repo@sha256:…" scanned in their place.
   */
  patched?: Record<string, string>;
}

/** Label the "Patch the base image" recipe puts on the local build (docs/act-now.md#patch-the-base-image). */
export const PATCHED_FROM_LABEL = 'cerebro.patched-from';

const SEV_ORDER: Record<string, number> = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3, UNKNOWN: 4 };

@Injectable()
export class ImageScanService {
  constructor(
    private readonly settings: SettingsService,
    private readonly logging: LoggingService,
    private readonly instances: ConnectorInstanceService,
    private readonly kev: KevService,
  ) {}

  private running: Promise<void> | null = null;
  private progress: { done: number; total: number } | null = null;
  private trivyMissing = false;
  /** One Trivy at a time: the nightly scan and fix-card checks share the cache and its database lock. */
  private lock: Promise<unknown> = Promise.resolve();
  /** When the vulnerability database was last downloaded (this process). */
  private dbAt = 0;

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => undefined);
    return run;
  }

  /** Download the vulnerability database unless this process did within the last 12 hours. */
  private async ensureDb(cacheDir: string): Promise<void> {
    if (Date.now() - this.dbAt < 12 * 3600_000) return;
    await this.exclusive(() => this.trivy(['image', '--download-db-only', '--cache-dir', cacheDir, '--quiet'], cacheDir));
    this.dbAt = Date.now();
  }

  /**
   * Scan one image straight from its registry ("repo@sha256:…" or "repo:tag") without keeping it
   * in the nightly results: fix cards use it to scan a newer image before you take it.
   */
  async scanRemote(ref: string): Promise<ImageScanResult> {
    const cacheDir = this.cacheDir();
    try {
      await this.ensureDb(cacheDir);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.trivyMissing = /ENOENT/.test(msg);
      throw new Error(this.trivyMissing ? 'Trivy is not installed in this Cerebro image' : `vulnerability database download failed: ${msg}`);
    }
    const out = await this.exclusive(() => this.trivy(
      ['image', '--image-src', 'remote', '--scanners', 'vuln', '--format', 'json', '--quiet', '--skip-db-update', '--cache-dir', cacheDir, '--timeout', '4m', ref],
      cacheDir,
    ));
    return parseTrivy(ref, out, this.kev.peek());
  }

  async enabled(): Promise<boolean> {
    return (await this.settings.get<boolean>(IMAGE_SCAN_ENABLED_KEY, true)) !== false;
  }

  async setEnabled(on: boolean): Promise<void> {
    await this.settings.set(IMAGE_SCAN_ENABLED_KEY, on);
  }

  /** Stored results, keyed by "repo@sha256:…". */
  async results(): Promise<Record<string, ImageScanResult>> {
    return ((await this.settings.get<Stored>(RESULTS_KEY)) ?? { results: {} }).results ?? {};
  }

  async summary(): Promise<ImageScanSummary> {
    const stored = (await this.settings.get<Stored>(RESULTS_KEY)) ?? { results: {} };
    const rs = Object.values(stored.results ?? {});
    return {
      enabled: await this.enabled(),
      available: !this.trivyMissing,
      running: !!this.running,
      progress: this.progress ?? undefined,
      lastRunAt: stored.lastRunAt,
      scanned: rs.filter((r) => !r.error).length,
      failed: rs.filter((r) => r.error).length,
    };
  }

  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async nightly(): Promise<void> {
    if (await this.enabled()) void this.scanAll(false).catch(() => undefined);
  }

  /** Scan every running registry image; `force` rescans digests scanned within the last day too. */
  scanAll(force: boolean): Promise<void> {
    if (this.running) return this.running;
    this.running = this.doScan(force).finally(() => {
      this.running = null;
      this.progress = null;
    });
    return this.running;
  }

  /** Patched local builds → the upstream "repo@sha256:…" scanned in their place. */
  async patchedRefs(): Promise<Record<string, string>> {
    return ((await this.settings.get<Stored>(RESULTS_KEY)) ?? { results: {} }).patched ?? {};
  }

  /**
   * "repo@sha256:…" of every running container, across Docker connectors. Locally built images
   * have none; a patched build (label cerebro.patched-from) is scanned as the upstream image it
   * was built from, at the digest its tag points to now.
   */
  async runningImages(): Promise<{ refs: string[]; local: number; patched: Record<string, string> }> {
    const refs = new Set<string>();
    const patched: Record<string, string> = {};
    let local = 0;
    for (const i of (await this.instances.list()).filter((x) => x.enabled && x.connectorId === 'docker')) {
      try {
        const cs = (await this.instances.listResourcesCached(i.id, 'container', {})).resources;
        for (const c of cs) {
          if (c.status !== 'running' && c.details?.state !== 'running') continue;
          const rd = typeof c.details?.repo_digest === 'string' ? c.details.repo_digest : null;
          const pf = typeof c.details?.patched_from === 'string' ? c.details.patched_from : null;
          if (rd) refs.add(rd);
          else if (pf && !(pf in patched)) {
            const d = await remoteDigest(pf).catch(() => null);
            const colon = pf.lastIndexOf(':');
            const repo = colon > pf.lastIndexOf('/') ? pf.slice(0, colon) : pf;
            if (d) {
              patched[pf] = `${repo}@${d}`;
              refs.add(patched[pf]);
            } else local++;
          } else if (!pf) local++;
        }
      } catch {
        /* a host that's down is scanned next time */
      }
    }
    return { refs: [...refs].sort(), local, patched };
  }

  private async doScan(force: boolean): Promise<void> {
    const cacheDir = this.cacheDir();
    const { refs, patched } = await this.runningImages();
    const stored = (await this.settings.get<Stored>(RESULTS_KEY)) ?? { results: {} };
    const results: Record<string, ImageScanResult> = {};
    const now = Date.now();
    const todo = refs.filter((r) => force || !stored.results?.[r] || stored.results[r].error || (stored.results[r].v ?? 1) < SCAN_FORMAT || now - new Date(stored.results[r].scannedAt).getTime() > RESCAN_MS);
    for (const r of refs) if (!todo.includes(r) && stored.results?.[r]) results[r] = stored.results[r];
    this.progress = { done: 0, total: todo.length };

    if (todo.length) {
      try {
        // One database download per run; each image scan then skips it.
        await this.exclusive(() => this.trivy(['image', '--download-db-only', '--cache-dir', cacheDir, '--quiet'], cacheDir));
        this.dbAt = Date.now();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.trivyMissing = /ENOENT/.test(msg);
        void this.logging.warn('topology', `Image CVE scan: ${this.trivyMissing ? 'Trivy is not installed in this Cerebro image' : `vulnerability database download failed: ${msg}`}`);
        return;
      }
    }

    for (const ref of todo) {
      try {
        const out = await this.exclusive(() => this.trivy(
          ['image', '--image-src', 'remote', '--scanners', 'vuln', '--format', 'json', '--quiet', '--skip-db-update', '--cache-dir', cacheDir, '--timeout', '4m', ref],
          cacheDir,
        ));
        // Known-exploited CVEs keep their package detail whatever their severity. Only the list
        // already loaded for Posture is used (no lookup of its own, so the outside-in switch holds).
        results[ref] = parseTrivy(ref, out, this.kev.peek());
      } catch (err) {
        results[ref] = { ref, scannedAt: new Date().toISOString(), counts: { critical: 0, high: 0, medium: 0, low: 0, fixable: 0 }, vulns: [], ids: [], error: (err instanceof Error ? err.message : String(err)).slice(0, 300) };
      }
      this.progress = { done: (this.progress?.done ?? 0) + 1, total: todo.length };
      // Save as we go, so a long run shows partial results and survives a restart.
      await this.settings.set(RESULTS_KEY, { lastRunAt: stored.lastRunAt, results: { ...stored.results, ...results }, patched } satisfies Stored);
    }
    // Drop digests nothing runs any more.
    await this.settings.set(RESULTS_KEY, { lastRunAt: new Date().toISOString(), results, patched } satisfies Stored);
    const failed = Object.values(results).filter((r) => r.error).length;
    void this.logging.info('topology', `Image CVE scan: ${todo.length} image(s) scanned${failed ? `, ${failed} failed` : ''}`);
  }

  private cacheDir(): string {
    for (const d of [process.env.TRIVY_CACHE_DIR, '/data/trivy', join(tmpdir(), 'cerebro-trivy')]) {
      if (!d) continue;
      try {
        mkdirSync(d, { recursive: true });
        return d;
      } catch {
        /* try the next one */
      }
    }
    return join(tmpdir(), 'cerebro-trivy');
  }

  private trivy(args: string[], cacheDir: string): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(
        process.env.TRIVY_BIN || 'trivy',
        args,
        { timeout: SCAN_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, TRIVY_CACHE_DIR: cacheDir, TRIVY_NO_PROGRESS: 'true' } },
        (err, stdout, stderr) => {
          if (err) {
            const code = (err as NodeJS.ErrnoException).code;
            reject(new Error(code === 'ENOENT' ? 'ENOENT: trivy not found' : (stderr || err.message).trim().split('\n').slice(-3).join(' ')));
          } else resolve(stdout);
        },
      );
    });
  }
}

interface TrivyJson {
  Metadata?: {
    OS?: { Family?: string; Name?: string; EOSL?: boolean };
    ImageConfig?: { config?: { Labels?: Record<string, string> | null; User?: string } };
  };
  Results?: {
    Class?: string;
    Type?: string;
    Vulnerabilities?: { VulnerabilityID?: string; PkgName?: string; InstalledVersion?: string; FixedVersion?: string; Severity?: string; Title?: string; Status?: string }[];
  }[];
}

/**
 * Trivy JSON → counts + the worst CVEs (deduped by CVE + package). Detail is kept for every
 * critical and high CVE (up to KEEP_VULNS) and for every CVE on `kev`, whatever its severity.
 */
export function parseTrivy(ref: string, json: string, kev?: Map<string, unknown> | null): ImageScanResult {
  const j = JSON.parse(json || '{}') as TrivyJson;
  const seen = new Map<string, ImageVuln>();
  for (const r of j.Results ?? []) {
    const cls = r.Class === 'os-pkgs' ? 'os' : r.Class === 'lang-pkgs' ? 'lang' : undefined;
    for (const v of r.Vulnerabilities ?? []) {
      if (!v.VulnerabilityID) continue;
      const key = `${v.VulnerabilityID}|${v.PkgName}`;
      if (seen.has(key)) continue;
      const sev = (String(v.Severity ?? 'UNKNOWN').toUpperCase() as ImageVuln['severity']) in SEV_ORDER ? (String(v.Severity).toUpperCase() as ImageVuln['severity']) : 'UNKNOWN';
      seen.set(key, {
        id: v.VulnerabilityID, pkg: v.PkgName ?? '?', installed: v.InstalledVersion ?? '?', fixed: v.FixedVersion || undefined, severity: sev, title: v.Title?.slice(0, 160),
        ...(cls ? { cls } : {}), ...(r.Type ? { type: r.Type } : {}), ...(v.Status ? { status: v.Status } : {}),
      });
    }
  }
  const labels = j.Metadata?.ImageConfig?.config?.Labels ?? {};
  const os = j.Metadata?.OS?.Family ? { family: j.Metadata.OS.Family, name: j.Metadata.OS.Name ?? '', ...(j.Metadata.OS.EOSL ? { eosl: true } : {}) } : undefined;
  const isKev = (v: ImageVuln) => !!kev?.has(v.id.toUpperCase());
  const all = [...seen.values()];
  const count = (s: string) => all.filter((v) => v.severity === s).length;
  const appVersion = labels['org.opencontainers.image.version']?.slice(0, 80);
  const source = labels['org.opencontainers.image.source']?.slice(0, 300);
  const user = j.Metadata?.ImageConfig?.config?.User?.trim().slice(0, 64);
  return {
    ref,
    v: SCAN_FORMAT,
    scannedAt: new Date().toISOString(),
    ...(os ? { os } : {}),
    ...(appVersion ? { appVersion } : {}),
    ...(source && /^https?:\/\//.test(source) ? { source } : {}),
    ...(user ? { user } : {}),
    counts: { critical: count('CRITICAL'), high: count('HIGH'), medium: count('MEDIUM'), low: count('LOW'), fixable: all.filter((v) => v.fixed).length },
    // Detail for the worst ones (fixable first) plus every known-exploited one; `ids` keeps every CVE for the KEV check.
    vulns: [
      ...all
        .filter((v) => (v.severity === 'CRITICAL' || v.severity === 'HIGH') && !isKev(v))
        .sort((a, b) => SEV_ORDER[a.severity] - SEV_ORDER[b.severity] || Number(!a.fixed) - Number(!b.fixed) || a.id.localeCompare(b.id))
        .slice(0, KEEP_VULNS),
      ...all.filter(isKev),
    ].sort((a, b) => SEV_ORDER[a.severity] - SEV_ORDER[b.severity] || Number(!a.fixed) - Number(!b.fixed) || a.id.localeCompare(b.id)),
    ids: [...new Set(all.map((v) => v.id))].sort(),
  };
}
