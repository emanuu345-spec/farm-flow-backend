-- CreateEnum
CREATE TYPE "BillStatus" AS ENUM ('UNPAID', 'PARTIAL', 'PAID');

-- AlterTable
ALTER TABLE "Expense" ADD COLUMN     "billPaymentId" TEXT;

-- CreateTable
CREATE TABLE "SupplierBill" (
    "id" TEXT NOT NULL,
    "farmId" TEXT NOT NULL,
    "supplierId" TEXT,
    "supplierName" TEXT NOT NULL,
    "number" TEXT NOT NULL DEFAULT '',
    "billDate" DATE NOT NULL,
    "dueDate" DATE NOT NULL,
    "category" "ExpenseCategory" NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "lines" JSONB,
    "total" INTEGER NOT NULL,
    "amountPaid" INTEGER NOT NULL DEFAULT 0,
    "status" "BillStatus" NOT NULL DEFAULT 'UNPAID',
    "notes" TEXT,
    "attachmentName" TEXT,
    "attachmentType" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupplierBill_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupplierPayment" (
    "id" TEXT NOT NULL,
    "farmId" TEXT NOT NULL,
    "billId" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "method" "PayMethod" NOT NULL,
    "reference" TEXT,
    "paidOn" DATE NOT NULL,
    "note" TEXT,
    "expenseId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupplierPayment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupplierBillFile" (
    "id" TEXT NOT NULL,
    "farmId" TEXT NOT NULL,
    "billId" TEXT NOT NULL,
    "data" BYTEA NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupplierBillFile_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SupplierBill_farmId_dueDate_idx" ON "SupplierBill"("farmId", "dueDate");

-- CreateIndex
CREATE INDEX "SupplierBill_farmId_supplierId_idx" ON "SupplierBill"("farmId", "supplierId");

-- CreateIndex
CREATE UNIQUE INDEX "SupplierBill_farmId_id_key" ON "SupplierBill"("farmId", "id");

-- CreateIndex
CREATE INDEX "SupplierPayment_farmId_billId_idx" ON "SupplierPayment"("farmId", "billId");

-- CreateIndex
CREATE UNIQUE INDEX "SupplierBillFile_farmId_billId_key" ON "SupplierBillFile"("farmId", "billId");

-- CreateIndex
CREATE UNIQUE INDEX "Expense_billPaymentId_key" ON "Expense"("billPaymentId");

-- AddForeignKey
ALTER TABLE "SupplierBill" ADD CONSTRAINT "SupplierBill_farmId_fkey" FOREIGN KEY ("farmId") REFERENCES "Farm"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupplierPayment" ADD CONSTRAINT "SupplierPayment_farmId_fkey" FOREIGN KEY ("farmId") REFERENCES "Farm"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupplierPayment" ADD CONSTRAINT "SupplierPayment_farmId_billId_fkey" FOREIGN KEY ("farmId", "billId") REFERENCES "SupplierBill"("farmId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupplierBillFile" ADD CONSTRAINT "SupplierBillFile_farmId_fkey" FOREIGN KEY ("farmId") REFERENCES "Farm"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupplierBillFile" ADD CONSTRAINT "SupplierBillFile_farmId_billId_fkey" FOREIGN KEY ("farmId", "billId") REFERENCES "SupplierBill"("farmId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

