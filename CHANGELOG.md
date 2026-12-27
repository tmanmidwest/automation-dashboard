# Changelog

All notable changes to Cerebro are documented here. This file is the source of
truth for the version shown in the UI (Settings → About).

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]
### Added
- **App Replicator shows image and release updates** (docs/app-replicator.md#update-checks,
  migration 0085). Deployments now show newer published images (e.g. a new `ghcr.io/…:latest`) and
  moved base images from the Docker Fleet registry check, not only new Git commits; the Update
  button covers both. Apps pinned to a version tag show a newer release ("v1.5.0 out") with
  **Switch app to v1.5.0**. A "What's new" section and link (new tab) points at the compare view,
  the image's release notes, or the release page. **Check for updates** also re-checks the
  registries on the hosts that run deployments.
### Fixed
- **App Replicator: Update looked like it didn't work**: right after an Update the page re-showed
  the old "newer image" from a Fleet snapshot taken before the redeploy. It now shows "Checking the
  new images…" until Fleet has looked at the new containers.
- **App Replicator false "Update available" on tag-pinned apps**: an app pinned to an annotated
  Git tag compared the tag object id with the deployed commit and never cleared. The check now
  uses the commit the tag points at.
- **Machine health over MCP** (docs/health-monitoring.md#mcp): `list_machine_health` and
  `get_machine_health` give an AI client the Health page per machine (metrics, disks, hardware
  readings, SMART drives, ZFS, ECC, chart points) plus `hardwareGaps` naming what to install
  (`ipmitool`, `smartmontools`) when hardware readings are missing.
- **Proxmox node detail** (docs/connectors/proxmox.md): nodes now carry load average, I/O wait,
  swap, root disk, CPU model, kernel, PVE version and guest counts (needs Sys.Audit); new MCP tool
  `list_connector_nodes`.
- **Hypervisor restart warning**: Install-with-restart and Restart on a Proxmox host name the
  running guests that go down with it; its Updates card shows the guest count.
- **Hardware health** (docs/health-monitoring.md, "Hardware"; agent 0.15.0, migration 0084). On
  Linux the agent now reads CPU/board temperatures and fans (hwmon), CPU power (RAPL), and, through
  the server's management chip read locally with `ipmitool` (no iDRAC/iLO licence needed), power at
  the wall, inlet/exhaust temps, fans and power-supply status. Every 30 min it checks every drive
  with `smartctl` (SMART verdict, SSD/NVMe life used, temperature, bad-sector counters; sleeping
  drives are not woken), ZFS pools and ECC memory errors. New Hardware panel, CPU temperature and
  Power charts, fleet chips, alerts `health.drive`, `health.drive_wear`, `health.zfs`,
  `health.temperature`, `health.hardware`, and Posture findings `hardware-failing` (Act Now) and
  `hardware-wearing`.
- **Health hardware: "Get more from this machine"** (agent 0.16.0, no migration). Per-machine
  guidance on the Hardware panel and in MCP (`hardwareKind`, `hardwareGaps`, `hardwareNotes`):
  ipmitool only on servers with a management chip, smartmontools only where a drive has SMART,
  SD-card Pis get a backup/USB-SSD note, no-meter boxes get a smart-plug pointer.
- **Raspberry Pi under-voltage and throttling** (agent 0.16.0): read from the Pi firmware; under-voltage
  now = critical, since restart = warning (`health.hardware`); throttling to stay cool = warning
  (`health.temperature`). Shown as a Power supply / CPU speed row on the Hardware panel.

### Changed
- **Health drives: "Watch" for old damage.** Drives that already had reallocated / pending /
  uncorrectable / media errors when Cerebro first saw them now show as Watch ("Already had 5
  reallocated sectors, 86 uncorrectable errors") instead of Healthy. Still no alert unless they grow.
  MCP `hardware.drives.watch` lists them.
- **Health hardware fixes:** RAID logical volumes (PERC etc.) no longer listed beside the physical
  disks behind them (proxmoxmain showed 18 drives for 11); VMs/containers no longer report the
  host's CPU temperature, watts or ECC counts (server drops them now; agent 0.16 stops sending).
- **Health disks: every disk shown, only real ones alert** (docs/health-monitoring.md, "Disks";
  migration 0083; agent 0.14.0). Disks are sorted into Main / Extra / Network / Virtual; only Main
  and Extra (or disks you choose to Watch) score, drive the fleet row and send `health.disk`
  alerts. macOS cryptex mounts (Xcode iOS Simulator runtimes), disk images and read-only volumes
  no longer alert. New per-disk Ignore / Watch on the machine page, listed with Undo in Health
  settings. The fleet column is now **Disks** (fullest watched disk + count chip) and the machine
  page has a grouped Disks panel.

### Security
- **Gateway no longer hides account names as secrets**: vault-value matching skips bare email
  addresses and account fields (`smtpUser`, `fromEmail`, keys ending `.username`), so fields like
  an update run's "requested by" stop coming back as `[redacted:vault]`.
- **Agents must connect encrypted** (docs/fabric-remote-access.md, "Encrypted connection"; agent
  0.14.0, migration 0082). Installers and new enrollments refuse a plain `http://` Cerebro URL
  unless `CEREBRO_ALLOW_INSECURE=1`; already-enrolled agents keep working but warn. Cerebro now
  records whether each agent's connection was encrypted (from the tunnel/proxy headers and the
  agent's own URL scheme) and shows an **Unencrypted** chip on Health and Fabric, a Connection line
  on the machine page, and a high `agent-unencrypted` Posture finding that lands on Act Now.
- **MCP Gateway tool-definition scanning** (docs/mcp-gateway.md, "Definition scanning";
  migration 0078). Every check scans each upstream tool's description and schema for text aimed
  at the model (tool poisoning): injection and hidden text, credential file paths, names of other
  servers' tools, attention tags, hidden HTML comments. Flagged tools show their findings in
  review, "Approve all" skips high-severity ones, and a new `gateway.tool_def_flagged` alert and an
  Act Now card cover tools callers already get. Nothing a model sees changes.
- **MCP Gateway result scanning actions** (docs/mcp-gateway.md, "Actions and policy"; migration
  0077). Findings now act: secrets are redacted and injection, hidden text and data-leaking links
  get a warning note by default (hidden characters stripped); any category can be set to off,
  log, warn, redact (secrets, links) or block. Gateway default policy plus a per-endpoint policy
  and per-tool exceptions, a Test box, `gateway.result_blocked` / `gateway.injection_seen` alerts
  and an Act Now card for injection.
- **MCP Gateway result scanning, watch-only** (docs/mcp-gateway.md, "Result scanning";
  migration 0076). Every tool result, through an endpoint or to a Computer agent, is checked for
  prompt injection, hidden Unicode text, data-leaking links and secrets before it is returned.
  Findings are recorded (Activity badges, a Result scanning panel, a "With scan findings" filter,
  the `list_gateway_findings` MCP tool); results are not changed yet.
- **MCP Gateway call log privacy** (docs/mcp-gateway.md, "Call log privacy"; migration 0075).
  Secrets are now removed from every value the gateway stores about a call, not only from
  secret-named keys: token formats (GitHub, AWS, Slack, Stripe, OpenAI, Anthropic, Google, JWTs,
  private keys), `password=` / `Bearer` / URL credentials, and any value held in Cerebro's vault.
  Card numbers and SSNs are removed too (phone numbers and emails are switches, off by default).
  The same scrub covers gateway warnings in the server log and gateway audit entries. Stored calls
  are re-scrubbed nightly and with **Re-scrub now** on the Activity tab's Call log privacy panel.
### Changed
- **Docs: the MCP Gateway is how MCP works now.** README, docs/mcp-gateway.md and
  docs/api-and-mcp-server.md describe the live setup (endpoints, targets, grants, direct sign-in)
  and how a new or changed tool is approved; the old outside-gateway notes are gone.
- **Smaller MCP replies.** `list_monitors` no longer includes each monitor's last 50 checks (about
  93% of the reply: 145 KB for 14 monitors, now about 6 KB); `get_monitor` still has them for one
  monitor, and the Monitors page is unchanged. All MCP tool results are now compact JSON instead of
  indented, which cuts every reply by roughly a third.
### Added
- **Morning digest and calmer alerts** (Settings → Notifications). Each alert is now
  **Right away** or **Digest**. Digest alerts arrive once a day (default 7:00 AM, Cerebro's time
  zone) in one email grouped into Needs you / Updates ready / Handled on their own: a failure and
  its recovery are one row, the same image on 9 hosts is one row with host chips, successes collapse
  to one line. Skipped when nothing needs you. Failures, downs, rollbacks, approvals and
  known-exploited updates still come right away, in a new email layout with key facts and a button
  into Cerebro. Also: dedupe survives restarts (update alerts are sent once per version), "down"
  alerts wait 10 minutes and say nothing if it comes back, a burst guard rolls more than 5 alerts in
  10 minutes into one email, and quiet hours hold alerts for a roll-up instead of dropping them.
  Migration 0080. See docs/notifications.md.
- **MCP Gateway, part 6: `/mcp` joins the gateway** (docs/mcp-gateway.md). Cerebro's original MCP
  address now serves the built-in endpoint, so grants, the Activity log, rate limits and the
  confirm gate apply there too, and machine clients with a grant can use it. Everyone who had an
  API token or MCP sign-in gets a grant in the upgrade, so existing clients keep working.
  Migration `0073_gateway_mcp_alias`; `GATEWAY_MCP_ALIAS=off` restores the old `/mcp`.
- **MCP Gateway, part 5b: run stdio MCP servers in containers** (docs/mcp-gateway.md). Add a
  target with **Run it in a container**, pick a Docker host and give the `npx` / `uvx` command
  and any API keys. Cerebro deploys it behind a bridge on that host, which only Cerebro can call,
  then treats it like any other target: tools wait for review, health checks and alerts apply,
  and endpoints can offer it. Restart, update the image and read its logs from the target panel;
  deleting the target removes the container. Migration `0072_gateway_container_targets`; new
  optional settings `GATEWAY_BRIDGE_IMAGE` and `GATEWAY_BRIDGE_VERSION`.
- **MCP Gateway, part 5a: Cerebro signs in to upstream servers with OAuth** (docs/mcp-gateway.md).
  A target can now use "OAuth: sign in once from here": press **Sign in** on the target, sign in
  to the server in your browser, and Cerebro keeps and refreshes the token for every endpoint
  that uses it. Cerebro registers itself with servers that allow it, so most need no client id.
  Servers that issue machine credentials can use "OAuth: client credentials". A target nobody
  has signed in to yet waits instead of counting as down. Migration `0071_gateway_upstream_oauth`.
- **MCP Gateway, part 4: health and alerts** (docs/mcp-gateway.md). Cerebro now checks every
  gateway target in the background (every minute by default, every 30 seconds while failing) and
  marks it down after 3 failed checks. You get one alert when a target goes down, one when it is
  back, and one when its tools change. While a target is down its tools fail straight away
  instead of hanging. Down targets and tools waiting for review appear on Act Now. Endpoints show
  up / degraded / down, and each target shows a 24-hour health strip and uptime. New read-only
  MCP tools `list_gateway_targets` and `list_gateway_calls`; `gateway:read` can now be put on API
  tokens. No migration.
- **MCP Gateway, part 3: callers, grants and direct sign-in** (MCP Gateway → **Callers**,
  docs/mcp-gateway.md). Claude, Claude Code and Gemini CLI can now connect straight to a gateway
  endpoint and sign in to Cerebro directly, with no outside gateway in between. Apps register themselves and wait
  for your approval (one click on the sign-in screen or under Callers). Access is now deny by
  default: each person, API token or machine client needs a grant on an endpoint, optionally
  read-only, limited to some tools, rate-limited or expiring. Sign-in tokens are bound to one
  endpoint. Existing admins keep full access to existing endpoints. Migration
  `0070_gateway_callers`; new optional settings `OAUTH_TRUSTED_CLIENT_DOMAINS` and `OAUTH_CIMD_HOSTS`.
- **MCP Gateway, part 2: endpoints** (MCP Gateway → **Endpoints**, docs/mcp-gateway.md). Create
  virtual MCP servers, each with its own URL (`/gw/<name>/mcp`), attach targets to them (Cerebro's
  own tools and any MCP server from the Targets tab), and pick which tools each one offers, under
  which names, and which need `confirm: true`. Copy-paste connect snippets for Claude Code, Claude
  Desktop, Cursor, Gemini CLI and curl. Per-endpoint instructions, rate limit and result size cap.
  The new **Activity** tab lists every call through the gateway (who, which tool, refused or
  failed and why), kept 30 days, with secrets removed from the argument preview. A built-in
  `cerebro` endpoint offers Cerebro's tools like `/mcp` does. For now, connect with an admin
  account's API token. Migration `0069_gateway_endpoints`.
- **MCP Gateway, part 1: targets with tool pinning** (new sidebar page **MCP Gateway**,
  docs/mcp-gateway.md). The MCP servers your Computer agents use are now gateway targets. Each
  tool is pinned when you approve it: if a server adds a tool or rewrites one, it waits under
  **Waiting for review** with the old and new description side by side, and agents keep getting the
  approved version until you approve the change. Changes that let a read-only tool write are
  flagged red. **Check tools** also records the server's health (up, slow, down) with a strip of
  recent checks. Settings → MCP Servers moved here. New permissions `gateway:read` and
  `gateway:manage`. Migration `0068_gateway_targets` (existing pinned tools carry over approved).
- **Adopts carry existing Cloudflare tunnel and NPM routes along** (App Replicator, Import from
  Portainer → Adopt). Cerebro finds routes that already point at the stack's host and ports, points
  them at the new host on a move (and back if it rolls back), and makes the ones you keep ticked the
  deployment's own routes. **Ingress → Find existing routes** does the same for any deployment.
  Routes by container name and path rules are flagged and left alone. See docs/portainer-import.md.
- **Moving a stack to a different kind of host is checked first** (App Replicator, Import from
  Portainer → Adopt → Run it on). Before a move, Cerebro checks that every image has a build for the
  new host's CPU (an x86 VM to a Raspberry Pi, say), that images built on the old host can be
  rebuilt or pulled there, warns about Postgres data moving across CPU types, and compares the
  data's size and the stack's memory use with what the new host has free. See
  docs/portainer-import.md, "Moving to a different kind of host".
- **Move Portainer stacks to another host, adopt several at once** (App Replicator, step 3 of 3,
  docs/portainer-import.md). The Adopt dialog can now run the stack on another Docker host: it
  stops it on the old host, backs it up, restores the data on the new one, deploys and checks it
  there, and only then deletes it in Portainer; a failure starts the old stack again. Tick several
  imported stacks and **Adopt selected…** to run them in a queue that stops at the first failure.
  The Import list now says when a stack changed in Portainer since you imported it, and **Update
  app** re-imports into the same app; an adopt is blocked while the compose is out of date.
  Migration `0067_replicator_adopt_move_queue`. The Import list is now grouped by Portainer
  environment (the Portainer server's own host first, remote ones with their address) with an
  environment filter, and warns when two environments map to one Cerebro host, when an environment
  is down or no longer visible, and when two stacks would share a name on one host.
- **Adopt a Portainer stack in place** (App Replicator, step 2 of 3, docs/portainer-import.md).
  **Adopt…** on an imported stack hands it from Portainer to App Replicator on the same host,
  keeping its project name (so its volumes) and its ports. Checks run first; then, after you type
  the stack name: a safety backup, data in Portainer's own stack folder copied to
  `<stacks dir>/<project>-data`, the stack deleted in Portainer, missing volumes restored from the
  backup, a deploy with Portainer's values, and a health check. If the deploy or health check
  fails, Cerebro removes the deployment and creates the stack in Portainer again. One at a time;
  **Put back in Portainer** for an interrupted run. The Portainer connector now writes only for
  this. Migration `0066_replicator_adopt_run`.

- **Known-CVE checks for PHP, Home Assistant, Jellyfin, Technitium and cloudflared.** Posture now
  looks up the versions these report in NVD, like it already did for Proxmox, NPM, Nextcloud and
  UniFi. PHP is the version Nextcloud runs on, which closes a gap: PHP from a PPA (such as
  ondrej/php) shows on the health agent as a regular update with no CVEs, because only the distro's
  `-security` pocket counts as security. cloudflared is the release each Cloudflare tunnel reports.
  See docs/architecture-map.md.
### Changed
- **Schedules run in your time zone, not UTC.** Every schedule (stack backups, retention at 02:30,
  test restores, integrity checks, Backblaze backups, OS update windows and one-off installs,
  automations, quiet hours, the nightly image scan) now runs at its clock time in Cerebro's time zone,
  default America/Chicago, set in **Settings → Time zone**. Daylight saving is handled: a skipped time
  runs an hour later, a repeated one runs once. Times in the web app and in alerts and run logs follow
  the same zone. Existing schedules keep the clock times you picked. See docs/time-zone.md.
### Fixed
- **No more hourly flood of "New socket proxy image" emails.** The hourly Cerebro plumbing check
  sent one email per host every hour (its 5-minute dedupe never covered an hourly check, and it
  reset on restart), so 9 hosts meant 9 emails an hour. It now sends ONE email listing every host
  with the new image, once per image, remembered across restarts. A later image sends one new notice.
- **Portainer connector side panel no longer slides straight back out.** The connector had no
  detail view, so clicking a stack or environment opened the panel and closed it on the error.
  Stacks now show status, environment, source, env variable names (values hidden) and the compose;
  environments show where they are and their stacks. Any connector whose detail fails to load now
  keeps the panel open with the reason.
- **Cerebro plumbing: rescue-agent picker says what each agent is.** The list is grouped into
  *Health agents* and *Fabric Waypoints* (with version and offline state), the matched one says which
  it is, and when a Waypoint and a health agent share a machine the health agent is picked automatically.
- **Cerebro plumbing: Check/Update missing on hosts with a `tcp://` endpoint.** `tcp://host:2375` without
  TLS certificates is a plain socket proxy, but it was treated as a direct TLS daemon, so only hosts
  using `http://` got the buttons. A host that really can't be updated now says why on its row.
### Changed
- **Docker Fleet: socket-proxy updates point to Cerebro plumbing.** A socket proxy with a new image no
  longer counts in "to pull" (it can't be pulled there); its row, stack and host show
  **proxy update · open Cerebro plumbing**, which jumps to the panel where it is checked and updated safely.
- **Docker Fleet: update one container at a time.** Containers with a newer image now show a labelled
  amber **Update** button on their row (it was an easy-to-miss icon), and the selection bar has
  **Pull updates (n)** for just the ticked containers, so you can test one before the fleet-wide button.
- **Stack Backups → Repositories: clearer buttons.** "Check" is now **Test connection** (opens the
  repository, updates the *connection* status) and "Check data" is **Verify data** (reads back part
  of the backups, updates the *data check* status), each with a tooltip. Testing the connection
  never changed the data check, which made a FAILED data check look like Check was failing.
### Added
- **Nextcloud: Log tab.** The connector reads the last 5000 lines of nextcloud.log over its SSH login
  (one more sudoers line) and groups warnings, errors and fatals by app and message, with counts,
  last 24 h, first/last seen and the newest occurrence's exception, file and request. New
  "Log errors (24h)" tile and threshold alert. No more SSHing in to see why Nextcloud says
  "errors in the log".
- **Nextcloud connector.** Watch and manage a Nextcloud server, baremetal or Docker: version and
  pending updates, PHP and database, free disk, memory, active users, apps with updates, plus users,
  groups and apps tabs. Create and edit users (quota, groups, password, admin), create and delete groups,
  enable or disable users and apps. With an optional locked-down SSH login (a sudoers rule for five
  exact `occ` commands) it also shows the admin page's security & setup warnings, toggles maintenance
  mode and runs background jobs. Its version feeds Posture: NVD CVEs (and so Act Now for exploited
  ones), Nextcloud and PHP end of life, update waiting, and setup errors. Threshold alerts for core
  update, app updates, setup errors/warnings and memory. See docs/connectors/nextcloud.md.
- **Cerebro plumbing: proxy rescue through the health agent.** When Cerebro can't reach a Docker
  host because neither its socket proxy nor the test proxy answers (after a failed guarded update,
  at boot after an interrupted one, or by hand with **Rescue** on the host row), it asks the Cerebro
  health agent on that machine to bring the proxy back through its local Docker socket: put back the
  previous proxy an update left aside, start it, or restart it. Fixed, signed command; acts only on a
  socket-proxy container; opt out per box with `CEREBRO_PROXY_RESCUE=off`. The agent is matched to
  the host by IP or hostname, or picked by hand. Rescues show in the host's history and alert.
  Needs **agent 0.11.0** (agents update themselves after the redeploy).
- **Cerebro plumbing: guarded updates for the Docker socket proxies.** Docker Fleet has a new
  **Cerebro plumbing** panel listing the socket proxy Cerebro reaches each host through (and
  Cerebro's own stack), apart from ordinary containers. **Check** pulls the new proxy image, runs it
  as a temporary test proxy on port 23750 and probes every call Cerebro needs (reads, events,
  container actions, shell, remove), then puts everything back: verdict **Safe**, **Needs review**
  (permissions widened, a flag the new image no longer reads, a major version bump) or **Blocked**
  (a call that works today fails, or it won't start). **Update** does the same, then swaps the real
  proxy *through the test proxy* and rolls back automatically if the real one fails its checks, so a
  bad proxy image can no longer strand a host. A restart mid-update is recovered on boot. History per
  host; new alerts **Socket proxy update available** (hourly, policy "Notify", the default) and
  **Socket proxy update rolled back or failed**. Plain Recreate, Stop, Update outdated and Update
  stack now leave the proxy alone. The setup snippet adds an optional `io.cerebro.role:
  socket-proxy` label. Needs a database migration (0065). See `docs/cerebro-plumbing.md`.
### Fixed
- **Backup repositories no longer get stuck "locked".** A restic command that timed out was
  killed without removing its lock. After that, nightly retention, prune and integrity checks on
  that repository failed with "repository is locked" every night until someone ran
  `restic unlock`. Now a timed-out restic is cancelled cleanly and removes its own lock.
  Listing and browsing snapshots take no lock at all. Retention, integrity checks, backups and
  restores clear stale locks on their own and try again. Locks from a run that is still going are
  never touched: retention retries hourly, and an integrity check shows *Skipped* instead of
  *FAILED*. There's a new **Unlock** button per repository (and an MCP tool) as a manual fallback.
  Snapshot listings get 10 minutes instead of 2, and restic's cache now survives redeploys (new
  optional compose volume `cerebro_restic_cache`).
- **Stack backups that miss files are no longer shown as successful.** When restic saves a
  snapshot but can't read some files (permission denied, a socket, a database file changing
  mid-backup), the run is now **Incomplete** (amber) instead of green, on the Stacks, Activity and
  Coverage tabs and in backup sets. The run's log shows exactly which paths are missing (also as a
  tooltip). It raises a new **Backup incomplete** alert (on by default), a Posture finding and an
  Act Now item, all of which clear once the next run is clean. Needs a database migration (0064).
- **Stack backups no longer stop the socket proxy Cerebro talks through, or Cerebro itself.** A
  `stop`/`pause` backup of a stack holding the host's Docker socket proxy (e.g. `dockerproxy` in a
  `cerebro_client` stack) stopped it, which cut Cerebro off: the stack was left stopped and every
  later stack on that host failed with "connection refused". The proxy now stays running while the
  rest of its stack is quiesced, and a stack that runs Cerebro itself is captured without stopping
  (with a warning to add a dump hook). Docker Fleet's matching update guard now also recognises
  proxies named `dockerproxy` and ones spotted by their socket mount + published port.
- **Act Now Update: "Back up first" now always backs up.** A stack with no backup set up was
  skipped ("No backup is set up for this stack") and the update went ahead with no backup. It now
  gets a one-off backup first (a manual-only Stack Backups entry on the only target, or the one
  picked on the card), and a failed backup still stops the update. A run that can't be backed up
  completely (a container outside any compose stack, or no backup target) is refused up front.
- **OS updates: no install without the snapshot that was asked for.** A run set to take a Proxmox
  snapshot used to install without one when Cerebro couldn't find the guest at install time (for
  example while the Proxmox connector was unreachable). It now fails with the reason instead.

## [0.5.0] — 2026-11-30
### Added
- **App Replicator: restore a removed deployment.** Replicator → **Recently removed** lists
  deployments that can be put back, with **Restore** and **Forget**. Remove now saves the
  deployment's values, extras, mounts, ports and routes (and copies its secrets in the vault)
  before tearing down; if that save fails, nothing is removed. Restore deploys it again on the same
  host under the same project name, which reattaches its data volumes (Remove never deletes them),
  and re-adds Cloudflare tunnel routes. Deployments removed before this existed (last 90 days) are
  rebuilt from the stack's deploy history. Each entry shows whether its volumes are still on the
  host. MCP tools `list_removed_replicator_deployments` and `restore_replicator_deployment`.
  Migration `0063_replicator_removed_deployment`. See docs/app-replicator.md#restoring-a-removed-deployment.
- **Needs attention rows open where the issue is.** Every Dashboard attention and live-activity row
  now links to the connector, monitor, stack backups, posture, health, Fabric or secrets page that
  owns it, or, when there is no such page (e.g. a rejected API call), to the event in the Ship's Log.
  The Ship's Log opens a detail panel (`/timeline?event=<id>`) with the full text, structured fields
  and what the same source logged a few minutes either side. Rejected sign-ins and API calls now
  record IP, method, path and user agent.
- **Pick the screen size for a Fabric Web session.** Opening a Web (Remote Browser) route asks for
  a size (fit to my window, presets, or custom). The choice is remembered per user and reused on
  auto-reconnect.
- **Vault Rotate shows and edits a credential's username.** Rotating a web/ssh/rdp/vnc/git
  credential shows its stored username (plus RDP domain / git host) prefilled and editable without
  revealing the password, and SSH can switch between password and private key. A credential left
  with only a bare password can be repaired in place.
- **App Replicator: a 3-minute hold before a deployment is deleted.** Confirming Delete now
  schedules the teardown instead of running it. The row shows a live countdown with **Cancel
  deletion** and **Delete now**, and the app card shows a "pending deletion" chip. The hold is
  stored in the database, so a Cerebro restart during it neither loses nor skips it. Redeploy,
  edit and ingress are blocked while held. The assistant/MCP teardown tool uses the same hold, and
  a new `cancel_replicator_deletion` tool cancels it (migration 0062).
- **Import from Portainer** (App Replicator, step 1 of 3, docs/portainer-import.md). A new read-only
  **Portainer** connector lists your Portainer stacks. App Replicator → **Import from Portainer**
  reads a stack's compose from Portainer's editor, its env and Git settings, and drafts an app for
  review: `stack.env` becomes `.env`, relative bind mounts become the host paths the containers
  really use, data inside Portainer's own stack folder is flagged, and secret-looking env values
  go to the vault. **Register** adds it to the catalog; **Deploy a copy** opens the Deploy dialog
  with the stack's values filled in. Nothing in Portainer or on the host changes. MCP tool
  `list_portainer_stacks`. Migration `0061_replicator_imported_from`.
- **First deploys refuse a name another stack on the host already uses** (e.g. one Portainer
  deployed), since `compose up` under the same name would take over its containers.
- **Act Now says when no update fixes an image, and what you can do instead.** When nothing newer
  helps, the fix card says **No update fixes this yet** and explains why. It names the tags that
  are the very same image ("wiki:latest is the same image as wiki:2.5.312, wiki:2 and wiki:2.5"),
  any newer line that is only a pre-release, and who can fix each part. A short tag that only
  points at pre-releases (wiki:3) is no longer suggested.
- **Patch the base image.** When the distro has published fixes the maintainer hasn't rebuilt
  with, the card offers compose lines to build your own copy with the base packages upgraded on
  every deploy. Cerebro then tracks the local build as "<image> (patched base)" and shows only what
  is left.
- **Until a new release** snooze on fix cards: hidden until a newer image clears something.
  Migration `0060_act_now_until_release`.
- **Fix cards now check the newer image before you update.** For every vulnerable image with a
  known-exploited or critical CVE, Cerebro scans the candidates with Trivy and compares each with
  what runs. The candidates are the same tag rebuilt, the newest patch and minor release in the
  same line, and the next major.
  - The card says **Fix verified**, **Partial fix** or **No newer image fixes it**. It lists each
    candidate with what it clears, what it still has and anything new it brings, and recommends
    the lowest-risk one.
  - When the fix is a different tag, the card becomes "Move postgres:16.4-alpine to 16.16-alpine"
    with that change's risk.
  - The Update button is the recommended action only when the scanned rebuild helps and isn't high
    risk.
  - New alert **Image fix published** when an image that had no fix gets one.
  - **Check the new image** runs it on demand. See docs/act-now.md#verifying-a-fix.
- **Fix cards for vulnerable container images on Act Now.** Instead of "12 containers run an image
  with an actively exploited vulnerability", Act Now shows one card per image (for example
  `postgres:16-alpine` on 5 containers across 3 hosts). Each card shows:
  - Where each CVE lives (base system, the app's libraries, or the product itself) and the real
    package, installed and fixed versions. CISA's catalogue title is now a side note.
  - Whether a newer image is published for the tag, or already pulled but the container was never
    recreated.
  - A suggested fix with its risk: same-tag refresh, `latest` tags, database images.
  - Things to check.
  - An **Update** button that can back up each stack first, recreates the containers with Fleet's
    safe recreate, then rescans and reports what is left.
  - New MCP tool `get_image_fix`.

  Image scans now keep package detail for known-exploited CVEs of any severity, plus the base OS
  and the image's version/source labels. Older results are rescanned on the next scan run.
  Containers that show only `sha256:` are named from their image digest on Posture. See
  docs/act-now.md#fix-cards.
- **Act Now: one list of what to fix today.** A new sidebar page (and a Dashboard tile) gathers
  Patch-now and Critical OS updates, known-exploited and high-severity posture findings, and broken
  or missing backups into one worst-first list in four tiers: exploited & exposed, known exploited,
  backups broken, critical / high. Each row says why it's there and links to the page where you fix
  it; update and backup items can be snoozed and come back early if they get worse. Reads only what
  Cerebro already keeps (no new outside lookups). MCP tool `list_act_now`. Migration `0059`.
  See [docs/act-now.md](docs/act-now.md).
- **How much each OS update matters.** Health → Updates now gives every pending update a priority
  (Patch now, Critical, Important, Security, Regular), the CVEs it fixes with links to the Ubuntu /
  Debian / Red Hat / Microsoft advisory and NVD, CVSS, EPSS, and a **known exploited** flag from
  CISA KEV. Machines sort worst-first with a line saying why, a new **Known exploited** tile filters
  them, and the restart marker turns red when installed fixes for serious CVEs wait on a restart.
  CVEs come from dnf and Windows Update directly and, for apt, from OSV.dev (cached; follows the
  outside-in toggle). New alert `updates.known_exploited` and Posture finding after 2 days. MCP
  `list_os_updates` / `get_os_update_machine` include it. Needs agent 0.10.0 (agents update
  themselves). Migration `0058`.
- **Repair… on a machine's Updates card** (apt, agent 0.9+) — stops an apt/dpkg that has held the
  package lock for 10+ minutes, runs `dpkg --configure -a` and `apt-get -f install`, then checks
  again, with the output streamed live. The card says when apt looks stuck or an install was
  interrupted. Signed like installs, `fabric:manage`, audited.
- **Edit API tokens** (Settings → API Tokens) — rename a token or change its scopes without
  replacing it; the token keeps working and new scopes apply on its next request. Audited.
- **MCP / assistant: OS update tools** — `list_os_updates`, `get_os_update_machine` and
  `get_os_update_run` (read-only, `fabric:read`) show update status, packages, runs and a run's
  output and failure message (e.g. why a Proxmox snapshot failed).
- **OS updates** (Health → Updates) — the Cerebro agent finds pending updates with the machine's own
  package manager (apt, dnf/yum, zypper, pacman, apk, Windows Update, macOS Software Update), marks
  security updates and tells you when a restart is needed. Install them on one or many machines
  (security only or everything, restart never / if needed / always, now or later) with the output
  streamed live. Proxmox VMs and containers can get a snapshot first. **Schedules** patch machines
  on their own in a maintenance window, in rings (a few machines first, the rest later, held back if
  an earlier ring fails); laptops that are asleep are caught up before the window closes. Commands are
  signed with the update-signing key, and a machine can opt out with `CEREBRO_OS_UPDATES=report|off`.
  New alerts for failed runs and security updates waiting over a week, and two new Posture findings.
  See `docs/os-updates.md`.
- Cerebro agent **0.7.0** — adds OS update checks and installs. Existing agents update themselves on
  their next connect.
- **Health** page (`/health`) — CPU, memory, every filesystem, disk I/O, network and uptime for each
  machine running the Cerebro agent (Linux, macOS, Windows), worst first, with a 0–100 health score,
  24 h sparklines and online/offline time. Each machine has a detail page with charts (1 h / 24 h / 7 d /
  30 d), filesystems, hardware facts and a "Refresh now" button. Reports every 30 s by default; a box
  that loses its connection keeps up to ~1 h of samples and sends them when it reconnects. History is
  kept raw for 2 days, as 5-minute averages for 14 days and hourly for ~13 months.
- **Health alerts** — disk filling up (85% / 95%), memory above 90% / 97% for 15 minutes, CPU above
  95% for 15 minutes, plus an optional "cleared" alert. Limits and the reporting interval are set from
  the Health page.
- **Servers vs workstations** — each machine is a server (alerts when offline) or a workstation
  (laptops/desktops: going offline is normal and only counted as offline time). Detected automatically
  (battery, macOS, desktop Windows ⇒ workstation; VMs ⇒ server) and changeable per machine. The Fabric
  "agent offline / back online" alerts now skip workstations.
- Cerebro agent **0.6.0** — adds health reporting. Existing agents update themselves on their next connect.
- **Live progress while Cerebro checks** — the Posture page and the Architecture Map show a radar
  with a blip per step and the step list while a check runs: each connector (with what it returned or
  its error), then the outside-in, CVE, certificate and image-scan steps, with a percentage and how
  long the last check took. *Check now* shows a compact version above the page.
- **Posture page** — a sidebar page just for security findings. Summary tiles (open High / Medium /
  Low, new since your last visit, fixed this week, snoozed or accepted), a filter bar (search,
  severity, category, host, source, status, group by) kept in the URL, built-in and saved views, and a
  list with the selected finding beside it. Each affected item is one line with its own **Snooze**,
  **Accept risk** (with a note) and **Reopen**. Cerebro now remembers when each finding and item was
  first seen and when it was fixed, and shows a history per finding. *Exposed to the internet* and
  *Unknown addresses* have their own tabs. The map's Posture findings tile opens the page.
- **Stack backup sets** — group stack backups under one repository, schedule and set of settings
  (for example everything on a Raspberry Pi). A set can be tied to one host and auto-include every
  stack found there (hourly, or "Scan host"). Each stack can keep any setting for itself; bind paths
  and dump hooks stay per stack. "Back up all" queues every member. Deleting a set or removing a stack
  never stops its backups unless you choose that.
- **Backup coverage** on the Stack Backups page — every compose stack on every Docker host with its
  status (protected, no backup yet, overdue, failing, no backup, ignored, not on host), the host's CPU
  architecture, and bind paths a stack uses that its backup does not capture. Stacks can be marked as
  not needing a backup. New alert **"New stack with no backup"** fires once for a stack that appears and
  still has no backup an hour later (stacks already there when Cerebro first looks don't alert).
- **Stack restores bring back the exact image version** — backups now record each image's registry
  digest and CPU platform, and a full restore runs the backed-up version (`image@sha256:…`) instead of
  whatever the tag points at today. "Image versions → current tag" keeps the old behaviour.
- **CPU checks before a restore** — the restore plan shows the source and destination CPU (e.g.
  `linux/arm64` → `linux/amd64`) and, per image, whether the registry has a build for the destination,
  whether it was built locally and must be rebuilt, or whether only the tag can be used.
- **Undo for stack restores** — a restore that overwrites existing volumes or folders now asks you to
  type the stack name, then saves a safety copy of exactly what it will overwrite before writing.
  **Undo** in the Restores list puts it back. Safety copies are kept 30 days.
- **Restore a whole host** — Stack Backups → "Restore a whole host" restores every backed-up stack from one
  Docker host onto another (or the same one after a rebuild). It checks every stack against the
  destination first, restores them one at a time with their folders, starts them, and carries on if one
  fails. Overwriting existing data needs the host name typed once; each stack can still be undone.
- **Scheduled test restores** — a daily or weekly rotation brings the latest backup of the stacks tested
  longest ago up in a throwaway copy, on their own host or a spare one, and records pass/fail per stack.
  New alert **"Test restore failed"**.
- **Backup repository data checks** — each repository reads back part of its stored data monthly (or
  weekly) with `restic check` and alerts (**"Backup repository check failed"**) if anything is damaged.
  "Check data" runs one now.
- **Exposure paths** — the Architecture Map's "Exposed to the internet" row now lists every
  way in (WAN port forwards, Cloudflare tunnels) and each path to a machine, hop by hop, with
  the posture findings on each hop. Paths where several kinds of problem stack up get their own
  finding. NPM hosts whose access list allows only private ranges count as LAN-only; names with
  no public DNS record (checked over DNS-over-HTTPS, resolver configurable) are flagged as
  reachable if someone knows the name; and any name can be marked "Treat as internal".
- **Have I Been Pwned check (free)** — posture findings flag any website on your domains
  that HIBP lists as breached. The public breach catalogue is downloaded once a day and
  matched inside Cerebro; no API key, and nothing about your domains is sent.
- **Certificate Transparency check** — posture findings now read crt.sh once a day for your
  domains and flag certificates issued in the last 14 days for names nothing in Cerebro
  serves (or from a CA the domain hasn't used), plus hostnames that still have a valid public
  certificate but no longer point at anything Cerebro knows. Part of the outside-in checks.
- **Known CVEs for your infrastructure versions** — posture findings now look up the
  Proxmox VE, Nginx Proxy Manager, UniFi Network, UniFi OS and UniFi switch firmware
  versions you run in NVD (once a day, in the background) and raise a finding with each
  matching CVE, its score and the fixed version; High when critical or on CISA's Known
  Exploited list. Part of the outside-in checks. See `docs/architecture-map.md#posture-findings`.
- **CVE scan of running container images** — the Architecture Map's posture findings now
  include a nightly Trivy scan of every image a running container uses, by registry digest
  (nothing runs on the Docker hosts). Images with a CVE on CISA's Known Exploited list are
  High; fixable critical CVEs are Medium (High if internet-facing); fixable high CVEs are
  Low. *Scan now* and an on/off switch sit in the Posture findings row. Trivy is bundled in
  the image (pinned, checksum-verified). See `docs/architecture-map.md#posture-findings`.
- **App Replicator apps from a pasted compose** — register an app by pasting a compose
  file that runs prebuilt images instead of pointing at a Git repo. Variables and ports
  are read from it as usual, each deployment runs it as its own compose stack, and a
  redeploy pulls the latest image. The compose can be edited from the app card. Docker
  hosts only. See `docs/app-replicator.md`.
- **App Replicator suggests starters for repos it can't run as-is** — when a repo
  has no root compose file or Dockerfile and isn't a recognized layout, the register
  dialog now lists the sample/nested compose files and Dockerfiles it found (e.g.
  `docker/Dockerfile`, `docker-compose.example.yml`) to pick from instead of failing.
  A picked Dockerfile, or one typed as the compose path, is built via a generated
  compose. See `docs/app-replicator.md`.
- **App Replicator deploys repos whose compose file is `compose.yaml`** — an app
  registered without a compose path used to deploy against `docker-compose.yml` even
  when the repo's file is `compose.yaml`/`compose.yml`, failing with "no such file".
  Registration now stores the file it actually read, and a deploy of an existing app
  finds the right one and remembers it. A compose that bind-mounts the source tree
  (a dev setup) is flagged, with the repo's Dockerfile offered instead.
- **Outside-in posture checks** — the Architecture Map's posture findings now also use free
  public data: Shodan InternetDB for the WAN address (ports open with no port forward behind
  them, CVEs matched to public software, end-of-life software), CISA's Known Exploited
  Vulnerabilities list, and endoflife.date for container releases past or near end of life.
  Cached, on by default, with a switch in the Posture findings row. See
  `docs/architecture-map.md#posture-findings`.
- **Security posture findings on the Architecture Map** — a Posture findings tile in
  Needs attention opens a ranked list (High / Medium / Low; Exposure, Encryption, Backups,
  Patching, Hygiene) built from connector data: proxy hosts on plain HTTP, port forwards
  that bypass the proxy, guests with no or stale backups, expiring / expired certificates,
  firmware and image updates, unknown addresses in rules, VMs without the guest agent.
  Tiles get a worst-severity badge, a Posture view tints the map, and open rows start with
  their findings. Findings can be snoozed for 7 or 30 days (they return early if new items
  appear). See `docs/architecture-map.md#posture-findings`.
- **Architecture Map** (`/map`) — everything the connectors see, joined into one model.
  The page is a scrolling overview of tiles in four lanes (Edge, Networks, Compute, Apps)
  under a "needs attention" strip (down, warnings, exposed to the internet, unknown
  addresses). Clicking a tile opens a full-width row right under it with what reaches it
  (port forwards, public hostnames, firewall rules) and what's inside it; clicking inside
  drills deeper in the same row (VLAN → machine → stack → container) with a breadcrumb.
  "Show as map" draws one item and its connections left to right at a readable size.
  Searchable by name/IP/MAC; machines seen by several connectors are merged by MAC, then
  LAN IP, then a unique hostname. Read-only; `GET /api/topology`. Proxmox guests now also
  report their NIC MAC and VLAN tag. See `docs/architecture-map.md`.
- **Blocked devices on the Architecture Map** — a Blocked devices tile in Needs attention lists
  every client blocked on the UniFi gateway, with Unblock (confirms first, needs
  `connectors:action`). It refreshes right after you block something from the map.
- **Device types for network clients** — the Architecture Map shows what a client is
  ("Smart TV (Hisense)", "Coffee maker (Fellow)") from UniFi's fingerprint table when the
  console serves it, otherwise a labelled guess from its name and maker, and you can set
  it yourself (Change / Set type), which wins. Shown on the device row, its tile, New
  devices cards and new-device alerts. Migration 0050 adds `deviceType` / `typeOverride`
  to `NetworkDevice`.
- **New-device alerts and Block from the map** — Cerebro now remembers every client MAC
  the UniFi connector sees and raises a "New device on the network" alert (email by
  default) when one it has never seen joins; the first scan records what's already there
  without alerting, and private (randomized) MACs only alert if you turn that on. The
  Architecture Map's Needs attention strip gets a New devices tile listing them with
  Mark as known and Block; any UniFi client's row also gets Block. Block confirms first,
  needs `connectors:action`, and uses the UniFi connector's existing Block client action.
  New table `NetworkDevice` (migration 0049). See `docs/architecture-map.md`.
- **More detail on UniFi clients** — client records (and so the Architecture Map's
  details) now include hostname, network/VLAN, fixed IP, link rate, Wi-Fi experience,
  data downloaded/uploaded, first and last seen, and guest. When UniFi doesn't name a
  client's maker, Cerebro looks the MAC up in the IEEE OUI registry (downloaded once,
  cached at `OUI_CACHE_PATH`, default `/data/oui/oui.csv`); private (randomized) MACs
  are labelled as such. On the map, a machine's switch port / access point now shows
  as "Connected via" instead of under "Reached from", and plain clients' subtitles show
  their maker instead of repeating "Host".
- **UniFi firewall rules (read-only)** — new Firewall rules, Firewall groups and
  Firewall zones tabs on the UniFi connector. Pulls whatever the console has: classic
  rules (Internet/LAN/Guest In/Out/Local, IPv4 + IPv6), zone-based policies (custom and
  built-in), and traffic rules, with source/destination resolved to network, group,
  client and zone names. New `unifiFirewallRules` metric (custom, enabled rules).
- **UniFi Network connector** (built for the UDM SE) — reads the console's local
  Network API with an API key or a local admin login: WAN links, ISP, live throughput,
  latency and speed tests; gateway CPU, memory, temperatures and storage; every AP and
  switch with state, firmware, radios, and per-port speed, PoE draw and what's plugged
  in; connected and blocked clients; networks, Wi-Fi, port forwards, alarms and events.
  Actions: restart, locate, firmware upgrade, PoE power-cycle, speed test, client
  reconnect/block/unblock, Wi-Fi and port-forward toggles, archive alarms. New threshold
  alerts for offline devices, WAN down, latency, gateway CPU/memory/temperature, storage,
  alarms and firmware updates. The Cerebro host must be able to reach the console on
  TCP 443. See `docs/connectors/unifi.md`.
- **App Replicator deploys repos without a docker-compose.yml** — a repo with only a
  Dockerfile, or a recognizable WordPress, Node, PHP or static-site layout, gets a
  generated compose (shown at register time) and now deploys to Docker hosts. A
  WordPress checkout (e.g. github.com/WordPress/WordPress) runs on the official
  wordpress image with a MariaDB service. A branch that doesn't exist (the `main`
  default on a `master` repo) falls back to the repo's default branch instead of
  failing. See `docs/app-replicator.md`.
- **Password sign-in IP policy** (Settings → Authentication) — restrict email +
  password sign-in to listed IPs/CIDR ranges (e.g. your LAN or VPN) or turn it off and
  use SSO only. Blocked clients get a 403 before any password check and the login page
  hides the form. Saving a policy that would lock you out is refused unless you have a
  working SSO identity. Break-glass from the Docker host:
  `docker compose exec app cerebro-admin local-login allow-all`. See
  `docs/local-login-policy.md`.

### Changed
- **App Replicator asks before updating a deployment.** The per-deployment Redeploy button opens a
  Confirm / Cancel dialog naming the deployment, app, host and commit change, so a stray click
  can't restart an app.
- **System restore names the SSO redirect URI to update** when the restored server's `APP_URL`
  differs from the backup's (SSO callback URLs are built from it, and it isn't in the backup).
  Docs list what a system backup does not include.
- **Cerebro's own database now builds from `docker/db/Dockerfile`**: `postgres:16-alpine` with
  `apk upgrade`, so Alpine security fixes land without waiting for the Postgres image to be
  rebuilt. Still Postgres 16 and the same data volume. Redeploy with `docker compose up -d --build`.
- **Users, Logs and About moved under Settings** to declutter the sidebar. They now live at
  `/settings/users`, `/settings/logs` and `/settings/about` (Settings page, "Users & system" group);
  the old `/users`, `/logs` and `/about` links redirect. Each keeps its own permission, and Settings is
  now visible to every signed-in user so About is always reachable (the cards shown follow permissions).
- **Fabric session header names the endpoint** — a session tab now leads with the
  endpoint's label (a Waypoint route's label, or its host when it has none), then the
  address, with the Waypoint shown as a separate "via pi-gateway01" chip instead of
  reading like the destination. The browser tab is titled after the endpoint too
  ("web-server-01 · SSH — Cerebro") instead of just "Cerebro".
- **Fabric Waypoint routes are easier to scan** — routes are grouped by type
  (SSH → RDP → VNC → Web) and sorted by name within each group using a natural sort
  (`docker02` before `docker10`). Routes render as compact tiles in a grid that fits
  as many columns as the card width allows, and both the whole Routes panel and each
  type group can be collapsed (remembered per browser). Searching narrows a Waypoint
  to just the matching routes ("5 of 19"). The Manage routes dialog uses the same order.
- **Backblaze retention shows live progress** — "Apply retention now" (and the prune
  after each backup) now streams restic's steps into the progress banner: how many
  snapshots are kept/removed, each prune phase, and a percentage for the long
  repack/delete steps, instead of one static "Pruning…" line.
- **No more "repository is locked" noise during a prune** — while a Backblaze backup
  or retention prune is running, the connector's health check and overview skip
  restic (serving the last-known snapshot picture) instead of logging a lock warning
  every minute and raising a false "Connector unreachable" alert.
- **Repo size updates after a prune or backup** — the Backblaze repo-size tile (cached
  for 6h) is now refreshed as soon as a backup or retention prune finishes, instead of
  showing the pre-prune size until the cache expires.

### Fixed
- **App Replicator no longer takes an app down when a bind-mount folder is missing.** A missing
  host path (e.g. a NAS share that didn't mount after a reboot) only failed at container create,
  after Compose had already stopped the running container. Deploy, redeploy and Edit & redeploy now
  check every bind path over SSH first and refuse with a message naming it, changing nothing.
- **Rotating a Fabric credential no longer breaks it.** Rotate used to replace a typed credential
  with the bare new password, dropping its username, so the next Remote Browser launch failed with
  a 500. Rotate now merges the new password (or key / token) into the stored credential, and
  Fabric explains a malformed credential with a clear 400 naming the vault key.
- **A finished OS update run no longer shows "Installing"** until the next check. The agent's last
  two reports arrive milliseconds apart and could be handled out of order; each agent's update
  messages are now handled in order.
- **Backup passphrase hint said 8 characters**; the server requires 16. The hint and check now match.
- **A stuck apt no longer blocks OS updates silently.** When another apt or dpkg process holds the
  package lock, the run's output now names it (PID, command, how long it has run). If it has been
  running for 30+ minutes the install fails at once and says so, instead of waiting 10 minutes and
  failing with "apt-get exited with code 100". On timeout the agent now stops apt's whole process
  tree, so no dpkg is left holding the lock, and failed runs no longer show an "installed" count.
  Needs agent 0.9.0 (agents update themselves).
- **OS updates on a Raspberry Pi 5 no longer ask for a restart forever.** The newer-kernel check
  compared the Pi 5 kernel (`+rpt-rpi-2712`) with the Pi 4 build of the same version (`+rpt-rpi-v8`)
  that's installed beside it; it now compares only higher versions of the running build.
- **Updates that "All updates" can't install are now shown as held back**, not as pending. apt holds
  back upgrades that need packages added or removed; they were counted as pending, so they never
  went away after an install. They're now counted apart as optional (a machine with only held-back packages shows Up to date), and **Include held-back
  (full upgrade)** in the Install dialog installs them (`apt-get dist-upgrade`), listing anything it
  would remove first. Needs agent 0.8.0 (agents update themselves). Migration `0057`.
- **A machine running both a Waypoint and the Cerebro agent showed twice on Health** (and alerted
  twice, and was offered twice for OS updates). When both run on the same machine (same hostname and a
  shared physical MAC), the Waypoint now defers to the agent: it stops sampling, drops off Health,
  alerts and Updates, and the agent's row shows "Also running: <Waypoint>". A Waypoint on its own
  reports as before. See `docs/health-monitoring.md`.
- **Docker Fleet updates leaving containers offline** — Update / Update stack / Update outdated only
  waited 20 s for the old container to stop. A container slower to stop still held its ports, the new one
  failed ("port is already allocated"), and the rollback restarted the old one while it was still
  stopping — so it ended up stopped, and `restart: unless-stopped` never brought it back. Recreate now
  waits for the container's own stop grace period, checks the new container stays up, and otherwise
  restores the old one and confirms it's running. It also stops copying the old image's defaults
  (entrypoint, PATH/version env, workdir…) onto the new image, re-attaches containers that share the
  updated container's network (VPN setups), runs one update at a time per host, and the Fleet page now
  reports each update's real result instead of "ok" as soon as the jobs start. Updating the socket proxy or
  Cerebro itself from Cerebro is refused with a note to do it on the host. Stop/restart actions get
  a longer timeout for slow-stopping containers.
- **Scheduled stack backups sharing a repository were skipped** — when two stacks were due in the
  same minute on the same repository, only the first ran and the rest waited until their next slot
  (the next day for a daily backup). They now queue and run one after another.
- **"Addresses match no known machine" finding didn't say why** — each address now lists the
  firewall rules and DNS records that still name it, and says when it sits outside every UniFi
  network. Rules whose other side is "any" (which draw no line on the map) are included.
- **Architecture Map showing deleted firewall rules (and other removed items)** — the map's
  background rebuild reused each connector's last-fetched list indefinitely, and a Refresh
  click that landed during a background rebuild got that rebuild's cached result. Background
  rebuilds now re-read any list older than 5 minutes, and Refresh always reads live.
- **Certificate log check failing with "Couldn't reach crt.sh"** — crt.sh's JSON endpoint often
  answers 502 when busy, and 404 for a domain with no certificates. A 404 now means "none", a
  502 is retried once, and Cert Spotter answers when crt.sh is still down.
- **Outside-in warnings lingering after a restart** — a certificate-log, NVD or Have I Been Pwned
  lookup that failed used to wait out its retry delay even across a restart. Now a restart, or
  the map's Refresh button, tries failed lookups again straight away.
- **Device types: Raspberry Pi shown as "Virtual Machine"** — UniFi's fingerprint labels some
  container hosts as VMs; when the MAC belongs to a hardware maker rather than a hypervisor,
  the maker now wins and UniFi's answer is kept as a note.
- **Architecture Map: access points and switches showed 0 connected** when every client on them
  was a phone or IoT device: the count and the open row skipped clients hidden by the
  "Phones & IoT clients" toggle. They now always count and list everything connected.
- **Backblaze retention never pruned old snapshots** — `restic forget --keep-within`
  ran per host+paths group and always kept each group's newest snapshot. Cerebro's
  snapshots were recorded under the container id as hostname (new on every rebuild),
  and the retired Proxmox-side job's snapshots formed their own group, so nothing ever
  aged out. Retention now treats the whole repo as one group, and backups record a
  fixed `cerebro` hostname. The first prune after upgrading removes every snapshot
  older than the configured window, including the old Proxmox-side ones.

### Security
- **Every value in remote SSH commands is shell-escaped.** Docker stack deploys, git-stack sync,
  image builds, the ECS builder and stack backup/restore now pass every interpolated value through
  `shellQuote` instead of relying on earlier character checks (CodeQL #24).

## [0.4.1] — 2026-09-22
### Security — Fabric re-review hardening
- **Remote Browser session cap** — the number of concurrent Remote Browser
  containers is now capped globally and per user (`REMOTE_BROWSER_MAX_SESSIONS`,
  `REMOTE_BROWSER_MAX_PER_USER`), so a launch loop can't exhaust host memory.
- **Remote Browser egress scoping** — the per-session SOCKS bridge now restricts the
  browser to the route's own host broker-side (not just via the agent allow-list), so
  a single `web` route can't be driven across the whole Waypoint egress range. Set
  `REMOTE_BROWSER_SOCKS_OPEN=1` to fall back to agent-only gating.
- **Per-route "ignore TLS certificate errors"** — this is now a property of each
  Remote Browser route instead of a global toggle, so accepting a self-signed cert
  for one internal host no longer weakens TLS validation for every other session.
  (New per-route option on the route form; the global setting is removed.)
- **Signed agent uninstall** — with update signing enabled, an agent now verifies an
  ed25519 signature (bound to its own credential, time-limited) before uninstalling,
  and a signing-enabled agent refuses to self-uninstall on a bare `410 Gone` — so a
  broker that can talk TLS but lacks the signing key can't trigger a fleet-wide
  self-destruct. Requires the **v0.5.3** agent; unsigned fleets are unaffected.
- **Also fixed this cycle** (earlier in the re-review): a connector-create path that
  could reference an unauthorized vault secret; unauthenticated VNC on the Remote
  Browser container (now per-session password-gated); missing tombstone checks on a
  few connect paths; a git-ref option-injection guard; an atomic OAuth refresh-token
  rotation; SSRF-guard coverage for IPv4-mapped IPv6 and the ping probe; and a
  fail-closed `SESSION_SECRET` check.

## [0.4.0] — 2026-09-22
### Added — Fabric Waypoints (network-gateway mode)
- **Waypoints** — a second Cerebro Agent mode that turns one box into a network
  proxy / bastion: install a Waypoint on a segment you otherwise can't reach (a DMZ,
  a client LAN, an OT/VLAN island behind NAT) and reach **any** host on it —
  RDP / SSH / VNC / Remote Browser — with zero inbound firewall rules. Curated
  **routes** plus **ad-hoc** connections and **egress CIDR** allow-lists, pushed to
  the agent via `hello-ack` / `set-allow`. Endpoint and Waypoint agents coexist per
  box via per-mode service identity (`cerebro-agent` vs `cerebro-waypoint`).
  See `docs/fabric-waypoints.md`.
- **Remote Browser** (was "Web Jump") — a `web` route opens an ephemeral, single-
  session Chromium + VNC container whose traffic is SOCKS5-proxied through the tunnel
  and streamed back over noVNC. The image **auto-builds on first use** and
  **auto-rebuilds** when its build context changes (fingerprinted as an image label —
  no manual `docker build` or `docker rmi`); its Docker network and callback host are
  **auto-detected**, with an in-UI **Remote Browser settings** card to override
  network / callback host / image / geometry.
- **Ignore-TLS-certificate toggle** for Remote Browser jumps — reach self-signed
  internal sites (e.g. a Proxmox host) without the "not secure" wall, as an explicit
  per-deployment setting.
- **Per-session approval gate (four-eyes)** — a connect request through an agent with
  `requireApproval` is held (credentials live only in memory) until a `fabric:approve`
  user approves it. New `fabric:approve` permission, an Approvals panel + badge, and a
  "waiting for approval" state on every connect path.
- **Routes UI revamp** — Waypoints get their own section; routes render as full,
  launchable rows (host · connector · target) instead of ambiguous type chips.
- The Fabric inventory now shows each agent's **version** on its card.

### Added — Reliable agent/Waypoint delete + uninstall
- **Delete now always cleans up the install**, even for an offline box. Deleting an
  agent writes a tombstone (`status='deleting'`); when the box next checks in it is
  told to **uninstall**, confirms with an `uninstall-ack`, and the record is purged.
  Revoked-credential boxes self-clean on a `410 Gone`.
- **"Removal pending" UI** — a box mid-removal shows with **Retry**, **Force-remove**,
  and a copy-paste **mode-aware manual uninstall** command (endpoint vs Waypoint).
- **Hardened installer/uninstaller** — atomic download (temp + `mv`, fixing a
  `curl: (23)` failure when overwriting a running binary), a `curl` precondition, a
  post-install connect check that rides out transient 502/503/504s (Linux **and**
  Windows), and a verifying, mode-aware uninstall script.

### Added — Signed agent auto-updates (H3)
- Agent auto-update is now **verified against a pinned ed25519 public key** and is
  **fail-closed**: an agent refuses any update it can't verify. The public key rides
  in `hello-ack` and is pinned at enrollment (TOFU); Cerebro signs `sha256(binary)`
  and serves a detached signature. **Vault mode** (private key sealed in the vault,
  included in system backups) with an **offline-ready** upgrade (import only the
  public key; sign binaries off-server). New **Update signing** UI to generate /
  rotate / import a key. Requires the **v0.5.2** agent; older agents keep the legacy
  path until they pin a key. See `docs/fabric-agent-signing.md`.

### Security
- **Login throttle** — Redis-backed per-IP and per-account lockout on the password
  and TOTP login paths (fails open if Redis is unavailable).
- **Security-response headers** — native middleware adds CSP, `X-Frame-Options: DENY`,
  HSTS, and `X-Content-Type-Options: nosniff` (env-overridable). Startup now fails
  fast on a missing `SESSION_SECRET`, and warns on a low-entropy encryption key.
- **SSRF guards** — outbound HTTP/TCP probes and the stream proxy resolve and reject
  loopback, link-local, and cloud-metadata addresses (RFC1918 still allowed).
- **git-protocol safety** — repo operations block dangerous transports
  (`ext::`, `fd::`, `file:`, leading-dash args) and pin `GIT_ALLOW_PROTOCOL`.
- **Secret-reference authorization** — `{$secretRef}` resolution is gated
  (`secrets:read`) with a deny-list for protected keys (OAuth / IdP / other
  connectors' credentials); refusals are logged once, not on every poll.
- **Least-privilege + hardening** — VNC saved-credential use requires `fabric:manage`;
  a last-admin guard prevents locking yourself out; the backup restore uses a
  `0700` temp dir with a path-traversal guard and a 16-char passphrase floor; OAuth
  refresh-token reuse is detected and revokes the chain.

## [0.3.0] — 2026-09-20
### Added — Fabric (agent-brokered remote access)
- **Reach Linux/Windows/macOS boxes with no inbound firewall rule.** A tiny **Cerebro Agent** dials
  *out* over TLS and holds one connection open; Cerebro brokers **SSH, RDP, and VNC** (macOS Screen
  Sharing) back down it — in the browser, opened in a new tab by default. Model: Cloudflare Tunnel +
  Teleport-lite, self-hosted. New top-level **Fabric** screen (`fabric:read|connect|manage`).
- **In-browser sessions** — SSH (xterm.js), RDP (guacd sidecar), VNC (noVNC), with **RDP session
  recording** + playback, and SSH **host-key pinning** (TOFU).
- **Vault-injected credentials** for SSH/RDP/VNC — pick this machine's saved credential, a reusable
  vault credential, or enter one (with an explicit *this machine vs reusable* save scope). Create
  SSH/RDP/VNC credentials in the vault directly; they file under a **Fabric** category with
  machine-named labels.
- **SFTP file browser** — browse and transfer files to/from a host over the same SSH tunnel.
- **Native `cerebro` CLI** — `ls` / `access` (local port forward), plus **bring-your-own SSH
  client**: `cerebro proxy` (SSH `ProxyCommand`) and `cerebro ssh` (launches your own `ssh`/`scp`/
  `sftp` with your keys). Driven by an API token with `fabric:read` + `fabric:connect`.
- **SSH certificate authority** — Cerebro signs short-lived **user certs** (no per-box keys) and
  **host certs** (no TOFU prompts). Host trust via a manual per-box snippet **or** agent-automated
  install (validated with `sshd -t`, reverted on failure), with an **auto-trust new agents** toggle
  and a green trust indicator per machine.
- **Agent lifecycle** — cross-platform installer (systemd / launchd / Windows service), self-update,
  self-uninstall on delete, periodic local-port re-probe, reports its local IP, and adopts the
  broker's heartbeat cadence. Offline detection + alert.
- **Inventory UX** — machines grouped by OS with search, status filter, a Cards/List density toggle,
  the local IP, and **editable tags + notes** per machine. Operator-tunable cadences
  (`FABRIC_HEARTBEAT_MS`, `FABRIC_POLL_MS`, CA TTLs). See `docs/fabric-remote-access.md`.

### Added — Vault reveal for SSO users
- **Reveal a vault secret as an SSO/OIDC user** — the step-up re-auth now supports single sign-on
  accounts (which have no local password or TOTP): reveal re-authenticates through the identity
  provider (a short-lived, audited step-up) instead of being blocked.

### Added — Automations engine (rules)
- **Automation rules** — *when* something happens, *if* a condition holds, *do* one or more
  actions, across connectors. Triggers off the timeline event stream (any alert, audit event, job
  outcome, or warn/error log) or a **schedule** (cron); conditions (time window, minimum severity)
  refine it; actions **notify**, **run a connector action** (start/stop/restart…), or **run a
  connector operation** (deploy a stack, run a backup…). Per-rule cooldown + a loop guard keep it
  safe, every run is recorded and audited, and a **test** endpoint fires a rule on demand. New
  `automations:read` / `automations:write` permissions (admin only, never a token scope). API at
  `/api/automations`; a rule-builder UI comes next.

### Added — Shared vault credentials + connector references
- **Create secrets directly in the vault** (Settings → Secrets Vault → *New secret*) — a shared
  credential (e.g. an SSH password) with a key, label, and category.
- **Reference a vault secret from a connector.** Each secret field on a connector's setup form now
  offers *Enter value* or *Use vault secret* — pick a shared secret instead of pasting the value.
  One credential can back many connectors (e.g. the same SSH password across several Docker hosts):
  rotate it once in the vault and every connector using it picks up the change. The connector
  stores only a reference, not a copy.

### Added — Docker connector (monitor + manage)
- **Docker connector** (v0.2.0) — monitor and manage a Docker host, toward a Portainer
  replacement. Lists **stacks** (grouped by Compose project), **containers** (state + health),
  **images**, **volumes**, **networks**, and the **host**; drill from a stack into its
  containers.
- **Overview tiles**: containers running / stopped / **unhealthy**, image count, disk used
  (`/system/df`), host RAM / CPU (`/info`). A container's CPU/memory sample shows on its detail
  page (fetched on demand, never polled).
- **Manage**: start / stop / restart / pause / unpause / **kill** and remove containers; remove
  images, volumes, and networks; **pull an image** (streamed progress via a background job); and
  **prune** dangling images, stopped containers, unused volumes, and networks (each behind an
  explicit confirm). All actions are audited and appear in the timeline.
- **Live + logs + shell**: container rows update live from the Docker event stream (no polling
  lag); a **Logs** view tails a container's output; and a **Shell** opens an interactive
  `exec` terminal (bash/sh) right in the browser. Opening a shell or log stream is audited.
- **Health alerts**: a new **Docker** alert category on the threshold monitor — alert when
  unhealthy containers, stopped containers, or Docker disk usage cross a per-connector limit.
  (Host-unreachable is already covered by the baseline connection monitor.)
- **Compose stacks**: deploy and manage Compose stacks from Cerebro. Cerebro is the versioned
  store for each stack's compose file and runs the host's own `docker compose` over **SSH** —
  no agent, full Compose fidelity. **Deploy** (create/update), **Edit & redeploy**, **Redeploy**,
  and **Stop (compose down)** operations on the Stacks tab; managed stacks show even when stopped.
  SSH host/user/**password or key** (secret in the vault) are optional connector settings — leave
  them blank to keep a connector monitor/manage-only.
- **Stack lifecycle for *any* stack**: **Start / Stop / Restart** a whole stack — including ones
  created outside Cerebro — by acting on its containers via the Engine API (matched by the
  Compose project label; no compose file or SSH needed). Compose editing still applies only to
  stacks Cerebro stores; deploying an existing stack's compose here "adopts" it for full management.
- **Deploy history + rollback**: each successful stack deploy is snapshotted (compose + env, last
  10 kept), and a **Roll back to previous** action redeploys the version that ran before the last
  change. Managed stacks show a version count.
- **Interactive shell resize**: the in-browser `exec` terminal now resizes with the window
  (wired to `POST /exec/{id}/resize`), so `vim`/`htop`/wide output render correctly instead of
  being stuck at 80×24.
- **Richer container detail**: the container drawer now shows the command, created time, a scrubbed
  **Environment** section (secret-looking values masked), and **published ports as clickable links**
  to the host (when one can be derived from the SSH/endpoint host).
- **Restart-loop alert**: a new Docker alert fires when the number of containers stuck restarting
  (a crash loop) crosses a per-connector threshold.
- **Image-update detection**: Cerebro checks each running container's image against its registry
  (Docker Hub, GHCR, lscr.io, … via anonymous pull tokens) and flags when a newer version is
  available — shown per container, counted in the overview, and alertable per connector. Results
  are cached (6 h) and refreshed in the background, so registry rate limits are never a concern.
  Apply updates with the existing redeploy "Pull newer images" option.
- **Stack detail view**: opening a stack now shows its status, member containers (image · ports ·
  state), deploy history, and the stored **compose + `.env`** as read-only code blocks — alongside
  the existing deploy/edit/redeploy/rollback/start/stop actions. Detail views can now include
  copyable code blocks (a new connector capability).

- **Stack environment (`.env`) + deploy options**: a Compose stack now has an **Environment**
  editor (`KEY=value` lines) written to a `.env` beside the compose for `${VAR}` interpolation,
  stored and prefilled on edit. Redeploy exposes **Pull newer images**, **Force recreate**, and
  **Remove orphans** toggles, and deploys are **validated** (`docker compose config`) before
  applying, with the full `docker compose` output shown in the result.

### Fixed
- Editing a field in a connector operation form (notably the Docker stack compose / `.env` editor)
  is no longer interrupted by background refreshes — live updates and the active-job poll now pause
  while a form dialog is open, so text selection and typing aren't disrupted every few seconds.
- Operation forms with a multi-line field (e.g. a stack's compose / `.env` editor) now render a
  large, resizable, monospaced text box in a wider dialog (Tab inserts spaces for YAML), instead
  of a cramped 3-line box; command output is shown with line breaks preserved.
- Docker container port lists no longer show each mapping twice (Docker reports an IPv4 and IPv6
  binding per published port) — deduped to one entry each.
- **Transport**: mutual **TLS** to `tcp://host:2376` by default (client key in the secrets
  vault), a **socket-proxy** option (`http://…`) for per-endpoint scoping — with a copy-paste
  compose snippet on the setup screen — and a local `unix://` socket mode. Plaintext `2375` is
  refused without an explicit override. The API is called unversioned, so it works across Docker
  daemon versions (no fixed API-version pin).

## [0.2.0] — 2026-09-06
### Added — Secrets vault
- **Secrets Vault** at `/settings/secrets` — a managed view over Cerebro's encrypted secret
  store. Every stored credential (connector tokens, SMTP and SMS keys, SSO client secrets, the
  OAuth signing key) is listed with its category, age, last-used time, and health, and can be
  **rotated** or deleted in place. Values are write-only: the vault can set a new value but
  **never displays or returns an existing one**.
- **Metadata + policies**: label, description, an optional "rotate after N days" policy, and an
  optional hard expiry per secret. A `SecretMeta` sidecar table holds this — the ciphertext is
  untouched. Existing secrets are backfilled with inferred metadata on startup.
- **Rotation reminders**: a daily job raises a `secret.rotation_due` (or `secret.expired`) alert
  through the existing notification pipeline — a new **Secrets** alert category.
- **Auditing + last-used**: administrative set/rotate/delete are recorded to the audit trail
  (and so appear in the timeline); reads stamp a throttled last-used time so an unused connector
  credential stands out. New `secrets:read` / `secrets:write` permissions, granted to
  Administrators and **never** exposed as an API-token scope — the vault is session-only.

### Added — Event timeline ("Ship's Log")
- **Unified event timeline** at `/timeline` — a single chronological, filterable stream of
  everything that happens in Cerebro: audit events, warn/error system logs, alert deliveries,
  connector job outcomes, and monitor up/down transitions. It's a read-model that unions the
  existing tables (no new source-of-truth), gated by `logs:read`; the who-did-what audit
  stream additionally requires `audit:read`.
- **Filters + search**: toggle by kind and severity, full-text search, and infinite "load
  older" paging via a time cursor. Every row deep-links to its origin (connector / monitor).
- **Live tail**: new events stream in over Server-Sent Events (`/api/timeline/live`) and
  surface as a "new events" pill so the list you're reading never jumps.
- **Wider coverage**: background connector jobs now record their outcome
  (`connectors.operation_succeeded` / `_failed`) and job cancellations are audited, so both
  appear in the timeline.

### Added — Cloudflare connector
- **Cloudflare connector** (v0.7.0): monitor and manage a Cloudflare account from the UI,
  authenticated with a single **scoped API token** (encrypted at rest — never the legacy
  Global API Key). The account id is auto-detected for single-account tokens. The Cloudflare
  API is free (no per-call cost); the connector keeps the every-minute health poll cheap by
  caching per-zone and GraphQL data behind short TTLs.
- **12 resource kinds**: Cloudflare Tunnels, DNS zones, DNS records, SSL certificates,
  Zero Trust Access apps, service tokens, and WARP devices, WAF firewall rules, Workers,
  Pages projects, R2 buckets, and load balancers.
- **Management actions & forms**: add / edit / delete DNS records and toggle their proxy
  (orange cloud); purge cache (everything or specific URLs); set a zone's security level
  (including "I'm Under Attack!") and development mode; enable / disable WAF firewall rules;
  retry a Pages deployment; and delete tunnels. Editing features degrade gracefully — a token
  missing a scope fails that action with a clear message while read-only views keep working.
- **Tunnel public hostnames (routes)**: open a Cloudflare Tunnel to see and manage its
  public-hostname routes (`app.example.com → http://192.168.1.50:8080`). Add / edit / delete
  a route; adding one can also create the matching proxied DNS record in the owning zone (as
  the dashboard does), and deleting removes that record when it still points at the tunnel.
  The tunnel's catch-all rule and private-network (WARP) routing are preserved on every change.
  Dashboard/remotely-managed tunnels only — tunnels configured from a local `cloudflared` file
  are shown read-only with a clear note.
- **Health overview + alerts**: dashboard tiles for tunnels down, paused zones, expiring
  certificates and service tokens, and (plan-permitting) 24h requests / bandwidth / threats.
  A new **Cloudflare** alert category raises email alerts when tunnels-down, zones-paused,
  certs-expiring, tokens-expiring, or threats cross a per-connector threshold — wired into
  the generic threshold monitor, so they show only on Cloudflare connectors.
- Traffic tiles use Cloudflare's **GraphQL Analytics** API; everything else uses REST v4.
  No new frontend beyond the connector icon, a few status-badge colors, and the alert mirror —
  the generic manifest-driven UI renders all tabs, forms, and drawers.

### Added — Interactive console (Phase D)
- **noVNC (graphical) console** and **serial console** (xterm.js) for running VMs and
  containers — pick either from the guest's detail drawer. The serial console is handy
  for cloud images. Graphical console has a Ctrl+Alt+Del button.
- The backend relays a WebSocket to Proxmox's VNC endpoint — attaching the API-token
  auth and honoring the connector's TLS setting — so the browser never talks to Proxmox
  directly. Access is gated by `connectors:action`, brokered with one-time tokens, and
  the console open is audit-logged.
- New connector-contract capability: `openConsole` + a per-kind `console` flag.

### Added — Proxmox: migrate & backup (Phase D)
- **Migrate** a VM or container to another node (live/online for running VMs, restart
  migration for containers), with an option to move local disks.
- **Backup** (vzdump) a guest to a backup storage, choosing mode (snapshot/suspend/stop)
  and compression. Both run as tracked jobs.
- Operation forms can now resolve dynamic options from injected context (the guest's node),
  powering the migration-target and backup-storage dropdowns.

### Added — Editable VM ID
- Create VM, Create LXC, Deploy from template, and Build template now show a **VM ID**
  field, pre-filled with the next free ID from the cluster and overridable to any value.

### Added — Form pre-fill
- Operation forms can now pre-fill from live data: **Edit CPU / RAM** opens with the
  guest's current cores/memory, and **Deploy from template** fills CPU/RAM/disk size
  from the selected template (updating when you change the template).

### Added / Changed — Proxmox: SSD flags, sorting, grouping
- **SSD emulation + discard/TRIM** option (default on) when creating VMs, building
  templates, and deploying from a template — sets `discard=on,ssd=1` on the disk.
- **Sortable columns** in the VM/container/template lists (Name, ID, Node, Status).
- **Grouping** — group the list by Proxmox **tag**, **pool**, node, or status
  (e.g. tag VMs `prod` / `docker` in Proxmox and Cerebro groups them).
- **VLAN tag** option added to Create VM and Create LXC (previously only on Deploy).

### Added / Changed — Proxmox refinements
- **Templates** now have their own tab and are no longer listed as startable VMs.
- **Deploy from template** gained options: grow the disk (GB), override CPU cores and
  memory, choose the network bridge, and set a VLAN tag.
- **Edit CPU / RAM** — change an existing VM or container's cores and memory from its
  detail drawer (a reboot may be needed for a running guest).

### Added — Proxmox: build template from cloud image (Phase C2)
- **Build template from image** — give a cloud image URL (e.g. an Ubuntu cloud image) and
  Cerebro downloads it, imports it as a disk, adds a cloud-init drive, and converts it to a
  reusable template — entirely over the Proxmox API (no SSH). The new template then appears
  in "Deploy from template". Runs as a tracked job with step-by-step progress.
- Requires Proxmox 8.x (uses the config `import-from` disk-import API) and node internet access.

### Added — Proxmox create wizards (Phase C1)
- **Create VM** — a streamlined wizard: name, node, OS type, installation ISO, disk
  storage/size, cores, memory, network bridge, BIOS (SeaBIOS/UEFI), and start-on-create.
- **Create container (LXC)** — hostname, node, OS template, root-fs storage/size, cores,
  memory/swap, root password and/or SSH key, bridge, DHCP or static IP, unprivileged, start.
- New dynamic option sources (live from the cluster): ISOs, container templates, root-fs
  storages, and network bridges — all cascade off the chosen node.
- Both run as tracked async jobs, reusing the Phase B operations engine.

### Added — Proxmox snapshots (Phase B2)
- **Snapshots** in the VM/LXC detail drawer: list existing snapshots (with time and
  description), **take** a new one (optionally including RAM), **roll back**, or **delete**.
- Each snapshot operation runs as a tracked async job (Proxmox snapshot ops are async).
- New connector-contract concept: **sub-resources** — a resource kind can declare nested
  collections (like snapshots) with their own create operation and per-item actions.

### Added — Connector operations engine + Deploy-from-template (Phase B)
- New connector-contract capability: **parameterized operations** with form schemas,
  **cascading dynamic dropdowns** (a field's options are fetched live from the connector
  and refresh when the fields they depend on change), conditional fields, and
  **async background jobs** with live progress the UI polls.
- **Proxmox "Deploy from template"** — the AWS-style flow: pick a cloud-init template,
  name the VM, choose node + storage, set the cloud-init user / SSH key / IP (DHCP or
  static), and deploy. Runs as a tracked job (clone → cloud-init config → start) with
  step-by-step progress. Leaving the cloud-init fields blank makes it a plain clone.
- Dynamic option sources for Proxmox: cluster nodes, VM templates, and per-node disk storages.

### Added — Proxmox connector: management depth (Phase A)
- More power actions: **suspend, resume, reset** (in addition to start/shutdown/reboot/stop).
- Actions are now **status-aware** — the UI only offers what's valid for a guest's current state.
- **Resource detail drawer**: click a VM/container to see its config (CPU, memory, disks,
  network) and, via the guest agent, its **IP addresses**.
- **Delete** a VM/LXC from the detail drawer, guarded by a type-the-name confirmation
  (requires the `connectors:action` permission; recorded in the audit log).
- Connector contract grew status-aware actions, optional `describeResource`, and
  optional `deleteResource` — reusable by future connectors.

### Added — Proxmox connector (first connector)
- **Proxmox VE connector**: add one or more Proxmox servers/clusters from the UI,
  list virtual machines and LXC containers, and start / shutdown / reboot / stop them.
- Uses API-token auth (no account password stored); the token secret is encrypted at rest.
- Connectors can now ship **reference material** shown on their setup screen —
  overview, setup steps, required permissions, doc links, and cautions. The Proxmox
  connector documents exactly which token roles/privileges it needs (PVEAuditor,
  VM.PowerMgmt) and links to the relevant Proxmox docs.
- Full connector-instance management API + dynamic, manifest-driven config forms.
- Power actions require the `connectors:action` permission and are recorded in the audit log.

### Changed — Multiple SSO providers
- Authentication now supports **multiple** identity providers, each independently
  labeled, enabled/disabled, and reorderable (Google, Microsoft Entra, Authentik,
  and any generic OpenID Connect provider).
- New `IdentityProvider` and `UserIdentity` tables (a user can link several
  external identities); replaced the single `oidcSubject` column.
- Per-provider provisioning policy: auto-create toggle, default role, and an
  optional allowed-email-domains allowlist.
- Account-linking by email only occurs when the provider marks the email verified.
- Login screen renders one button per enabled provider; each provider has its own
  callback URL and a built-in discovery **Test** action.

## [0.1.0] — 2026-08-28
### Added — Phase 1: the core skeleton
- Monorepo scaffold (npm workspaces): `apps/server`, `apps/web`, `packages/shared`.
- Docker stack (`docker-compose.yml`) — app + Postgres + Redis, importable into Portainer.
- NestJS backend: Prisma/Postgres, Redis-backed sessions.
- Authentication: local accounts (bcrypt), pluggable OIDC single sign-on, first-run admin setup wizard.
- RBAC modeled as data with built-in **Viewer** (view only) and **Administrator** (full control) roles.
- Encrypted secrets vault (AES-256-GCM) for SMTP/OIDC/connector credentials.
- Outbound email (SMTP) configuration with a test-send, all from the UI.
- Application logs + immutable audit trail, both viewable in the UI and streamed to stdout.
- Connector (extension) contract and host seam — ready for Proxmox/AWS/Entra.
- Version endpoint + About screen (semver + git SHA).
- React + Vite + Tailwind + shadcn-style UI with the Cerebro theme.
