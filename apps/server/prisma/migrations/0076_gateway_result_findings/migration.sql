-- MCP Gateway result scanning (watch-only): findings per call, and a summary on each call.
ALTER TABLE "GatewayCall" ADD COLUMN "guardAction" TEXT;
ALTER TABLE "GatewayCall" ADD COLUMN "findingCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "GatewayCall" ADD COLUMN "findingSeverity" TEXT;
CREATE INDEX "GatewayCall_findingCount_at_idx" ON "GatewayCall"("findingCount", "at");

CREATE TABLE "GatewayFinding" (
    "id" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "callId" TEXT,
    "via" TEXT NOT NULL,
    "endpointId" TEXT,
    "endpointSlug" TEXT,
    "targetId" TEXT,
    "toolName" TEXT,
    "source" TEXT NOT NULL DEFAULT 'result',
    "category" TEXT NOT NULL,
    "ruleId" TEXT NOT NULL,
    "severity" TEXT NOT NULL,
    "action" TEXT NOT NULL DEFAULT 'logged',
    "excerpt" TEXT,
    "count" INTEGER NOT NULL DEFAULT 1,
    CONSTRAINT "GatewayFinding_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "GatewayFinding_at_idx" ON "GatewayFinding"("at");
CREATE INDEX "GatewayFinding_callId_idx" ON "GatewayFinding"("callId");
CREATE INDEX "GatewayFinding_targetId_at_idx" ON "GatewayFinding"("targetId", "at");
CREATE INDEX "GatewayFinding_endpointId_at_idx" ON "GatewayFinding"("endpointId", "at");
