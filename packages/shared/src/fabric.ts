/**
 * Cerebro Fabric — agent-brokered remote access (RDP / SSH).
 *
 * A tiny agent installed on a Linux/Windows box dials *out* to Cerebro over TLS
 * and holds one persistent connection open; Cerebro brokers RDP/SSH sessions
 * back down that connection. See docs/fabric-remote-access.md.
 *
 * Phase 1 is the control plane only: enrollment, the persistent agent
 * connection, heartbeat/liveness, and the /fabric inventory. No tunnels yet.
 */

import type { FabricHardwareCheckFrame, FabricHealthConfigFrame, FabricHealthFrame, FabricHealthNowFrame } from './health';
import type {
  FabricUpdatesCheckFrame,
  FabricUpdatesFrame,
  FabricUpdatesInstallFrame,
  FabricUpdatesLogFrame,
  FabricUpdatesRebootFrame,
  FabricUpdatesRepairFrame,
  FabricUpdatesResultFrame,
} from './os-updates';

/** Lifecycle of an agent as tracked on the Agent row. */
export type FabricAgentStatus = 'pending' | 'online' | 'offline' | 'revoked' | 'deleting';

/** A local endpoint on the box that the agent is willing to proxy to. */
export type FabricTargetKind = 'ssh' | 'rdp' | 'vnc';

/**
 * Agent mode. `endpoint` (default) proxies only to its own 127.0.0.1 services;
 * `waypoint` is a network gateway/bastion that proxies to operator-curated LAN
 * targets whose allow-list is pushed down from Cerebro. See docs/fabric-waypoints.md.
 */
export type FabricAgentMode = 'endpoint' | 'waypoint';

/** Route protocols. A Waypoint additionally supports `web` (a Remote Browser). */
export type FabricRouteKind = FabricTargetKind | 'web';

/**
 * Remote Browser web-credential autofill behavior for a `web` route.
 * `off` — never inject. `auto` — attempt fill on page load. `manual` — only when
 * the operator clicks "Inject" in the viewer (default). Only meaningful when a
 * `web`-kind `secretRef` is attached. See docs/fabric-remote-browser-credential-injection.md.
 */
export type FabricWebAutofillMode = 'off' | 'auto' | 'manual';

export interface FabricTargetDto {
  id: string;
  kind: FabricRouteKind;
  host: string; // 127.0.0.1 for endpoints; a LAN host for Waypoint routes
  port: number; // 22 | 3389 | custom
  label?: string | null;
  /** True when a vault credential is attached (server-injected at session time). */
  hasCredential: boolean;
  /** True when an SSH host key has been pinned for this target (TOFU). */
  hostKeyPinned: boolean;
  /** "discovered" (endpoint self-report) | "curated" (a Waypoint route). */
  source: 'discovered' | 'curated';
  /** Free-form grouping within a Waypoint (e.g. "Client A DMZ"). */
  group?: string | null;
  /** Remote Browser (`kind: 'web'`) only: the internal URL opened in the remote browser. */
  webUrl?: string | null;
  /** Remote Browser only: accept invalid/self-signed TLS certs for this route. */
  webIgnoreCertErrors?: boolean;
  /**
   * Remote Browser only: web-credential autofill behavior. Only meaningful when a
   * `web`-kind credential is attached (`hasCredential`). Defaults to `manual`.
   */
  webAutofill?: FabricWebAutofillMode;
}

/** Create/update a Waypoint route (curated LAN target). */
export interface FabricRouteInput {
  kind: FabricRouteKind;
  /** For ssh/rdp/vnc: the LAN host. For `web`: derived from `webUrl` (ignored). */
  host?: string;
  port?: number;
  label?: string | null;
  group?: string | null;
  /**
   * Attach a vault credential for server-side injection. For ssh/rdp/vnc routes a
   * matching ssh/rdp/vnc-kind secret; for `web` routes a `web`-kind secret whose
   * username/password are injected INTO the remote browser page (not returned to
   * the client). See docs/fabric-remote-browser-credential-injection.md.
   */
  secretRef?: string | null;
  /** Remote Browser only: the internal URL the remote browser opens. */
  webUrl?: string | null;
  /** Remote Browser only: accept invalid/self-signed TLS certs for this route. */
  webIgnoreCertErrors?: boolean;
  /** Remote Browser only: web-credential autofill behavior (defaults to `manual`). */
  webAutofill?: FabricWebAutofillMode;
}

/** How an agent reaches Cerebro (docs/fabric-remote-access.md#encrypted-connection). Null fields = not seen yet. */
export interface AgentConnectionDto {
  /** true = encrypted (wss/https) all the way from the agent; false = plaintext somewhere. */
  secure: boolean | null;
  /** e.g. "Cloudflare (HTTPS)", "direct HTTP". */
  via: string | null;
  /** Address Cerebro saw the connection come from (the tunnel/proxy host when proxied). */
  peer: string | null;
  /** Scheme of the agent's own CEREBRO_URL (agent 0.14+). */
  urlScheme: string | null;
  at: string | null;
}

export interface FabricAgentDto {
  id: string;
  name: string;
  hostname?: string | null;
  os?: string | null; // "linux" | "windows" | "darwin"
  osVersion?: string | null;
  agentVersion?: string | null;
  /** Primary local IPv4 of the box, reported by the agent. */
  localIp?: string | null;
  /** Free-form operator note. */
  notes?: string | null;
  tags: string[];
  status: FabricAgentStatus;
  /** "endpoint" (default) or "waypoint" (a LAN gateway). */
  mode: FabricAgentMode;
  /** Waypoint only: CIDR ranges permitted for ad-hoc connections (Phase 2). */
  egressCidrs: string[];
  /** Four-eyes: sessions through this agent need approval before they open. */
  requireApproval: boolean;
  lastSeenAt?: string | null; // ISO
  createdAt: string; // ISO
  /** True when this host has installed + validated the SSH CA trust. */
  caTrusted: boolean;
  /** Why the last SSH CA trust install on this host failed, in plain words (e.g. Remote Login
   *  is off on a Mac). Cleared when an install succeeds. Kept in memory on the server, so it
   *  reappears after a restart once the agent reconnects and auto-trust tries again. */
  caTrustError?: string | null;
  /** Set (ISO) when removal was requested; the row is a tombstone awaiting the
   *  box's self-uninstall + ack. Drives the "Removal pending" UI. */
  connection?: AgentConnectionDto;
  pendingUninstallAt?: string | null;
  /** Email of the user who requested removal. */
  pendingUninstallBy?: string | null;
  /** True once the box has exchanged a token for its credential (it has run the installer). */
  enrolled?: boolean;
  /** When the current install command's token stops working (ISO), or null if none is outstanding. */
  enrollExpiresAt?: string | null;
  targets: FabricTargetDto[];
}

/** Editable agent fields (PATCH /api/fabric/agents/:id). */
export interface FabricUpdateAgentInput {
  name?: string;
  tags?: string[];
  notes?: string | null;
  /** Waypoint only: ad-hoc egress CIDR ranges. */
  egressCidrs?: string[];
  /** Four-eyes gate: require approval for every session through this agent. */
  requireApproval?: boolean;
}

/**
 * A session request that is held for four-eyes approval instead of opening
 * immediately. The client polls `GET /api/fabric/approvals/:id` until it resolves.
 */
export interface FabricApprovalPending {
  pending: true;
  approvalId: string;
}

/** True for a held (pending-approval) response vs an immediate session ticket. */
export function isApprovalPending(
  r: FabricSessionTicket | FabricVncSessionTicket | FabricApprovalPending,
): r is FabricApprovalPending {
  return (r as FabricApprovalPending).pending === true;
}

export type FabricApprovalState = 'pending' | 'approved' | 'denied' | 'expired' | 'error';

/** A pending approval as shown to an approver (no credentials are ever exposed). */
export interface FabricApprovalDto {
  id: string;
  agentId: string;
  agentName: string;
  agentMode: FabricAgentMode;
  kind: FabricRouteKind;
  target: string; // host:port or URL, for display
  requesterEmail?: string | null;
  createdAt: string; // ISO
  expiresAt: string; // ISO
  state: FabricApprovalState;
}

/** The requester's poll result for their own held request. */
export interface FabricApprovalStatus {
  state: FabricApprovalState;
  /** Present once approved and the session minted. */
  ticket?: FabricVncSessionTicket;
  /** Set when state is 'denied'/'expired'/'error'. */
  error?: string;
  decidedByEmail?: string | null;
}

export interface FabricSessionDto {
  id: string;
  agentId: string;
  agentName?: string;
  targetKind: FabricTargetKind;
  userId: string;
  userEmail?: string | null;
  startedAt: string; // ISO
  endedAt?: string | null; // ISO
  bytesUp: number;
  bytesDown: number;
  /** True when a playable session recording exists (RDP). */
  hasRecording: boolean;
}

/**
 * Returned once when an operator registers a new machine. The `credential` is
 * shown a single time — it is the one-time enrollment token the installer
 * exchanges for the agent's long-lived credential. Never stored in plaintext.
 */
export interface FabricEnrollmentDto {
  agent: FabricAgentDto;
  /** One-time enrollment token (plaintext; shown once). */
  enrollToken: string;
  enrollExpiresAt: string; // ISO
  /** Cerebro base URL the agent should dial. */
  url: string;
  /** True for a "fresh install" command: the installer drops the box's saved credential first. */
  fresh?: boolean;
  /** Copy-paste install one-liners. */
  installLinux: string;
  installWindows: string;
}

// ---------------------------------------------------------------------------
// Agent ⟷ broker control protocol over the agent WebSocket.
//
// Two message kinds share the one socket, distinguished by WebSocket opcode:
//   • TEXT   = JSON control frames (identity, liveness, stream lifecycle below).
//   • BINARY = tunnel data frames: a 4-byte big-endian streamId prefix followed
//              by the raw payload bytes (see FABRIC_STREAM_HEADER_BYTES). This is
//              the multiplexer — many concurrent RDP/SSH streams ride one socket,
//              keyed by streamId, reusing the WebSocket's own framing.
// ---------------------------------------------------------------------------

/** agent → broker: first frame after the socket opens, announcing identity. */
export interface FabricHelloFrame {
  t: 'hello';
  agentVersion: string;
  os: string;
  osVersion?: string;
  hostname?: string;
  /** Primary local IPv4 of the box, for display. */
  localIp?: string;
  /** How the agent was installed. Absent ⇒ "endpoint" (older agents). A waypoint
   * self-reports no targets; its allow-list is pushed via hello-ack / set-allow. */
  mode?: FabricAgentMode;
  targets: Array<{ kind: FabricTargetKind; host: string; port: number; label?: string }>;
  /** When the machine booted, unix seconds (agent 0.12+). Tells a real restart from a dropped connection. */
  bootTime?: number;
  /** Scheme of the agent's configured CEREBRO_URL: "https" (dials wss://) or "http" (plaintext ws://). Agent 0.14+. */
  urlScheme?: 'https' | 'http' | '';
}

/** agent → broker: periodic liveness beat (~15s). */
export interface FabricHeartbeatFrame {
  t: 'heartbeat';
}

/**
 * agent → broker: the set of locally-reachable targets changed since `hello`
 * (e.g. the operator turned on Screen Sharing / Remote Login after the agent
 * connected). The broker reconciles these exactly like a hello's targets, so a
 * newly-enabled service appears without restarting the agent.
 */
export interface FabricTargetsFrame {
  t: 'targets';
  targets: Array<{ kind: FabricTargetKind; host: string; port: number; label?: string }>;
}

/** broker → agent: acknowledges `hello`, echoes the resolved agent id. */
export interface FabricHelloAckFrame {
  t: 'hello-ack';
  agentId: string;
  /** Interval (ms) the broker wants heartbeats at. */
  heartbeatMs: number;
  /** Latest agent version the broker serves; an older agent self-updates. */
  latestAgentVersion?: string;
  /** Health reporting cadence in ms (0 = off). docs/health-monitoring.md */
  healthIntervalMs?: number;
  /** base64 raw ed25519 public key for agent-update signing. The agent pins this on
   *  first receipt and verifies every self-update binary against it (fail-closed).
   *  Absent when signing isn't configured — the agent then keeps its legacy path. */
  updateSigningPublicKey?: string;
  /** Waypoint only: the curated allow-list of LAN targets this gateway may dial.
   * Sent on connect so a waypoint (which self-discovers nothing) knows its reach.
   * Endpoints ignore this — their allow-list is self-built. */
  allow?: FabricAllowEntry[];
  /** Waypoint only: CIDR ranges permitted for ad-hoc connections (Phase 2). */
  egressCidrs?: string[];
}

/** A single host:port a Waypoint is permitted to dial. */
export interface FabricAllowEntry {
  host: string;
  port: number;
}

/**
 * broker → agent (Waypoint only): replace the curated allow-list live, without a
 * reconnect. Sent whenever an operator adds/edits/removes a route so the
 * reachable set updates immediately. The agent stays default-deny for anything
 * off this list (plus egressCidrs, Phase 2).
 */
export interface FabricSetAllowFrame {
  t: 'set-allow';
  allow: FabricAllowEntry[];
  egressCidrs?: string[];
}

/** broker → agent: keep-alive / liveness probe. */
export interface FabricPingFrame {
  t: 'ping';
}

/** broker → agent: the agent has been deleted — stop the service and remove
 * itself from the machine (best-effort; only reaches a currently-online agent). */
export interface FabricUninstallFrame {
  t: 'uninstall';
}

/**
 * broker → agent: trust this SSH CA public key — install it and add a
 * `TrustedUserCAKeys` line to sshd_config, validating with `sshd -t` before
 * reloading. Opt-in per machine (operator-triggered). The agent replies with a
 * {@link FabricCaResultFrame}.
 */
export interface FabricInstallCaFrame {
  t: 'install-ca';
  caPublicKey: string;
}

/** agent → broker: outcome of an `install-ca` request (for audit/UX). */
export interface FabricCaResultFrame {
  t: 'ca-result';
  ok: boolean;
  error?: string;
}

/**
 * agent → broker: the agent received an `uninstall` command and is removing
 * itself now. On this ack the broker purges the (tombstoned) agent row — the
 * positive confirmation that the box acted on the delete. Sent just before the
 * agent stops its own service and exits.
 */
export interface FabricUninstallAckFrame {
  t: 'uninstall-ack';
}

/**
 * agent → broker: the box's SSH host public key, offered for signing into a host
 * certificate so clients can verify the host via the CA (no TOFU prompts). Sent
 * as part of the `install-ca` flow.
 */
export interface FabricHostKeyFrame {
  t: 'host-key';
  publicKey: string;
  /** e.g. 'ed25519' — the agent maps this back to the host key file to certify. */
  keyType: string;
}

/** broker → agent: the signed host certificate to install (HostCertificate). */
export interface FabricHostCertFrame {
  t: 'host-cert';
  certificate: string;
  keyType: string;
}

/** Prefix + slug for the host-cert principal / SSH HostKeyAlias, so the CLI's
 *  `HostKeyAlias=cerebro.<slug>` matches the host cert the broker signs. Keep the
 *  slug rules in sync with `slug()` in cli/main.go. */
export const FABRIC_HOST_ALIAS_PREFIX = 'cerebro.';
export function fabricSlug(name: string): string {
  const out = (name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  return out || 'host';
}
export function fabricHostAlias(name: string): string {
  return FABRIC_HOST_ALIAS_PREFIX + fabricSlug(name);
}

// --- Stream lifecycle (Phase 2). streamId is broker-allocated per connection. ---

/** broker → agent: dial a local target and attach a new data stream. */
export interface FabricOpenStreamFrame {
  t: 'open-stream';
  streamId: number;
  host: string;
  port: number;
}

/** agent → broker: the dial succeeded; the stream is live. */
export interface FabricStreamOpenedFrame {
  t: 'stream-opened';
  streamId: number;
}

/** agent → broker: the dial failed (or was refused by the allow-list). */
export interface FabricStreamErrorFrame {
  t: 'stream-error';
  streamId: number;
  error: string;
}

/** either direction: tear a stream down. */
export interface FabricCloseStreamFrame {
  t: 'close-stream';
  streamId: number;
}

// --- Remote Desktop (Fabric Remote Desktop P1). docs/fabric-remote-desktop.md ---

/**
 * broker → agent: set up a one-click remote-desktop session on the box, using the
 * broker-chosen one-time credential. The agent enables the real logged-in desktop's
 * remote access (e.g. gnome-remote-desktop RDP on Wayland) and replies with the
 * loopback port the broker should then broker an RDP/VNC session to.
 */
export interface FabricDesktopStartFrame {
  t: 'desktop-start';
  /** Correlates the reply. */
  id: string;
  username: string;
  password: string;
  /** Preferred protocol; the agent may return a different one it could actually enable. */
  proto?: 'rdp' | 'vnc';
  /** Requested desktop resolution for a bundled virtual desktop (the real RDP path resizes
   *  dynamically and ignores these). The agent clamps to a sane range and defaults if absent. */
  width?: number;
  height?: number;
}

/** agent → broker: outcome of `desktop-start`. On ok, `proto`+`port` say what to broker. */
export interface FabricDesktopStartedFrame {
  t: 'desktop-started';
  id: string;
  ok: boolean;
  proto?: 'rdp' | 'vnc';
  /** Loopback port on the agent the desktop server listens on (e.g. 3389). */
  port?: number;
  /**
   * Agent-generated one-time credential the operator must connect with, when it differs from
   * the one the broker sent. The bundled virtual desktop (P2) uses this: VNC auth truncates to
   * 8 chars, so the agent mints its own VNC password rather than reusing the broker's longer
   * secret. Absent for the real-session RDP path, where the broker's credential was applied.
   */
  credential?: string;
  /** Which path the agent took: the box's real logged-in desktop, or a bundled virtual one. */
  mode?: 'real' | 'virtual';
  /** Human-readable detail — surfaced to the operator, especially on failure. */
  message?: string;
}

/** broker → agent: tear down the remote-desktop session started under `id`. */
export interface FabricDesktopStopFrame {
  t: 'desktop-stop';
  id: string;
}

/** agent → broker: the desktop session was torn down. */
export interface FabricDesktopStoppedFrame {
  t: 'desktop-stopped';
  id: string;
  ok: boolean;
}

/** broker → agent: bring back the socket proxy container (docs/cerebro-plumbing.md). Signed like updates-repair. */
export interface FabricProxyRescueFrame {
  t: 'proxy-rescue';
  runId: string;
  container: string;
  /** Host port Cerebro reaches the proxy on; the agent checks it answers there afterwards. */
  port: number;
  issuedAt?: number;
  sig?: string;
}

export interface FabricProxyRescueOutcome {
  ok: boolean;
  /** restored-previous | started | restarted | none */
  action: string;
  message: string;
  /** The proxy answers on its port afterwards (checked from the agent's own machine). */
  answers?: boolean;
}

/** agent → broker: outcome of `proxy-rescue`. */
export interface FabricProxyRescueResultFrame {
  t: 'proxy-rescue-result';
  runId: string;
  container: string;
  result: FabricProxyRescueOutcome;
}

export type FabricAgentToBroker =
  | FabricHelloFrame
  | FabricHeartbeatFrame
  | FabricTargetsFrame
  | FabricCaResultFrame
  | FabricUninstallAckFrame
  | FabricHostKeyFrame
  | FabricStreamOpenedFrame
  | FabricStreamErrorFrame
  | FabricCloseStreamFrame
  | FabricDesktopStartedFrame
  | FabricDesktopStoppedFrame
  | FabricHealthFrame
  | FabricUpdatesFrame
  | FabricUpdatesLogFrame
  | FabricUpdatesResultFrame
  | FabricProxyRescueResultFrame;
export type FabricBrokerToAgent =
  | FabricHelloAckFrame
  | FabricPingFrame
  | FabricOpenStreamFrame
  | FabricCloseStreamFrame
  | FabricUninstallFrame
  | FabricInstallCaFrame
  | FabricHostCertFrame
  | FabricSetAllowFrame
  | FabricDesktopStartFrame
  | FabricDesktopStopFrame
  | FabricHealthConfigFrame
  | FabricHealthNowFrame
  | FabricHardwareCheckFrame
  | FabricUpdatesCheckFrame
  | FabricUpdatesInstallFrame
  | FabricUpdatesRebootFrame
  | FabricUpdatesRepairFrame
  | FabricProxyRescueFrame;
export type FabricControlFrame = FabricAgentToBroker | FabricBrokerToAgent;

/** Bytes of big-endian streamId prefixing every BINARY tunnel-data frame. */
export const FABRIC_STREAM_HEADER_BYTES = 4;

/** Latest agent version the broker serves. **Keep in sync with `agentVersion`
 * in agent/main.go** — the broker sends this in hello-ack and an older agent
 * self-updates from `/api/fabric/agent/binary`. */
export const FABRIC_AGENT_VERSION = '0.16.0';

/** Default cadence/liveness constants, shared so agent and broker agree. */
export const FABRIC_HEARTBEAT_MS = 15_000;
/** Missed this many heartbeats in a row ⇒ mark the agent offline. */
export const FABRIC_MISSED_BEATS_OFFLINE = 3;

/** Credentials for an SSH session. Provide one of: `useSaved` (the target's own
 * vault credential), `secretRef` (any vault SSH credential), or manual fields. */
export interface FabricSshConnectInput {
  /** Use the credential attached to the target in the vault. */
  useSaved?: boolean;
  /** Use a specific vault credential by key (this machine's, or a shared one). */
  secretRef?: string;
  username?: string;
  /** Provide a password OR a private key. */
  password?: string;
  privateKey?: string;
  passphrase?: string;
  /** Persist the supplied credential to the vault (needs fabric:manage). */
  save?: boolean;
  /** When saving, a name creates/updates a reusable credential instead of this
   * machine's own — it then appears in the picker for every machine. */
  saveAs?: string;
}

/** One selectable vault credential (metadata only — never the value). */
export interface FabricCredentialOption {
  key: string;
  label: string;
}

/** Create a reusable web credential for a Remote Browser route (POST /api/fabric/credentials). */
export interface FabricWebCredentialInput {
  /** A name for the vault entry (also the picker label). */
  name: string;
  username: string;
  password: string;
  /** Optional base32 TOTP seed (P3 autofill). */
  totpSecret?: string;
}

/** Minting an interactive session returns a one-time ticket; open the WS with it. */
export interface FabricSessionTicket {
  token: string;
  /** WebSocket path to open, e.g. `/api/fabric/session/ws`. */
  wsPath: string;
  /**
   * Which viewer this ticket is for. Self-describing so a caller that doesn't fix the protocol
   * up front (one-click Remote Desktop, which may resolve to RDP on a real desktop or VNC on a
   * bundled virtual one) can pick the right viewer — and so the choice survives the four-eyes
   * approval round-trip, where only the stored ticket comes back.
   */
  proto?: 'ssh' | 'rdp' | 'vnc';
}

/** Credentials + display options for an RDP session. */
export interface FabricRdpConnectInput {
  useSaved?: boolean;
  /** Use a specific vault credential by key (this machine's, or a shared one). */
  secretRef?: string;
  username?: string;
  password?: string;
  domain?: string;
  /** Persist the supplied credential to the vault (needs fabric:manage). */
  save?: boolean;
  /** When saving, a name creates/updates a reusable credential (see SSH input). */
  saveAs?: string;

  // --- Display / session options (not credentials; per-connection) ---
  /** Initial desktop width/height in px. Omit to fit the browser window. */
  width?: number;
  height?: number;
  /** 8 | 16 | 24 | 32. */
  colorDepth?: number;
  /** RDP security mode: 'any' | 'nla' | 'tls' | 'rdp' | 'vmconnect'. */
  security?: string;
  /** Connect to the admin/console session. */
  consoleSession?: boolean;
  /** Enable wallpaper/themes/animations (nicer, but slower). */
  enableEffects?: boolean;
  /** Disable audio redirection. */
  disableAudio?: boolean;
}

/** RDP security modes guacd accepts. */
export const FABRIC_RDP_SECURITY = ['any', 'nla', 'tls', 'rdp', 'vmconnect'] as const;

/**
 * Credentials for a VNC (macOS Screen Sharing) session. Same credential model as
 * SSH/RDP: use the target's saved vault credential, a specific vault credential,
 * or supply one — optionally saving it. All are optional: with none, noVNC just
 * prompts in-browser as before.
 */
export interface FabricVncConnectInput {
  useSaved?: boolean;
  /** Use a specific vault credential by key (this machine's, or a shared one). */
  secretRef?: string;
  /** macOS account username (Apple RA2). Omit for legacy password-only VNC. */
  username?: string;
  password?: string;
  /** Persist the supplied credential to the vault (needs fabric:manage). */
  save?: boolean;
  /** When saving, a name creates/updates a reusable credential (see SSH input). */
  saveAs?: string;
}

/**
 * A VNC session ticket. Because noVNC performs the RFB/RA2 auth *in the browser*
 * (the relay is a raw byte pipe), a resolved credential is returned here so the
 * viewer can auto-fill it instead of prompting. Delivered once over the
 * authenticated TLS response; held only in memory for the session.
 */
export interface FabricVncSessionTicket extends FabricSessionTicket {
  username?: string;
  password?: string;
}

/**
 * A Remote Browser session ticket. Reuses the VNC transport (noVNC over the raw
 * pipe), so `password` is the per-session VNC transport password — NOT a web
 * credential. `autofill` reports whether a web credential is armed for this
 * session and how it fires (`manual` → the viewer shows an "Inject" button;
 * `auto` → the in-container helper fills on load; absent/`off` → no autofill).
 * The web credential itself is never sent to the client.
 * See docs/fabric-remote-browser-credential-injection.md.
 */
export interface FabricRemoteBrowserTicket extends FabricVncSessionTicket {
  autofill?: FabricWebAutofillMode;
}

/** Result of a manual "Inject" request (POST .../remote-browser/:token/inject). */
export interface FabricInjectResult {
  ok: boolean;
  /** Human-readable status, e.g. "filled" or "no login form found". Never a secret. */
  detail?: string;
}

// ---------------------------------------------------------------------------
// SFTP file browser (Phase: file transfer). Rides the same SSH connection over
// the tunnel — a stateful session is opened once (open), then browsed/transferred
// by its id. Works for any agent with an SSH target (Linux, macOS Remote Login,
// Windows OpenSSH). See docs/fabric-remote-access.md.
// ---------------------------------------------------------------------------

/** One entry in a remote directory listing. */
export interface FabricSftpEntry {
  name: string;
  /** 'dir' | 'file' | 'link' | 'other'. Symlinks are reported as 'link'. */
  type: 'dir' | 'file' | 'link' | 'other';
  size: number;
  /** Modified time (epoch ms). */
  mtime: number;
  /** POSIX mode bits (for a `rwxr-xr-x`-style display). */
  mode: number;
}

/** A listing of one directory: the resolved absolute path + its entries. */
export interface FabricSftpListing {
  path: string;
  entries: FabricSftpEntry[];
}

/** Opening an SFTP session returns its id and the initial (home) directory listing. */
export interface FabricSftpOpenResult {
  sessionId: string;
  listing: FabricSftpListing;
}

/** Result of a tunnel reachability probe (the Phase-2 end-to-end acceptance check). */
export interface FabricProbeResult {
  ok: boolean;
  /** Time to establish the tunnelled TCP connection, ms. */
  latencyMs?: number;
  /** First line the target spoke on connect (e.g. an SSH banner), if any. */
  banner?: string;
  error?: string;
}
