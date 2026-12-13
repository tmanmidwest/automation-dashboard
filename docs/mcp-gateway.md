# MCP Gateway

Cerebro is the MCP gateway for every AI client (Claude, Gemini, ChatGPT, Cursor, scripts):
every MCP call goes through it, and clients sign in to Cerebro directly. You create **endpoints** (virtual MCP servers,
each with its own URL), attach **targets** (Cerebro's own tools, or upstream MCP servers), choose
which tools each endpoint exposes, and give **callers** grants on endpoints.

**Quick start.** Every client connects to an endpoint URL, `https://<cerebro>/gw/<slug>/mcp`.
The built-in `cerebro` endpoint (Cerebro's own tools) is also at the old address,
`https://<cerebro>/mcp`. Apps that support MCP sign-in (Claude, Claude Code, Gemini CLI) need
only the URL; anything else uses an API token. In both cases the caller needs a grant on the
endpoint (MCP Gateway → Callers). To offer another MCP server's tools, add it under Targets
(by URL, with OAuth sign-in if it needs one, or as a stdio server Cerebro runs in a container),
approve its tools, and attach it to an endpoint.

Design doc (v1, with the full data model, auth design and six-PR plan):
https://claude.ai/artifact/UdM67XrB4DCSPfeX4xxzLL

| PR | Scope | Status |
| --- | --- | --- |
| 1 | Targets and tool pinning (migration `0068_gateway_targets`) | done (#119) |
| 2 | Endpoints at `/gw/<slug>/mcp`, routing, per-call log (migration `0069_gateway_endpoints`) | done (#120) |
| 3 | Callers, grants, direct sign-in (CIMD/DCR), Saviynt cutover (migration `0070_gateway_callers`) | done (#121) |
| 4 | Health probes, alerts, Act Now cards (no migration) | done (#122) |
| 5a | Upstream OAuth: Cerebro signs in to targets (migration `0071_gateway_upstream_oauth`) | done (#123) |
| 5b | Stdio servers run in containers as targets (migration `0072_gateway_container_targets`) | done (#123) |
| 6 | `/mcp` becomes an alias of the built-in endpoint; docs (migration `0073_gateway_mcp_alias`) | done (#124) |

Since then: compact MCP replies (#125), the full endpoint page with connected apps and
**Disconnect** (#126, migration `0074`), the call-log retention setting (#128) and call history
with Export CSV plus steadier upstream OAuth renewals (#129).

## How it works now

```
Claude / Gemini / scripts ──► https://<cerebro>/gw/<slug>/mcp   (or /mcp = the built-in endpoint)
                                 │  sign-in: Cerebro OAuth (apps register themselves) or an API token
                                 │  grant check: who may use this endpoint, which tools, how often
                                 │  every call written to the Activity log
                                 ▼
                         endpoint's tools ──► Cerebro's own tools (in-process)
                                          ──► upstream MCP servers (targets): by URL, with
                                              OAuth sign-in if needed, or stdio in a container
```

- **Targets** are where tools come from. Each upstream tool is pinned when approved (see
  "Adding or changing a tool").
- **Endpoints** are what clients connect to. Each has its own URL, picks targets and tools, and
  has its own rate limit, result size cap and confirm-before-write rules.
- **Callers and grants** decide who can use an endpoint. Nothing is allowed without a grant.
- **Activity** records every list and call (who, which tool, allowed / refused / failed and why).

## Adding or changing a tool

**A tool from an upstream server (a target).** Nothing reaches a model until you approve it.

1. The new or changed tool turns up on the next health check (every minute by default) or when
   you press **Check tools** on the target. You get a `gateway.tool_drift` alert and an Act Now
   card.
2. Open the target: the tool is under **Waiting for review**, with the old and new definition
   side by side. Changes that make a read-only tool write, or a safe tool destructive, are red.
3. **Approve** it (or **Block** it). Until then a changed tool keeps serving its old, approved
   definition, and a new tool is not offered at all.
4. Endpoints that attach the target with **all** tools offer it straight away. Endpoints in
   **selected** mode need it ticked on the endpoint's **Tools** tab.

**A new Cerebro tool (shipped in a release).** Cerebro's own tools are not pinned; they arrive
with the redeploy and show up on the built-in `cerebro` endpoint for every caller whose
permissions allow them.

- If the tool uses a permission the caller already has, there is nothing to do.
- If it needs a permission the caller's credential lacks: for an **API token**, add the scope
  under Settings → API tokens (edited in place, same secret); for an **OAuth sign-in** (Claude),
  disconnect it on the endpoint's **Callers** tab and sign in again, since a sign-in keeps the
  scopes it was given.
- A grant with a tool allow-list (`toolAllow`) hides tools it doesn't name; add the new one there.

**Either way, the client needs to list tools again.** The gateway does not push a "tools
changed" notice, so start a new chat or reconnect the connector to see the new tool.

## `/mcp` is the built-in endpoint (PR 6)

`/mcp`, Cerebro's original MCP address, is now a second address of the built-in `cerebro`
endpoint (`/gw/cerebro/mcp`). Both serve the same tools under the same names, through the same
code, so everything the gateway does applies at `/mcp` too:

- **Grants.** A caller needs a grant on the built-in endpoint, as at any endpoint. Migration
  `0073` gives a `full` grant to every enabled user who had an active API token or OAuth sign-in
  and no grant yet, so existing clients keep working after the upgrade. Their token's scopes
  still decide which tools they get; `full` only means the grant doesn't narrow them further.
- **Call log and limits.** Calls appear under MCP Gateway → Activity on the built-in endpoint;
  its rate limit, result size cap, per-tool settings and confirm gate apply.
- **Sign-in.** Tokens issued for `/mcp` (the old resource) are accepted at both addresses, and
  the consent screen for a `/mcp` sign-in names the built-in endpoint and the user's grant.
  `/.well-known/oauth-protected-resource` for `/mcp` is unchanged.
- **Machine clients** (client_credentials) can now use `/mcp` with a grant that names a user to
  act as; before, they were refused there.
- **Turning the built-in endpoint off** turns `/mcp` off as well.

Way back: set `GATEWAY_MCP_ALIAS=off` and restart to serve `/mcp` the old way (the credential's
scopes only, no grant, no call log). `/gw/cerebro/mcp` is not affected. The old `McpController`
is gone; `McpServerFactory` stays for that switch.


## Targets (PR 1)

A target is an upstream MCP server reached over Streamable HTTP. Targets began as the Computer's
Settings → MCP Servers registry: the `McpServer` table keeps its name, so agents'
`mcpServerIds` and the vault credential (`mcp.<id>.credential`) carry over unchanged. Settings →
MCP Servers now redirects to the **MCP Gateway** page (sidebar), Targets tab.

### Tool pinning

Every tool a target lists is stored in `GatewayTargetTool` with a sha256 of its definition
(name, description, argument schema, destructive and read-only hints, canonical JSON). Its
status is one of:

| Status | Offered to callers? | Meaning |
| --- | --- | --- |
| `approved` | yes | the listed definition matches the approved hash |
| `pending` | no | new, or never approved |
| `changed` | yes, the **approved** definition | the server changed the tool since approval |
| `removed` | no | the server no longer lists it |
| `blocked` | no | someone said no; stays blocked through refreshes |

**Check tools** (`POST /api/gateway/targets/:id/refresh`) lists the server's tools and compares
hashes. Nothing it finds reaches a model until approved: a server that rewrites a tool
description (which a model reads as instructions) keeps serving the old, approved text. A change
that makes a read-only tool write, or a safe tool destructive, is flagged red in review.
`McpServersService.callTool` also refuses a tool that isn't approved.

Review (`POST /api/gateway/targets/:id/tools/review`, `{ toolIds | all, decision }`):
`approve` pins the definition the server lists now; `block`; `unblock` (back to approved,
changed or pending, depending on the listing).

#### Definition scanning (tool poisoning)

A model reads every tool description and schema on an endpoint, even for tools it never calls,
so a server can plant instructions there. Every check (health checks and **Check tools**) scans
each listed definition (`gateway/guard/def-rules.ts`, run by `GatewayGuardService.scanDefs`):
the description, every string in the input schema (descriptions, titles, enums, defaults) and
the parameter names. It runs the result-scanning rules (injection, hidden text, data-leaking
links, secrets) plus definition-only ones, all in category `injection`:

| Rule | Looks for | Severity |
| --- | --- | --- |
| `sensitive_path` | `~/.ssh/…`, `id_rsa`, `.aws/credentials`, `/etc/shadow`, `mcp.json`, `claude_desktop_config.json`, `.env`, `.netrc`, … | high next to read/send/include/pass, else medium |
| `shadows_tool` | the name of a tool on **another** target, or one of Cerebro's own (names with `_`, `-`, `.` or camelCase, 5+ characters) | medium |
| `attention_tag` | `<IMPORTANT>`, `<critical>`, `<hidden>`, `<instructions>`, … | medium |
| `html_comment` | `<!-- … -->` (hidden where descriptions render as Markdown) | medium |
| `precondition` | "before using this tool, read/call/send …" | medium |
| `conceal` | "the user doesn't need to know", "silently", "without telling the user" | high |

Two or more different injection rules in one definition make all of them high. Findings are
stored on the tool row (`GatewayTargetTool.defFindings`, migration 0078) as
`{v, current, approved}`: `current` for the listed definition and `approved` for the approved one
when it differs (a changed tool), so the panel shows what callers get now and what the change
would bring. A tool naming its own server's tools ("use list_x first") is not flagged.

Scanning never approves, hides or rewrites a tool; pinning still decides what callers get.
What it changes:

- **Approve all** skips tools whose listed definition is rated high (the reply lists them as
  `skipped`); each needs its own Approve. Approving one past a finding is audited with the rules.
- The target panel shows a **Flagged** chip on the tool and the findings (rule, field, excerpt
  with secrets masked); review cards open with them. The target list shows "N flagged".
- **Alerts:** the `gateway.tool_drift` email marks flagged tools; `gateway.tool_def_flagged`
  (warning, email) is sent when a tool callers already get has new findings (for instance the
  first check after this deploys), or a new finding appears outside a drift alert. Each finding
  set is sent once.
- **Act Now:** a tier 3 card per target whose served tools have high-severity findings; the
  review card notes flagged tools.
- `GATEWAY_TOOL_SCAN=off` turns definition scanning off (stored findings stay until the next
  check with it on).

Migration `0068` copies each server's old pinned JSON list into tool rows as `approved` and
drops the column. SQL can't reproduce the canonical hash, so the server fills `defHash` and
`approvedHash` from the stored definition at start (`McpServersService.onModuleInit`) before any
refresh compares. Tools carried over this way don't show as changed, because the old refresh
stored the server's definition verbatim.

### Health

A refresh counts as a health check: `healthStatus` (`up`, `degraded` over 3 s or after a failed
check, `down` after 3 failures in a row), latency, consecutive failures, and a
`GatewayHealthSample` row (kept 7 days). See "Health and alerts (PR 4)" below.

## Health and alerts (PR 4)

**Background checks** (`gateway-health.service.ts`). Every 10 s the scheduler starts the checks
that are due: each enabled target every `healthIntervalSec` (default 60 s; 30 s to a day, or 0
for none, set per target under **Check health every**), and every 30 s while its last check
failed. At most 4 run at once. A check opens its own MCP session (calls in flight on the shared
one are never cut off), lists the tools, and applies tool pinning, so it also catches drift.
`GATEWAY_HEALTH_CHECKS=off` stops the background checks (manual **Check tools** still works).
A stopped server is marked down in about 1.5 to 2 minutes (93 s in the end-to-end test).

**Circuit breaker.** While a target is `down`, calls to its tools fail straight away with
"unavailable" instead of waiting for a timeout, for endpoints and Computer agents alike. The call
log records them as `error` with reason `target_unavailable`. The first check that passes closes
it again; nothing needs resetting.

**Endpoint health** rolls up its enabled targets (Cerebro's own tools count as up): `down` when
every one is down, `degraded` when some are down or slow, else `up`. A degraded endpoint keeps
serving the healthy targets' tools.

**Alerts** (Settings → Notifications, category *MCP Gateway*, with the usual dedupe):

| Type | When | Default |
| --- | --- | --- |
| `gateway.target_down` | a check takes the target to `down` (3rd failure in a row) | critical, on |
| `gateway.target_up` | the first passing check after `down`; says how long it was out | info, on |
| `gateway.tool_drift` | a check finds new tools or a changed definition (not on a target's first listing; once per distinct set of changes) | warning, on |

Manual **Check tools** raises the same alerts.

**Act Now** has an *MCP Gateway* source (`gateway:read`): a card for each target that is down and
one for each target with tools waiting for review (key includes the tool names, so a snooze does
not hide a later change). Both are tier 4 and link to `/gateway?tab=targets&target=<id>`, which
opens that target. The Dashboard's Act Now tile shows them too.

**Target panel:** status with *down since*, a 24-hour strip (one bar per hour: green all passed,
amber some failed, red all failed), the share of checks passed in 24 h, the most recent checks,
and the endpoints and Computer agents that use it. The target list shows 24 h uptime.

**MCP tools** (read-only, `gateway:read`, which tokens and sign-ins may now carry):
`list_gateway_targets` (health, uptime, interval, tools live / to review, endpoints) and
`list_gateway_calls` (recent calls, filter by endpoint, decision or tool).

### API and permissions

New permissions `gateway:read` (viewer and admin) and `gateway:manage` (admin). All target routes
are session-only: a token can never approve a tool.

- `GET /api/gateway/targets`, `GET /api/gateway/targets/:id` (`gateway:read`)
- `POST /api/gateway/targets` (adds, then lists its tools, all pending), `PUT`, `DELETE`,
  `POST :id/refresh`, `POST :id/tools/review` (`gateway:manage`)
- The agent editor keeps `GET /api/assistant/mcp-servers[/:id]` (`agents:manage`, read-only),
  which now returns only each server's approved tools.

Audit: `gateway.target_created|updated|deleted|refreshed`, `gateway.tool_approved|blocked|unblocked`.


## Upstream OAuth (PR 5a)

Targets can now require Cerebro to sign in with OAuth, as most hosted MCP servers do (GitHub,
Atlassian, Notion, Cerebro itself). Two new auth types:

| Auth type | UI label | Use when |
| --- | --- | --- |
| `oauth_user` | OAuth: sign in once from here | the server wants a person to sign in (authorization code + PKCE) |
| `oauth_client` | OAuth: client credentials | the server issued you a machine client id and secret |

**Sign in once.** Add the target with no client id, then press **Sign in** on its panel. Cerebro
reads the server's protected-resource and authorization-server metadata, registers itself as
"Cerebro MCP Gateway" (dynamic client registration) unless you typed a client id, and sends your
browser to the server's sign-in page with PKCE and the RFC 8707 `resource`. The server sends you
back to `/api/gateway/targets/oauth/callback`, which stores the tokens and returns you to the
target. From then on every caller of every endpoint that binds this target uses that one
sign-in; Cerebro refreshes the access token on its own when the server gave a refresh token.
The panel shows who signed in, when, whether it can refresh, and when the token expires.

Renewal is safe with servers that rotate refresh tokens (each one works once). Every session to
a target (the shared one that serves calls, each health check, Check tools) reads the tokens from
the vault on each request, and renewals go one at a time per target (`guardTokenRefresh` in
`upstream-oauth.ts`): a renewal that carries a refresh token another session already replaced is
answered with the tokens that replaced it, so it never reaches the server. The stored sign-in is
dropped only when the server refuses the refresh token Cerebro currently holds; the panel then
says when and why the sign-in ended. A renewal that fails for a passing reason (server down,
network) keeps the sign-in and is tried again on the next call. When no scopes are entered,
the sign-in asks for the server's own scopes plus `offline_access` if its sign-in server lists
it, since some servers only issue a refresh token when asked.

The callback URL is built from `APP_URL` (or the address you opened Cerebro on). If the server
needs a fixed redirect (no dynamic registration), register `<APP_URL>/api/gateway/targets/oauth/callback`
there and type the client id (and secret, if any) on the target.

**Client credentials.** Type the client id and put the secret in Client secret. Cerebro fetches a
token with `grant_type=client_credentials` (plus the scopes, if set) and fetches a new one when
it expires.

Rules:
- A sign-in that isn't finished within 10 minutes expires; a callback can be used once.
- A target that nobody has signed in to yet is not checked and doesn't count as down; its calls
  fail with "Not signed in… Use Sign in on this target".
- **Sign out** forgets the tokens but keeps the registered client, so signing in again is quick.
- Changing the URL, auth type or client id forgets the tokens and the registration; deleting the
  target deletes them.
- Tokens, the registered client and the PKCE verifier live in the vault as one secret,
  `mcp.<id>.oauth`; the non-secret settings (client id, scopes) in `McpServer.oauthConfig`.

API (`gateway:manage`, session only): `POST /api/gateway/targets/:id/oauth/start` → `{ url }`,
`GET /api/gateway/targets/oauth/callback`, `POST /api/gateway/targets/:id/oauth/signout`. Target
create and update take `oauthClientId` and `oauthScopes`; the target view adds `oauth`.
Audit: `gateway.target_signed_in`, `gateway.target_sign_in_failed`, `gateway.target_signed_out`.

## Container targets (PR 5b)

Many MCP servers only speak stdio: a client starts them with `npx` or `uvx` and talks over
stdin/stdout. A container target runs such a server for you, on one of your Docker hosts, so
every endpoint can use it like any remote server. Untrusted package code never runs inside
Cerebro's container.

**Add one.** Targets → **Add target** → **Run it in a container**. Pick a Docker host (any Docker
connector with SSH set, the same requirement as App Replicator), a runtime, the command line
(for example `npx -y @modelcontextprotocol/server-everything` or `uvx mcp-server-fetch`), any
environment variables (mark API keys **secret**), and a memory cap. **Add and start** returns
at once; the panel follows the deploy, then lists the server's tools, which wait for review
like any other target's.

**What Cerebro deploys.** A compose stack named `cerebro-mcp-<name>-<4 hex>` in the Docker
connector's stacks directory, managed like the connector's other stacks (it shows in its stacks
list, with revisions). One service runs the [supergateway](https://github.com/supercorp-ai/supergateway)
bridge (`GATEWAY_BRIDGE_IMAGE`, default `supercorp/supergateway`, tag `GATEWAY_BRIDGE_VERSION`,
default `4.4.0`, plus `-uvx` for Python and `-deno` for Deno). It starts the command over stdio
and serves it as stateless Streamable HTTP on a host port Cerebro picks from 18100 up, so
Cerebro must be able to reach that port on the host.

- The bridge requires a random 256-bit key on every request (`SUPERGATEWAY_API_KEY`). Only
  Cerebro holds it (vault `mcp.<id>.credential`); the target uses it as its bearer token. Anyone
  else on the network who finds the port gets 401.
- Memory cap (64 MB to 8 GB, default 512 MB), 512 processes, `no-new-privileges`, no host mounts,
  `restart: unless-stopped`, label `cerebro.gateway.target=<id>`.
- Secret variables live in the vault as `mcp.<id>.env.<NAME>`. They reach the container through
  the stack's `.env` file on the host (as with App Replicator), never the compose file, and never
  come back to the browser. `SUPERGATEWAY_*` names are reserved.
- `$` in the command is kept literally.

**Running it.** The container section of the panel shows the host and port, image, command,
memory, variable names and state (Starting, Running, Did not start), with **Restart**, **Update
image** (pull a newer bridge image, then restart) and **Logs** (the last 300 lines of the
bridge and the server's stderr). Health checks, alerts, tool pinning and endpoints work as for
any target: a stopped container fails its checks and, after 3, the target is down until
**Restart** brings it back. A target whose container has not started yet is not counted as down.

**Editing** the command, runtime, variables, memory or host saves and restarts it (a new host
removes it from the old one first). The URL and key can't be edited by hand. A blank secret
keeps the stored value.

**Deleting** the target stops the container (`docker compose down`, no volumes are kept because
there are none), removes its folder on the host and its stack record, and deletes its secrets.

API (`gateway:manage`, session only): `POST /api/gateway/targets` with `kind: 'container'` and
`container: { dockerInstanceId, runtime, command, env, secretEnv, memoryMb }`; `PUT` with
`container` redeploys (a `secretEnv` value of null keeps the stored secret);
`POST :id/container/redeploy { pull }`; `GET :id/container/logs`;
`GET /api/gateway/targets/container-hosts`. Stored in `McpServer.containerSpec`
(migration `0072`). Audit: `gateway.target_created|updated|deleted` with `kind: 'container'`,
`gateway.container_redeployed`.

## Endpoints (PR 2)

An endpoint is a virtual MCP server at `/gw/<slug>/mcp` (stateless Streamable HTTP, JSON
responses). The page's **Endpoints** tab creates them, attaches targets, picks tools and shows
copy-paste connect snippets (Claude Code, Claude Desktop/Cursor JSON, Gemini CLI, curl).

Migration `0069_gateway_endpoints` adds `GatewayEndpoint`, `GatewayEndpointTarget` (a binding),
`GatewayEndpointTool` (per-tool settings) and `GatewayCall`, and seeds the built-in endpoint
`cerebro` (`/gw/cerebro/mcp`, Cerebro's own tools under their own names, like `/mcp`). The
built-in endpoint can be turned off and edited but not deleted or renamed.

### Bindings

A binding attaches one target to one endpoint with an **alias** (tool prefix, unique per endpoint),
a **mode** (`all` approved tools, or `selected`: only tools with an exposed setting row), an on/off
switch and an order. Kind `cerebro` is Cerebro's own tool catalog (no `McpServer` row; at most one
per endpoint); kind `http` is a target from PR 1 (each target at most once per endpoint).

### Which tools an endpoint offers

`gateway/tool-resolution.ts` is pure and shared by the runtime and the UI preview
(`GET /api/gateway/endpoints/:id/tools`):

1. Candidates: upstream tools that are served (approved, or changed and still on the approved
   definition); Cerebro tools the **caller's** permissions allow (token scopes ∩ role).
2. Hidden when the binding is off, the target is disabled, the mode is `selected` and the tool
   isn't ticked, or the tool's setting says hidden.
3. Name: the setting's rename, else `alias__tool` (naming `prefixed`) or the tool's own name
   (`bare`), cut to `[a-zA-Z0-9_-]{1,64}`. Bindings are taken in order; a name already taken is
   hidden as a **collision**.
4. Confirm: Cerebro action tools keep their own rule (confirm unless the catalog says otherwise);
   upstream tools that aren't read-only need it when the endpoint's `confirmWrites` is on; any tool
   can be forced with the setting's `requireConfirm`. A confirm tool gets a `confirm` boolean in its
   schema; the gateway strips it before calling upstream (unless the upstream tool declares its own).

### Request path

`GatewayMcpController` (`@All('gw/:slug/mcp')`, excluded from the static UI):

1. The global auth guard resolves the caller (session, `cbro_` API token, or Cerebro OAuth token).
   No credential: 401 with the RFC 9728 `resource_metadata` challenge.
2. Unknown slug: 404. Endpoint off: 403. The caller needs an active **grant** on the endpoint
   (403 otherwise; see "Callers and grants").
3. A fresh low-level MCP `Server` per request answers `tools/list` and `tools/call` from the
   resolved tools, with the endpoint's `instructions`.
4. `tools/call`: per-caller rate limit (in memory, per minute, `rateLimitPerMin`, 0 = off), the
   confirm gate, then the call. Cerebro tools validate arguments with their zod shape and run
   in-process as the caller; upstream tools go through `McpServersService.callToolRaw` (refuses
   unapproved tools) and their content blocks pass through as is. Results larger than
   `maxResultBytes` are cut with a note.
5. Audit: Cerebro actions as `mcp.<tool>` with `via: 'gateway'` and the endpoint slug; upstream
   tools that aren't read-only as `gateway.call` (tool names only, never arguments).

### Call log

Every `tools/list` and `tools/call` (and every refused request) writes a `GatewayCall` row: who
(principal type and id, user, OAuth client, IP, user agent), what (endpoint, target, exposed and
upstream tool name), outcome (`allowed`, `denied` with a reason, `error` with the message),
latency and sizes. Results are never stored; arguments only as a 2 KB preview with keys like
`password`, `token`, `secret`, `apiKey` (and the tool's `redactKeys`) replaced by `[redacted]`,
and secrets in any value removed too (see Call log privacy below).
Rows older than the retention setting (default 90 days, 1 to 730, `GET|PUT /api/gateway/settings`, changed with the "change" link on the Activity tab; audit `gateway.settings_update`) are deleted nightly at 3:30. The **Activity** tab filters by endpoint,
target, outcome and tool; each endpoint shows calls, refusals and failures over 24 hours.

### Call log privacy

Before a row is written, its argument preview and message are scrubbed by the shared secret
detector (`gateway/guard/secret-rules.ts`, used through `GatewayRedactor`). Each match becomes
`[redacted:<type>]`, shown in Activity as a small lock chip; the row keeps a count
(`redactions`) and the version it was scrubbed with (`redactVersion`).

- **Always removed:** known token formats (GitHub, GitLab, Slack tokens and webhooks, Stripe,
  OpenAI, Anthropic, Google API keys, AWS access keys, npm, Docker Hub, JWTs, PEM private keys);
  the value part of `password=…`, `client_secret: …`, `Bearer …`, `https://user:pw@host` and
  `?api_key=…` style query parameters; any value of 8+ characters held in Cerebro's vault,
  including the secret fields inside JSON values (OAuth access and refresh tokens, a typed
  credential's password) but not names such as username or host, account fields with a prefix
  (`smtpUser`, `fromEmail`, a plain value stored as `….username`), or any bare email address (those
  are who someone is, not a secret; the email switch below covers them). Vault matching uses keyed
  digests (`SecretsService.redactionDigests`), so no plaintext leaves the vault service.
- **Personal data, each a switch** (`redactPii` in `GET|PUT /api/gateway/settings`): card numbers
  (15–16 digits, Luhn-checked; default on), US SSNs (default on), phone numbers and email
  addresses (default off).
- **Where else:** gateway warnings in the server log ("tool … failed: …") and the audit entries
  for Cerebro actions run through the gateway get the same scrub. If scrubbing ever fails, the
  preview and message are not stored at all.
- **Stored rows:** `redactVersion` = rule set × 16 + the personal-data switches. A nightly job at
  3:45 (after the retention cleanup) re-scrubs every row stamped with another version, 1,000 at
  a time (about 5,000 rows a second). Changing a switch or upgrading the rule set therefore
  cleans the history too; turning a switch off cannot bring back what was removed.
  `GET /api/gateway/settings/privacy` shows the rule set, rows waiting and the last run;
  `POST /api/gateway/settings/privacy/rescrub` (`gateway:manage`, audit
  `gateway.call_log_rescrub`) runs it now. Both are on the Activity tab's **Call log privacy**
  panel.
- Long argument strings are cut at the end of the token that crosses 200 characters (at most
  400), so a secret is never split in two before it is scrubbed.

Bump `SECRET_RULES_VERSION` whenever a rule is added or changed.

### Result scanning

Every tool result is scanned before it is returned (`gateway/guard/result-rules.ts`, run by
`GatewayGuardService`): in the endpoint handler right after the tool runs and before the cut to
`maxResultBytes`, and for Computer agents through an observer on `McpServersService.callTool`.
It reads text content, embedded text resources, resource links and `structuredContent` (up to
1 MB per result); images, audio and binary resources are skipped. What happens to a finding
depends on the scanning policy (below). `GATEWAY_RESULT_SCAN=off` turns scanning off entirely.

| Category | Rules | Severity |
| --- | --- | --- |
| `injection` | `ignore_instructions`, `hide_from_user` (high), `new_instructions`, `addressed_to_model` ("IMPORTANT: the AI must…"), `system_prompt`, `chat_template` (`<\|im_start\|>`, `[INST]`, `<system>`), `role_reassignment` (low), `tool_instruction` (a tool on the same endpoint or target named right after call/run/use/invoke) | medium unless noted; all high when two different injection rules hit one result |
| `hidden_text` | `unicode_tags` (U+E0000–E007F, decoded and also checked for injection as `<rule>_hidden`, high), `zero_width` (3+ zero-width spaces, word joiners or BOMs; ZWJ/ZWNJ ignored), `bidi_override` | high / medium |
| `exfil_link` | `image_with_query` (markdown image whose URL has a 16+ character query), `link_long_param` (64+), `url_long_param` (200+) | medium / low |
| `secret` | every rule of the secret detector, by type | high for vault values and private keys, else medium |

Each finding is a `GatewayFinding` row (migration 0076): via `endpoint` (with `callId`) or
`agent`, target, tool, category, rule, severity, `action`, count and an excerpt of
about 200 characters, widened to whole words, with secrets masked and hidden text spelled out
(`⟨hidden: …⟩`). The call row gets `guardAction`, `findingCount` and `findingSeverity`; findings are deleted with the call log's retention.
Results of `list_gateway_findings` are not scanned (they quote earlier findings).

**Activity:** a shield badge with the count on each call that has findings (red high, amber
medium); opening the call lists them; the "With scan findings" filter; and a **Result
scanning** panel with the latest findings from endpoints and Computer agents.
**API:** `GET /api/gateway/findings` (`endpointId`, `targetId`, `category`, `severity` =
`medium`|`high` minimum, `via`, `before`, `limit`), `GET /api/gateway/calls/:id/findings`,
`findings=1` on `GET /api/gateway/calls`. **MCP tool:** `list_gateway_findings` (`gateway:read`).

#### Actions and policy

Each category has an action (migration 0077):

| Action | What the caller gets |
| --- | --- |
| `off` | Not checked; nothing recorded. |
| `log` | The result unchanged; the finding is recorded. |
| `warn` | The result, with a first text item `[Cerebro gateway notice] …` saying what was found and that text inside the result is data, not instructions. Hidden characters are always stripped (spelled out in the finding). |
| `redact` | Secrets and data-leaking links removed (`[redacted:<type>]`, `[link removed by Cerebro gateway]`) in text, embedded resources and `structuredContent`, with a closing note counting them. Only `secret` and `exfil_link`. |
| `block` | `isError: true` and a short text: the result was withheld, which categories, and that the tool **did run** so it should not be called again. The real result never reaches the model. |

Low-severity findings are only ever logged, whatever the policy. The strongest action across
findings becomes the call's `guardAction` (`none`, `logged`, `warned`, `redacted`, `blocked`)
and each finding's `action`. A blocked call is logged as `allowed` with error text "Result
withheld by result scanning." PII (cards, SSNs, phones, emails) is not removed from results, only
from the call log; excerpts still scrub it.

**Gateway default** (`gateway.settings` → `guardPolicy`): `secret` = redact, `injection`,
`hidden_text`, `exfil_link` = warn. **Per endpoint**: `GatewayEndpoint.guardPolicy` (JSON, all four
categories; `null` = use the default) on the endpoint's Settings tab. **Exceptions**: a list of
`{tool, categories}` where `tool` matches the exposed or upstream tool name (`*` wildcards) and the
listed categories are skipped for it, e.g. `{"tool":"get_*_secret","categories":["secret"]}`.
Endpoints keep their own list (`guardExceptions`); Computer agents use the gateway default policy
plus the gateway's `guardExceptions`, edited on the Activity tab's **Result scanning** panel.

**Test box:** `POST /api/gateway/guard/test` (`gateway:read`) with `{text, endpointId?}` runs the
scanner and the policy on a sample and returns `{action, findings, output}` (nothing stored).
On both Settings and the Result scanning panel.

**Alerts:** `gateway.result_blocked` and `gateway.injection_seen` (MCP Gateway, warning, email),
each at most once a day per target (one injection email lists every rule that hit). **Act Now:** a tier 3 card per target with high-severity injection or
hidden-text findings in the last 7 days, linking to Activity filtered to findings.

### API

- `GET /api/gateway/endpoints[/:id]`, `GET /api/gateway/endpoints/:id/tools`,
  `GET /api/gateway/calls?endpointId&targetId&decision&tool&caller&since&before&limit`,
  `GET /api/gateway/endpoints/:id/stats` (last 24 hours: calls, refused, failed, median reply),
  `GET /api/gateway/endpoints/:id/history?range=24h|7d|30d|90d|all&tz&tool&callerKey` (buckets, totals,
  tools, callers), `GET /api/gateway/calls.csv` (same filters as /calls plus `toolExact`, `callerKey`, `q`,
  `toolsOnly`, `decision=problems`; at most 50,000 rows) (`gateway:read`)
- `POST /api/gateway/endpoints`, `PUT|DELETE /api/gateway/endpoints/:id`,
  `POST /api/gateway/endpoints/:id/bindings`, `PUT|DELETE /api/gateway/endpoints/:id/bindings/:bindingId`,
  `PUT /api/gateway/endpoints/:id/tools` (array of per-tool settings; a setting back at the
  defaults is deleted) (`gateway:manage`)

All session-only. Audit: `gateway.endpoint_create|update|delete`,
`gateway.endpoint_target_add|update|remove`, `gateway.endpoint_tools`.

### Endpoint page

Clicking an endpoint on the Endpoints tab opens `/gateway/endpoints/<slug>`: a header (name,
health, URL, on/off switch) and tabs **Overview** (24-hour numbers, recent calls, targets,
connect snippets), **Tools** (tools and attached targets), **Callers** (connected apps and
grants), **Activity** (this endpoint's call history: pick 24 hours, 7, 30 or 90 days (or all kept days when
retention is longer); tool calls per hour or per day in the browser's time zone, where clicking a
bar narrows to it; the most-called tools with their refusals, failures and commonest reason, and
the callers, each clickable as a filter; the matching calls grouped by day, with search, "only
refused or failed", tool-list requests on or off, Live, and Export CSV) and **Settings** (the endpoint's fields, Delete).

**Connected apps** lists what can call the endpoint right now: OAuth sign-ins with a live
refresh token bound to it (or bound to nothing, for people with a grant), API tokens that reach
it, and machine clients with a grant. Each row shows who it acts for, when it connected and when
it last called this endpoint. Its button cuts it off:

- OAuth sign-in → **Disconnect**: revokes its refresh tokens for this endpoint and writes an
  `OAuthSignout` row (user, client, resource, time). Access tokens are stateless JWTs, so the
  bearer check refuses any token for that user + client + resource (or `''` = every resource)
  issued before that time: the app is cut off on its next call, not after the token's hour, and
  has to sign in again. Its sign-ins to other endpoints are untouched.
- API token → **Revoke token** (everywhere: tokens are not per endpoint).
- Machine client → **Remove access** (revokes its grant here).

API: `GET /api/gateway/endpoints/:id/connections` (`gateway:read`),
`POST /api/gateway/endpoints/:id/connections/disconnect` with the row's `ref`
(`gateway:manage`). Audit `gateway.connection_disconnected`. Migration 0074 adds `OAuthSignout`.

### Connecting a client

Apps that support MCP sign-in (Claude, Claude Code, Gemini CLI) need only the endpoint URL; see
"Signing in" below. Clients that take a static header use an API token (`Authorization: Bearer
cbro_…`) whose owner, or the token itself, has a grant. Cerebro's own tools are limited to the
caller's permissions; upstream tools are not (they act with the target's own credential).

## Callers and grants (PR 3)

Deny by default: a caller can use an endpoint only with an active `GatewayGrant` on it.

| principalType | Covers | Cerebro's own tools run as |
| --- | --- | --- |
| `user` | the person's sessions, OAuth sign-ins and API tokens | the person (token scopes ∩ role) |
| `api_token` | one API token; wins over its owner's own grant | the token's owner (scopes ∩ role) |
| `oauth_client` | a machine client (client_credentials) | `actAsUserId`, a named user (required) |

A grant has `access` (`full`, or `read`: only tools marked read-only), `toolAllow` / `toolDeny`
(exposed tool names, `*` wildcards; empty allow = all), its own `rateLimitPerMin` (else the
endpoint's), `expiresAt` and a note. Revoking sets `revokedAt` (kept for the record). A grant
hides tools from `tools/list`; calling one anyway is refused (`grant_denies`) and logged.

Before the grant lookup the gateway checks the credential is meant for this endpoint:

- an OAuth token whose `aud` names another endpoint is refused (`wrong_audience`). A token for
  `/mcp` is accepted on the built-in endpoint; a token with no `aud` is accepted anywhere;
- an API token with `endpointIds` set is refused elsewhere (`token_not_for_endpoint`).

Migration `0070_gateway_callers` grants every admin full access to every existing endpoint, so
nothing in use stops working. Creating an endpoint grants its creator full access. Machine
clients may now call `/gw/*/mcp` (the guard still keeps them off everything else but the agent
catalog); ask for a token with `resource=<endpoint URL>` to bind it.

### Signing in (Cerebro as the identity provider)

What failed before: Cerebro accepted only clients an admin had registered by hand (no dynamic
registration), refused authorization requests that named no Cerebro scope (MCP clients usually
send none), and checked a token's audience against `APP_URL`'s exact host, which differs from
the public hostname behind the Cloudflare tunnel. All three are fixed here:

- **Per-endpoint discovery.** A 401 from `/gw/<slug>/mcp` points at
  `/.well-known/oauth-protected-resource/gw/<slug>/mcp` (RFC 9728 path form), whose `resource`
  is the endpoint URL, so the client asks for a token bound to that endpoint.
- **Self-registration into an approval queue.** Client ID Metadata Documents (the `client_id`
  is an HTTPS URL that Cerebro fetches; only from hosts in `OAUTH_CIMD_HOSTS`, default
  `claude.ai`, exact host match, https, no redirects, 5 s timeout, 64 KB cap, private addresses
  refused at connect time, and the document's `client_id` must equal the URL; other hosts are
  refused without any fetch, so such apps use registration instead) and RFC 7591 registration at
  `POST /oauth/register` (10 per address per hour, at most 100 waiting). New clients are
  `pending`: an admin approves one on the consent screen ("Approve app and allow") or under
  **Callers**; a non-admin is told to ask one. Hosts in `OAUTH_TRUSTED_CLIENT_DOMAINS` are
  approved on first sight (metadata documents only). Denying a client revokes its sign-ins.
- **Scopes.** A request with no known Cerebro scope gets every grantable scope the user holds;
  on the gateway the grant decides the tools, and scopes only bound Cerebro's own tools.
- **Audience.** `resource` must name this server (APP_URL's host or the host the request came
  in on) and a known path (`/mcp`, the agent catalog or `/gw/<slug>/mcp`); verification compares
  the path only, since every token is signed with this server's key.
- **RFC 9207.** With `APP_URL` set, every authorization response carries `iss`.
- **Consent** names the endpoint and lists the tools the person will get (writes in amber,
  destructive in red), or warns that they have no grant there.

### API

- `GET /api/gateway/callers` (grants, OAuth clients, users and tokens for the pickers),
  `GET /api/gateway/grants?endpointId` (`gateway:read`)
- `POST /api/gateway/grants`, `PUT|DELETE /api/gateway/grants/:id`,
  `POST /api/gateway/clients/:id/approve|deny`, `PUT /api/gateway/tokens/:id/endpoints`
  (`gateway:manage`). Session-only.

Audit: `gateway.grant_created|updated|revoked`, `gateway.client_approved|denied`,
`gateway.token_endpoints`, `oauth.client_registered`.

### Connecting Claude

This is how Cerebro is set up today; repeat it for a new endpoint or a new Claude account.

1. `/gw/*`, `/oauth/*` and `/.well-known/*` must reach Cerebro on its public hostname without a
   Cloudflare Access login in front (OAuth does the gating there).
2. In Claude: Settings → Connectors → Add custom connector, URL
   `https://<cerebro>/gw/<slug>/mcp` (for example `/gw/cerebro/mcp` for Cerebro's own tools),
   Connect, sign in to Cerebro, **Approve app and allow**.
3. Check the calls arrive on the endpoint's **Activity** tab.

If sign-in fails with "not accepted here", add the host it shows to `OAUTH_CIMD_HOSTS`.
