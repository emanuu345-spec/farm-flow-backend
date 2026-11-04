-- Why a sale was allowed to exceed the milk recorded for its day (blank for normal sales).
ALTER TABLE "Sale" ADD COLUMN "overrideReason" TEXT;
