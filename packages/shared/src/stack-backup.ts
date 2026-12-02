// Stack backup & restore — back up a Compose stack's data, config and metadata
// from any Docker host into a restic repository, and (from Phase 3) restore it to
// the same host or a different one. See docs/stack-backup.md.
//
// Phase 1 covers targets, capture and manual backups. The scheduling fields on a
// policy exist from day one so Phase 4 turns them on without a migration.

/** Storage backend behind a restic repository. */
export type BackupTargetKind = 'b2' | 's3';

/** How the stack's `.env` is captured. See "Secrets" in docs/stack-backup.md. */
export type SecretMode =
  | 'embed' // values included, sealed under a passphrase (survives losing Cerebro)
  | 'raw' // `.env` verbatim, protected only by restic's own encryption
  | 'reference'; // values replaced by ${vault:key} placeholders (Phase 2)

/** Capture consistency. Only 'hot' is implemented in Phase 1. */
export type QuiesceMode = 'hot' | 'pause' | 'stop';

/** How bytes reach the repository. Only 'direct' is implemented in Phase 1. */
export type TransferMode = 'direct' | 'relay';

/** Structured schedule — dropdowns, never cron (Phase 4 runs these). */
export type BackupFrequency = 'off' | 'daily' | 'weekly' | 'monthly';

/** A restic repository Cerebro writes stack backups into. Secrets are never returned. */
export interface StackBackupTarget {
  id: string;
  name: string;
  kind: BackupTargetKind;
  repository: string;
  helperImage: string;
  /** True when a separate append-only credential is configured for Docker hosts. */
  hasHostCred: boolean;
  keepLast?: number | null;
  keepDaily?: number | null;
  keepWeekly?: number | null;
  keepMonthly?: number | null;
  keepWithinDays?: number | null;
  /** never | ok | error — result of the last repository probe. */
  lastStatus: string;
  lastMessage?: string | null;
  lastCheckedAt?: string | null;
  /** Scheduled integrity check — `restic check` reading back a slice of the stored data. */
  integrityFrequency: IntegrityFrequency;
  /** Percent of the data read back and verified per check. */
  integrityReadPercent: number;
  /** never | running | ok | error. */
  integrityStatus: string;
  integrityMessage?: string | null;
  integrityCheckedAt?: string | null;
  /** When the next scheduled integrity check is due (null when off). */
  integrityNextAt?: string | null;
  /** How many stack policies write here (blocks deletion while non-zero). */
  policyCount: number;
  createdAt: string;
}

/** How often a repository's stored data is read back and checked. */
export type IntegrityFrequency = 'off' | 'weekly' | 'monthly';

/** Create/update a target. Credentials are plaintext on the way in only — the
 *  server writes them straight to the vault and never reads them back out here. */
export interface SaveBackupTargetInput {
  name: string;
  kind: BackupTargetKind;
  repository: string;
  /** Restic repository password. Required on create; omit on update to keep the stored one. */
  password?: string;
  /** B2: the keyID. S3: the access key id. */
  accessKeyId?: string;
  /** B2: the applicationKey. S3: the secret access key. */
  secretAccessKey?: string;
  /** Optional append-only credential pushed to Docker hosts instead of the full one. */
  hostAccessKeyId?: string;
  hostSecretAccessKey?: string;
  helperImage?: string;
  keepLast?: number | null;
  keepDaily?: number | null;
  keepWeekly?: number | null;
  keepMonthly?: number | null;
  keepWithinDays?: number | null;
  integrityFrequency?: IntegrityFrequency;
  integrityReadPercent?: number;
}

/** What gets captured for one stack on one Docker host. */
export interface StackBackupPolicy {
  id: string;
  connectorInstanceId: string;
  /** Resolved connector instance name, for display. */
  hostName?: string;
  stackName: string;
  targetId: string;
  targetName?: string;
  enabled: boolean;
  frequency: BackupFrequency;
  dayOfWeek: number;
  dayOfMonth: number;
  hour: number;
  minute: number;
  quiesce: QuiesceMode;
  transfer: TransferMode;
  secretMode: SecretMode;
  includeBinds: string[];
  excludes: string[];
  preHooks: StackHook[];
  postHooks: StackHook[];
  lastRunAt?: string | null;
  /** never | running | success | error. */
  lastStatus: string;
  lastMessage?: string | null;
  /** A sealing passphrase is stored in the vault, so scheduled runs can seal
   *  without an operator present. Required before a sealed backup can be scheduled. */
  hasSealPassphrase: boolean;
  /** ISO8601 of the next scheduled fire, or null when the schedule is off. */
  nextRunAt?: string | null;
  /** Human rendering of the schedule, e.g. "Weekly on Sunday at 04:00 CST" (Cerebro's time zone). */
  scheduleText: string;
  /** The backup set this stack belongs to, if any. */
  setId?: string | null;
  setName?: string | null;
  /** Setting groups this stack keeps for itself instead of taking from its set. */
  setOverrides: SetOverride[];
  /** Last scheduled test restore: never | success | error | skipped. */
  verifyStatus: string;
  verifyMessage?: string | null;
  verifiedAt?: string | null;
  verifyRunId?: string | null;
  createdAt: string;
}

export interface SaveBackupPolicyInput {
  connectorInstanceId: string;
  stackName: string;
  targetId: string;
  enabled?: boolean;
  frequency?: BackupFrequency;
  dayOfWeek?: number;
  dayOfMonth?: number;
  hour?: number;
  minute?: number;
  quiesce?: QuiesceMode;
  transfer?: TransferMode;
  secretMode?: SecretMode;
  includeBinds?: string[];
  excludes?: string[];
  preHooks?: StackHook[];
  postHooks?: StackHook[];
  /**
   * Passphrase used to seal this stack's secrets on every run, stored in the
   * vault so the scheduler can run unattended. Omit to keep the stored one; pass
   * an empty string to clear it. Record it somewhere outside Cerebro — it is what
   * makes a sealed backup restorable when Cerebro itself is gone.
   */
  sealPassphrase?: string;
  /**
   * Only for a stack in a backup set: which setting groups this stack keeps for
   * itself. Every group NOT listed is taken from the set and the values sent for
   * it here are ignored. Omit to leave the stored list alone.
   */
  setOverrides?: SetOverride[];
}

// ── Backup sets + coverage ───────────────────────────────────────────────────

/** Setting groups a set member can keep for itself. */
export type SetOverride = 'target' | 'schedule' | 'quiesce' | 'transfer' | 'secretMode' | 'excludes';
export const SET_OVERRIDES: SetOverride[] = ['target', 'schedule', 'quiesce', 'transfer', 'secretMode', 'excludes'];

/**
 * A group of stack backups sharing one set of settings. Each member is still an
 * ordinary stack backup (policy); the set writes its settings onto every member
 * that has not overridden them. Bind paths and dump hooks are always per stack.
 */
export interface StackBackupSet {
  id: string;
  name: string;
  description?: string | null;
  /** Docker host this set is scoped to, or null for a set spanning hosts. */
  connectorInstanceId?: string | null;
  hostName?: string | null;
  /** Every stack found on the host joins automatically (needs a host). */
  autoInclude: boolean;
  /** Stacks taken out of an auto-include set by hand — never re-added. */
  excludedStacks: string[];
  targetId: string;
  targetName?: string;
  enabled: boolean;
  frequency: BackupFrequency;
  dayOfWeek: number;
  dayOfMonth: number;
  hour: number;
  minute: number;
  quiesce: QuiesceMode;
  transfer: TransferMode;
  secretMode: SecretMode;
  excludes: string[];
  hasSealPassphrase: boolean;
  scheduleText: string;
  nextRunAt?: string | null;
  lastSyncAt?: string | null;
  lastSyncMessage?: string | null;
  /** Member stack backups. */
  members: StackBackupSetMember[];
  createdAt: string;
}

export interface StackBackupSetMember {
  policyId: string;
  connectorInstanceId: string;
  hostName?: string;
  stackName: string;
  setOverrides: SetOverride[];
  lastStatus: string;
  lastRunAt?: string | null;
}

export interface SaveBackupSetInput {
  name: string;
  description?: string | null;
  connectorInstanceId?: string | null;
  autoInclude?: boolean;
  targetId: string;
  enabled?: boolean;
  frequency?: BackupFrequency;
  dayOfWeek?: number;
  dayOfMonth?: number;
  hour?: number;
  minute?: number;
  quiesce?: QuiesceMode;
  transfer?: TransferMode;
  secretMode?: SecretMode;
  excludes?: string[];
  /** Sealing passphrase for every member that has none of its own. Omit to keep; '' clears. */
  sealPassphrase?: string;
  /** Stacks to put back into an auto-include set's reach. Omit to leave alone. */
  excludedStacks?: string[];
}

/** Add stacks to a set. A stack that already has a backup joins with its bind paths and hooks kept. */
export interface AddSetMembersInput {
  stacks: { connectorInstanceId: string; stackName: string }[];
}

/** Result of "back up the whole set now" — members run one after another per repository. */
export interface RunSetResult {
  queued: string[];
  skipped: { stackName: string; reason: string }[];
}

/**
 * How well one compose stack is protected:
 * - `protected`   scheduled, and the last success is recent enough
 * - `pending`     scheduled, but has not completed a backup yet
 * - `manual`      a backup exists but nothing runs it on a schedule
 * - `stale`       scheduled, but no success for well past its interval
 * - `partial`     the last run saved a snapshot but some files could not be read
 * - `failing`     the last run failed
 * - `disabled`    the backup is switched off
 * - `unprotected` no backup at all
 * - `ignored`     no backup, on purpose
 * - `missing`     a backup exists but the stack is no longer on the host
 */
export type CoverageStatus =
  | 'protected' | 'pending' | 'manual' | 'stale' | 'partial' | 'failing' | 'disabled' | 'unprotected' | 'ignored' | 'missing';

export interface StackCoverageRow {
  connectorInstanceId: string;
  stackName: string;
  status: CoverageStatus;
  policyId?: string | null;
  setId?: string | null;
  setName?: string | null;
  lastSuccessAt?: string | null;
  scheduleText?: string | null;
  /** Bind-mount host paths the stack uses that its backup does not capture. */
  uncapturedBinds: string[];
  /** Cerebro deployed this stack itself. */
  managed: boolean;
  ignoreReason?: string | null;
  firstSeenAt?: string | null;
}

export interface HostCoverage {
  connectorInstanceId: string;
  hostName: string;
  /** Docker's own architecture string (x86_64, aarch64, armv7l…), when reachable. */
  architecture?: string | null;
  reachable: boolean;
  error?: string | null;
  stacks: StackCoverageRow[];
}

export interface CoverageReport {
  hosts: HostCoverage[];
  totals: Record<CoverageStatus, number>;
  generatedAt: string;
}

export interface IgnoreStackInput {
  ignored: boolean;
  reason?: string;
}

/** One backup attempt. */
export interface StackBackupRun {
  id: string;
  policyId?: string | null;
  connectorInstanceId: string;
  hostName?: string;
  stackName: string;
  targetId: string;
  targetName?: string;
  trigger: 'manual' | 'schedule';
  /**
   * running | success | partial | error. `partial`: the snapshot was written but
   * some files could not be read (restic exit 3) — it is missing those paths, so
   * it is not a clean restore point.
   */
  status: string;
  /** On a `partial` run: the paths restic could not read (capped; see unreadableCount). */
  unreadable?: { path: string; error: string }[] | null;
  unreadableCount?: number | null;
  snapshotId?: string | null;
  bytesAdded?: number | null;
  bytesTotal?: number | null;
  filesNew?: number | null;
  filesTotal?: number | null;
  volumes: number;
  binds: number;
  durationMs?: number | null;
  message?: string | null;
  /** Only returned by the single-run endpoint — the list omits it. */
  log?: string | null;
  startedAt: string;
  finishedAt?: string | null;
}

/** Start a backup. The policy decides what is captured; this only supplies runtime input. */
export interface RunBackupInput {
  /** Required when the policy's secretMode is 'embed' — seals the captured values. */
  passphrase?: string;
}

/** One bind-mount path a stack's containers use, offered for opt-in inclusion. */
export interface StackBindPath {
  path: string;
  /** Containers mounting it, for context in the picker. */
  containers: string[];
  readOnly: boolean;
}

/** What Cerebro can see about a stack before a policy exists — drives the "add" form. */
export interface StackBackupCandidate {
  connectorInstanceId: string;
  hostName: string;
  stackName: string;
  containers: number;
  /** Named volumes that would be captured (always included). */
  volumes: string[];
  /** Bind paths found on the stack's containers — none are captured unless opted in. */
  binds: StackBindPath[];
  /** Cerebro stores this stack's compose (DockerStack row). */
  managed: boolean;
  /** A policy already exists for this stack. */
  configured: boolean;
  /** False only when nothing can back this stack up at all. */
  backupable: boolean;
  /** The host has no SSH, so only relay transfer can reach it. */
  requiresRelay: boolean;
  /** Extra context for the operator (e.g. why relay is required). */
  reason?: string;
}

// ── Restore (Phase 3) ────────────────────────────────────────────────────────

/** A stack snapshot in a repository, with Cerebro's tags decoded. */
export interface StackSnapshot {
  id: string;
  shortId: string;
  /** ISO8601. */
  time: string;
  /** The Docker host the snapshot was taken from, as restic recorded it. */
  hostname?: string;
  stackName?: string;
  /** Source connector instance id, when the tag is still resolvable. */
  hostId?: string;
  /** Resolved source host name, when that connector instance still exists. */
  hostLabel?: string;
  policyId?: string;
  runId?: string;
  /** A safety copy a restore took of what it was about to overwrite (undo point). */
  preRestore?: boolean;
  /** For a safety copy: the restore run it was taken for. */
  restoreRunId?: string;
}

/** One entry when browsing a snapshot's contents. */
export interface SnapshotEntry {
  path: string;
  name: string;
  type: string;
  size?: number;
}

/** What a restore does with the stack's configuration. */
export type RestoreMode =
  | 'full' // volumes + compose/.env, and optionally bring the stack up
  | 'data' // volumes/binds only — leave the running stack's configuration alone
  | 'verify'; // restore into a throwaway sandbox stack, health-check it, tear it down

/** Per-variable outcome of resolving a snapshot's secrets against the live vault. */
export type SecretState =
  | 'resolved' // vault holds the same value the snapshot was taken with
  | 'drifted' // vault holds a DIFFERENT value than at capture time
  | 'missing' // the bound vault key is gone
  | 'sealed' // the value comes from the snapshot's sealed blob (needs the passphrase)
  | 'plain'; // the value comes from the snapshot in the clear (raw mode)

export interface RestoreSecret {
  name: string;
  vaultKey?: string;
  origin?: string;
  state: SecretState;
}

export interface RestorePlanInput {
  targetId: string;
  snapshotId: string;
  /** Where to restore. Defaults to the host the snapshot came from, when it still exists. */
  destInstanceId: string;
  /** Defaults to the original compose project name. */
  destStackName?: string;
  /** Captured bind path → where to write it on the destination. Absent paths restore in place. */
  bindMap?: Record<string, string>;
  /** Literal published host ports to rewrite in the compose before redeploy (oldHostPort →
   *  newHostPort), so a port already taken on the destination can be moved. */
  portMap?: Record<string, number>;
  /** Env vars used as a `${VAR}` published host port, set in the `.env` before redeploy
   *  (VAR → newHostPort). Resolved by the caller alongside `portMap`. */
  portEnv?: Record<string, number>;
}

/** One volume the restore would write, and where it would land. */
export interface RestoreVolumePlan {
  /** Volume name as stored in the snapshot. */
  source: string;
  /** Volume name to create/write on the destination. */
  dest: string;
  exists: boolean;
  driver?: string;
  /** The restore renamed it because the stack was renamed — compose derives volume
   *  names from the project, so keeping the old name would orphan the data. */
  renamed: boolean;
}

export interface RestoreBindPlan {
  /** Host path as captured. */
  source: string;
  /** Host path to write on the destination. */
  dest: string;
  /** The destination path already exists on the target host. */
  exists: boolean;
  /** The operator remapped this path rather than restoring it in place. */
  remapped: boolean;
}

/** One host port the restored stack would publish, and whether it is free. */
export interface RestorePortPlan {
  hostPort: number;
  containerPort?: string;
  inUse: boolean;
  /** The compose service that publishes this host port. */
  service?: string;
  /** The port is "in use" only because the same-named stack we're about to overwrite
   *  still holds it — it frees before deploy, so it isn't a real conflict. */
  heldBySameStack?: boolean;
  /** A free host port to offer when this one is a real conflict. */
  suggested?: number;
}

/**
 * How one image would come back on the destination:
 * - `pinned`       the exact version backed up is available for the destination's CPU
 * - `tag-only`     the backed-up version has no build for this CPU, but the tag does (newer version)
 * - `unsupported`  neither the backed-up version nor the tag has a build for this CPU
 * - `local`        built on the source host, in no registry — it cannot be pulled
 * - `unknown`      the registry could not be asked (offline, private, or an old snapshot)
 */
export type RestoreImageStatus = 'pinned' | 'tag-only' | 'unsupported' | 'local' | 'unknown';

export interface RestoreImagePlan {
  ref: string;
  services: string[];
  /** `sha256:…` the image was pulled as when backed up. */
  digest?: string | null;
  /** Platform of the image that was running, e.g. linux/arm64. */
  backedUpPlatform: string;
  /** Platforms the backed-up version is published for, when the registry answered. */
  availablePlatforms?: string[];
  status: RestoreImageStatus;
  /** A full restore will pin this image to `digest`. */
  pinnable: boolean;
  note?: string;
}

/** The reviewable plan. Nothing is written until it is executed. */
export interface RestorePlan {
  snapshot: StackSnapshot;
  targetId: string;
  destInstanceId: string;
  destHostName: string;
  destStackName: string;
  sourceStackName: string;
  secretMode: SecretMode;
  volumes: RestoreVolumePlan[];
  binds: RestoreBindPlan[];
  /** The snapshot carries a compose file, so a 'full' restore can redeploy. */
  hasCompose: boolean;
  /** The snapshot carries an `.env`. */
  hasEnv: boolean;
  secrets: RestoreSecret[];
  /** Host ports the restored stack would publish, checked against the destination. */
  ports: RestorePortPlan[];
  /** Images the stack runs, and whether each can come back on the destination's CPU. */
  images: RestoreImagePlan[];
  /** CPU platform of the host the snapshot came from, and of the destination. */
  sourcePlatform?: string | null;
  destPlatform?: string | null;
  /** Existing volumes/bind paths this restore would overwrite — a safety copy is taken of them first. */
  overwrites: string[];
  /** Credential files held in this snapshot (sealed), and whether they can be written back. */
  credentialFiles: { path: string; writable: boolean }[];
  /** Where the snapshot's tree is rooted — '/data' for a direct capture, a staging
   *  path for a relay one. Restore derives its paths from this. */
  captureRoot: string;
  /** True when executing needs the sealing passphrase. */
  needsPassphrase: boolean;
  /** Blocking problems — the restore refuses until they are resolved or overridden. */
  conflicts: string[];
  /** Non-blocking things the operator should read before saying yes. */
  warnings: string[];
}

export interface ExecuteRestoreInput extends RestorePlanInput {
  mode: RestoreMode;
  /** Volume source names to restore. Omit for all of them. */
  volumes?: string[];
  /** Bind source paths to restore. Omit for none — binds overwrite host paths. */
  binds?: string[];
  /** Write captured credential files back to their host paths. Off by default: it
   *  writes outside the stack's own volumes. */
  restoreCredentialFiles?: boolean;
  /** Required when the snapshot's secrets are sealed and a 'full' restore is writing `.env`. */
  passphrase?: string;
  /** 'full' only: run `docker compose up -d` after writing the configuration. */
  deploy?: boolean;
  /** Proceed despite conflicts (existing volumes, a stack already running there). */
  force?: boolean;
  /**
   * 'full' only: which image versions the restored stack runs. `pinned` (default)
   * rewrites each `image:` to the exact version backed up, where that version has a
   * build for the destination CPU; `tag` keeps the tags, so they pull whatever is current.
   */
  imageVersion?: 'pinned' | 'tag';
  /** Skip the safety copy of existing data before overwriting it. Off by default. */
  skipSafetyCopy?: boolean;
  /** Required when the restore overwrites existing data: the destination stack name, typed. */
  confirmName?: string;
}

/** One restore attempt. */
export interface StackRestoreRun {
  id: string;
  snapshotId: string;
  targetId: string;
  sourceStackName: string;
  destInstanceId: string;
  destHostName?: string;
  destStackName: string;
  mode: RestoreMode;
  /** running | success | error. */
  status: string;
  message?: string | null;
  volumes: number;
  binds: number;
  deployed: boolean;
  /** Snapshot of what this restore overwrote, taken just before — restore it to undo. */
  safetySnapshotId?: string | null;
  durationMs?: number | null;
  /** Only returned by the single-run endpoint. */
  log?: string | null;
  startedAt: string;
  finishedAt?: string | null;
}

/** A Docker host a backup can be taken from or restored onto. */
export interface BackupHost {
  id: string;
  name: string;
  enabled: boolean;
  /** False when the connector has no SSH — backup and restore both need it. */
  backupable: boolean;
}

// ── Secret bindings (Phase 2) ────────────────────────────────────────────────

/** Where a variable→vault-key binding came from, strongest first. */
export type BindingOrigin =
  | 'declared' // an operator said so — outranks everything
  | 'replicator' // the App Replicator put this value in the vault itself
  | 'git-credential' // the vault git credential a git-sourced stack clones with
  | 'inferred'; // the live value's keyed digest matches a vault entry

/** How a stack variable currently stands against the vault. */
export type BindingState =
  | 'bound' // the vault holds this exact value
  | 'drifted' // bound to a key whose value has since changed
  | 'missing' // bound to a key that no longer exists
  | 'unbound'; // nothing in the vault matches

/** One variable of a stack, as the secrets view shows it. Never carries a value. */
export interface StackSecretView {
  name: string;
  /** Containers in the stack that carry this variable. */
  containers: string[];
  /** The name looks like a credential. */
  secretish: boolean;
  vaultKey?: string | null;
  origin?: BindingOrigin | null;
  state: BindingState;
}

/** The secrets picture for one stack, plus what it means for the backup modes. */
export interface StackSecretsReport {
  connectorInstanceId: string;
  stackName: string;
  variables: StackSecretView[];
  /** Secret-looking variables with no vault binding. */
  unbound: string[];
  /** Credentials written literally inside the compose file. */
  inlineComposeSecrets: string[];
  /** Host files that are themselves credentials (`*_FILE`, compose `secrets:`). Not captured. */
  fileSecrets: string[];
  /** True when `reference` mode could be used for this stack right now. */
  referenceReady: boolean;
  /** Why not, when referenceReady is false. */
  referenceBlockedBy?: string;
}

/** Bind a variable to an existing vault key, or promote its live value into a new one. */
export interface BindSecretInput {
  varName: string;
  /** Bind to this existing key. Omit with `promote` to have a key generated. */
  vaultKey?: string;
  /** Read the live value off the host and write it into the vault under `vaultKey`. */
  promote?: boolean;
}

/** Which stacks reference each vault key — the vault's reverse index. */
export interface SecretUsage {
  vaultKey: string;
  uses: { connectorInstanceId: string; hostName?: string; stackName: string; varName: string; origin: BindingOrigin }[];
}

// ── Quiesce & hooks (Phase 5) ────────────────────────────────────────────────

/**
 * A command run inside one of the stack's own containers, around the capture.
 *
 * The usual shape is a database dump in a pre-hook, which is what lets a live
 * database be backed up consistently without stopping the stack: redirect the
 * dump into a path inside a volume that is already being captured, e.g.
 * `pg_dump -U postgres app > /var/lib/postgresql/data/cerebro-dump.sql`.
 */
export interface StackHook {
  /** Target by compose service name… */
  service?: string;
  /** …or by exact container name. One of the two is required. */
  container?: string;
  /** Run with `sh -c`, so redirects and pipes work. */
  cmd: string;
  /**
   * Also capture the command's stdout into the snapshot under this filename.
   * For small outputs only (config dumps, `mysqldump` of a tiny schema) — a large
   * dump should redirect into a captured volume instead of being buffered.
   */
  captureTo?: string;
}

/** Restore a snapshot into a throwaway sandbox, health-check it, and tear it down. */
export interface VerifyRestoreInput {
  targetId: string;
  snapshotId: string;
  /** Where to run the trial. Defaults to the host the snapshot came from. */
  destInstanceId: string;
  /** Needed when the snapshot's secrets are sealed. */
  passphrase?: string;
  /** Leave the sandbox running instead of tearing it down (for poking at it). */
  keep?: boolean;
}

// ── Stack migrator (move a stack between Docker hosts) ───────────────────────
// See docs/stack-migrator.md. Reuses the backup capture + restore pipeline, adds
// host→host image transfer and a cold cutover. Session-only (backup:restore).

/** How a service's image will be made present on the target host. */
export type MigrateImageMethod =
  | 'present' // already on the target
  | 'pull' // pullable from a registry the target reaches
  | 'transfer' // built on the source / not pullable → docker save|load
  | 'rebuild'; // built from source natively ON the target (cross-arch safe)

/** One image the migration must place on the target, with its planned strategy. */
export interface MigrateImagePlanItem {
  ref: string;
  method: MigrateImageMethod;
}

/**
 * A service whose image is built from source (`build:` in the compose) and whose
 * build context Cerebro can reach from Git — so the migrator can rebuild it
 * natively on the target instead of copying the source host's (possibly
 * wrong-architecture) binary. See docs/stack-migrator.md.
 */
export interface MigrateBuildService {
  service: string;
  /** The image tag the rebuilt image is given (what the compose references). */
  image: string;
  /** Build context within the repo (relative to the compose file's directory). */
  context: string;
  /** Dockerfile relative to the context (default "Dockerfile"). */
  dockerfile: string;
}

/** Where the migration run currently is. */
export type MigrateStep =
  | 'planned'
  | 'transferring-images'
  | 'pre-copying'
  | 'pre-restoring'
  | 'quiescing'
  | 'capturing'
  | 'restoring'
  | 'verifying'
  | 'awaiting-cutover' // target up + verified, source stopped — operator flips ingress, then completes
  | 'completing'
  | 'cancelling'
  | 'done'
  | 'failed'
  | 'cancelled'
  | 'rolled_back';

/**
 * Automated-cutover ingress: a Cloudflare tunnel route or NPM proxy host for the
 * stack's public hostname, repointed source→target at cutover (P2). Optional — a
 * migration without it just leaves the operator to flip ingress by hand.
 */
export interface MigrateIngressSpec {
  /** A Cloudflare or NPM connector instance that fronts the hostname. */
  instanceId: string;
  hostname: string;
  /** The published host port the hostname routes to. */
  port: number;
  /** Cloudflare only: the tunnel the route lives on. */
  tunnelId?: string;
  /** NPM only: certificate to attach when a new proxy host is created. */
  certificateId?: number;
  /**
   * Cloudflare only: the ingress rule's path matcher, when it's a path-based route
   * (same hostname, multiple rules). Carried so the flip repoints the exact rule and
   * doesn't collapse path variants.
   */
  path?: string;
  /**
   * Relative priority within its connector/tunnel (lower = evaluated first). Cloudflare
   * tunnel ingress is first-match-wins, so order matters. Informational on cutover — the
   * flip edits each rule IN PLACE, so the live rule order (and trailing catch-all) is
   * preserved; surfaced so the operator can see/trust the priority.
   */
  order?: number;
}

/** Ask Cerebro to work out what moving this stack would involve (read-only). */
export interface MigratePlanInput {
  sourceInstanceId: string;
  stackName: string;
  destInstanceId: string;
  /** Defaults to the source stack name. */
  destStackName?: string;
  /** The restic repo to broker capture→restore through. */
  repoTargetId: string;
  /** Capture options used only when the source has no existing backup policy. */
  secretMode?: SecretMode;
  transfer?: TransferMode;
  includeBinds?: string[];
  /**
   * Optional automated-cutover ingress routes to flip at completion (P2). A stack
   * can front multiple public hostnames (across Cloudflare and/or NPM), so this is
   * a list — every route is repointed source→target on cutover and back on rollback.
   */
  ingressRoutes?: MigrateIngressSpec[];
  /**
   * Replace a same-named stack already on the target: its containers are removed
   * (named volumes kept and restored into) before the restore, and the source's data
   * is restored over them. Without this, a running same-named target stack is a plan
   * conflict that blocks Start. Intended for repeated migrations onto the same target.
   */
  overwriteTarget?: boolean;
  /**
   * Published host-port remap (old host port → new host port) for ports already taken
   * on the target. Rewrites the compose (and `.env` for ${VAR} ports) before redeploy,
   * updates any ingress route that pointed at a remapped port, and — for a replicator
   * stack — the deployment's stored port on re-point.
   */
  portMap?: Record<string, number>;
  /** Resolved `${VAR}` host-port env sets (VAR → new port); filled in by start() from the
   *  portMap and applied to the target `.env`. Not sent by the client. */
  portEnv?: Record<string, number>;
  /** The compose to migrate when the stack has none Cerebro could read — the reviewed/edited
   *  reconstruction (from MigratePlan.synthesizedCompose). Used for the capture + redeploy. */
  composeOverride?: string;
}

/** One pre-flight readiness check, shown as a checklist before the operator starts. */
export interface PreflightCheck {
  id: string;
  label: string;
  /** pass = green; warn = proceed with caution; fail = blocks Start unless overridden. */
  status: 'pass' | 'warn' | 'fail';
  detail?: string;
}

/** A replicator deployment the source stack belongs to (so we can re-point it). */
export interface MigrateReplicatorLink {
  deploymentId: string;
  /** The deployment's instance name, for display. */
  name: string;
}

/** An existing ingress route detected pointing at the source stack — offered to
 *  pre-fill the automatic-cutover ingress flip. Extends the spec with display info. */
export interface MigrateIngressSuggestion extends MigrateIngressSpec {
  /** Where it was found — 'cloudflare' | 'npm'. */
  source: string;
  /** Human label, e.g. "app.example.com via Main Cloudflare (Cloudflare)". */
  label: string;
}

/** What a migration would do — shown for review before anything runs. */
export interface MigratePlan {
  sourceInstanceId: string;
  sourceHostName?: string;
  stackName: string;
  destInstanceId: string;
  destHostName?: string;
  destStackName: string;
  repoTargetId: string;
  /** True when a saved backup policy for the source stack will be reused as-is. */
  usingExistingPolicy: boolean;
  secretMode: SecretMode;
  /** Named volumes that will be copied. */
  volumes: string[];
  /** Bind-mount host paths in the stack (copied only if opted in). */
  binds: string[];
  /** Per-image placement strategy on the target. */
  images: MigrateImagePlanItem[];
  /** Host ports the stack publishes, flagged if already taken on the target, with the
   *  publishing service and a suggested free port for real conflicts (for remapping). */
  ports: { hostPort: number; containerPort?: string; service?: string; inUse: boolean; heldBySameStack?: boolean; suggested?: number }[];
  /** Sealed-secret snapshots need a passphrase to rebuild the target .env. */
  needsPassphrase: boolean;
  /** The automated-cutover ingress routes, echoed back when supplied. */
  ingressRoutes?: MigrateIngressSpec[];
  /** Pre-flight readiness checks (disk, compose, repo, arch, …). A `fail` blocks Start. */
  checks: PreflightCheck[];
  /** Estimated total volume data to copy, in bytes (best-effort, from the source daemon). */
  estimatedDataBytes?: number;
  /** Set when the source stack is an App Replicator deployment — offer to re-point it. */
  replicator?: MigrateReplicatorLink | null;
  /**
   * Build-from-source services whose images Cerebro could rebuild natively on the
   * target (the compose declares `build:` and a Git source is known). Empty when
   * nothing can be rebuilt. See `rebuildImages` on the start input.
   */
  buildServices?: MigrateBuildService[];
  /** True when `buildServices` is non-empty — the "Rebuild on target" option applies. */
  rebuildAvailable?: boolean;
  /** Existing ingress routes detected at the source (all of them) — pre-fill the cutover flip. */
  ingressSuggestions?: MigrateIngressSuggestion[];
  /** True when no compose could be read for the stack (e.g. a Portainer-deployed stack). */
  composeUnavailable?: boolean;
  /** When composeUnavailable, a compose reconstructed from the running containers — shown
   *  for the operator to review/edit and sent back as `composeOverride` on start. */
  synthesizedCompose?: string;
  conflicts: string[];
  warnings: string[];
}

/** Start a migration. */
export interface StartMigrateInput extends MigratePlanInput {
  /** Needed when the source's secrets are sealed (embed mode). */
  passphrase?: string;
  /** Proceed despite plan conflicts (the UI makes the operator opt in). */
  force?: boolean;
  /**
   * Quiesce (stop) the source before the final volume copy for a consistent
   * capture — the honest default for stateful stacks. Set false for a warm copy
   * of a stateless stack. Defaults to true.
   */
  quiesceSource?: boolean;
  /**
   * Warm pre-copy (P3): back up the running stack first to seed the restic repo,
   * so the quiesced final capture is just a fast delta — shrinks the downtime
   * window for large volumes. Only applies when quiescing. Defaults to true.
   */
  warmPrecopy?: boolean;
  /**
   * Live-ish (P4): also pre-restore the warm snapshot onto the target while the
   * source still runs, so the stop-the-world window is just the delta capture +
   * a fast delta restore. Only applies on top of a warm pre-copy. Defaults to true.
   */
  preRestore?: boolean;
  /**
   * Remap included bind-mount host paths to different paths on the target
   * (source path → target path). Paths not listed are restored to the same path.
   */
  bindMap?: Record<string, string>;
  /**
   * Write back credential files the capture sealed (compose `secrets: file:` host
   * paths). Needs embed/raw secrets (reference mode carries no file contents).
   */
  restoreCredentialFiles?: boolean;
  /**
   * When the source stack is an App Replicator deployment, re-point that deployment
   * (and its ingress routes) to the migrated stack on completion, so the replicator
   * keeps managing it instead of pointing at the dead source. Defaults to true when
   * a replicator deployment is detected.
   */
  repointReplicator?: boolean;
  /**
   * Rebuild build-from-source images natively on the target instead of copying the
   * source host's binaries — the fix for a cross-architecture migration (e.g.
   * aarch64 → x86_64). Only meaningful when `rebuildAvailable` on the plan; the
   * migrator clones the stack's Git source on the target and `docker build`s each
   * `buildServices` image there. Defaults to false (copy/pull, as before).
   */
  rebuildImages?: boolean;
}

/** One migration attempt (append-only history). */
export interface StackMigrationRun {
  id: string;
  sourceInstanceId: string;
  sourceHostName?: string;
  stackName: string;
  destInstanceId: string;
  destHostName?: string;
  destStackName: string;
  repoTargetId: string;
  step: MigrateStep;
  /** running | success | error. */
  status: string;
  message?: string | null;
  /** Snapshot the capture produced (once it has). */
  snapshotId?: string | null;
  /** Per-image strategy chosen, as JSON on the row. */
  images?: MigrateImagePlanItem[];
  /** Whether the source stack is still present (false after a confirmed teardown). */
  sourceKept: boolean;
  /** The automated-cutover ingress routes attached to this migration, if any. */
  ingressRoutes?: MigrateIngressSpec[];
  /** True once the hostname(s) have been repointed to the target at cutover. */
  ingressFlipped: boolean;
  /** The App Replicator deployment this stack belongs to, if re-pointing was requested. */
  replicatorDeploymentId?: string | null;
  /** True once that replicator deployment has been re-pointed to the target. */
  replicatorRepointed?: boolean;
  durationMs?: number | null;
  /** Only returned by the single-run endpoint. */
  log?: string | null;
  startedAt: string;
  finishedAt?: string | null;
  /** Dismissed (soft-archived) terminal runs are hidden from the default list but kept
   *  for history; the list can opt back in with includeArchived. */
  archived?: boolean;
}

// ── Scheduled test restores (docs/stack-backup.md, "Scheduled test restores") ──

/** One global rotation: each run test-restores the stacks verified longest ago. */
export interface VerifySchedule {
  enabled: boolean;
  frequency: 'daily' | 'weekly';
  /** 0 = Sunday. Weekly only. */
  dayOfWeek: number;
  hour: number;
  minute: number;
  /** Docker host to run the trials on. null = each stack's own host. */
  scratchInstanceId: string | null;
  /** How many stacks each run tests (1–10). */
  stacksPerRun: number;
}

export interface VerifyScheduleStatus extends VerifySchedule {
  scratchHostName?: string | null;
  nextRunAt?: string | null;
  /** True while a scheduled or manual rotation is running. */
  running: boolean;
  lastRunAt?: string | null;
  lastRunMessage?: string | null;
}

// ── Whole-host restore (docs/stack-backup.md, "Restoring a whole host") ──

export interface HostRestorePlanInput {
  /** The Docker host the stacks were backed up from. */
  sourceInstanceId: string;
  /** Where to restore them. May be the same host (rebuilt) or another one. */
  destInstanceId: string;
}

export type HostRestoreStackStatus = 'ready' | 'warning' | 'blocked' | 'no-snapshot';

export interface HostRestoreStackPlan {
  policyId: string;
  stackName: string;
  targetId: string;
  targetName: string;
  snapshotId: string | null;
  snapshotShortId: string | null;
  snapshotTime: string | null;
  status: HostRestoreStackStatus;
  /** Has a compose file — the stack can be brought back up, not just its data. */
  hasCompose: boolean;
  volumes: number;
  binds: number;
  /** Sealed secrets with no stored passphrase — the .env cannot be rebuilt unattended. */
  missingPassphrase: boolean;
  conflicts: string[];
  warnings: string[];
  /** Volumes / paths that already exist on the destination and would be written into. */
  overwrites: string[];
  /** Images with no build for the destination CPU, or built locally. */
  imageProblems: string[];
}

export interface HostRestorePlan {
  sourceInstanceId: string;
  sourceHostName: string;
  destInstanceId: string;
  destHostName: string;
  sourcePlatform?: string | null;
  destPlatform?: string | null;
  stacks: HostRestoreStackPlan[];
}

export interface HostRestoreInput extends HostRestorePlanInput {
  /** The stacks to restore, in order. Each restores its listed snapshot. */
  stacks: { policyId: string; snapshotId: string }[];
  /** Bring each stack up after restoring it. */
  deploy: boolean;
  /** Restore captured bind paths too (on by default for a whole host). */
  includeBinds: boolean;
  imageVersion?: 'pinned' | 'tag';
  /** Required when any selected stack overwrites existing data: the destination host's name. */
  confirmHost?: string;
}

export interface HostRestoreItem {
  policyId: string;
  stackName: string;
  snapshotId: string;
  /** pending | running | success | error | skipped. */
  status: string;
  restoreRunId?: string | null;
  message?: string | null;
}

export interface HostRestoreJob {
  id: string;
  sourceInstanceId: string;
  sourceHostName: string;
  destInstanceId: string;
  destHostName: string;
  /** running | success | partial | error. */
  status: string;
  items: HostRestoreItem[];
  message?: string | null;
  startedAt: string;
  finishedAt?: string | null;
}
