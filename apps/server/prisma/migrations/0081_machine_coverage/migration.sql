-- Health → Coverage: machines on the network and whether a Health agent covers them (docs/health-coverage.md).
CREATE TABLE "MachineCoverage" (
    "key" TEXT NOT NULL,
    "aliases" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "label" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "rule" TEXT,
    "agentId" TEXT,
    "snapshot" JSONB NOT NULL,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "stateSince" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decision" TEXT,
    "decisionReason" TEXT,
    "until" TIMESTAMP(3),
    "note" TEXT,
    "setBy" TEXT,
    "setAt" TIMESTAMP(3),
    "enrollAgentId" TEXT,
    "enrollAt" TIMESTAMP(3),

    CONSTRAINT "MachineCoverage_pkey" PRIMARY KEY ("key")
);

CREATE INDEX "MachineCoverage_state_idx" ON "MachineCoverage"("state");
