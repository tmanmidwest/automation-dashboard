# Programmatic API + MCP Server — Design Note

> **MCP now runs through the MCP Gateway.** `/mcp` is an alias of the gateway's built-in
> `cerebro` endpoint (`/gw/cerebro/mcp`), callers need a grant, and MCP apps sign in to Cerebro
> directly (they register themselves; an admin approves them). Endpoints, targets, tool pinning,
> grants and the call log are described in [mcp-gateway.md](mcp-gateway.md). This note keeps the
> history of the API, scopes, OAuth and the tool catalog, which the gateway still builds on.

Status: **All phases built. Phase 1 deployed & verified; Phases 2, 3 (a/b/c), 4 (a/b) built and in-memory-verified, awaiting deploy.** The full arc — read-only MCP, OAuth "Connect", and guarded write actions — is code-complete. Last updated 2026-09-02.

> **Phase 1 is live and smoke-tested.** Backend: `ApiToken` model + migration
> `0005_api_tokens`, `auth/token-auth.service.ts`, combined `auth.guard.ts` (session or
> bearer), `@SessionOnly()` decorator, `tokens/` module (`GET/POST/PATCH/DELETE /api/tokens`). `PATCH /api/tokens/:id` `{ name?, scopes? }` renames a token or changes its scopes in place (same secret; same grantable ⊆ owner rules; audited `tokens.updated` with added/removed).
> Frontend: `settings/ApiTokens.tsx` + route + Settings card. Verified on the dev box:
> valid token → 200 on a real route, bogus/no-auth → 401, token hitting `/api/tokens` → 403
> (`@SessionOnly`). NestJS gotcha confirmed along the way: **guards run only on a matched
> route**, so an unknown path 404s *before* auth — always test against a real endpoint
> (e.g. `/api/connectors/instances`, `/api/monitors`), not the bare `/api/connectors`.

## Goal

Let external clients query Cerebro (and, later, drive it) — including from an MCP
client such as Claude. Two consumers, two credential types, one authorization model:

- **API tokens** — static bearer credentials for scripts, services, and simple MCP setups.
- **OAuth 2.1** — the "Connect" flow modern MCP clients use, so no token is pasted by hand.

Read-only first; full action capability later. Single operator today, but multiple
named tokens / multiple client sources from day one.

## The key leverage: scopes *are* permissions

Cerebro already models authorization as data — a `Permission` string union in
[`packages/shared/src/rbac.ts`](../packages/shared/src/rbac.ts), checked by
`PermissionsGuard` against `req.user.permissions`. We reuse it verbatim:

- A **token/OAuth scope is a `Permission` string** (`connectors:read`, `monitors:read`, …).
- A credential's effective permissions are **`granted ∩ owner's-role permissions`**,
  recomputed at each request — so narrowing a user's role also narrows their tokens.
- The bearer auth layer builds a normal `SessionUser`-shaped `req.user` carrying those
  permissions. **Every existing `@RequirePermissions(...)` controller therefore becomes
  token-accessible with scope enforcement, with no per-endpoint change.**

Consequence: "build the API" is mostly an **auth** problem, not a new-controllers problem.
The read surface (`/api/connectors`, `/api/monitors`, …) already exists; we harden and
document it.

Read-only-now / actions-later is free: a token simply cannot be granted `connectors:action`
until Phase 4. The same guard gates it when we flip it on.

## Architecture

One Nest process, one port. The MCP server runs in-app under `/mcp`; because it needs only
the API surface + a JWT signing key, extracting it to its own container/port later is
configuration, not a rewrite.

```
                       ┌─────────────── Nest app (one process, one port) ───────────────┐
 MCP client (Claude) ──┤  /mcp             → MCP module (Streamable HTTP), tools→services │
 Script / service   ───┤  /api/*           → existing controllers, now bearer-accessible  │
                       │  /oauth/*          → OAuth 2.1 AS (authorize / token / register)  │
                       │  /.well-known/*    → protected-resource + AS metadata             │
                       │                                                                   │
                       │  AuthGuard: session OR bearer → builds req.user (Permission[])    │
                       │             → existing PermissionsGuard unchanged                 │
                       └───────────────────────────────────────────────────────────────┘
```

Both credential types resolve to the same principal model: *(principal, effective
`Permission[]`)*. The global authenticate step accepts a session **or** a bearer credential;
permission enforcement downstream is untouched.

## Decisions locked

1. **Access-token format: signed JWT** (stateless, resource server validates locally),
   over opaque + introspection.
2. **API-token hashing: SHA-256 + short lookup prefix.** Tokens are already high-entropy,
   so a fast hash is correct here; bcrypt's slowness / 72-byte cap is the wrong tool for
   per-request validation. (Reuse `createHash`/`randomBytes` from
   [`common/crypto.service.ts`](../apps/server/src/common/crypto.service.ts).)
3. **MCP location: same process/port (`/mcp`) now,** kept extractable to its own container later.

## Phases (each independently shippable)

- **Phase 1 — Bearer auth + API tokens.** `ApiToken` model; combined `AuthGuard`
  (session-or-bearer); token CRUD (multiple, named per source, scopes ⊆ owner, revoke,
  `lastUsedAt`); reveal-once UI. Outcome: `curl -H "Authorization: Bearer …" /api/connectors`.
  This *is* the "API first" foundation; everything else stacks on it.
- **Phase 2 — MCP server (read-only). BUILT (2026-09-02), not yet deployed.** In-app MCP
  module at `/mcp` (Streamable HTTP, stateless), authed by Phase 1 bearer tokens via the
  global guard. Tools call services directly and are registered per-connection only when the
  caller holds the required scope. Tool set: `list_connectors`, `get_overview`,
  `get_connector_overview`, `list_resources` (`connectors:read`); `list_monitors`,
  `get_monitor`, `get_monitor_stats` (`monitors:read`). Files: `mcp/mcp.module.ts`,
  `mcp/mcp.controller.ts` (`@All()`, `@Res()`, stateless transport per request; since MCP
  Gateway PR 6, `/mcp` is served by `gateway/gateway-mcp.controller.ts` as the built-in
  endpoint, see docs/mcp-gateway.md),
  `mcp/mcp-server.factory.ts`. New deps: `@modelcontextprotocol/sdk`, `zod` (server
  `dependencies`). No DB change. Verified via an in-memory client↔server round trip:
  scope-gating (7 tools full vs 3 monitors-only), tool output shapes, and error handling.
  > **Build gotcha (worth remembering):** the server compiles with classic `Node10`
  > resolution, which rejects bare deep imports into a package that declares `exports`
  > (the SDK). Fix: import the exports-valid runtime specifier
  > (`@modelcontextprotocol/sdk/server/mcp.js`) and add a `paths` mapping in
  > `apps/server/tsconfig.json` redirecting *type* resolution to the physical CJS `.d.ts`.
  > tsc leaves the runtime specifier untouched in emit. Also cast the SDK's deeply-generic
  > `registerTool` call to dodge TS2589. And note the `deleteOutDir` + `incremental` quirk:
  > a warm `.tsbuildinfo` can skip re-emitting unchanged files — a clean container build is
  > unaffected.
- **Phase 3 — OAuth 2.1 (SCOPED 2026-09-02).** Cerebro becomes its own OAuth 2.1
  **Authorization Server** *and* **Resource Server**, so a browser-based MCP client connects
  via login + consent instead of a pasted token. See the dedicated section below.
- **Phase 4 — Actions (SCOPED 2026-09-02).** Expose the connectors' existing mutating
  capabilities over MCP, behind a layered safety posture. See the dedicated section below.

## Phase 3 — OAuth 2.1 (detailed scope)

Status: **Scoped, not built.** Cerebro plays both OAuth roles in one process: the
**Authorization Server** (issues tokens) and the **Resource Server** (`/mcp` + `/api`
validate them). API tokens (`cbro_`) and OAuth JWTs both resolve through the *same* bearer
guard to the same *(principal, scoped `Permission[]`)* — Phase 3 only adds a second branch
to the guard, everything downstream is untouched.

### Decisions (locked with the user)

- **Client registration: admin-gated — no open DCR.** Clients are pre-created in
  **Settings → OAuth Clients**; there is no `/oauth/register` and the AS metadata omits
  `registration_endpoint`. Consequence: each client is registered once by hand, and any MCP
  client that *only* supports DCR (can't accept a pre-issued `client_id`) won't connect.
  (Deferred alternative if this chafes: auto-register but land new clients **disabled** until
  an admin approves them — admin control without pre-registration friction.)
- **Loopback redirect URIs are port-flexible** (RFC 8252 §7.3): register `http://localhost/…`
  once, the AS matches any port — so desktop/CLI clients with a random callback port still
  work under admin-gating.
- **Consent is remembered per client.** First authorization for a (user, client, scopes)
  shows the consent screen; later ones with scopes ⊆ a stored grant skip it. Grants are
  listed and revocable in Settings.
- **Access token = HS256 JWT**, signing secret in the encrypted `Secret` vault. Clients treat
  the access token as opaque (only our RS validates it), so format is our call; HS256 in one
  process is the simple correct choice. RS256 + JWKS is a later swap if `/mcp` is split out.
- **Defaults:** access-token TTL 60 min; refresh TTL 30 days, **rotated on use**; PKCE **S256
  required** for public clients; JWT via **`jsonwebtoken`** (CJS — avoids the ESM-resolution
  pain from Phase 2). Scopes stay **read-only** until Phase 4.

### The flow

1. Client hits `/mcp` unauthenticated → **401 `WWW-Authenticate: Bearer resource_metadata=…`**.
2. Client reads `/.well-known/oauth-protected-resource` → AS → `/.well-known/oauth-authorization-server`.
3. Client opens `/oauth/authorize?response_type=code&client_id=…&redirect_uri=…&scope=…&code_challenge=…&code_challenge_method=S256&state=…&resource=…`.
4. Cerebro: **no session → bounce to the existing login** (return-to back to authorize);
   **session → skip consent if a remembered grant covers the scopes, else show consent**.
   Requested scopes are clamped to what the user holds (read-only for now).
5. Approve → mint a short-lived, PKCE-bound **authorization code** → redirect to the client.
6. Client exchanges code + PKCE verifier at `POST /oauth/token` → **JWT access token** +
   rotating refresh token.
7. Client calls `/mcp` with the JWT; the bearer guard validates it and builds the scoped
   `req.user` exactly as for an API token.

### Endpoints

- `GET /.well-known/oauth-protected-resource`, `GET /.well-known/oauth-authorization-server`
  (no `registration_endpoint`).
- `GET /oauth/authorize`, `POST /oauth/authorize/decision` (consent approve/deny).
- `POST /oauth/token` (auth-code + refresh grants), `POST /oauth/revoke`.
- Admin CRUD `GET/POST/PATCH/DELETE /api/oauth/clients` + grant list/revoke (`settings:write`).
- 401 `WWW-Authenticate` header on `/mcp`.

### Data model (new)

- `OAuthClient` — clientId, name, redirectUris[], type `public|confidential`,
  clientSecretHash?, maxScopes?, disabled, timestamps. Admin-managed.
- `OAuthAuthorizationCode` — codeHash, clientId, userId, scopes[], redirectUri, codeChallenge,
  codeChallengeMethod, resource, expiresAt (~60s), consumedAt.
- `OAuthGrant` — (userId, clientId, scopes[]) consent memory; revocable.
- `OAuthRefreshToken` — tokenHash, clientId, userId, scopes[], expiresAt, revokedAt,
  rotatedFrom?. Access tokens are stateless JWTs, never stored.

### Frontend

- **Settings → OAuth Clients**: create/list/disable/delete clients (reveal confidential secret
  once), and view/revoke remembered grants.
- **`/oauth/consent`** React route reusing the login/return-to pattern; posts approve/deny.

### Ship in three slices

- **3a — BUILT (2026-09-02), not yet deployed.** `OAuthClient` model + migration
  `0006_oauth_clients`; `auth/oauth-token.service.ts` (HS256 JWT sign/verify, signing secret
  auto-generated in the `oauth:jwtSecret` vault key); `TokenAuthService.resolve` gained an
  OAuth-JWT branch (JWT-shaped bearer → verify → `buildSessionUser(sub)` → scopes ∩ role),
  converging with the `cbro_` path; `oauth/` module = `OAuthClientService` +
  `OAuthAdminController` (`/api/settings/oauth/clients`, `settings:read`/`write`, audited) +
  `OAuthMetadataController` (`@Public()` `/.well-known/oauth-authorization-server` &
  `/oauth-protected-resource`, **no** `registration_endpoint`). ServeStatic now also excludes
  `/oauth/(.*)` and `/.well-known/(.*)`. New dep `jsonwebtoken`. Frontend: Settings → OAuth
  Clients (register/list/enable-disable/delete, reveal client secret once). Verified via an
  in-memory suite (11/11): JWT branch intersection, tamper/foreign-sig/expired/unknown-user
  rejection, `cbro_` path intact; plus metadata shape. Server + web build clean.
- **3b — BUILT (2026-09-02), not yet deployed.** Full interactive flow. Migration
  `0007_oauth_flow` (`OAuthAuthorizationCode`, `OAuthGrant`, `OAuthRefreshToken`, all
  user-cascade). `oauth/oauth-flow.service.ts` — request validation, loopback-port-flexible
  redirect matching, PKCE **S256**, single-use codes (60s), remembered-grant check/upsert
  (merge-not-narrow), token issuance, and **refresh rotation with reuse-detection**.
  Controllers: `oauth-authorize.controller.ts` (`@Public` `GET /oauth/authorize` — validate →
  login-bounce (`/login?returnTo=`) → remembered-grant auto-approve → else `/consent`),
  `oauth-consent.controller.ts` (`@SessionOnly` `/api/oauth/consent-info` + `authorize/decision`),
  `oauth-token.controller.ts` (`@Public` `POST /oauth/token` — auth-code + refresh grants,
  client auth via `client_secret_post`/`client_secret_basic`). Frontend: `returnTo` in
  `Login.tsx` (same-origin only) + standalone `Consent.tsx` at `/consent`. **Pulled forward
  from 3c:** the 401 `WWW-Authenticate: Bearer resource_metadata=…` header (in `auth.guard.ts`)
  so MCP clients auto-discover the flow. Verified via an in-memory suite (20/20): PKCE
  happy/negative, single-use replay, redirect mismatch, confidential secret auth, refresh
  rotation + reuse rejection, remembered grants, scope intersection, validate-authorize error
  classification. Server + web build clean.
- **3c — BUILT (2026-09-02), not yet deployed.** `POST /oauth/revoke` (RFC 7009, client-authed,
  refresh-token revocation, always-200 semantics) in `oauth-token.controller.ts`; self-service
  `GET/DELETE /api/oauth/grants` (`oauth-grants.controller.ts`, `@SessionOnly`) where revoking a
  grant also kills that client's live refresh tokens; `OAuthFlowService.revokeToken` /
  `listUserGrants` / `revokeUserGrant`. Frontend: "Authorized applications" card on the OAuth
  Clients page (per-user, revoke). Verified in-memory (10/10): revoke prevents refresh reuse,
  wrong-client-secret rejected, cross-client revoke isolation, grant listing (name + active token
  count + scopes), grant revocation cascade, and per-user isolation. Server + web build clean.
  *(Access-token `aud`/resource enforcement intentionally deferred — single resource today.)*

## Phase 4 — Actions (detailed scope)

Status: **Scoped, not built.** Turns the read-only MCP server into one that can *change*
infrastructure, reusing the connectors' already self-describing action model and the
`connectors:action` / `monitors:write` permissions that already exist in RBAC.

### The action model we build on (already exists)

- **Resource actions** (`ConnectorAction`): start/stop/reboot etc. Each declares `mutating`,
  `intent: 'default' | 'destructive'`, `confirm` copy, and `showWhenStatus`. Invoked at
  `POST .../resources/:kind/:resourceId/actions/:actionId` (`connectors:action`).
- **Operations** (`ConnectorOperation`): parameterized create/deploy/backup with `fields[]`;
  async → return a `jobId`. Invoked at `POST .../operations/:operationId` (`connectors:action`).
- **Monitor writes**: pause/resume/check-now (`monitors:write`).

Because actions are connector-defined and dynamic, we expose **generic tools** driven by that
metadata rather than hand-authoring one tool per action.

### Decisions (locked with the user)

- **Safety posture:** MCP **annotations** (`readOnlyHint:false`, `destructiveHint`) on every
  action tool *and* a **required `confirm: true` argument on every mutating tool** (a cheap,
  client-agnostic second decision). Destructive actions always require it and carry
  `destructiveHint:true`.
- **Coverage:** expose **all** actions including destructive (stop/reboot/delete/terminate);
  destructive ones are annotated destructive and always require `confirm`.
- **Grantable write scopes:** `connectors:action` and `monitors:write` only. `connectors:write`
  (connector install/config) and `settings:*` / `users:*` stay **out** of MCP tokens/consent.
- **Audit:** MCP tools call services directly, which bypasses the controllers' audit — so the
  MCP action tools must record audit themselves, tagged `via: 'mcp'` with the token/OAuth
  client id and the acting user.

### 4a — Unlock action scopes in credentials — BUILT (2026-09-02), not yet deployed

- `GRANTABLE_TOKEN_SCOPES` + `isWriteScope()` centralized in `packages/shared/src/rbac.ts`
  (read scopes + `connectors:action`, `monitors:write`; deliberately excludes
  `connectors:write` and `settings:*`/`users:*` writes). Tokens, OAuth `effectiveScopes`,
  metadata `scopes_supported`, and the UI all reference it.
- `TokensService.validateScopes` now allows any grantable scope (still ⊆ owner) instead of
  read-only. `OAuthFlowService.effectiveScopes` filters by the grantable catalog ∩ user perms.
  Metadata `scopes_supported` = `GRANTABLE_TOKEN_SCOPES`.
- Frontend: API-Tokens picker offers the two write scopes with an amber "write" treatment + a
  warning line; consent screen flags write scopes with a warning icon + banner. (Web imports
  only *types* from the CJS-built shared package, so `isWriteScope` is inlined in `Consent.tsx`
  rather than imported — a runtime value export wouldn't survive rollup's CJS interop.)
- Verified in-memory (10/10): catalog membership, `effectiveScopes` keeps action / drops
  connector-config + unheld, and an action-scoped token authenticates with `connectors:action`.
  No DB change. No new deps.

### 4b — Action tools (MCP) with the safety posture — BUILT (2026-09-02), not yet deployed

Implemented in `mcp-server.factory.ts` via an `actionTool` helper: adds `confirm?: boolean` to
the schema (optional, so an omitted value reaches the handler for a clear refusal rather than a
raw schema error), refuses unless `confirm === true` (except `check_monitor_now`), sets
annotations `{ readOnlyHint:false, destructiveHint }`, and self-audits every successful call as
`mcp.<tool>` with `{ via:'mcp', tokenId|oauthClientId, userId, ...args }` (confirm stripped). The
factory now injects `AuditService` and takes an `McpOrigin` from the controller (`req.apiTokenId`
/ `req.oauthClientId`). Tools: `list_actions`/`get_job` (`connectors:read`); `run_action`,
`run_operation`, `cancel_job` (`connectors:action`, run_action/run_operation destructive-hinted);
`pause_monitor`/`resume_monitor` (confirm) + `check_monitor_now` (no confirm) (`monitors:write`).
Verified in-memory (21/21): scope-gated presence, destructive annotations, confirm-required
schema, the confirm guard (refused calls don't touch the service or audit), successful execution
+ audit with origin, and monitor writes. No DB change. No new deps.

*(Original 4b plan, for reference:)* New tools in `mcp-server.factory.ts`, scope-gated as today:
- `connectors:read` — `list_actions(instanceId, kind, resourceId?)` (surfaces each action's
  `mutating`/`intent`/`confirm`/`showWhenStatus` and each operation's `fields`); `get_job`.
- `connectors:action` — `run_action(instanceId, kind, resourceId, actionId, confirm)`,
  `run_operation(instanceId, operationId, resourceId?, values, confirm)`,
  `cancel_job(instanceId, jobId, confirm)`.
- `monitors:write` — `pause_monitor(monitorId, confirm)`, `resume_monitor(monitorId, confirm)`,
  `check_monitor_now(monitorId)` (a trigger, not a state change → no `confirm`).

Enforcement in the tool wrapper: mutating handlers reject with a clear `isError` message unless
`confirm === true`; annotations set per tool (`run_action`/`run_operation` →
`destructiveHint:true` conservatively, since a generic action may be destructive); every
successful action records audit (`AuditService` injected into the factory) with
`{ via:'mcp', clientId|tokenId, userId }`. Read-only stays the default — a token/grant only
gets these tools if it was explicitly granted the action scope.

**Open build-time checks:** enumerate resource actions for a kind (from the manifest — confirm
the accessor); confirm `startOperation`/`performAction`/`setEnabled`/`checkNow` service
signatures; decide whether static API tokens may hold action scopes (default: yes, for
automation like scheduled backups, but flagged) vs. OAuth-only.

**Sub-slices:** 4a (unlock scopes) → 4b (action tools). Each independently shippable.

## Diagnostic logging (2026-09-02)

Auth + MCP activity is written to the app log (`LoggingService` → AppLog table, visible in the
Logs UI, and stdout). Built to debug gateway/OAuth integration:
- **Auth rejections** (`context: 'auth'`, warn): `TokenAuthService` logs *why* a presented
  bearer failed — malformed / unknown-prefix / revoked / expired / secret-mismatch for
  `cbro_` tokens; "not a Cerebro credential (opaque external token)" for non-JWT bearers;
  "JWT failed verification (external-IdP token won't work here)" for foreign JWTs. The guard
  logs the rejected `METHOD /path`; a no-credential request is `debug` (normal discovery probe).
- **MCP activity** (`context: 'mcp'`, info): the controller logs each JSON-RPC `request: <method>`
  with the caller; the factory logs `tool: <name> → <N> items (<bytes> bytes)` on success (so you
  can tell what Cerebro *returned* apart from client-side truncation — a small local model showing
  fewer rows than Cerebro sent), plus `action: <name>` / `action refused (no confirm)` per call.
  (Action tools also write the audit trail as before.)
- Never logs token secrets — only the public prefix, credential *type*, and reason.

Cerebro accepts **only its own** credentials (`cbro_` API tokens or Cerebro-issued OAuth JWTs);
a Google or other external token is refused. MCP clients don't need a gateway in front for this:
Cerebro is now the MCP gateway itself and clients sign in to it directly (see
[mcp-gateway.md](mcp-gateway.md)). Gateway calls are also in the MCP Gateway → Activity log.

## Grounding notes (current code)

- Global guards: `SessionAuthGuard` then `PermissionsGuard`, wired via `APP_GUARD` in
  [`app.module.ts`](../apps/server/src/app.module.ts).
- `SessionUser` shape produced by `AuthService.buildSessionUser` and consumed everywhere:
  `{ id, email, displayName, roleSlug, roleName, permissions, authProvider }`.
- Sessions are cookie/`express-session` (`req.session.userId`), Redis-backed — no `Session`
  table. Bearer auth is orthogonal and adds no session.
- Ids are cuid; secrets vault (`Secret`) is AES-256-GCM via `CryptoService`.

## Phase 5 — Timeline, resource delete & automations tools (BUILT 2026-09-07)

Closing the gap between what the app can now do and what the programmatic surface exposes.
New connector *features* (Jellyfin, Docker, …) already flow through the generic
`list_actions` / `run_action` / `run_operation` tools with no per-connector work — but three
things had no agent-reachable surface. Added, all scope-gated as usual:

- **Timeline / Ship's Log** — `get_timeline` (`logs:read`): the unioned event stream (audit,
  app logs, notifications, jobs, monitor transitions), newest first, with kind/severity/source/
  actor/text filters and `before` paging. Mirrors the REST controller's **audit gate** — a
  caller without `audit:read` never sees `audit` events (dropped from the requested kinds).
- **OS updates** — `list_os_updates`, `get_os_update_machine`, `get_os_update_run` (`fabric:read`,
  read-only): every agent machine's pending / security / held-back counts, restart reason and last
  run; one machine's packages and last 30 runs (by agent id or name); one run's result message,
  snapshot note and the agent's streamed output (last `lines` lines, default 300). Same data as
  Health → Updates. See `docs/os-updates.md`.
- **Connector hosts** — `list_connector_nodes` (`connectors:read`): the hosts behind a connector
  (same as `GET /api/connectors/:id/nodes`); Proxmox nodes include load, I/O wait, swap, root disk,
  CPU model, kernel, PVE version and guest counts.
- **Machine health** — `list_machine_health`, `get_machine_health` (`fabric:read`, read-only): the
  Health page per machine (status, score, issues, CPU / memory / disks, hardware readings, SMART
  drives, ZFS pools, ECC, what to install for missing readings) and, with `range`, its chart points.
  See `docs/health-monitoring.md#mcp`.
- **Act Now** — `list_act_now` (any of `fabric:read`, `connectors:read`, `backup:read`; read-only):
  the worst-first worklist across OS updates, posture and backups, in four tiers, with reasons,
  CVEs, EPSS/CVSS, overdue flags and the in-app page to fix each item on. Only the sources the
  caller can read. See `docs/act-now.md`.
- **Image fix cards** — `get_image_fix` (`connectors:read`, read-only): one vulnerable container
  image's fix card (containers and hosts running it, CVEs with package / installed / fixed version
  and where they live, the suggested plan and its risk). Without an image it lists every card.
  See `docs/act-now.md#fix-cards`.
  Lets an agent answer "what happened recently?" / investigate incidents.
- **`delete_resource`** (`connectors:action`, destructive + confirm): the one generic connector
  verb MCP lacked. Calls `ConnectorInstanceService.deleteResource` — the same path the UI's
  delete uses (Jellyfin device "forget", Docker container rm, …).
- **Automations** — read via `list_automations` / `get_automation` / `get_automation_runs`
  (`automations:read`); operate via `set_automation_enabled` and `test_automation`
  (`automations:write`, both confirm-gated; `test_automation` destructive-hinted since a rule
  can run infra actions). **Rule authoring (create/edit/delete) is deliberately NOT exposed over
  a token** — it stays on the session-only REST controller. Enough to observe and operate rules,
  not to write them.

**Scopes:** `automations:read` + `automations:write` added to `GRANTABLE_TOKEN_SCOPES`
([`rbac.ts`](../packages/shared/src/rbac.ts)) so tokens/OAuth clients can hold them (the OAuth
metadata `scopes_supported` and consent screen pick this up automatically); the API-Tokens
picker ([`ApiTokens.tsx`](../apps/web/src/pages/settings/ApiTokens.tsx)) gained matching entries,
and `logs:read` is relabelled "Logs & timeline". The automations REST controller stays
`@SessionOnly()`, so granting `automations:*` to a token unlocks the **MCP** tools, not REST rule
authoring.

**Deliberately skipped:** the **vault/secrets** — `secrets:*` remains non-grantable and gets no
MCP tools; secret values should never be reachable by a long-lived token or an LLM.

Wiring: `McpModule` now imports `TimelineModule` + `AutomationsModule` (the latter gained
`exports: [AutomationsService]`); the factory injects `TimelineService` + `AutomationsService`.
No DB change, no new deps. Server + web + shared build clean.

## Phase 6 — Tier-1 & Tier-2 catalog expansion (BUILT 2026-09-17)

> **Architecture note (post-Phase-5):** the tool list now lives in a single **shared catalog**,
> [`ToolCatalogService.build(user)`](../apps/server/src/tools/tool-catalog.service.ts), consumed by
> **both** the MCP factory ([`mcp-server.factory.ts`](../apps/server/src/mcp/mcp-server.factory.ts))
> **and** the in-app Computer assistant ([`assistant.service.ts`](../apps/server/src/assistant/assistant.service.ts)).
> Add a tool once, there, and both surfaces get it (each consumer still owns its own transport,
> confirm gate, and audit). Every tool is included only if the caller holds its permission, so a
> tool is MCP-reachable only when its scope is also in `GRANTABLE_TOKEN_SCOPES`; the Computer runs as
> the owner session and sees all of them. This phase closed the remaining feature gaps and, for the
> App Replicator, added the first **first-class-feature write tools** (connector features still ride
> the generic `run_action` / `run_operation`).

### Tier-1 — reads + safe writes (grantable over MCP)

| Tool | Scope | Notes |
|---|---|---|
| `list_replicator_apps`, `get_replicator_app`, `list_replicator_deployments`, `check_replicator_update` | `replicator:read` | App Replicator catalog + deployment status + git-update check |
| `list_removed_replicator_deployments` | `replicator:read` | removed deployments that can be restored: values/secrets that would come back (names only), whether data volumes are still on the host, anything blocking a restore |
| `list_portainer_stacks` | `replicator:read` | Portainer stacks as App Replicator import candidates (type, host match, import state) |
| `list_monitor_types` | `monitors:read` | probe manifests, so an agent can build a valid `type` + `config` |
| `create_monitor`, `update_monitor`, `delete_monitor` | `monitors:write` | full monitor CRUD (`update` is PUT-replace; `delete` destructive) |
| `create_automation`, `update_automation`, `delete_automation` | `automations:write` | **rule authoring** — see the Phase 5 reversal below |
| `send_notification` | `notifications:send` | ad-hoc custom title/body through the configured channels |

- **`replicator:read` added to `GRANTABLE_TOKEN_SCOPES`** — read-only, safe.
- **New narrow `notifications:send` permission** (union + admin role + grantable). `send_notification`
  is gated on it rather than the broad, deliberately UI-only `settings:write`, so a token can send a
  notification without gaining every settings write. Backed by a new
  `NotificationsService.sendMessage` (ad-hoc send that bypasses alert-type rules but honours channel
  enablement, quiet hours, and throttling). The `BUILTIN_ROLES` boot reconcile
  ([`seed.service.ts`](../apps/server/src/seed/seed.service.ts)) syncs the new permission onto the
  admin role on the next **restart** — no migration.
- **Reverses a Phase 5 decision:** rule *authoring* (create/update/delete) **is now exposed** via the
  `automations:write` tools above. The automations REST controller stays `@SessionOnly()`; authoring
  is reachable through the **MCP/Computer tools**, not REST.
- Structured payloads (monitor `config`, automation `trigger`/`conditions`/`actions`) use loose zod
  bags (`z.record` / `z.array`) with rich descriptions; the services validate and default.

### Tier-2 — App Replicator writes (Computer-only)

Deploying runs infrastructure on a Docker host, so **`replicator:write` is deliberately kept OUT of
`GRANTABLE_TOKEN_SCOPES`** — no bearer/OAuth token can hold it (matching the `@SessionOnly()` intent
of the REST routes). Only the owner's in-app **Computer** session, which holds `replicator:write`,
can call these. No UI/scope-picker change was needed.

| Tool | Scope | Notes |
|---|---|---|
| `deploy_replicator_instance` | `replicator:write` | destructive; `redactKeys: ['secrets']`. Validates synchronously then builds in the background |
| `redeploy_replicator_deployment` | `replicator:write` | `redactKeys: ['secrets']`; `edit:true` merges value/secret/port changes first |
| `teardown_replicator_deployment` | `replicator:write` | destructive — schedules teardown after a 3-minute hold (stops the stack, removes ingress, deletes vault secrets) |
| `cancel_replicator_deletion` | `replicator:write` | cancels a pending teardown while its hold is counting down |
| `restore_replicator_deployment` | `replicator:write` | puts a removed deployment back on the same host under the same project name with its saved values and secrets (reattaches its volumes); runs in the background |
| `add_replicator_ingress`, `remove_replicator_ingress` | `replicator:write` | Cloudflare tunnel / NPM proxy-host routes (`remove` destructive) |
| `get_replicator_deployment`, `list_replicator_targets`, `get_replicator_deploy_plan`, `list_replicator_ingress_options` | `replicator:read` | read companions: poll a deployment, discover targets, pick free host ports, list tunnels/certs |

- **Async model:** `deploy`/`redeploy` are fire-and-forget — the fast checks (name/port clash, missing
  required values, generated-compose rejection) throw to the caller, then the clone/build/up runs in
  the background. The tool returns the `pending` deployment row; poll `get_replicator_deployment`
  until `status` is `deployed` or `error` (`phase` shows the live sub-step). There is no connector-style
  job/`get_job` handle for the replicator — the deployment row *is* the handle.

### Audit redaction (new `CatalogTool.redactKeys` contract)

`deploy`/`redeploy` accept plaintext `secrets`, and both audit paths spread tool args into the audit
`meta`. Added an optional **`redactKeys?: string[]`** to `CatalogTool`; the MCP factory's `recordAudit`
and the assistant's `recordAudit` both strip those keys before writing, so deploy secrets never reach
the Ship's Log. Both audit-target fallbacks also gained `deploymentId` / `appId`.

**Still deliberately skipped:** the **vault/secrets** (`secrets:*` stays non-grantable, no MCP tools),
and App Replicator **app registration** (introspect → register is an interactive review wizard, a poor
headless fit). A future `DeployInput.secretRefs` vault-reference path — letting an agent name a secret
it never sees — is the cleaner long-term answer to secrets-through-the-model, but it changes the deploy
contract and is out of scope here.

**Catalog size:** 22 → 43 tools. No DB migration, no new deps. Server + web + shared build clean.

## Phase 7 — Read-only agent catalog for external inventories (BUILT 2026-10-22)

Lets an identity governance tool (Saviynt's REST connector is the first user) discover every
Computer agent and its metadata over REST. Read only: there are no create, update or delete routes
on this path, and the credentials it uses can't reach anything else.

### Endpoints

- `GET /api/v1/agents` returns **every agent with all its metadata in one call**:
  `{ items, totalCount, generatedAt }`. Paging is off unless asked for (`?page=&limit=`, limit 1–1000);
  without it the response is capped at 1,000 agents.
  Filters: `updatedSince` (ISO time, for delta imports), `status` (`ready|disabled|not_configured`),
  `environment` (governance environment), `label=key:value`.
- `GET /api/v1/agents/:id` returns one agent (404 when it's hidden or missing).

Each entry (`AgentCatalogEntry` in `@cerebro/shared`) carries id, name, description, a link back to
the agent's page, `platform: "cerebro"`, `platformVersion`, `revision` (bumped on every edit),
created/updated times, status, enabled, default; `llm` (provider, model, endpoint **host** only,
temperature, max rounds); `tools` (mode, built-in tools, MCP servers with host and tool approval
flags); `access.allowedRoles`; `governance` (environment, criticality, agent type, owners, owner team,
labels); and the Zuma registration (agent ID, status, last sync).

The entry is built from an allowlist of fields. API keys, the agent's instructions, full endpoint
URLs and anything from the Secrets Vault are never included.

### Who can call it

- **Permission `agents:read`** (admin role; grantable on API tokens). A person's session or an
  `agents:read` API token works.
- **Machine OAuth clients** (Settings → OAuth Clients → Register client → *Machine*). They use the
  `client_credentials` grant at `POST /oauth/token` (client ID and secret as HTTP Basic or form
  fields, `scope=agents:read`). Tokens last 15 minutes, have no refresh token, and carry the audience
  `<APP_URL>/api/v1/agents`. A machine client's only allowed scope is `agents:read`.
  Machine clients can't use the authorization-code or refresh grants.

### Controls

- Machine tokens are confined to `/api/v1/agents*` by the auth guard: any other route returns 403,
  even ones that only need a signed-in user. Since MCP Gateway PR 6 they can use `/mcp` and
  `/gw/<slug>/mcp` with a gateway grant that names a user to act as (docs/mcp-gateway.md).
- Every request re-checks the client: disabling or deleting it, or changing its IP allowlist,
  takes effect on tokens already issued.
- **IP allowlist** per machine client (single IPs or CIDRs, up to 100), checked at token issue and
  on every call. It uses the request IP as Express sees it (`trust proxy` = 1), so it is only
  meaningful when Cerebro sits behind the reverse proxy that sets `X-Forwarded-For`; exposed
  directly, a caller could forge that header.
- **Rotate secret** (key button on the client row) issues a new secret, shown once; the old one stops
  working at once and tokens already issued run out within 15 minutes.
- **Rate limits** (in memory, per server process): 60 catalog calls a minute per caller, 10 token
  requests a minute per client. Over the limit returns 429 (the catalog also sends `Retry-After`).
- **Hide from the external agent catalog** on an agent (General card) leaves it out of both endpoints.
- **Audit:** `agents.catalog_listed` / `agents.catalog_read` (caller, client or token ID, IP, filters,
  counts), `oauth.client_token_issued`, `oauth.client_token_denied` (registered clients only, so
  unknown client IDs can't flood the log), `oauth.client_secret_rotated`.
- Each machine client shows when it was last used and when its secret was last rotated.

### Saviynt REST connector outline

1. Register a machine client and copy its ID and secret.
2. ConnectionJSON: token call to `https://<cerebro>/oauth/token` with
   `grant_type=client_credentials&scope=agents:read`, then `Authorization: Bearer ${access_token}`.
3. Import call: `GET https://<cerebro>/api/v1/agents`, mapping `items[*]` (or add
   `?updatedSince=` for incremental runs).
