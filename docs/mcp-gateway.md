# MCP Gateway

Cerebro is becoming the single MCP front door for every AI client (Claude, Gemini, ChatGPT,
Cursor, scripts), replacing the Saviynt Gateway. You create **endpoints** (virtual MCP servers,
each with its own URL), attach **targets** (Cerebro's own tools, or upstream MCP servers), choose
which tools each endpoint exposes, and give **callers** grants on endpoints.

Design doc (v1, with the full data model, auth design and six-PR plan):
https://claude.ai/artifact/UdM67XrB4DCSPfeX4xxzLL

| PR | Scope | Status |
| --- | --- | --- |
| 1 | Targets and tool pinning (migration `0068_gateway_targets`) | this change |
| 2 | Endpoints at `/gw/<slug>/mcp`, routing, per-call log | planned |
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
