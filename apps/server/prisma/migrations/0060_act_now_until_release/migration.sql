-- Act Now fix cards: "Accept until a new release" snoozes (docs/act-now.md#when-no-update-fixes-it).
ALTER TABLE "ActNowState" ADD COLUMN "untilRelease" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "ActNowState" ADD COLUMN "releaseMark" TEXT;
