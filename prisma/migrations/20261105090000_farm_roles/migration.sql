-- More farm roles: the owner can invite managers, milkers, accountants and read-only viewers.
-- Existing STAFF keep their access unchanged.
ALTER TYPE "FarmRole" ADD VALUE IF NOT EXISTS 'MANAGER';
ALTER TYPE "FarmRole" ADD VALUE IF NOT EXISTS 'MILKER';
ALTER TYPE "FarmRole" ADD VALUE IF NOT EXISTS 'ACCOUNTANT';
ALTER TYPE "FarmRole" ADD VALUE IF NOT EXISTS 'VIEWER';

-- The role an invite grants when it is accepted.
ALTER TABLE "StaffInvite" ADD COLUMN "role" "FarmRole" NOT NULL DEFAULT 'STAFF';
