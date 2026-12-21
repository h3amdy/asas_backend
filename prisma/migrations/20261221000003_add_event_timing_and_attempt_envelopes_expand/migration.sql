-- M3a (Expand Phase): Add Event Timing columns (NULLABLE, ZERO DEFAULT on timestamps/clock_trust_status)
-- and Offline Sync Attempt Envelopes (D-03 / R-02 / C-01 b)
-- CRITICAL PG RULE: Do NOT add DEFAULT NOW() here so existing legacy rows stay NULL for accurate Backfill!

-- 1) Enums
CREATE TYPE "EventClockTrustStatus" AS ENUM (
  'TRUSTED',
  'CLAMPED_FUTURE',
  'CLAMPED_BEFORE_PUBLISH',
  'CLAMPED_BACKDATE',
  'FALLBACK_SERVER'
);

CREATE TYPE "SyncAttemptEnvelopeStatus" AS ENUM (
  'OPEN',
  'DERIVED',
  'EXPIRED'
);

-- 2) StudentLessonProgress timing columns (all nullable except is_legacy_backfill)
ALTER TABLE "student_lesson_progress"
  ADD COLUMN "completed_at" TIMESTAMPTZ(3),
  ADD COLUMN "occurred_at" TIMESTAMPTZ(3),
  ADD COLUMN "received_at" TIMESTAMPTZ(3),
  ADD COLUMN "accepted_at" TIMESTAMPTZ(3),
  ADD COLUMN "effective_completed_at" TIMESTAMPTZ(3),
  ADD COLUMN "clock_trust_status" "EventClockTrustStatus",
  ADD COLUMN "is_legacy_backfill" BOOLEAN NOT NULL DEFAULT false;

-- 3) StudentLessonResult timing columns (NULLABLE & NO DEFAULT in M3a!)
ALTER TABLE "student_lesson_results"
  ADD COLUMN "attempt_uuid" VARCHAR(120),
  ADD COLUMN "occurred_at" TIMESTAMPTZ(3),
  ADD COLUMN "received_at" TIMESTAMPTZ(3),
  ADD COLUMN "accepted_at" TIMESTAMPTZ(3),
  ADD COLUMN "effective_event_at" TIMESTAMPTZ(3),
  ADD COLUMN "clock_trust_status" "EventClockTrustStatus",
  ADD COLUMN "is_legacy_backfill" BOOLEAN NOT NULL DEFAULT false;

-- 4) Offline Attempt Envelopes (D-03)
CREATE TABLE "student_sync_attempt_envelopes" (
  "id" SERIAL NOT NULL,
  "student_id" INTEGER NOT NULL,
  "lesson_id" INTEGER NOT NULL,
  "attempt_uuid" VARCHAR(120) NOT NULL,
  "questions_revision" INTEGER NOT NULL,
  "expected_question_ids" INTEGER[] NOT NULL,
  "occurred_at" TIMESTAMPTZ(3),
  "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "effective_event_at" TIMESTAMPTZ(3),
  "clock_trust_status" "EventClockTrustStatus",
  "status" "SyncAttemptEnvelopeStatus" NOT NULL DEFAULT 'OPEN',
  "derived_result_id" INTEGER,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL,

  CONSTRAINT "student_sync_attempt_envelopes_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "student_sync_attempt_envelopes_status_chk" CHECK (
    ("status" = 'DERIVED'
      AND "derived_result_id" IS NOT NULL
      AND "effective_event_at" IS NOT NULL
      AND "clock_trust_status" IS NOT NULL)
    OR
    ("status" IN ('OPEN', 'EXPIRED')
      AND "derived_result_id" IS NULL)
  ),
  CONSTRAINT "student_sync_attempt_envelopes_questions_chk" CHECK (
    "questions_revision" >= 1
    AND cardinality("expected_question_ids") > 0
  )
);

CREATE UNIQUE INDEX "student_sync_attempt_envelopes_derived_result_id_key"
  ON "student_sync_attempt_envelopes"("derived_result_id");

CREATE UNIQUE INDEX "student_sync_attempt_envelopes_idemp_uidx"
  ON "student_sync_attempt_envelopes"("student_id", "lesson_id", "attempt_uuid");

CREATE INDEX "student_sync_attempt_envelopes_open_idx"
  ON "student_sync_attempt_envelopes"("student_id", "lesson_id", "status");

CREATE INDEX "student_sync_attempt_envelopes_cleanup_idx"
  ON "student_sync_attempt_envelopes"("status", "updated_at");

ALTER TABLE "student_sync_attempt_envelopes"
  ADD CONSTRAINT "student_sync_attempt_envelopes_student_id_fkey"
  FOREIGN KEY ("student_id") REFERENCES "students"("user_id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "student_sync_attempt_envelopes"
  ADD CONSTRAINT "student_sync_attempt_envelopes_lesson_id_fkey"
  FOREIGN KEY ("lesson_id") REFERENCES "lessons"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "student_sync_attempt_envelopes"
  ADD CONSTRAINT "student_sync_attempt_envelopes_derived_result_id_fkey"
  FOREIGN KEY ("derived_result_id") REFERENCES "student_lesson_results"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 5) Isolated Answers per Attempt Envelope
CREATE TABLE "student_sync_attempt_answers" (
  "envelope_id" INTEGER NOT NULL,
  "question_id" INTEGER NOT NULL,
  "answer_value" TEXT NOT NULL,
  "correctness" TEXT NOT NULL,
  "is_correct" BOOLEAN,
  "score_awarded" DOUBLE PRECISION NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL,

  CONSTRAINT "student_sync_attempt_answers_pkey" PRIMARY KEY ("envelope_id", "question_id")
);

CREATE INDEX "student_sync_attempt_answers_question_idx"
  ON "student_sync_attempt_answers"("question_id");

ALTER TABLE "student_sync_attempt_answers"
  ADD CONSTRAINT "student_sync_attempt_answers_envelope_id_fkey"
  FOREIGN KEY ("envelope_id") REFERENCES "student_sync_attempt_envelopes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "student_sync_attempt_answers"
  ADD CONSTRAINT "student_sync_attempt_answers_question_id_fkey"
  FOREIGN KEY ("question_id") REFERENCES "questions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
