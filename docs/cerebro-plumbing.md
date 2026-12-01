# Cerebro plumbing: guarded socket-proxy updates

Most Docker hosts are reached through a [docker-socket-proxy](https://github.com/Tecnativa/docker-socket-proxy)
container (`dockerproxy`, port 2375). It is Cerebro's own plumbing: if it stops, Cerebro loses the host
and cannot start it again. Docker Fleet's **Cerebro plumbing** panel keeps these proxies apart from
ordinary containers and updates them without ever depending on the proxy being replaced.

Code: `apps/server/src/cerebro-plumbing/` (logic, handoff, service, controller),
`connectors/docker/cerebro-lifeline.ts` (detection), `apps/web/src/components/CerebroPlumbing.tsx`.

## Which container is the proxy

For a connector whose endpoint is `http://host:PORT`, the proxy is, in order of preference:

1. a container labelled `io.cerebro.role: socket-proxy` (the setup snippet now adds it),
2. a container that mounts the Docker socket **and** publishes `PORT`.

A name like `dockerproxy` alone is not enough here (a host may run Traefik's or Portainer's own socket
proxy), though the older refusal guard still treats such names as "don't touch". Hosts reached over
TLS or a local socket have no proxy and show as unsupported. Cerebro's own stack (the compose project
of the container Cerebro runs in) is listed too, notify-only: Cerebro can't replace its own containers.

## Check

**Check** changes nothing that runs:

1. Tag the running image `cerebro-rollback/<name>:<id>` so prune can't remove it.
2. Probe the current proxy (the *contract probe* below).
3. Pull the image's tag through the current proxy.
4. Start the new image as `<proxy>-cerebro-canary` with the proxy's own settings (env, socket mount,
   privileges), published only on the canary port (**23750**, `CEREBRO_PROXY_CANARY_PORT` to change),
   restart policy `no`, no compose labels.
5. Probe the canary, decide the verdict, remove the canary, and point the tag back at the running
   image so a `docker compose up -d` on the host can't pick up an unchecked image.

### Contract probe

| Call | Pass |
| --- | --- |
| `GET /_ping`, `/version`, `/info`, `/containers/json`, `/images/json`, `/volumes`, `/networks`, `/system/df`, `/events` (closed window) | 2xx |
| `POST /containers/<missing>/start`, `POST /exec/<missing>/start`, `DELETE /containers/<missing>` | 404 (reached the daemon) |

Writes target a container that can't exist, so they are harmless; the proxy answers 403 when it would
refuse them. The canary is judged against what the **current** proxy passes, so hosts with different
flags (e.g. `POST=0`) are each judged on their own.

### Verdict

| Verdict | When |
| --- | --- |
| Safe | Every call that works through the current proxy works through the new image. |
| Needs review | It passes, but it allows a call the current proxy refuses (defaults widened), it no longer declares a flag this proxy sets, or `org.opencontainers.image.version` jumps a major (0.x: a minor). |
| Blocked | A call that works today fails, or the canary never answers within 20 s. |

## Update (the canary handoff)

Update runs the Check steps, then (Safe, or Needs review confirmed by the person):

1. Recreate the real proxy **through the canary** with the existing Fleet recreate (keeps compose
   labels, rolls back by itself if the new container won't start).
2. Probe the real proxy on its normal port for up to 30 s.
3. Pass: remove the canary through the real proxy. Fail: retag the old image and recreate again,
   still through the canary, and probe again.
4. If even that fails, the canary is **left running** as the way into the host and the message says
   what to run on the host. An alert is sent for any rollback or failure.

During the swap (a few seconds) other connector calls to that host fail briefly; the update itself
never does, because it talks through the canary.

## Restarts and leftovers

- A run still `running` at boot was cut off. If the proxy answers, the canary is removed. If only the
  canary answers, Cerebro restores the renamed-aside previous proxy (or starts the one holding the
  name) through it, waits for the proxy, then removes the canary.
- Hourly, any canary older than 10 minutes with no run in progress is removed.

## Proxy rescue (when the host can't be reached)

If both the proxy and the test proxy stop answering, Cerebro has no Docker way back into the host.
The Cerebro health agent on the same machine still has its own connection, so Cerebro sends it one
fixed, signed command, `proxy-rescue`, naming the proxy container and the port Cerebro connects on
(agent 0.11.0+, `agent/proxyrescue.go`). Through its local Docker socket the agent does exactly one of:

1. if an update left the previous proxy renamed aside (`<name>-cerebro-old-*`): remove the new one
   and put the previous one back under its name, then start it;
2. otherwise, if the proxy is stopped: start it;
3. otherwise: restart it.

It then checks `http://127.0.0.1:<port>/_ping` from the machine itself and reports back. Cerebro
waits until it reaches the host again and removes any test proxy. Each rescue is a run of kind
`rescue` in the host's history, and sends an alert either way.

**When it runs:** automatically after a guarded update fails and neither proxy answers, and at
boot when an interrupted run finds neither answering; by hand with **Rescue** on the host row, which
shows when the host is unreachable, its proxy is not running, or a test proxy was left behind.

**Safety:** the agent runs no command line and acts only on a container that mounts the Docker
socket and is a Cerebro socket proxy (label `io.cerebro.role=socket-proxy`, or publishing the port
in the command); the name must be a plain container name. In vault signing mode the command is
signed over `proxy-rescue:<credHash>:<issuedAt>:<runId>:<container>:<port>` and an agent with a
pinned key refuses an unsigned or altered one. A box can opt out with `CEREBRO_PROXY_RESCUE=off`
in the agent's `config.env`.

**Which agent:** the one reporting an IP the connector endpoint points at (resolving a hostname
endpoint), else the one with the same short hostname. When several match equally (and not exactly
one is online), or none does, pick it with the small selector under the host name
(`plumbing.rescueAgents`). Cerebro remembers the last proxy container seen per host
(`plumbing.knownProxies`) so it knows the name while the host is unreachable.

## Policy and alerts

`plumbing.proxyPolicy` (Docker Fleet → Cerebro plumbing): **Notify** (default) sends *Socket proxy
update available* once per new image, hourly; **Manual only** sends nothing. *Auto-update if safe*
is shown but not offered yet; it is planned after three successful guarded updates.

## Not in this phase

- Release-note lookups, Act Now entries, an MCP tool, auto-update.
