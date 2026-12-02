-- Portainer import step 3: adopt onto another host, and adopt queues.
ALTER TABLE "ReplicatorAdoptRun" ADD COLUMN "mode" TEXT NOT NULL DEFAULT 'in-place';
ALTER TABLE "ReplicatorAdoptRun" ADD COLUMN "sourceInstanceId" TEXT;
ALTER TABLE "ReplicatorAdoptRun" ADD COLUMN "copyBinds" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "ReplicatorAdoptRun" ADD COLUMN "previousCompose" TEXT;
ALTER TABLE "ReplicatorAdoptRun" ADD COLUMN "batchId" TEXT;

CREATE INDEX "ReplicatorAdoptRun_batchId_idx" ON "ReplicatorAdoptRun"("batchId");
