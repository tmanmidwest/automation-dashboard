# App Replicator (deploy apps from Git → Docker → ingress)

Design + implementation plan for a top-level feature — **App Replicator** — that lets Cerebro
**register an app from a Git repo once, then materialize it as many isolated instances** onto a
Docker host — resolving the app's variables, picking free ports, and (optionally) exposing it
through a Cloudflare tunnel or Nginx Proxy Manager. It turns Cerebro from a thing that *monitors*
your infra into a thing that *ships apps onto* it. The metaphor: a **pattern** in the catalog,
**replicated** into running instances on demand.

Like [Automations](automations.md), this engine invents very little: the deploy transport, the
vault, and the ingress writes all already exist. The new work is the **catalog**, the **repo
introspection** (compose file → variable/port schema), **port allocation**, and the **wizard** that
stitches these together.

## The two objects

- **App (catalog entry)** — a reusable template registered *once*: a Git repo + credential, which
  compose file to use, and the variable/port schema detected from that compose file. Think
  "`hrDemoWebApp`, main branch, `docker-compose.yml`".
- **Deployment** — one running instance of an App on a target host: resolved variable values,
  allocated host ports, the vault keys holding its secrets, and any ingress it was given. One App →
  **many** Deployments (`hr-demo/acme`, `hr-demo/poc-3`, `hr-demo/testing`), each isolated by its
  own image tag / container name / ports.

This 1-app-to-N-deployments shape is the POC use case directly: register the demo app once, spin up
a fresh isolated instance per prospect.

## Why this rides on existing plumbing

| Need | Reused from |
|---|---|
| Clone/pull repo on a host over SSH, `docker compose up -d`, force-rebuild, record commit, keep rollback revisions, **accepts an `env` map** | `DockerStackService.deployGit(target, instanceId, name, src, opts)` |
| "Is there an upstream update?" (local vs remote commit) | `DockerStackService.checkDrift()` |
| Git credentials, shared across apps | Vault `kind='git'` secrets + `{$secretRef}` resolution |
| Store/reveal per-deployment secrets | `SecretsService.set()` / `.reveal()` / `.remove()` |
| Create a Cloudflare tunnel ingress route + proxied CNAME | CF connector `tunnel-add-route` operation |
| Create an NPM proxy host → host:port with an existing cert | NPM connector `create-proxy-host` operation |
| Run a connector operation from another feature | `ConnectorInstanceService.runOperationAwait(id, opId, values)` |
| Top-level cross-connector screen precedent | Docker Fleet (`/docker-fleet`, own module + nav entry) |

**Architecture decision:** this is a **top-level feature module** (`AppReplicatorModule`), *not* code
inside the Docker connector — because it orchestrates Docker **plus** Cloudflare **plus** NPM (and,
in V2, AWS). It calls those connectors through `ConnectorInstanceService`, exactly as Automations
does.

## The compose file *is* the manifest

The central trick: we don't ask you to author a manifest. We read the app's compose file and derive
everything from Docker Compose's own `${VAR:-default}` interpolation — plus, for apps that configure
themselves through an `env_file:` instead, the env file the repo commits (see [Env
files](#env-files-env_file--envexample)). From the demo app:

```yaml
image:          ${HRSOT_IMAGE:-demo-hr-sot:local}      # → per-instance image tag (auto-managed)
container_name: ${HRSOT_CONTAINER_NAME:-demo-hr-sot}   # → per-instance name (auto-managed)
ports:        - "${HRSOT_HOST_PORT:-8000}:8000"        # → PUBLISHED PORT var, default 8000
environment:    HRSOT_SESSION_SECRET: ${HRSOT_SESSION_SECRET:-}   # → SECRET-shaped var (empty default)
                HRSOT_LOG_LEVEL: ${HRSOT_LOG_LEVEL:-INFO}         # → plain var, default INFO
```

The introspector parses the compose file into a **VariableSpec[]**:

```ts
interface VariableSpec {
  name: string;               // HRSOT_HOST_PORT
  default?: string;           // "8000" (from :-default), or undefined
  role: 'host_port' | 'image_tag' | 'container_name' | 'secret' | 'plain';
  service: string;            // which compose service it belongs to
  containerPort?: number;     // for host_port: the fixed internal port (":8000")
  required: boolean;          // true when there is no default
  source: 'compose' | 'env_file' | 'manual';  // provenance — see "Env files" below
  envFile?: string;           // which env file it came from (source === 'env_file')
  comment?: string;           // the repo's own `#` documentation for the key
}
```

Role detection:
- **host_port** — the variable appears on the host side of a `ports:` `"${X}:NNNN"` mapping. Ports
  that don't interpolate a variable are handled separately — see *Reachable ports* below.
- **image_tag** / **container_name** — appears in `image:` / `container_name:`. These are
  **auto-managed** per deployment (Cerebro sets them so instances never collide); hidden from the
  user form.
- **secret** — heuristic: name matches `/secret|password|token|key|pass/i`, **whether or not it has
  a default**. A baked-in default secret (e.g. the demo's `HRSOT_INITIAL_ADMIN_PASSWORD`) is a smell
  we *want* surfaced: it's flagged secret, its default is shown as a masked prefill, and we offer
  **"regenerate"**. Presented as a masked field, stored in the vault (see below). The user can
  toggle any variable's secret flag when registering the app, so the heuristic is only a starting
  guess.
- **plain** — everything else; a normal text field prefilled with its default.

A multi-service app (the demo publishes **two** ports — `hr-sot:8000` and `hr-mcp:8100`) yields
**two** `host_port` specs. Ingress is therefore modeled **per published port**, not per app.

### Reachable ports (not just `${VAR}` mappings)

`host_port` above only covers a port whose **host** side interpolates a `${VAR}` — the shape an app
written *for* Cerebro uses. Real-world repos bind ports every other way, and those were silently
missed (a repo with a hardcoded `8123:8123`, or `network_mode: host`, registered with nothing to
expose, so ingress couldn't be set up). The introspector now parses `ports:` **structurally**,
whether or not a `${VAR}` is present, and anything not backed by an adjustable variable becomes a
**`ReplicatorFixedPort`** (stored on the app alongside its variable schema, since deploy reads the
stored schema rather than re-reading the repo):

| Compose shape | Becomes |
| --- | --- |
| `"${APP_PORT:-8080}:80"` | a `host_port` **variable** (adjustable per deployment) — unchanged |
| `"8123:8123"` (literal) | a fixed port, `adjustable: false` — **movable per deployment** (see below) |
| `"3000-3002:3000-3002"` | a fixed port range |
| `"51820:51820/udp"` | a fixed port, `protocol: 'udp'` |
| `target:/published:` long form | parsed the same way (literal → fixed, `${VAR}` → variable) |
| `network_mode: host` | a **host-network** fixed port, its number inferred from a `PORT`-style env var |
| `"8080"` (container-only) | **skipped** — Docker assigns an ephemeral host port, nothing to target |

**Host-network inference is deliberately conservative.** A service with `network_mode: host` binds
the host directly, so there's no mapping to read; Cerebro takes the port from an env var named
exactly `PORT`, or a single `*_PORT` with a numeric default (bambuddy's `PORT=${PORT:-8000}`). When
that var is adjustable the reachable port tracks the operator's chosen value. If it's ambiguous,
Cerebro infers nothing and warns, rather than guessing the wrong port.

**Every reachable port is preflighted** against the host's bound ports before a deploy, so a
collision is caught up front with an actionable message rather than a container that fails to bind:
a parameterized port says *pick a different host port*; a host-network port backed by an env var says
*change `<VAR>`* (its own field in the form); a hardcoded literal says *give it a different host port
in the deploy dialog*. The deploy form also runs this check **live** for host-network ports and for
hardcoded ports, flagging a clash as you edit. Every port of a published range is checked (not just
its first), and tcp/udp on the same number (DNS 53) don't count as a clash with each other. All reachable ports land in the deployment's
stored `ports`, so the preflight and the ingress picker see every one however the repo declared it.
A redeploy excludes the deployment's own currently-bound ports, so it never conflicts with itself.

**The escape hatch.** No heuristic covers every repo, so the register and refresh dialogs carry an
**Add a reachable port** control (host port, container port, published vs host-network). A
hand-added port is `source: 'manual'` and, like a hand-added variable, survives a schema refresh.
This is what keeps a repo that binds its port in some unreadable way from being a dead end.

### Moving a hardcoded port per deployment (2026-11-09)

A compose that hardcodes `- "5055:5055"` used to run only once per host. Now the deploy dialog (and
Edit & redeploy) lists each hardcoded published mapping under **Ports set in the compose** with its
own **host port** field. After *Next: check ports* it is pre-filled with the compose's port when
that's free on the host, or the next free port (a range keeps its width) when it isn't, with a red
warning + *Use next free* if you type a taken one.

A moved port is stored on the deployment's `ports` entry as `hostPort` (where it binds) plus
`composeHostPort` (what the compose says). At deploy, Cerebro **rewrites just that one mapping** in
the copy of the compose it hands to Docker (`compose-port-remap.ts`, the same line walk as
introspection; short and long form, bind IPs, `/udp`, ranges and comments kept):

- **Pasted compose** — rewritten before it's written to the stack dir.
- **Generated compose** — rewritten before it's written beside the checkout.
- **Repo compose** — read from the fresh checkout and written beside it as `.cerebro-<name>` (same
  directory, so relative paths, `env_file` and `.env` resolve unchanged), and used in its place. The
  tracked file is never edited, so `git reset --hard` stays clean; the copy is removed when nothing is
  moved.

Why not an override file: Compose *appends* `ports` across `-f` files, so an override can't drop the
original binding without `!override` (Compose 2.24+), which would also have to restate every other
port of the service. The text rewrite works on any Compose version.

If the compose later loses a mapping a deployment moved (upstream change), the deploy fails with a
message naming it — open Edit & redeploy to review. Moves are Docker-only (ECS has no host ports),
and only apply to the replicator's own deploys: redeploying the stack from the Docker connector's
Stacks page uses the unmodified compose.

### Env files (`env_file:` / `.env.example`)

Plenty of apps don't interpolate anything — the compose says `env_file: .env` and the repo commits a
`.env.example` documenting every key. Compose interpolation alone would find **nothing** there, so
the introspector reads the env file too and folds its keys into the same `VariableSpec[]`.

Which file it reads:

- **Every path the compose declares** via `env_file:` (scalar, list, and long `- path:` forms). The
  real file is almost always gitignored, so each path is tried as-is and then with `.example`,
  `.sample`, `.template`, `.dist`.
- **When compose declares none:** the committed `.env.example`-style file beside the compose, else
  at the repo root — compose auto-loads a `.env` from the project directory, so that file describes
  variables the app expects just as much as an explicit declaration.

How an entry becomes a variable:

| Env-file entry | Becomes |
| --- | --- |
| `TZ=Etc/UTC` | plain, default `Etc/UTC` |
| `DB_PASSWORD=changeme` | **secret, required, no default** — a committed sample credential must never become a live deployment's password |
| `SMTP_HOST=` | plain, no default, optional (a blank sample is ambiguous; blocking the deploy on it would be worse than leaving the key unset) |
| `# The location…` above an entry | that variable's help text in the form |

**Compose wins on overlap.** Only compose knows a name is a published port, an image tag or a
container name, so a variable in both keeps its compose role — but the env file's sample value fills
a default compose didn't declare, and its comment becomes the field's help text.

**Provenance changes what "leave it blank" means.** A compose `${VAR:-default}` left blank is simply
omitted from the `.env` — compose applies its own default. An env-file or hand-added variable has no
such fallback: its default exists only in Cerebro's schema, so `buildEnvMap` writes it out, or the
key would reach the container unset. Secrets are excluded from that — the sample is never reused.

**Caveat — Cerebro writes exactly one file:** `.env` beside the compose file. That's both the
compose default and the overwhelmingly common `env_file:` target, but a compose reading
`config/app.env` gets a warning at register time saying the values will land in `.env` instead.

**ECS:** Fargate has no `.env` to write, so `fileEnvOf()` picks out the env-file and hand-added
variables and `composeToTaskDef` injects them into every container's `environment`, beneath anything
the compose `environment:` block sets explicitly (mirroring compose, where `environment:` overrides
`env_file:`).

### Adding variables by hand (app-wide)

Some apps read a key that neither the compose nor any committed env file mentions. The register and
refresh dialogs both carry an **Add a variable** row (name, optional default, `secret` toggle) that
appends a `source: 'manual'` variable to the app's schema. It flows through the deploy form, the
vault and the written `.env` exactly like a detected one.

Hand-added variables are **preserved across a schema refresh** — they have no counterpart in the
repo, so re-reading it could never "find" them; `mergeSchema` carries them through instead of
reporting them removed. If the repo later declares the same name, the repo's version wins.

These are **app-wide** — every deployment gets the variable, with its own value. For a key only one
instance needs, use the per-deployment extras below.

### Per-deployment extras

The app schema is shared by every instance of an app. Some keys aren't: something one instance needs
and the others don't, or a value that differs per deployment. The deploy wizard and the
**Edit & redeploy** dialog both carry an **Additional environment** grid — name, value, `secret`
toggle — plus a **Paste .env** box that parses pasted `KEY=value` lines into rows (credential-looking
names arrive pre-flagged secret).

Storage mirrors the schema variables: non-secret entries live on the deployment row
(`extraEnv` JSON), secret ones in the vault under the *same* `deployment:<id>:<name>` keys as
`secretVars`, so teardown cleans both up in one pass.

`splitExtras()` in `DeploymentService` is the edge that keeps free-form input safe to write into a
`.env`: a shell-safe name, no duplicates, and **no shadowing a schema variable** — an extra named
`APP_HOST_PORT` would silently fight the port allocator, so it's rejected rather than merged.

**Extras replace, they don't merge.** `RedeployInput.values`/`secrets` merge (a key left out keeps
its stored value, falling back to the repo default when cleared). Extras have no repo to fall back
to, so removal has to be expressible: the edit dialog submits the whole grid, an entry left out is
deleted, and its vault secret is removed right then rather than waiting for teardown. A blank value
on an entry already marked secret still means "keep the stored one".

### Per-deployment volume mounts

Env keys are the common per-instance addition; the other is a **volume** the repo's compose can't
know about — a NAS share, a host data directory. The deploy wizard and **Edit & redeploy** both carry
a **Volumes & mounts** grid (Docker target only — Fargate has no host filesystem): per row a `bind`
(an existing absolute host path) or a Docker `volume` (a named volume), the compose **service** it
attaches to, the absolute **container path**, and a read-only toggle. Stored as `extraMounts` JSON on
the deployment row; they **replace** rather than merge, exactly like extras.

**The override also carries the deployment's extra env.** An app's compose only receives an operator
extra if it interpolates it (`- KEY=${KEY}`) or pulls in the stack's `.env` via `env_file:`. Many apps
do neither for an *optional* key — bambuddy ships `BAMBUDDY_EXTERNAL_ROOTS` **commented out**, so writing
it to `.env` alone does nothing. So `renderComposeOverride` also injects the extra env straight into
each known service's `environment:`, which makes an extra take effect regardless of what the repo's
compose mentions. (`$` is doubled, like in the `.env` writer, since Compose interpolates the override
too.) The same `.env` is still written for the schema variables.

**How mounts reach the container — a generated compose override, never an edit of the repo.** The
replicator deploys the cloned compose verbatim (`docker compose -f <repo compose> up`). To add a
mount, `renderComposeOverride()` emits a second compose file —
`<stacksDir>/<project>/cerebro.override.yml`, written *beside* the clone (so a `git reset --hard`
can't touch it) — and `deployGit` passes it as an extra `-f`, which Docker merges over the base. The
base manifest stays pristine, so a schema refresh or an upstream change never clobbers the operator's
mounts. No mounts → the stale override is removed, so a deleted mount actually goes away. The override
uses the long mount syntax (a `:` in a path can't be misparsed) and sets `create_host_path: false` on
binds, so a host path that isn't there (a NAS share that didn't mount) fails loudly instead of
silently binding an empty local directory.

**`sanitizeMounts()` is the security edge.** A host bind punches straight through the per-instance
isolation that is the whole point of the replicator, so the server refuses the Docker socket and the
host paths that would hand a "deployment" the box (`/`, `/etc`, `/proc`, `/sys`, `/dev`, `/boot`,
`/root`, `/run`, `/var/run`, `/var/lib/docker`), requires absolute paths, blocks `..` traversal, and
requires the service to be a real one in the app's compose (so the override can't invent a phantom,
image-less service). Only these specific fields are exposed — deliberately **not** a raw compose
fragment, which would re-open `privileged`, `cap_add`, `network_mode`, or new services and dissolve
the isolation guarantee. Writes stay `replicator:write` + session-only and are audited with the
(re)deploy. Named volumes an operator adds are *not* removed on teardown (`docker compose down`
without `-v`), erring toward not destroying data.

### Seeing what actually got written

`GET /api/replicator/deployments/:id/env` resolves a deployment's environment **through the same
`buildEnvMap` call a redeploy makes** — same variables, same stored values, same revealed secrets and
extras — and labels every line with where it came from (`managed` / `compose` / `env_file` / `manual`
/ `extra`). The **Environment** button on a deployment row opens it.

This is the answer to "what did this instance actually get?", which the deploy form can only imply:
managed values are assigned at deploy time, env-file defaults are materialized, and a blank falls
back or doesn't depending on provenance. Resolving it through the real code path — rather than
re-deriving it for display — is the point: a preview that could disagree with the file would be worse
than none.

**Secrets are never echoed.** An entry's `value` is `null` when it's a secret; the response carries
the `vaultKey` instead. The vault's step-up-gated reveal stays the single audited path to plaintext —
a second, weaker door to the same value through a read-only screen would undercut it. The route needs
only `replicator:read`, which is safe precisely because of that.

**Drift check.** `GET …/env/drift` reads the `.env` actually on the host and compares it with what
Cerebro would write, so a hand-edit is visible *before* the next redeploy silently overwrites it. It
returns **key names only** — `onlyOnHost`, `missingOnHost`, `differing` — never host values, so it
can't become a side channel for reading secrets back off the box. ECS returns `available: false`
(no file to compare).

The host path comes from `gitStackEnvPath()`, exported from `DockerStackService` so the reader and
the writer derive it from the same validated logic instead of re-deriving it and silently comparing
against the wrong file.

**Repos with no compose file:** Cerebro generates one (`source-detect.ts`) and runs it through the
*same* introspector, so the variable form, per-instance image/name and port mapping work uniformly.
A repo with a `Dockerfile` gets a minimal wrapper (`build:` the repo, one parameterized port from its
`EXPOSE`). A repo with neither is matched against a few marker-file layouts, each built from an
inline Dockerfile (`dockerfile_inline`, Docker Compose 2.17+) on a stock base image:

| Layout | Detected by | Runs as |
|---|---|---|
| WordPress | `wp-includes/version.php` + `wp-config-sample.php` | `wordpress:php8.3-apache` with the repo copied in, plus a `mariadb:11` service; `WORDPRESS_DB_PASSWORD` required, uploads + DB in named volumes |
| Node | `package.json` with a `start` script | `node:22-alpine`, npm/yarn/pnpm by lockfile, `build` script if present, `PORT=3000` |
| PHP | `index.php` at the root | `php:8.3-apache` serving the repo root (no Composer install) |
| Static | `index.html` at the root | `nginx:alpine` serving the repo root |

If none of those match, introspection doesn't dead-end: it walks the repo (up to 4 folders deep,
skipping `node_modules`, `vendor`, build output and symlinks) for **starters** — compose files that
aren't at the root or are committed samples (`docker/docker-compose.yml`, `docker-compose.example.yml`,
`deploy/compose.prod.yaml`) and Dockerfiles anywhere (`docker/Dockerfile`, `Dockerfile.prod`,
`app.Dockerfile`). The register dialog lists them; picking one sets it as the app's compose path and
re-reads the repo. A picked compose file is used as-is. A picked Dockerfile gets a generated compose
that builds it: the build context is the Dockerfile's own folder when that folder has a project
manifest (`package.json`, `go.mod`, `requirements.txt`, …, i.e. a monorepo app), otherwise the repo
root (the `docker build -f docker/Dockerfile .` convention), and the port comes from its `EXPOSE`
(8080 if none). The same Dockerfile path can be typed straight into the compose path field. Only a
repo with no starters at all fails, with a message asking for a Dockerfile or compose file. At deploy
time the compose is regenerated from the current checkout and written to
`<stacksDir>/<project>/docker-compose.cerebro.yml` — beside `repo/`, not inside it — with
`build.context: ./repo`, so the `.env` (which holds the deployment's secrets) is outside the build
context and never lands in an image or a web root. It is also stored on the managed stack row, so
the Docker connector's own redeploy/rollback rewrites it. If the repo later commits a real compose,
the next deploy uses that instead. Generated-compose apps deploy to Docker hosts only; the ECS
builder does a plain `docker build` of the repo and can't follow an inline Dockerfile.

**Pasted compose (no repo):** the register dialog's *Paste compose* tab takes a compose file
directly, for apps that run prebuilt images. It is read by the same introspector (so
`${APP_HOST_PORT:-5055}`-style variables become the per-deployment form), stored on the app
(`ReplicatorApp.compose`, `gitUrl` null), and deployed as a plain compose stack: Cerebro writes it to
`<stacksDir>/<project>/docker-compose.yml` with the `.env` and its mounts/extra-env override beside it,
then runs `docker compose up -d --pull always`, so a redeploy pulls the newest image. A `build:` is
refused (there's no source to build from), relative bind mounts resolve to the deployment's own folder
on the host, and there's no commit to track, so the Git "update available" never fires for these apps.
Newer published images for them still show up: see [Update checks](#update-checks).
The pencil on the app card edits the pasted compose, then opens the schema review. Docker hosts only.

**A ref that doesn't exist** (most often the form's `main` default on a repo whose branch is
`master`, like WordPress) no longer triggers a full-history clone: introspection falls back to the
remote's default branch with a warning, and the register form switches its ref to it.

## Importing from Portainer (2026-11-30)

Stacks still deployed by Portainer can be imported as apps (compose, env and Git settings read
through a Portainer connector, relative binds resolved to real host paths). A running stack can
then be **adopted in place**: safety backup, data copied out of Portainer's folder, deleted in
Portainer, deployed here under the same name (same volumes and ports), with automatic rollback into
Portainer. See [portainer-import.md](portainer-import.md).

## Repos without a compose file (2026-10-30)

A repo doesn't need its own `docker-compose.yml`. When none is found, `source-detect.ts` generates
one and the register dialog shows it, with a note on what was assumed. Detection order:

| Repo has | Generated service(s) |
| --- | --- |
| `Dockerfile` | Builds it; publishes the first `EXPOSE`d port (default 8080) |
| `wp-includes/version.php` + `wp-config-sample.php` (WordPress core) | Repo copied over `wordpress:php8.3-apache` + a `mariadb:11` service; uploads and DB in named volumes. Set `WORDPRESS_DB_PASSWORD` per deployment. |
| `package.json` with a `start` script | `node:22-alpine`, installs with npm/yarn/pnpm by lockfile, runs `build` if present, `PORT=3000` |
| `index.php` | `php:8.3-apache` serving the repo root (Composer deps not installed) |
| `index.html` | `nginx:alpine` serving the repo root |

Anything else gets a clear error asking for a Dockerfile or compose file. At deploy time the
generated file is written to `<stack>/docker-compose.cerebro.yml` beside `repo/`, so the `.env`
stays out of the build context.

Limits: generated-compose apps deploy to **Docker hosts only** (ECS refuses them), and the inline
Dockerfiles need **Docker Compose 2.17+** on the host. Layout detection is a best guess; add a
preset in `source-detect.ts` for new repo types.

**Branch fallback.** If the requested branch doesn't exist (for example the form's `main` default
on a repo whose branch is `master`), Cerebro falls back to the repo's default branch, warns, and
fills it into the form, instead of attempting a full-history clone that times out.

## Deployment flow (the wizard)

1. **Pick the app** from the catalog, and a **name** for this deployment (→ compose project name,
   image tag, container name; sanitized, uniqueness-checked on the target).
2. **Pick the target** — a Docker connector instance (V1). Its SSH host IP is both the deploy target
   *and* the ingress forward host (per decision: the SSH host IP is always the host IP).
3. **Resolve variables** — a form generated from `VariableSpec[]`: plain fields prefilled with
   defaults; secret fields masked (blank secrets with a known pattern, e.g. a session secret, offer
   **"generate random"**); host-port fields prefilled with a **suggested free port** (see below).
4. **Ingress (optional)** — none / Cloudflare tunnel route / NPM proxy host, chosen **per published
   port**. Cerebro pre-fills `forward_host` = the target's SSH host IP and `forward_port` = the
   allocated host port; you supply the hostname (and pick a tunnel or a cert).
5. **Preflight check** — validate every chosen host port is free on the target (hard fail with the
   conflicting container named), `docker compose config -q` the rendered file, and confirm the
   ingress connector is reachable. This is the "error check when deploying" requirement.
6. **Deploy** — write secrets to the vault, assemble the env map, call `deployGit(env)`, then run
   the ingress operation(s). Record the `Deployment` row with its commit, ports, vault keys, and
   ingress references.

### Port allocation

Before suggesting/validating ports we ask the target what's already taken:
`docker ps --format '{{.Ports}}'` over the existing SSH transport (plus, optionally, listening
sockets) → the set of published host ports. Suggest the lowest free port at/above a per-app base;
**hard-fail preflight** if a user-chosen port is in that set. Cheap, uses `runSsh`, no new deps.

### Async deploys with live phases

The deploy request does only the **fast checks** synchronously — name uniqueness, port preflight,
required-value validation — so those errors surface immediately in the dialog. It then creates the
row (`pending`), stores the secrets, and hands the slow clone/build/`up` to a **background worker**
(`runDeployment`, fire-and-forget); the request returns right away and the dialog closes. The worker
streams **coarse phase markers** onto the row — *Queued… → Cloning… → Validating compose… → Building
images… → Starting containers…* — via a progress callback threaded into `deployGit`, and sets the
final `deployed`/`error` status + `lastMessage` when done. The page **polls every 2.5 s while any
deployment is in flight** so the phase + outcome update on their own; a settled page never polls.
Redeploy uses the same worker (`updating` status). Everything is logged: `replicator.<kind>_started`
+ the final `replicator.<kind>`/`_failed` audit events (Ship's Log) plus per-phase app-log lines.

No infinite hang: each SSH step has a raised, bounded timeout (`git` 5 min, `build` 30 min, `up` 10
min — the old flat 120 s could time out mid-build), so a stuck deploy always resolves to `error`.
Migration `0019_replicator_phase` adds the `phase` column.

## Secrets & lifecycle (vault)

The **encrypted vault is Cerebro's source of truth** for secret-role variables — Cerebro never
persists a secret in a Deployment row or anywhere in plaintext. Each is stored under a
deployment-scoped vault key and revealed only to assemble the `.env` handed to `docker compose` at
deploy time (the value necessarily lands in the stack's `.env` on the operator's own Docker host, as
compose interpolation requires — a derived artifact, not Cerebro's store; tightening its host-side
file mode is a hardening follow-up):

```
deployment:<deploymentId>:<VAR_NAME>     e.g. deployment:d_ab12:HRSOT_SESSION_SECRET
```

**Cleanup is a first-class requirement.** Deleting a Deployment removes its container/stack **and**
deletes every `deployment:<id>:*` vault key in the same transaction. Deleting an App refuses if it
still has Deployments (or cascades on explicit confirm), so no orphaned secrets are ever left
behind. A reconcile check can also sweep vault keys whose deployment no longer exists.

Non-secret variables are passed through the normal stack env (they already have safe defaults and
are fine on the host).

## Updates (notify + one-click, opt-in auto) — ✅ Phase 3 built

Each App tracks its deployed commit per Deployment (recorded by `deployGit`). An hourly
`UpdateCheckService` sweep resolves each repo's remote tip **Cerebro-side** via `git ls-remote`
(deduped per repo+ref, no clone, no host round-trip) and sets `updateAvailable` when the tip differs
from the deployed commit. UX: an amber **"update available"** chip + a highlighted one-click
**Redeploy** (re-runs `deployGit` with `pull`/`forceRebuild`, which clears the flag). A manual
**Check for updates** button forces a sweep; `GET /deployments/:id/check-update` re-checks one.

**Updating asks first.** The per-deployment Redeploy button opens a Confirm / Cancel dialog naming
the deployment, app, host (or ECS cluster) and, when an update is pending, the commit change
(`abc1234 → def5678`), so a stray click can't restart an app.

On the **rising edge** (not-available → available) the sweep records an audit event
`replicator.update_available` (target `app/project`, `meta` carries `deploymentId`,
`dockerInstanceId`, `project`, `from`/`to` commits). Because that lands on the timeline bus as a
`kind:'audit'` event, an **Automations** rule can *opt into* auto-redeploy: trigger on the audit
event (`textContains: "update available"`) → a `connector_operation` running the Docker connector's
`redeploy-stack` on that `project` (each deployment is a managed stack). Nothing auto-redeploys by
default.

### Update checks

"Is there an update?" has three independent answers, and the Replicator page shows all three
(2026-12-27):

| What changed | Who checks | How it shows | What Update does |
|---|---|---|---|
| **New commits** on the app's branch/tag | `UpdateCheckService` (hourly `git ls-remote`) | `updateAvailable`, amber **Update**, *See changes* link (compare view) | pulls the repo, rebuilds, recreates |
| **Newer published image** for a tag the stack runs (e.g. a new `ghcr.io/owner/app:latest`), or a **moved base image** for an image built on the host | Docker connector registry check (digest compare, 6 h cache), read from the Docker Fleet snapshot (`fleet-images.ts`) | `images.updates` (`pull` / `base`), amber **Update**, *Release notes* link from the image's OCI source label | the redeploy runs `compose up` with pull (and rebuilds builds), so the new image comes in |
| **Newer release tag** when the app is pinned to a version (`gitRef` = `v1.4.2`) | the same sweep lists the repo's tags (`git ls-remote --tags`) and stores the newest stable one in the same style on `ReplicatorApp.newerRelease` (migration `0085_replicator_newer_release`) | blue "v1.5.0 out" on the app and in the deployment panel, *Release notes* link, **Switch app to v1.5.0** | nothing on its own: switching changes the app's ref, then its deployments show Update |

A pinned image tag with a newer release in the same line (`postgres:16.2` → `16.4`) is listed as
`newer` for information only (it's a compose edit). Images the registry can't answer for (private
registries, since the check signs in anonymously) are listed as "couldn't check".

**Annotated tags.** `remoteCommit` asks for `<ref>` and `<ref>^{}` and takes the peeled commit
(`git-refs.ts` `pickRefCommit`). Before, an app pinned to an annotated tag compared the tag *object*
id with the deployed commit and showed "update available" forever. Exact branch names also win over
suffix matches (`main` vs `feature/main`).

**Right after an Update** the Fleet snapshot still describes the containers that were just
replaced. When the snapshot is older than the deployment's last change, `images` comes back
`pending` with no updates ("Checking the new images…"), and the page polls every 10 s (up to
3 minutes) until Fleet has looked at the new containers, about a minute. Before this, a finished
Update kept showing the old "newer image" until the page was reloaded.

**Check for updates** on the page runs the Git sweep and, on every Docker host that runs a
deployment, the connector's `check-image-updates` operation (skipping the 6 h cache), then refreshes
those hosts in the Fleet snapshot. Needs `connectors:action` for the image part.

**What's new links** open in a new tab and point at the most specific page Cerebro can build:
the compare view for new commits, the image's release notes, else the newer release's page.
Links are only built for GitHub, GitLab, Bitbucket, Gitea/Forgejo/Codeberg URLs (`repoWebLinks`);
SSH remotes and unknown hosts get none rather than a guess that might 404.

## Restoring a removed deployment

**Remove** stops the stack with `docker compose down` (never `-v`), deletes its routes, its stack folder on the host and its deployment record. Its **named volumes stay on the host**. Deploying the same app again under the **same project name on the same host** reattaches them, so the data comes back as long as the old settings come back too. A Postgres volume, for example, keeps the password it was created with. An app secret like `AUTH_SECRET` must also match, or sessions and anything the app encrypted with it stop working.

**Replicator → Recently removed** lists what can be put back, with **Restore** and **Forget**:

- **Snapshot** (removed after this feature). Remove first saves a `ReplicatorRemovedDeployment` row with the deployment's values, extras, mounts, ports (incl. moved hardcoded ports) and routes. Its secrets are copied in the vault to `removed-deployment:<snapshotId>:<NAME>`. If that save fails, nothing is removed. Restore deploys again with all of it and re-adds Cloudflare tunnel routes. NPM routes are listed for re-adding by hand, because their certificate choice isn't stored. The snapshot and its vault copies are then deleted.
- **Deploy history** (removed before snapshots existed, last 90 days). The Docker stack's `DockerStackRevision` rows survive a remove and hold the exact `.env` Cerebro wrote. A revision is offered when its stack is no longer managed on that host and no deployment or snapshot uses the project name. It must also match a registered app by git URL or pasted compose. Values, secrets, host ports and extra env come back. Extra env whose name looks secret goes to the vault. Extra mounts, moved hardcoded ports and routes are not in the `.env`, so the restore notes say to re-add them.

Each entry shows whether volumes labelled with its compose project are still on the host (one SSH `docker volume ls` per host). Restore is refused while a deployment or managed stack with that project name exists on the host. **Forget** deletes the snapshot (and its vault copies) or that stack's deploy history. It never touches the host's volumes.

API: `GET /api/replicator/removed`, `POST /api/replicator/removed/:id/restore`, `DELETE /api/replicator/removed/:id`. MCP: `list_removed_replicator_deployments` (replicator:read), `restore_replicator_deployment` (replicator:write). Migration `0063_replicator_removed_deployment`.

## Data model

```ts
interface App {
  id: string; name: string;
  gitUrl: string; gitRef: string;          // branch/tag
  gitPath?: string;                          // compose file path within the repo
  gitCredKey?: string;                       // vault kind='git' secret key
  variables: VariableSpec[];                 // snapshotted at register/refresh time
  usesGeneratedCompose: boolean;             // no compose in the repo; Cerebro generates one
  createdAt; updatedAt;
}

interface Deployment {
  id: string; appId: string; name: string;
  dockerInstanceId: string;                  // target connector instance
  values: Record<string, string>;            // non-secret resolved vars
  secretVars: string[];                       // var names whose values live in the vault
  ports: { service: string; hostPort: number; containerPort: number }[];
  ingress: DeploymentIngress[];
  deployedCommit?: string;
  status: 'pending' | 'deployed' | 'error' | 'updating';
  createdAt; updatedAt;
}

interface ReplicatorIngress {                // Phase 2
  kind: 'cloudflare' | 'npm';
  instanceId: string;                        // CF or NPM connector instance
  service: string; hostPort: number;         // which published port this fronts
  hostname: string;
  ref: string;                               // teardown handle: CF → the tunnel id
                                             // (route keyed by hostname); NPM → the proxy-host id
}
```

Migrations: `0016_app_replicator` (ReplicatorApp, ReplicatorDeployment) + `0017_replicator_ingress`
(ReplicatorIngress). Follow the `0014_git_stacks` precedent for git columns.

## Backend surface

`AppReplicatorModule` (`apps/server/src/app-replicator/`), registered in `app.module.ts`:

- `RepoIntrospectService` — shallow-clone (or fetch the single compose file) via the git transport,
  parse compose → `VariableSpec[]`.
- `PortAllocatorService` — query/validate host ports over SSH.
- `DeploymentService` — orchestrates: vault writes, env assembly, `deployGit`, ingress ops,
  row persistence, teardown (stack down + vault cleanup + ingress delete).
- `@Controller('api/replicator')` — CRUD for apps/deployments, `POST /:appId/introspect` (re-detect
  variables when the repo changes), `POST /deployments/:id/redeploy`, drift status.

RBAC: new `replicator:read` / `replicator:write` (admin; **never** a bearer scope — deploying runs
infra). Every deploy/teardown writes an audit event → shows up in Ship's Log.

## Frontend

- Route `/replicator` in `App.tsx` under `<RequirePerm perm="replicator:read">`; nav entry in
  `SidebarNav.tsx` — LCARS label **"App Replicator"**.
- **Catalog view** — app cards; "Register app" dialog (git url + ref + cred picker → introspect →
  review/adjust detected variables + secret flags).
- **Deploy wizard** — the 6 steps above, with the generated variable form, port suggestions, and the
  per-port ingress step.
- **Deployment detail** — status, ports, ingress links, update chip + Redeploy, logs (reuse the
  Docker connector's stack log stream), and Delete (with the vault-cleanup teardown).

## Phasing

- **Phase 1 — Catalog + deploy to Docker.** ✅ **Built.** Register app, introspect compose, generated
  variable form, vault secrets + lifecycle cleanup, port allocation/preflight, `deployGit`.
  *This alone delivers the POC use case.*
- **Phase 2 — Ingress wiring.** ✅ **Built.** Per published port, expose via a **Cloudflare tunnel
  route** or an **NPM proxy host**, driven through those connectors' own operations
  (`ConnectorInstanceService.runResourceOperationAwait` — CF `tunnel-add-route` is resource-scoped on
  the tunnel id; NPM `create-proxy-host` returns the proxy-host id). `forward_host` is auto-filled
  from the deployment's Docker host IP. Teardown removes the CF route (`tunnel-delete-route`) / NPM
  proxy host (`deleteResource('proxy_host', …)`) and runs automatically when the deployment is
  removed. Managed in a per-deployment **Ingress** dialog.
- **Phase 3 — Updates.** ✅ **Built.** Hourly `git ls-remote` sweep → `updateAvailable` flag + amber
  chip + highlighted redeploy (clears the flag); `replicator.update_available` audit/timeline event on
  the rising edge for an opt-in Automations auto-redeploy rule. Migration `0018_replicator_updates`.
- **V2 — AWS ECS target.** Build the image on a Docker host over SSH → push to ECR → run on Fargate,
  fronted by a **`cloudflared` sidecar** (reuses the existing CF `tunnel-add-route` ingress; no ALB).
  Introduces a `DeployTarget` seam so the Docker path is unchanged. Full design + phasing in
  [app-replicator-ecs-target.md](app-replicator-ecs-target.md).

## Delayed deletion

Confirming **Delete** on a deployment no longer tears it down. It starts a **3-minute hold**:
the row turns red with a live countdown ("Scheduled for deletion in 2:57 · by …"), a
**Cancel deletion** button and a **Delete now** link, and the app card shows an "N pending
deletion" chip even when collapsed. Cancel leaves the deployment exactly as it was; nothing on
the host has been touched during the hold.

- **Stored in the DB, not a timer** — `ReplicatorDeployment.deleteAt` (+ `deleteRequestedBy`,
  migration 0062). `DeletionHoldService` sweeps every 5 s and tears down rows whose `deleteAt`
  has passed. A Cerebro restart/redeploy during the hold doesn't lose it; if Cerebro was down when
  it ran out, the first sweep after boot deletes it. A teardown cut off mid-way by a restart (row
  left in `deleting`) is resumed.
- **Once the timer runs out** the row goes to status `deleting` and can no longer be cancelled;
  the teardown is the normal one (restore snapshot → ingress → stack → row), so a deletion that ran out is still restorable from Recently removed. If it fails, the row goes
  to `error` with the hold cleared, so Delete can be retried.
- **Delete again during the hold** keeps the original timer (no reset, no double delete).
- **While held**, Redeploy / Edit & redeploy / Add ingress are refused (UI and API) — cancel first.
- **Delete is refused while a deploy is running** (`pending`/`updating`).
- **API**: `DELETE /api/replicator/deployments/:id` starts the hold (`?now=true` skips it);
  `POST /api/replicator/deployments/:id/cancel-delete` cancels. MCP: `teardown_replicator_deployment`
  starts the hold, `cancel_replicator_deletion` cancels.
- **Audit**: `replicator.remove_scheduled`, `replicator.remove_cancelled`, then `replicator.remove`.
- **Length**: `REPLICATOR_DELETE_HOLD_SECONDS` env var (default 180, 0 = old immediate behaviour,
  max 3600). The confirm dialog's text says 3 minutes; the countdown always shows the real time.

## Safety & edge cases

- **Preflight before mutate** — port conflict, `compose config -q`, ingress reachability all checked
  before anything is created; failures are reported with the specific cause.
- **Bind-mount folders must exist** — deploy, redeploy and Edit & redeploy check every bind-mount
  host path over SSH (`[ -e path ]`, one command per host) *before* Compose stops anything. A
  missing path (typically a NAS share that didn't mount after a reboot) is refused with a 400 that
  names the path and says nothing was changed. Without this, Compose stopped the running container
  first and the new one then failed to create, leaving the app down. If the SSH check itself
  fails, the deploy goes ahead as before (`mount-preflight.ts`).
- **Atomic-ish teardown** — remove stack, delete vault keys, delete ingress; partial failures are
  surfaced and retryable, never silently left half-removed.
- **No stale secrets** — deployment deletion always sweeps `deployment:<id>:*`; App deletion is
  guarded on existing deployments.
- **Name collisions** — deployment name → sanitized compose project + container name + image tag,
  uniqueness-checked on the target host at preflight.
- **Secrets never on the command line** — reuse `deployGit`'s stdin-fed git credential + env file
  pattern; deploy output is `redact()`-ed.
