-- M4: جداول اللقطات الإحصائية وقائمة المدارس المتأثرة (Supervision Reporting Snapshots — R-07)
-- جداول مشتقة 100% — صفر قفل على الجداول الإنتاجية، قابلة لإعادة البناء الكامل دون فقدان بيانات أصلية.

CREATE TABLE "rpt_student_term_snapshots" (
    "school_id" INTEGER NOT NULL,
    "year_id" INTEGER NOT NULL,
    "term_id" INTEGER NOT NULL,
    "student_id" INTEGER NOT NULL,
    "grade_id" INTEGER NOT NULL,
    "section_id" INTEGER NOT NULL,
    "has_logged_in" BOOLEAN NOT NULL,
    "due_lessons_count" INTEGER NOT NULL,
    "completed_due_count" INTEGER NOT NULL,
    "completion_percent" DECIMAL(6,3),
    "evaluated_lessons_count" INTEGER NOT NULL,
    "earned_points_sum" DOUBLE PRECISION NOT NULL,
    "total_points_sum" DOUBLE PRECISION NOT NULL,
    "understanding_percent" DECIMAL(6,3),
    "last_student_received_at" TIMESTAMPTZ(3),
    "aggregated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "rpt_student_term_snapshots_pkey" PRIMARY KEY ("school_id","year_id","term_id","student_id"),
    CONSTRAINT "rpt_term_counts_chk" CHECK (
        "due_lessons_count" >= 0
        AND "completed_due_count" >= 0
        AND "completed_due_count" <= "due_lessons_count"
        AND (
            ("due_lessons_count" = 0 AND "completion_percent" IS NULL)
            OR ("due_lessons_count" > 0 AND "completion_percent" BETWEEN 0 AND 100)
        )
        AND (
            ("evaluated_lessons_count" = 0 AND "understanding_percent" IS NULL)
            OR ("evaluated_lessons_count" > 0 AND "understanding_percent" BETWEEN 0 AND 100)
        )
    )
);

CREATE TABLE "rpt_student_subject_term_snapshots" (
    "school_id" INTEGER NOT NULL,
    "year_id" INTEGER NOT NULL,
    "term_id" INTEGER NOT NULL,
    "student_id" INTEGER NOT NULL,
    "subject_id" INTEGER NOT NULL,
    "subject_dictionary_id" INTEGER,
    "grade_id" INTEGER NOT NULL,
    "section_id" INTEGER NOT NULL,
    "due_lessons_count" INTEGER NOT NULL,
    "completed_due_count" INTEGER NOT NULL,
    "completion_percent" DECIMAL(6,3),
    "evaluated_lessons_count" INTEGER NOT NULL,
    "earned_points_sum" DOUBLE PRECISION NOT NULL,
    "total_points_sum" DOUBLE PRECISION NOT NULL,
    "understanding_percent" DECIMAL(6,3),
    "aggregated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "rpt_student_subject_term_snapshots_pkey" PRIMARY KEY ("school_id","year_id","term_id","student_id","subject_id"),
    CONSTRAINT "rpt_subj_term_counts_chk" CHECK (
        "due_lessons_count" >= 0
        AND "completed_due_count" >= 0
        AND "completed_due_count" <= "due_lessons_count"
        AND (
            ("due_lessons_count" = 0 AND "completion_percent" IS NULL)
            OR ("due_lessons_count" > 0 AND "completion_percent" BETWEEN 0 AND 100)
        )
        AND (
            ("evaluated_lessons_count" = 0 AND "understanding_percent" IS NULL)
            OR ("evaluated_lessons_count" > 0 AND "understanding_percent" BETWEEN 0 AND 100)
        )
    )
);

CREATE TABLE "rpt_dirty_school_terms" (
    "school_id" INTEGER NOT NULL,
    "year_id" INTEGER NOT NULL,
    "term_id" INTEGER NOT NULL,
    "first_marked_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_marked_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reason" VARCHAR(40) NOT NULL,

    CONSTRAINT "rpt_dirty_school_terms_pkey" PRIMARY KEY ("school_id","year_id","term_id")
);

CREATE INDEX "rpt_student_term_school_section_idx" ON "rpt_student_term_snapshots"("school_id", "term_id", "section_id");
CREATE INDEX "rpt_student_term_school_grade_idx" ON "rpt_student_term_snapshots"("school_id", "term_id", "grade_id");
CREATE INDEX "rpt_student_term_agg_idx" ON "rpt_student_term_snapshots"("aggregated_at");

CREATE INDEX "rpt_student_subj_school_dict_idx" ON "rpt_student_subject_term_snapshots"("school_id", "term_id", "subject_dictionary_id");
CREATE INDEX "rpt_student_subj_school_subj_sec_idx" ON "rpt_student_subject_term_snapshots"("school_id", "term_id", "subject_id", "section_id");

CREATE INDEX "rpt_dirty_school_terms_marked_idx" ON "rpt_dirty_school_terms"("last_marked_at");

ALTER TABLE "rpt_student_term_snapshots"
    ADD CONSTRAINT "rpt_student_term_snapshots_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "School"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "rpt_student_term_snapshots_year_id_fkey" FOREIGN KEY ("year_id") REFERENCES "years"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "rpt_student_term_snapshots_term_id_fkey" FOREIGN KEY ("term_id") REFERENCES "terms"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "rpt_student_term_snapshots_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("user_id") ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "rpt_student_term_snapshots_grade_id_fkey" FOREIGN KEY ("grade_id") REFERENCES "school_grades"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "rpt_student_term_snapshots_section_id_fkey" FOREIGN KEY ("section_id") REFERENCES "sections"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "rpt_student_subject_term_snapshots"
    ADD CONSTRAINT "rpt_student_subject_term_snapshots_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "School"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "rpt_student_subject_term_snapshots_year_id_fkey" FOREIGN KEY ("year_id") REFERENCES "years"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "rpt_student_subject_term_snapshots_term_id_fkey" FOREIGN KEY ("term_id") REFERENCES "terms"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "rpt_student_subject_term_snapshots_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("user_id") ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "rpt_student_subject_term_snapshots_subject_id_fkey" FOREIGN KEY ("subject_id") REFERENCES "subjects"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "rpt_student_subject_term_snapshots_grade_id_fkey" FOREIGN KEY ("grade_id") REFERENCES "school_grades"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "rpt_student_subject_term_snapshots_section_id_fkey" FOREIGN KEY ("section_id") REFERENCES "sections"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "rpt_dirty_school_terms"
    ADD CONSTRAINT "rpt_dirty_school_terms_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "School"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "rpt_dirty_school_terms_year_id_fkey" FOREIGN KEY ("year_id") REFERENCES "years"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "rpt_dirty_school_terms_term_id_fkey" FOREIGN KEY ("term_id") REFERENCES "terms"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
