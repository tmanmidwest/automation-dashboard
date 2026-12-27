// App Replicator — register a Git-repo app once, then materialize it as many
// isolated deployments onto a Docker host. See docs/app-replicator.md.
//
// The compose file IS the manifest: a repo's variables/ports/secrets are derived
// from Docker Compose's own `${VAR:-default}` interpolation (see the server-side
// compose introspector), so an app needs no hand-authored manifest. Apps that
// configure themselves through an `env_file:` instead of compose interpolation
// contribute their keys too, read from the env file the repo commits (typically
// `.env.example`); the operator can also add variables by hand.

/** How a detected compose variable is used, which drives how the deploy form treats it. */
export type ReplicatorVarRole =
  | 'host_port' // the host-port segment of a `ports:` mapping — a published host port
  | 'host_ip' // the host-IP segment of a `ports:` mapping (e.g. 0.0.0.0) — a bind address, not a port
  | 'image_tag' // appears in `image:` — auto-managed per deployment (isolation)
  | 'container_name' // appears in `container_name:` — auto-managed per deployment
  | 'secret' // name looks secret (password/token/key/…) — stored in the vault
  | 'plain'; // an ordinary configuration value

/**
 * Where a variable came from. Compose `${VAR}` tokens are structural (they drive
 * ports/image/container isolation); env-file entries come from an `env_file:`
 * target or a committed `.env.example`, which many apps use *instead* of compose
 * interpolation; manual entries were added by the operator and survive a schema
 * refresh. See docs/app-replicator.md.
 */
export type ReplicatorVarSource = 'compose' | 'env_file' | 'manual';

/** One variable detected in an app's compose file. */
export interface ReplicatorVariable {
  name: string;
  /** Default from `${VAR:-default}` (undefined when the repo declares none). */
  default?: string | null;
  role: ReplicatorVarRole;
  /** The compose service the variable belongs to (best-effort). */
  service?: string | null;
  /** For host_port: the fixed internal container port (right side of the mapping). */
  containerPort?: number | null;
  /** No default in the repo — the operator must supply a value. */
  required: boolean;
  /** Effective secret flag: the role heuristic, overridable per-variable at register time. */
  secret: boolean;
  /** Provenance; absent on schemas stored before env-file support (treat as 'compose'). */
  source?: ReplicatorVarSource;
  /** The env file this came from, relative to the repo root (source === 'env_file'). */
  envFile?: string | null;
  /** Comment lines above the entry in an env file — surfaced as help text in the form. */
  comment?: string | null;
}

/** A catalog entry: a reusable app template registered once. */
export interface ReplicatorApp {
  id: string;
  name: string;
  /** Null for an app registered from a pasted compose (see `compose`). */
  gitUrl: string | null;
  gitRef: string;
  gitPath?: string | null;
  /** Vault secret key (kind='git') to authenticate a private repo; null = public. */
  gitCredKey?: string | null;
  variables: ReplicatorVariable[];
  /** Reachable ports not backed by an adjustable `${VAR}` (literals, ranges, host-network, manual). */
  fixedPorts: ReplicatorFixedPort[];
  /** True when the repo has no compose file and Cerebro generates one (from its Dockerfile or a detected layout) at deploy time. */
  usesGeneratedCompose: boolean;
  /** Set for an app registered from a pasted compose file; it has no Git repo. */
  compose?: string | null;
  /** Set when the app was imported from another tool (e.g. a Portainer stack). */
  importedFrom?: import('./portainer-import').ReplicatorImportSource | null;
  createdAt: string;
  updatedAt: string;
  /** How many deployments reference this app (list view). */
  deploymentCount?: number;
  /**
   * Pinned to a version tag ("v1.4.2") and the repo has a newer stable release tag
   * ("v1.5.0"). Moving to it means changing `gitRef`; nothing moves on its own.
   */
  newerRelease?: string | null;
  /** Browser links for the repo (GitHub / GitLab / Bitbucket / Gitea / Forgejo only). */
  links?: ReplicatorAppLinks;
}

/** Where to read about an app's source in a browser. */
export interface ReplicatorAppLinks {
  repo?: string;
  /** The repo's releases page. */
  releases?: string;
  /** The page for `newerRelease` (its release notes, or the tag). */
  newerRelease?: string;
}

/**
 * How a deployment's containers are reachable on the host:
 * - 'published' — a `ports:` mapping binds a host port to a container port.
 * - 'host_network' — the service runs with `network_mode: host`, so it binds the
 *   host port directly (no mapping); the reachable port is whatever the app
 *   listens on (often a `PORT`-style env var).
 */
export type ReplicatorPortMode = 'published' | 'host_network';

/** A reachable port of a deployment (what ingress can target). */
export interface ReplicatorPort {
  service: string;
  /**
   * The env var that sets this host port, or null when the compose hardcodes it
   * (a literal `ports:` mapping) — a fixed port can't be remapped per instance.
   */
  variable: string | null;
  hostPort: number;
  containerPort: number;
  /** Absent/'published' for a `ports:` mapping; 'host_network' for host networking. */
  mode?: ReplicatorPortMode;
  /** False when the host port is hardcoded in the repo and can't be changed. */
  adjustable?: boolean;
  /** End of a published range (`3000-3002:3000-3002`); the start is `hostPort`. */
  hostPortEnd?: number | null;
  /** 'udp' for a `/udp` mapping; otherwise tcp. */
  protocol?: 'tcp' | 'udp';
  /**
   * Set when this deployment moved a port the compose hardcodes: the host port the
   * compose itself says (range start). `hostPort` is where it really binds; Cerebro
   * rewrites that one mapping in the compose it hands to Docker, per deployment.
   */
  composeHostPort?: number | null;
}

/**
 * Identifies a hardcoded published port across the app schema and a deployment's
 * moves: service, the host port the compose declares, and protocol.
 */
export function fixedPortKey(p: { service?: string | null; hostPort: number; protocol?: 'tcp' | 'udp' }): string {
  return `${p.service ?? 'app'}|${p.hostPort}|${p.protocol === 'udp' ? 'udp' : 'tcp'}`;
}

/** True for a port the compose hardcodes as a literal `ports:` mapping — the kind a deployment can move. */
export function isMovableFixedPort(p: ReplicatorFixedPort): boolean {
  return p.mode === 'published' && !p.adjustable && p.source !== 'manual';
}

/**
 * A reachable port detected in the compose file that is NOT backed by an
 * adjustable `${VAR}` — a literal mapping, a port range, a host-network binding,
 * or one the operator added by hand. Stored on the app alongside its variable
 * schema, since the deploy flow reads the stored schema rather than re-reading the
 * repo. Parameterized ports (`${APP_PORT:-8080}:80`) stay modeled as `host_port`
 * variables instead; these are everything else. See docs/app-replicator.md.
 */
export interface ReplicatorFixedPort {
  service: string | null;
  containerPort: number;
  /** The host port it binds (range start when hostPortEnd is set). */
  hostPort: number;
  hostPortEnd?: number | null;
  mode: ReplicatorPortMode;
  protocol?: 'tcp' | 'udp';
  /**
   * For a host-network port whose listen port comes from an env var (e.g.
   * `PORT`): the var name, so the effective host port tracks the chosen value.
   * Null for a hardcoded literal.
   */
  variable?: string | null;
  /** True when the host port follows an env var and can therefore be changed. */
  adjustable: boolean;
  /** How Cerebro knows about it — 'compose' from the repo, 'manual' operator-added. */
  source?: 'compose' | 'manual';
}

/**
 * Which backend a deployment runs on. 'docker' materializes it as a compose stack
 * on a Docker host over SSH (the original target); 'ecs' builds the image and runs
 * it on AWS Fargate fronted by a cloudflared sidecar. See
 * docs/app-replicator-ecs-target.md.
 */
export type TargetKind = 'docker' | 'ecs';

/**
 * Account-specific facts an ECS deploy needs that the compose file can't provide.
 * Configured once on the AWS connector instance (not per deployment). Cerebro
 * selects existing infrastructure here (subnets/SGs/roles/cluster) — it never
 * creates a VPC, subnet, security group, or IAM role.
 */
export interface EcsDeploymentProfile {
  /** Existing ECS cluster name (Cerebro lazily creates it only if absent). */
  cluster: string;
  /** Subnets for awsvpc networking (from the connector's existing subnet picker). */
  subnetIds: string[];
  /** Security group(s) for the Fargate tasks. */
  securityGroupIds: string[];
  /**
   * Security group(s) for the shared ALB (inbound 80). Required to expose an ECS
   * deployment publicly; without it the service runs but gets no load balancer.
   */
  albSecurityGroupIds: string[];
  /** Pre-provisioned task execution role (ECR pull + logs write). */
  taskExecutionRoleArn: string;
  /** Optional app-level task role. */
  taskRoleArn?: string;
  /** ENABLED public IP — needed for egress when subnets are public with no NAT. */
  assignPublicIp?: boolean;
  /** Docker connector instance used to build + push the image (else chosen at deploy). */
  builderInstanceId?: string;
  /** Cloudflare connector instance whose named tunnel the sidecar joins. */
  cloudflareInstanceId?: string;
}

/** Teardown handles for an ECS deployment (persisted on the deployment row). */
export interface EcsDeploymentRefs {
  cluster: string;
  serviceArn: string;
  /** Task-definition family — every revision is deregistered on teardown. */
  taskDefFamily: string;
  /** ECR repository name (…/cerebro/<project>) — force-deleted on teardown. */
  ecrRepositoryName: string;
  /** CloudWatch log group (/cerebro/<project>). */
  logGroupName: string;
  /** The Docker connector instance the image was built on. */
  builderInstanceId: string;
  /** The app's primary published container port (the ALB target-group port). */
  routedContainerPort?: number;
  /** Shared ALB ARN fronting this deployment (present when ingress is wired). */
  albArn?: string;
  /** The ALB's DNS name — the CNAME target for ingress DNS records. */
  albDnsName?: string;
  /** The ALB's HTTP:80 listener ARN — where host-header rules are added. */
  albListenerArn?: string;
  /** This deployment's target group ARN (deleted on teardown). */
  targetGroupArn?: string;
  /** The container the target group forwards to. */
  targetContainerName?: string;
}

/**
 * One operator-added environment entry on a deployment — a key the app reads that
 * neither the compose file nor any committed env file mentions, or one that
 * differs per instance rather than per app (those can't live on the shared app
 * schema). Written into the deployment's `.env` alongside the schema variables.
 */
export interface ExtraEnvEntry {
  name: string;
  /**
   * Plaintext value. On a redeploy a blank value for an entry already marked
   * secret keeps the stored one, mirroring how schema secrets behave.
   */
  value?: string;
  /** Store the value in the vault rather than on the deployment row. */
  secret: boolean;
}

/**
 * One operator-added volume mount on a deployment. The compose file is the shared
 * app manifest, so it can't know host-specific paths — a NAS share, a local data
 * directory — and those differ per instance anyway, so a mount lives on the
 * deployment rather than the app (same reasoning as an extra env entry). Cerebro
 * writes these into a generated `docker-compose.override.yml` merged at
 * `docker compose up` time, leaving the repo's own compose untouched so a schema
 * refresh or an upstream change never clobbers them. Docker target only — ECS /
 * Fargate has no host filesystem to bind.
 */
export interface ReplicatorMount {
  /** The compose service the mount attaches to (a real service name in the repo's compose). */
  service: string;
  /** 'bind' = an existing absolute host path; 'volume' = a Docker named volume (declared top-level). */
  type: 'bind' | 'volume';
  /** For 'bind': an absolute host path that must already exist. For 'volume': the volume name. */
  source: string;
  /** Absolute path inside the container. */
  target: string;
  /** Mount read-only (`:ro`) — recommended for shares the app shouldn't write to. */
  readOnly: boolean;
}

/** `deleting` = the delayed-deletion hold ran out and the teardown is running. */
export type ReplicatorDeploymentStatus = 'pending' | 'deployed' | 'error' | 'updating' | 'stopped' | 'deleting';

/** One running instance of an app on a target host. */
export interface ReplicatorDeployment {
  id: string;
  appId: string;
  appName?: string;
  /** Operator-chosen name → sanitized compose project name. */
  name: string;
  project: string;
  /**
   * Which backend this deployment runs on. Absent/`'docker'` for the original
   * Docker-host target; `'ecs'` for AWS Fargate.
   */
  targetKind?: TargetKind;
  /**
   * The target ConnectorInstance id. Historically named for Docker (the first and
   * only target); for an ECS deployment this is the AWS connector instance.
   */
  dockerInstanceId: string;
  dockerInstanceName?: string;
  /** ECS teardown handles (present only when targetKind === 'ecs'). */
  ecs?: EcsDeploymentRefs | null;
  /** Non-secret resolved variable values (keyed by variable name). */
  values: Record<string, string>;
  /** Names of variables whose values live in the vault (`deployment:<id>:<name>`). */
  secretVars: string[];
  /** Operator-added non-secret env entries (keyed by name). */
  extraEnv: Record<string, string>;
  /** Names of operator-added entries whose values live in the vault. */
  extraSecretVars: string[];
  /** Operator-added volume mounts (bind/named) layered on via a compose override. Docker only. */
  extraMounts: ReplicatorMount[];
  ports: ReplicatorPort[];
  status: ReplicatorDeploymentStatus;
  /** Live sub-step while a deploy/redeploy runs (e.g. "Building images…"); null when settled. */
  phase?: string | null;
  lastMessage?: string | null;
  deployedCommit?: string | null;
  /** Set when the update-check sweep found the repo has moved ahead of the deployed commit. */
  updateAvailable?: boolean;
  /** The remote tip commit that's available but not yet deployed. */
  availableCommit?: string | null;
  /** Browser links for the deployed code and what changed since (Git apps on a known host). */
  links?: ReplicatorDeploymentLinks;
  /**
   * Published-image updates for this deployment's containers, read from the Docker
   * Fleet registry check (Docker targets only; absent until Fleet has seen the stack).
   */
  images?: ReplicatorImageStatus;
  /** Ingress routes fronting this deployment's ports (Phase 2). */
  ingress?: ReplicatorIngress[];
  /**
   * Delayed-deletion hold: ISO time the deployment will be torn down, or null when
   * no deletion is pending. Cancel clears it. See docs/app-replicator.md.
   */
  deleteAt?: string | null;
  /** Seconds left on the hold when this response was built (avoids client clock skew). */
  deleteInSeconds?: number | null;
  /** Who scheduled the pending deletion. */
  deleteRequestedBy?: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Where to read about a deployment's code in a browser. */
export interface ReplicatorDeploymentLinks {
  /** The deployed commit. */
  commit?: string;
  /** Compare view: deployed commit → available commit (only when an update is waiting). */
  changes?: string;
}

/**
 * One container's published-image news:
 * - `pull` — the tag it runs has a newer image in the registry (a redeploy pulls it).
 * - `base` — built on the host, and the image it was built FROM has a newer copy
 *   (a redeploy rebuilds on it).
 * - `newer` — pinned to a version tag and a newer release tag exists (`newerTag`);
 *   moving to it is a compose edit, never automatic.
 * - `unknown` — the registry couldn't be asked (`reason`), e.g. a private image.
 */
export interface ReplicatorImageUpdate {
  kind: 'pull' | 'base' | 'newer' | 'unknown';
  container: string;
  service?: string;
  image: string;
  /** "Docker Hub", "ghcr.io", … */
  registry?: string;
  currentVersion?: string;
  availableVersion?: string;
  /** Build date (ISO) of the image the tag points at now. */
  availableCreated?: string;
  newerTag?: string;
  /** For `base`: the image it was built from. */
  baseRef?: string;
  reason?: string;
  /** Release notes, from the image's OCI source label. */
  notesUrl?: string;
}

export interface ReplicatorImageStatus {
  /**
   * The Fleet snapshot predates the deployment's last change (e.g. an Update that just
   * finished), so what it says is about the OLD containers. `updates` is empty until
   * Fleet has looked again (about a minute); the page polls meanwhile.
   */
  pending?: boolean;
  /** When the registries were last asked (ISO, newest across the containers). */
  checkedAt?: string;
  /** How many containers of the deployment Fleet knows about. */
  containers: number;
  /** Only the containers with something to say; empty = every image is current or built here. */
  updates: ReplicatorImageUpdate[];
}

/** Result of asking to delete a deployment (starts the hold, or deletes now). */
export interface ReplicatorDeleteResult {
  ok: boolean;
  message: string;
  /** Set when a hold was started (or was already running); absent after an immediate delete. */
  deleteAt?: string | null;
  deleteInSeconds?: number | null;
}

// ── DTOs ──────────────────────────────────────────────────────────

/** Introspect a repo's compose file into a variable/port schema (register step 1). */
export interface IntrospectRepoInput {
  /** Omit when `compose` is given. */
  gitUrl?: string;
  gitRef?: string;
  gitPath?: string;
  gitCredKey?: string | null;
  /** A pasted compose file to read instead of a Git repo (it must not `build:`). */
  compose?: string;
}

export interface IntrospectResult {
  variables: ReplicatorVariable[];
  /** Reachable ports not backed by an adjustable `${VAR}` (literals, ranges, host-network). */
  fixedPorts: ReplicatorFixedPort[];
  services: string[];
  /** Path to the compose file used within the repo (or the generated wrapper name). */
  composePath: string;
  usesGeneratedCompose: boolean;
  /** Env files read out of the repo, relative to its root (e.g. `.env.example`). */
  envFiles: string[];
  warnings: string[];
  /** The ref actually cloned, when the requested one didn't exist and the repo's default branch was used. */
  resolvedRef?: string;
  /** The compose Cerebro generated (usesGeneratedCompose only), for review at register time. */
  generatedCompose?: string;
  /**
   * Set when the repo couldn't be run as-is: nothing was detected, so the schema
   * is empty and the app can't be registered until a starter is picked (or a path
   * typed) and the repo introspected again.
   */
  needsStarter?: boolean;
  /** Files in the repo Cerebro could start from — pass a starter's `path` back as `gitPath`. */
  starters?: ReplicatorStarter[];
}

/** A sample/nested compose file or a Dockerfile found in a repo that has none at its root. */
export interface ReplicatorStarter {
  kind: 'compose' | 'dockerfile';
  /** Repo-relative path; used as the app's compose path when picked. */
  path: string;
}

/** What a schema refresh would change relative to the app's stored variables. */
export interface ReplicatorSchemaDiff {
  /** Variables in the repo now but not in the stored schema. */
  added: string[];
  /**
   * Variables in the stored schema but no longer in the repo. Hand-added
   * variables (`source: 'manual'`) are never listed here — they survive a refresh.
   */
  removed: string[];
  /** Variables whose role changed (e.g. a bind IP reclassified from host_port → host_ip). */
  roleChanged: { name: string; from: ReplicatorVarRole; to: ReplicatorVarRole }[];
}

/**
 * Result of re-introspecting a registered app's repo, merged against its stored
 * schema (new vars added, gone vars dropped, operator secret toggles preserved).
 * Read-only preview — the operator applies it via the app PATCH.
 */
export interface RefreshSchemaResult {
  /** The proposed merged variable schema. */
  variables: ReplicatorVariable[];
  /** The proposed merged fixed-port list (operator-added ports preserved). */
  fixedPorts: ReplicatorFixedPort[];
  diff: ReplicatorSchemaDiff;
  composePath: string;
  usesGeneratedCompose: boolean;
  /** Env files read out of the repo, relative to its root (e.g. `.env.example`). */
  envFiles: string[];
  warnings: string[];
}

/** Register a reviewed app into the catalog. */
export interface RegisterAppInput {
  name: string;
  /** Required unless `compose` is given. */
  gitUrl?: string;
  gitRef?: string;
  gitPath?: string;
  gitCredKey?: string | null;
  /** The reviewed/adjusted variable schema (secret flags may have been toggled). */
  variables: ReplicatorVariable[];
  /** The reviewed fixed-port list (operator may have added or removed ports). */
  fixedPorts?: ReplicatorFixedPort[];
  usesGeneratedCompose?: boolean;
  /** A pasted compose file: the app runs it as-is, with no Git repo. */
  compose?: string;
}

/** Deploy an app as a new isolated instance. */
export interface DeployInput {
  /**
   * Target ConnectorInstance id (a Docker connector for a 'docker' deploy, an AWS
   * connector for an 'ecs' deploy). Named for Docker for backward compatibility.
   */
  dockerInstanceId: string;
  /** Which backend to deploy on. Absent = 'docker' (backward compatible). */
  targetKind?: TargetKind;
  name: string;
  /** Non-secret variable values keyed by name (missing → the repo default). */
  values: Record<string, string>;
  /** Secret variable values keyed by name (plaintext, one-time; stored in the vault). */
  secrets: Record<string, string>;
  /** Chosen host port per host_port variable name. */
  ports: Record<string, number>;
  /**
   * Docker only: new host ports for ports the compose hardcodes, keyed by
   * `fixedPortKey` of the compose's own mapping. Cerebro rewrites just those
   * mappings in this deployment's copy of the compose; the app is untouched.
   */
  fixedPortMoves?: Record<string, number>;
  /** Env entries beyond the app's schema, added by the operator for this instance. */
  extraEnv?: ExtraEnvEntry[];
  /** Volume mounts to layer on for this instance (bind/named). Docker target only. */
  mounts?: ReplicatorMount[];
  /** `docker compose build --no-cache` — for repos that build their own image. */
  forceRebuild?: boolean;
  /** ECS only: Fargate task CPU units (e.g. '256'); default 256. */
  taskCpu?: string;
  /** ECS only: Fargate task memory in MiB (e.g. '512'); default 512. */
  taskMemory?: string;
}

/**
 * Redeploy an existing deployment. With `edit` false/absent it re-runs the stored
 * config (pull latest / rebuild). With `edit: true` the supplied maps are merged
 * over the stored config and persisted before the redeploy, so the operator can
 * change values, rotate secrets, or move host ports without tearing down.
 */
export interface RedeployInput {
  /** `docker compose build --no-cache` — rebuild locally-built images from scratch. */
  forceRebuild?: boolean;
  /** Apply the maps below before redeploying (an edit), rather than reusing the stored config. */
  edit?: boolean;
  /** Edited non-secret values (name→value). A key left out keeps the stored value. */
  values?: Record<string, string>;
  /** Rotated secrets (name→value). A key left out or blank keeps the stored secret. */
  secrets?: Record<string, string>;
  /** Edited host ports (host_port var name→port). A key left out keeps the stored port. */
  ports?: Record<string, number>;
  /**
   * Edited moves for hardcoded compose ports (`fixedPortKey` → host port). A key
   * left out keeps the stored move; the compose's own port moves it back.
   */
  fixedPortMoves?: Record<string, number>;
  /**
   * The complete set of env extras after the edit — it **replaces** the stored
   * ones rather than merging, so an entry left out is removed (and its vault
   * secret deleted). Unlike `values`/`secrets`, extras have no repo schema to
   * fall back to, so removal has to be expressible.
   */
  extraEnv?: ExtraEnvEntry[];
  /**
   * The complete set of volume mounts after the edit — it **replaces** the stored
   * ones (an omitted mount is removed), for the same reason as `extraEnv`: a mount
   * has no repo manifest to fall back to, so removal has to be expressible.
   * Omit the field entirely to leave the stored mounts untouched.
   */
  mounts?: ReplicatorMount[];
}

/** A suggested free host port for one host_port variable. */
export interface PortSuggestion {
  variable: string;
  service: string;
  containerPort: number;
  suggested: number;
}

/** Target host facts for the deploy wizard: used ports + suggestions + the ingress host IP. */
export interface DeployTargetInfo {
  hostIp: string;
  usedPorts: number[];
  suggestions: PortSuggestion[];
}

// ── Environment view (what actually gets written) ─────────────────

/**
 * Where one line of a deployment's `.env` came from. 'managed' is Cerebro's own
 * isolation (image tag, container name, allocated host port) and can't be edited;
 * the rest trace back to the app schema or the operator.
 */
export type DeploymentEnvOrigin = 'managed' | 'compose' | 'env_file' | 'manual' | 'extra';

/** One resolved line of a deployment's environment. */
export interface DeploymentEnvEntry {
  name: string;
  /**
   * The effective value — **null for a secret**. Secrets are never echoed here:
   * the vault's own step-up-gated reveal is the single audited path to plaintext,
   * and a second, weaker door to it would undercut that.
   */
  value: string | null;
  secret: boolean;
  origin: DeploymentEnvOrigin;
  /** The env file it was read from (origin 'env_file'). */
  envFile?: string | null;
  /** The repo's own `#` documentation for the key. */
  comment?: string | null;
  /** For a secret: the vault key holding the value, so it can be found there. */
  vaultKey?: string | null;
}

/** The environment a deployment will get, exactly as Cerebro would write it. */
export interface DeploymentEnvView {
  targetKind: TargetKind;
  /** Absolute path of the `.env` on the Docker host; null for ECS (no file). */
  path: string | null;
  /** How the environment reaches the containers on this target. */
  note: string;
  entries: DeploymentEnvEntry[];
}

/**
 * How the `.env` on the host compares with what Cerebro would write — catches a
 * hand-edit that the next redeploy would silently overwrite. Reports **key names
 * only**, never host values, so it can't become a way to read secrets back.
 */
export interface DeploymentEnvDrift {
  /** False when there's no readable file (ECS) or the host couldn't be reached. */
  available: boolean;
  message: string;
  /** Keys on the host that Cerebro wouldn't write. */
  onlyOnHost: string[];
  /** Keys Cerebro would write that the host's file lacks. */
  missingOnHost: string[];
  /** Keys in both whose values differ. */
  differing: string[];
}

// ── Ingress (Phase 2) ─────────────────────────────────────────────

export type ReplicatorIngressKind = 'cloudflare' | 'npm';

/** One ingress route exposing a deployment's published port to the outside. */
export interface ReplicatorIngress {
  id: string;
  deploymentId: string;
  kind: ReplicatorIngressKind;
  /** The Cloudflare / NPM connector instance that owns the route. */
  instanceId: string;
  instanceName?: string;
  /** Which published port this fronts (the compose service + host port). */
  service: string;
  hostPort: number;
  hostname: string;
  /** Teardown handle: CF → the tunnel id (route keyed by hostname); NPM → the proxy-host id. */
  ref: string;
  /** Convenience: https://<hostname>. */
  url: string;
  createdAt: string;
}

/**
 * An existing Cloudflare tunnel route or NPM proxy host that points at a stack —
 * found by scanning those connectors (not created by App Replicator), so an adopt
 * or a deployment can take it over and keep it pointed at the right host.
 */
export interface ReplicatorFoundRoute {
  /** Stable id for picking it: `kind|instanceId|hostname|path`. */
  key: string;
  kind: ReplicatorIngressKind;
  instanceId: string;
  instanceName: string;
  hostname: string;
  /** Cloudflare path rule (`/api`); such rules are re-pointed but not managed. */
  path?: string;
  tunnelId?: string;
  tunnelName?: string;
  proxyHostId?: string;
  /** Upstream as configured: scheme, host, port. */
  scheme: string;
  upstreamHost: string;
  port: number;
  /** Points at a container/service name, not the host: it can't follow a move by IP. */
  byName: boolean;
  /** Already an App Replicator route of this deployment (id), if so. */
  linkedIngressId?: string;
  /** Already an App Replicator route of ANOTHER deployment (its project), if so. */
  linkedElsewhere?: string;
}

/** A Cloudflare or NPM connector instance that can front a deployment. */
export interface IngressTarget {
  instanceId: string;
  name: string;
  kind: ReplicatorIngressKind;
}

/** A tunnel offered by a Cloudflare instance (for the ingress picker). */
export interface CfTunnelOption {
  id: string;
  name: string;
  /** False when the tunnel is locally-managed (its ingress can't be edited via the API). */
  editable: boolean;
}

/** A certificate offered by an NPM instance (id 0 = None / HTTP-only). */
export interface NpmCertOption {
  id: number;
  name: string;
}

/** Add an ingress route to a deployment's published port. */
export interface AddIngressInput {
  kind: ReplicatorIngressKind;
  instanceId: string;
  service: string;
  hostPort: number;
  hostname: string;
  /** Cloudflare: the tunnel to add the public-hostname route to. */
  tunnelId?: string;
  /** NPM: an existing certificate id to attach (0/omitted = HTTP-only). */
  certificateId?: number;
  /** NPM: force SSL when a cert is attached. */
  sslForced?: boolean;
}

/** A rough monthly cost estimate for an ECS/Fargate deployment. */
export interface EcsCostEstimate {
  /** Fargate task compute per month. */
  taskUsd: number;
  /** Public IPv4 address charge per month (AWS bills it since 2024). */
  publicIpUsd: number;
  total: number;
  note: string;
}

/**
 * Approximate monthly USD for a Fargate task at the given CPU/memory. Uses
 * us-east-1 on-demand rates and excludes the shared ALB, data transfer, and
 * ECR/logs storage — a deploy-wizard sanity figure, not a billing guarantee.
 */
export function estimateEcsMonthlyUsd(cpu: string, memoryMiB: string, opts?: { assignPublicIp?: boolean }): EcsCostEstimate {
  const HOURS = 730;
  const VCPU_HR = 0.04048;
  const GB_HR = 0.004445;
  const PUBLIC_IP_HR = 0.005;
  const round2 = (n: number) => Math.round(n * 100) / 100;
  const vcpu = (Number(cpu) || 256) / 1024;
  const gb = (Number(memoryMiB) || 512) / 1024;
  const taskUsd = round2((vcpu * VCPU_HR + gb * GB_HR) * HOURS);
  const publicIpUsd = opts?.assignPublicIp === false ? 0 : round2(PUBLIC_IP_HR * HOURS);
  return {
    taskUsd,
    publicIpUsd,
    total: round2(taskUsd + publicIpUsd),
    note: 'Approx us-east-1 Fargate rates; excludes the shared ALB (~$16+/mo per connector), data transfer, and ECR/logs storage.',
  };
}

/** A connector instance eligible as a deploy target (Docker host or AWS/ECS). */
export interface ReplicatorTarget {
  instanceId: string;
  name: string;
  /** Which backend this target deploys to. */
  targetKind: TargetKind;
  /** Docker: the SSH host IP (also the ingress forward host). ECS: the region. */
  hostIp: string;
  /** False when the target can't accept a deploy (Docker: no SSH; ECS: no profile). */
  deployable: boolean;
}

// ── Recently removed (restore) ────────────────────────────────────

/**
 * A removed deployment that can be put back. `source` says where Cerebro found it:
 * - `snapshot`: saved when it was removed (values, secrets, ports, mounts, routes).
 * - `history`: removed before snapshots existed. Rebuilt from the stack's last
 *   deploy in Cerebro's deploy history (its `.env`), so values and secrets come
 *   back but extra volume mounts, moved hardcoded ports and routes don't.
 */
export interface RemovedReplicatorDeployment {
  /** Opaque id for restore/forget: `snap_<id>` or `hist_<revisionId>`. */
  id: string;
  source: 'snapshot' | 'history';
  appId: string;
  appName: string;
  /** False when the app has since been unregistered (restore not possible). */
  appExists: boolean;
  name: string;
  project: string;
  dockerInstanceId: string;
  dockerInstanceName?: string;
  /** When it was removed (snapshot) or last deployed (history). */
  at: string;
  /** Host ports it published, for a quick look. */
  hostPorts: number[];
  /** Variables whose values will be restored (names only). */
  restoredValues: string[];
  /** Secrets whose values will be restored (names only). */
  restoredSecrets: string[];
  /** Ingress hostnames it had (snapshot only). */
  routes: string[];
  /**
   * Docker volumes on the host still labelled with this project, i.e. its data.
   * null when the host couldn't be checked.
   */
  volumes: string[] | null;
  /** Why restore would be blocked right now, if it would. */
  blocked?: string | null;
}

export interface RestoreRemovedResult {
  deployment: ReplicatorDeployment;
  /** Things the operator should know or finish by hand (routes not re-added, …). */
  notes: string[];
}
