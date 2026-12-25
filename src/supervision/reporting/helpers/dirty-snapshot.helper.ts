// src/supervision/reporting/helpers/dirty-snapshot.helper.ts
import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { isSupervisionPortalEnabled } from '../../supervision-feature-flag';

const logger = new Logger('DirtySnapshotHelper');

/**
 * عميل قاعدة بيانات خارج المعاملة (Root PrismaClient / PrismaService) فقط.
 * اشتراط `$transaction` يمنع TypeScript في وقت الترجمة من تمرير `Prisma.TransactionClient` (`tx`)
 * لأن عميل المعاملة يفتقر إلى `$transaction`.
 */
export type PostCommitPrismaClient = {
  $executeRaw(query: Prisma.Sql): Promise<number>;
  $transaction(...args: any[]): any;
};

async function runPostCommitDirtyUpsert(
  executor: PostCommitPrismaClient,
  label: string,
  reason: string,
  sql: Prisma.Sql,
): Promise<boolean> {
  // أثناء Stage 1 (قبل تطبيق M4) يُضبط SUPERVISION_PORTAL_ENABLED=false لتجنب أي استعلام على rpt_dirty_school_terms.
  if (!isSupervisionPortalEnabled()) return false;
  if (typeof executor?.$executeRaw !== 'function') return false;
  if (typeof executor?.$transaction !== 'function') {
    logger.error(
      `Refused dirty-snapshot enqueue (${label}, reason=${reason}): executor lacks $transaction (must not be called inside a Prisma transaction).`,
    );
    return false;
  }
  try {
    await executor.$executeRaw(sql);
    return true;
  } catch (error: any) {
    logger.error(
      `Failed to enqueue post-commit dirty snapshot (${label}, reason=${reason}). ` +
        `Worker safety reconciler runs every SUPERVISION_SNAPSHOT_RECONCILE_MS to detect and enqueue missed drift (completion time also depends on queue depth and batchSize): ${error?.message ?? error}`,
    );
    return false;
  }
}

/**
 * تسجيل مدرسة/فصل متأثر في rpt_dirty_school_terms **بعد اعتماد المعاملة فقط (Post-Commit)**.
 * - ⚠️ ممنوع استدعاء هذه الدوال داخل `prisma.$transaction(async (tx) => ...)` لأن ابتلاع خطأ SQL داخل
 *   معاملة PostgreSQL مفتوحة يبقي المعاملة في حالة فشل (25P02) ويُفشل عملية الطالب/المعلم الأساسية.
 * - إذا تعذر التسجيل أو تعطل الخادم بين COMMIT وهذه الدالة، يتكفل المصلح الدوري في العامل باستعادة الاتساق.
 */
export async function markDirtySchoolTermByLessonAfterCommit(
  executor: PostCommitPrismaClient,
  lessonId: number,
  reason: string,
): Promise<boolean> {
  const safeReason = reason.slice(0, 40);
  return runPostCommitDirtyUpsert(
    executor,
    `lessonId=${lessonId}`,
    safeReason,
    Prisma.sql`
      INSERT INTO rpt_dirty_school_terms (school_id, year_id, term_id, first_marked_at, last_marked_at, reason)
      SELECT l.school_id, l.year_id, l.term_id, clock_timestamp(), clock_timestamp(), ${safeReason}
      FROM lessons l
      WHERE l.id = ${lessonId}
      ON CONFLICT (school_id, year_id, term_id)
      DO UPDATE SET
        last_marked_at = GREATEST(
          rpt_dirty_school_terms.last_marked_at + INTERVAL '1 microsecond',
          clock_timestamp()
        ),
        reason = EXCLUDED.reason
    `,
  );
}

/**
 * تسجيل كل فصول سنة دراسية معينة لمدرسة محددة بعد اعتماد المعاملة (إنشاء/نقل/إسقاط/استعادة/حذف طالب، استيراد، ترحيل).
 */
export async function markDirtySchoolTermBySchoolYearAfterCommit(
  executor: PostCommitPrismaClient,
  schoolId: number,
  yearId: number,
  reason: string,
): Promise<boolean> {
  const safeReason = reason.slice(0, 40);
  return runPostCommitDirtyUpsert(
    executor,
    `schoolId=${schoolId},yearId=${yearId}`,
    safeReason,
    Prisma.sql`
      INSERT INTO rpt_dirty_school_terms (school_id, year_id, term_id, first_marked_at, last_marked_at, reason)
      SELECT y.school_id, y.id, t.id, clock_timestamp(), clock_timestamp(), ${safeReason}
      FROM years y
      JOIN terms t ON t.year_id = y.id AND t.is_deleted = false
      WHERE y.school_id = ${schoolId}
        AND y.id = ${yearId}
        AND y.is_deleted = false
      ON CONFLICT (school_id, year_id, term_id)
      DO UPDATE SET
        last_marked_at = GREATEST(
          rpt_dirty_school_terms.last_marked_at + INTERVAL '1 microsecond',
          clock_timestamp()
        ),
        reason = EXCLUDED.reason
    `,
  );
}

/**
 * تسجيل كل فصول السنة الدراسية الحالية لمدرسة الطالب بالإضافة إلى أي فصول سنوات سابقة
 * لها لقطات قائمة ويرتبط بها الطالب (قيد غير محذوف أو صف لقطة)، بعد اعتماد المعاملة
 * (مثل أول دخول طالب أو تفعيل/إيقاف حساب طالب).
 */
export async function markDirtySchoolTermByStudentAfterCommit(
  executor: PostCommitPrismaClient,
  schoolId: number,
  studentId: number,
  reason: string,
): Promise<boolean> {
  const safeReason = reason.slice(0, 40);
  return runPostCommitDirtyUpsert(
    executor,
    `schoolId=${schoolId},studentId=${studentId}`,
    safeReason,
    Prisma.sql`
      INSERT INTO rpt_dirty_school_terms (school_id, year_id, term_id, first_marked_at, last_marked_at, reason)
      SELECT DISTINCT y.school_id, y.id, t.id, clock_timestamp(), clock_timestamp(), ${safeReason}
      FROM years y
      JOIN terms t ON t.year_id = y.id AND t.is_deleted = false
      WHERE y.school_id = ${schoolId}
        AND y.is_deleted = false
        AND (
          y.is_current = true
          OR (
            (
              EXISTS (
                SELECT 1
                FROM rpt_student_term_snapshots sn_term
                WHERE sn_term.school_id = y.school_id
                  AND sn_term.year_id = y.id
                  AND sn_term.term_id = t.id
              )
              OR EXISTS (
                SELECT 1
                FROM rpt_student_subject_term_snapshots ssn_term
                WHERE ssn_term.school_id = y.school_id
                  AND ssn_term.year_id = y.id
                  AND ssn_term.term_id = t.id
              )
            )
            AND (
              EXISTS (
                SELECT 1
                FROM student_enrollments e
                WHERE e.student_id = ${studentId}
                  AND e.year_id = y.id
                  AND e.is_deleted = false
              )
              OR EXISTS (
                SELECT 1
                FROM rpt_student_term_snapshots sn_stu
                WHERE sn_stu.school_id = y.school_id
                  AND sn_stu.year_id = y.id
                  AND sn_stu.term_id = t.id
                  AND sn_stu.student_id = ${studentId}
              )
            )
          )
        )
      ON CONFLICT (school_id, year_id, term_id)
      DO UPDATE SET
        last_marked_at = GREATEST(
          rpt_dirty_school_terms.last_marked_at + INTERVAL '1 microsecond',
          clock_timestamp()
        ),
        reason = EXCLUDED.reason
    `,
  );
}

/**
 * تسجيل كل المدارس والفصول المرتبطة بقالب درس بعد اعتماد المعاملة (بما يشمل الدروس التي حُذفت ناعماً للتو).
 */
export async function markDirtySchoolTermByTemplateAfterCommit(
  executor: PostCommitPrismaClient,
  templateId: number,
  reason: string,
): Promise<boolean> {
  const safeReason = reason.slice(0, 40);
  return runPostCommitDirtyUpsert(
    executor,
    `templateId=${templateId}`,
    safeReason,
    Prisma.sql`
      INSERT INTO rpt_dirty_school_terms (school_id, year_id, term_id, first_marked_at, last_marked_at, reason)
      SELECT DISTINCT l.school_id, l.year_id, l.term_id, clock_timestamp(), clock_timestamp(), ${safeReason}
      FROM lessons l
      WHERE l.template_id = ${templateId}
      ON CONFLICT (school_id, year_id, term_id)
      DO UPDATE SET
        last_marked_at = GREATEST(
          rpt_dirty_school_terms.last_marked_at + INTERVAL '1 microsecond',
          clock_timestamp()
        ),
        reason = EXCLUDED.reason
    `,
  );
}

/**
 * تسجيل كل المدارس والفصول المرتبطة بمادة بعد اعتماد المعاملة (بما يشمل الدروس التي حُذفت ناعماً للتو).
 */
export async function markDirtySchoolTermBySubjectAfterCommit(
  executor: PostCommitPrismaClient,
  subjectId: number,
  reason: string,
): Promise<boolean> {
  const safeReason = reason.slice(0, 40);
  return runPostCommitDirtyUpsert(
    executor,
    `subjectId=${subjectId}`,
    safeReason,
    Prisma.sql`
      INSERT INTO rpt_dirty_school_terms (school_id, year_id, term_id, first_marked_at, last_marked_at, reason)
      SELECT DISTINCT l.school_id, l.year_id, l.term_id, clock_timestamp(), clock_timestamp(), ${safeReason}
      FROM lessons l
      WHERE l.subject_id = ${subjectId}
      ON CONFLICT (school_id, year_id, term_id)
      DO UPDATE SET
        last_marked_at = GREATEST(
          rpt_dirty_school_terms.last_marked_at + INTERVAL '1 microsecond',
          clock_timestamp()
        ),
        reason = EXCLUDED.reason
    `,
  );
}
