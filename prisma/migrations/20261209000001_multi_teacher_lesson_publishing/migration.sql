-- DEC-027: Multi-teacher per-teacher lesson publishing, DB-level section conflict enforcement, and shared content transparency

-- 1. Track last editor metadata on lesson_templates
ALTER TABLE "lesson_templates"
  ADD COLUMN IF NOT EXISTS "last_edited_by_user_id" INTEGER,
  ADD COLUMN IF NOT EXISTS "last_edited_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "last_edit_scope" TEXT;

CREATE INDEX IF NOT EXISTS "lesson_templates_last_edited_by_idx"
  ON "lesson_templates" ("last_edited_by_user_id");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'lesson_templates_last_edited_by_user_id_fkey'
  ) THEN
    ALTER TABLE "lesson_templates"
      ADD CONSTRAINT "lesson_templates_last_edited_by_user_id_fkey"
      FOREIGN KEY ("last_edited_by_user_id") REFERENCES "users"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

-- 2. Track acknowledged revisions per teacher's Lesson row + active_template_id on lesson_targets
ALTER TABLE "lessons"
  ADD COLUMN IF NOT EXISTS "acknowledged_content_revision" INTEGER,
  ADD COLUMN IF NOT EXISTS "acknowledged_questions_revision" INTEGER;

CREATE INDEX IF NOT EXISTS "lessons_template_teacher_idx"
  ON "lessons" ("template_id", "teacher_id");

ALTER TABLE "lesson_targets"
  ADD COLUMN IF NOT EXISTS "active_template_id" INTEGER;

-- 3. Backfill acknowledged revisions for existing active/non-deleted lessons
--    so existing published lessons do not trigger false colleague-edit banners.
UPDATE "lessons" AS l
SET
  "acknowledged_content_revision" = COALESCE(l."acknowledged_content_revision", lt."content_revision"),
  "acknowledged_questions_revision" = COALESCE(l."acknowledged_questions_revision", lt."questions_revision")
FROM "lesson_templates" AS lt
WHERE l."template_id" = lt."id"
  AND l."is_deleted" = false
  AND (
    l."acknowledged_content_revision" IS NULL
    OR l."acknowledged_questions_revision" IS NULL
  );

-- 4. Fail-fast deduplication for duplicate active (template_id, teacher_id) rows in lessons.
--    NEVER hides/archives/deletes PUBLISHED, SCHEDULED, or student-referenced rows.
--    Only un-published, un-scheduled READY rows with zero student data are soft-deleted with a full snapshot in audit_logs.
DO $$
DECLARE
  dup RECORD;
  keep_id INTEGER;
  extra RECORD;
  has_blocking_refs BOOLEAN;
  target_snapshot JSONB;
BEGIN
  FOR dup IN
    SELECT "template_id", "teacher_id"
    FROM "lessons"
    WHERE "is_deleted" = false AND "status" <> 'ARCHIVED'
    GROUP BY "template_id", "teacher_id"
    HAVING COUNT(*) > 1
  LOOP
    SELECT l."id" INTO keep_id
    FROM "lessons" l
    WHERE l."template_id" = dup."template_id"
      AND l."teacher_id" = dup."teacher_id"
      AND l."is_deleted" = false
      AND l."status" <> 'ARCHIVED'
    ORDER BY
      (EXISTS (SELECT 1 FROM "student_lesson_results" r WHERE r."lesson_id" = l."id" AND r."is_deleted" = false)
       OR EXISTS (SELECT 1 FROM "student_lesson_progress" p WHERE p."lesson_id" = l."id" AND p."is_deleted" = false)) DESC,
      (EXISTS (SELECT 1 FROM "lesson_targets" lt WHERE lt."lesson_id" = l."id" AND (lt."published_at" IS NOT NULL OR lt."scheduled_at" IS NOT NULL))) DESC,
      (EXISTS (SELECT 1 FROM "lesson_delivery_logs" dl WHERE dl."lesson_id" = l."id")) DESC,
      CASE l."status"
        WHEN 'PUBLISHED' THEN 3
        WHEN 'SCHEDULED' THEN 2
        WHEN 'READY' THEN 1
        ELSE 0
      END DESC,
      l."id" DESC
    LIMIT 1;

    FOR extra IN
      SELECT l."id", l."uuid", l."school_id", l."teacher_id", l."status", l."link_type"
      FROM "lessons" l
      WHERE l."template_id" = dup."template_id"
        AND l."teacher_id" = dup."teacher_id"
        AND l."is_deleted" = false
        AND l."status" <> 'ARCHIVED'
        AND l."id" <> keep_id
    LOOP
      SELECT (
        extra."status" <> 'READY'
        OR EXISTS (
          SELECT 1 FROM "lesson_targets" lt
          WHERE lt."lesson_id" = extra."id"
            AND (lt."published_at" IS NOT NULL OR lt."scheduled_at" IS NOT NULL)
        )
        OR EXISTS (SELECT 1 FROM "lesson_delivery_logs" dl WHERE dl."lesson_id" = extra."id")
        OR EXISTS (SELECT 1 FROM "student_lesson_results" r WHERE r."lesson_id" = extra."id" AND r."is_deleted" = false)
        OR EXISTS (SELECT 1 FROM "student_lesson_progress" p WHERE p."lesson_id" = extra."id" AND p."is_deleted" = false)
      ) INTO has_blocking_refs;

      IF has_blocking_refs THEN
        RAISE EXCEPTION
          'DEC-027 migration aborted: duplicate active lesson_id=% for (template_id=%, teacher_id=%) has status=%, published/scheduled targets, delivery logs, or student data. Resolve manually before migrating.',
          extra."id", dup."template_id", dup."teacher_id", extra."status";
      END IF;

      SELECT COALESCE(
        jsonb_agg(jsonb_build_object('targetId', lt."id", 'sectionId', lt."section_id")),
        '[]'::jsonb
      ) INTO target_snapshot
      FROM "lesson_targets" lt
      WHERE lt."lesson_id" = extra."id";

      INSERT INTO "audit_logs" (
        "uuid", "actor_user_id", "school_id", "entity_type", "entity_id",
        "action", "old_values", "metadata"
      ) VALUES (
        gen_random_uuid()::text,
        extra."teacher_id",
        extra."school_id",
        'LESSON',
        extra."uuid",
        'MIGRATION_DEC027_DEDUP_READY_LESSON',
        jsonb_build_object(
          'lessonId', extra."id",
          'templateId', dup."template_id",
          'teacherId', extra."teacher_id",
          'status', extra."status",
          'linkType', extra."link_type",
          'targets', target_snapshot
        ),
        jsonb_build_object('keptLessonId', keep_id)
      );

      UPDATE "lessons"
      SET "is_deleted" = true, "deleted_at" = NOW()
      WHERE "id" = extra."id";
    END LOOP;
  END LOOP;
END $$;

-- 5. Fail-fast deduplication for cross-teacher active (template_id, section_id) conflicts in lesson_targets.
--    NEVER deletes PUBLISHED, SCHEDULED, or student-referenced targets.
DO $$
DECLARE
  conflict RECORD;
  keep_target_id INTEGER;
  extra_target RECORD;
  has_blocking_refs BOOLEAN;
  slot_snapshot JSONB;
BEGIN
  FOR conflict IN
    SELECT l."template_id", lt."section_id"
    FROM "lesson_targets" lt
    JOIN "lessons" l ON l."id" = lt."lesson_id"
    WHERE l."is_deleted" = false AND l."status" <> 'ARCHIVED'
    GROUP BY l."template_id", lt."section_id"
    HAVING COUNT(*) > 1
  LOOP
    SELECT lt."id" INTO keep_target_id
    FROM "lesson_targets" lt
    JOIN "lessons" l ON l."id" = lt."lesson_id"
    WHERE l."template_id" = conflict."template_id"
      AND lt."section_id" = conflict."section_id"
      AND l."is_deleted" = false
      AND l."status" <> 'ARCHIVED'
    ORDER BY
      (EXISTS (SELECT 1 FROM "student_lesson_results" r WHERE r."lesson_id" = l."id" AND r."is_deleted" = false)
       OR EXISTS (SELECT 1 FROM "student_lesson_progress" p WHERE p."lesson_id" = l."id" AND p."is_deleted" = false)) DESC,
      (lt."published_at" IS NOT NULL) DESC,
      (lt."scheduled_at" IS NOT NULL) DESC,
      (EXISTS (SELECT 1 FROM "lesson_delivery_logs" dl WHERE dl."target_id" = lt."id" OR dl."lesson_id" = l."id")) DESC,
      CASE l."status"
        WHEN 'PUBLISHED' THEN 3
        WHEN 'SCHEDULED' THEN 2
        WHEN 'READY' THEN 1
        ELSE 0
      END DESC,
      lt."id" DESC
    LIMIT 1;

    FOR extra_target IN
      SELECT
        lt."id" AS target_id,
        lt."uuid" AS target_uuid,
        lt."published_at",
        lt."scheduled_at",
        l."id" AS lesson_id,
        l."school_id",
        l."teacher_id",
        l."status" AS lesson_status
      FROM "lesson_targets" lt
      JOIN "lessons" l ON l."id" = lt."lesson_id"
      WHERE l."template_id" = conflict."template_id"
        AND lt."section_id" = conflict."section_id"
        AND l."is_deleted" = false
        AND l."status" <> 'ARCHIVED'
        AND lt."id" <> keep_target_id
    LOOP
      SELECT (
        extra_target."lesson_status" <> 'READY'
        OR extra_target."published_at" IS NOT NULL
        OR extra_target."scheduled_at" IS NOT NULL
        OR EXISTS (
          SELECT 1 FROM "lesson_delivery_logs" dl
          WHERE dl."target_id" = extra_target."target_id"
             OR dl."lesson_id" = extra_target."lesson_id"
        )
        OR EXISTS (SELECT 1 FROM "student_lesson_results" r WHERE r."lesson_id" = extra_target."lesson_id" AND r."is_deleted" = false)
        OR EXISTS (SELECT 1 FROM "student_lesson_progress" p WHERE p."lesson_id" = extra_target."lesson_id" AND p."is_deleted" = false)
      ) INTO has_blocking_refs;

      IF has_blocking_refs THEN
        RAISE EXCEPTION
          'DEC-027 migration aborted: cross-teacher target conflict for (template_id=%, section_id=%) involves active/published target_id=% on lesson_id=% (or delivery logs/student data). Resolve manually before migrating.',
          conflict."template_id", conflict."section_id", extra_target."target_id", extra_target."lesson_id";
      END IF;

      SELECT COALESCE(
        jsonb_agg(jsonb_build_object(
          'timetableSlotId', lts."timetable_slot_id",
          'weekDate', lts."week_date"
        )),
        '[]'::jsonb
      ) INTO slot_snapshot
      FROM "lesson_timetable_slots" lts
      WHERE lts."target_id" = extra_target."target_id";

      INSERT INTO "audit_logs" (
        "uuid", "actor_user_id", "school_id", "entity_type", "entity_id",
        "action", "old_values", "metadata"
      ) VALUES (
        gen_random_uuid()::text,
        extra_target."teacher_id",
        extra_target."school_id",
        'LESSON_TARGET',
        extra_target."target_uuid",
        'MIGRATION_DEC027_DEDUP_READY_TARGET',
        jsonb_build_object(
          'targetId', extra_target."target_id",
          'lessonId', extra_target."lesson_id",
          'templateId', conflict."template_id",
          'sectionId', conflict."section_id",
          'timetableSlots', slot_snapshot
        ),
        jsonb_build_object('keptTargetId', keep_target_id)
      );

      DELETE FROM "lesson_timetable_slots" WHERE "target_id" = extra_target."target_id";
      DELETE FROM "lesson_targets" WHERE "id" = extra_target."target_id";
    END LOOP;
  END LOOP;
END $$;

-- 6. Backfill active_template_id on lesson_targets (idempotent)
UPDATE "lesson_targets" AS lt
SET "active_template_id" = CASE
  WHEN l."is_deleted" = false AND l."status" <> 'ARCHIVED' THEN l."template_id"
  ELSE NULL
END
FROM "lessons" AS l
WHERE lt."lesson_id" = l."id"
  AND lt."active_template_id" IS DISTINCT FROM (
    CASE
      WHEN l."is_deleted" = false AND l."status" <> 'ARCHIVED' THEN l."template_id"
      ELSE NULL
    END
  );

-- 7. PostgreSQL Triggers to keep lesson_targets.active_template_id synchronized atomically
CREATE OR REPLACE FUNCTION "sync_lesson_target_active_template"()
RETURNS TRIGGER AS $$
DECLARE
  v_template_id INTEGER;
  v_is_deleted BOOLEAN;
  v_status TEXT;
BEGIN
  SELECT "template_id", "is_deleted", "status"
  INTO v_template_id, v_is_deleted, v_status
  FROM "lessons"
  WHERE "id" = NEW."lesson_id"
  FOR SHARE;

  IF FOUND AND v_is_deleted = false AND v_status <> 'ARCHIVED' THEN
    NEW."active_template_id" := v_template_id;
  ELSE
    NEW."active_template_id" := NULL;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "trg_lesson_targets_sync_active_template" ON "lesson_targets";
CREATE TRIGGER "trg_lesson_targets_sync_active_template"
  BEFORE INSERT OR UPDATE OF "lesson_id", "active_template_id" ON "lesson_targets"
  FOR EACH ROW
  EXECUTE FUNCTION "sync_lesson_target_active_template"();

CREATE OR REPLACE FUNCTION "sync_lesson_targets_on_lesson_change"()
RETURNS TRIGGER AS $$
BEGIN
  UPDATE "lesson_targets"
  SET "active_template_id" = CASE
    WHEN NEW."is_deleted" = false AND NEW."status" <> 'ARCHIVED' THEN NEW."template_id"
    ELSE NULL
  END
  WHERE "lesson_id" = NEW."id"
    AND "active_template_id" IS DISTINCT FROM (
      CASE
        WHEN NEW."is_deleted" = false AND NEW."status" <> 'ARCHIVED' THEN NEW."template_id"
        ELSE NULL
      END
    );

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "trg_lessons_sync_target_active_template" ON "lessons";
CREATE TRIGGER "trg_lessons_sync_target_active_template"
  AFTER UPDATE OF "is_deleted", "status", "template_id" ON "lessons"
  FOR EACH ROW
  EXECUTE FUNCTION "sync_lesson_targets_on_lesson_change"();

-- 8. Enforce DB-level uniqueness in PostgreSQL:
--    (a) At most one active non-archived Lesson per (template_id, teacher_id)
CREATE UNIQUE INDEX IF NOT EXISTS "lessons_template_teacher_active_uidx"
  ON "lessons" ("template_id", "teacher_id")
  WHERE "is_deleted" = false AND "status" <> 'ARCHIVED';

--    (b) At most one active non-archived LessonTarget per (template_id, section_id) across ALL teachers
CREATE UNIQUE INDEX IF NOT EXISTS "lesson_targets_active_template_section_uidx"
  ON "lesson_targets" ("active_template_id", "section_id")
  WHERE "active_template_id" IS NOT NULL;
