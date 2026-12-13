-- Hardware health (agent 0.15+): drives / ZFS / ECC report + counter baselines,
-- and CPU temperature / power on samples and rollups. docs/health-monitoring.md#hardware
ALTER TABLE "AgentHealth" ADD COLUMN IF NOT EXISTS "hardware" JSONB;
ALTER TABLE "AgentHealth" ADD COLUMN IF NOT EXISTS "hardwareAt" TIMESTAMP(3);
ALTER TABLE "AgentHealth" ADD COLUMN IF NOT EXISTS "hardwareBaseline" JSONB;

ALTER TABLE "AgentHealthSample" ADD COLUMN IF NOT EXISTS "cpuTempC" DOUBLE PRECISION;
ALTER TABLE "AgentHealthSample" ADD COLUMN IF NOT EXISTS "cpuWatts" DOUBLE PRECISION;
ALTER TABLE "AgentHealthSample" ADD COLUMN IF NOT EXISTS "powerWatts" DOUBLE PRECISION;

ALTER TABLE "AgentHealthRollup" ADD COLUMN IF NOT EXISTS "cpuTempMax" DOUBLE PRECISION;
ALTER TABLE "AgentHealthRollup" ADD COLUMN IF NOT EXISTS "cpuWattsAvg" DOUBLE PRECISION;
ALTER TABLE "AgentHealthRollup" ADD COLUMN IF NOT EXISTS "powerAvg" DOUBLE PRECISION;
