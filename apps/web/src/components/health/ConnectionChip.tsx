import type { AgentConnectionDto } from '@cerebro/shared';
import { Lock, LockOpen } from 'lucide-react';
import { cn } from '@/lib/utils';

/**
 * How an agent reaches Cerebro: encrypted (wss/https) or not (docs/fabric-remote-access.md#encrypted-connection).
 * `compact` shows only the warning chip (nothing for an encrypted link), for busy rows.
 */
export function ConnectionChip({ c, compact }: { c?: AgentConnectionDto | null; compact?: boolean }) {
  if (!c || c.secure == null) return null;
  const title = [c.via, c.peer ? `seen from ${c.peer}` : null, c.urlScheme ? `agent URL ${c.urlScheme}://` : null].filter(Boolean).join(' · ');
  if (c.secure) {
    if (compact) return null;
    return (
      <span className="inline-flex items-center gap-1 text-emerald-400" title={title}>
        <Lock className="h-3 w-3" /> Encrypted{c.via ? ` · ${c.via}` : ''}
      </span>
    );
  }
  return (
    <span
      className={cn('inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium bg-red-500/15 text-red-400 ring-1 ring-red-500/30')}
      title={`Not encrypted: ${title}. Point CEREBRO_URL at Cerebro's https:// address.`}
    >
      <LockOpen className="h-3 w-3" /> Unencrypted
    </span>
  );
}

/** One-line text for fact lists. */
export function connectionText(c?: AgentConnectionDto | null): string | undefined {
  if (!c || c.secure == null) return undefined;
  const bits = [c.secure ? 'Encrypted' : 'NOT encrypted', c.via, c.peer ? `from ${c.peer}` : null];
  return bits.filter(Boolean).join(' · ');
}
