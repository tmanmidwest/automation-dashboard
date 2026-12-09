-- MCP Gateway result scanning actions: per-endpoint policy and tool exceptions (null = gateway default).
ALTER TABLE "GatewayEndpoint" ADD COLUMN "guardPolicy" JSONB;
ALTER TABLE "GatewayEndpoint" ADD COLUMN "guardExceptions" JSONB;
