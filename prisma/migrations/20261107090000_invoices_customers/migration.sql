-- CreateEnum
CREATE TYPE "TopUpStatus" AS ENUM ('PENDING', 'PAID', 'FAILED');

-- CreateEnum
CREATE TYPE "CustomerKind" AS ENUM ('ACCOUNT', 'CREDIT');

-- CreateEnum
CREATE TYPE "BillingCycle" AS ENUM ('WEEKLY', 'MONTHLY');

-- CreateEnum
CREATE TYPE "InvoiceStatus" AS ENUM ('DRAFT', 'SENT', 'PARTIAL', 'PAID', 'VOID');

-- CreateEnum
CREATE TYPE "PayMethod" AS ENUM ('MPESA', 'CASH', 'BANK', 'OTHER');

-- CreateEnum
CREATE TYPE "ReminderChannel" AS ENUM ('SMS', 'EMAIL');

-- CreateEnum
CREATE TYPE "ReminderStatus" AS ENUM ('SENT', 'SIMULATED', 'FAILED', 'SKIPPED');

-- AlterTable
ALTER TABLE "Farm" ADD COLUMN     "invoicePrefix" TEXT NOT NULL DEFAULT 'INV',
ADD COLUMN     "invoiceSeq" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "kraPin" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "mpesaPaybill" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "mpesaTill" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "paybillAccount" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "reminderDays" INTEGER NOT NULL DEFAULT 7,
ADD COLUMN     "smsCredits" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "Sale" ADD COLUMN     "customerId" TEXT,
ADD COLUMN     "invoiceId" TEXT,
ADD COLUMN     "onAccount" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "SmsTopUp" (
    "id" TEXT NOT NULL,
    "farmId" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "credits" INTEGER NOT NULL,
    "phone" TEXT NOT NULL,
    "status" "TopUpStatus" NOT NULL DEFAULT 'PENDING',
    "checkoutRequestId" TEXT,
    "merchantRequestId" TEXT,
    "mpesaReceipt" TEXT,
    "amountPaid" INTEGER,
    "resultDesc" TEXT,
    "requestedById" TEXT,
    "adjustment" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "paidAt" TIMESTAMP(3),

    CONSTRAINT "SmsTopUp_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Customer" (
    "id" TEXT NOT NULL,
    "farmId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" "CustomerKind" NOT NULL DEFAULT 'CREDIT',
    "category" "SaleCategory" NOT NULL DEFAULT 'LOCAL',
    "phone" TEXT NOT NULL DEFAULT '',
    "email" TEXT NOT NULL DEFAULT '',
    "rate" DOUBLE PRECISION,
    "billingCycle" "BillingCycle" NOT NULL DEFAULT 'MONTHLY',
    "termsDays" INTEGER NOT NULL DEFAULT 7,
    "creditLimit" INTEGER,
    "autoInvoice" BOOLEAN NOT NULL DEFAULT false,
    "autoRemind" BOOLEAN NOT NULL DEFAULT false,
    "smsOptOut" BOOLEAN NOT NULL DEFAULT false,
    "language" TEXT NOT NULL DEFAULT 'en',
    "active" BOOLEAN NOT NULL DEFAULT true,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Customer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Invoice" (
    "id" TEXT NOT NULL,
    "farmId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "periodFrom" DATE NOT NULL,
    "periodTo" DATE NOT NULL,
    "issueDate" DATE NOT NULL,
    "dueDate" DATE NOT NULL,
    "litres" DOUBLE PRECISION NOT NULL,
    "total" INTEGER NOT NULL,
    "amountPaid" INTEGER NOT NULL DEFAULT 0,
    "status" "InvoiceStatus" NOT NULL DEFAULT 'DRAFT',
    "sentAt" TIMESTAMP(3),
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Invoice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CustomerPayment" (
    "id" TEXT NOT NULL,
    "farmId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "invoiceId" TEXT,
    "amount" INTEGER NOT NULL,
    "method" "PayMethod" NOT NULL,
    "reference" TEXT,
    "mpesaPaymentId" TEXT,
    "paidOn" DATE NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CustomerPayment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReminderLog" (
    "id" TEXT NOT NULL,
    "farmId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "invoiceId" TEXT,
    "channel" "ReminderChannel" NOT NULL,
    "to" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "status" "ReminderStatus" NOT NULL,
    "error" TEXT,
    "automatic" BOOLEAN NOT NULL DEFAULT false,
    "creditsUsed" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReminderLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SmsTopUp_checkoutRequestId_key" ON "SmsTopUp"("checkoutRequestId");

-- CreateIndex
CREATE UNIQUE INDEX "SmsTopUp_mpesaReceipt_key" ON "SmsTopUp"("mpesaReceipt");

-- CreateIndex
CREATE INDEX "SmsTopUp_farmId_createdAt_idx" ON "SmsTopUp"("farmId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Customer_farmId_name_key" ON "Customer"("farmId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "Customer_farmId_id_key" ON "Customer"("farmId", "id");

-- CreateIndex
CREATE INDEX "Invoice_farmId_customerId_idx" ON "Invoice"("farmId", "customerId");

-- CreateIndex
CREATE UNIQUE INDEX "Invoice_farmId_number_key" ON "Invoice"("farmId", "number");

-- CreateIndex
CREATE UNIQUE INDEX "Invoice_farmId_id_key" ON "Invoice"("farmId", "id");

-- CreateIndex
CREATE INDEX "CustomerPayment_farmId_customerId_idx" ON "CustomerPayment"("farmId", "customerId");

-- CreateIndex
CREATE INDEX "CustomerPayment_farmId_mpesaPaymentId_idx" ON "CustomerPayment"("farmId", "mpesaPaymentId");

-- CreateIndex
CREATE INDEX "ReminderLog_farmId_createdAt_idx" ON "ReminderLog"("farmId", "createdAt");

-- CreateIndex
CREATE INDEX "ReminderLog_farmId_customerId_idx" ON "ReminderLog"("farmId", "customerId");

-- CreateIndex
CREATE INDEX "Sale_farmId_customerId_idx" ON "Sale"("farmId", "customerId");

-- CreateIndex
CREATE INDEX "Sale_farmId_invoiceId_idx" ON "Sale"("farmId", "invoiceId");

-- AddForeignKey
ALTER TABLE "Sale" ADD CONSTRAINT "Sale_farmId_customerId_fkey" FOREIGN KEY ("farmId", "customerId") REFERENCES "Customer"("farmId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Sale" ADD CONSTRAINT "Sale_farmId_invoiceId_fkey" FOREIGN KEY ("farmId", "invoiceId") REFERENCES "Invoice"("farmId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SmsTopUp" ADD CONSTRAINT "SmsTopUp_farmId_fkey" FOREIGN KEY ("farmId") REFERENCES "Farm"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Customer" ADD CONSTRAINT "Customer_farmId_fkey" FOREIGN KEY ("farmId") REFERENCES "Farm"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_farmId_fkey" FOREIGN KEY ("farmId") REFERENCES "Farm"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_farmId_customerId_fkey" FOREIGN KEY ("farmId", "customerId") REFERENCES "Customer"("farmId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustomerPayment" ADD CONSTRAINT "CustomerPayment_farmId_fkey" FOREIGN KEY ("farmId") REFERENCES "Farm"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustomerPayment" ADD CONSTRAINT "CustomerPayment_farmId_customerId_fkey" FOREIGN KEY ("farmId", "customerId") REFERENCES "Customer"("farmId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustomerPayment" ADD CONSTRAINT "CustomerPayment_farmId_invoiceId_fkey" FOREIGN KEY ("farmId", "invoiceId") REFERENCES "Invoice"("farmId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReminderLog" ADD CONSTRAINT "ReminderLog_farmId_fkey" FOREIGN KEY ("farmId") REFERENCES "Farm"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReminderLog" ADD CONSTRAINT "ReminderLog_farmId_customerId_fkey" FOREIGN KEY ("farmId", "customerId") REFERENCES "Customer"("farmId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

