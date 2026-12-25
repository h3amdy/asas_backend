-- Phase 3: Targeted missing reporting indexes + pg_trgm Arabic normalized search

-- 1) Extension + IMMUTABLE Arabic normalizer (أ/إ/آ/ٱ -> ا, ة -> ه, ى -> ي, strip tashkeel & tatweel)
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE OR REPLACE FUNCTION public.normalize_arabic_search(input TEXT)
RETURNS TEXT
LANGUAGE SQL
IMMUTABLE
STRICT
PARALLEL SAFE
AS $$
  SELECT LOWER(
    BTRIM(
      REGEXP_REPLACE(
        TRANSLATE(
          REGEXP_REPLACE(
            input,
            E'[\u064B-\u065F\u0670\u0640]',
            '',
            'g'
          ),
          'أإآٱةى',
          'ااااهي'
        ),
        '\s+',
        ' ',
        'g'
      )
    )
  );
$$;

-- 2) Truly missing B-tree indexes (slr_latest_attempt_idx, slp_student_eff_comp_idx, slp_lesson_eff_comp_idx already exist)
CREATE INDEX IF NOT EXISTS "slr_lesson_active_idx"
  ON "student_lesson_results" ("lesson_id")
  WHERE "is_deleted" = false;

CREATE INDEX IF NOT EXISTS "lessons_school_term_active_idx"
  ON "lessons" ("school_id", "term_id")
  WHERE "is_deleted" = false AND "is_active" = true;

CREATE INDEX IF NOT EXISTS "lessons_teacher_term_active_idx"
  ON "lessons" ("teacher_id", "term_id")
  WHERE "is_deleted" = false AND "is_active" = true;

-- 3) GIN trigram indexes for Arabic-normalized student, teacher, and school search
CREATE INDEX IF NOT EXISTS "users_name_norm_trgm_idx"
  ON "users" USING GIN (public.normalize_arabic_search("name") gin_trgm_ops)
  WHERE "is_deleted" = false AND "is_active" = true;

CREATE INDEX IF NOT EXISTS "school_name_norm_trgm_idx"
  ON "School" USING GIN (
    public.normalize_arabic_search(COALESCE(NULLIF(BTRIM("displayName"), ''), "name")) gin_trgm_ops
  )
  WHERE "isDeleted" = false AND "isActive" = true;
