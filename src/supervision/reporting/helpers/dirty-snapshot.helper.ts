// src/supervision/reporting/helpers/dirty-snapshot.helper.ts
import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { isSupervisionPortalEnabled } from '../../supervision-feature-flag';

const logger = new Logger('DirtySnapshotHelper');

type SqlExecutor = {
  $executeRaw?: (query: Prisma.Sql) => Promise<number>;
};

/**
 * تسجيل مدرسة/فصل متأثر في rpt_dirty_school_terms داخل أو خارج معاملة Prisma.
 * - لا يُسكت الأخطاء بصمت: يُسجّل خطأً هيكلياً واضحاً عند أي فشل.
 * - يُكمَّل بطبقة حماية ثانية داخل SupervisionReportingService.checkSnapshotCoverage
 *   التي تقارن أحدث وقت حدث فعلي مع aggregated_at فتمنع تقديم أي لقطة قديمة بصمت حتى لو فشل التسجيل.
 */
export async function markDirtySchoolTermByLessonBestEffort(
  executor: SqlExecutor,
  lessonId: number,
  reason: string,
): Promise<boolean> {
  // أثناء Stage 1 (قبل تطبيق M4) يُضبط SUPERVISION_PORTAL_ENABLED=false لتجنب أي استعلام على rpt_dirty_school_terms داخل معاملة tx
  if (!isSupervisionPortalEnabled()) return false;
  if (typeof executor?.$executeRaw !== 'function') return false;
  try {
    const safeReason = reason.slice(0, 40);
    await executor.$executeRaw(Prisma.sql`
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
    `);
    return true;
  } catch (error: any) {
    logger.error(
      `Failed to enqueue dirty snapshot for lessonId=${lessonId} reason=${reason}: ${error?.message ?? error}`,
    );
    return false;
  }
}
