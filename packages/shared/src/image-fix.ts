/**
 * Fix cards for vulnerable container images (docs/act-now.md#fix-cards). One card per
 * image a container runs, grouping every container on that image, built from the Trivy
 * scan, CISA's KEV list and the Docker connector's update check.
 */

/** Where a vulnerability lives inside the image, which decides who can fix it. */
export type ImageFixLayer = 'base' | 'app' | 'product';
export const IMAGE_FIX_LAYER_LABEL: Record<ImageFixLayer, string> = {
  base: 'Base system',
  app: 'App libraries',
  product: 'The product itself',
};

export type ImageFixSeverity = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW' | 'UNKNOWN';

export interface ImageFixVuln {
  id: string;
  pkg: string;
  installed: string;
  /** Package version that fixes it, when one is published. */
  fixed?: string;
  severity: ImageFixSeverity;
  layer: ImageFixLayer;
  /** "Alpine 3.20", "npm", "Go binary"… */
  layerName: string;
  /** Trivy's status: "fixed", "affected", "will_not_fix", "fix_deferred", "end_of_life". */
  status?: string;
  kev?: boolean;
  /** CISA's catalogue title. It names the product CISA filed the CVE under, not what is in the image. */
  kevName?: string;
  ransomware?: boolean;
}

export interface ImageFixContainer {
  name: string;
  containerId: string;
  instanceId: string;
  host: string;
  nodeId?: string;
  exposed: boolean;
  /** Compose project, when it has one. */
  stack?: string;
  /** Compose service name. */
  service?: string;
  /** Registry digest the container runs ("repo@sha256:…"). */
  digest: string;
  /** true: a newer image is published for its tag. false: it runs the newest. null: unknown. */
  updateAvailable: boolean | null;
  /** The container shows its image only as sha256: the tag was moved to a newer image on the host. */
  tagMoved: boolean;
  /** Can Act Now's Update button recreate it with a fresh pull. */
  updatable: boolean;
  /**
   * Runs a local build of this image with the base packages upgraded (the "Patch the base image"
   * recipe, label cerebro.patched-from). Its problems are read from the upstream image's scan,
   * minus the base packages the upgrade fixes.
   */
  patched?: boolean;
}

/** What the card suggests. */
export type ImageFixAction =
  /** A newer image is published for the tag (or already pulled): pull and recreate. */
  | 'refresh'
  /** Running the newest image for this tag and fixes exist: a newer tag or a rebuild is needed. */
  | 'newer-tag'
  /** Nothing published fixes the serious ones yet. */
  | 'wait'
  /** We can't tell (no tag, locally built, private registry). */
  | 'investigate';

export type ImageFixRisk = 'low' | 'medium' | 'high' | 'unknown';

/** A newer image Cerebro can scan before you take it (docs/act-now.md#verifying-a-fix). */
export type ImageFixCandidateKind = 'rebuild' | 'patch' | 'minor' | 'major';
export const IMAGE_FIX_CANDIDATE_LABEL: Record<ImageFixCandidateKind, string> = {
  rebuild: 'Same tag, rebuilt',
  patch: 'Newer patch release',
  minor: 'Newer minor release',
  major: 'Next major release',
};

export interface ImageFixCandidate {
  kind: ImageFixCandidateKind;
  /** The tag to move to (the same tag for a rebuild). */
  tag: string;
  /** "repo:tag" as you'd write it in a compose file. */
  ref: string;
  digest?: string;
  scannedAt?: string;
  /** Couldn't be scanned (registry or Trivy error). */
  error?: string;
  /** Of the card's known-exploited and critical CVEs: gone in this image. */
  clears: string[];
  /** Still there. */
  remains: string[];
  /** Known-exploited or critical CVEs this image has that the running one doesn't. */
  adds: string[];
}

export type ImageFixCheckStatus =
  /** A candidate clears every known-exploited and critical CVE on the card. */
  | 'verified'
  /** The best candidate clears some of them. */
  | 'partial'
  /** Candidates were scanned and none clears any. */
  | 'none'
  /** Nothing newer was found to scan. */
  | 'no-candidates'
  /** Not checked yet. */
  | 'unchecked';

export interface ImageFixCheck {
  status: ImageFixCheckStatus;
  checkedAt?: string;
  /** A check of this image is running now. */
  running?: boolean;
  /** Worst first by kind: rebuild, patch, minor, major. */
  candidates: ImageFixCandidate[];
  /** Index into candidates of the one the plan recommends. */
  best?: number;
  /** Why there are no candidates, or what failed. */
  note?: string;
}

/** What the registry says about the release line (docs/act-now.md#when-no-update-fixes-it). */
export interface ImageFixRelease {
  /** Other tags that are the very same image as what runs, e.g. ["2", "2.5", "2.5.312"]. */
  aliases: string[];
  /** Newest stable version tag Cerebro found. */
  newestStable?: string;
  /** Newest pre-release tag newer than anything stable, e.g. "3.0.0-alpha.524". */
  prerelease?: string;
}

/**
 * "Patch the base image": build a local image FROM the running one with the base system's
 * packages upgraded. Offered when the distro has published fixes the maintainer hasn't
 * rebuilt with yet.
 */
export interface ImageFixPatchBase {
  manager: 'apk' | 'apt' | 'dnf';
  /** Known-exploited and critical CVEs it should clear. */
  clears: string[];
  /** How many of the card's serious problems it should clear (base packages with a published fix). */
  count: number;
  /** Serious problems it can't touch (app libraries, the product). */
  remaining: number;
  /** Image name for the local build, e.g. "cerebro-patched/wiki:2". */
  localImage: string;
  dockerfile: string;
  /** Compose lines that replace the service's "image:" line, building it on every deploy. */
  compose: string;
}

export interface ImageFixPlan {
  action: ImageFixAction;
  risk: ImageFixRisk;
  /** One line: why this risk. */
  riskWhy: string;
  /** The suggested fix in a sentence or two. */
  summary: string;
  /** Things to check before or after, in order. */
  checks: string[];
  /** The tag the plan suggests moving to, when it isn't the running one. */
  targetTag?: string;
  /**
   * Act Now's Update button is the recommended path: the same-tag rebuild was scanned, clears at
   * least one known-exploited or critical CVE, adds none, and the risk isn't high.
   */
  oneClick: boolean;
  /**
   * Nothing published fixes it (the check found no candidate that helps). Says plainly why and
   * who can fix what, so the card doesn't send you looking for an update that doesn't exist.
   */
  deadEnd?: string;
}

export interface ImageFix {
  /** Stable: "image:<repo>:<tag>". */
  key: string;
  /** What to call it: "postgres:16-alpine", or the repo when the container has no tag. */
  image: string;
  repo: string;
  tag: string | null;
  /** Base OS Trivy found, e.g. "Alpine 3.20.3". */
  os?: string;
  /** The base OS release no longer gets fixes (Trivy's EOSL flag). */
  osEnded?: boolean;
  /** From the image's labels (org.opencontainers.image.version / .source). */
  appVersion?: string;
  sourceUrl?: string;
  /** Postgres, MySQL and friends: a major version change means a data migration. */
  dataImage: boolean;
  containers: ImageFixContainer[];
  hosts: string[];
  exposed: boolean;
  /** Serious vulnerabilities (known-exploited, critical, high), worst first. */
  vulns: ImageFixVuln[];
  /** Known-exploited CVE ids whose package detail is missing (scanned before Cerebro kept it). */
  kevWithoutDetail: string[];
  counts: {
    kev: number;
    critical: number;
    high: number;
    /** Of the serious ones, how many have a fixed package version published. */
    fixable: number;
    /** Serious ones by layer. */
    base: number;
    app: number;
    product: number;
  };
  plan: ImageFixPlan;
  /** What scanning the newer images found (Phase 2: verify before you update). */
  check: ImageFixCheck;
  /** The registry's tag page, when Cerebro knows it (Docker Hub, GHCR, Quay). */
  tagsUrl?: string;
  /** From the last check: other tags for the same image, the newest stable and pre-release tags. */
  release?: ImageFixRelease;
  /** Offered when base packages have published fixes and the base has a package manager. */
  patchBase?: ImageFixPatchBase;
  /** Every container on this card runs the patched local build. */
  patched?: boolean;
  scannedAt: string;
}

/** A run of Act Now's Update button: back up, recreate, rescan. */
export interface ImageFixRun {
  id: string;
  key: string;
  image: string;
  status: 'running' | 'success' | 'partial' | 'error';
  steps: { label: string; status: 'pending' | 'running' | 'done' | 'skipped' | 'error'; message?: string }[];
  /** Final line, e.g. "2 of 2 updated. Rescan: 0 known-exploited left." */
  message?: string;
  startedAt: string;
  finishedAt?: string;
}

export interface ImageFixApplyRequest {
  key: string;
  backupFirst: boolean;
  /**
   * Where a stack with no backup set up gets its one-off backup when backupFirst is on.
   * Optional when there is exactly one backup target.
   */
  targetId?: string;
}
