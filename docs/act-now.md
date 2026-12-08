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
| 4 · Critical / high | Critical updates (and restarts for them); other high-severity posture findings; a scheduled backup that has gone stale (2.5× its interval with no success); a new stack with no backup past the 1-hour grace; missing or stale vzdump backups; an MCP gateway target that is down or has tool changes to review ([mcp-gateway.md](mcp-gateway.md#health-and-alerts-pr-4)). | 7 days |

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

Before you update, Cerebro scans the newer images and says what each would fix. See
[Verifying a fix](#verifying-a-fix).

**Update button** (`connectors:action`; shown for the containers that have a newer image for their
tag). It is the card's primary action only when the plan's `oneClick` is set: the same-tag
rebuild was scanned, clears at least one known-exploited or critical CVE, adds no known-exploited
one, and the risk isn't high. Otherwise it shows as **Update without checking** or **Update
anyway**, with a line saying why it isn't recommended.

1. **Back up first** (on by default with `backup:write`): runs each affected stack's Stack Backups
   policy and waits for it. If any backup fails, nothing is updated. A stack with no backup set up
   gets a one-off backup first: Cerebro creates a manual-only Stack Backups entry for it (no
   schedule, containers stopped while it copies, `.env` sealed with a passphrase kept in the vault)
   on the only backup target, or the one picked on the card when there are several, and runs it.
   It stays listed on Stack Backups, so it can be restored from there. The run is refused up front
   when it can't be backed up completely: a container outside any compose stack, or no backup target
   at all. Untick **Back up first** to update without a backup.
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

### Verifying a fix

For every card with a known-exploited or critical CVE and a tag, Cerebro looks for newer images
and scans each one with Trivy (`topology/candidate-scan.service.ts`). It checks up to 10 cards per
pass, after each posture build. A card is checked again after a day, after 6 hours if the check
failed, or straight away when its containers' digests change (for example after an update).
**Check the new image** / **Check again** on the card runs it now.

Candidates (`topology/fix-candidates.ts`, pure), lowest risk first:

| Kind | Which tag | Risk |
| --- | --- | --- |
| Same tag, rebuilt | The tag itself, when the registry's digest differs from what runs | from the tag (low for `16-alpine`, medium for `latest`, high for `latest` on a database) |
| Newer patch release | Newest tag that differs from the current one only after the second number (`1.2.3` → `1.2.9`) | low |
| Newer minor release | Newest tag in the same major (`16.4-alpine` → `16.16-alpine`) | medium |
| Next major release | Newest tag of the next major only, never several ahead | medium, high for a database |

Only tags of the same shape count: the same number of version parts, the same `v` prefix and the
same variant (`-alpine` and `-alpine3.21` are one variant; `-bookworm` is another).
Pre-releases (`rc`, `beta`, `alpha`, `dev`…) and date tags are skipped. Tags that aren't versions
(`latest`, `stable`) only get the rebuild.

Each candidate is compared with what runs, using the card's known-exploited and critical CVEs. It
**clears** the ones it no longer has, **still has** the rest, and **brings** any known-exploited
or critical CVE the running image doesn't have. The card shows:

- **Fix verified**: a candidate clears all of them and brings no new known-exploited CVE. The
  lowest-risk such candidate is recommended.
- **Partial fix**: the best candidate clears some. Ranking is: no new known-exploited CVE first,
  then the most cleared, then the lowest risk.
- **No newer image fixes it**: candidates were scanned and none clears any. The plan becomes
  *wait*.
- **Nothing newer to check** / **not checked yet**.

When the recommended candidate is a different tag, the card becomes **Move \<image> to \<tag>**
with that tag's risk. Cerebro can't change a compose file's tag, so the card says to change it
and redeploy.

**Alert** `docker.image_fix_available` ("Image fix published", on by default) fires when a card
that had nothing fixing it (*none* or *nothing newer*) gets a verified or partial candidate. It
fires once per candidate digest.

Registry calls are anonymous (Docker Hub, GHCR, Quay, lscr.io…): the tag list and a manifest per
candidate. Private registries show "couldn't list the tags". Trivy runs one at a time, shared with
the nightly scan. The candidate results are kept in the setting `posture.imageScan.candidates`,
and a candidate's scan is reused for 3 days. Turning the image scan off on the map also stops
these checks.

### When no update fixes it

When the check finds nothing newer that helps (*No newer image fixes it*, or *Nothing newer to
check* with a tag list Cerebro could read), the card says **No update fixes this yet** and gives a
**Why no update fixes it** box instead of pointing at a tag change:

- **Which tags are the same image.** The check compares what runs with the newest stable version
  tag, its `major` and `major.minor` tags, and `latest` (at most 4 manifest reads). For example,
  "ghcr.io/requarks/wiki:latest is the same image as wiki:2.5.312, wiki:2 and wiki:2.5, the newest
  stable release, so changing to one of those changes nothing."
- **What's newer but only a pre-release** ("The only newer line is 3.0.0-alpha.524"). A short tag
  such as `3` whose more specific tags are all pre-releases is never offered as an upgrade.
- **Who can fix each part:** problems in bundled libraries or the product need a new release from
  the maintainer; base-system problems the distro has fixed can be patched yourself (below).

The action becomes *wait*, and the card's title in the list says "no update fixes it yet".

### Patch the base image

Offered on a card when base-system packages (Alpine, Debian, Ubuntu, or a Red Hat family base)
have a fix the distro has published but the image doesn't carry yet. The card shows how many
problems it should clear (and which known-exploited or critical ones), how many stay, and a
recipe to copy: compose lines that replace the service's `image:` line.

```yaml
    image: cerebro-patched/wiki:latest
    pull_policy: build
    build:
      context: .
      pull: true
      no_cache: true
      dockerfile_inline: |
        FROM ghcr.io/requarks/wiki:latest
        USER root
        RUN apk upgrade --no-cache
        USER node
        LABEL cerebro.patched-from="ghcr.io/requarks/wiki:latest"
```

Every deploy of the stack pulls the newest upstream image and upgrades its base packages again
(`pull: true`, `no_cache: true`). `USER` lines are added only when the image runs as a non-root
user (from the scan). `dockerfile_inline` needs Docker Compose 2.17 or newer (Portainer 2.19+).
Nothing is applied for you.

**Tracking the patched build.** A local build has no registry digest, so Cerebro can't scan it.
The Docker connector reports the `cerebro.patched-from` label, the nightly scan scans that upstream
tag in its place (stored in `posture.imageScan.patched`), and the card becomes
**"<image> (patched base)"** (key `image:<repo>:<tag>+patched`) showing what is left: the upstream
problems minus the base packages with a published fix. Its Update button is off (redeploying the
stack rebuilds it), and when a newer upstream image clears something the card says to redeploy.

Cerebro's own database uses the same recipe: `docker-compose.yml` builds `db` from
`docker/db/Dockerfile` (`postgres:16-alpine` plus `apk upgrade`). Deploy with
`docker compose up -d --build` as usual.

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
- **Fix cards** snooze in Act Now too (`connectors:action`), and add **Until a new release**: the
  card stays hidden until the check finds a newer image that clears a known-exploited or critical
  CVE (a different set of such candidates than when it was snoozed), the usual worse-tier or new
  known-exploited rules, or 180 days pass. Stored as `untilRelease` and `releaseMark` on
  `ActNowState`.
- **Posture items** snooze through Posture's own per-item snooze (`connectors:action`), so both
  pages agree. A finding with every item snoozed or accepted shows under **Snoozed**.
- **A new stack with no backup** offers **This stack needs no backup…**, the same "no backup on
  purpose" flag as Stack Backups.

## Who sees what

The page shows for anyone with at least one of `fabric:read` (updates), `connectors:read`
(posture), `backup:read` (backups) or `gateway:read` (MCP Gateway), and only the sources they can read.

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
| `POST /api/act-now/snooze` | `{ key, days, note? }` for an update, backup or fix card; `{ key, untilRelease: true }` for a fix card. Audited. |
| `DELETE /api/act-now/snooze/:key` | Put it back on the list. Audited. |
| `GET /api/act-now/image-fix/backups?key=` | Fix card: the stacks the Update button would back up, and whether each has a backup. |
| `POST /api/act-now/image-fix/apply` | `{ key, backupFirst }`: start an Update run (session only, `connectors:action`, plus `backup:write` to back up). Returns the run. |
| `GET /api/act-now/image-fix/runs/:id` | The run's steps and final message. |
| `POST /api/act-now/image-fix/check` | `{ key }`: scan this card's newer images now (`connectors:action`). Audited. |
| `GET /api/act-now/image-fix/checking` | Card keys whose check is running. |

MCP: `list_act_now` (any of the three read scopes) returns the same list, with each fix card's CVE
list cut to 8. `get_image_fix` (`connectors:read`) returns one full fix card, or lists every card
when called without an image. See
[API + MCP server](api-and-mcp-server.md).

The rules live in `apps/server/src/act-now/act-now.logic.ts` (pure, no I/O); the service only
reads the records.
