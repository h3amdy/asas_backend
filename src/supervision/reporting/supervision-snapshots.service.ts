// src/supervision/reporting/supervision-snapshots.service.ts
import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';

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
        const subjectInserted = await tx.$executeRaw`
          WITH active_students AS (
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
          due_lessons AS (
            SELECT
              as_stu.student_id,
              as_stu.grade_id,
              as_stu.section_id,
              l.subject_id,
              sub.dictionary_id AS subject_dictionary_id,
              lt.lesson_id,
              lt.published_at
            FROM active_students as_stu
            JOIN lesson_targets lt ON lt.section_id = as_stu.section_id
            JOIN lessons l ON l.id = lt.lesson_id
            JOIN lesson_templates tpl ON tpl.id = l.template_id
            JOIN subjects sub ON sub.id = l.subject_id
            WHERE lt.published_at IS NOT NULL
              AND lt.published_at < ${effectiveCutoff}
              AND l.school_id = ${schoolId}
              AND l.year_id = ${yearId}
              AND l.term_id = ${termId}
              AND l.is_deleted = false
              AND l.is_active = true
              AND tpl.is_deleted = false
          ),
          due_and_completed AS (
            SELECT
              d.student_id,
              d.grade_id,
              d.section_id,
              d.subject_id,
              d.subject_dictionary_id,
              COUNT(*)::int AS due_lessons_count,
              COUNT(*) FILTER (
                WHERE p.id IS NOT NULL
              )::int AS completed_due_count
            FROM due_lessons d
            LEFT JOIN student_lesson_progress p
              ON p.student_id = d.student_id
             AND p.lesson_id = d.lesson_id
             AND p.is_deleted = false
             AND p.status = 'COMPLETED'
             AND p.effective_completed_at >= d.published_at
             AND p.effective_completed_at < ${effectiveCutoff}
            GROUP BY d.student_id, d.grade_id, d.section_id, d.subject_id, d.subject_dictionary_id
          ),
          latest_attempts AS (
            SELECT DISTINCT ON (r.student_id, r.lesson_id)
              r.student_id,
              d.subject_id,
              r.lesson_id,
              r.earned_points,
              r.total_points
            FROM due_lessons d
            JOIN student_lesson_results r
              ON r.student_id = d.student_id
             AND r.lesson_id = d.lesson_id
            WHERE r.is_deleted = false
              AND r.total_points > 0
              AND r.effective_event_at >= d.published_at
              AND r.effective_event_at < ${effectiveCutoff}
            ORDER BY
              r.student_id,
              r.lesson_id,
              r.effective_event_at DESC,
              r.accepted_at DESC,
              r.version DESC,
              r.id DESC
          ),
          understanding_by_subject AS (
            SELECT
              student_id,
              subject_id,
              COUNT(*)::int AS evaluated_lessons_count,
              COALESCE(SUM(earned_points), 0)::double precision AS earned_points_sum,
              COALESCE(SUM(total_points), 0)::double precision AS total_points_sum
            FROM latest_attempts
            GROUP BY student_id, subject_id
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
            dc.student_id,
            dc.subject_id,
            dc.subject_dictionary_id,
            dc.grade_id,
            dc.section_id,
            dc.due_lessons_count,
            dc.completed_due_count,
            CASE
              WHEN dc.due_lessons_count = 0 THEN NULL
              ELSE LEAST(100.000, GREATEST(0.000, ROUND((dc.completed_due_count::numeric / dc.due_lessons_count::numeric) * 100.0, 3)))
            END AS completion_percent,
            COALESCE(u.evaluated_lessons_count, 0),
            COALESCE(u.earned_points_sum, 0),
            COALESCE(u.total_points_sum, 0),
            CASE
              WHEN COALESCE(u.evaluated_lessons_count, 0) = 0 OR COALESCE(u.total_points_sum, 0) <= 0 THEN NULL
              ELSE LEAST(100.000, GREATEST(0.000, ROUND((u.earned_points_sum::numeric / u.total_points_sum::numeric) * 100.0, 3)))
            END AS understanding_percent,
            ${aggregatedAt}
          FROM due_and_completed dc
          LEFT JOIN understanding_by_subject u
            ON u.student_id = dc.student_id
           AND u.subject_id = dc.subject_id
        `;

        // 3) بناء اللقطة الإجمالية للطالب في الفصل (شاملة الطلاب الذين due_lessons_count = 0 مع completion_percent = NULL)
        const termInserted = await tx.$executeRaw`
          WITH active_students AS (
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
          per_student_agg AS (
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
          last_sync AS (
            SELECT
              stu_id AS student_id,
              MAX(rec_at) AS last_student_received_at
            FROM (
              SELECT p.student_id AS stu_id, p.received_at AS rec_at
              FROM student_lesson_progress p
              JOIN lessons l ON l.id = p.lesson_id
              WHERE l.school_id = ${schoolId}
                AND l.year_id = ${yearId}
                AND l.term_id = ${termId}
                AND p.is_deleted = false
                AND p.received_at IS NOT NULL
              UNION ALL
              SELECT r.student_id AS stu_id, r.received_at AS rec_at
              FROM student_lesson_results r
              JOIN lessons l ON l.id = r.lesson_id
              WHERE l.school_id = ${schoolId}
                AND l.year_id = ${yearId}
                AND l.term_id = ${termId}
                AND r.is_deleted = false
                AND r.received_at IS NOT NULL
            ) combined
            GROUP BY stu_id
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
            as_stu.student_id,
            as_stu.grade_id,
            as_stu.section_id,
            as_stu.has_logged_in,
            COALESCE(agg.due_lessons_count, 0),
            COALESCE(agg.completed_due_count, 0),
            CASE
              WHEN COALESCE(agg.due_lessons_count, 0) = 0 THEN NULL
              ELSE LEAST(100.000, GREATEST(0.000, ROUND((agg.completed_due_count::numeric / agg.due_lessons_count::numeric) * 100.0, 3)))
            END AS completion_percent,
            COALESCE(agg.evaluated_lessons_count, 0),
            COALESCE(agg.earned_points_sum, 0),
            COALESCE(agg.total_points_sum, 0),
            CASE
              WHEN COALESCE(agg.evaluated_lessons_count, 0) = 0 OR COALESCE(agg.total_points_sum, 0) <= 0 THEN NULL
              ELSE LEAST(100.000, GREATEST(0.000, ROUND((agg.earned_points_sum::numeric / agg.total_points_sum::numeric) * 100.0, 3)))
            END AS understanding_percent,
            ls.last_student_received_at,
            ${aggregatedAt}
          FROM active_students as_stu
          LEFT JOIN per_student_agg agg ON agg.student_id = as_stu.student_id
          LEFT JOIN last_sync ls ON ls.student_id = as_stu.student_id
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
}
