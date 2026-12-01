-- Cerebro plumbing: history of guarded socket-proxy checks and updates.
CREATE TABLE "PlumbingUpdate" (
    "id" TEXT NOT NULL,
    "instanceId" TEXT NOT NULL,
    "hostName" TEXT NOT NULL,
    "containerName" TEXT NOT NULL,
    "imageRef" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "verdict" TEXT,
    "reasons" JSONB,
    "fromImageId" TEXT,
    "toImageId" TEXT,
    "oldVersion" TEXT,
    "newVersion" TEXT,
    "message" TEXT,
    "log" JSONB,
    "jobId" TEXT,
    "actor" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "PlumbingUpdate_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "PlumbingUpdate_instanceId_startedAt_idx" ON "PlumbingUpdate"("instanceId", "startedAt");
