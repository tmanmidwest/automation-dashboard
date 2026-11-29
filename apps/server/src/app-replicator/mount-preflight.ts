import type { ReplicatorMount } from '@cerebro/shared';
import { shellQuote } from '../connectors/docker/docker-ssh';

/** Unique host paths of the bind mounts (named volumes are created by Docker). */
export function bindSources(mounts: ReplicatorMount[]): string[] {
  return [...new Set(mounts.filter((m) => m.type === 'bind' && m.source).map((m) => m.source))];
}

/**
 * One SSH command that prints `MISSING <index>` for each path that doesn't exist.
 * Indexes instead of echoing paths, so paths with spaces or odd characters parse
 * safely.
 */
export function missingPathsCommand(sources: string[]): string {
  return sources.map((s, i) => `[ -e ${shellQuote(s)} ] || echo MISSING ${i}`).join('; ') + '; true';
}

export function parseMissingPaths(stdout: string, sources: string[]): string[] {
  const out: string[] = [];
  for (const line of stdout.split('\n')) {
    const m = /^MISSING (\d+)\s*$/.exec(line.trim());
    if (!m) continue;
    const src = sources[Number(m[1])];
    if (src != null && !out.includes(src)) out.push(src);
  }
  return out;
}
