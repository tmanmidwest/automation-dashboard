-- How each Fabric/Health agent reaches Cerebro: encrypted (wss/https) or plaintext (docs/fabric-remote-access.md#encrypted-connection).
ALTER TABLE "Agent" ADD COLUMN IF NOT EXISTS "transportSecure" BOOLEAN;
ALTER TABLE "Agent" ADD COLUMN IF NOT EXISTS "transportVia" TEXT;
ALTER TABLE "Agent" ADD COLUMN IF NOT EXISTS "transportPeer" TEXT;
ALTER TABLE "Agent" ADD COLUMN IF NOT EXISTS "urlScheme" TEXT;
ALTER TABLE "Agent" ADD COLUMN IF NOT EXISTS "transportAt" TIMESTAMP(3);
