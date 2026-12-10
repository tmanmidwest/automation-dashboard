# Health monitoring

The **Health** page (`/health`) shows how every machine running the Cerebro agent is doing: CPU,
memory, each filesystem, disk I/O, network, uptime and how long it has been online. It works on
Linux, macOS and Windows, on physical machines and VMs, and it doesn't need any port opened on the
machine.

Health comes from the same agent Fabric uses (`agent/`). Any machine already in Fabric starts
reporting once its agent updates itself to 0.6.0, which it does on its next connect. To add a
machine, use **Fabric → Add machine**.

## What's collected

| Metric | Detail | Notes |
| --- | --- | --- |
| CPU | Average and peak % over each report window, load 1/5/15 (Linux/macOS) | Peak comes from ~10 s sub-samples, so short spikes show up |
| Memory | Used % (total − available, so cache counts as free), swap used % | |
| Filesystems | Used %, free, size, filesystem type, device, inodes % (Linux), read-only flag and kind (agent 0.13+) | Pseudo filesystems (tmpfs, overlay, snap, Docker layers, macOS system helper volumes) are skipped. Bind mounts of one device are listed once. See [Disks](#disks) |
| Disk I/O | Read and write bytes/s across physical disks | Partitions and stacked devices aren't double-counted |
| Network | Download and upload across real interfaces | Loopback, Docker, veth and VPN tunnels are skipped |
| Uptime, processes | Seconds since boot and process count | |
| Inventory | OS and version, kernel, CPU model and cores, RAM, VM or physical, battery, MACs and IPs | Sent on connect and every 6 h |

Anything a machine doesn't expose is left out rather than shown as zero.

Pending OS updates (and installing them) are on the **Updates** tab; see [OS updates](os-updates.md).

## How it reports

- The agent pushes a `health` frame over its existing outbound WebSocket. Cerebro never connects to
  the machine.
- The default is one report every **30 s**. You can change it under **Health → Settings**, from 5 s to
  10 min, or 0 to switch reporting off. A change reaches every connected agent right away.
- When the connection drops, the agent keeps up to 120 reports (about 1 h at 30 s) and sends them
  once it reconnects, so an outage of Cerebro itself doesn't leave a gap.
- **Refresh now** on a machine's page asks its agent for a fresh report immediately.
- History is kept raw for 48 h, as 5-minute averages for 14 days and hourly for about 13 months.
  Rollups are rebuilt every 5 minutes (`HealthRetentionService`). The newest buckets are computed from
  raw samples on the fly, so charts are never behind.

## Health score and status

Each machine gets a status and a 0–100 score: 100, minus 40 per critical issue and 15 per warning.

| Issue | Default | Severity |
| --- | --- | --- |
| Filesystem full (watched disks only) | ≥ 85% warning, ≥ 95% critical | Warning / Critical |
| Inodes | ≥ 90% warning, ≥ 98% critical (Linux) | Warning / Critical |
| Memory | Above 90% (warning) or 97% (critical) for 15 min straight | Warning / Critical |
| CPU | Above 95% for 15 min straight | Warning |
| Server offline | Not connected for 3 min | Critical |
| Stale | Connected, but no report for 4 intervals | Warning |

The memory and CPU limits only count when every report in the window is over the limit and the
reports cover most of the window. One spike, or one sample right after a reconnect, never counts.

## Servers and workstations

Every machine is treated as one of two kinds:

- **Server:** going offline is a problem. It marks the machine critical and Fabric's "agent
  offline" alert fires.
- **Workstation** (laptops, desktops): going offline is normal. The machine shows as *Offline* with
  no score and raises no alert. It is counted as offline time instead (24 h / 7 d / 30 d).

The kind is detected automatically: a battery, macOS, or desktop Windows means workstation; a VM or
Windows Server means server; anything else is a server. Change it per machine on its Health page.
The change is stored in `Agent.healthRole`, and "Auto" clears it.

## Waypoint and agent on one machine

A Waypoint and an endpoint agent can run on the same machine. They are separate services with
separate credentials, and both carry the health and OS-update modules. Without a rule, that machine
would show twice on Health, alert twice and be offered twice for installs.

When an endpoint agent runs on the same machine, the Waypoint **defers** to it:

- **Same machine** means the same OS hostname (case-insensitive, domain dropped) **and** at least one
  shared physical MAC from the agents' inventory. Random or virtual MACs (locally administered) never
  count, and a name alone is never enough.
- The deferring Waypoint is left off the Health list, alerts and Health → Updates. The endpoint
  agent's row says *Also running: pi-gateway01 (Waypoint)*. The Waypoint's own page still opens, with
  a note pointing to the agent that covers the machine.
- Cerebro sets the Waypoint's health cadence to 0 (`health-config`), so it stops sampling. It still
  sends inventory, which keeps the pairing current. Its Fabric routes are untouched.
- Installs and restarts aimed at the Waypoint are refused, because two package managers on one box
  would fight over the apt/dpkg lock. A schedule that lists the Waypoint runs on the endpoint agent
  instead.
- A Waypoint with no endpoint agent beside it reports as before. If the endpoint agent is removed,
  or goes silent for over an hour while the Waypoint stays online, the Waypoint takes health back
  within a minute.

The pairing is recomputed every minute and whenever an agent sends inventory
(`apps/server/src/fabric/same-box.ts`, `same-box.service.ts`). Nothing is stored and no history is
deleted.

The Waypoint's agent still runs its own background OS-update *check* every 6 hours. Its result is
hidden. To stop it, set `CEREBRO_OS_UPDATES=off` in the Waypoint's `config.env`.

## Alerts

`HealthAlertsService` checks every minute, using the same assessment the page shows:

- **Disk filling up** (`health.disk`), **Memory pressure** (`health.memory`) and **CPU pinned**
  (`health.cpu`) fire once when an issue opens, and again if it goes from warning to critical.
- **Health issue cleared** (`health.recovered`) is off by default.
- Offline isn't alerted here. Fabric's existing `fabric.agent_offline` covers it, and both it and
  `fabric.agent_online` skip workstations.
- While a machine is offline or has no data, its open issues are left alone. A laptop closing its
  lid never reads as "recovered".
- Open issues are saved in Settings (`health.alertState`), so a redeploy doesn't re-send them.

Routing, severity and channels are set in **Settings → Notifications** like any other alert.

## Disks

Every disk the agent reports shows on the machine page, but only **watched** disks count toward
the score, the fleet row's Disks column, the stored disk % history and `health.disk` alerts. Each
disk has a kind:

| Kind | What | Watched by default |
| --- | --- | --- |
| Main | The disk the OS lives on: `/`, macOS `/System/Volumes/Data`, Windows system drive | Yes |
| Extra | Any other writable local disk (data disks, `/home`, USB drives, `D:`) | Yes |
| Network | NAS shares: CIFS/SMB/NFS/AFP mounts, Windows network drives | No (the space belongs to the NAS) |
| Virtual | Read-only volumes, disk images, loop devices, macOS cryptex mounts (Xcode iOS Simulator runtimes under `/private/var/run/com.apple.security.cryptexd/mnt/…`), CoreSimulator volumes | No (full by design) |

Agent 0.13+ sends the kind and a read-only flag. For older agents the server guesses from mount,
filesystem and device (`classifyDisk` in `packages/shared/src/health.ts`); it can't see the
read-only flag, so a mounted `.dmg` under `/Volumes` counts as Extra until the agent updates.

On the machine page each disk has **Ignore** (stop scoring and alerting) or **Watch** (alert on a
Network or Virtual disk), saved on the server per machine and mount. Ignoring a disk with an open
alert closes it without a "Recovered" email. Every choice is listed in Health settings with an Undo.

## API

All endpoints are under `/api/machine-health`. `/api/health` is the container liveness probe and is
not part of this API.

| Method | Path | Permission |
| --- | --- | --- |
| GET | `/api/machine-health` | `fabric:read` (fleet + totals + settings) |
| GET | `/api/machine-health/:agentId` | `fabric:read` |
| GET | `/api/machine-health/:agentId/series?range=1h\|24h\|7d\|30d` | `fabric:read` |
| PATCH | `/api/machine-health/:agentId` `{ "role": "server" \| "workstation" \| null }` | `fabric:manage` |
| POST | `/api/machine-health/:agentId/refresh` | `fabric:read` |
| GET / PUT | `/api/machine-health/settings` | read `fabric:read`, write `fabric:manage` |
| PUT | `/api/machine-health/:agentId/disks` `{ "mount": "…", "mode": "ignore" \| "watch" \| null }` | `fabric:manage` |
| GET | `/api/machine-health/disk-overrides` | `fabric:read` |

## Protocol

| Direction | Frame | Purpose |
| --- | --- | --- |
| broker → agent | `hello-ack.healthIntervalMs` | Cadence on connect (0 = off) |
| broker → agent | `{ t: "health-config", healthIntervalMs }` | Live cadence change |
| broker → agent | `{ t: "health-now" }` | Report immediately |
| agent → broker | `{ t: "health", samples: HealthSample[], inventory?: HealthInventory }` | Queued samples (a backlog after a reconnect) and inventory when due |

Types are in `packages/shared/src/health.ts`. The server clamps and validates every field
(`health-assess.ts`). It drops samples older than 24 h or more than 1 min in the future, and limits
how much time one sample can claim.

## Code map

- Agent: `agent/health.go` (collector built on gopsutil), `agent/health_{linux,darwin,windows}.go`
  (battery detection).
- Server: `apps/server/src/health/`, including `health-assess.ts` (pure scoring and role logic),
  `health.service.ts` (ingest and read side), `health-retention.service.ts` and
  `health-alerts.service.ts`. Fabric hands health frames over through hooks set on
  `AgentRegistryService`, so Fabric doesn't depend on Health. Same-machine pairing of a Waypoint
  with an endpoint agent: `apps/server/src/fabric/same-box.ts` + `same-box.service.ts`.
- Tables: `AgentHealth` (latest snapshot + inventory), `AgentHealthSample` (raw) and
  `AgentHealthRollup` (5m/1h). Migration `0055_agent_health`.
- Web: `apps/web/src/pages/Health.tsx`, `HealthDetail.tsx`, `components/health/`.
