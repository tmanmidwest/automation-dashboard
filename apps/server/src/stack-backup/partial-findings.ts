import type { PostureFinding } from '@cerebro/shared';
import { describeUnreadablePath } from './restic-cli';
import { localDay } from '../common/timezone';

/** One stack whose latest backup came back `partial`. */
export interface PartialBackupIn {
  policyId: string;
  stackName: string;
  hostName: string;
  /** How many paths restic could not read, and the first few (already made readable). */
  unreadableCount: number;
  sample: string[];
  /** When that run finished. */
  at: Date | null;
}

export const PARTIAL_FINDING_ID = 'stack-backup-partial';

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * The Posture finding for stacks whose latest backup is missing files (restic exit 3).
 * One finding, one affected item per stack, so snoozing one stack (a socket nobody
 * needs back) leaves the others open. Pure; it clears once the next run is clean.
 */
export function partialBackupFindings(rows: PartialBackupIn[]): PostureFinding[] {
  if (!rows.length) return [];
  return [{
    id: PARTIAL_FINDING_ID,
    severity: 'medium',
    category: 'backups',
    title: `${plural(rows.length, 'stack’s latest backup is', 'stacks’ latest backups are')} missing files`,
    why: 'The backup saved a snapshot, but restic could not read some files (permission denied, a socket, a file locked mid-write). ' +
      'Those files are not in the snapshot, so a restore will not bring them back — often a live database captured without stopping it.',
    fix: 'Open the run on Stack Backups to see which paths. Fix their permissions, set the backup to stop the stack or add a dump hook for databases, ' +
      'or exclude paths you never need back (sockets, caches) and accept this here.',
    affected: rows.map((r) => ({
      label: `${r.hostName}/${r.stackName}`,
      note: [
        `${plural(r.unreadableCount, 'path')} unreadable`,
        r.sample.length ? `e.g. ${r.sample.slice(0, 2).join(', ')}` : null,
        r.at ? `since ${localDay(r.at)}` : null,
      ].filter(Boolean).join(' · '),
      url: `/backups?tab=stacks&q=${encodeURIComponent(r.stackName)}`,
    })),
    source: 'Stack Backups',
    hosts: [...new Set(rows.map((r) => r.hostName))],
  }];
}

/** Minimal Prisma surface loadPartialBackups reads (keeps this file free of Nest). */
interface PartialDb {
  stackBackupPolicy: {
    findMany(args: { where: { enabled: boolean; lastStatus: string }; select: { id: true; stackName: true; connectorInstanceId: true } }):
      Promise<{ id: string; stackName: string; connectorInstanceId: string }[]>;
  };
  stackBackupRun: {
    findFirst(args: { where: { policyId: string; status: string }; orderBy: { startedAt: 'desc' }; select: { unreadable: true; unreadableCount: true; finishedAt: true } }):
      Promise<{ unreadable: unknown; unreadableCount: number | null; finishedAt: Date | null } | null>;
  };
  connectorInstance: {
    findMany(args: { where: { id: { in: string[] } }; select: { id: true; name: true } }): Promise<{ id: string; name: string }[]>;
  };
}

/** Enabled stack backups whose latest run is `partial`, with what that run could not read. */
export async function loadPartialBackups(db: PartialDb): Promise<PartialBackupIn[]> {
  const policies = await db.stackBackupPolicy.findMany({
    where: { enabled: true, lastStatus: 'partial' },
    select: { id: true, stackName: true, connectorInstanceId: true },
  });
  if (!policies.length) return [];
  const hosts = new Map((await db.connectorInstance.findMany({
    where: { id: { in: [...new Set(policies.map((p) => p.connectorInstanceId))] } },
    select: { id: true, name: true },
  })).map((h) => [h.id, h.name]));
  const out: PartialBackupIn[] = [];
  for (const p of policies) {
    const run = await db.stackBackupRun.findFirst({
      where: { policyId: p.id, status: 'partial' },
      orderBy: { startedAt: 'desc' },
      select: { unreadable: true, unreadableCount: true, finishedAt: true },
    });
    const list = Array.isArray(run?.unreadable) ? (run!.unreadable as { path?: unknown }[]) : [];
    const sample = list.map((u) => (typeof u?.path === 'string' ? describeUnreadablePath(u.path) : '')).filter(Boolean);
    out.push({
      policyId: p.id,
      stackName: p.stackName,
      hostName: hosts.get(p.connectorInstanceId) ?? p.connectorInstanceId,
      unreadableCount: Math.max(run?.unreadableCount ?? 0, sample.length, 1),
      sample: sample.slice(0, 5),
      at: run?.finishedAt ?? null,
    });
  }
  return out;
}
