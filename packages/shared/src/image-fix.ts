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
  /** Registry digest the container runs ("repo@sha256:…"). */
  digest: string;
  /** true: a newer image is published for its tag. false: it runs the newest. null: unknown. */
  updateAvailable: boolean | null;
  /** The container shows its image only as sha256: the tag was moved to a newer image on the host. */
  tagMoved: boolean;
  /** Can Act Now's Update button recreate it with a fresh pull. */
  updatable: boolean;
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

export interface ImageFixPlan {
  action: ImageFixAction;
  risk: ImageFixRisk;
  /** One line: why this risk. */
  riskWhy: string;
  /** The suggested fix in a sentence or two. */
  summary: string;
  /** Things to check before or after, in order. */
  checks: string[];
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
}
