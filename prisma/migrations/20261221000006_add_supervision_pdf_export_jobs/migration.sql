-- M5: Persist Supervision async PDF export jobs in PostgreSQL (P6 durability gate)
CREATE TYPE "SupervisionPdfJobStatus" AS ENUM ('PENDING', 'RUNNING', 'READY', 'FAILED');

CREATE TABLE "supervision_pdf_export_jobs" (
    "id" SERIAL NOT NULL,
    "job_uuid" TEXT NOT NULL,
    "owner_account_kind" "SupervisionSessionAccountKind" NOT NULL,
    "owner_user_id" INTEGER NOT NULL,
    "report_type" VARCHAR(40) NOT NULL,
    "status" "SupervisionPdfJobStatus" NOT NULL DEFAULT 'PENDING',
    "row_count" INTEGER NOT NULL DEFAULT 0,
    "file_name" VARCHAR(200) NOT NULL,
    "storage_key" VARCHAR(255),
    "error_message" VARCHAR(500),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "supervision_pdf_export_jobs_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "supervision_pdf_export_jobs_job_uuid_key" ON "supervision_pdf_export_jobs"("job_uuid");
CREATE INDEX "supervision_pdf_jobs_owner_idx" ON "supervision_pdf_export_jobs"("owner_account_kind", "owner_user_id", "created_at");
CREATE INDEX "supervision_pdf_jobs_status_exp_idx" ON "supervision_pdf_export_jobs"("status", "expires_at");
CREATE INDEX "supervision_pdf_jobs_exp_idx" ON "supervision_pdf_export_jobs"("expires_at");
