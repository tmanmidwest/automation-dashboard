import { Injectable } from '@nestjs/common';
import type { ImageFix, ImageFixCandidateKind } from '@cerebro/shared';
import { SettingsService } from '../settings/settings.service';
import { LoggingService } from '../logging/logging.service';
import { NotificationsService } from '../notifications/notifications.service';
import { listTags, remoteDigest } from '../connectors/docker/docker-registry';
import { ImageScanService } from './image-scan.service';
import { judge, parseTag, pickCandidates, releaseProbes, scanKey, type CandidateStore, type StoredCheck } from './fix-candidates';

/**
 * Phase 2 of fix cards (docs/act-now.md#verifying-a-fix): before you update, scan the newer
 * images (same tag rebuilt, newer patch/minor, next major) with Trivy and compare them with what
 * runs. Only cards with a known-exploited or critical CVE are checked, at most MAX_PER_PASS per
 * pass, each again after a day or when its containers change. When an image that had no fixing
 * candidate gets one, the "Image fix published" alert goes out.
 */

const STORE_KEY = 'posture.imageScan.candidates';
const RECHECK_MS = 24 * 3600_000;
/** A failed check (registry or Trivy) is retried sooner. */
const RETRY_MS = 6 * 3600_000;
/** Reuse a candidate's scan this long (the CVE database moves, the image doesn't). */
const SCAN_TTL_MS = 3 * 86_400_000;
const MAX_PER_PASS = 10;

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

@Injectable()
export class CandidateScanService {
  constructor(
    private readonly settings: SettingsService,
    private readonly logging: LoggingService,
    private readonly notifications: NotificationsService,
    private readonly imageScan: ImageScanService,
  ) {}

  private pass: Promise<boolean> | null = null;
  private active = new Set<string>();

  async stored(): Promise<CandidateStore> {
    const s = await this.settings.get<CandidateStore>(STORE_KEY).catch(() => null);
    return { byKey: s?.byKey ?? {}, scans: s?.scans ?? {} };
  }

  /** Card keys being checked now. */
  checking(): Set<string> {
    return new Set(this.active);
  }

  /** Which cards are worth checking: something known-exploited or critical, and a tag to look up. */
  static wanted(f: ImageFix): boolean {
    // No tag: pinned by digest, or Docker shows only the old image id. Nothing to look up.
    if (!f.tag) return false;
    return f.counts.kev > 0 || f.vulns.some((v) => v.severity === 'CRITICAL');
  }

  /**
   * Check the cards that are due (or `keys`, forced). Runs one pass at a time; a second call while
   * one runs waits for it. Resolves true when anything was stored, so the caller can rebuild.
   */
  refresh(fixes: ImageFix[], isKev: (id: string) => boolean, opts: { keys?: string[] } = {}): Promise<boolean> {
    if (this.pass) return this.pass.then(() => (opts.keys ? this.refresh(fixes, isKev, opts) : false));
    this.pass = this.run(fixes, isKev, opts).finally(() => { this.pass = null; });
    return this.pass;
  }

  private async run(fixes: ImageFix[], isKev: (id: string) => boolean, opts: { keys?: string[] }): Promise<boolean> {
    if (!(await this.imageScan.enabled())) return false;
    const store = await this.stored();
    const now = Date.now();
    const runningOf = (f: ImageFix) => [...new Set(f.containers.map((c) => c.digest))].sort();
    const due = (f: ImageFix) => {
      const s = store.byKey[f.key];
      if (!s) return true;
      const running = runningOf(f);
      if (s.running.length !== running.length || !s.running.every((d) => running.includes(d))) return true;
      const failed = s.candidates.length > 0 && s.candidates.every((c) => c.error);
      return now - new Date(s.checkedAt).getTime() > (failed ? RETRY_MS : RECHECK_MS);
    };
    const todo = opts.keys
      ? fixes.filter((f) => opts.keys!.includes(f.key) && f.tag)
      : fixes.filter((f) => CandidateScanService.wanted(f) && due(f)).slice(0, MAX_PER_PASS);
    if (!todo.length) return false;

    const before = new Map(todo.map((f) => [f.key, store.byKey[f.key]?.status]));
    for (const f of todo) {
      this.active.add(f.key);
      try {
        store.byKey[f.key] = await this.checkOne(f, store, runningOf(f));
      } catch (err) {
        store.byKey[f.key] = { checkedAt: new Date().toISOString(), running: runningOf(f), candidates: [], note: `The check failed: ${msg(err)}` };
      } finally {
        this.active.delete(f.key);
      }
      // What the card would show now, for the alert and for the next pass.
      const currentIds = new Set(f.vulns.map((v) => v.id.toUpperCase()));
      const verdict = judge({ stored: store.byKey[f.key], scans: store.scans, running: runningOf(f), vulns: f.vulns, kevWithoutDetail: f.kevWithoutDetail, currentIds, isKev });
      store.byKey[f.key].status = verdict.status;
      const was = before.get(f.key);
      if ((was === 'none' || was === 'no-candidates') && (verdict.status === 'verified' || verdict.status === 'partial')) {
        const best = verdict.candidates[verdict.best ?? 0];
        await this.notifications
          .dispatchAlert('docker.image_fix_available', {
            title: `Fix published for ${f.image}`,
            body: `${best.ref} ${verdict.status === 'verified' ? 'clears every' : `clears ${best.clears.length} of the`} known-exploited and critical CVE${best.clears.length + best.remains.length === 1 ? '' : 's'} on ${f.image} (${f.containers.length} container${f.containers.length === 1 ? '' : 's'} on ${f.hosts.join(', ')}). Cerebro scanned it before telling you. Open Act Now to update.`,
            dedupeKey: `image-fix:${f.key}:${best.digest ?? best.tag}`,
            facts: [
              { label: 'Image', value: f.image },
              { label: 'Update to', value: best.ref },
              { label: 'Clears', value: `${best.clears.length} of ${best.clears.length + best.remains.length} known-exploited/critical CVE${best.clears.length + best.remains.length === 1 ? '' : 's'}` },
              { label: 'Containers', value: String(f.containers.length) },
            ],
            chips: f.hosts,
          })
          .catch(() => undefined);
      }
      await this.save(store);
    }

    // Drop candidate scans no card points at any more.
    const used = new Set(Object.values(store.byKey).flatMap((s) => s.candidates.filter((c) => c.digest).map((c) => scanKey(c.ref, c.digest!))));
    for (const k of Object.keys(store.scans)) if (!used.has(k)) delete store.scans[k];
    const live = new Set(fixes.map((f) => f.key));
    if (!opts.keys) for (const k of Object.keys(store.byKey)) if (!live.has(k)) delete store.byKey[k];
    await this.save(store);
    void this.logging.info('topology', `Fix check: ${todo.length} image${todo.length === 1 ? '' : 's'} checked for a newer image that clears their CVEs.`);
    return true;
  }

  private async checkOne(f: ImageFix, store: CandidateStore, running: string[]): Promise<StoredCheck> {
    const tagRef = `${f.repo}:${f.tag}`;
    const remote = await remoteDigest(tagRef);
    const runningShas = running.map((d) => d.slice(d.indexOf('@') + 1));
    const rebuild = !!remote && !runningShas.includes(remote);
    // Listed for non-version tags too ("latest"): the release probes below need them.
    const tags = await listTags(tagRef);
    const picks = pickCandidates(f.tag, tags ?? [], rebuild);

    const candidates: StoredCheck['candidates'] = [];
    for (const p of picks) {
      const ref = `${f.repo}:${p.tag}`;
      const digest = p.kind === 'rebuild' ? remote! : await remoteDigest(ref);
      if (!digest) {
        candidates.push({ kind: p.kind as ImageFixCandidateKind, tag: p.tag, ref, error: 'The registry did not return this tag.' });
        continue;
      }
      const key = scanKey(ref, digest);
      const have = store.scans[key];
      if (!have || have.error || Date.now() - new Date(have.scannedAt).getTime() > SCAN_TTL_MS) {
        try {
          store.scans[key] = await this.imageScan.scanRemote(key);
        } catch (err) {
          store.scans[key] = { ref: key, scannedAt: new Date().toISOString(), counts: { critical: 0, high: 0, medium: 0, low: 0, fixable: 0 }, vulns: [], ids: [], error: msg(err).slice(0, 300) };
        }
      }
      candidates.push({ kind: p.kind, tag: p.tag, ref, digest, ...(store.scans[key].error ? { error: store.scans[key].error } : {}) });
    }

    // Which other tags are this very image, and what's newer but not stable yet: lets the card say
    // "latest is the same image as 2.5.312" instead of suggesting a tag change that changes nothing.
    const release: Pick<StoredCheck, 'aliases' | 'newestStable' | 'prerelease'> = {};
    if (tags?.length) {
      const r = releaseProbes(f.tag!, tags);
      const aliases: string[] = [];
      for (const t of r.probes) {
        const d = await remoteDigest(`${f.repo}:${t}`).catch(() => null);
        if (d && runningShas.includes(d)) aliases.push(t);
      }
      if (aliases.length) release.aliases = aliases;
      if (r.newestStable) release.newestStable = r.newestStable;
      if (r.prerelease) release.prerelease = r.prerelease;
    }

    const note = picks.length
      ? undefined
      : tags === null
        ? `Cerebro couldn't list the tags for ${f.repo}${remote ? '' : ' or read its registry'} (a private registry, or a registry that doesn't allow it).`
        : !parseTag(f.tag!)
          ? `The registry has nothing newer for ${tagRef} than what runs, and "${f.tag}" isn't a version tag, so there's no newer release line to look in.`
          : `The registry has nothing newer than ${tagRef} in the same release line.`;
    return { checkedAt: new Date().toISOString(), running, candidates, ...release, ...(note ? { note } : {}) };
  }

  private async save(store: CandidateStore): Promise<void> {
    await this.settings.set(STORE_KEY, store).catch(() => undefined);
  }
}
