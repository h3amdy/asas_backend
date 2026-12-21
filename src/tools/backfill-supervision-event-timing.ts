// src/tools/backfill-supervision-event-timing.ts
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';

/**
 * سكربت Backfill Idempotent للسجلات التاريخية السابقة لـ M3 (Database Design v1.7 §4.1).
 * يملأ أي صف ينقصه أحد الحقول الأربعة في student_lesson_results عبر COALESCE،
 * ويملأ السجلات المكتملة القديمة في student_lesson_progress بتقدير خادمي موسوم FALLBACK_SERVER + is_legacy_backfill = true.
 *
 * الاستخدام:
 *   npx ts-node src/tools/backfill-supervision-event-timing.ts
 */
export async function runSupervisionEventTimingBackfill(
  prisma: PrismaClient,
  batchSize = 10000,
) {
  let slrBatches = 0;
  let slrUpdated = 0;

  while (true) {
    const affected: number = await prisma.$executeRawUnsafe(
      `
      UPDATE student_lesson_results
      SET received_at        = COALESCE(received_at, calculated_at),
          accepted_at        = COALESCE(accepted_at, calculated_at),
          effective_event_at = COALESCE(effective_event_at, calculated_at),
          clock_trust_status = COALESCE(clock_trust_status, 'FALLBACK_SERVER'::"EventClockTrustStatus"),
          is_legacy_backfill = CASE WHEN effective_event_at IS NULL THEN true ELSE is_legacy_backfill END
      WHERE id IN (
        SELECT id FROM student_lesson_results
        WHERE effective_event_at IS NULL
           OR received_at IS NULL
           OR accepted_at IS NULL
           OR clock_trust_status IS NULL
        ORDER BY id
        LIMIT $1
      );
      `,
      batchSize,
    );
    if (affected === 0) break;
    slrBatches++;
    slrUpdated += Number(affected);
  }

  let slpBatches = 0;
  let slpUpdated = 0;

  while (true) {
    const affected: number = await prisma.$executeRawUnsafe(
      `
      WITH batch AS (
        SELECT p.id,
               COALESCE(
                 (SELECT MIN(r.calculated_at)
                  FROM student_lesson_results r
                  WHERE r.student_id = p.student_id
                    AND r.lesson_id  = p.lesson_id
                    AND r.is_deleted = false),
                 p.updated_at
               ) AS est_ts
        FROM student_lesson_progress p
        WHERE p.status = 'COMPLETED'
          AND (
            p.effective_completed_at IS NULL
            OR p.completed_at IS NULL
            OR p.received_at IS NULL
            OR p.accepted_at IS NULL
            OR p.clock_trust_status IS NULL
          )
        ORDER BY p.id
        LIMIT $1
      )
      UPDATE student_lesson_progress p
      SET completed_at           = COALESCE(p.completed_at, b.est_ts),
          received_at            = COALESCE(p.received_at, b.est_ts),
          accepted_at            = COALESCE(p.accepted_at, b.est_ts),
          effective_completed_at = COALESCE(p.effective_completed_at, b.est_ts),
          clock_trust_status     = COALESCE(p.clock_trust_status, 'FALLBACK_SERVER'::"EventClockTrustStatus"),
          is_legacy_backfill     = CASE WHEN p.effective_completed_at IS NULL THEN true ELSE p.is_legacy_backfill END
      FROM batch b
      WHERE p.id = b.id;
      `,
      batchSize,
    );
    if (affected === 0) break;
    slpBatches++;
    slpUpdated += Number(affected);
  }

  const [remainingSlrRow] = await prisma.$queryRawUnsafe<
    Array<{ cnt: bigint | number }>
  >(`
    SELECT COUNT(*) AS cnt
    FROM student_lesson_results
    WHERE effective_event_at IS NULL
       OR received_at IS NULL
       OR accepted_at IS NULL
       OR clock_trust_status IS NULL;
  `);

  const [remainingSlpRow] = await prisma.$queryRawUnsafe<
    Array<{ cnt: bigint | number }>
  >(`
    SELECT COUNT(*) AS cnt
    FROM student_lesson_progress
    WHERE status = 'COMPLETED'
      AND (effective_completed_at IS NULL OR clock_trust_status IS NULL);
  `);

  return {
    slrBatches,
    slrUpdated,
    slpBatches,
    slpUpdated,
    remainingSlrNulls: Number(remainingSlrRow?.cnt ?? 0),
    remainingSlpCompletedNulls: Number(remainingSlpRow?.cnt ?? 0),
  };
}

if (require.main === module) {
  const prisma = new PrismaClient();
  runSupervisionEventTimingBackfill(prisma)
    .then((summary) => {
      console.log('✅ Supervision Event Timing Backfill Complete:', summary);
      if (summary.remainingSlrNulls > 0) {
        process.exitCode = 1;
      }
    })
    .catch((err) => {
      console.error('❌ Backfill failed:', err);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}
