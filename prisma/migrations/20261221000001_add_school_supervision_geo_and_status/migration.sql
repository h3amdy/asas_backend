-- M1: Supervision Geo, Sector, Exclusion, and Student Accounts Readiness on School
-- Strictly additive & backward-compatible (SRS Database Design v1.7)

-- CreateEnum
CREATE TYPE "SchoolSector" AS ENUM ('GOVERNMENT', 'PRIVATE');

-- AlterTable
ALTER TABLE "School"
  ADD COLUMN "district_id" INTEGER,
  ADD COLUMN "sector" "SchoolSector",
  ADD COLUMN "is_excluded_from_supervision" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "student_accounts_ready_at" TIMESTAMPTZ(3);

-- CreateIndex
CREATE INDEX "school_supervision_district_idx"
  ON "School"("district_id", "isDeleted", "isActive", "is_excluded_from_supervision");

-- CreateIndex
CREATE INDEX "school_sector_deleted_idx"
  ON "School"("sector", "isDeleted");

-- CreateIndex (Composite FK target for supervision_users(district_id, province_id))
CREATE UNIQUE INDEX "districts_id_province_key"
  ON "districts"("id", "province_id");

-- AddForeignKey
ALTER TABLE "School"
  ADD CONSTRAINT "School_district_id_fkey"
  FOREIGN KEY ("district_id") REFERENCES "districts"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
