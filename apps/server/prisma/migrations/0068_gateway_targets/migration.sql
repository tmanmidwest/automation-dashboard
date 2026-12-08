-- MCP Gateway PR 1: McpServer becomes a gateway target. Tools move from the pinned JSON list
-- into GatewayTargetTool rows, each pinned by a hash of its definition; health fields and
-- samples are added for the target health checks.
ALTER TABLE "McpServer" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'http';
ALTER TABLE "McpServer" ADD COLUMN "healthStatus" TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE "McpServer" ADD COLUMN "lastCheckedAt" TIMESTAMP(3);
ALTER TABLE "McpServer" ADD COLUMN "latencyMs" INTEGER;
ALTER TABLE "McpServer" ADD COLUMN "consecutiveFailures" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "McpServer" ADD COLUMN "healthIntervalSec" INTEGER NOT NULL DEFAULT 60;

CREATE TABLE "GatewayTargetTool" (
    "id" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "currentDef" JSONB NOT NULL,
    "defHash" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "approvedDef" JSONB,
    "approvedHash" TEXT,
    "approvedAt" TIMESTAMP(3),
    "approvedBy" TEXT,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "GatewayTargetTool_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "GatewayTargetTool_targetId_name_key" ON "GatewayTargetTool"("targetId", "name");
CREATE INDEX "GatewayTargetTool_status_idx" ON "GatewayTargetTool"("status");
ALTER TABLE "GatewayTargetTool" ADD CONSTRAINT "GatewayTargetTool_targetId_fkey"
    FOREIGN KEY ("targetId") REFERENCES "McpServer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "GatewayHealthSample" (
    "id" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ok" BOOLEAN NOT NULL,
    "latencyMs" INTEGER,
    "toolCount" INTEGER,
    "error" TEXT,
    CONSTRAINT "GatewayHealthSample_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "GatewayHealthSample_targetId_at_idx" ON "GatewayHealthSample"("targetId", "at");
ALTER TABLE "GatewayHealthSample" ADD CONSTRAINT "GatewayHealthSample_targetId_fkey"
    FOREIGN KEY ("targetId") REFERENCES "McpServer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Carry over every tool pinned before this change as approved. Its hash is left empty here
-- (Postgres can't reproduce the app's canonical JSON hash); the server fills defHash and
-- approvedHash from the stored definition on its next start, before any refresh compares.
INSERT INTO "GatewayTargetTool" ("id", "targetId", "name", "currentDef", "defHash", "status", "approvedDef", "approvedHash", "approvedAt", "approvedBy")
SELECT
    'gtt_' || md5(s."id" || ':' || (t->>'name')),
    s."id",
    t->>'name',
    jsonb_build_object(
        'name', t->>'name',
        'description', COALESCE(t->>'description', ''),
        'inputSchema', COALESCE(t->'inputSchema', '{"type":"object","properties":{}}'::jsonb),
        'destructive', COALESCE((t->>'destructive')::boolean, false),
        'readOnly', COALESCE((t->>'readOnly')::boolean, false)
    ),
    '',
    'approved',
    jsonb_build_object(
        'name', t->>'name',
        'description', COALESCE(t->>'description', ''),
        'inputSchema', COALESCE(t->'inputSchema', '{"type":"object","properties":{}}'::jsonb),
        'destructive', COALESCE((t->>'destructive')::boolean, false),
        'readOnly', COALESCE((t->>'readOnly')::boolean, false)
    ),
    '',
    COALESCE(s."toolsRefreshedAt", CURRENT_TIMESTAMP),
    'migration'
FROM "McpServer" s, jsonb_array_elements(CASE WHEN jsonb_typeof(s."tools") = 'array' THEN s."tools" ELSE '[]'::jsonb END) t
WHERE t->>'name' IS NOT NULL
ON CONFLICT ("targetId", "name") DO NOTHING;

ALTER TABLE "McpServer" DROP COLUMN "tools";
