/**
 * Import Portainer stacks into App Replicator (docs/portainer-import.md).
 *
 * Phase 1 is read-and-register only: Cerebro reads each stack's compose (the
 * text from Portainer's web editor), env and Git settings through a Portainer
 * connector, drafts an App Replicator app from it for review, and registers it.
 * Nothing here stops, deletes or changes a running stack.
 */
import type { IntrospectResult, ReplicatorFixedPort, ReplicatorVariable } from './replicator';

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
  kind: 'relative-bind' | 'env-file';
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
}
