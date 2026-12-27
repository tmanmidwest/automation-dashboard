import { ArrowUpCircle, ExternalLink, GitBranch, Package, Tag, HelpCircle, Layers } from 'lucide-react';
import type { ReplicatorApp, ReplicatorDeployment, ReplicatorImageUpdate } from '@cerebro/shared';
import { Button } from '@/components/ui/button';
import { timeAgo } from '@/lib/utils';

/**
 * What a Replicator deployment has waiting: new Git commits (the Replicator's own
 * check), newer published images (Docker Fleet's registry check, e.g. a new
 * ghcr.io/…:latest), a moved base image, and newer release tags. Each line links
 * to where you can read about it, in a new tab. See docs/app-replicator.md#update-checks.
 */

/** A newer image a redeploy would bring in (pull, or a rebuild on a moved base). */
export function hasImageUpdate(d: ReplicatorDeployment): boolean {
  return !!d.images?.updates.some((u) => u.kind === 'pull' || u.kind === 'base');
}

/** Anything the Update button would bring in: new commits or a newer image. */
export function needsUpdate(d: ReplicatorDeployment): boolean {
  return !!d.updateAvailable || hasImageUpdate(d);
}

/** The most specific "read about it" page for the Update button: changes, image notes, then release. */
export function whatsNewUrl(d: ReplicatorDeployment, app?: ReplicatorApp | null): string | undefined {
  return d.links?.changes
    ?? d.images?.updates.find((u) => (u.kind === 'pull' || u.kind === 'base') && u.notesUrl)?.notesUrl
    ?? app?.links?.newerRelease
    ?? undefined;
}

/** One short sentence for the Update button's tooltip and the confirm dialog. */
export function updateSummary(d: ReplicatorDeployment): string {
  const parts: string[] = [];
  if (d.updateAvailable) parts.push(`new code (${d.deployedCommit?.slice(0, 7) ?? '?'} → ${d.availableCommit?.slice(0, 7) ?? 'newer'})`);
  const pulls = d.images?.updates.filter((u) => u.kind === 'pull') ?? [];
  if (pulls.length) parts.push(pulls.length === 1 ? `a newer ${shortImage(pulls[0].image)} image` : `${pulls.length} newer images`);
  const bases = d.images?.updates.filter((u) => u.kind === 'base') ?? [];
  if (bases.length) parts.push(bases.length === 1 ? `a newer ${shortImage(bases[0].baseRef ?? 'base')} base image` : `${bases.length} newer base images`);
  return parts.join(' and ');
}

function shortImage(ref: string): string {
  // "ghcr.io/owner/app:latest" → "owner/app:latest"; keep Docker Hub names as they are.
  return ref.replace(/^[^/]+\.[^/]+\//, '');
}

const ReadMore = ({ href, children }: { href: string; children: React.ReactNode }) => (
  <a href={href} target="_blank" rel="noreferrer noopener"
    className="inline-flex items-center gap-1 text-accent hover:underline whitespace-nowrap">
    {children}<ExternalLink className="h-3 w-3" aria-hidden />
    <span className="sr-only"> (opens in a new tab)</span>
  </a>
);

function imageLine(u: ReplicatorImageUpdate): { icon: React.ReactNode; text: React.ReactNode; tone: string } {
  const who = u.service ? <span className="font-medium text-foreground">{u.service}</span> : <span className="font-mono">{u.container}</span>;
  const img = <span className="font-mono text-xs">{shortImage(u.image)}</span>;
  switch (u.kind) {
    case 'pull':
      return {
        icon: <Package className="h-4 w-4" />, tone: 'text-amber-400',
        text: <>{who}: newer {img} image{u.registry ? ` on ${u.registry}` : ''}
          {u.currentVersion || u.availableVersion ? <> ({u.currentVersion ?? '?'} → {u.availableVersion ?? 'newer'})</> : null}
          {u.availableCreated ? <>, published {new Date(u.availableCreated).toLocaleDateString()}</> : null}. Update pulls it.</>,
      };
    case 'base':
      return {
        icon: <Layers className="h-4 w-4" />, tone: 'text-amber-400',
        text: <>{who}: built here from <span className="font-mono text-xs">{u.baseRef ?? 'a base image'}</span>, which has a newer copy. Update rebuilds on it.</>,
      };
    case 'newer':
      return {
        icon: <Tag className="h-4 w-4" />, tone: 'text-sky-400',
        text: <>{who}: {img} is pinned, and <span className="font-mono text-xs">{u.newerTag}</span> is out. Change the tag in the compose file to move to it.</>,
      };
    default:
      return {
        icon: <HelpCircle className="h-4 w-4" />, tone: 'text-muted-foreground',
        text: <>{who}: couldn't check {img}{u.reason ? ` (${u.reason})` : ''}.</>,
      };
  }
}

/** The "What's new" block in the deployment panel. Renders nothing when there's nothing to say. */
export function UpdateNews({ d, app, canWrite, onSwitchRelease }: {
  d: ReplicatorDeployment; app: ReplicatorApp | null; canWrite: boolean;
  onSwitchRelease?: (app: ReplicatorApp, tag: string) => void;
}) {
  const imgs = d.images?.updates ?? [];
  const release = app?.newerRelease ?? null;
  const any = d.updateAvailable || imgs.length > 0 || !!release;
  const Row = ({ icon, tone, children }: { icon: React.ReactNode; tone: string; children: React.ReactNode }) => (
    <li className="flex items-start gap-2.5 py-2 border-b border-surface-border/60 last:border-b-0 text-sm">
      <span className={`mt-0.5 shrink-0 ${tone}`}>{icon}</span>
      <span className="min-w-0 flex-1 text-muted-foreground">{children}</span>
    </li>
  );
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">What's new</p>
        {d.images?.pending
          ? <span className="text-xs text-muted-foreground">Checking the new images…</span>
          : d.images?.checkedAt && <span className="text-xs text-muted-foreground">Images checked {timeAgo(d.images.checkedAt)}</span>}
      </div>
      {!any ? (
        <p className="text-sm text-muted-foreground">
          {d.images?.pending ? 'Checking the images this deployment runs now. This takes about a minute after an update.' : d.images ? 'Up to date: no new code and no newer images.' : app?.compose ? 'No newer code to check. Images are checked once Docker Fleet has seen this stack.' : 'No new code. Images are checked once Docker Fleet has seen this stack.'}
          {app?.links?.repo && <> <ReadMore href={app.links.repo}>Open repo</ReadMore></>}
        </p>
      ) : (
        <ul className="rounded-xl border border-surface-border bg-surface-strip px-3">
          {d.updateAvailable && (
            <Row icon={<GitBranch className="h-4 w-4" />} tone="text-amber-400">
              New commits on <span className="font-mono text-xs">{app?.gitRef ?? 'the repo'}</span>
              {' '}(<span className="font-mono text-xs">{d.deployedCommit?.slice(0, 7) ?? '?'} → {d.availableCommit?.slice(0, 7) ?? 'newer'}</span>). Update pulls and rebuilds.
              {d.links?.changes && <> <ReadMore href={d.links.changes}>See changes</ReadMore></>}
            </Row>
          )}
          {imgs.map((u, i) => {
            const l = imageLine(u);
            return (
              <Row key={`${u.container}:${u.kind}:${i}`} icon={l.icon} tone={l.tone}>
                {l.text}
                {u.notesUrl && u.kind !== 'unknown' && <> <ReadMore href={u.notesUrl}>Release notes</ReadMore></>}
              </Row>
            );
          })}
          {release && app && (
            <Row icon={<Tag className="h-4 w-4" />} tone="text-sky-400">
              <span className="font-mono text-xs text-foreground">{release}</span> is out. This app is pinned to <span className="font-mono text-xs">{app.gitRef}</span>, so it won't move on its own.
              {app.links?.newerRelease && <> <ReadMore href={app.links.newerRelease}>Release notes</ReadMore></>}
              {canWrite && onSwitchRelease && (
                <span className="block mt-2">
                  <Button size="sm" variant="outline" onClick={() => onSwitchRelease(app, release)}>
                    <ArrowUpCircle className="h-4 w-4" /> Switch app to {release}
                  </Button>
                </span>
              )}
            </Row>
          )}
        </ul>
      )}
    </div>
  );
}
