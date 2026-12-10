-- Notification delivery: lasting dedupe, held roll-ups (quiet hours, burst guard), morning digest.
ALTER TABLE "NotificationLog" ADD COLUMN "dedupeKey" TEXT;
ALTER TABLE "NotificationLog" ADD COLUMN "body" TEXT;
ALTER TABLE "NotificationLog" ADD COLUMN "heldFor" TEXT;
ALTER TABLE "NotificationLog" ADD COLUMN "releasedAt" TIMESTAMP(3);
ALTER TABLE "NotificationLog" ADD COLUMN "subject" TEXT;
ALTER TABLE "NotificationLog" ADD COLUMN "extra" JSONB;

CREATE INDEX "NotificationLog_channel_dedupeKey_createdAt_idx" ON "NotificationLog"("channel", "dedupeKey", "createdAt");
CREATE INDEX "NotificationLog_status_releasedAt_idx" ON "NotificationLog"("status", "releasedAt");
