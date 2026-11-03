-- AlterTable
ALTER TABLE "SupportAccessGrant" ADD COLUMN     "approvedAt" TIMESTAMP(3),
ADD COLUMN     "durationMinutes" INTEGER NOT NULL,
ALTER COLUMN "approvedById" DROP NOT NULL;

-- CreateTable
CREATE TABLE "OwnerInvite" (
    "id" TEXT NOT NULL,
    "farmName" TEXT NOT NULL,
    "label" TEXT,
    "tokenHash" TEXT NOT NULL,
    "createdByAdminId" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "usedFarmId" TEXT,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OwnerInvite_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "OwnerInvite_tokenHash_key" ON "OwnerInvite"("tokenHash");

-- CreateIndex
CREATE UNIQUE INDEX "OwnerInvite_usedFarmId_key" ON "OwnerInvite"("usedFarmId");

-- CreateIndex
CREATE INDEX "OwnerInvite_createdAt_idx" ON "OwnerInvite"("createdAt");

-- AddForeignKey
ALTER TABLE "OwnerInvite" ADD CONSTRAINT "OwnerInvite_createdByAdminId_fkey" FOREIGN KEY ("createdByAdminId") REFERENCES "PlatformAdmin"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

