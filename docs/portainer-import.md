# Import from Portainer

Move stacks that Portainer still deploys over to App Replicator. Design doc:
<https://claude.ai/artifact/9Wq5ZunAQo56yNYv2wrR8F>.

Built in three steps. **Step 1 (this) only reads and registers**: nothing in Portainer, and
nothing on a Docker host, is changed.

| Step | Delivers | Changes running stacks? |
| --- | --- | --- |
| 1. Connector and Register only | Portainer connector, App Replicator → **Import from Portainer**, review screen, register, "Deploy a copy" | No |
| 2. Adopt in place | Take over the running stack on its own host: safety backup, copy data out of Portainer's folder, stop + delete in Portainer, deploy under the same name, health check, automatic rollback | Yes, one stack at a time, typed confirm |
| 3. Move and bulk | Move to another host through Stack Migrator, group identical composes into one app, adopt several in a queue, "changed in Portainer since import" warning | Yes |

## Setup

1. In Portainer: your user name → **My account** → **Access tokens** → Add access token. Use an
   admin user so every stack is visible.
2. In Cerebro: **Connectors** → add **Portainer** with the URL (e.g. `https://portainer.lan:9443`)
   and the token. "Accept self-signed certificate" is on by default, because Portainer serves a
   self-signed certificate on :9443 unless you gave it your own.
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

## Stack states

| State | Meaning |
| --- | --- |
| Ready | Compose stack on a matched host with SSH |
| Needs input | Host not matched, host has no SSH, or a private Git repo (pick a Git credential) |
| Can't import | Swarm or Kubernetes stack |
| Imported | An app was already registered from it (`ReplicatorApp.importedFrom`) |

Portainer's own stack (image `portainer/portainer*` or `portainer/agent`) and a compose with
`build:` but no Git repo are blocked on the review screen.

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

## Surface

- `GET /api/replicator/import/portainer/stacks` (replicator:read)
- `POST /api/replicator/import/portainer/:instanceId/stacks/:stackId/draft` `{ gitCredKey? }` (replicator:write, session only; reads only)
- `POST /api/replicator/import/portainer/:instanceId/stacks/:stackId/register` (replicator:write, session only)
- MCP/assistant tool `list_portainer_stacks` (replicator:read)
- Migration `0061_replicator_imported_from` adds `ReplicatorApp.importedFrom` (JSON).

Code: `apps/server/src/connectors/portainer/`, `apps/server/src/app-replicator/portainer-import.service.ts`,
`apps/server/src/app-replicator/portainer-compose.ts`, `PortainerImportDialog` in `apps/web/src/pages/Replicator.tsx`.
