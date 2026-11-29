-- AlterTable
-- Defaults to false so every existing account, verified or not, stays ungated.
ALTER TABLE "users" ADD COLUMN "emailVerificationPending" BOOLEAN NOT NULL DEFAULT false;
