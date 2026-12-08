-- MCP Gateway: "Disconnect" an OAuth sign-in so its current access token stops working at once.
CREATE TABLE "OAuthSignout" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "resource" TEXT NOT NULL DEFAULT '',
    "before" TIMESTAMP(3) NOT NULL,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "OAuthSignout_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "OAuthSignout_userId_clientId_resource_key" ON "OAuthSignout"("userId", "clientId", "resource");
CREATE INDEX "OAuthSignout_userId_clientId_idx" ON "OAuthSignout"("userId", "clientId");
