# 🧠 Cerebro

A self-hosted management platform with a modern web UI and pluggable connectors.
Log in, configure everything from the UI, and manage your whole homelab or estate
from one place — Proxmox, Docker, UniFi, Cloudflare, and more. Cerebro joins what
every connector sees into one **Architecture Map** of your network, compute and apps,
flags **security posture** problems (including outside-in checks of what the internet
can see and CVE scans of every running container image), and turns them into one
worst-first **Act Now** list with fix cards that check a newer image actually helps
before you update. It deploys, backs up, restores and moves apps across Docker hosts,
watches **machine health and OS updates** through a small agent, and gives you
**agent-brokered remote access** to any box with no inbound firewall rules.

> Cerebro is well past its skeleton phase: authentication + RBAC, an encrypted
> secrets vault, a unified event timeline, monitors, automations, a public API, an
> MCP gateway, thirteen connectors, an architecture map with posture findings and a
> Posture page, the Act Now worklist with container-image fix cards, machine health
> and OS update management, app deployment with Portainer import and restore of
> removed deployments, stack backup / restore / migration tooling, and agent-brokered
> remote access are all in place.

## Architecture

| Layer | Tech |
|------|------|
| Frontend | React + Vite + Tailwind + shadcn-style components (LCARS theme) |
| Backend | NestJS (TypeScript) |
| Database | PostgreSQL (Prisma) |
| Sessions / jobs | Redis |
| Packaging | Docker (Node 22) — one app image + Postgres + Redis |

```
apps/
  server/    NestJS API (also serves the built UI in production)
  web/       React single-page app
packages/
  shared/    Types shared across server & web (connector contract, RBAC, DTOs)
agent/       Go "Cerebro Agent" — dials out for Fabric remote access / Waypoints,
             machine health and OS updates
cli/         Go `cerebro` CLI — `cerebro access <machine> ssh|rdp|vnc` over Fabric
docker/      Sidecar images (Remote Browser), Cerebro's patched Postgres image, and
             the `cerebro-admin` break-glass tool
docs/        Feature deep-dives (see the index below)
```

## What's inside

**Act Now — what to fix today**
- **Act Now** (`/act-now`, plus a Dashboard tile and badge) — one worst-first list of
  Patch-now / Critical OS updates, known-exploited and high-severity posture findings,
  and broken or missing backups, in four tiers: exploited & exposed, known exploited,
  backups broken, critical / high. Each row says why it's there and links to where you
  fix it; update and backup items can be snoozed and come back early if they get worse.
- **Fix cards for vulnerable container images** — one card per image (not per CVE)
  showing every container and host running it, where each CVE lives (base system, the
  app's libraries, or the product itself) with the real package and fixed version, a
  suggested plan with its risk, and things to check.
  - **Verified fixes** — for known-exploited and critical CVEs Cerebro scans the
    candidate images (same tag rebuilt, newest patch / minor, next major) with Trivy and
    says **Fix verified**, **Partial fix** or **No newer image fixes it**, including
    "Move X to tag Y" when the fix is a different tag.
  - **Update** backs up each stack first (and stops if that fails), recreates the
    containers through Docker Fleet's safe path, then rescans and reports what's left.
  - **No update fixes this yet** — the card says why, names tags that are the very same
    image, offers **Patch the base image** (compose lines that rebuild your own copy with
    the distro's fixes) and an **Until a new release** snooze.

**Architecture Map & security posture**
- **Architecture Map** (`/map`) — one read-only model of your environment built from
  every connector: Edge (internet, gateway, switches, APs), Networks (one per VLAN),
  Compute (Proxmox, Docker hosts, DNS/proxy servers) and Apps (hostnames by how they come
  in: NPM, Cloudflare tunnel, port forward, internal DNS). Tiles open in place and drill
  down; **Show as map** draws any one thing with what reaches it and what it reaches.
  Machines are matched across connectors by MAC / LAN IP / hostname, with live progress
  while the checks run.
- **Posture findings** — exposure and hygiene checks (plain HTTP, proxy bypass, stale
  backups, certificates, firmware, unknown addresses, VMs without a guest agent, …) with
  a badge on every tile, plus **outside-in checks**: Shodan InternetDB open ports and
  CVEs for your WAN address, CISA Known Exploited list, endoflife.date, NVD CVEs for the
  Proxmox / NPM / UniFi versions you run, Certificate Transparency (crt.sh) for your
  domains, and Have I Been Pwned. **Exposure paths** list every way in from the internet,
  hop by hop.
- **Container image CVE scan** — a nightly Trivy scan of every image a running container
  uses (by registry digest; nothing runs on your Docker hosts), with **Scan now**.
- **Posture page** (`/posture`) — summary tiles, filters and saved views, a detail panel
  with evidence links, per-item **Snooze / Accept risk / Reopen** with history, and
  *Exposed to the internet* and *Unknown addresses* tabs.
- **Network devices** — new-device alerts for any client MAC Cerebro hasn't seen before,
  device-type guesses (phone, camera, IoT, …), Block / Unblock from the map, and a
  Blocked devices list.

**Health & OS updates** (via the Cerebro agent)
- **Health** (`/health`) — every agent machine worst-first with a 0–100 health score;
  click through for CPU, memory, disk and network charts, filesystems, hardware and OS
  inventory. Alerts for full disks and sustained high memory / CPU; laptops and desktops
  never raise offline alerts. A Waypoint on the same box as an endpoint agent defers to
  it, so a machine never shows (or alerts) twice.
- **OS updates** (Health → Updates) — the agent finds pending updates with the machine's
  own package manager (apt, dnf/yum, zypper, pacman, apk, Windows Update, macOS), marks
  security updates and restart-needed, and installs them on one or many machines
  (security-only or all, optionally including apt's held-back packages), with restarts,
  **schedules with rings**, and a **Proxmox snapshot before install**.
- **How much each update matters** — every update gets a priority (Patch now, Critical,
  Important, Security, Regular) with its CVEs, advisory links, CVSS, EPSS and a CISA
  known-exploited flag; a Known-exploited tile, an alert and a posture finding when a
  Patch-now update waits more than two days.
- **Repair…** — names whatever is holding the apt/dpkg lock, fails fast instead of
  hanging, and stops a stuck apt and finishes an interrupted install in one click.
  Raspberry Pi 5 kernels are handled correctly.

**Dashboard**
- **Bridge dashboard** — cross-connector summary tiles (VMs, containers, CPU/memory,
  spend, …), a **Connectors** box with live online/offline status, and **Needs
  Attention**, which shows one "Connector offline" row per down connector and stops
  re-showing alerts from before a recovery. Every Needs Attention and live-activity row
  opens where the issue is (the connector, monitor, backups, posture, health page…) or
  its Ship's Log entry with the caller's IP, user agent, path and reason. Telemetry is
  persisted, so the dashboard paints instantly after a restart.
- **Command palette** (⌘K / Ctrl+K) — search every resource across connectors and run
  its actions from the keyboard.
- **Viewscreen** — a Home Assistant camera wall.

**Platform**
- **Auth & users** — local accounts (bcrypt) and multiple OIDC/SSO providers, a
  first-run admin wizard, invite-by-email, and native **MFA (TOTP + recovery codes)**.
- **Password sign-in IP policy** — limit email + password sign-in to your LAN/VPN
  CIDRs (or turn it off for SSO-only), with a `cerebro-admin` break-glass command.
- **RBAC** — permissions stored as data; built-in **Administrator** and **Viewer**
  roles, extensible without a schema change.
- **Secrets vault** — AES-256-GCM encrypted store with rotation policies, expiry,
  last-used tracking, and connector **secret references** (share one credential
  across many connectors). Values are write-only. **Rotate** keeps a credential's
  username (and lets you edit it, or switch SSH between password and key).
- **Ship's Log (timeline)** — one filterable, live-tailing stream unifying audit
  events, logs, alerts, connector jobs, and monitor transitions, with a detail panel
  for any event and what its source logged around it.
- **Monitors** — an Uptime-Kuma-style engine (HTTP/ping/TCP/DNS probes) with
  heartbeats, rollups, threshold alerts, and an Uptime Kuma import.
- **Alerts & notifications** — per-connector threshold alerts (an alerts matrix in
  Settings) delivered by Email / SMS / Signal, with a notification history.
- **Automations** — *when* something happens, *if* a condition holds, *do* actions
  across connectors; triggered off the timeline or a cron schedule.
- **The Computer** — an in-app LLM assistant over a shared tool catalog (Ollama /
  OpenAI-compatible / native Claude backends), with configurable **agent profiles**,
  external **MCP servers** as tool sources, per-agent tool controls, and optional
  registration in the Saviynt Zuma agent registry.
- **API + MCP server** — a scoped-token REST API, OAuth "Connect" clients, and a Model
  Context Protocol server; scopes reuse the RBAC permission model, and a token's name
  and scopes can be edited in place. MCP covers Act Now, image fix cards, OS updates,
  App Replicator (including restore and cancel-deletion) and more.
- **MCP Gateway** — every MCP client (Claude, Gemini CLI, Cursor, scripts) connects
  through Cerebro. Endpoints are virtual MCP servers at `/gw/<name>/mcp` (`/mcp` is the
  built-in one) that combine Cerebro's own tools with upstream MCP servers, including
  ones that need OAuth sign-in and stdio servers Cerebro runs in a container. Every
  upstream tool is pinned and waits for your approval when it is added or changed;
  callers sign in to Cerebro directly and need a grant; every call is logged.
- **Settings** — Users, Logs and About live under Settings (`/settings/*`) alongside
  authentication, email, notifications, secrets, API tokens, backup and the Computer.
- **System backup/restore** — passphrase-encrypted bundle (pg_dump + secrets),
  re-keyed to the target on restore; after moving machines it tells you the SSO
  redirect URI to update.

**Connectors** (each has a doc under [`docs/connectors/`](docs/connectors/))
- **Proxmox VE** — VM/LXC lifecycle, create and deploy-from-template wizards, cloud-image
  template builder, snapshots, migrate, backup, CPU/RAM edits, and browser consoles.
- **Docker** — a Portainer-style view over the Engine API: stacks, containers, images,
  logs, an in-browser shell, Compose deploy/rollback, and image-update detection.
- **AWS** — EC2 (incl. launch), EKS, ECS, RDS, EBS, Elastic IPs, S3, CloudFront and more,
  plus spend by service.
- **UniFi Network** (UDM SE) — WAN/ISP health, throughput, latency and speed tests;
  gateway health; every AP and switch with per-port PoE; clients; networks, Wi-Fi, port
  forwards; read-only firewall rules, groups and zones; events, high-severity alarms,
  IPS threats and firewall blocks; new-device alerts.
- **Cloudflare** — Tunnels, DNS, certificates, Zero Trust, WAF, and more.
- **Home Assistant**, **Jellyfin**, **Nextcloud**, **Nginx Proxy Manager**, **Technitium DNS**.
- **Microsoft 365** and **Azure** — read-only, sharing one Entra ID app registration.
- **Backblaze B2** — off-sites Proxmox `vzdump` backups to a B2 restic repo on a schedule,
  with retention, live snapshot browsing, and restore.
- **Portainer** — read-only; lists Portainer stacks and environments so App Replicator
  can import them. Cerebro never changes anything in Portainer.

**Apps & stacks**
- **Docker Fleet** — one live screen across every Docker host: stacks, containers,
  fleet-wide bulk actions, and update detection. **Updates are safe**: Cerebro waits for
  the old container to really stop, checks the new one stays up and otherwise rolls back
  and confirms the old one is running, re-attaches containers that share its network,
  runs one update at a time per host, and refuses to recreate the socket proxy or
  Cerebro itself.
- **App Replicator** — register a git repo and deploy copies of it to a Docker host or
  AWS ECS/Fargate, with generated config forms, port allocation, Cloudflare/NPM ingress,
  and update checks. Repos without a root compose file get starters suggested (compose
  files in subfolders, sample files, Dockerfiles) or a generated compose (Dockerfile,
  WordPress, Node, PHP, static), and apps that run prebuilt images can be registered by
  **pasting a compose file**.
  - **Import from Portainer** — read a Portainer stack's compose, env and Git settings
    and draft an app from it (relative binds resolved to real host paths, secrets sent to
    the vault), then **Register** it or **Deploy a copy**. First deploys refuse a project
    name another stack on the host already uses.
  - **Safety checks before anything stops** — port conflicts, missing bind-mount folders
    (e.g. a NAS share that didn't mount) and compose errors are caught up front with
    nothing changed, and updating a deployment asks you to confirm first.
  - **Delayed deletion** — Delete starts a 3-minute hold with a live countdown,
    **Cancel deletion** and **Delete now**; it survives a Cerebro restart.
  - **Recently removed** — a removed deployment can be **Restored** on the same host
    under the same name with its settings and secrets, reattaching its data volumes
    (which Remove never deletes). Deployments removed before this existed are rebuilt
    from the stack's deploy history.
- **Stack Backup** — scheduled restic backups of Compose stacks (volumes + config +
  vault secret bindings) grouped into **backup sets**, with a **coverage** view of every
  stack on every host. Restores show a plan first, bring back the exact image version,
  check CPU architecture, keep a safety copy with **Undo**, and can restore a **whole
  host**. **Scheduled test restores** and monthly repository data checks alert if a
  backup wouldn't come back.
- **Stack Migrator** — move a Compose stack between Docker hosts with warm pre-copy,
  automated ingress cutover, and rollback.

**Fabric — agent-brokered remote access**
- A tiny **Cerebro Agent** dials *out* over TLS; Cerebro brokers **SSH, RDP, VNC**,
  and a **Remote Browser** back down it, in the browser — **zero inbound firewall
  rules**. Model: Cloudflare Tunnel + Teleport-lite, self-hosted.
- **Waypoints** — a gateway mode: install one agent on a segment and reach *any*
  host on it (RDP/SSH/VNC/Remote-Browser), governed by a pushed allow-list. Routes are
  grouped by type, sorted, collapsible, and searchable.
- Session tabs name the **endpoint** you're on (with the Waypoint as a "via" chip),
  and the browser tab is titled after it. Web (Remote Browser) sessions ask for a
  **screen size** (fit to window, presets or custom) and remember your choice.
- SSH certificate authority (short-lived user + host certs), host-key pinning,
  vault-injected credentials (including Remote Browser web autofill), an SFTP browser,
  RDP session recording, a native `cerebro` CLI, per-session four-eyes approval, and
  **signed agent auto-updates** (ed25519, fail-closed).

## Documentation

| Area | Docs |
| --- | --- |
| Connectors | [Proxmox](docs/connectors/proxmox.md) · [Docker](docs/connectors/docker.md) · [AWS](docs/connectors/aws.md) · [UniFi](docs/connectors/unifi.md) · [Cloudflare](docs/connectors/cloudflare.md) · [Home Assistant](docs/connectors/home-assistant.md) · [Jellyfin](docs/connectors/jellyfin.md) · [Nextcloud](docs/connectors/nextcloud.md) · [Nginx Proxy Manager](docs/connectors/nginx-proxy-manager.md) · [Technitium](docs/connectors/technitium.md) · [Azure + Microsoft 365](docs/azure-o365-connectors.md) · [Backblaze](docs/connectors/backblaze-backup.md) · [Portainer](docs/connectors/portainer.md) · [Pi-hole (planned, not built)](docs/connectors/pihole.md) |
| Act Now | [Act Now worklist, fix cards, verifying a fix, patching the base image](docs/act-now.md) |
| Map & posture | [Architecture Map, posture findings, new devices](docs/architecture-map.md) · [Posture page](docs/posture.md) |
| Health & OS updates | [Machine health from the Cerebro agent](docs/health-monitoring.md) · [OS updates: severity, installs, restarts, schedules, Repair](docs/os-updates.md) · [Agent](agent/README.md) |
| Dashboard & UI | [Telemetry snapshots + connector status](docs/dashboard-telemetry-snapshots.md) · [Command palette](docs/command-palette.md) · [LCARS theme](docs/lcars-ui.md) |
| Apps & stacks | [Docker Fleet](docs/docker-fleet.md) · [App Replicator](docs/app-replicator.md) · [Import from Portainer](docs/portainer-import.md) · [ECS target](docs/app-replicator-ecs-target.md) · [ECS live test](docs/app-replicator-ecs-live-test.md) · [Stack Backup](docs/stack-backup.md) · [Stack Migrator](docs/stack-migrator.md) |
| Fabric | [Remote access](docs/fabric-remote-access.md) · [Waypoints](docs/fabric-waypoints.md) · [Remote desktop](docs/fabric-remote-desktop.md) · [Remote Browser autofill](docs/fabric-remote-browser-credential-injection.md) · [Agent signing](docs/fabric-agent-signing.md) |
| Platform | [Secrets vault](docs/secrets-vault.md) · [MFA](docs/mfa-totp.md) · [Password sign-in policy](docs/local-login-policy.md) · [Ship's Log](docs/event-timeline.md) · [Automations](docs/automations.md) · [The Computer](docs/assistant-computer.md) · [API + MCP server](docs/api-and-mcp-server.md) · [MCP Gateway](docs/mcp-gateway.md) · [System backup](docs/system-backup.md) |

`CHANGELOG.md` has the release history.

## Quick start (Docker Desktop)

```bash
cp .env.example .env
# then edit .env — at minimum set APP_ENCRYPTION_KEY and SESSION_SECRET:
#   openssl rand -base64 32
docker compose up -d --build
```

Open <http://localhost:3000> and complete the first-run setup wizard to create your
administrator account. Cerebro runs database migrations automatically on start.

## Deploying with Portainer

1. In Portainer: **Stacks → Add stack**.
2. Paste the contents of `docker-compose.yml`.
3. Under **Environment variables**, set `APP_ENCRYPTION_KEY`, `SESSION_SECRET`,
   `APP_URL` (your public URL), and a strong `POSTGRES_PASSWORD`.
4. Deploy. Cerebro runs migrations automatically on start.

> **Keep `APP_ENCRYPTION_KEY` safe and stable.** It encrypts all stored secrets;
> changing it makes previously stored credentials unreadable. It's the key your
> system backup is re-keyed *from* — back it up alongside your data.

## Local development

Requires Node 22+, plus a local Postgres and Redis (or run just those two from the
compose file). Then:

```bash
npm install
npm run prisma:generate
npm run prisma:migrate      # creates the schema in your dev database
npm run dev                 # server on :3000, web on :5173 (proxied)
```

Copy `.env.example` to `apps/server/.env` for the server in dev, pointing
`DATABASE_URL`/`REDIS_URL` at your local services.

## Roles

| Role | Capability |
|------|-----------|
| **Administrator** | Full control — all settings, users, connectors, actions. |
| **Viewer** | Read-only across the app. |

Roles are stored as data (permission lists), so finer-grained roles can be added
later without a schema change. API tokens carry a subset of these permissions as
scopes.

## Security

Cerebro is built to sit on a network you care about. Notable controls: an encrypted
secrets vault, a Redis-backed login throttle (per-IP and per-account lockout),
native security-response headers (CSP, HSTS, `X-Frame-Options`), SSRF guards on
outbound probes, git-protocol safety on repo operations, every value in remote SSH
commands shell-escaped, and fail-closed **signed agent updates**. The version shown in
**Settings → About** tracks `CHANGELOG.md`.
