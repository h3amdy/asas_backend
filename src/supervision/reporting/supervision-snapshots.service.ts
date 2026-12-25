// src/supervision/reporting/supervision-snapshots.service.ts
import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { isSupervisionPortalEnabled } from '../supervision-feature-flag';

export interface SnapshotRefreshResult {
  schoolId: number;
  yearId: number;
  termId: number;
  studentTermRows: number;
  studentSubjectRows: number;
  durationMs: number;
  skippedLocked: boolean;
  dirtyCleared: boolean;
}

export interface SnapshotRefreshHooks {
  /** خطاف اختياري للاختبارات التزامنية فقط (يُستدعى داخل المعاملة قبل الحذف المشروط من rpt_dirty_school_terms) */
  onBeforeDirtyDelete?: () => Promise<void>;
}

export interface SnapshotReconcileSummary {
  scannedTerms: number;
  enqueuedCount: number;
  enqueuedPairs: Array<{
    schoolId: number;
    yearId: number;
    termId: number;
    reason: 'RECONCILE_MISSING' | 'RECONCILE_DRIFT';
  }>;
}

const SNAPSHOT_LOCK_NAMESPACE = 'asas:supervision_snapshot_refresh';

/**
 * خدمة اللقطات الإحصائية وقائمة المدارس المتأثرة (M4 / R-07).
 * جميع جداول rpt_* مشتقة 100% من الجداول الأصلية ويمكن إعادة بنائها ذرياً لأي (school, year, term)
 * مع تطابق رياضي تام مع معادلات Reporting Data Specification v1.3.
 */
@Injectable()
export class SupervisionSnapshotsService {
  private readonly logger = new Logger(SupervisionSnapshotsService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * تسجيل مدرسة/فصل متأثر بحدث نشر أو إكمال أو مزامنة متأخرة (لا يرمي خطأ لعدم تعطيل تدفق الطالب/المعلم).
   */
  async markDirtySchoolTerm(
    schoolId: number,
    yearId: number,
    termId: number,
    reason: string,
  ): Promise<void> {
    try {
      const safeReason = reason.slice(0, 40);
      await this.prisma.$executeRaw`
        INSERT INTO rpt_dirty_school_terms (school_id, year_id, term_id, first_marked_at, last_marked_at, reason)
        VALUES (${schoolId}, ${yearId}, ${termId}, clock_timestamp(), clock_timestamp(), ${safeReason})
        ON CONFLICT (school_id, year_id, term_id)
        DO UPDATE SET
          last_marked_at = GREATEST(
            rpt_dirty_school_terms.last_marked_at + INTERVAL '1 microsecond',
            clock_timestamp()
          ),
          reason = EXCLUDED.reason
      `;
    } catch (error: any) {
      this.logger.warn(
        `Failed to mark dirty snapshot (${schoolId}/${yearId}/${termId}): ${error?.message ?? error}`,
      );
    }
  }

  /**
   * إعادة بناء ذرية للقطتي rpt_student_term_snapshots و rpt_student_subject_term_snapshots
   * لمدرسة وسنة وفصل محددين وفق معادلات Reporting Data Spec v1.3 (§5.3, §5.5).
   *
   * ضمانات التزامن وسلامة قائمة الانتظار:
   * 1) قفل PostgreSQL لكل (schoolId, yearId, termId) عبر pg_try_advisory_xact_lock لمنع عاملَين من تحديث الصف نفسه بالتوازي.
   * 2) قراءة علامة last_marked_at قبل قراءة الجداول المصدرية، ثم حذف مشروط (last_marked_at <= observedLastMarkedAt)
   *    فقط في نهاية المعاملة، حتى لا تضيع أي إشارة تغيير تصل أثناء إعادة الحساب.
   */
  async refreshSchoolTermSnapshot(
    schoolId: number,
    yearId: number,
    termId: number,
    cutoffAt?: Date,
    hooks?: SnapshotRefreshHooks,
  ): Promise<SnapshotRefreshResult> {
    const startedAt = Date.now();
    const lockTargetKey = `${schoolId}:${yearId}:${termId}`;

    const txResult = await this.prisma.$transaction(
      async (tx) => {
        // 0) قفل PostgreSQL غير حاجب لمنع عاملين من تحديث نفس (school, year, term) بالتوازي
        const lockRows = await tx.$queryRaw<Array<{ acquired: boolean }>>`
          SELECT pg_try_advisory_xact_lock(
            hashtext(${SNAPSHOT_LOCK_NAMESPACE}),
            hashtext(${lockTargetKey})
          ) AS acquired
        `;
        if (!lockRows[0]?.acquired) {
          return {
            studentTermRows: 0,
            studentSubjectRows: 0,
            skippedLocked: true,
            dirtyCleared: false,
          };
        }

        // 0.5) التقاط علامة آخر تغيير مرئية في قائمة الانتظار + توقيت الخادم قبل قراءة الجداول المصدرية
        const dirtyWatermarkRows = await tx.$queryRaw<
          Array<{ last_marked_at: Date }>
        >`
          SELECT last_marked_at
          FROM rpt_dirty_school_terms
          WHERE school_id = ${schoolId}
            AND year_id = ${yearId}
            AND term_id = ${termId}
        `;
        const observedLastMarkedAt =
          dirtyWatermarkRows[0]?.last_marked_at ?? null;

        const dbClockRows = await tx.$queryRaw<Array<{ db_now: Date }>>`
          SELECT clock_timestamp() AS db_now
        `;
        const dbNow = dbClockRows[0]?.db_now ?? new Date();
        const effectiveCutoff = cutoffAt ?? dbNow;
        const aggregatedAt = cutoffAt ? dbNow : effectiveCutoff;

        // 1) مسح اللقطات القديمة لنفس (school, year, term) داخل المعاملة الذرية
        await tx.$executeRaw`
          DELETE FROM rpt_student_subject_term_snapshots
          WHERE school_id = ${schoolId} AND year_id = ${yearId} AND term_id = ${termId}
        `;
        await tx.$executeRaw`
          DELETE FROM rpt_student_term_snapshots
          WHERE school_id = ${schoolId} AND year_id = ${yearId} AND term_id = ${termId}
        `;

        // 2) بناء لقطة (الطالب × المادة) أولاً وفق Reporting Data Spec v1.3 (§5.3 & §5.5)
        // تحسين أداء حرج:
        // - قيادة القراءة من active_students لاستغلال فهارس student_id (slp_student_eff_comp_idx و slr_latest_attempt_idx)
        //   بدلاً من فحص كامل لجدول student_lesson_results (لا يوجد عليه فهرس على lesson_id).
        // - دمج المستحق والإكمال والفهم عبر UNION ALL + HashAggregate GROUP BY بدلاً من LEFT JOIN
        //   لتفادي خطة Nested Loop المكلفة عند انخفاض تقدير عدد الصفوف في مخطّط PostgreSQL.
        const subjectInserted = await tx.$executeRaw`
          WITH active_students AS MATERIALIZED (
            SELECT
              e.student_id,
              e.grade_id,
              e.section_id
            FROM student_enrollments e
            JOIN users u ON u.id = e.student_id
            WHERE u.school_id = ${schoolId}
              AND u.user_type = 'STUDENT'
              AND u.is_active = true
              AND u.is_deleted = false
              AND e.year_id = ${yearId}
              AND e.status = 'ACTIVE'
              AND e.is_deleted = false
          ),
          section_lessons AS MATERIALIZED (
            SELECT
              lt.section_id,
              l.subject_id,
              sub.dictionary_id AS subject_dictionary_id,
              lt.lesson_id,
              lt.published_at
            FROM lessons l
            JOIN lesson_templates tpl ON tpl.id = l.template_id
            JOIN subjects sub ON sub.id = l.subject_id
            JOIN lesson_targets lt ON lt.lesson_id = l.id
            WHERE l.school_id = ${schoolId}
              AND l.year_id = ${yearId}
              AND l.term_id = ${termId}
              AND l.is_deleted = false
              AND l.is_active = true
              AND tpl.is_deleted = false
              AND lt.published_at IS NOT NULL
              AND lt.published_at < ${effectiveCutoff}
          ),
          due_by_section_subject AS MATERIALIZED (
            SELECT
              section_id,
              subject_id,
              subject_dictionary_id,
              COUNT(*)::int AS due_lessons_count
            FROM section_lessons
            GROUP BY section_id, subject_id, subject_dictionary_id
          ),
          student_progress AS MATERIALIZED (
            SELECT
              p.student_id,
              as_stu.section_id,
              p.lesson_id,
              p.effective_completed_at
            FROM active_students as_stu
            JOIN student_lesson_progress p
              ON p.student_id = as_stu.student_id
             AND p.is_deleted = false
             AND p.status = 'COMPLETED'
             AND p.effective_completed_at < ${effectiveCutoff}
          ),
          completed_by_student_subject AS MATERIALIZED (
            SELECT
              sp.student_id,
              sl.subject_id,
              COUNT(*)::int AS completed_due_count
            FROM student_progress sp
            JOIN section_lessons sl
              ON sl.lesson_id = sp.lesson_id
             AND sl.section_id = sp.section_id
             AND sp.effective_completed_at >= sl.published_at
            GROUP BY sp.student_id, sl.subject_id
          ),
          student_results AS MATERIALIZED (
            SELECT
              r.id,
              r.student_id,
              as_stu.section_id,
              r.lesson_id,
              r.earned_points,
              r.total_points,
              r.effective_event_at,
              r.accepted_at,
              r.version
            FROM active_students as_stu
            JOIN student_lesson_results r
              ON r.student_id = as_stu.student_id
             AND r.is_deleted = false
             AND r.total_points > 0
             AND r.effective_event_at < ${effectiveCutoff}
          ),
          latest_attempts AS (
            SELECT DISTINCT ON (sr.student_id, sr.lesson_id)
              sr.student_id,
              sl.subject_id,
              sr.lesson_id,
              sr.earned_points,
              sr.total_points
            FROM student_results sr
            JOIN section_lessons sl
              ON sl.lesson_id = sr.lesson_id
             AND sl.section_id = sr.section_id
             AND sr.effective_event_at >= sl.published_at
            ORDER BY
              sr.student_id,
              sr.lesson_id,
              sr.effective_event_at DESC,
              sr.accepted_at DESC,
              sr.version DESC,
              sr.id DESC
          ),
          understanding_by_subject AS MATERIALIZED (
            SELECT
              student_id,
              subject_id,
              COUNT(*)::int AS evaluated_lessons_count,
              COALESCE(SUM(earned_points), 0)::double precision AS earned_points_sum,
              COALESCE(SUM(total_points), 0)::double precision AS total_points_sum
            FROM latest_attempts
            GROUP BY student_id, subject_id
          ),
          combined_metrics AS (
            SELECT
              as_stu.student_id,
              ds.subject_id,
              ds.subject_dictionary_id,
              as_stu.grade_id,
              as_stu.section_id,
              ds.due_lessons_count,
              0::int AS completed_due_count,
              0::int AS evaluated_lessons_count,
              0::double precision AS earned_points_sum,
              0::double precision AS total_points_sum
            FROM active_students as_stu
            JOIN due_by_section_subject ds
              ON ds.section_id = as_stu.section_id
            UNION ALL
            SELECT
              c.student_id,
              c.subject_id,
              NULL::int,
              NULL::int,
              NULL::int,
              0::int,
              c.completed_due_count,
              0::int,
              0::double precision,
              0::double precision
            FROM completed_by_student_subject c
            UNION ALL
            SELECT
              u.student_id,
              u.subject_id,
              NULL::int,
              NULL::int,
              NULL::int,
              0::int,
              0::int,
              u.evaluated_lessons_count,
              u.earned_points_sum,
              u.total_points_sum
            FROM understanding_by_subject u
          ),
          merged_metrics AS (
            SELECT
              student_id,
              subject_id,
              MAX(subject_dictionary_id) AS subject_dictionary_id,
              MAX(grade_id) AS grade_id,
              MAX(section_id) AS section_id,
              SUM(due_lessons_count)::int AS due_lessons_count,
              SUM(completed_due_count)::int AS completed_due_count,
              SUM(evaluated_lessons_count)::int AS evaluated_lessons_count,
              SUM(earned_points_sum)::double precision AS earned_points_sum,
              SUM(total_points_sum)::double precision AS total_points_sum
            FROM combined_metrics
            GROUP BY student_id, subject_id
            HAVING SUM(due_lessons_count) > 0
          )
          INSERT INTO rpt_student_subject_term_snapshots (
            school_id, year_id, term_id, student_id, subject_id, subject_dictionary_id,
            grade_id, section_id,
            due_lessons_count, completed_due_count, completion_percent,
            evaluated_lessons_count, earned_points_sum, total_points_sum, understanding_percent,
            aggregated_at
          )
          SELECT
            ${schoolId},
            ${yearId},
            ${termId},
            m.student_id,
            m.subject_id,
            m.subject_dictionary_id,
            m.grade_id,
            m.section_id,
            m.due_lessons_count,
            m.completed_due_count,
            CASE
              WHEN m.due_lessons_count = 0 THEN NULL
              ELSE LEAST(100.000, GREATEST(0.000, ROUND((m.completed_due_count::numeric / m.due_lessons_count::numeric) * 100.0, 3)))
            END AS completion_percent,
            m.evaluated_lessons_count,
            m.earned_points_sum,
            m.total_points_sum,
            CASE
              WHEN m.evaluated_lessons_count = 0 OR m.total_points_sum <= 0 THEN NULL
              ELSE LEAST(100.000, GREATEST(0.000, ROUND((m.earned_points_sum::numeric / m.total_points_sum::numeric) * 100.0, 3)))
            END AS understanding_percent,
            ${aggregatedAt}
          FROM merged_metrics m
        `;

        // 3) بناء اللقطة الإجمالية للطالب في الفصل (شاملة الطلاب الذين due_lessons_count = 0 مع completion_percent = NULL)
        const termInserted = await tx.$executeRaw`
          WITH active_students AS MATERIALIZED (
            SELECT
              e.student_id,
              e.grade_id,
              e.section_id,
              (u.last_login_at IS NOT NULL) AS has_logged_in
            FROM student_enrollments e
            JOIN users u ON u.id = e.student_id
            WHERE u.school_id = ${schoolId}
              AND u.user_type = 'STUDENT'
              AND u.is_active = true
              AND u.is_deleted = false
              AND e.year_id = ${yearId}
              AND e.status = 'ACTIVE'
              AND e.is_deleted = false
          ),
          school_lessons AS MATERIALIZED (
            SELECT l.id
            FROM lessons l
            WHERE l.school_id = ${schoolId}
              AND l.year_id = ${yearId}
              AND l.term_id = ${termId}
          ),
          per_student_agg AS MATERIALIZED (
            SELECT
              student_id,
              SUM(due_lessons_count)::int AS due_lessons_count,
              SUM(completed_due_count)::int AS completed_due_count,
              SUM(evaluated_lessons_count)::int AS evaluated_lessons_count,
              COALESCE(SUM(earned_points_sum), 0)::double precision AS earned_points_sum,
              COALESCE(SUM(total_points_sum), 0)::double precision AS total_points_sum
            FROM rpt_student_subject_term_snapshots
            WHERE school_id = ${schoolId} AND year_id = ${yearId} AND term_id = ${termId}
            GROUP BY student_id
          ),
          student_prog_sync AS MATERIALIZED (
            SELECT p.student_id, p.lesson_id, p.received_at
            FROM active_students as_stu
            JOIN student_lesson_progress p
              ON p.student_id = as_stu.student_id
             AND p.is_deleted = false
             AND p.received_at IS NOT NULL
          ),
          student_res_sync AS MATERIALIZED (
            SELECT r.student_id, r.lesson_id, r.received_at
            FROM active_students as_stu
            JOIN student_lesson_results r
              ON r.student_id = as_stu.student_id
             AND r.is_deleted = false
             AND r.received_at IS NOT NULL
          ),
          last_sync AS MATERIALIZED (
            SELECT
              stu_id AS student_id,
              MAX(rec_at) AS last_student_received_at
            FROM (
              SELECT sp.student_id AS stu_id, sp.received_at AS rec_at
              FROM student_prog_sync sp
              JOIN school_lessons l ON l.id = sp.lesson_id
              UNION ALL
              SELECT sr.student_id AS stu_id, sr.received_at AS rec_at
              FROM student_res_sync sr
              JOIN school_lessons l ON l.id = sr.lesson_id
            ) combined
            GROUP BY stu_id
          ),
          term_combined AS (
            SELECT
              as_stu.student_id,
              as_stu.grade_id,
              as_stu.section_id,
              as_stu.has_logged_in,
              0::int AS due_lessons_count,
              0::int AS completed_due_count,
              0::int AS evaluated_lessons_count,
              0::double precision AS earned_points_sum,
              0::double precision AS total_points_sum,
              NULL::timestamptz AS last_student_received_at,
              1::int AS is_active_student
            FROM active_students as_stu
            UNION ALL
            SELECT
              agg.student_id,
              NULL::int,
              NULL::int,
              NULL::boolean,
              agg.due_lessons_count,
              agg.completed_due_count,
              agg.evaluated_lessons_count,
              agg.earned_points_sum,
              agg.total_points_sum,
              NULL::timestamptz,
              0::int
            FROM per_student_agg agg
            UNION ALL
            SELECT
              ls.student_id,
              NULL::int,
              NULL::int,
              NULL::boolean,
              0::int,
              0::int,
              0::int,
              0::double precision,
              0::double precision,
              ls.last_student_received_at,
              0::int
            FROM last_sync ls
          ),
          term_merged AS (
            SELECT
              student_id,
              MAX(grade_id) AS grade_id,
              MAX(section_id) AS section_id,
              BOOL_OR(COALESCE(has_logged_in, false)) AS has_logged_in,
              SUM(due_lessons_count)::int AS due_lessons_count,
              SUM(completed_due_count)::int AS completed_due_count,
              SUM(evaluated_lessons_count)::int AS evaluated_lessons_count,
              SUM(earned_points_sum)::double precision AS earned_points_sum,
              SUM(total_points_sum)::double precision AS total_points_sum,
              MAX(last_student_received_at) AS last_student_received_at
            FROM term_combined
            GROUP BY student_id
            HAVING MAX(is_active_student) = 1
          )
          INSERT INTO rpt_student_term_snapshots (
            school_id, year_id, term_id, student_id, grade_id, section_id,
            has_logged_in, due_lessons_count, completed_due_count, completion_percent,
            evaluated_lessons_count, earned_points_sum, total_points_sum, understanding_percent,
            last_student_received_at, aggregated_at
          )
          SELECT
            ${schoolId},
            ${yearId},
            ${termId},
            tm.student_id,
            tm.grade_id,
            tm.section_id,
            tm.has_logged_in,
            tm.due_lessons_count,
            tm.completed_due_count,
            CASE
              WHEN tm.due_lessons_count = 0 THEN NULL
              ELSE LEAST(100.000, GREATEST(0.000, ROUND((tm.completed_due_count::numeric / tm.due_lessons_count::numeric) * 100.0, 3)))
            END AS completion_percent,
            tm.evaluated_lessons_count,
            tm.earned_points_sum,
            tm.total_points_sum,
            CASE
              WHEN tm.evaluated_lessons_count = 0 OR tm.total_points_sum <= 0 THEN NULL
              ELSE LEAST(100.000, GREATEST(0.000, ROUND((tm.earned_points_sum::numeric / tm.total_points_sum::numeric) * 100.0, 3)))
            END AS understanding_percent,
            tm.last_student_received_at,
            ${aggregatedAt}
          FROM term_merged tm
        `;

        if (hooks?.onBeforeDirtyDelete) {
          await hooks.onBeforeDirtyDelete();
        }

        // 4) حذف مشروط فقط لعلامة قائمة الانتظار المرئية عند بدء المعاملة
        // إذا وصلت إشارة تغيير أحدث أثناء إعادة الحساب (last_marked_at > observedLastMarkedAt) أو لم تكن هناك إشارة مبدئية،
        // فلن تُحذف الإشارة الجديدة وتبقى محفوظة للدورة القادمة.
        let dirtyCleared = false;
        if (observedLastMarkedAt !== null) {
          const deletedCount = await tx.$executeRaw`
            DELETE FROM rpt_dirty_school_terms
            WHERE school_id = ${schoolId}
              AND year_id = ${yearId}
              AND term_id = ${termId}
              AND last_marked_at <= ${observedLastMarkedAt}
          `;
          dirtyCleared = Number(deletedCount) > 0;
        }

        return {
          studentTermRows: Number(termInserted),
          studentSubjectRows: Number(subjectInserted),
          skippedLocked: false,
          dirtyCleared,
        };
      },
      { timeout: 30000 },
    );

    return {
      schoolId,
      yearId,
      termId,
      studentTermRows: txResult.studentTermRows,
      studentSubjectRows: txResult.studentSubjectRows,
      durationMs: Date.now() - startedAt,
      skippedLocked: txResult.skippedLocked,
      dirtyCleared: txResult.dirtyCleared,
    };
  }

  /** معالجة دفعة من المدارس/الفصول المتأثرة في قائمة rpt_dirty_school_terms */
  async processDirtyQueue(
    limit = 15,
    options?: { shouldContinue?: () => boolean },
  ): Promise<SnapshotRefreshResult[]> {
    const dirtyRows = await this.prisma.rptDirtySchoolTerm.findMany({
      orderBy: { lastMarkedAt: 'asc' },
      take: limit,
    });
    const results: SnapshotRefreshResult[] = [];
    for (const row of dirtyRows) {
      if (options?.shouldContinue && !options.shouldContinue()) {
        break;
      }
      try {
        results.push(
          await this.refreshSchoolTermSnapshot(row.schoolId, row.yearId, row.termId),
        );
      } catch (error: any) {
        this.logger.error(
          `Failed to refresh dirty snapshot (${row.schoolId}/${row.yearId}/${row.termId}): ${error?.message ?? error}`,
        );
      }
    }
    return results;
  }

  /** إعادة بناء شاملة لكل المدارس النشطة غير المستبعدة في السنة والفصل الحاليين (أو المحددين) */
  async rebuildAllActiveSnapshots(): Promise<SnapshotRefreshResult[]> {
    const activeTerms = await this.prisma.$queryRaw<
      Array<{ school_id: number; year_id: number; term_id: number }>
    >(Prisma.sql`
      SELECT s.id AS school_id, y.id AS year_id, t.id AS term_id
      FROM "School" s
      JOIN years y ON y.school_id = s.id AND y.is_current = true AND y.is_deleted = false
      JOIN terms t ON t.year_id = y.id AND t.is_deleted = false AND (t.is_current = true OR t.order_index IN (1, 2))
      WHERE s."isDeleted" = false
        AND s."isActive" = true
        AND s.is_excluded_from_supervision = false
      ORDER BY s.id, t.order_index
    `);

    const results: SnapshotRefreshResult[] = [];
    for (const row of activeTerms) {
      results.push(
        await this.refreshSchoolTermSnapshot(row.school_id, row.year_id, row.term_id),
      );
    }
    return results;
  }

  /**
   * مُصلح الأمان الدوري (Safety Reconciler) لالتقاط أي تغيير لم يُسجَّل في rpt_dirty_school_terms
   * (مثل تعطل الخادم لحظة ما بين COMMIT وتسجيل الإشارة بعد الاعتماد):
   * - يفحص المدارس النشطة غير المستبعدة في السنة الحالية بالإضافة إلى أي سنة/فصل تاريخي
   *   له لقطات قائمة في `rpt_student_term_snapshots` أو `rpt_student_subject_term_snapshots`
   *   وليس بالفعل في الطابور.
   * - يكتشف غياب اللقطات، وتغيّرات القيود (إنشاء/نقل شعبة أو صف/حذف/استعادة/إيقاف)، وأول دخول طالب،
   *   وتغيّرات بنية الدروس/القوالب/المواد بما يشمل `Subject.dictionaryId`، وإكمال الدروس (COMPLETED فقط)،
   *   ونتائج الاختبارات (total_points > 0).
   * - يطبّق التصفية و`LIMIT` مباشرةً داخل SQL. ملاحظة: `SUPERVISION_SNAPSHOT_RECONCILE_MS` يمثل
   *   فاصل الاكتشاف والإدراج في الطابور فقط، وليس ضماناً لاكتمال إعادة البناء عندما يتجاوز الطابور `limit` أو `batchSize`.
   */
  async reconcileStaleActiveSchoolTerms(
    limit = 50,
  ): Promise<SnapshotReconcileSummary> {
    if (!isSupervisionPortalEnabled()) {
      return { scannedTerms: 0, enqueuedCount: 0, enqueuedPairs: [] };
    }

    const safeLimit = Math.min(200, Math.max(1, Math.trunc(limit)));
    const rows = await this.prisma.$queryRaw<
      Array<{
        scanned_terms: number;
        school_id: number | null;
        year_id: number | null;
        term_id: number | null;
        is_missing: boolean | null;
        has_drift: boolean | null;
      }>
    >(Prisma.sql`
      WITH candidate_terms AS MATERIALIZED (
        SELECT
          s.id AS school_id,
          y.id AS year_id,
          t.id AS term_id,
          y.is_current AS is_current_year
        FROM "School" s
        JOIN years y
          ON y.school_id = s.id
         AND y.is_deleted = false
        JOIN terms t
          ON t.year_id = y.id
         AND t.is_deleted = false
        WHERE s."isDeleted" = false
          AND s."isActive" = true
          AND s.is_excluded_from_supervision = false
          AND (
            (y.is_current = true AND (t.is_current = true OR t.order_index IN (1, 2)))
            OR EXISTS (
              SELECT 1
              FROM rpt_student_term_snapshots sn_h
              WHERE sn_h.school_id = s.id
                AND sn_h.year_id = y.id
                AND sn_h.term_id = t.id
            )
            OR EXISTS (
              SELECT 1
              FROM rpt_student_subject_term_snapshots ssn_h
              WHERE ssn_h.school_id = s.id
                AND ssn_h.year_id = y.id
                AND ssn_h.term_id = t.id
            )
          )
          AND NOT EXISTS (
            SELECT 1
            FROM rpt_dirty_school_terms d
            WHERE d.school_id = s.id
              AND d.year_id = y.id
              AND d.term_id = t.id
          )
      ),
      active_sections AS MATERIALIZED (
        SELECT DISTINCT ct.school_id, ct.year_id, e.section_id
        FROM (SELECT DISTINCT school_id, year_id FROM candidate_terms) ct
        JOIN users u
          ON u.school_id = ct.school_id
         AND u.user_type = 'STUDENT'
         AND u.is_active = true
         AND u.is_deleted = false
        JOIN student_enrollments e
          ON e.student_id = u.id
         AND e.year_id = ct.year_id
         AND e.status = 'ACTIVE'
         AND e.is_deleted = false
      ),
      snap_stats AS MATERIALIZED (
        SELECT
          ct.school_id,
          ct.year_id,
          ct.term_id,
          COUNT(sn.student_id)::int AS snap_count,
          MIN(sn.aggregated_at) AS min_agg
        FROM candidate_terms ct
        LEFT JOIN rpt_student_term_snapshots sn
          ON sn.school_id = ct.school_id
         AND sn.year_id = ct.year_id
         AND sn.term_id = ct.term_id
        GROUP BY ct.school_id, ct.year_id, ct.term_id
      ),
      live_counts AS MATERIALIZED (
        SELECT
          ct.school_id,
          ct.year_id,
          ct.term_id,
          COUNT(e.student_id)::int AS live_count
        FROM candidate_terms ct
        LEFT JOIN users u
          ON u.school_id = ct.school_id
         AND u.user_type = 'STUDENT'
         AND u.is_active = true
         AND u.is_deleted = false
        LEFT JOIN student_enrollments e
          ON e.student_id = u.id
         AND e.year_id = ct.year_id
         AND e.status = 'ACTIVE'
         AND e.is_deleted = false
        GROUP BY ct.school_id, ct.year_id, ct.term_id
      ),
      term_stats AS MATERIALIZED (
        SELECT
          ct.school_id,
          ct.year_id,
          ct.term_id,
          ct.is_current_year,
          ss.snap_count,
          ss.min_agg,
          lc.live_count
        FROM candidate_terms ct
        JOIN snap_stats ss
          ON ss.school_id = ct.school_id
         AND ss.year_id = ct.year_id
         AND ss.term_id = ct.term_id
        JOIN live_counts lc
          ON lc.school_id = ct.school_id
         AND lc.year_id = ct.year_id
         AND lc.term_id = ct.term_id
        ORDER BY ct.is_current_year DESC, ct.school_id ASC, ct.year_id ASC, ct.term_id ASC
      ),
      drifted_limited AS (
        (
          SELECT
            ts.school_id,
            ts.year_id,
            ts.term_id,
            true AS is_missing,
            false AS has_drift
          FROM term_stats ts
          WHERE ts.is_current_year = true
            AND ts.live_count > 0
            AND ts.snap_count = 0
        )
        UNION ALL
        (
          SELECT
            ts.school_id,
            ts.year_id,
            ts.term_id,
            false AS is_missing,
            true AS has_drift
          FROM term_stats ts
          WHERE NOT (ts.is_current_year = true AND ts.live_count > 0 AND ts.snap_count = 0)
            AND (
              ts.snap_count <> ts.live_count
              OR (
                ts.snap_count = 0
                AND EXISTS (
                  SELECT 1
                  FROM rpt_student_subject_term_snapshots ssn0
                  WHERE ssn0.school_id = ts.school_id
                    AND ssn0.year_id = ts.year_id
                    AND ssn0.term_id = ts.term_id
                )
              )
              OR (
                ts.min_agg IS NOT NULL
                AND (
                  EXISTS (
                    SELECT 1
                    FROM student_enrollments e
                    JOIN users u ON u.id = e.student_id
                    LEFT JOIN rpt_student_term_snapshots sn
                      ON sn.school_id = ts.school_id
                     AND sn.year_id = ts.year_id
                     AND sn.term_id = ts.term_id
                     AND sn.student_id = e.student_id
                    WHERE u.school_id = ts.school_id
                      AND u.user_type = 'STUDENT'
                      AND u.is_active = true
                      AND u.is_deleted = false
                      AND e.year_id = ts.year_id
                      AND e.status = 'ACTIVE'
                      AND e.is_deleted = false
                      AND (
                        sn.student_id IS NULL
                        OR sn.grade_id <> e.grade_id
                        OR sn.section_id <> e.section_id
                        OR sn.has_logged_in <> (u.last_login_at IS NOT NULL)
                      )
                  )
                  OR EXISTS (
                    SELECT 1
                    FROM (
                      SELECT
                        lt.section_id,
                        l.subject_id,
                        sub.dictionary_id AS subject_dictionary_id,
                        COUNT(*)::int AS due_lessons_count
                      FROM lessons l
                      JOIN lesson_templates tpl ON tpl.id = l.template_id
                      JOIN subjects sub ON sub.id = l.subject_id
                      JOIN lesson_targets lt ON lt.lesson_id = l.id
                      JOIN active_sections asec
                        ON asec.school_id = l.school_id
                       AND asec.year_id = l.year_id
                       AND asec.section_id = lt.section_id
                      WHERE l.school_id = ts.school_id
                        AND l.year_id = ts.year_id
                        AND l.term_id = ts.term_id
                        AND l.is_deleted = false
                        AND l.is_active = true
                        AND tpl.is_deleted = false
                        AND lt.published_at IS NOT NULL
                      GROUP BY lt.section_id, l.subject_id, sub.dictionary_id
                    ) live_due
                    FULL OUTER JOIN (
                      SELECT DISTINCT
                        ssn.section_id,
                        ssn.subject_id,
                        ssn.subject_dictionary_id,
                        ssn.due_lessons_count
                      FROM rpt_student_subject_term_snapshots ssn
                      WHERE ssn.school_id = ts.school_id
                        AND ssn.year_id = ts.year_id
                        AND ssn.term_id = ts.term_id
                    ) snap_due
                      ON snap_due.section_id = live_due.section_id
                     AND snap_due.subject_id = live_due.subject_id
                    WHERE live_due.section_id IS NULL
                       OR snap_due.section_id IS NULL
                       OR live_due.due_lessons_count <> snap_due.due_lessons_count
                       OR live_due.subject_dictionary_id IS DISTINCT FROM snap_due.subject_dictionary_id
                  )
                  OR EXISTS (
                    SELECT 1
                    FROM lesson_targets lt
                    JOIN lessons l ON l.id = lt.lesson_id
                    WHERE l.school_id = ts.school_id
                      AND l.year_id = ts.year_id
                      AND l.term_id = ts.term_id
                      AND l.is_deleted = false
                      AND l.is_active = true
                      AND lt.published_at IS NOT NULL
                      AND (lt.published_at AT TIME ZONE 'UTC') > ts.min_agg
                  )
                  OR EXISTS (
                    SELECT 1
                    FROM lessons l
                    JOIN lesson_templates tpl ON tpl.id = l.template_id
                    JOIN subjects sub ON sub.id = l.subject_id
                    WHERE l.school_id = ts.school_id
                      AND l.year_id = ts.year_id
                      AND l.term_id = ts.term_id
                      AND (
                        (l.deleted_at IS NOT NULL AND (l.deleted_at AT TIME ZONE 'UTC') > ts.min_agg)
                        OR (tpl.deleted_at IS NOT NULL AND (tpl.deleted_at AT TIME ZONE 'UTC') > ts.min_agg)
                        OR (sub.deleted_at IS NOT NULL AND (sub.deleted_at AT TIME ZONE 'UTC') > ts.min_agg)
                      )
                  )
                  OR EXISTS (
                    SELECT 1
                    FROM student_lesson_progress p
                    JOIN lessons l ON l.id = p.lesson_id
                    WHERE l.school_id = ts.school_id
                      AND l.year_id = ts.year_id
                      AND l.term_id = ts.term_id
                      AND p.status = 'COMPLETED'
                      AND (
                        (p.is_deleted = false AND COALESCE(p.accepted_at, p.effective_completed_at) > ts.min_agg)
                        OR (p.is_deleted = true AND p.deleted_at IS NOT NULL AND (p.deleted_at AT TIME ZONE 'UTC') > ts.min_agg)
                      )
                  )
                  OR EXISTS (
                    SELECT 1
                    FROM student_lesson_results r
                    JOIN lessons l ON l.id = r.lesson_id
                    WHERE l.school_id = ts.school_id
                      AND l.year_id = ts.year_id
                      AND l.term_id = ts.term_id
                      AND r.total_points > 0
                      AND (
                        (r.is_deleted = false AND GREATEST(r.accepted_at, r.effective_event_at) > ts.min_agg)
                        OR (r.is_deleted = true AND r.deleted_at IS NOT NULL AND (r.deleted_at AT TIME ZONE 'UTC') > ts.min_agg)
                      )
                  )
                )
              )
            )
        )
        LIMIT ${safeLimit}
      )
      SELECT
        cnt.scanned_terms,
        dl.school_id,
        dl.year_id,
        dl.term_id,
        dl.is_missing,
        dl.has_drift
      FROM (SELECT COUNT(*)::int AS scanned_terms FROM candidate_terms) cnt
      LEFT JOIN drifted_limited dl ON true
    `);

    const scannedTerms = rows[0]?.scanned_terms ?? 0;
    const drifted = rows.filter(
      (r): r is {
        scanned_terms: number;
        school_id: number;
        year_id: number;
        term_id: number;
        is_missing: boolean;
        has_drift: boolean;
      } => r.school_id !== null && r.year_id !== null && r.term_id !== null,
    );

    const enqueuedPairs: SnapshotReconcileSummary['enqueuedPairs'] = [];
    for (const row of drifted) {
      const reason: 'RECONCILE_MISSING' | 'RECONCILE_DRIFT' = row.is_missing
        ? 'RECONCILE_MISSING'
        : 'RECONCILE_DRIFT';
      await this.markDirtySchoolTerm(row.school_id, row.year_id, row.term_id, reason);
      enqueuedPairs.push({
        schoolId: row.school_id,
        yearId: row.year_id,
        termId: row.term_id,
        reason,
      });
    }

    if (enqueuedPairs.length > 0) {
      this.logger.warn(
        `🔍 [SupervisionSnapshotsReconciler] اكتُشف وأُدرج ${enqueuedPairs.length} زوج مدرسة/فصل متأخر أو مفقود (من أصل ${scannedTerms} مفحوصاً، الحد=${safeLimit}).`,
      );
    }

    return {
      scannedTerms,
      enqueuedCount: enqueuedPairs.length,
      enqueuedPairs,
    };
  }
}
