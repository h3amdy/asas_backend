-- Platform-to-School Lesson Update Distribution
-- Additive migration + safe idempotent backfill

-- 1) LessonTemplate: metadata revision + forked source revisions + local modification flags
ALTER TABLE "lesson_templates"
  ADD COLUMN IF NOT EXISTS "metadata_revision" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "source_content_revision" INTEGER,
  ADD COLUMN IF NOT EXISTS "source_questions_revision" INTEGER,
  ADD COLUMN IF NOT EXISTS "source_metadata_revision" INTEGER,
  ADD COLUMN IF NOT EXISTS "content_modified_locally" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "questions_modified_locally" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "metadata_modified_locally" BOOLEAN NOT NULL DEFAULT false;

-- 2) ContentDistribution: distributed version/revisions + update metadata + teacher dismiss marker
ALTER TABLE "content_distributions"
  ADD COLUMN IF NOT EXISTS "distributed_version" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "distributed_content_revision" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "distributed_questions_revision" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "distributed_metadata_revision" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "last_update_sent_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "last_update_note" TEXT,
  ADD COLUMN IF NOT EXISTS "dismissed_version" INTEGER;

-- 3) DistributionBatch: batch type (INITIAL / UPDATE) + smart update counters
ALTER TABLE "distribution_batches"
  ADD COLUMN IF NOT EXISTS "batch_type" TEXT NOT NULL DEFAULT 'INITIAL',
  ADD COLUMN IF NOT EXISTS "updated_auto" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "notified_pending" INTEGER NOT NULL DEFAULT 0;

-- 4) Backfill ContentDistribution rows from current source platform LessonTemplate
UPDATE "content_distributions" cd
SET
  "distributed_version" = src."template_version",
  "distributed_content_revision" = src."content_revision",
  "distributed_questions_revision" = src."questions_revision",
  "distributed_metadata_revision" = src."metadata_revision"
FROM "lesson_templates" src
WHERE cd."source_lesson_template_id" = src."id";

-- 5) Backfill forked school LessonTemplate rows with clean baseline source version/revisions + local modification flags
UPDATE "lesson_templates" lt
SET
  "source_version" = src."template_version",
  "source_content_revision" = src."content_revision",
  "source_questions_revision" = src."questions_revision",
  "source_metadata_revision" = src."metadata_revision",
  "content_modified_locally" = (lt."content_revision" > 1),
  "questions_modified_locally" = (lt."questions_revision" > 1),
  "metadata_modified_locally" = (lt."title" IS DISTINCT FROM src."title" OR lt."cover_media_asset_id" IS DISTINCT FROM src."cover_media_asset_id")
FROM "lesson_templates" src
WHERE lt."source_template_id" = src."id"
  AND lt."source_template_id" IS NOT NULL;
