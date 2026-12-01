import { decodeTags } from './restic-cli';

/** A stack's snapshots whose producing policy has been deleted. */
export interface OrphanGroup {
  hostId: string;
  stackName: string;
  /** The deleted policies' ids, each one a `policy:<id>` tag on the snapshots. */
  policyIds: string[];
}

/**
 * Find snapshots that nightly retention would otherwise never touch: ones tagged
 * `policy:<id>` where that policy no longer exists. Stack Migrate makes these on
 * every move (it captures through a scratch policy and deletes it afterwards), and
 * deleting a stack backup leaves its history the same way.
 *
 * Grouped per Docker host + stack so each stack keeps its own N snapshots — the
 * repository path is `/data` for every direct backup, so restic's host,paths
 * grouping alone would lump all stacks on one host together. Snapshots without a
 * policy tag (a restore's pre-restore safety copy) are never included.
 */
export function orphanRetentionGroups(
  snapshots: { tags: string[] }[],
  livePolicyIds: ReadonlySet<string>,
): OrphanGroup[] {
  const groups = new Map<string, OrphanGroup>();
  for (const snap of snapshots) {
    const t = decodeTags(snap.tags);
    if (t.preRestore || !t.policyId || !t.hostId || !t.stackName) continue;
    if (livePolicyIds.has(t.policyId)) continue;
    const key = `${t.hostId}\u0000${t.stackName}`;
    let g = groups.get(key);
    if (!g) {
      g = { hostId: t.hostId, stackName: t.stackName, policyIds: [] };
      groups.set(key, g);
    }
    if (!g.policyIds.includes(t.policyId)) g.policyIds.push(t.policyId);
  }
  return [...groups.values()];
}
