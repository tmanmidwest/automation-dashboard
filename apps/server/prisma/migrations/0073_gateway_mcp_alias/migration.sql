-- MCP Gateway PR 6: /mcp becomes an address of the built-in endpoint, so it now needs a grant
-- like any gateway endpoint. Give one to everyone who could use /mcp before (an active API
-- token or an OAuth sign-in) and has none, so nobody loses access in the upgrade. Their
-- credential's scopes still decide which tools they get.
INSERT INTO "GatewayGrant" ("id", "endpointId", "principalType", "principalId", "access", "note", "createdBy", "updatedAt")
SELECT 'gwg_' || md5(e."id" || ':' || u."id" || ':mcp'), e."id", 'user', u."id", 'full',
       'Created by the upgrade: you used /mcp before it joined the gateway.', 'migration', CURRENT_TIMESTAMP
FROM "User" u
CROSS JOIN "GatewayEndpoint" e
WHERE e."builtIn" = true
  AND u."disabled" = false
  AND (
    EXISTS (SELECT 1 FROM "ApiToken" t WHERE t."userId" = u."id" AND t."revokedAt" IS NULL AND (t."expiresAt" IS NULL OR t."expiresAt" > CURRENT_TIMESTAMP))
    OR EXISTS (SELECT 1 FROM "OAuthGrant" g WHERE g."userId" = u."id" AND g."revokedAt" IS NULL)
  )
  AND NOT EXISTS (
    SELECT 1 FROM "GatewayGrant" x
    WHERE x."endpointId" = e."id" AND x."principalType" = 'user' AND x."principalId" = u."id" AND x."revokedAt" IS NULL
  )
ON CONFLICT ("id") DO NOTHING;
