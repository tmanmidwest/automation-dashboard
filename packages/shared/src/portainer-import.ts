/**
 * Import Portainer stacks into App Replicator (docs/portainer-import.md).
 *
 * Phase 1 is read-and-register only: Cerebro reads each stack's compose (the
 * text from Portainer's web editor), env and Git settings through a Portainer
 * connector, drafts an App Replicator app from it for review, and registers it.
 * Nothing here stops, deletes or changes a running stack.
 */
import type { IntrospectResult, ReplicatorFixedPort, ReplicatorFoundRoute, ReplicatorVariable } from './replicator';

/** Where an imported app came from. Stored on the app (`ReplicatorApp.importedFrom`). */
export interface ReplicatorImportSource {
  source: 'portainer';
  /** The Portainer ConnectorInstance id. */
  instanceId: string;
  /** Portainer's stack id and name at import time. */
  stackId: number;
  stackName: string;
  /** Portainer environment (endpoint) id the stack ran on. */
  endpointId: number;
  importedAt: string;
  /** Set once the stack was adopted in place: Cerebro now runs it, Portainer no longer has it. */
  adoptedAt?: string | null;
  /** The App Replicator deployment the adopt created. */
  adoptedDeploymentId?: string | null;
  /**
   * Fingerprints of the stack as imported (sha256 of Portainer's compose text, and
   * of its env), so a later change in Portainer can be spotted before an adopt.
   */
  composeHash?: string | null;
  envHash?: string | null;
}

/**
 * Whether a stack can be imported:
 * - ready: can be registered as-is
 * - needs_input: can be registered, but the review screen has questions (a
 *   private Git repo, an unmatched host, data inside Portainer's folder…)
 * - unsupported: swarm/Kubernetes stacks, Portainer itself, a `build:` with no repo
 * - imported: an app was already registered from this stack
 */
export type PortainerStackImportState = 'ready' | 'needs_input' | 'unsupported' | 'imported';

/** One stack as listed on the Import from Portainer dialog. */
export interface PortainerStackSummary {
  /** Portainer ConnectorInstance id + name. */
  instanceId: string;
  instanceName: string;
  stackId: number;
  name: string;
  /** 'compose' | 'swarm' | 'kubernetes'. */
  type: 'compose' | 'swarm' | 'kubernetes' | 'unknown';
  /** Portainer's own status: active (running) or inactive (stopped). */
  status: 'active' | 'inactive' | 'unknown';
  endpointId: number;
  endpointName: string;
  /**
   * The Portainer environment the stack runs on: `local` is the Portainer
   * server's own host (socket), `remote` an agent or TCP host Portainer reaches
   * over the network, `edge` an Edge agent, `missing` an environment Portainer
   * didn't return (deleted, or the API token can't see it).
   */
  environment: PortainerEnvironmentInfo;
  /** Deployed from a Git repo in Portainer (vs. the web editor / upload). */
  git: { url: string; ref: string; path: string } | null;
  envCount: number;
  /** The Cerebro Docker connector this stack's Portainer environment maps to, if any. */
  target: { instanceId: string; name: string; deployable: boolean; matchedBy: 'engine-id' | 'host' } | null;
  state: PortainerStackImportState;
  /** One line on why the stack is not 'ready'. */
  reason?: string;
  /** The app already registered from this stack (state 'imported'). */
  importedAppId?: string;
  importedAppName?: string;
  /**
   * For an imported stack: what changed in Portainer since the import. `compose`
   * means the app would deploy an outdated compose (re-import first); `env` is
   * harmless for an adopt, which reads the env live.
   */
  changedSinceImport?: 'compose' | 'env' | null;
  /**
   * Other Portainer environments (from any Portainer connector) that map to the
   * same Cerebro host, as "Portainer02 · docker02-prod". Usually one host added
   * to Portainer twice, or a match by IP that is wrong.
   */
  sharedHostWith?: string[];
  /** Another listed stack that would run as the same project on the same Cerebro host. */
  nameClashWith?: string;
}

export interface PortainerEnvironmentInfo {
  kind: 'local' | 'remote' | 'edge' | 'missing';
  /** host[:port] Portainer reaches the environment at; null for local/edge/missing. */
  address: string | null;
  /** Portainer's own up/down for the environment; null when unknown. */
  up: boolean | null;
}

/** Errors from individual Portainer instances don't hide the stacks of the others. */
export interface PortainerStackList {
  stacks: PortainerStackSummary[];
  /** Portainer connectors that couldn't be read, with the reason. */
  errors: { instanceId: string; instanceName: string; message: string }[];
  /** True when no Portainer connector is configured at all. */
  noConnectors: boolean;
}

/** Ask for a draft; a Git stack can carry the vault credential to clone a private repo. */
export interface PortainerDraftInput {
  gitCredKey?: string | null;
}

/** One of the stack's Portainer env values and where the importer would put it. */
export interface PortainerEnvEntry {
  name: string;
  /** Plaintext value as Portainer returns it (it doesn't hide them either). */
  value: string;
  /** Name-based guess (PASSWORD, TOKEN, SECRET, KEY…) — the reviewer can flip it. */
  secret: boolean;
  /**
   * variable: the compose references it as `${NAME}` → a deployment value
   * port: a `${NAME}` host-port variable → the deployment's chosen port
   * managed: a role Cerebro assigns per deployment (image tag, container name) → ignored
   * extra: not referenced by `${…}` (e.g. read through `env_file: stack.env`) → extra env
   */
  use: 'variable' | 'port' | 'managed' | 'extra';
}

/** A compose rewrite the importer made, so the review screen can show it. */
export interface PortainerComposeChange {
  /** build = a build: section kept (inline Dockerfile) or swapped for the image already on the host. */
  kind: 'relative-bind' | 'env-file' | 'build';
  service: string | null;
  from: string;
  to: string;
  note?: string;
}

/** The proposed app + first deployment for one stack, for review before registering. */
export interface PortainerImportDraft {
  stack: PortainerStackSummary;
  /** Suggested App Replicator app name. */
  name: string;
  source: 'compose' | 'git';
  /** source 'compose': the stack's compose after the rewrites below. */
  compose?: string;
  /** The compose exactly as Portainer returned it. */
  originalCompose: string;
  /** source 'git'. */
  gitUrl?: string;
  gitRef?: string;
  gitPath?: string;
  /** Introspection of the (rewritten) compose — the same result the Register dialog shows. */
  introspect: IntrospectResult | null;
  variables: ReplicatorVariable[];
  fixedPorts: ReplicatorFixedPort[];
  env: PortainerEnvEntry[];
  changes: PortainerComposeChange[];
  /** Things the reviewer should look at (unresolved relative binds, build sections…). */
  warnings: string[];
  /** Hard stops: the draft can't be registered until these are fixed. */
  blockers: string[];
}

/** Register the reviewed draft as an App Replicator app. */
export interface PortainerRegisterInput {
  name: string;
  source: 'compose' | 'git';
  compose?: string;
  gitUrl?: string;
  gitRef?: string;
  gitPath?: string;
  gitCredKey?: string | null;
  variables: ReplicatorVariable[];
  fixedPorts?: ReplicatorFixedPort[];
  /**
   * Re-import: update this app (already imported from the same stack) with the
   * stack's current compose/schema instead of registering a new one.
   */
  updateAppId?: string | null;
}

// ── Step 2: adopt in place ───────────────────────────────────────────

/**
 * Where an adopt run is:
 * checking → backing-up → copying → removing (the stack is deleted in Portainer)
 * → checking-volumes (→ restoring-volumes) → deploying → verifying → done.
 * On a failure after the delete: rolling-back → rolled-back (the stack is back in
 * Portainer), or failed when even that didn't work.
 */
export type PortainerAdoptStep =
  | 'queued' | 'checking' | 'stopping' | 'backing-up' | 'copying' | 'restoring' | 'removing' | 'checking-volumes' | 'restoring-volumes'
  | 'deploying' | 'verifying' | 'done' | 'rolling-back' | 'rolled-back' | 'failed' | 'skipped';

/**
 * in-place: same host; Portainer's delete comes before the deploy (same ports).
 * move: onto another Cerebro Docker host; the source is stopped, backed up and
 * restored onto the new host, deployed and checked there, and only then deleted
 * in Portainer — so a failure just starts the source again.
 */
export type PortainerAdoptMode = 'in-place' | 'move';

export interface PortainerAdoptCheck {
  id: string;
  label: string;
  status: 'ok' | 'warn' | 'fail';
  detail?: string;
}

/** What an adopt would do, for the confirm screen. Nothing changes to produce it. */
export interface PortainerAdoptPlan {
  instanceId: string;
  stackId: number;
  stackName: string;
  /** The compose project, which the App Replicator deployment keeps. */
  project: string;
  appId: string;
  appName: string;
  /** Where the stack runs now (the Docker connector matched to its Portainer environment). */
  source: { instanceId: string; name: string } | null;
  /** Where it will run: the same host (in-place) or the chosen one (move). */
  target: { instanceId: string; name: string } | null;
  mode: PortainerAdoptMode;
  /** Other Docker hosts it could move to (deployable ones). */
  hosts: { instanceId: string; name: string }[];
  /** move: host paths the stack binds outside Portainer's folder (plumbing such as the Docker socket left out). */
  otherBinds: string[];
  /** move: whether those are backed up and restored onto the new host at the same paths. */
  copyBinds: boolean;
  /** Backup repositories the safety backup can go to; `repoTargetId` is the suggestion. */
  repoTargets: { id: string; name: string }[];
  repoTargetId: string | null;
  /** True when this stack already has a backup policy (its repository is used). */
  hasBackupPolicy: boolean;
  containers: number;
  volumes: string[];
  /** Portainer's own folder for the stack on the host, when containers bind into it. */
  portainerFolder: string | null;
  /** Where that folder is copied before Portainer deletes it. */
  copyTo: string | null;
  /** Host ports the deployment will publish (the same ones the stack uses now). */
  ports: number[];
  /**
   * Existing Cloudflare tunnel routes / NPM proxy hosts pointing at the stack. A move
   * re-points them to the new host once it's healthy; after the adopt, the ones not in
   * `unmanagedRoutes` become the deployment's own routes.
   */
  routes: ReplicatorFoundRoute[];
  unmanagedRoutes: string[];
  checks: PortainerAdoptCheck[];
  /** False while any check fails. */
  canStart: boolean;
}

export interface PortainerAdoptInput {
  /** The app registered from this stack (defaults to the one recorded on import). */
  appId?: string;
  /** Backup repository for the safety backup (ignored when a policy already exists). */
  repoTargetId?: string;
  /** Must equal the Portainer stack name. */
  confirm: string;
  /** Move onto this Docker host instead of adopting in place. */
  destInstanceId?: string | null;
  /** move: also copy the stack's other bind folders to the new host (same paths). */
  copyBinds?: boolean;
  /** Keys of found routes to leave out of App Replicator (a move still re-points them). */
  unmanagedRoutes?: string[];
}

/** One stack in an adopt queue. */
export interface PortainerAdoptQueueItem {
  instanceId: string;
  stackId: number;
  appId?: string;
  destInstanceId?: string | null;
  copyBinds?: boolean;
  unmanagedRoutes?: string[];
}

/** Adopt several stacks one after another; stops at the first failure. */
export interface PortainerAdoptQueueInput {
  items: PortainerAdoptQueueItem[];
  repoTargetId?: string;
  /** Must equal `adopt <number of stacks>`. */
  confirm: string;
}

export interface PortainerAdoptRun {
  id: string;
  appId: string;
  appName?: string;
  deploymentId: string | null;
  portainerInstanceId: string;
  stackId: number;
  stackName: string;
  targetInstanceId: string;
  targetName?: string;
  /** The host it ran on under Portainer (equals the target for in-place). */
  sourceInstanceId: string | null;
  sourceName?: string;
  mode: PortainerAdoptMode;
  /** Runs started together as a queue share this id. */
  batchId: string | null;
  project: string;
  step: PortainerAdoptStep;
  status: 'queued' | 'running' | 'success' | 'error';
  message: string | null;
  snapshotId: string | null;
  copiedFrom: string | null;
  copiedTo: string | null;
  /** The stack was deleted in Portainer and is not back there (yet). */
  portainerRemoved: boolean;
  /** Set when a failed run can still put the stack back in Portainer by hand. */
  canPutBack: boolean;
  durationMs: number | null;
  startedAt: string;
  finishedAt: string | null;
  log?: string | null;
}
