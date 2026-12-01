/**
 * The canary handoff (docs/cerebro-plumbing.md): update the Docker socket proxy that
 * Cerebro talks THROUGH without ever depending on it during the swap.
 *
 *   1. Keep the old image (rollback tag), probe the current proxy.
 *   2. Pull the new image, start it as a canary on a spare port, probe it.
 *      → the verdict. A check stops here and puts everything back.
 *   3. Recreate the real proxy THROUGH the canary (so the recreate's own rollback
 *      works), probe it on the real port; on failure retag the old image and
 *      recreate again, through the canary.
 *   4. Remove the canary through the real proxy once it answers. If it never does,
 *      the canary is left running as the way back into the host.
 *
 * Every Docker call names which path it uses: `primary` (the connector's endpoint,
 * through the proxy being updated) or `canary`. Pure orchestration over a small
 * Docker interface, so it is tested with a fake host.
 */

import type { DockerApi } from '../connectors/docker/docker-api';
import { splitImageRef, userConfig } from '../connectors/docker/docker-api';
import {
  VERSION_LABEL,
  allReadsPass,
  canaryName,
  canarySpec,
  contractProbes,
  droppedFlags,
  judge,
  probePassed,
  regressions,
  rollbackTag,
  type ProbeResult,
  type Verdict,
} from './plumbing-logic';

export type DockerLike = Pick<
  DockerApi,
  | 'inspectContainerFull'
  | 'inspectImage'
  | 'inspectImageConfig'
  | 'pullImage'
  | 'tagImage'
  | 'createContainer'
  | 'startContainer'
  | 'removeContainer'
  | 'renameContainer'
  | 'listContainers'
  | 'recreateContainer'
  | 'probeStatus'
>;

export interface HandoffDeps {
  primary: DockerLike;
  canary: DockerLike;
  endpointPort: string;
  canaryPort: number;
  say: (line: string) => void;
  signal?: AbortSignal;
  /** Waits; injectable so tests don't sleep. */
  sleep?: (ms: number) => Promise<void>;
  /** How long the real proxy gets to answer after the swap (default 30s). */
  verifyMs?: number;
}

export type HandoffStatus =
  | 'current' // already on the newest image: nothing to do
  | 'checked' // check only: verdict recorded, nothing changed
  | 'needs-confirm' // verdict Needs review and the caller didn't accept it
  | 'blocked' // verdict Blocked: nothing changed
  | 'updated' // swapped and verified
  | 'rolled-back' // swapped, failed verification, previous image restored and verified
  | 'failed'; // something went wrong; message says what state the host is in

export interface HandoffResult {
  status: HandoffStatus;
  ok: boolean;
  message: string;
  verdict?: Verdict;
  reasons?: string[];
  fromImageId?: string;
  toImageId?: string;
  oldVersion?: string | null;
  newVersion?: string | null;
  /** True when the canary was left running because the real proxy never answered. */
  canaryLeftRunning?: boolean;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function runProbes(api: DockerLike): Promise<ProbeResult[]> {
  const defs = contractProbes();
  const out: ProbeResult[] = [];
  for (const d of defs) {
    const status = await api.probeStatus(d.method, d.path, d.body, d.timeoutMs);
    out.push({ id: d.id, label: d.label, status, ok: probePassed(d, status) });
  }
  return out;
}

/** Poll until every read probe passes, up to `ms`. Returns the last results. */
async function waitHealthy(api: DockerLike, ms: number, sleep: (ms: number) => Promise<void>): Promise<ProbeResult[]> {
  const until = Date.now() + ms;
  let last: ProbeResult[] = [];
  for (;;) {
    // A cheap ping first; the full probe only once it answers.
    if ((await api.probeStatus('GET', '/_ping', undefined, 5000)) === 200) {
      last = await runProbes(api);
      if (allReadsPass(last)) return last;
    }
    if (Date.now() >= until) return last;
    await sleep(1500);
  }
}

function versionOf(img: { Config?: { Labels?: Record<string, string> | null } } | null): string | null {
  return img?.Config?.Labels?.[VERSION_LABEL] ?? null;
}

/**
 * Evaluate (and with `apply`, perform) a guarded update of the proxy `proxyId`.
 * `acceptReview` lets a Needs-review verdict proceed (the person confirmed it).
 */
export async function guardedProxyUpdate(
  deps: HandoffDeps,
  proxyId: string,
  opts: { apply: boolean; acceptReview?: boolean },
): Promise<HandoffResult> {
  const { primary, canary, say } = deps;
  const sleep = deps.sleep ?? realSleep;

  const info = await primary.inspectContainerFull(proxyId);
  const name = String(info.Name ?? '').replace(/^\//, '');
  const imageRef = String(info.Config?.Image ?? '');
  const oldImageId = String(info.Image ?? '');
  if (!name || !imageRef || !oldImageId) throw new Error('Could not read the proxy container\'s name and image.');
  if (imageRef.includes('@')) {
    return { status: 'current', ok: true, message: `${name} is pinned to a digest (${imageRef}). Change the pin on the host to update it.` };
  }
  const { name: repo, tag } = splitImageRef(imageRef);
  const oldImage = await primary.inspectImage(oldImageId).catch(() => null);
  const oldImageConfig = await primary.inspectImageConfig(oldImageId).catch(() => null);

  // 1. Keep the old image reachable by name, so a later prune can't take the way back.
  const rb = rollbackTag(imageRef, oldImageId);
  await primary.tagImage(oldImageId, rb.repo, rb.tag).catch(() => say('Could not add the rollback tag; continuing (the old image is still in use).'));

  say(`Checking what works through the current proxy (${name})…`);
  const before = await runProbes(primary);
  if (!allReadsPass(before)) {
    return { status: 'failed', ok: false, message: `The current proxy ${name} is not answering every read call (${before.filter((r) => !r.ok).map((r) => r.label).join(', ')}). Fix that before updating it.` };
  }

  // 2. Pull the new image (through the current proxy, which still works).
  say(`Pulling ${imageRef}…`);
  await primary.pullImage(imageRef, () => { /* quiet */ }, deps.signal);
  const newImage = await primary.inspectImage(imageRef);
  const newImageId = String(newImage.Id ?? '');
  const oldVersion = versionOf(oldImage);
  const newVersion = versionOf(newImage);
  if (!newImageId || newImageId === oldImageId) {
    return { status: 'current', ok: true, message: `${name} already runs the newest ${imageRef}.`, fromImageId: oldImageId, toImageId: oldImageId, oldVersion, newVersion };
  }
  const newImageConfig = await primary.inspectImageConfig(newImageId).catch(() => null);

  /** Point the tag back at the image the proxy runs, so `docker compose up` on the host can't pick the new one up. */
  const restoreTag = async (api: DockerLike) => {
    await api.tagImage(oldImageId, repo, tag).catch(() => say(`Could not point ${imageRef} back at the previous image.`));
  };

  // The canary. Clear a leftover from an interrupted run first.
  const cName = canaryName(name);
  await primary.removeContainer(cName).catch(() => { /* none */ });
  const spec = canarySpec({
    inspect: info as unknown as Parameters<typeof canarySpec>[0]['inspect'],
    operatorConfig: userConfig((info.Config ?? {}) as Record<string, unknown>, oldImageConfig, info.Id ?? proxyId),
    image: newImageId,
    endpointPort: deps.endpointPort,
    canaryPort: deps.canaryPort,
  });
  if (!spec.body) {
    await restoreTag(primary);
    return { status: 'failed', ok: false, message: `Can't run a test copy of ${name}: ${spec.error}`, fromImageId: oldImageId, toImageId: newImageId, oldVersion, newVersion };
  }

  let canaryId: string | null = null;
  let canaryStarted = false;
  let canaryError: string | undefined;
  let canaryResults: ProbeResult[] = [];
  try {
    say(`Starting the new image as a test proxy on port ${deps.canaryPort}…`);
    canaryId = await primary.createContainer(cName, spec.body);
    await primary.startContainer(canaryId);
    canaryResults = await waitHealthy(canary, 20_000, sleep);
    canaryStarted = canaryResults.length > 0;
    if (!canaryStarted) canaryError = `nothing answered on port ${deps.canaryPort} within 20s`;
  } catch (err) {
    canaryError = err instanceof Error ? err.message : String(err);
  }

  const verdict = judge({
    canaryStarted,
    canaryError,
    before,
    canary: canaryResults,
    droppedFlags: droppedFlags(info.Config?.Env, oldImageConfig?.Env, newImageConfig?.Env),
    oldVersion,
    newVersion,
  });
  say(`Verdict: ${verdict.verdict}. ${verdict.reasons.join(' ')}`);
  const base = { verdict: verdict.verdict, reasons: verdict.reasons, fromImageId: oldImageId, toImageId: newImageId, oldVersion, newVersion };

  const stopHere = async (status: HandoffStatus, message: string, ok: boolean): Promise<HandoffResult> => {
    if (canaryId) await primary.removeContainer(canaryId).catch(() => say('Could not remove the test proxy; the hourly sweep will.'));
    await restoreTag(primary);
    return { ...base, status, ok, message };
  };

  if (verdict.verdict === 'blocked') return stopHere('blocked', `Update blocked: ${verdict.reasons.join(' ')}`, false);
  if (!opts.apply) return stopHere('checked', `Checked: ${verdict.verdict === 'safe' ? 'safe to update' : 'needs review'}. Nothing was changed.`, true);
  if (verdict.verdict === 'review' && !opts.acceptReview) {
    return stopHere('needs-confirm', `Needs review before updating: ${verdict.reasons.join(' ')}`, false);
  }

  // 3. The swap, through the canary. The tag already points at the new image.
  say('Switching to the test proxy and updating the real one through it…');
  let swappedId: string | null = null;
  try {
    const r = await canary.recreateContainer(proxyId, { pull: false, onProgress: say, verifyMs: 8000 });
    swappedId = r.id;
  } catch (err) {
    // recreateContainer restores the old container itself when the new one won't start.
    await restoreTag(canary);
    const healthy = await waitHealthy(primary, deps.verifyMs ?? 30_000, sleep);
    if (allReadsPass(healthy)) {
      if (canaryId) await primary.removeContainer(canaryId).catch(() => { /* swept later */ });
      return { ...base, status: 'rolled-back', ok: false, message: `The new proxy would not start, so the previous one was put back and answers again. ${err instanceof Error ? err.message : ''}`.trim() };
    }
    return {
      ...base, status: 'failed', ok: false, canaryLeftRunning: true,
      message: `The update failed and the previous proxy is not answering. The test proxy on port ${deps.canaryPort} is left running so Cerebro can still reach this host. ${err instanceof Error ? err.message : ''}`.trim(),
    };
  }

  say(`Checking the updated proxy on port ${deps.endpointPort}…`);
  const after = await waitHealthy(primary, deps.verifyMs ?? 30_000, sleep);
  const lost = regressions(before, after);
  if (allReadsPass(after) && !lost.length) {
    if (canaryId) await primary.removeContainer(canaryId).catch(() => say('Could not remove the test proxy; the hourly sweep will.'));
    return { ...base, status: 'updated', ok: true, message: `Updated ${name}${newVersion ? ` to ${newVersion}` : ''}. Every call Cerebro needs works through it.` };
  }

  // Roll back, still through the canary.
  say(`The updated proxy failed: ${(lost.length ? lost : after.filter((r) => !r.ok)).map((r) => r.label).join(', ') || 'no answer'}. Rolling back…`);
  try {
    await canary.tagImage(oldImageId, repo, tag);
    await canary.recreateContainer(swappedId, { pull: false, onProgress: say, verifyMs: 8000 });
  } catch (err) {
    say(`Rollback recreate failed: ${err instanceof Error ? err.message : err}`);
  }
  const restored = await waitHealthy(primary, deps.verifyMs ?? 30_000, sleep);
  if (allReadsPass(restored) && !regressions(before, restored).length) {
    if (canaryId) await primary.removeContainer(canaryId).catch(() => { /* swept later */ });
    return { ...base, status: 'rolled-back', ok: false, message: `The new image failed its checks on the real port, so ${name} was rolled back to the previous image and answers again.` };
  }
  return {
    ...base, status: 'failed', ok: false, canaryLeftRunning: true,
    message: `The update and the rollback both failed to bring ${name} back on port ${deps.endpointPort}. The test proxy on port ${deps.canaryPort} is left running as the way into this host. On the host, run: docker start ${name} (or docker compose up -d in its folder).`,
  };
}
