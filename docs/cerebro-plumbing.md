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

## Policy and alerts

`plumbing.proxyPolicy` (Docker Fleet → Cerebro plumbing): **Notify** (default) sends *Socket proxy
update available* once per new image, hourly; **Manual only** sends nothing. *Auto-update if safe*
is shown but not offered yet; it is planned after three successful guarded updates.

## Not in this phase

- An agent-side `proxy-rescue` command (out-of-band rescue when both proxies are down).
- Release-note lookups, Act Now entries, an MCP tool, auto-update.
