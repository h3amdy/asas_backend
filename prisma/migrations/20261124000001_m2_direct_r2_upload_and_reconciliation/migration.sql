-- M2: الرفع المباشر إلى R2 (غير الفيديو) + بروتوكول COMPLETING + تسييج R2 + RECONCILIATION_REQUIRED + B5
-- مرجع: docs/Media/MEDIA-PROCESSING-ARCH-001.md (v1.8 §5.2, §9.1)
-- هجرة إضافية 100%: لا تحذف أو تعيد تسمية أي عمود قائم ولا تغيّر أي بيانات موجودة.

-- 1. توسيع MediaUploadStatus بحالتَي COMPLETING و RECONCILIATION_REQUIRED (غير نهائية)
ALTER TYPE "MediaUploadStatus" ADD VALUE IF NOT EXISTS 'COMPLETING';
ALTER TYPE "MediaUploadStatus" ADD VALUE IF NOT EXISTS 'RECONCILIATION_REQUIRED';

-- 2. إضافة حقول الأصل والحالات الثلاث إلى media_assets
ALTER TABLE "media_assets"
  ADD COLUMN IF NOT EXISTS "original_storage_key" TEXT,
  ADD COLUMN IF NOT EXISTS "original_sha256" VARCHAR(64),
  ADD COLUMN IF NOT EXISTS "original_size_bytes" BIGINT,
  ADD COLUMN IF NOT EXISTS "original_content_type" VARCHAR(120),
  ADD COLUMN IF NOT EXISTS "original_status" VARCHAR(32) NOT NULL DEFAULT 'UPLOADING',
  ADD COLUMN IF NOT EXISTS "is_original_playable" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "variants_status" VARCHAR(24) NOT NULL DEFAULT 'NONE',
  ADD COLUMN IF NOT EXISTS "processing_profile_version" INTEGER NOT NULL DEFAULT 1;

-- 3. إضافة حقول الرفع المباشر وبروتوكول COMPLETING و E1 و RECONCILIATION_REQUIRED إلى media_upload_sessions
ALTER TABLE "media_upload_sessions"
  ADD COLUMN IF NOT EXISTS "upload_transport" VARCHAR(32) NOT NULL DEFAULT 'VPS_CHUNKED',
  ADD COLUMN IF NOT EXISTS "completing_started_at" TIMESTAMPTZ(3),
  ADD COLUMN IF NOT EXISTS "completing_token" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "completing_lease_until" TIMESTAMPTZ(3),
  ADD COLUMN IF NOT EXISTS "completion_phase" VARCHAR(32),
  ADD COLUMN IF NOT EXISTS "complete_request_started_at" TIMESTAMPTZ(3),
  ADD COLUMN IF NOT EXISTS "complete_attempt_count" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "last_complete_attempt_at" TIMESTAMPTZ(3),
  ADD COLUMN IF NOT EXISTS "verified_parts_json" JSONB,
  ADD COLUMN IF NOT EXISTS "expected_sha256" VARCHAR(64),
  ADD COLUMN IF NOT EXISTS "recovery_attempt_count" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "last_recovery_probe_at" TIMESTAMPTZ(3),
  ADD COLUMN IF NOT EXISTS "last_recovery_result" VARCHAR(64),
  ADD COLUMN IF NOT EXISTS "reconciliation_decision" VARCHAR(64),
  ADD COLUMN IF NOT EXISTS "reconciled_by" VARCHAR(64),
  ADD COLUMN IF NOT EXISTS "reconciled_at" TIMESTAMPTZ(3),
  ADD COLUMN IF NOT EXISTS "r2_upload_id" TEXT,
  ADD COLUMN IF NOT EXISTS "r2_temp_key" TEXT,
  ADD COLUMN IF NOT EXISTS "client_request_uuid" VARCHAR(64);

CREATE INDEX IF NOT EXISTS "media_upload_sessions_completing_lease_idx"
  ON "media_upload_sessions"("status", "completing_lease_until");

CREATE UNIQUE INDEX IF NOT EXISTS "media_upload_sessions_school_client_req_uidx"
  ON "media_upload_sessions"("uploader_user_id", "client_request_uuid")
  WHERE "uploader_user_id" IS NOT NULL AND "client_request_uuid" IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "media_upload_sessions_platform_client_req_uidx"
  ON "media_upload_sessions"("platform_user_id", "client_request_uuid")
  WHERE "platform_user_id" IS NOT NULL AND "client_request_uuid" IS NOT NULL;

-- 4. جدول تعويض الأيتام الدائم والحجر للمراجعة (media_r2_orphan_cleanup)
CREATE TABLE IF NOT EXISTS "media_r2_orphan_cleanup" (
  "id" SERIAL PRIMARY KEY,
  "storage_key" TEXT NOT NULL,
  "r2_upload_id" TEXT,
  "session_id" INTEGER,
  "asset_id" INTEGER,
  "reason" VARCHAR(120) NOT NULL,
  "status" VARCHAR(24) NOT NULL DEFAULT 'PENDING',
  "attempt_count" INTEGER NOT NULL DEFAULT 0,
  "next_retry_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "last_error" TEXT,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS "media_r2_orphan_cleanup_status_retry_idx"
  ON "media_r2_orphan_cleanup"("status", "next_retry_at");

-- 5. إضافة أعمدة الأولوية والتتبع في media_processing_jobs
ALTER TABLE "media_processing_jobs"
  ADD COLUMN IF NOT EXISTS "priority" INTEGER NOT NULL DEFAULT 50,
  ADD COLUMN IF NOT EXISTS "worker_type" VARCHAR(32) NOT NULL DEFAULT 'ANY',
  ADD COLUMN IF NOT EXISTS "progress_percent" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "last_progress_at" TIMESTAMPTZ(3),
  ADD COLUMN IF NOT EXISTS "profile_version" INTEGER NOT NULL DEFAULT 1;

CREATE INDEX IF NOT EXISTS "media_jobs_priority_claim_idx"
  ON "media_processing_jobs"("status", "priority" DESC, "next_retry_at" ASC);
