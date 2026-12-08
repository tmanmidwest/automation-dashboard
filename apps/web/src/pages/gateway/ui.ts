/** Shared look for the MCP Gateway tabs (layered dark panels, like App Replicator). */
export const panelCls = 'rounded-2xl border border-surface-border bg-surface shadow-panel';
export const stripCls = 'px-5 py-2.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground bg-surface-strip border-b border-surface-border first:rounded-t-2xl';
export const rowCls = 'flex items-center gap-4 px-5 py-3 border-b border-surface-border/60 last:border-b-0';
export const selectCls = 'mt-1 w-full h-9 rounded-md border border-input bg-background/60 px-2 text-sm';
export const sectionTitleCls = 'text-xs font-semibold uppercase tracking-wider text-muted-foreground';

export const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : 'never');

/** "3 min ago" style, for call times. */
export function ago(iso: string | null): string {
  if (!iso) return 'never';
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
}
