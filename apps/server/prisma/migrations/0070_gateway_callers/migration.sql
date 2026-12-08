-- AlterTable
ALTER TABLE "ApiToken" ADD COLUMN     "endpointIds" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- AlterTable
ALTER TABLE "OAuthClient" ADD COLUMN     "approvedAt" TIMESTAMP(3),
ADD COLUMN     "approvedBy" TEXT,
ADD COLUMN     "clientUri" TEXT,
ADD COLUMN     "logoUri" TEXT,
ADD COLUMN     "metadataFetchedAt" TIMESTAMP(3),
ADD COLUMN     "metadataUrl" TEXT,
ADD COLUMN     "registeredFromIp" TEXT,
ADD COLUMN     "source" TEXT NOT NULL DEFAULT 'admin',
ADD COLUMN     "status" TEXT NOT NULL DEFAULT 'active';

-- CreateTable
CREATE TABLE "GatewayGrant" (
    "id" TEXT NOT NULL,
    "endpointId" TEXT NOT NULL,
    "principalType" TEXT NOT NULL,
    "principalId" TEXT NOT NULL,
    "actAsUserId" TEXT,
    "access" TEXT NOT NULL DEFAULT 'full',
    "toolAllow" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "toolDeny" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "rateLimitPerMin" INTEGER,
    "expiresAt" TIMESTAMP(3),
    "note" TEXT,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "lastUsedAt" TIMESTAMP(3),

    CONSTRAINT "GatewayGrant_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "GatewayGrant_endpointId_idx" ON "GatewayGrant"("endpointId");

-- CreateIndex
CREATE INDEX "GatewayGrant_principalType_principalId_idx" ON "GatewayGrant"("principalType", "principalId");

-- AddForeignKey
ALTER TABLE "GatewayGrant" ADD CONSTRAINT "GatewayGrant_endpointId_fkey" FOREIGN KEY ("endpointId") REFERENCES "GatewayEndpoint"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Keep today's access working: every user who could use the gateway before (a role holding
-- gateway:manage; the admin role may not hold it yet if the roles reconcile hasn't run) gets a full grant on every existing endpoint.
INSERT INTO "GatewayGrant" ("id", "endpointId", "principalType", "principalId", "access", "note", "createdBy", "updatedAt")
SELECT 'gwg_' || md5(e."id" || ':' || u."id"), e."id", 'user', u."id", 'full', 'Created by the upgrade so existing access keeps working.', 'migration', CURRENT_TIMESTAMP
FROM "User" u
JOIN "Role" r ON r."id" = u."roleId"
CROSS JOIN "GatewayEndpoint" e
WHERE u."disabled" = false AND (r."slug" = 'admin' OR 'gateway:manage' = ANY(r."permissions"));
