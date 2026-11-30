-- App Replicator: remember where an app was imported from (Portainer import, docs/portainer-import.md).
ALTER TABLE "ReplicatorApp" ADD COLUMN "importedFrom" JSONB;
