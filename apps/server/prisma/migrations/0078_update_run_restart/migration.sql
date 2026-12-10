-- Follow a machine through the restart after OS updates (docs/os-updates.md).
ALTER TABLE "AgentUpdateRun" ADD COLUMN "restartPhase" TEXT;
ALTER TABLE "AgentUpdateRun" ADD COLUMN "restartAt" TIMESTAMP(3);
ALTER TABLE "AgentUpdateRun" ADD COLUMN "wentDownAt" TIMESTAMP(3);
ALTER TABLE "AgentUpdateRun" ADD COLUMN "cameBackAt" TIMESTAMP(3);
ALTER TABLE "AgentUpdateRun" ADD COLUMN "verifiedAt" TIMESTAMP(3);
