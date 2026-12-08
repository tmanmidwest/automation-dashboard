-- MCP Gateway PR 2: endpoints (virtual MCP servers at /gw/<slug>/mcp), the targets attached
-- to them, per-tool exposure, and the per-call log. Seeds the built-in 'cerebro' endpoint
-- that serves Cerebro's own tools under their usual names, like /mcp.
-- CreateTable
CREATE TABLE "GatewayEndpoint" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "builtIn" BOOLEAN NOT NULL DEFAULT false,
    "instructions" TEXT,
    "naming" TEXT NOT NULL DEFAULT 'prefixed',
    "confirmWrites" BOOLEAN NOT NULL DEFAULT true,
    "rateLimitPerMin" INTEGER NOT NULL DEFAULT 120,
    "maxResultBytes" INTEGER NOT NULL DEFAULT 200000,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GatewayEndpoint_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GatewayEndpointTarget" (
    "id" TEXT NOT NULL,
    "endpointId" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'http',
    "targetId" TEXT,
    "alias" TEXT NOT NULL,
    "mode" TEXT NOT NULL DEFAULT 'all',
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "order" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GatewayEndpointTarget_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GatewayEndpointTool" (
    "id" TEXT NOT NULL,
    "endpointId" TEXT NOT NULL,
    "bindingId" TEXT NOT NULL,
    "toolName" TEXT NOT NULL,
    "exposed" BOOLEAN NOT NULL DEFAULT true,
    "nameOverride" TEXT,
    "descriptionOverride" TEXT,
    "requireConfirm" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "GatewayEndpointTool_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GatewayCall" (
    "id" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endpointId" TEXT NOT NULL,
    "endpointSlug" TEXT NOT NULL,
    "targetId" TEXT,
    "method" TEXT NOT NULL,
    "toolName" TEXT,
    "upstreamTool" TEXT,
    "principalType" TEXT NOT NULL,
    "principalId" TEXT,
    "userId" TEXT,
    "userEmail" TEXT,
    "clientId" TEXT,
    "ip" TEXT,
    "userAgent" TEXT,
    "decision" TEXT NOT NULL,
    "denyReason" TEXT,
    "latencyMs" INTEGER,
    "reqBytes" INTEGER,
    "resBytes" INTEGER,
    "argsPreview" JSONB,
    "errorText" TEXT,

    CONSTRAINT "GatewayCall_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "GatewayEndpoint_slug_key" ON "GatewayEndpoint"("slug");

-- CreateIndex
CREATE INDEX "GatewayEndpointTarget_targetId_idx" ON "GatewayEndpointTarget"("targetId");

-- CreateIndex
CREATE UNIQUE INDEX "GatewayEndpointTarget_endpointId_alias_key" ON "GatewayEndpointTarget"("endpointId", "alias");

-- CreateIndex
CREATE INDEX "GatewayEndpointTool_endpointId_idx" ON "GatewayEndpointTool"("endpointId");

-- CreateIndex
CREATE UNIQUE INDEX "GatewayEndpointTool_bindingId_toolName_key" ON "GatewayEndpointTool"("bindingId", "toolName");

-- CreateIndex
CREATE INDEX "GatewayCall_at_idx" ON "GatewayCall"("at");

-- CreateIndex
CREATE INDEX "GatewayCall_endpointId_at_idx" ON "GatewayCall"("endpointId", "at");

-- CreateIndex
CREATE INDEX "GatewayCall_targetId_at_idx" ON "GatewayCall"("targetId", "at");

-- AddForeignKey
ALTER TABLE "GatewayEndpointTarget" ADD CONSTRAINT "GatewayEndpointTarget_endpointId_fkey" FOREIGN KEY ("endpointId") REFERENCES "GatewayEndpoint"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GatewayEndpointTarget" ADD CONSTRAINT "GatewayEndpointTarget_targetId_fkey" FOREIGN KEY ("targetId") REFERENCES "McpServer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GatewayEndpointTool" ADD CONSTRAINT "GatewayEndpointTool_endpointId_fkey" FOREIGN KEY ("endpointId") REFERENCES "GatewayEndpoint"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GatewayEndpointTool" ADD CONSTRAINT "GatewayEndpointTool_bindingId_fkey" FOREIGN KEY ("bindingId") REFERENCES "GatewayEndpointTarget"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Built-in endpoint: Cerebro's own tools, same names as /mcp.
INSERT INTO "GatewayEndpoint" ("id", "slug", "name", "description", "enabled", "builtIn", "naming", "confirmWrites", "rateLimitPerMin", "maxResultBytes", "updatedAt")
VALUES ('gwe_cerebro', 'cerebro', 'Cerebro', 'Cerebro''s own tools, the same set /mcp serves.', true, true, 'bare', true, 120, 200000, CURRENT_TIMESTAMP)
ON CONFLICT ("slug") DO NOTHING;
INSERT INTO "GatewayEndpointTarget" ("id", "endpointId", "kind", "targetId", "alias", "mode", "enabled", "order")
SELECT 'gwb_cerebro', "id", 'cerebro', NULL, 'cerebro', 'all', true, 0 FROM "GatewayEndpoint" WHERE "slug" = 'cerebro'
ON CONFLICT ("endpointId", "alias") DO NOTHING;
