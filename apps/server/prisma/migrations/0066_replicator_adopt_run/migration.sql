-- Portainer import step 2: adopt a Portainer stack in place.
CREATE TABLE "ReplicatorAdoptRun" (
    "id" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "deploymentId" TEXT,
    "portainerInstanceId" TEXT NOT NULL,
    "stackId" INTEGER NOT NULL,
    "stackName" TEXT NOT NULL,
    "endpointId" INTEGER NOT NULL,
    "targetInstanceId" TEXT NOT NULL,
    "project" TEXT NOT NULL,
    "repoTargetId" TEXT,
    "step" TEXT NOT NULL DEFAULT 'checking',
    "status" TEXT NOT NULL,
    "message" TEXT,
    "log" TEXT,
    "snapshotId" TEXT,
    "savedCompose" TEXT,
    "savedEnv" JSONB,
    "copiedFrom" TEXT,
    "copiedTo" TEXT,
    "portainerRemoved" BOOLEAN NOT NULL DEFAULT false,
    "newStackId" INTEGER,
    "actor" TEXT,
    "durationMs" INTEGER,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "ReplicatorAdoptRun_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ReplicatorAdoptRun_startedAt_idx" ON "ReplicatorAdoptRun"("startedAt");
