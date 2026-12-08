# MCP Gateway

Cerebro is becoming the single MCP front door for every AI client (Claude, Gemini, ChatGPT,
Cursor, scripts), replacing the Saviynt Gateway. You create **endpoints** (virtual MCP servers,
each with its own URL), attach **targets** (Cerebro's own tools, or upstream MCP servers), choose
which tools each endpoint exposes, and give **callers** grants on endpoints.

Design doc (v1, with the full data model, auth design and six-PR plan):
https://claude.ai/artifact/UdM67XrB4DCSPfeX4xxzLL

| PR | Scope | Status |
| --- | --- | --- |
| 1 | Targets and tool pinning (migration `0068_gateway_targets`) | done (#119) |
| 2 | Endpoints at `/gw/<slug>/mcp`, routing, per-call log (migration `0069_gateway_endpoints`) | this change |
| 3 | Callers, grants, direct sign-in (CIMD/DCR), Saviynt cutover | planned |
| 4 | Health probes, alerts, Act Now cards | planned |
| 5 | Upstream OAuth, stdio servers in containers | planned |
| 6 | `/mcp` becomes an alias of the built-in endpoint; docs | planned |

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

Migration `0068` copies each server's old pinned JSON list into tool rows as `approved` and
drops the column. SQL can't reproduce the canonical hash, so the server fills `defHash` and
`approvedHash` from the stored definition at start (`McpServersService.onModuleInit`) before any
refresh compares. Tools carried over this way don't show as changed, because the old refresh
stored the server's definition verbatim.

### Health

A refresh counts as a health check: `healthStatus` (`up`, `degraded` over 3 s, `down` after 3
failures in a row), latency, consecutive failures, and a `GatewayHealthSample` row (kept 7 days,
last 48 shown as a strip on the target panel). Background probing and alerts arrive in PR 4.

### API and permissions

New permissions `gateway:read` (viewer and admin) and `gateway:manage` (admin). All target routes
are session-only: a token can never approve a tool.

- `GET /api/gateway/targets`, `GET /api/gateway/targets/:id` (`gateway:read`)
- `POST /api/gateway/targets` (adds, then lists its tools, all pending), `PUT`, `DELETE`,
  `POST :id/refresh`, `POST :id/tools/review` (`gateway:manage`)
- The agent editor keeps `GET /api/assistant/mcp-servers[/:id]` (`agents:manage`, read-only),
  which now returns only each server's approved tools.

Audit: `gateway.target_created|updated|deleted|refreshed`, `gateway.tool_approved|blocked|unblocked`.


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
2. Unknown slug: 404. Endpoint off: 403. The caller's **account role** must hold
   `gateway:manage` (403 otherwise). Per-caller grants replace this check in PR 3.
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
`password`, `token`, `secret`, `apiKey` (and the tool's `redactKeys`) replaced by `[redacted]`.
Rows older than 30 days are deleted nightly at 3:30. The **Activity** tab filters by endpoint,
target, outcome and tool; each endpoint shows calls, refusals and failures over 24 hours.

### API

- `GET /api/gateway/endpoints[/:id]`, `GET /api/gateway/endpoints/:id/tools`,
  `GET /api/gateway/calls?endpointId&targetId&decision&tool&before&limit` (`gateway:read`)
- `POST /api/gateway/endpoints`, `PUT|DELETE /api/gateway/endpoints/:id`,
  `POST /api/gateway/endpoints/:id/bindings`, `PUT|DELETE /api/gateway/endpoints/:id/bindings/:bindingId`,
  `PUT /api/gateway/endpoints/:id/tools` (array of per-tool settings; a setting back at the
  defaults is deleted) (`gateway:manage`)

All session-only. Audit: `gateway.endpoint_create|update|delete`,
`gateway.endpoint_target_add|update|remove`, `gateway.endpoint_tools`.

### Connecting a client (until PR 3)

Use an API token of an admin account in the `Authorization: Bearer` header. Cerebro's own tools
are limited to the token's scopes; upstream tools are not (they act with the target's own
credential). For example:

```
claude mcp add --transport http cerebro-home https://cerebro.example.com/gw/home/mcp \
  --header "Authorization: Bearer cbro_…"
```
