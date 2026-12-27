-- App Replicator: newer release tag for apps pinned to a version tag (docs/app-replicator.md#update-checks).
ALTER TABLE "ReplicatorApp" ADD COLUMN IF NOT EXISTS "newerRelease" TEXT;
