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
| Filesystems | Used %, free, size, filesystem type, device, inodes % (Linux), read-only flag and kind (agent 0.14+) | Pseudo filesystems (tmpfs, overlay, snap, Docker layers, macOS system helper volumes) are skipped. Bind mounts of one device are listed once. See [Disks](#disks) |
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

Agent 0.14+ sends the kind and a read-only flag. For older agents the server guesses from mount,
filesystem and device (`classifyDisk` in `packages/shared/src/health.ts`); it can't see the
read-only flag, so a mounted `.dmg` under `/Volumes` counts as Extra until the agent updates.

On the machine page each disk has **Ignore** (stop scoring and alerting) or **Watch** (alert on a
Network or Virtual disk), saved on the server per machine and mount. Ignoring a disk with an open
alert closes it without a "Recovered" email. Every choice is listed in Health settings with an Undo.

## Hardware

Agent 0.15+ on Linux also reads the machine's hardware. Put the agent on the physical host (a
Proxmox node, a bare-metal Docker host, a Pi): a VM has no sensors or real drives to read, so its
page just says so.

| What | Where it comes from | How often | Needs on the host |
| --- | --- | --- | --- |
| CPU temperature (hottest package), board and GPU temps | hwmon in `/sys/class/hwmon` (coretemp, k10temp, acpitz…) | every sample | nothing; `lm-sensors` + `sensors-detect --auto` if no sensors show |
| Fan speeds | hwmon fan inputs, or the management chip | every sample | as above, or `ipmitool` |
| CPU power (W) | RAPL energy counters in `/sys/class/powercap` | every sample | nothing |
| Power at the wall (W), inlet/exhaust temps, power-supply status, fans | the server's management chip (Dell iDRAC, Supermicro, HPE iLO) read **locally** with `ipmitool sdr elist` through `/dev/ipmi0` | every minute | `apt install ipmitool`. No BMC licence or network access needed; the agent runs `modprobe ipmi_devintf ipmi_si` once if the device is missing |
| Drive health: SMART pass/fail, SSD/NVMe life used, temperature, power-on hours, reallocated / pending / uncorrectable / media / CRC counts | `smartctl --scan-open` then `smartctl --json -a -n standby` per drive (RAID cards via the scan's `-d` type) | every 30 min, ~45 s after start, and on **Check drives** | `smartmontools` (installed with Proxmox) |
| ZFS pools: state, capacity, error counts, last scrub | `zpool list -H -p` and `zpool status -p` | every 30 min | ZFS |
| Memory (ECC) errors since boot | EDAC counters in `/sys/devices/system/edac/mc` | every 30 min | ECC RAM |
| Raspberry Pi under-voltage and throttling (now / since restart) | firmware `get_throttled` in sysfs, else `vcgencmd get_throttled` (once a minute), else the `rpi_volt` hwmon alarm (under-voltage now only) | every sample | nothing (agent 0.16+) |

Drives that are spun down are not woken (`-n standby`); the page keeps their last figures and says
they were asleep. Anything a machine doesn't have is left out, never sent as zero.

Behind a RAID card that smartctl can see through (`megaraid,N`, `cciss`, `aacraid` …) only the
physical disks are listed; the card's logical volumes (e.g. "DELL PERC H730 Mini") have no SMART
of their own and are left out so disks aren't counted twice. Inside a VM or container nothing is
read (an LXC sees the host's `/sys`, so its readings would be the host's); agents before 0.16 sent
those anyway and the server drops them.

**Get more from this machine** (agent 0.16+ reports the board, whether the firmware lists a
management chip, and its disk buses): the Hardware panel sorts each machine into server /
desktop-mini PC / single-board computer / virtual and only suggests what that hardware can use.
`ipmitool` is offered only where a management chip exists (SMBIOS type 38 or `/dev/ipmi0`);
`smartmontools` only where a disk can report SMART (NVMe, SATA/SAS, USB), never for SD/eMMC-only
Pis, which instead get a note to keep backups current or move to a USB SSD/NVMe. Machines with no
wall-power meter get a pointer to a Home Assistant smart plug with energy monitoring. The same
guidance is in the MCP tools as `hardwareKind`, `hardwareGaps` (steps) and `hardwareNotes`.

**Issues** (they score and alert like the others):

| Issue | Severity | Alert (default delivery) |
| --- | --- | --- |
| Pi under-voltage now (critical) or since the last restart (warning) | as noted | `health.hardware` (right away) |
| Pi throttling to stay cool | warning | `health.temperature` |
| Drive failed its SMART self-check, NVMe critical warning, spare blocks at/below the drive's limit, SSD life used ≥ wear critical (90%) | critical | `health.drive` (right away) |
| New reallocated, pending, uncorrectable or media errors since the drive was first seen or last **Mark as seen** | warning | `health.drive` (right away) |
| SSD life used ≥ wear warning (80%), drive above its temperature limit (HDD 55 °C, SSD/NVMe 70 °C), new CRC (cable) errors | warning | `health.drive_wear` (digest) |
| ZFS pool not ONLINE | critical | `health.zfs` (right away) |
| ZFS read/write/checksum or data errors on an ONLINE pool | warning | `health.zfs` |
| CPU at/over its own "high" mark (or the CPU temperature setting, 90 °C) for 5 min | warning | `health.temperature` (right away) |
| CPU at its critical mark (or limit + 10 °C), or the management chip flags a temperature | critical / warning | `health.temperature` |
| Management chip flags a fan, or a power supply reports a fault (AC lost, failure, redundancy lost) | critical | `health.hardware` (right away) |
| ECC: uncorrectable errors (critical) or new corrected errors (warning) | as noted | `health.hardware` |

A drive that already had bad sectors or errors when first seen (or when last marked as seen) is shown
as **Watch** with "Already had …": no alert and no score change, but it is not shown as plain Healthy.
If those counters go up it becomes a normal warning and alerts.

Error counters are compared with a per-drive baseline (`AgentHealth.hardwareBaseline`): a drive's
counters when first seen (pending starts at 0, since pending sectors are unreadable now). **Mark as
seen** on a drive (or the ECC line) makes the current counts the baseline. Thresholds are in Health
settings.

Failing hardware also shows in **Posture** (category Hardware): `hardware-failing` (high, so it
lands on Act Now) for failing drives, degraded pools and PSU/fan faults; `hardware-wearing`
(medium) for worn SSDs, hot drives and corrected ECC errors. Temperatures stay out of Posture.

On the page: a **Hardware** panel (sensor tiles, fans, temperatures, power supplies, drives, ZFS
pools, ECC, and what to install to see more), **CPU temperature** and **Power** charts, and on the
fleet list the CPU temperature / wall watts under the CPU sparkline and a drives chip under Disks.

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
| POST | `/api/machine-health/:agentId/hardware/check` (re-read drives, ZFS, ECC now) | `fabric:read` |
| POST | `/api/machine-health/:agentId/hardware/ack` `{ "drive": "<key>" }` or `{ "ecc": true }` | `fabric:manage` |

## MCP

Two read-only tools (`fabric:read`) give an AI client the same data as this page:

- `list_machine_health` — every agent machine, worst first: status, score, issues, latest CPU /
  memory / swap / load, fullest watched disk, uptime, 30-day availability, a hardware summary
  (CPU temperature, CPU and whole-system watts, inlet temperature, failing power supplies, drives
  by status, ZFS pools, ECC) and pending updates. Filter with `status`.
- `get_machine_health` — one machine (agent id or name) in full: every disk, sensor, fan, power
  supply, drive (SMART) and pool, inventory, availability; `range` adds the chart points.

Both carry `hardwareGaps`: plain-words reasons hardware readings are missing on a physical Linux
machine, with the fix (`apt install ipmitool`, `apt install smartmontools`, no `/dev/ipmi0`, agent
older than 0.15.0, no report yet). VMs and containers never have gaps.

## Protocol

| Direction | Frame | Purpose |
| --- | --- | --- |
| broker → agent | `hello-ack.healthIntervalMs` | Cadence on connect (0 = off) |
| broker → agent | `{ t: "health-config", healthIntervalMs }` | Live cadence change |
| broker → agent | `{ t: "health-now" }` | Report immediately |
| broker → agent | `{ t: "hardware-check" }` | Re-read drives, ZFS and ECC now (0.15+) |
| agent → broker | `{ t: "health", samples: HealthSample[], inventory?: HealthInventory, hardware?: HealthHardware }` | Queued samples (each may carry `hw`: temps, fans, watts, PSUs), inventory when due, and the 30-minute hardware report |

Types are in `packages/shared/src/health.ts`. The server clamps and validates every field
(`health-assess.ts`). It drops samples older than 24 h or more than 1 min in the future, and limits
how much time one sample can claim.

## Code map

- Agent: `agent/health.go` (collector built on gopsutil), `agent/health_{linux,darwin,windows}.go`
  (battery detection), `agent/hardware*.go` (hardware: `hardware_parse.go` holds the smartctl /
  ipmitool / zpool / hwmon parsers, unit-tested in `hardware_test.go`).
- Server: `apps/server/src/health/`, including `health-assess.ts` (pure scoring and role logic),
  `health.service.ts` (ingest and read side), `health-retention.service.ts` and
  `health-alerts.service.ts`. Fabric hands health frames over through hooks set on
  `AgentRegistryService`, so Fabric doesn't depend on Health. Same-machine pairing of a Waypoint
  with an endpoint agent: `apps/server/src/fabric/same-box.ts` + `same-box.service.ts`.
- Hardware: `hardware-assess.ts` (pure: sanitize, baselines, issues), `hardware.findings.ts`
  (Posture). Migration `0084_agent_hardware`.
- Tables: `AgentHealth` (latest snapshot + inventory), `AgentHealthSample` (raw) and
  `AgentHealthRollup` (5m/1h). Migration `0055_agent_health`.
- Web: `apps/web/src/pages/Health.tsx`, `HealthDetail.tsx`, `components/health/`.
