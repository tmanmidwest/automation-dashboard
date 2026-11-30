-- App Replicator delayed-deletion hold: a confirmed Delete schedules the teardown
-- a few minutes out instead of running it, so a wrong click can be cancelled.
ALTER TABLE "ReplicatorDeployment" ADD COLUMN "deleteAt" TIMESTAMP(3);
ALTER TABLE "ReplicatorDeployment" ADD COLUMN "deleteRequestedBy" TEXT;
CREATE INDEX "ReplicatorDeployment_deleteAt_idx" ON "ReplicatorDeployment"("deleteAt");
