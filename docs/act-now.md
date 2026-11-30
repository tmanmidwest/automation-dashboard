# Act Now

**Act Now** (sidebar, right under Dashboard) is one worst-first list of what to fix today. It
gathers the urgent items from three pages into one place:

- **Health → Updates**: Patch-now and Critical OS updates, and restarts still needed to finish them.
- **Posture**: known-exploited findings of any severity, and other high-severity findings.
- **Stack Backups**: broken repositories, failing backups, failed test restores, stale scheduled
  backups, new stacks with no backup, failed Backblaze system backups, and Proxmox VMs whose
  vzdump backup is missing or stale (a Posture finding, shown under Backups).

Each row says why it's on the list and links to the page where you fix it. The one exception is
a [fix card](#fix-cards) for a container image, whose **Update** button can back up, update and
rescan from Act Now. Nothing else on the list installs, backs up or changes anything.

The Dashboard shows an **Act Now** tile with the count per tier and the top three items, and the
sidebar entry carries a count badge coloured by the worst tier.

## Tiers

Every item gets one tier. The tier decides the order; nothing jumps tiers.

| Tier | What lands here | Overdue after |
| --- | --- | --- |
| 1 · Exploited & exposed | A CISA KEV problem on something reachable from the internet: a KEV posture finding with an internet-facing item, or a Patch-now update on a machine on an [exposure path](architecture-map.md#exposure-paths). | 1 day |
| 2 · Known exploited | Patch-now updates, KEV posture findings with no internet path, restarts still needed to finish a Patch-now install. | 2 days |
| 3 · Backups broken | A backup repository that can't be reached or failed its data check; a stack backup whose last run failed; a failed scheduled test restore; a failed Backblaze system backup. | 1 day |
| 4 · Critical / high | Critical updates (and restarts for them); other high-severity posture findings; a scheduled backup that has gone stale (2.5× its interval with no success); a new stack with no backup past the 1-hour grace; missing or stale vzdump backups. | 7 days |

Inside a tier: overdue first, then the highest EPSS, the highest CVSS, the longest wait, and how
many things the item touches. An item is **overdue** when it has been open longer than its tier's
limit (counted from first seen, waiting since, or the first failure after the last good backup).

One item is one thing you fix in one place: one machine (all its urgent packages), one posture
finding (its open affected items in the detail), one stack, or one repository.

**Internet-facing** comes from the Architecture Map: a machine counts when it is a hop on an
exposure path, or runs one (a container's stack and host are its parents). Machines are matched
to their map node through the Fabric agent (`fabric` source with the agent id). Posture items also
carry `exposed` / `kev` flags set by the checks that know them (WAN vulnerabilities, the image CVE
scan, firmware CVEs).

## Fix cards

Vulnerable container images get a **fix card** instead of the two grouped Posture findings
(`image-cve-kev` and `image-cve-critical`, which stay on the Posture page). There is one card per
image a container runs (repo plus tag), and it covers every container on every host that runs that
image. Tier: known-exploited goes to 1 if any of its containers is internet-facing, otherwise 2. A
fixable critical CVE goes to 4. Images with only high-severity problems stay off the list (Posture
has them).

Each card answers three questions:

1. **Where do the problems live?** Every known-exploited, critical and high CVE is listed with its
   package, installed version and fixed version, and the part of the image it sits in:
   - **Base system**: Trivy's OS packages (Alpine, Debian…). A rebuild of the same tag fixes these.
   - **App libraries**: language packages (npm, Go, Java, Python…). Only a new app release fixes these.
   - **The product itself**: a package named like the image (`postgresql` in `postgres`,
     `nginx` in `nginx`). Changing versions fixes these, so read the release notes first.

   CISA's catalogue title is shown as a side note, because it names the product CISA filed the
   CVE under (often "Google Chromium" for a shared library), not what is in the image.
2. **Is a fix published, and how do I get it?** The plan is one of:
   - **Newer image published** (`refresh`): the registry has a newer image for the tag, or the tag on
     the host already points to a newer pull and the container was never recreated (Docker then
     shows the image as a bare `sha256:`). The card names the repo from the image's digest.
   - **Needs a newer tag or rebuild** (`newer-tag`): every container already runs the newest image
     for its tag and fixes still exist. The maintainer hasn't rebuilt yet, or the fix is in a
     newer release.
   - **No fix published yet** (`wait`): no package version fixes the serious ones. If the image is
     internet-facing, the card says to limit who can reach it.
   - **Needs a look** (`investigate`): pinned by digest, built locally, a private registry, or
     the update check hasn't run.
3. **How risky is it?** Low for a fixed tag (`16-alpine`), since the update stays on the same
   release line. Medium for a tag that follows the newest release (`latest`, `stable`…) or an
   unknown tag. High for those on database images (Postgres, MySQL/MariaDB, Mongo, Redis,
   Elasticsearch, InfluxDB…), because a new major version of a database needs a dump and restore.
   The card's **Things to check** list covers backups, version pinning, internet exposure, an
   end-of-life base system, CVEs the distro won't fix, and CVEs in the app's libraries or the
   product itself.

Phase 1 doesn't yet check whether the newer image actually clears the CVEs. That is the next step
(scan the candidate image before updating). Until then the card says so, and the rescan after an
update shows what is left.

**Update button** (`connectors:action`; shown on `refresh` cards for the containers that have a
newer image):

1. **Back up first** (on by default with `backup:write`): runs each affected stack's Stack Backups
   policy and waits for it. If any backup fails, nothing is updated. Stacks with no backup set up
   are named and skipped.
2. Recreates each container with a fresh pull, using the Docker connector's safe recreate: one per
   host at a time, a check that the new container stays up, and a rollback if it doesn't. The
   socket proxy and Cerebro itself are refused.
3. Re-reads those hosts' containers, scans the new image digests and rebuilds the posture, then
   reports what is left (for example "1 of 1 updated. Nothing serious is left on this image.").

The run is audited (`act-now.image_fix_started` / `act-now.image_fix_finished`) and kept in
memory. The page polls it, and a restart forgets it. Fix cards snooze in Act Now itself
(`connectors:action`).

Detail for known-exploited CVEs of any severity needs a scan made by this version. Older results
are rescanned on the next scan run (nightly, or **Scan now** on the map). Until then the card
lists those CVE ids without package detail.

The rules live in `apps/server/src/topology/image-fix.ts` (pure). The cards are built with the
posture findings and read through `TopologyService.peek()`.

## Left out on purpose

- Important, Security and Regular updates (Health → Updates has them).
- Medium and low posture findings that aren't known-exploited.
- Posture's own OS-update findings (`os-security-updates`, `os-known-exploited-updates`,
  `os-restart-pending`): the update items say the same per machine with CVE detail.
- Stacks that were already there when Cerebro first scanned the host and still have no backup;
  backups that are manual, disabled, or for a stack that's gone.
- Machines with OS updates switched off (`CEREBRO_OS_UPDATES=off`).
- Connector-down and sign-in events: those stay in the Dashboard's Needs Attention banner.

The list's footer counts what was left out, with a link to each page.

## Snooze

- **Updates and backups** snooze in Act Now itself (1, 3, 7 or 30 days, up to 90 through the API),
  stored in the `ActNowState` table. A snoozed item comes back early if it gets worse: a worse tier
  (say a machine becomes internet-facing), or a known-exploited CVE it didn't have.
  Needs `fabric:manage` for updates, `backup:write` for backups.
- **Posture items** snooze through Posture's own per-item snooze (`connectors:action`), so both
  pages agree. A finding with every item snoozed or accepted shows under **Snoozed**.
- **A new stack with no backup** offers **This stack needs no backup…**, the same "no backup on
  purpose" flag as Stack Backups.

## Who sees what

The page shows for anyone with at least one of `fabric:read` (updates), `connectors:read`
(posture) or `backup:read` (backups), and only the sources they can read.

## Refresh

The server builds the list from database rows and the cached posture build only: no SSH to Docker
hosts and no outside lookups (KEV, CVSS and EPSS are what Posture and Health → Updates already
cached). It keeps the result for 60 seconds. The page reloads every 60 seconds and when you come
back to the tab; **Refresh** rebuilds it now. The badge and Dashboard tile check every 2 minutes.

If a source can't be read, the rest still show and a banner names the missing one. Right after a
restart the posture build may not be ready yet; the list says so and fills in within a minute or two.

## API

| Call | What |
| --- | --- |
| `GET /api/act-now` (`?refresh=1`) | The list: `items`, `snoozed`, `sources` (allowed / ok / as of), `hidden` counts, `counts` per tier. |
| `GET /api/act-now/summary` | Total, counts per tier, overdue count, top three. |
| `POST /api/act-now/snooze` | `{ key, days, note? }` for an update or backup item. Audited. |
| `DELETE /api/act-now/snooze/:key` | Put it back on the list. Audited. |
| `GET /api/act-now/image-fix/backups?key=` | Fix card: the stacks the Update button would back up, and whether each has a backup. |
| `POST /api/act-now/image-fix/apply` | `{ key, backupFirst }`: start an Update run (session only, `connectors:action`, plus `backup:write` to back up). Returns the run. |
| `GET /api/act-now/image-fix/runs/:id` | The run's steps and final message. |

MCP: `list_act_now` (any of the three read scopes) returns the same list, with each fix card's CVE
list cut to 8. `get_image_fix` (`connectors:read`) returns one full fix card, or lists every card
when called without an image. See
[API + MCP server](api-and-mcp-server.md).

The rules live in `apps/server/src/act-now/act-now.logic.ts` (pure, no I/O); the service only
reads the records.
