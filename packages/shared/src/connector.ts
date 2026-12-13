/**
 * The connector (extension) contract.
 *
 * This is the seam between the Cerebro core and any extension (Proxmox, AWS,
 * Entra, ...). A connector ships a manifest (declarative — the UI renders its
 * config form and screens from this) plus a runtime module implementing the
 * lifecycle methods below. Keep this stable; it's the public API extensions
 * build against.
 */

/** A single configurable field on a connector's setup form. */
export interface ConnectorConfigField {
  key: string;
  label: string;
  type: 'text' | 'password' | 'url' | 'number' | 'boolean' | 'select' | 'textarea';
  /** Marks the value as a secret → stored in the encrypted vault, never returned to the UI. */
  secret?: boolean;
  required?: boolean;
  placeholder?: string;
  help?: string;
  /** For type: 'select'. */
  options?: { label: string; value: string }[];
  default?: string | number | boolean;
}

/** A labelled external reference link shown on the connector's setup screen. */
export interface ConnectorReferenceLink {
  label: string;
  url: string;
}

/**
 * Connector-specific documentation the UI renders alongside the setup form —
 * so, e.g., a Proxmox connector can spell out the exact API-token permissions
 * it needs and link to the relevant docs.
 */
export interface ConnectorHelp {
  /** Short overview / what this connector does. */
  overview?: string;
  /** Ordered setup steps (plain text; rendered as a numbered list). */
  setupSteps?: string[];
  /** Permissions/roles the credentials must have on the target system. */
  requiredPermissions?: string[];
  /** External documentation links. */
  referenceLinks?: ConnectorReferenceLink[];
  /** Freeform caution / notes shown as a callout. */
  notes?: string;
  /** Copyable code samples shown on the setup screen (e.g. a full IAM policy JSON). */
  codeSamples?: ConnectorCodeSample[];
}

export interface ConnectorCodeSample {
  title: string;
  /** Optional short description shown above the code block. */
  description?: string;
  /** Language hint (e.g. "json") — used for the label only. */
  language?: string;
  code: string;
}

/** Declarative description of a connector. The core reads this; it never imports connector code to render config. */
export interface ConnectorManifest {
  /** Stable unique id, e.g. "proxmox". */
  id: string;
  name: string;
  description: string;
  /** Semver of the connector itself, independent of Cerebro core. */
  version: string;
  /** Lucide icon name or a bundled asset key — used in the UI. */
  icon?: string;
  /** Fields rendered on the "Add / Configure" screen. */
  configFields: ConnectorConfigField[];
  /** Resource kinds this connector manages, e.g. ["vm", "lxc"]. Drives generic list views. */
  resourceKinds: ConnectorResourceKind[];
  /** Parameterized operations (create/deploy/etc.) rendered as forms in the UI. */
  operations?: ConnectorOperation[];
  /** Connector-specific reference material for the setup screen. */
  help?: ConnectorHelp;
  /**
   * True if this connector can push live resource updates (see Connector.subscribeLive).
   * The UI opens a live stream and updates rows in place instead of only polling.
   */
  live?: boolean;
}

export interface ConnectorResourceKind {
  /** e.g. "vm" */
  id: string;
  /** e.g. "Virtual Machines" */
  label: string;
  /**
   * Canonical bucket this kind rolls up into on the cross-connector dashboard
   * (e.g. a Proxmox "qemu" and an AWS "ec2" both belong to "vm"). Lets the
   * dashboard aggregate and drill down across connectors that name their kinds
   * differently. Omit for kinds that shouldn't appear in a dashboard bucket
   * (e.g. templates). Canonical values: 'vm' | 'container'.
   */
  category?: 'vm' | 'container';
  /** Actions this kind supports, e.g. ["start", "stop", "restart"]. */
  actions: ConnectorAction[];
  /** Nested collections a resource of this kind contains (e.g. snapshots). */
  subResources?: ConnectorSubResourceKind[];
  /** Whether resources of this kind offer an interactive console. */
  console?: boolean;
  /** Set false for read-only kinds so the UI hides the delete control (default: deletable). */
  deletable?: boolean;
}

/**
 * Where the backend should relay a console WebSocket to, and how the browser client
 * should authenticate. The core relays bytes; it doesn't understand the protocol.
 */
export interface ConnectorConsoleTarget {
  /** Upstream WebSocket URL to relay to. */
  url: string;
  /** Headers for the upstream connection (e.g. auth token). */
  headers?: Record<string, string>;
  /** WebSocket subprotocols to request upstream. */
  protocols?: string[];
  /** Verify the upstream TLS certificate. */
  rejectUnauthorized?: boolean;
  /**
   * Console protocol for the browser client. 'vnc'/'terminal' relay to a WebSocket
   * `url`; 'docker-exec'/'docker-logs' bridge to a raw upstream (see `raw`).
   */
  type: 'vnc' | 'terminal' | 'docker-exec' | 'docker-logs';
  /** One-time password handed to the browser client (VNC/RFB auth). */
  password?: string;
  /** Message the relay sends upstream immediately on connect (e.g. terminal auth line). Kept server-side. */
  initMessage?: string;
  /**
   * For raw upstreams (e.g. Docker exec/logs, which hijack an HTTP connection
   * rather than speaking WebSocket): the core opens a socket, sends `request`,
   * reads past the HTTP response headers, then bridges the byte stream to the
   * browser WebSocket. Present instead of using `url`.
   */
  raw?: RawConsoleUpstream;
}

/** A raw (non-WebSocket) console upstream the core bridges to the browser. */
export interface RawConsoleUpstream {
  /** Unix socket path (local Docker), OR host+port (+tls) for a TCP/TLS daemon. */
  socketPath?: string;
  host?: string;
  port?: number;
  tls?: { ca?: string; cert?: string; key?: string; rejectUnauthorized?: boolean };
  /** Raw HTTP request (request line + headers + optional body) sent after connecting. */
  request: string;
  /**
   * 'raw' pipes bytes as-is (an exec TTY). 'docker-multiplexed' strips Docker's
   * 8-byte stdout/stderr frame headers (logs on a non-TTY container).
   */
  framing: 'raw' | 'docker-multiplexed';
  /** Ignore client→upstream bytes (read-only log viewers). */
  readOnly?: boolean;
  /**
   * Docker exec id. When set, the relay treats text frames from the browser as
   * out-of-band control messages (e.g. `{"resize":{"cols","rows"}}` → a
   * POST /exec/<id>/resize) and only binary frames as keystrokes.
   */
  execId?: string;
}

/**
 * Where the core should proxy a media/stream request for a resource (e.g. a
 * camera feed), and how to authenticate upstream. The core issues a GET to
 * `url` with `headers` and pipes the bytes straight to the browser — so an
 * <img>/<video> can point at a same-origin Cerebro endpoint and never see the
 * upstream credentials. Same idea as ConnectorConsoleTarget, over plain HTTP.
 */
export interface ConnectorStreamTarget {
  /** Upstream URL the core GETs and pipes back. */
  url: string;
  /** Headers for the upstream request (e.g. Authorization). Kept server-side. */
  headers?: Record<string, string>;
  /** Verify the upstream TLS certificate. */
  rejectUnauthorized?: boolean;
  /**
   * How the browser should render it: 'mjpeg' and 'snapshot' go in an <img>,
   * 'hls' is an m3u8 playlist for a video player. A hint for the client only.
   */
  format: 'mjpeg' | 'snapshot' | 'hls';
  /** Content-Type to send when the upstream response omits one. */
  contentType?: string;
}

/** A collection nested under a resource (e.g. a VM's snapshots). */
export interface ConnectorSubResourceKind {
  /** e.g. "snapshot" */
  id: string;
  /** e.g. "Snapshots" */
  label: string;
  labelSingular?: string;
  /** Operation id (in manifest.operations, scope 'resource') that creates one. */
  createOperationId?: string;
  /** Per-item actions, each backed by a resource-scoped operation. */
  itemActions?: ConnectorSubResourceAction[];
}

export interface ConnectorSubResourceAction {
  id: string;
  label: string;
  /** Operation id (in manifest.operations) invoked for this action. */
  operationId: string;
  /** The value key under which the sub-resource's id is passed to the operation. */
  paramKey: string;
  confirm?: string;
  intent?: 'default' | 'destructive';
}

export interface ConnectorAction {
  id: string;
  label: string;
  /** Whether the action changes state (needs connectors:action + confirmation in UI). */
  mutating: boolean;
  /** Optional confirmation copy shown before running. */
  confirm?: string;
  /** If set, the UI only offers this action when the resource's status is one of these. */
  showWhenStatus?: string[];
  /** Visual hint for the UI: 'default' | 'destructive'. */
  intent?: 'default' | 'destructive';
}

/** A normalized resource returned by a connector's list() — the UI renders these generically. */
export interface ConnectorResource {
  id: string;
  kind: string;
  name: string;
  status?: string;
  /** Free-form key/value details shown in the resource drawer. */
  details?: Record<string, string | number | boolean | null>;
  /**
   * Structured key/value labels (e.g. AWS resource tags) the UI can render as
   * chips and use to filter / group the list. Distinct from `details`, which is
   * free-form display data. Omit or leave empty when the resource has none.
   */
  tags?: Record<string, string>;
}

/**
 * Response of the resource-list endpoint. The server serves the last-good list
 * from an in-memory cache on open (fast) and only re-fetches live from the
 * connector on an explicit refresh; `syncedAt` is when the returned list was
 * actually fetched live, and `stale` is true when it came from the cache.
 */
export interface ConnectorResourceList {
  resources: ConnectorResource[];
  /** ISO time the returned list was last fetched live, or null if never. */
  syncedAt: string | null;
  /** True when these rows came from the cache rather than a fresh live fetch. */
  stale: boolean;
}

/** A labelled value in a resource's detail view. */
export interface ConnectorDetailItem {
  label: string;
  value: string;
  /** Optional hint so the UI can style, e.g. 'status', 'mono'. 'link' renders
   *  `value` as an external link (its href). 'warn' renders the value in an
   *  attention color (amber) — e.g. "update available". */
  variant?: 'default' | 'mono' | 'status' | 'link' | 'warn';
  /** Makes the row open another resource's detail in this connector (e.g. a stack's
   *  member container → that container's detail, where its actions live). */
  to?: { kind: string; id: string };
}

export interface ConnectorDetailGroup {
  title: string;
  items: ConnectorDetailItem[];
}

/** A read-only code/text block in a resource's detail view (e.g. a stack's compose). */
export interface ConnectorCodeBlock {
  title: string;
  /** Language hint for the label (e.g. 'yaml'). */
  language?: string;
  content: string;
}

/** Rich, read-only detail for a single resource (rendered in a drawer). */
export interface ConnectorResourceDetail {
  id: string;
  kind: string;
  name: string;
  status?: string;
  groups: ConnectorDetailGroup[];
  /** Optional read-only code blocks shown below the groups (e.g. compose + .env). */
  code?: ConnectorCodeBlock[];
}

export interface ConnectorContext {
  /** Decrypted config values (including secrets) for this connector instance. */
  config: Record<string, unknown>;
  /** The connector instance's id. Lets a connector scope instance-specific state (e.g. sync history). */
  instanceId?: string;
  /** Structured logger scoped to this connector instance. */
  log: (level: 'debug' | 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>) => void;
}

export interface TestConnectionResult {
  ok: boolean;
  message: string;
  /** Optional details, e.g. server version. */
  details?: Record<string, string>;
}

/** A field in an operation form. Richer than ConnectorConfigField: supports dynamic
 *  options, cross-field dependencies, and conditional visibility. */
export interface ConnectorFormField {
  key: string;
  label: string;
  /** 'image' renders a file picker that stores the chosen image as a (resized) data-URL string. */
  type: 'text' | 'password' | 'number' | 'boolean' | 'select' | 'textarea' | 'image';
  required?: boolean;
  help?: string;
  placeholder?: string;
  default?: string | number | boolean;
  /** Static dropdown options. */
  options?: { label: string; value: string }[];
  /** Populate options dynamically from the connector via this source id. */
  optionsSource?: string;
  /** Re-fetch options / re-evaluate when any of these field values change. */
  dependsOn?: string[];
  /** Only show this field when another field currently equals this value. */
  showWhen?: { field: string; equals: string | number | boolean };
}

/** A parameterized operation a connector exposes (e.g. "Deploy from template"). */
export interface ConnectorOperation {
  id: string;
  label: string;
  description?: string;
  /** 'create' produces a new resource of `kind`; 'resource' acts on an existing resourceId. */
  scope: 'create' | 'resource';
  /** The resource kind this operation relates to. Optional for kind-agnostic resource ops. */
  kind?: string;
  icon?: string;
  submitLabel?: string;
  intent?: 'default' | 'destructive';
  /** If true (and the op has no fields), the UI starts it immediately without a dialog and
   *  surfaces progress in the page's running-operation banner — for long jobs like backups. */
  background?: boolean;
  fields: ConnectorFormField[];
  /** If true, the UI fetches initial field values from the connector when the form opens. */
  prefill?: boolean;
  /** Re-fetch prefill values when any of these fields change (e.g. deploy re-reads the chosen template). */
  prefillDependsOn?: string[];
}

export interface ConnectorOption {
  label: string;
  value: string;
  description?: string;
}

export interface OperationResult {
  ok: boolean;
  message: string;
  /** Id of a newly created resource, if the operation created one. */
  createdResourceId?: string;
  /**
   * Structured result payload for operations invoked programmatically (e.g. by the
   * App Replicator's deploy engine) rather than through the operation UI, which needs
   * to read back values the operation produced — an ECR repository URI, a registry
   * auth token, a task-definition revision, a list of tagged ARNs, etc. UI-driven
   * operations leave this undefined.
   */
  data?: Record<string, unknown>;
}

/** Callback a connector uses to report progress lines during a long operation. */
export type OperationProgress = (step: string) => void;

/** A single aggregate metric a connector reports for the dashboard. */
export interface OverviewMetric {
  key: string;
  label: string;
  value: number;
  unit?: string;
  /** Optional ISO timestamp the value is current as of (e.g. billing data that lags/updates slowly). */
  asOf?: string;
}

/** A connector's at-a-glance summary for the dashboard. */
export interface ConnectorOverview {
  metrics: OverviewMetric[];
  /** A sample of managed resources (for the radar / live list). */
  guests: { name: string; kind: string; status: string; node: string }[];
}

/** An infrastructure host/node a connector manages (e.g. a Proxmox node). */
export interface ConnectorNode {
  name: string;
  status: string;
  cpuPct: number;
  memUsedBytes?: number;
  memTotalBytes?: number;
  vcpus?: number;
  uptimeSeconds?: number;
  /** 1 / 5 / 15 minute load averages, when the source reports them. */
  loadAvg?: number[];
  /** CPU time spent waiting on disk I/O, %. */
  ioWaitPct?: number;
  swapUsedBytes?: number;
  swapTotalBytes?: number;
  /** Root filesystem of the node. */
  rootUsedBytes?: number;
  rootTotalBytes?: number;
  cpuModel?: string;
  cpuSockets?: number;
  cpuCores?: number;
  kernel?: string;
  /** Platform version (e.g. Proxmox "pve-manager/9.1.2/…"). */
  version?: string;
  guestsRunning?: number;
  guestsTotal?: number;
  /** Why the node's detail (beyond the summary figures) couldn't be read. */
  detailError?: string;
}

/** The runtime interface every connector module must implement. */
export interface Connector {
  manifest: ConnectorManifest;
  testConnection(ctx: ConnectorContext): Promise<TestConnectionResult>;
  listResources(ctx: ConnectorContext, kind: string): Promise<ConnectorResource[]>;
  performAction(
    ctx: ConnectorContext,
    kind: string,
    resourceId: string,
    actionId: string,
  ): Promise<{ ok: boolean; message: string }>;
  /** Optional: rich read-only detail for one resource. */
  describeResource?(
    ctx: ConnectorContext,
    kind: string,
    resourceId: string,
  ): Promise<ConnectorResourceDetail>;
  /** Optional: list a nested collection under a resource (e.g. a VM's snapshots). */
  listSubResources?(
    ctx: ConnectorContext,
    kind: string,
    resourceId: string,
    subKind: string,
  ): Promise<ConnectorResource[]>;
  /** Optional: permanently delete a resource. */
  deleteResource?(
    ctx: ConnectorContext,
    kind: string,
    resourceId: string,
  ): Promise<{ ok: boolean; message: string }>;
  /** Optional: an at-a-glance summary for the dashboard (counts, usage, resource sample). */
  overview?(ctx: ConnectorContext): Promise<ConnectorOverview>;
  /** Optional: drop any internal caches (e.g. long-cached billing data) so the next fetch is fresh. */
  invalidateCache?(ctx: ConnectorContext): void | Promise<void>;
  /** Optional: list the infrastructure nodes/hosts this connector manages. */
  listNodes?(ctx: ConnectorContext): Promise<ConnectorNode[]>;
  /** Optional: open an interactive console; returns where the core should relay to. */
  openConsole?(
    ctx: ConnectorContext,
    kind: string,
    resourceId: string,
    mode: 'vnc' | 'serial' | 'shell' | 'logs',
  ): Promise<ConnectorConsoleTarget>;
  /**
   * Optional: resolve a media stream (e.g. a camera feed) for a resource. The
   * core GETs the returned target and pipes the bytes to the browser, so the
   * upstream credentials never reach the client. `mode` is a connector-specific
   * variant selector (e.g. 'mjpeg' | 'snapshot').
   */
  openStream?(
    ctx: ConnectorContext,
    kind: string,
    resourceId: string,
    mode: string,
  ): Promise<ConnectorStreamTarget>;
  /**
   * Optional: stream live resource updates. Calls `onUpdate` with a normalized
   * resource (its `kind` set) whenever one changes upstream. Resolves to an
   * unsubscribe function the core calls when the client disconnects.
   */
  subscribeLive?(
    ctx: ConnectorContext,
    onUpdate: (resource: ConnectorResource) => void,
  ): Promise<() => void>;
  /** Optional: resolve dynamic dropdown options for an operation form field. */
  resolveOptions?(
    ctx: ConnectorContext,
    sourceId: string,
    values: Record<string, unknown>,
  ): Promise<ConnectorOption[]>;
  /** Optional: initial field values for an operation form (prefill). */
  operationDefaults?(
    ctx: ConnectorContext,
    operationId: string,
    resourceId: string | undefined,
    values: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  /** Optional: run a parameterized operation. Long-running work reports via onProgress.
   *  `signal` aborts when the user cancels the job — connectors may ignore it or use it
   *  to stop child processes / long transfers. */
  runOperation?(
    ctx: ConnectorContext,
    operationId: string,
    resourceId: string | undefined,
    values: Record<string, unknown>,
    onProgress: OperationProgress,
    signal?: AbortSignal,
  ): Promise<OperationResult>;
}
