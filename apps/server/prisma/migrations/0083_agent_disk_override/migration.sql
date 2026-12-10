-- Health → Disks: per-disk Ignore / Watch choices (docs/health-monitoring.md → Disks).
CREATE TABLE "AgentDiskOverride" (
    "id" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "mount" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "totalBytes" BIGINT,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AgentDiskOverride_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AgentDiskOverride_agentId_mount_key" ON "AgentDiskOverride"("agentId", "mount");

ALTER TABLE "AgentDiskOverride" ADD CONSTRAINT "AgentDiskOverride_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent"("id") ON DELETE CASCADE ON UPDATE CASCADE;
