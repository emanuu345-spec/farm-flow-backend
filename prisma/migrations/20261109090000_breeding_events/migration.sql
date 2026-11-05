-- CreateEnum
CREATE TYPE "BreedingKind" AS ENUM ('HEAT', 'AI', 'NATURAL_SERVICE', 'PREGNANCY_CHECK', 'CALVING', 'ABORTION', 'DRY_OFF');

-- CreateTable
CREATE TABLE "BreedingEvent" (
    "id" TEXT NOT NULL,
    "farmId" TEXT NOT NULL,
    "cowId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "kind" "BreedingKind" NOT NULL,
    "bull" TEXT,
    "technician" TEXT,
    "cost" INTEGER NOT NULL DEFAULT 0,
    "result" TEXT,
    "calfSex" TEXT,
    "calfCowId" TEXT,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BreedingEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "BreedingEvent_farmId_date_idx" ON "BreedingEvent"("farmId", "date");

-- CreateIndex
CREATE INDEX "BreedingEvent_farmId_cowId_idx" ON "BreedingEvent"("farmId", "cowId");

-- AddForeignKey
ALTER TABLE "BreedingEvent" ADD CONSTRAINT "BreedingEvent_farmId_fkey" FOREIGN KEY ("farmId") REFERENCES "Farm"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BreedingEvent" ADD CONSTRAINT "BreedingEvent_farmId_cowId_fkey" FOREIGN KEY ("farmId", "cowId") REFERENCES "Cow"("farmId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

