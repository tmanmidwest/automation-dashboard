# Cerebro Fabric — agent-brokered remote access (RDP / SSH)

Design + implementation plan for a top-level feature — **Fabric** — that lets Cerebro reach into
Linux/Windows machines (cloud VMs, on-prem boxes) **without any inbound firewall rule**. A tiny
**Cerebro Agent** installed on the box dials *out* to Cerebro over TLS and holds one persistent
connection open. When an operator wants a session, Cerebro brokers an **RDP or SSH tunnel back down
that outbound connection** to the box's own `127.0.0.1:3389` / `:22`. The box's security group can
deny 22/3389 to the world; the only trust relationship is agent → Cerebro.

The mental model is **Cloudflare Tunnel + Teleport-lite, self-hosted**: reverse tunnel, central
broker, per-session RBAC, full audit — but living inside Cerebro's LCARS UI and reusing its
existing relay, vault, crypto, RBAC, and timeline plumbing.

> **Sessions open in a new browser tab by default** (`/fabric/session`), so several can run at once;
> the one-time ticket is handed over via same-origin localStorage (never in the URL), the blank tab is
> opened during the click to dodge popup blockers, and an "Open in a new browser tab" toggle (remembered)
> falls back to an in-page overlay. The `SshTerminal`/`RdpViewer`/`VncViewer` components are exported
> from `Fabric.tsx` and reused by the standalone session page.
>
> Status: **Feature-rich and in production** (updated 2026-09-20). Phases 1–5 plus a large set of
> follow-ons — in-browser SSH/RDP/VNC, an SFTP file browser, vaulted credentials for all session
> kinds, RDP session recording, the native `cerebro` CLI with **bring-your-own-SSH-client** modes,
> a **Cerebro SSH certificate authority** (short-lived user certs + host certs, manual and
> agent-automated host trust, auto-trust), operator-tunable cadences, and a redesigned inventory
> screen. Agents for **Linux, Windows, and macOS** (agent **v0.3.5**). See **Current state** below
> for the authoritative list; the rest of this doc is the original design record. Remaining ideas:
> SSH/VNC session recording (RDP recording is done). The per-session approval gate that was listed
> here has since been **built** as part of Waypoints (see below).
>
> **Extension — Waypoints (network gateways):** Fabric now has a **second agent mode**. An
> `endpoint` agent proxies only to its own `127.0.0.1` services (everything in this doc); a
> **`waypoint`** agent is a network gateway/bastion that proxies to operator-curated LAN targets
> (**Routes**) *and* ad-hoc in-range hosts, so you can SSH/RDP/VNC or open a **Remote Browser** to any
> host reachable from that box's network — one agent per segment, zero inbound rules. It reuses this
> feature's tunnel, relays, vault, host-key pinning, RBAC, and audit wholesale; the delta is that the
> agent's allow-list is **pushed from Cerebro** (curated Routes + egress CIDRs) instead of
> self-discovered. Both modes coexist on one box via per-mode service names (`cerebro-agent` vs
> `cerebro-waypoint`). Waypoints also delivered the **four-eyes per-session approval gate**
> (`Agent.requireApproval`), which applies to *any* Fabric agent, endpoint or waypoint. Agent is
> **v0.5.0**. Full design + as-built record: **[docs/fabric-waypoints.md](fabric-waypoints.md)**.
>
> **macOS + VNC note:** the Go agent also targets **darwin** (amd64/arm64, built + served). The unix
> `install.sh`/`uninstall.sh` self-detect macOS and use **launchd** (`/Library/LaunchDaemons/
> com.cerebro.agent.plist`) instead of systemd; agent OS files are split
> `agent_unix.go`(shared) + `agent_linux.go`(systemd) + `agent_darwin.go`(launchd) + `agent_windows.go`.
> Target detection adds **VNC :5900**. In-browser VNC is **noVNC** ⟷ the session WS (a raw byte pipe,
> `FabricSessionService.pipeRawSession`, no ssh2) ⟷ tunnel ⟷ `127.0.0.1:5900`; `POST …/vnc-session`
> mints the ticket, noVNC handles the Screen-Sharing password client-side. (Enable "VNC viewers may
> control screen with password" in macOS Screen Sharing for standard VNC auth.)
>
> **macOS checklist (what a fresh Mac needs):** the agent only offers what is actually listening.
> **VNC** appears within about a minute of turning on *System Settings → General → Sharing → Screen
> Sharing* (it probes `:5900` every 60 s). **SSH** needs *Remote Login* on: with nothing listening the
> agent still shows an SSH chip as its fallback, but it won't connect. The **shield** (SSH CA trust)
> also needs Remote Login: until it has been on once, macOS has no SSH host keys, `sshd -t` fails with
> "no hostkeys available" and the install is reverted. Fabric now shows that reason on the machine
> card and the shield's tooltip (amber shield) instead of leaving it grey with no feedback.
>
> **Phase-4b note:** deleting a machine in `/fabric` now sends an **`uninstall`** control frame to a
> still-connected agent, which **self-uninstalls** (stops + removes its service and files, via a
> detached remover that outlives it) — no more zombie retrying after delete. Only reaches an *online*
> agent; an offline one still needs a manual uninstall. The agent is now a **proper Windows service**
> (`golang.org/x/sys/windows/svc`) so it survives under `sc.exe`; the Linux systemd unit now **runs as
> root** (removed `DynamicUser`) so the agent can remove its own files on uninstall — it still only
> tunnels to `127.0.0.1` targets. Agent is **v0.3.0**, split into `main.go` + `agent_unix.go` +
> `agent_windows.go` (build-tagged). **4b complete:** SSH host-key pinning (TOFU, `AgentTarget.hostKey`,
> migration 0023, reset in the SSH dialog) and agent self-update (`FABRIC_AGENT_VERSION` in hello-ack —
> keep in sync with `agentVersion` in `agent/main.go`; `CEREBRO_NO_AUTO_UPDATE` disables). RDP cert
> pinning is n/a — guacd owns the RDP TLS session.
>
> **Phase-4a RDP note:** in-browser RDP is **guacamole-common-js** (browser canvas/keyboard/mouse)
> ⟷ **guacamole-lite** on Cerebro (`/api/fabric/guac/ws`) ⟷ the **guacd sidecar**
> (`guacamole/guacd`, added to `docker-compose.yml`) ⟷ a per-session **ephemeral TCP forward**
> (`tunnel-forward.ts`) that rides the tunnel ⟷ `127.0.0.1:3389`. guacd needs a real host:port, so
> the forward is the "ephemeral local forward" foreseen in Phase 2 (and the basis for the Phase-5
> native CLI). The session token is an **encrypted guacamole-lite token** wrapping a one-time
> server-side ticket (`FabricGuacService`, crypto **verified byte-compatible** with guacamole-lite's
> `Crypt`); credentials (vault-injected or supplied, `rdp` vault kind) never reach the browser. New
> compose env: `GUACD_HOST`/`GUACD_PORT` and `FABRIC_GUACD_CALLBACK_HOST` (the app's service name, so
> guacd can dial the forward). The **Go agent is unchanged** — RDP is bytes over the Phase-2 stream
> and `3389` is already in its allow-list. **Windows-agent-as-a-service + host-key pinning = Phase 4b**
> (until then, run the agent in a foreground Administrator shell on Windows to live-test — a plain exe
> under `sc.exe` is killed by the SCM).
> `tsc`/`vite` green; the Go agent **cross-compiles inside the Docker image build** (`agent-build`
> stage → all three binaries verified) so no manual Go step is needed — a normal image build produces
> and ships them at `/app/agent-dist`. NOT committed / not live-tested. Later phases follow the same convention as
> [App Replicator](app-replicator.md) and [Docker](connectors/docker.md): each phase records what
> shipped and what remains.
>
> **Phase-3 SSH note:** in-browser SSH is **xterm.js** (browser) ⟷ a session WS relay
> (`/api/fabric/session/ws`) ⟷ **ssh2** whose `sock` is the tunnel (`TunnelSocket` adapts a
> `TunnelStream` to a Node Duplex) ⟷ `127.0.0.1:22` on the box. The Go agent is unchanged — SSH is
> just bytes over the Phase-2 stream. Phase 3 uses **operator-supplied credentials** (entered in the
> connect dialog, held server-side in a 30s one-time ticket, never in a URL); **vault credential
> injection** (`AgentTarget.secretRef`) landed in **Phase 3.5** — an SSH credential (vault kind
> `ssh`, JSON `{username,password?,privateKey?,passphrase?}`) is stored under `fabric/<agentId>/<targetId>`
> and revealed server-side at connect time via `SecretsService.reveal`, so an operator with only
> `fabric:connect` clicks **Use saved credential** and never sees the secret; saving/forgetting needs
> `fabric:manage`; deleting an agent removes its target secrets. Host keys are not yet pinned
> (the tunnel authenticates the box via the agent). Each session is recorded to `FabricSession` +
> Ship's Log (`fabric.session.start`/`end`, byte counts).
>
> **Phase-2 mux note:** the multiplexer rides the agent WebSocket's own message framing — **JSON
> text frames** for stream lifecycle (`open-stream`/`stream-opened`/`stream-error`/`close-stream`)
> and **binary frames** (`[4-byte streamId][payload]`) for raw bytes — rather than embedding a full
> yamux byte-stream protocol. Same multiplexing, identical in Go (gorilla) and Node (`ws`), far less
> surface. The Phase-2 acceptance check is a broker-initiated **tunnel probe** (opens a stream, reads
> the target's connect banner) surfaced as a **Test tunnel** button per target — more self-contained
> and testable than a raw local TCP forward, which would need a published container port to exercise.
>
> **Phase-1 auth note:** the agent authenticates with a **per-agent bearer credential** over TLS
> (sha256-stored, exactly like a Cerebro API token), *not* mTLS. Full mTLS terminates awkwardly behind
> the reverse proxy that already fronts Cerebro, and the bearer credential gives the same
> enroll→authenticate→revoke properties with far less surface. **mTLS moves to Phase 5 hardening.**

## Current state (what's built) — authoritative

Everything below is shipped and on `main`. The sections after this one are the original
pre-build design record; where they differ, this section wins.

### Sessions in the browser
- **SSH** (xterm.js ⟷ session-WS relay ⟷ ssh2 over the tunnel), **RDP** (guacamole-common-js ⟷
  `guacamole-lite` relay ⟷ **guacd** sidecar ⟷ ephemeral TCP forward ⟷ tunnel), and **VNC / macOS
  Screen Sharing** (noVNC RFB ⟷ raw byte pipe ⟷ tunnel to `:5900`). Open in a new tab by default.
- **RDP session recording** — guacd-native, written to the shared `cerebro_fabric_recordings`
  volume; a Recordings dialog lists + plays them back. (`FABRIC_RECORDING_DISABLED` to turn off.)
- **SSH host-key pinning** (TOFU): learned on first connect (`AgentTarget.hostKey`), refused on
  mismatch, resettable in the UI.

### Credentials (vault-injected)
- Per session kind — **SSH** (`ssh`), **RDP** (`rdp`), **VNC** (`vnc`) — a connect dialog picks
  **this machine's saved credential**, a **reusable vault credential**, or **manual** entry, with an
  explicit **save scope** (this machine vs a named reusable credential). Server reveals the secret at
  connect time. **VNC is different**: noVNC does the RFB/RA2 auth *in the browser* (macOS Screen
  Sharing needs a **username + password**, Apple RA2), so a vaulted VNC credential is returned in the
  session ticket and the viewer auto-fills it. Fabric credentials live under the vault's **Fabric**
  category; per-machine key `fabric/<agentId>/<targetId>`, reusable `fabric/cred/<slug>`.

### SFTP file browser
- A **Files** affordance (per host with an SSH target) opens a browser over the *same* SSH
  connection: list/navigate, upload (streamed), download, mkdir, rename, delete. Server keeps a
  pooled SFTP session (5-min idle TTL, ownership-checked); every op is audited (`fabric.sftp.*`).
  Works on Linux, macOS (Remote Login), and Windows (OpenSSH).

### Native CLI + bring-your-own SSH client (`cli/`, Go)
- `cerebro ls` · `cerebro access <machine> [ssh|rdp] [--listen]` (local port forward for any client).
- **`cerebro proxy <machine>`** — stdin/stdout bridge for SSH's `ProxyCommand` (native `ssh`/`scp`/
  `sftp` via a `~/.ssh/config` `Host` entry).
- **`cerebro ssh [--ca] [user@]<machine> [ssh args…]`** — launches the operator's own `ssh` through
  the tunnel; `--ca` mints a short-lived cert (see CA below).
- **`cerebro ca`** — prints the CA public key + host-trust setup. Auth = an API token with
  `fabric:read` + `fabric:connect` (both grantable; offered in Settings → API Tokens).

### SSH certificate authority
- Cerebro signs **short-lived user certificates** (`ssh-keygen -s`, default 5 min,
  `FABRIC_CA_TTL_MINUTES`) so operators connect with no per-box `authorized_keys`, and **host
  certificates** (default 26 weeks, `FABRIC_CA_HOST_TTL_WEEKS`) so clients verify the box with no
  TOFU prompt. CA private key sealed in the vault; signing needs `openssh-client` in the image.
- **Host trust two ways:** a **manual** copy-paste snippet per box, or **agent-automated** — the
  online agent installs the CA + a host cert, validating with `sshd -t` and **reverting on failure**.
  An **auto-trust** toggle pushes trust to each new agent on first connect (once per box); the
  per-agent **shield turns green** (`Agent.caTrustedAt`) once installed + validated.
- Endpoints: `GET /api/fabric/ca`, `POST ca/enable|disable|auto-trust` (`fabric:manage`),
  `POST ca/sign` (`fabric:connect`), `POST agents/:id/trust-ca` (`fabric:manage`). The client trusts
  host certs via `@cert-authority cerebro.* <CAPUB>`; the CLI writes this to `~/.cerebro/known_hosts`.

### Agent (Go) — lifecycle
- Targets **Linux/Windows/macOS**, built in the Dockerfile and served from `/api/fabric/agent/binary`;
  installs via a self-detecting `install.sh` (systemd/launchd) or `install.ps1` (Windows service).
- **Self-update** (broker sends the latest version in hello-ack; keep `agentVersion` in
  `agent/main.go` in sync with `FABRIC_AGENT_VERSION`), **self-uninstall** on delete, **periodic
  port re-probe** (60s — a service enabled after connect appears without a restart), reports its
  **primary local IPv4** and adopts the broker's **heartbeat cadence** live.

### Operator-tunable cadences (env)
- `FABRIC_HEARTBEAT_MS` (15000) — heartbeat interval + offline-timer window; agents adopt it on next
  hello, cutting per-agent DB writes at scale. `FABRIC_MISSED_BEATS_OFFLINE` (3). `FABRIC_POLL_MS`
  (10000) — `/fabric` list refresh. `FABRIC_CA_TTL_MINUTES` (5), `FABRIC_CA_HOST_TTL_WEEKS` (26).
  Guacd/RDP: `GUACD_HOST`/`GUACD_PORT`/`FABRIC_GUACD_CALLBACK_HOST`; recording `FABRIC_RECORDING_*`.

### The `/fabric` screen
- Machines **grouped by OS** (Windows / Linux / **macOS** [reported as `darwin`] / Other) with a
  **search** box (name/host/IP/tag/note), an **all/online/offline** filter, and a **Cards / List**
  density toggle (persisted). Each machine shows OS, hostname, **local IP**, agent version, status,
  connect chips, **tags + a free-form note**, and an **edit** button (`PATCH /api/fabric/agents/:id`).

### Session tabs (header + browser title)
- Each session tab leads with the **endpoint**, not the agent: `SSH · web-server-01 10.0.0.5:22`,
  with the Waypoint the session rides through shown as a separate **"via pi-gateway01"** chip.
  A route with no label shows its host as the name plus `:port`; endpoint-mode agents show the
  agent's name and `127.0.0.1:<port>`. Remote Browser sessions are labelled **Web**.
- The browser tab is titled after the endpoint too: `web-server-01 · SSH — Cerebro`.
- On a Waypoint card, routes are grouped SSH → RDP → VNC → Web and natural-sorted by name
  (`docker02` before `docker10`), shown as compact tiles. The Routes panel and each type group
  collapse (remembered per browser in `fabric.routes.collapsed`), and search narrows a Waypoint to
  the matching routes ("5 of 19"). See [fabric-waypoints.md](fabric-waypoints.md).

### Data model + versions
- Migrations: `0022_fabric` (Agent/AgentTarget/FabricSession) · `0023_fabric_hostkey`
  (`AgentTarget.hostKey`) · `0024_fabric_ca_trust` (`Agent.caTrustedAt`) · `0025_fabric_agent_meta`
  (`Agent.localIp`, `Agent.notes`). Also `AgentTarget.secretRef` and `FabricSession.recordPath`.
- Agent versions: 0.3.0 (lifecycle) → 0.3.1 (re-probe) → 0.3.2 (live heartbeat) → 0.3.3 (install-ca)
  → 0.3.4 (host certs) → **0.3.5 (local IP)**.
- RBAC: `fabric:read` + `fabric:connect` are grantable token scopes; `fabric:manage` is session-only.

## Reinstalling an agent

`POST /api/fabric/agents/:id/enrollment` `{ fresh? }` (`fabric:manage`) mints a new one-time
install command for an **existing** agent record. The UI offers it as "Show install command
again" on a pending agent (Fabric copy icon, Health → Coverage panel) and "Reinstall agent" on an
enrolled one (Fabric, Health machine page, Coverage panel). Nothing changes until the command runs.

- **Repair or update in place** (`fresh: false`). The box keeps its saved credential; the
  installer re-downloads the binary and restarts the service, ignoring the token.
- **Fresh install** (`fresh: true`, adds `CEREBRO_REENROLL=1`). The installer deletes the box's
  saved credential, so the agent enrolls with the new token **as the same record** (history,
  routes, settings kept). The exchange replaces the record's credential and drops any live
  connection still using the old one (audit `fabric.agent.reenrolled`).

Revoked or removal-pending agents are refused. Removing a pending agent that never enrolled
deletes the row at once instead of waiting for an uninstall ack that can never come.

## Why this is a top-level module, not a connector

A connector integrates a *third-party* system's API. Fabric is **Cerebro's own overlay network** —
its rendezvous point, its agents, its tunnels. There is no upstream vendor. So, like
[Docker Fleet](docker-fleet.md), [App Replicator](app-replicator.md), and the Viewscreen, it is a
**top-level feature module** (`FabricModule`) with its own screen (`/fabric`), not code inside a
connector. It *may later* light up connector-adjacent conveniences (e.g. "this EC2 instance has a
Fabric agent → Connect" button on the AWS connector), but the fabric itself stands alone.

## The two objects

- **Agent** — one installed binary on one machine. Registered once via a one-time enrollment token,
  then holds a persistent, mutually-authenticated outbound connection. Carries identity (cert
  fingerprint), metadata (hostname, OS, tags), liveness (last-seen, online/offline), and the set of
  local targets it will expose (default: `ssh → 127.0.0.1:22` on Linux, `rdp → 127.0.0.1:3389` on
  Windows). One agent → many targets.
- **Session** — one brokered tunnel from one operator to one target on one agent, for one sitting.
  Audited (who / which agent / target / start / stop / duration / bytes), optionally recorded. Many
  sessions over the life of an agent.

## Why this rides on existing plumbing

| Need | Reused from |
|---|---|
| Attach a second WebSocket server to the running HTTP server, upgrade-routed by path | `attachConsoleRelay(app.getHttpServer(), …)` in `main.ts:46` — Fabric attaches the same way |
| Pipe raw bytes between a browser WS and an upstream stream, protocol-agnostic | `console-relay.ts` (the VNC/serial relay) — the data-plane shape is identical |
| Bridge a browser WS to a *non-WS* upstream (hijacked HTTP / raw TCP) | the `if (target.raw)` branch + `bridgeDockerRaw` (Docker exec) — the muxed agent stream is another such raw upstream |
| Encrypt the agent CA private key + agent credentials at rest (AES-256-GCM) | `CryptoService` (`common/crypto.service.ts`), keyed off `APP_ENCRYPTION_KEY` |
| Store per-target RDP/SSH credentials, reveal on demand, rotate | Secrets vault — `SecretsService.set/reveal/remove`, `{$secretRef}` resolution ([secrets-vault.md](secrets-vault.md)) |
| Gate who may enroll agents / open sessions | RBAC `Permission` union + `PermissionsGuard` (`packages/shared/src/rbac.ts`) |
| Log every enroll / connect / disconnect / session to the Ship's Log + live tail | Timeline bus + `AuditService.record` ([event-timeline.md](event-timeline.md)) |
| "Agent went offline" alerting | Monitors / notifications ([monitors.md]) — an offline agent is a heartbeat monitor |
| Sequential schema migration | Prisma, `apps/server/prisma/migrations/` (next is `0022_fabric`) |

The genuinely **new** work is: (1) a **Go agent binary**, (2) the **control-plane handshake +
stream multiplexer**, and (3) the **RDP/SSH-in-browser** rendering. Everything else is wiring into
plumbing that already exists.

---

## Architecture

```
  Operator browser (LCARS /fabric)                      AWS VM (no inbound 22/3389)
        │                                                     ┌──────────────────┐
        │  wss://cerebro/api/fabric/session/ws?token=…        │  cerebro-agent   │
        ▼                                                     │  (Go, outbound)  │
  ┌───────────────────────────────────────────┐  wss (mTLS)  │       │          │
  │            Cerebro  (broker)               │◄─────────────┤  control channel │
  │                                            │   443 out    │   + mux streams  │
  │  Fabric control server  ── agent registry  │              │       │          │
  │  Session relay  ── guacd sidecar (RDP/SSH) │──stream N────►│  dials 127.0.0.1:22
  └───────────────────────────────────────────┘              └──────────────────┘
```

### 1. Control plane — the persistent agent connection

The agent opens **one** outbound `wss://cerebro/api/fabric/agent/ws` and keeps it open forever
(auto-reconnect with exponential backoff + jitter). Authentication is **mutual TLS**: the agent
presents a client certificate issued by a **Cerebro-internal CA** during enrollment; Cerebro pins
the fingerprint recorded on the `Agent` row. (See *Enrollment* below for how it gets that cert.)

Over this connection the agent and broker exchange small JSON control frames:

- `hello` (agent → broker): agent id, version, OS, hostname, discovered local targets.
- `heartbeat` (both ways, ~15s): liveness; missed N in a row ⇒ mark offline, fire the monitor.
- `open-stream` (broker → agent): `{ streamId, host: '127.0.0.1', port: 3389 }` — asks the agent to
  dial a local target and attach a new data stream.
- `stream-opened` / `stream-error` (agent → broker): result of the dial.
- `close-stream` (both ways): tear a stream down.

### 2. Data plane — multiplexed streams over the single connection

Multiple concurrent tunnels (and the control channel) share the **one** outbound TLS connection via
a **yamux-style multiplexer**. When the broker sends `open-stream`, the agent opens a new mux stream,
dials `127.0.0.1:<port>`, and pipes bytes raw in both directions. Cerebro never parses RDP/SSH — it
just relays, exactly like `console-relay.ts` relays VNC.

**Why mux over one connection (not a new WSS per session):** one firewall hole (443 out), clean NAT
traversal, one heartbeat, one auth. This is the Cloudflare-tunnel property we want.

> **Transport decision.** Primary transport is **WebSocket-over-TLS (443)** with an application-layer
> mux, because it reuses Cerebro's relay stack and is the friendliest to corporate egress proxies.
> yamux (well-supported in Go) rides *inside* the WS binary frames. We explicitly are **not** using
> WireGuard: it's an L3 VPN (inbound UDP, kernel module, Windows WG service, mesh key management) and
> gives *network reach* rather than *brokered, per-session, audited* reach — the opposite of the
> lockdown goal. Revisit QUIC only if WS framing overhead ever matters (it won't at human-RDP scale).

### 3. Operator plane — RDP/SSH in the browser (Phase-3/4), native client (Phase-5)

**Browser-first**, to match the LCARS product and reuse the relay:

```
browser ⟷ Cerebro (Guacamole protocol WS) ⟷ guacd ⟷ ephemeral localhost forward ⟷ agent tunnel ⟷ 127.0.0.1:22/3389
```

Add **guacd** (Apache Guacamole daemon) as a Docker sidecar — it speaks **both RDP and SSH**, renders
to a canvas in the browser, and gives **session recording for free**. Cerebro opens a short-lived
local TCP forward *through the agent tunnel*, points guacd at `127.0.0.1:<ephemeralPort>`, and streams
the Guacamole protocol to `xterm`/the guac client in the web app. Credentials come from the vault
(injected server-side; the operator never sees them) or are prompted per session.

**Native client fast-follow (Phase 5):** a small `cerebro access tcp <agent>/<target>` CLI that opens
a `localhost:1<port>` listener and forwards through the same broker — so power users run their own
`mstsc` / `ssh`. Same tunnel, different frontend. This is literally `cloudflared access tcp`.

---

## The agent (Go)

**Language: Go.** This is a deliberate, single exception to the TS monorepo, and the right call for a
deployable system agent:

- one **static binary**, no runtime; cross-compiles to `linux/amd64`, `linux/arm64`, `windows/amd64`;
- first-class **systemd unit** *and* **Windows service** integration;
- tiny, signable, `curl | sh`-installable; mature yamux + WS + mTLS libraries.

Lives in a new top-level `agent/` directory (its own Go module, its own build; **not** part of the
Node build). CI/release builds and (later) code-signs the three binaries.

**Config** (env or `/etc/cerebro-agent/config.yaml`): `CEREBRO_URL`, and on first run an
`ENROLLMENT_TOKEN`. After enrollment it persists its issued cert/key locally (root-only perms) and
never needs the token again. Everything else — its id, its targets — it learns/reports on connect.

**Footprint & safety:** outbound-only (never binds a listening port), dials only the configured
Cerebro URL, only opens `127.0.0.1` targets the broker asks for *and* that policy allows (see
target allow-list), runs as a dedicated service account, logs locally.

**Install UX:** `/fabric` shows a **"Add machine"** wizard that generates a one-time token and hands
back a copy-paste one-liner:

```bash
# Linux
curl -fsSL https://cerebro.example/api/fabric/install.sh | sudo CEREBRO_URL=https://cerebro.example ENROLL=abc123… sh
```

```powershell
# Windows (elevated)
iwr https://cerebro.example/api/fabric/install.ps1 -UseBasicParsing | iex   # prompts for URL + token
```

---

## Security model (the point of the feature)

| Control | Design |
|---|---|
| **No inbound exposure** | Agent only *dials out* (443). Box security group can drop all inbound 22/3389. Documented as the headline benefit. |
| **Agent identity** | One-time **enrollment token** (1h TTL, single use, sha256-stored) → exchanged at `POST /api/fabric/enroll` for a long-lived **per-agent bearer credential** (`cbroagent_<prefix>_<secret>`, sha256-stored). Revoke = drop `credPrefix`/`credHash` + close the live socket; the agent's next dial is rejected. **Phase 5:** upgrade to mTLS via an internal CA (`CryptoService`-sealed key). |
| **Operator authz** | New RBAC perms `fabric:read` / `fabric:connect` / `fabric:manage`, enforced by `PermissionsGuard`. Session-only (never a bearer-token scope initially) — brokering an interactive shell is not something we hand an API token yet. Per-agent / per-tag grants can follow. |
| **Target allow-list** | An agent only ever proxies to targets on its **declared allow-list** (`127.0.0.1:22`, `:3389`). The broker cannot ask it to reach arbitrary host:port (no pivoting into the box's LAN unless an operator explicitly adds a target). |
| **Credential handling** | RDP/SSH creds live in the **vault**, injected server-side into guacd; the operator never sees them. Per-session prompt is the alternative. Prohibited-action rules still apply — Cerebro injects a stored secret, it does not ask the human to type bank/gov credentials anywhere. |
| **Audit** | Enroll, connect, disconnect, session-start, session-end → **Ship's Log** with actor, agent, target, duration, byte counts. Live tail via the timeline SSE. |
| **Liveness alerting** | Missed-heartbeat ⇒ agent offline ⇒ heartbeat monitor ⇒ notification. Natural reuse of the monitors module. |
| **Session recording** *(later)* | guacd can record sessions to disk for playback — opt-in per agent/target. |
| **Break-glass approval** ✅ **built (Waypoints P4)** | Per-session four-eyes approval gate — `Agent.requireApproval` holds a session until a `fabric:approve` user approves it. Applies to any agent. See [docs/fabric-waypoints.md](fabric-waypoints.md) §11. |

---

## Encrypted connection

The agent's link to Cerebro carries its bearer credential, health reports, update commands and
every byte of every Fabric session, so it must be TLS. The agent picks its scheme from
`CEREBRO_URL` in its `config.env`: `https://` → `wss://` (encrypted), `http://` → `ws://` (plaintext).
Cerebro itself listens on plain HTTP (port 3000); TLS normally ends at the tunnel or reverse proxy in
front of it (Cloudflare tunnel, NPM, Traefik).

**What enforces it (agent 0.14.0, migration `0082_agent_transport`):**

- **Installers** (`install.sh`, `install.ps1`) refuse an `http://` `CEREBRO_URL` unless it is
  localhost or `CEREBRO_ALLOW_INSECURE=1` is set.
- **The agent** refuses to *enroll* over `http://` (same exceptions). An agent that is *already*
  enrolled on `http://` keeps connecting, so a self-update never strands a machine Cerebro can no
  longer reach, but it logs a warning on every start and reports its URL scheme in `hello`.
- **Cerebro** records, for every connection, whether it was encrypted (`Agent.transportSecure`,
  `transportVia`, `transportPeer`, `urlScheme`, `transportAt`). It reads `CF-Visitor` /
  `X-Forwarded-Proto` from the tunnel or proxy; a connection with neither came straight to port
  3000 and counts as plaintext. The agent saying its URL is `http://` also counts as plaintext. Older
  agents are judged by the headers alone.
- **Where you see it:** an **Unencrypted** chip on the Health list and the Fabric agent card, a
  *Connection* line on the machine page, an `agent-unencrypted` Posture finding (high, so it is on
  Act Now), and `fabric.agent.transport_plaintext` / `transport_encrypted` entries in the Ship's Log.

**Fixing a plaintext agent:** set `CEREBRO_URL` in `/etc/cerebro-agent/config.env` (Waypoint:
`/etc/cerebro-waypoint/`, Windows: `C:\ProgramData\CerebroAgent\config.env`, macOS: also the
LaunchDaemon plist) to Cerebro's `https://` address and restart the service. Then stop Cerebro answering
plain HTTP on the LAN: publish port 3000 only to the tunnel/proxy host (firewall the `DOCKER-USER`
chain) or bind it to `127.0.0.1` when the proxy runs on the same host. Turn on "Always Use HTTPS" in
Cloudflare so an `http://` URL can't reach Cerebro through the tunnel either.

The headers are only as trustworthy as the path: an agent on the LAN could claim
`X-Forwarded-Proto: https`. Only something holding a valid agent credential can connect at all, and
closing port 3000 to everything but the proxy removes that path.

## Data model (migration `0022_fabric`)

```prisma
model Agent {
  id            String   @id @default(cuid())
  name          String
  hostname      String?
  os            String?              // "linux" | "windows"
  osVersion     String?
  agentVersion  String?
  tags          String[]             // for grouping / per-tag grants later
  status        String   @default("pending") // pending | online | offline | revoked
  certFpr       String?  @unique      // pinned client-cert SHA-256 (set at enrollment)
  enrollToken   String?  @unique      // one-time, hashed; cleared after first connect
  enrollExpires DateTime?
  lastSeenAt    DateTime?
  createdAt     DateTime @default(now())
  updatedAt     DateTime @updatedAt
  targets       AgentTarget[]
  sessions      FabricSession[]
}

model AgentTarget {
  id        String @id @default(cuid())
  agentId   String
  agent     Agent  @relation(fields: [agentId], references: [id], onDelete: Cascade)
  kind      String                    // "ssh" | "rdp"
  host      String @default("127.0.0.1")
  port      Int                       // 22 | 3389 | custom
  label     String?
  secretRef String?                   // vault key for injected credentials
}

model FabricSession {
  id         String    @id @default(cuid())
  agentId    String
  agent      Agent     @relation(fields: [agentId], references: [id], onDelete: Cascade)
  targetKind String                   // "ssh" | "rdp"
  userId     String                   // operator
  startedAt  DateTime  @default(now())
  endedAt    DateTime?
  bytesUp    BigInt    @default(0)
  bytesDown  BigInt    @default(0)
  recordPath String?
}
```

(In-flight mux stream state is in-memory only; nothing ephemeral is persisted.)

---

## Server module layout (`apps/server/src/fabric/`)

| File | Responsibility |
|---|---|
| `fabric.module.ts` | Nest module; registered in `app.module.ts` alongside `AppReplicatorModule` |
| `fabric.controller.ts` | REST: list/register/revoke agents, list sessions, mint enrollment token, serve `install.sh`/`install.ps1`, mint a one-time session WS token |
| `agent-registry.service.ts` | In-memory map of connected agents (id → live socket/mux), backed by the `Agent` table; heartbeat tracking; online/offline transitions → timeline + monitor |
| `fabric-agent-relay.ts` | Second `WebSocketServer({ noServer:true })` on `/api/fabric/agent/ws`; mTLS verify; control-frame protocol; owns the yamux mux per agent. Attached in `main.ts` next to `attachConsoleRelay` |
| `fabric-session-relay.ts` | Browser-side WS `/api/fabric/session/ws`; consumes one-time token; opens a mux stream via the registry; pipes bytes (or hands off to guacd). Mirrors `console-relay.ts` |
| `agent-ca.service.ts` | Internal CA: issue/sign per-agent client certs, verify fingerprints, revoke; key sealed via `CryptoService` |
| `enrollment.service.ts` | Mint/validate one-time tokens; exchange token → signed cert on first connect |
| `guac.service.ts` *(Phase 3+)* | Talk the Guacamole protocol to the guacd sidecar; open the ephemeral local forward through a mux stream |

**Web** (`apps/web/src/…`): a `/fabric` route + nav entry (LCARS, RBAC-gated on `fabric:read`); an
agent inventory (online dot, OS, last-seen, tags); an **Add machine** wizard; per-target **Connect
(SSH/RDP)** buttons that open the session view; a session history panel.

**Shared** (`packages/shared/src/rbac.ts`): add `fabric:read | fabric:connect | fabric:manage` to the
`Permission` union; grant `fabric:read` to Viewer, all three to Admin. **Rebuild `packages/shared`
dist** after editing (the web build consumes the barrel; keep imports types-only per the known
CJS-barrel gotcha).

---

## Phased plan

| Phase | Scope | Proves |
|---|---|---|
| **1 — Control plane + enrollment** ✅ **BUILT** | Go agent (`agent/`); enrollment token → bearer-credential exchange; `/api/fabric/agent/ws` control server (bearer auth); `Agent`/`AgentTarget`/`FabricSession` tables (migration `0022`); heartbeat + online/offline; `/fabric` screen + **Add machine** wizard + `install.sh`/`install.ps1` + binary-serve route. **No tunnels yet.** | A real cloud VM's agent dials home, enrolls, and shows **online** in the UI with zero inbound rules. |
| **2 — Tunnel data path** ✅ **BUILT** | WS-framed mux (`stream-mux.ts` on the broker; single-writer session in the Go agent) — `open-stream`/`stream-opened`/`stream-error`/`close-stream` + binary data frames; agent-side **allow-list** (only declared targets + loopback 22/3389); **Test tunnel** probe end to end. `tsc`/`vet` green; agent compiled in Docker. | Bytes flow through the tunnel; a probe reads the live SSH banner; allow-list enforced. |
| **3 — SSH in browser** ✅ **BUILT** | `xterm.js` ⟷ session WS relay (`fabric-session-relay.ts`) ⟷ `ssh2` over the tunnel (`TunnelSocket`); one-time session ticket (`FabricSessionService`); operator-supplied creds; `FabricSession` + Ship's Log audit. | First real interactive session, fully in LCARS, audited. |
| **3.5 — Vault SSH creds** ✅ **BUILT** | `ssh` vault kind; per-target credential stored at `fabric/<agentId>/<targetId>`, revealed server-side at connect (**Use saved credential** — operator never sees it); save/forget gated on `fabric:manage`; orphan cleanup on agent delete. `tsc`/`vite` green. | Connect with one click; secrets never leave the server. |
| **4a — RDP in browser** ✅ **BUILT** | guacd sidecar; `guacamole-lite` relay + encrypted ticket (`FabricGuacService`); ephemeral tunnel forward (`tunnel-forward.ts`); `guacamole-common-js` viewer (canvas/mouse/keyboard/resize); `rdp` vault kind + vault-injected creds; `FabricSession` audit. `tsc`/`vite` green; token crypto verified vs guacamole-lite; compose valid. *Live RDP render needs guacd + a real host.* | Windows RDP in the browser through the tunnel. |
| **4b — Agent lifecycle** ✅ **BUILT** | Self-uninstall on delete (`uninstall` frame → detached remover); Windows-agent-as-a-service (`x/sys/windows/svc`, Linux unit runs as root); **SSH host-key pinning (TOFU)** — learn on first connect, refuse a changed key, reset in the UI (`AgentTarget.hostKey`, migration 0023); **self-update** — broker advertises `latestAgentVersion` in hello-ack, older agent swaps its binary (systemd/Windows-failure-action restart; `CEREBRO_NO_AUTO_UPDATE` to disable). All three targets cross-compile green. *RDP cert pinning n/a — guacd terminates the RDP TLS itself.* | Clean delete removes the agent from the box; survives as a real Windows service; MITM-resistant SSH; fleet self-updates. |
| **5 — Native client + hardening** ◑ **PARTIAL** | ✅ `cerebro` CLI (`cli/`, Go): `ls` + `access <machine> [ssh\|rdp\|vnc]` over `/api/fabric/access/ws` (bearer API token; `fabric:read`+`fabric:connect` grantable); served at `/api/fabric/cli/binary`; **Command line** dialog. ✅ offline reconciler + alert. ✅ **RDP session recording** — guacd records to a shared `/recordings` volume (`recording-name` = session id); `GET /api/fabric/recordings/:id` streams it; **Recordings** dialog + in-browser player (`Guacamole.SessionRecording`). ✅ **per-session approval gate** (four-eyes) — delivered via Waypoints ([docs/fabric-waypoints.md](fabric-waypoints.md) §11). *Remaining:* SSH/VNC recording. | Power-user path + audit playback. |

---

## Open decisions (carried from the design chat — confirm before/at Phase 1)

1. **Browser-first vs native-first** → **browser-first** (LCARS payoff, reuses relay). *Recommended, assumed.*
2. **Agent auth: mTLS vs signed bearer** → **mTLS** (we already have the crypto/vault primitives). *Recommended, assumed.*
3. **Credentials: vault-injected vs operator-supplied** → **support both**; default to vault-injected so operators never see secrets.
4. **Go agent as a non-TS artifact in the repo** → **yes**, `agent/` as its own module. *Confirm you're good with a Go component.*
5. **guacd sidecar** in the compose/Docker image → needed at Phase 3; fine to defer the container until then.

---

## Phase 1 readiness checklist

Everything Phase 1 touches has a verified anchor in the current tree:

- [x] **Second WS server can attach** — `main.ts:46` already calls `attachConsoleRelay(app.getHttpServer(), …)`; Fabric attaches an identical `noServer` WSS on `/api/fabric/agent/ws`.
- [x] **Relay pattern to copy** — `connectors/console-relay.ts` (token consume → upstream → pipe) is the template for both the agent relay and (Phase 2) the session relay.
- [x] **Crypto for the CA key** — `common/crypto.service.ts` `encrypt/decrypt` (AES-256-GCM) available for sealing the CA private key; rides the system-backup re-key path.
- [x] **Vault for credentials** — `SecretsService` + `{$secretRef}` resolution ready for Phase 3 injection.
- [x] **RBAC extension point** — `packages/shared/src/rbac.ts` `Permission` union + `BUILTIN_ROLES`; add `fabric:*`, rebuild shared dist.
- [x] **Module registration** — drop `FabricModule` into `app.module.ts` next to `AppReplicatorModule`.
- [x] **Migration slot** — next sequential migration is `0022_fabric` (latest on disk is `0021_replicator_ingress_meta`).
- [x] **Audit/timeline + monitors** — `AuditService.record` / timeline bus for events; monitors module for heartbeat alerting.
- [ ] **New: `agent/` Go module** — needs creating (Go toolchain + CI build target for 3 platforms). *Only genuinely new scaffolding in Phase 1.*
- [ ] **New: internal CA** — `agent-ca.service.ts` (issue/sign/verify/revoke). Small, self-contained.
- [ ] **Confirm decision #4** (Go component in the repo) before scaffolding `agent/`.

**Bottom line:** the broker side of Phase 1 is almost entirely assembly of primitives Cerebro already
has. The only net-new engineering is the **Go agent** and the **internal CA** — both small and
well-scoped. Ready to build once decision #4 is confirmed.
