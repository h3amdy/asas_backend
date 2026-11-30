-- Add seen revision tracking columns to student_lesson_progress
ALTER TABLE "student_lesson_progress"
  ADD COLUMN IF NOT EXISTS "seen_content_revision" INTEGER,
  ADD COLUMN IF NOT EXISTS "seen_questions_revision" INTEGER;

-- Backfill existing COMPLETED progress rows to current template revisions
-- AND bump updated_at so existing mobile devices receive the backfilled values
-- on their next delta Sync Pull (prevents seen_*_revision staying NULL locally).
UPDATE "student_lesson_progress" AS slp
SET
  "seen_content_revision" = COALESCE(slp."seen_content_revision", lt."content_revision"),
  "seen_questions_revision" = COALESCE(slp."seen_questions_revision", lt."questions_revision"),
  "updated_at" = NOW()
FROM "lessons" AS l
INNER JOIN "lesson_templates" AS lt ON lt."id" = l."template_id"
WHERE slp."lesson_id" = l."id"
  AND slp."status" = 'COMPLETED'
  AND slp."is_deleted" = false
  AND (
    slp."seen_content_revision" IS NULL
    OR slp."seen_questions_revision" IS NULL
  );
