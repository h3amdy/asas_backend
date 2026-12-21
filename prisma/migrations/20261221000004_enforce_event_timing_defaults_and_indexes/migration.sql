-- M3b (Contract Phase): Set server-side DEFAULT NOW() / 'FALLBACK_SERVER' for future inserts
-- (guarantees safe code rollback without 23502 not_null_violation), enforce NOT NULL after Backfill,
-- and create partial/composite reporting indexes (using IF NOT EXISTS so production can pre-create CONCURRENTLY).

-- 1) Defaults (affects ONLY future inserts; never rewrites backfilled rows)
ALTER TABLE "student_lesson_results"
  ALTER COLUMN "received_at" SET DEFAULT NOW(),
  ALTER COLUMN "accepted_at" SET DEFAULT NOW(),
  ALTER COLUMN "effective_event_at" SET DEFAULT NOW(),
  ALTER COLUMN "clock_trust_status" SET DEFAULT 'FALLBACK_SERVER'::"EventClockTrustStatus";

-- 2) Enforce NOT NULL after Backfill verification
ALTER TABLE "student_lesson_results"
  ALTER COLUMN "received_at" SET NOT NULL,
  ALTER COLUMN "accepted_at" SET NOT NULL,
  ALTER COLUMN "effective_event_at" SET NOT NULL,
  ALTER COLUMN "clock_trust_status" SET NOT NULL;

-- 3) Partial & Composite Reporting & Idempotency Indexes (Database Design v1.7 §3.3)
CREATE UNIQUE INDEX IF NOT EXISTS "student_lesson_results_attempt_uidx"
  ON "student_lesson_results" ("student_id", "lesson_id", "attempt_uuid")
  WHERE "attempt_uuid" IS NOT NULL AND "is_deleted" = false;

CREATE INDEX IF NOT EXISTS "lesson_targets_section_pub_idx"
  ON "lesson_targets" ("section_id", "published_at")
  WHERE "published_at" IS NOT NULL;

CREATE INDEX IF NOT EXISTS "lesson_targets_lesson_pub_idx"
  ON "lesson_targets" ("lesson_id", "published_at")
  WHERE "published_at" IS NOT NULL;

CREATE INDEX IF NOT EXISTS "slp_student_eff_comp_idx"
  ON "student_lesson_progress" ("student_id", "effective_completed_at", "lesson_id")
  WHERE "is_deleted" = false AND "status" = 'COMPLETED';

CREATE INDEX IF NOT EXISTS "slp_lesson_eff_comp_idx"
  ON "student_lesson_progress" ("lesson_id", "effective_completed_at")
  WHERE "is_deleted" = false AND "status" = 'COMPLETED';

CREATE INDEX IF NOT EXISTS "slr_latest_attempt_idx"
  ON "student_lesson_results" ("student_id", "lesson_id", "effective_event_at" DESC, "accepted_at" DESC, "version" DESC, "id" DESC)
  WHERE "is_deleted" = false AND "total_points" > 0;

CREATE INDEX IF NOT EXISTS "slr_eff_event_idx"
  ON "student_lesson_results" ("effective_event_at", "student_id")
  WHERE "is_deleted" = false AND "total_points" > 0;

CREATE INDEX IF NOT EXISTS "enrollments_active_sec_year_idx"
  ON "student_enrollments" ("year_id", "section_id", "student_id")
  WHERE "is_deleted" = false AND "status" = 'ACTIVE';

CREATE INDEX IF NOT EXISTS "lessons_school_term_teacher_idx"
  ON "lessons" ("school_id", "year_id", "term_id", "teacher_id")
  WHERE "is_deleted" = false AND "is_active" = true;

CREATE INDEX IF NOT EXISTS "subjects_school_dict_idx"
  ON "subjects" ("school_id", "dictionary_id")
  WHERE "is_deleted" = false;
