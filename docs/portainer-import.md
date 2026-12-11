# Import from Portainer

Move stacks that Portainer still deploys over to App Replicator. Design doc:
<https://claude.ai/artifact/9Wq5ZunAQo56yNYv2wrR8F>.

Built in three steps. Step 1 only reads and registers. Step 2 (adopt in place) and step 3 (move
to another host, queues, "changed since import") change running stacks, always after a typed
confirm.

| Step | Delivers | Changes running stacks? |
| --- | --- | --- |
| 1. Connector and Register only | Portainer connector, App Replicator → **Import from Portainer**, review screen, register, "Deploy a copy" | No |
| 2. Adopt in place | Take over the running stack on its own host: safety backup, copy data out of Portainer's folder, stop + delete in Portainer, deploy under the same name, health check, automatic rollback | Yes, one stack at a time, typed confirm |
| 3. Move and bulk | Move to another host through Stack Migrator, group identical composes into one app, adopt several in a queue, "changed in Portainer since import" warning | Yes |

## Setup

1. In Portainer: your user name → **My account** → **Access tokens** → Add access token. Use an
   admin user so every stack is visible.
2. In Cerebro: **Connectors** → add **Portainer** with the URL (e.g. `https://portainer.lan:9443`)
   and the token. Turn on "Accept self-signed certificate" only if Portainer still uses its
   built-in self-signed certificate on :9443 (it's off by default).
3. Each host the stacks run on also needs to be a **Docker** connector with SSH, because App
   Replicator deploys over SSH.

The connector only sends `GET` requests (`/api/system/status`, `/api/endpoints`, `/api/stacks`,
`/api/stacks/{id}`, `/api/stacks/{id}/file`, `/api/endpoints/{id}/docker/info`).

## Matching Portainer environments to Cerebro's Docker connectors

Each Portainer environment's Docker engine id (from `docker info`, proxied through Portainer) is
compared with the engine id of every Cerebro Docker connector. If no engine id matches, the
environment's URL host (`tcp://10.0.0.5:9001` → `10.0.0.5`) is compared with the connector's SSH
host; a local-socket environment uses the Portainer URL's host. No match → the stack is listed
as **Needs input** and can still be registered, just not deployed until the host is added.

Portainer's stacks API returns every stack that Portainer server created, on all of its
environments, while Portainer's own Stacks page shows one environment at a time. So the Import
list groups stacks by Portainer server, then by environment: the server's own host (local socket)
first, then remote agent/TCP environments with their address, Edge environments, and environments
Portainer didn't return. An **Environment** filter narrows the list to one. Each environment shows
the Cerebro host it maps to, and warns when:

- two environments (from the same or another Portainer connector) map to the same Cerebro host,
  which usually means one host added to Portainer twice, or a wrong match by address;
- it was matched by address only (no engine id);
- Portainer reports it down, or didn't return it at all (deleted, or the token can't see it).

Two listed stacks that would run as the same project on the same Cerebro host are flagged on both.
Adopt checks follow the list: a missing or down environment and a same-name stack on the host fail
the check; a shared host or an address-only match is a warning.

## Stack states

| State | Meaning |
| --- | --- |
| Ready | Compose stack on a matched host with SSH |
| Needs input | Host not matched, host has no SSH, or a private Git repo (pick a Git credential) |
| Can't import | Swarm or Kubernetes stack |
| Imported | An app was already registered from it (`ReplicatorApp.importedFrom`) |

Portainer's own stack (image `portainer/portainer*` or `portainer/agent`) is blocked on the review
screen, and so is a web-editor stack that builds from source files when Cerebro can't tell which
image on the host it built (see "Stacks that build their image").

## What the draft does

- **Web-editor stacks** become a pasted-compose app (same path as Register app → Paste compose).
  **Git stacks** become a Git app (`refs/heads/x` → `x`, the compose path kept); Portainer never
  returns the repo password, so pick a vault Git credential for private repos.
- **`env_file: stack.env` → `.env`.** Portainer writes the stack's env to `stack.env`; App
  Replicator writes a deployment's values to `.env` beside the compose. Only the reference
  changes, so each service still only loads it if it asked for it.
- **Relative bind mounts → real host paths.** In Portainer `./config` points into Portainer's
  stack folder; under App Replicator it would point into the deployment's folder and the app would
  start empty. The importer inspects the stack's containers on the matched host and rewrites each
  relative bind (short and long syntax) to the host path that container uses. Ones it can't find
  are left as they are and listed as a warning.
- **Data inside Portainer's folder** (a host path containing `/compose/<id>/`) is flagged:
  deleting the stack in Portainer deletes that folder.
- **Stacks that build their image** (`build:` in a web-editor stack). The stack is running, so
  the image it built is already on its host (`apps/server/src/app-replicator/compose-builds.ts`):
  - An **inline Dockerfile that needs no files** (`dockerfile_inline`, context `.`, no COPY/ADD
    from the context), such as Cerebro's own "Patch the base image" recipe, is **kept**. On the
    same host compose reuses the image already built; on a new host (Deploy a copy, Move) it builds
    it there; Redeploy with **Rebuild** builds it fresh (`build --no-cache --pull`), picking up new
    base fixes. Pasted-compose apps accept this kind of build too.
  - A **build from source files** is **dropped** and the service runs the image already on the
    host, pinned `pull_policy: missing`. With no `image:` name, compose's own tag
    (`<project>-<service>`, or `_` for compose v1) is used when the host has it; otherwise it's a
    blocker. Only that host has the image: Move's "Images reachable from the new host" check fails
    for it, and a deploy elsewhere fails with a hint to push it to a registry or use the Git repo.
  - Deploying a pasted compose with such a local-only service pulls the other services by name,
    then `up --pull missing` (`--pull always` overrides each service's pull_policy and would try to
    pull the local image from Docker Hub).
- **Env values**: a value whose name the compose references as `${NAME}` becomes a deployment value
  (host-port variables are left for the deploy dialog to pick; image-tag/container-name roles are
  set by Cerebro). Everything else becomes extra env. Names that look secret (PASSWORD, PASS,
  TOKEN, SECRET, API_KEY, …) are marked secret; the reviewer can flip each one.
- Env values are **not** stored when registering. They're carried in the browser into
  **Deploy a copy**, where secret ones go to the vault as usual.

## Deploy a copy

After registering, **Deploy a copy** opens the normal Deploy dialog with the stack's host,
values, secrets and extra env filled in, and the name `<stack>-cerebro`. The Portainer stack keeps
running, so the dialog picks free ports. If the compose bind-mounts host folders, the dialog
warns that the copy would share them with the running stack (two writers on one database folder
can corrupt it).

As a safety net for everyone, a first deploy now refuses a deployment name whose Compose project
already exists on the host and wasn't deployed by Cerebro, because `up` under the same name would
take over the other stack's containers.

## Adopt in place (step 2)

**Adopt…** (on an imported stack in the Import dialog, or **Adopt in place…** right after
registering) hands a running Portainer stack over to App Replicator on the same host. It keeps the
Compose project name, so the named volumes carry over, and the same host ports, so routes and
bookmarks keep working. Portainer no longer has the stack afterwards.

The dialog runs these checks first (nothing changes while it does):

| Check | Fails when |
| --- | --- |
| App registered | No app was imported from this stack (or the app given wasn't). |
| Host in Cerebro | The Portainer environment doesn't match a Docker connector, or that connector has no SSH. |
| Stack running | No containers of the project are found (stopped in Portainer, or a project name App Replicator can't use, e.g. upper case). Non-running containers are a warning. |
| Name free | A deployment with that project name already exists on the host. |
| Values | The app requires a variable Portainer has no value for. |
| Ports | Something other than this stack holds one of its host ports. |
| Data in Portainer's folder | Containers bind into `…/compose/<id>/` and the app deploys from Git (Cerebro can't repoint a repo's compose), the app's compose doesn't point there, or the copy destination already has files. |
| Safety backup | No backup repository exists. |

Then, after you type the stack name:

1. **Safety backup.** The stack's own backup policy if it has one, else a one-off disabled policy
   (secret mode raw, including the binds under Portainer's folder; deleted afterwards). The
   compose sent with it is Portainer's. A failed or incomplete backup stops here; nothing changed.
2. **Copy Portainer's folder** (when containers bind into it) to `<stacksDir>/<project>-data`
   with a throwaway container of the repository's helper image (`cp -a`, then file counts are
   compared). The app's compose is repointed at the copy.
3. **Delete the stack in Portainer** (`DELETE /api/stacks/{id}`; Portainer runs `compose down`,
   which keeps volumes, and removes its folder). The app is down from here. If Portainer refuses
   and still has the stack, the run stops and any stopped containers are started again.
   Containers Portainer left behind are removed (volumes kept).
4. **Check the named volumes** still exist. Any that don't are restored from the safety snapshot
   (data-only restore) before the deploy.
5. **Deploy** with App Replicator under the stack's name, with Portainer's env split into values,
   secrets (vault), host ports and extra env, exactly as Deploy a copy does.
6. **Health check**: every container running (and healthy where it has a check), twice in a row,
   within 5 minutes. All running but some checks not yet green is kept, with a warning.

If step 5 or 6 fails, Cerebro **rolls back**: it removes the new deployment (`compose down`, no
`-v`) and creates the stack in Portainer again (`POST /api/stacks/create/standalone/string`, or
`POST /api/stacks?type=2&method=string` on older Portainer) from Portainer's own compose, with
relative binds pointed at the copy and the original env. The app's import record then points at
the new Portainer stack id, so you can adopt again after fixing the cause. A Git-linked stack comes
back as a web-editor stack with the same compose.

If a run is interrupted (Cerebro restarted) or the rollback itself fails, the run is marked
failed and **Put back in Portainer** appears in Recent adoptions. One adopt runs at a time.

The first adopt is the test of the one assumption that couldn't be checked offline: that
Portainer's delete keeps named volumes. Step 4 covers it either way, but try it first on a stack
you don't mind being down for a few minutes.

## Move to another host, queues and drift (step 3)

**Move.** In the Adopt dialog, **Run it on** offers the stack's own host (in place) or any other
Docker connector with SSH (move). A move never deletes in Portainer until the new copy is healthy:

1. Stop the stack's containers on the old host (Portainer still has the stack).
2. Back it up: volumes, Portainer's folder, and (with **Copy bind folders**) its other bind
   folders. The stack's own backup policy is used if it has one; a move is blocked if that policy
   doesn't capture the folders that must travel.
3. Restore onto the new host, data only: volumes keep their names, Portainer's folder lands in
   `<stacksDir>/<project>-data` there, other bind folders at the same paths.
4. Deploy with App Replicator on the new host (same project name, same ports) and health-check.
5. Delete the stack in Portainer. If Portainer refuses, the move still counts (the old copy stays
   stopped) and the run says to delete it there by hand.

A failure in steps 1–4 removes the new deployment, puts the app's compose back as it was and starts
the old containers again, so Portainer never loses the stack. The old volumes stay on the old host
after a successful move; remove them once you're happy. Extra checks for a move: the new host
doesn't already run that project, its ports are free, other bind folders exist there (or are
copied), and volumes with the same names that would be overwritten (a warning).

**Moving to a different kind of host** (an x86 VM to a Raspberry Pi, say). Before anything stops:

- *Images for the new CPU.* When the CPU types differ, each image's tag is looked up for the new
  host's platform: through that host's Docker daemon first (its own registry logins), else straight
  from the registry. An image with no build for it fails the check, unless the app's compose has a
  `build:` section for that service (then the new host builds it). A registry that can't be asked
  is a warning.
- *Images built on the old host* (no registry digest) can't be pulled anywhere else: the check
  fails unless compose builds them. If a registry has an image of the same name, it's a warning
  instead, since the new host would pull that one rather than the local build.
- *Database files across CPU types.* Volumes are copied file by file. Postgres (and Postgres-based
  images such as TimescaleDB/PostGIS) doesn't promise its files work on another CPU type, so a move
  across CPU types warns and suggests a `pg_dump` hook on the stack's backup or a trial move first.
- *Room on the new host.* The volumes' size (Docker's own disk usage on the old host) against free
  space in Docker's data folder on the new host, and the copied folders' size against free space
  in its stacks folder: not enough fails, nearly full (over 80%) warns. Memory the stack uses now
  against what the new host has available warns when it's over 70%. Anything that can't be read
  (a socket proxy that blocks it, no sudo for `du`) is skipped rather than guessed.

**Existing tunnel and proxy routes.** The checks also look for Cloudflare tunnel routes and Nginx
Proxy Manager proxy hosts that already point at the stack (made by hand, outside App Replicator):
an upstream on the stack's host (its IP or name, looked up both ways in DNS) and one of its
published ports, or one of its container/service names. The Adopt dialog lists them:

- *In place*, they keep pointing where they do. *On a move*, once the new copy is healthy (and
  before Portainer's copy is deleted) each is pointed at the new host on the same port, keeping
  its scheme and path. If one can't be changed, the move rolls back and the ones already changed
  point back at the old host.
- Ticked routes (all, by default) become the deployment's own routes once the adopt succeeds, so
  they show under its Ingress, follow later Stack Migrate moves, and are **removed with the
  deployment**. Untick one to leave it yours (a move still re-points it).
- Left alone: path rules (`/api`; managing one would let removing the deployment drop the whole
  hostname), routes that already belong to another deployment, and routes that point at a container
  name (cloudflared or NPM on the same Docker network). Those can't follow a move by IP; the
  check warns and the summary says to change them to the new host's address.
- One NPM proxy host serving several domains counts as one route.

For deployments that already exist (adopted before this, or deployed by App Replicator and then
given a route by hand), **Ingress → Find existing routes** runs the same search and lets you pick
which to take over. Routes behind a tunnel the Cloudflare connector can't see aren't found.

**Queue.** Tick several imported stacks and choose **Adopt selected…**. Each gets its checks and
its own host choice; typing `adopt <n>` starts them one after another. Every stack is checked up
front (all must pass) and again just before its turn. The first failure rolls that stack back and
marks the rest **Skipped**, untouched.

**Changed since import.** Imports now store fingerprints of Portainer's compose and env. The
Import list says when either changed since. A compose change blocks adopting (Cerebro would deploy
an outdated compose): open the stack and choose **Update <app>**, which re-imports into the same
app (its deployments keep running) instead of registering a second one. An env-only change is
fine, because an adopt reads the env live. Apps imported before this have no fingerprints and are
not checked.

**Put back** in Recent adoptions now covers moves too: for an interrupted or failed move it
removes the new deployment and starts the old stack again.

Not built: grouping identical composes into one app. Each stack keeps its own app, which matters
for stacks with data in Portainer's folder, since an adopt repoints that app's compose.

## Surface

- `GET /api/replicator/import/portainer/stacks` (replicator:read)
- `POST /api/replicator/import/portainer/:instanceId/stacks/:stackId/draft` `{ gitCredKey? }` (replicator:write, session only; reads only)
- `POST /api/replicator/import/portainer/:instanceId/stacks/:stackId/register` (replicator:write, session only)
- MCP/assistant tool `list_portainer_stacks` (replicator:read)
- Migration `0061_replicator_imported_from` adds `ReplicatorApp.importedFrom` (JSON).
- `POST /api/replicator/adopt/plan` `{ instanceId, stackId, appId?, repoTargetId? }` (replicator:write, session only; reads only)
- `POST /api/replicator/adopt/start` `{ instanceId, stackId, appId?, repoTargetId?, confirm }` (replicator:write, session only)
- `GET /api/replicator/adopt/runs`, `GET /api/replicator/adopt/runs/:id` (replicator:read)
- `POST /api/replicator/adopt/runs/:id/put-back` (replicator:write, session only)
- `POST /api/replicator/adopt/queue` `{ items: [{ instanceId, stackId, appId?, destInstanceId?, copyBinds? }], repoTargetId?, confirm: "adopt <n>" }` (replicator:write, session only)
- `plan`/`start` also take `destInstanceId` and `copyBinds`; `register` takes `updateAppId`.
- Migration `0067_replicator_adopt_move_queue` adds mode, source host, copyBinds, previousCompose
  and batchId to `ReplicatorAdoptRun`. Audit actions also `replicator.adopt_queued`, `replicator.reimport`.
- Migration `0066_replicator_adopt_run` adds `ReplicatorAdoptRun`. Audit actions
  `replicator.adopt_started`, `replicator.adopt`, `replicator.adopt_failed`, `replicator.adopt_put_back`.

Code: `apps/server/src/connectors/portainer/`, `apps/server/src/app-replicator/portainer-import.service.ts`,
`apps/server/src/app-replicator/portainer-compose.ts`, `apps/server/src/replicator-adopt/`,
`PortainerImportDialog` and `PortainerAdoptDialog` in `apps/web/src/pages/Replicator.tsx`.
