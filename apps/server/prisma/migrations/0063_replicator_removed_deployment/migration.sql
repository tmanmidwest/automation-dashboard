-- App Replicator: keep removed deployments restorable (docs/app-replicator.md#restoring-a-removed-deployment).
CREATE TABLE "ReplicatorRemovedDeployment" (
    "id" TEXT NOT NULL,
    "deploymentId" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "appName" TEXT NOT NULL,
    "targetKind" TEXT NOT NULL DEFAULT 'docker',
    "dockerInstanceId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "project" TEXT NOT NULL,
    "values" JSONB NOT NULL DEFAULT '{}',
    "secretVars" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "extraEnv" JSONB NOT NULL DEFAULT '{}',
    "extraSecretVars" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "extraMounts" JSONB NOT NULL DEFAULT '[]',
    "ports" JSONB NOT NULL DEFAULT '[]',
    "ingress" JSONB NOT NULL DEFAULT '[]',
    "deployedCommit" TEXT,
    "removedBy" TEXT,
    "removedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReplicatorRemovedDeployment_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ReplicatorRemovedDeployment_dockerInstanceId_project_idx" ON "ReplicatorRemovedDeployment"("dockerInstanceId", "project");
