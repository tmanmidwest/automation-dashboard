import type { DockerFleet, FleetStack, ReplicatorImageStatus, ReplicatorImageUpdate } from '@cerebro/shared';

/**
 * Published-image news for an App Replicator deployment, read from the Docker Fleet
 * snapshot (the Docker connector's registry check, cached and refreshed by Fleet).
 * The Replicator's own check only follows Git commits; this is how a newer
 * `ghcr.io/…:latest` (or any registry image) shows up on the Replicator page.
 * See docs/app-replicator.md#update-checks.
 */

/** The Fleet stack for a deployment: linked by deployment id, else by host + compose project. */
export function fleetStackFor(fleet: DockerFleet | null | undefined, d: { id: string; dockerInstanceId: string; project: string }): FleetStack | undefined {
  const host = fleet?.hosts?.find((h) => h.instanceId === d.dockerInstanceId);
  if (!host) return undefined;
  return host.stacks.find((s) => s.replicator?.deploymentId === d.id) ?? host.stacks.find((s) => s.id === d.project);
}

/** Summarise one stack's member image states (null when Fleet has no update data for it). */
export function imageStatusFrom(stack: FleetStack | undefined): ReplicatorImageStatus | undefined {
  if (!stack) return undefined;
  const updates: ReplicatorImageUpdate[] = [];
  let checkedAt: string | undefined;
  let seen = 0;
  for (const m of stack.members) {
    const u = m.update;
    if (!u) continue;
    seen++;
    if (u.checkedAt && (!checkedAt || u.checkedAt > checkedAt)) checkedAt = u.checkedAt;
    const base = { container: m.name, ...(m.service ? { service: m.service } : {}), image: m.image, ...(u.registry ? { registry: u.registry } : {}), ...(u.notesUrl ? { notesUrl: u.notesUrl } : {}) };
    // Fleet folds a moved base into `source` when the Git repo moved too; unfold it here,
    // since the Replicator shows the Git side separately.
    if (u.kind === 'pull') {
      updates.push({
        kind: 'pull', ...base,
        ...(u.current?.version ? { currentVersion: u.current.version } : {}),
        ...(u.available?.version ? { availableVersion: u.available.version } : {}),
        ...(u.available?.created ? { availableCreated: u.available.created } : {}),
      });
    } else if (u.kind === 'base' || (u.kind === 'source' && u.base?.moved)) {
      updates.push({ kind: 'base', ...base, ...(u.base?.ref ? { baseRef: u.base.ref } : {}) });
    } else if (u.kind === 'unknown') {
      updates.push({ kind: 'unknown', ...base, ...(u.reason ? { reason: u.reason } : {}) });
    }
    if (u.newer) {
      updates.push({ kind: 'newer', ...base, newerTag: u.newer.tag, ...(u.current?.version ? { currentVersion: u.current.version } : {}) });
    }
  }
  if (!seen) return undefined;
  return { ...(checkedAt ? { checkedAt } : {}), containers: seen, updates };
}

/**
 * The same status, marked as waiting for Fleet to look again: the snapshot predates the
 * deployment's last change, so its updates are about containers that were just replaced.
 */
export function pendingImages(s: ReplicatorImageStatus | undefined): ReplicatorImageStatus {
  return { pending: true, ...(s?.checkedAt ? { checkedAt: s.checkedAt } : {}), containers: s?.containers ?? 0, updates: [] };
}

/** True when a redeploy would bring in a newer published image (pull or rebuilt base). */
export function hasImageUpdate(s: ReplicatorImageStatus | undefined): boolean {
  return !!s?.updates.some((u) => u.kind === 'pull' || u.kind === 'base');
}
