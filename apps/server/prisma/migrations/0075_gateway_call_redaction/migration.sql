-- Call log privacy (MCP Gateway): scrub counts and the rule-set version per row.
-- Existing rows start at version 0 and are re-scrubbed by the nightly job (or "Re-scrub now").
ALTER TABLE "GatewayCall" ADD COLUMN "redactions" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "GatewayCall" ADD COLUMN "redactVersion" INTEGER NOT NULL DEFAULT 0;
CREATE INDEX "GatewayCall_redactVersion_idx" ON "GatewayCall"("redactVersion");
