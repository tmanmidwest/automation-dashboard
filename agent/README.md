# Cerebro Fabric agent

A tiny, outbound-only agent for Linux, Windows and macOS. It dials **out** to
Cerebro (no inbound firewall rule needed), enrolls once, and holds a persistent
WebSocket open so the machine appears in Cerebro's **Fabric** (`/fabric`) screen.

Over that one connection it carries:

- **Remote access** — SSH, RDP, VNC and Remote Browser sessions brokered by Cerebro,
  either to the machine itself or, in **Waypoint** mode, to any allowed host on its
  network. See [`docs/fabric-remote-access.md`](../docs/fabric-remote-access.md) and
  [`docs/fabric-waypoints.md`](../docs/fabric-waypoints.md).
- **Machine health** — CPU, memory, disks, network, uptime and hardware inventory for
  the **Health** page, plus on Linux hardware health: temperatures, fans, power, power
  supplies (local IPMI), SMART drive health and wear, ZFS pools and ECC errors. See
  [`docs/health-monitoring.md`](../docs/health-monitoring.md) ("Hardware").
- **OS updates** — pending updates from the machine's own package manager, signed
  installs, restarts, and apt lock **Repair**. See [`docs/os-updates.md`](../docs/os-updates.md).
- **Signed self-updates** — the agent updates itself to the version Cerebro ships
  (ed25519, fail-closed). See [`docs/fabric-agent-signing.md`](../docs/fabric-agent-signing.md).

Current version: see `agentVersion` in `main.go`.

This is the one non-TypeScript component in the repo (Go, for a small static
binary with first-class service integration).

## Build

**Normal path: nothing to do.** The main `Dockerfile` has an `agent-build` stage
that cross-compiles all three binaries into the runtime image at
`/app/agent-dist` — a regular Cerebro image build produces and ships them, and
`GET /api/fabric/agent/binary?os=…&arch=…` serves them to installers. `go.sum` is
committed, so the build is hermetic.

**Local dev (optional):** requires Go 1.22+.

```sh
go build .        # local binary for the current platform
./build.sh        # cross-compile all three targets into ./dist
```

## Run (manual)

The normal path is the copy-paste installer from the **Add machine** dialog. To
run by hand against a dev server:

```sh
CEREBRO_URL=http://localhost:3000 ENROLL=cbroenroll_… ./cerebro-agent
```

- On first start it exchanges `ENROLL` for a long-lived credential and saves it
  to `<state>/credential` (`0600`). Thereafter `ENROLL` is ignored.
- Config resolution: environment first, then `config.env` in the config dir
  (`/etc/cerebro-agent` on Linux, `%ProgramData%\CerebroAgent` on Windows).
- State dir: `CEREBRO_STATE_DIR`, else systemd's `STATE_DIRECTORY`, else the
  config dir.

## What it sends

- `hello` — `{ agentVersion, os, osVersion, hostname, targets[] }` where targets
  are the local `127.0.0.1` SSH/RDP ports it found listening.
- `heartbeat` — every 15s. Missing several in a row flips the agent **offline**
  in Cerebro.
- `health` — resource health (CPU, memory, filesystems, disk I/O, network, uptime)
  every 30s by default, plus hardware/OS inventory on connect and every 6h. Queued
  while disconnected (up to ~1h) and sent on reconnect. See
  [`docs/health-monitoring.md`](../docs/health-monitoring.md).
- `updates` / `updates-log` / `updates-result` — pending OS updates (checked every 6h
  with the machine's own package manager), install output and results. Installs and
  restarts only run on a signed command from Cerebro, and `CEREBRO_OS_UPDATES=report`
  (check only) or `off` in `config.env` opts the machine out. See
  [`docs/os-updates.md`](../docs/os-updates.md).
- `proxy-rescue-result` — the outcome of a signed `proxy-rescue` command: on a Docker
  host, put back / start / restart the socket proxy Cerebro reaches the host through,
  via the local Docker socket, when Cerebro itself can't reach it. Only touches a
  socket-proxy container; `CEREBRO_PROXY_RESCUE=off` in `config.env` opts out. See
  [`docs/cerebro-plumbing.md`](../docs/cerebro-plumbing.md).

Authentication is a bearer credential over TLS (sha256-stored server-side, like a
Cerebro API token). mTLS is the Phase-5 hardening target.

## Lifecycle (Phase 4b)

- **Windows service** — runs under the Service Control Manager (`golang.org/x/sys/windows/svc`);
  runs in the foreground when launched manually.
- **Self-uninstall** — on delete from Cerebro, the (online) agent stops and removes its own service
  and files via a detached remover.
- **Self-update** — the broker advertises its latest version in `hello-ack`; an older agent downloads
  the matching binary and swaps itself out (systemd restart on Linux; service failure-action restart
  on Windows). Set `CEREBRO_NO_AUTO_UPDATE=1` to disable.

`agentVersion` in `main.go` must stay in sync with `FABRIC_AGENT_VERSION` in
`packages/shared/src/fabric.ts` (the broker compares them).
