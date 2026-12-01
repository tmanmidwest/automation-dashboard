-- Stack Backups: a run whose snapshot was written but some files could not be read
-- (restic exit 3) is now its own status, `partial`, with the unreadable paths kept.
ALTER TABLE "StackBackupRun" ADD COLUMN "unreadable" JSONB;
ALTER TABLE "StackBackupRun" ADD COLUMN "unreadableCount" INTEGER;
