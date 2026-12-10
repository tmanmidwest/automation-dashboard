-- Definition scanning (tool poisoning): findings for each pinned tool, refreshed on every check.
ALTER TABLE "GatewayTargetTool" ADD COLUMN "defFindings" JSONB;
