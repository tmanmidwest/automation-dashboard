# Health → Coverage

Coverage lists every machine Cerebro can see on the network and says whether a Cerebro
Health agent covers it. It answers "which of my machines aren't being watched?" without any
new scanning. It reuses the machine list the [architecture map](architecture-map.md) already
builds from UniFi clients, Proxmox guests and nodes, Docker connectors, DNS leases and the
hosts of services Cerebro connects to.

Open it from **Health → Coverage**. When any machine needs an agent, the Machines tab shows a
banner that links there.

## States

| State | Meaning | Counted in "servers covered" |
| --- | --- | --- |
| Should have an agent | No agent, and Cerebro depends on it (a Proxmox VM, container or node, a Docker host, a host Cerebro connects to, a Fabric route target), it is reachable from the internet and looks like a computer, or you said so | Yes (against you) |
| Agent stopped reporting | It has an agent, but the agent hasn't reported for an hour (laptops and desktops: 14 days) | Yes (against you) |
| Worth a look | No agent; looks like a computer (UniFi says Computer, Desktop/Laptop, Raspberry Pi…), or it's an appliance-looking VM | No |
| Covered | Its agent reports | Yes (for you), unless the agent is a laptop or desktop |
| Doesn't need one | Phones, TVs, cameras, IoT, printers, network gear, private-MAC phones and tablets (a private-MAC laptop goes to Worth a look), appliances (HAOS, UNAS, TrueNAS…), or you said so | No |
| Off | A stopped VM or container | No |
| Gone | No source has seen it for a day. Deleted after 30 days unless you made a decision about it | No |

A machine first seen after Coverage started gets a 24-hour grace period before it counts, so a
VM you are still setting up isn't flagged. Machines already there when Coverage first ran get
no grace period.

## How an agent is matched to a machine

Strongest first; an agent matches one machine only.

1. **MAC address.** A physical MAC the agent reports (its health inventory) is on the machine.
   This works for VMs without the QEMU guest agent, because the Proxmox NIC MAC is the MAC
   inside the VM. Docker bridge and other locally administered MACs are ignored.
2. **Enroll link.** The agent was made with **Enroll** on that row.
3. **LAN address.** The agent's LAN IP is the machine's (laptops whose Wi-Fi uses a private MAC).
4. **Hostname.** One hostname that exactly one machine and one agent share, and no MAC disagrees.

Names come last on purpose: UniFi keeps old client names, so a name can point at the wrong
machine.

The map itself now also joins agents to machines by their inventory MACs.

## Decisions

On a row (or its side panel) you can say:

- **Needs an agent**: it stays in "Should have an agent" whatever the rules say.
- **Doesn't need one**, with a reason (appliance, managed elsewhere, can't run the agent, being
  retired, other).
- **Remind me later** (7 or 30 days): hidden from the counts until then.
- **Undo** puts it back to automatic.

Decisions are stored on the server (table `MachineCoverage`), not per account, because they are
a fact about the machine. Each one is written to the audit log (`health.coverage.decision`).
If a machine's key changes (a VM's NIC is re-created, say), its old key is kept as an alias so
the decision follows it.

## Enroll

**Enroll** makes a pending agent named after the machine (Fabric → Add machine, the same
code path) and shows its one-line installer for Linux/macOS or Windows. The OS is guessed from
the machine and can be changed. The row shows "Waiting for the agent…" and turns Covered as soon
as that agent checks in, even before its MAC is known.

The install command's token is one-time and works for 1 hour, and Cerebro keeps only its
hash, so the same command can't be shown twice. Open a waiting row to:

- **Show install command again** — mints a new token for the same pending agent; the old
  command stops working. The row says "Install command expired" once an unused token runs out.
- **Cancel enrollment** — removes the never-installed pending agent (if the installer already
  ran, the agent removes itself when it next connects). Pressing Enroll again also drops an
  earlier unused pending agent instead of leaving it on Fabric.

See [Reinstalling an agent](fabric-remote-access.md#reinstalling-an-agent) for agents that
already enrolled.

## Posture, Act Now and the map

Each map build turns the stored rows into Posture findings (`apps/server/src/health/coverage.findings.ts`).
Rows still in their first day, or that you asked to be reminded about later, are left out.

| Finding | Severity | Holds |
|---|---|---|
| `no-agent-exposed` | High | Internet-facing machines that should have an agent. High means it also gets an **Act Now** card. |
| `no-agent` | Medium | The other machines that should have an agent. |
| `agent-silent` | Medium | Machines whose agent stopped reporting. |

Act Now cards for these link to the Coverage tab, where Enroll is. On the architecture map, those
machines get a **No agent** (or **Agent quiet**) pill on their tile and open row. The pill is red when
the machine is internet-facing, and clicking it opens the machine on the Coverage tab.
`/health?tab=coverage&m=<key>` opens a machine's panel directly.

## Digest

When a machine starts needing an agent, alert `health.coverage_new` fires once for it. That happens
when a known machine moves into "Should have an agent", or when a new machine's first day runs out.
It goes to the morning digest by default (Settings → Notifications), and its button opens the
machine on the Coverage tab. It never fires on the first run or for machines you marked yourself.

## API and MCP

- `GET /api/machine-health/coverage`: the list, counts and "servers covered" (`fabric:read`).
- `POST /api/machine-health/coverage/refresh`: work it out again now (`fabric:read`).
- `POST /api/machine-health/coverage/:key/decision` `{ decision, reason?, days?, note? }`
  (`fabric:manage`); `decision: null` clears it. Keys contain `:`, so URL-encode them.
- `POST /api/machine-health/coverage/:key/enroll` `{ name?, os? }` (`fabric:manage`).
- `PUT /api/machine-health/coverage/settings` `{ graceHours, goneDays, workstationQuietDays, applianceNames }`.
- MCP: `list_machine_coverage` (optional `state` filter) and `set_machine_coverage`.

## How it runs

`CoverageService` runs every 5 minutes (and on demand). It reads the last built map
(`TopologyService.peek()`), the agents and their inventories, and runs the pure rules in
`apps/server/src/health/coverage.logic.ts`. It then saves one `MachineCoverage` row per machine.
If the map hasn't been built yet, it waits for the next run.
