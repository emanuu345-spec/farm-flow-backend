-- CreateEnum
CREATE TYPE "HealthKind" AS ENUM ('TREATMENT', 'VACCINATION', 'DEWORMING', 'VET_VISIT', 'ILLNESS', 'OTHER');

-- CreateTable
CREATE TABLE "HealthEvent" (
    "id" TEXT NOT NULL,
    "farmId" TEXT NOT NULL,
    "cowId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "kind" "HealthKind" NOT NULL,
    "condition" TEXT,
    "drug" TEXT,
    "dose" TEXT,
    "vet" TEXT,
    "cost" INTEGER NOT NULL DEFAULT 0,
    "milkWithdrawalDays" INTEGER NOT NULL DEFAULT 0,
    "meatWithdrawalDays" INTEGER NOT NULL DEFAULT 0,
    "nextDue" DATE,
    "expenseId" TEXT,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "HealthEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "HealthEvent_farmId_date_idx" ON "HealthEvent"("farmId", "date");

-- CreateIndex
CREATE INDEX "HealthEvent_farmId_cowId_idx" ON "HealthEvent"("farmId", "cowId");

-- AddForeignKey
ALTER TABLE "HealthEvent" ADD CONSTRAINT "HealthEvent_farmId_fkey" FOREIGN KEY ("farmId") REFERENCES "Farm"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HealthEvent" ADD CONSTRAINT "HealthEvent_farmId_cowId_fkey" FOREIGN KEY ("farmId", "cowId") REFERENCES "Cow"("farmId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

