import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';

/**
 * مدة تأخير حذف كائن R2 المؤقت بعد إلغاء الجلسة (بالثواني):
 * أكبر من الحد الأقصى لصلاحية روابط الأجزاء الموقّعة (MEDIA_DIRECT_PART_URL_TTL_SEC <= 1800 ث) + 5 دقائق،
 * حتى تنتهي صلاحية أي رابط موقّع سبق تسليمه للتطبيق قبل حذف الكائن من R2.
 */
export const CANCELED_SESSION_R2_CLEANUP_DELAY_SEC = 2_100;
export const UPLOAD_CANCEL_REASON_ASSET_UNLINKED = 'ASSET_UNLINKED';
export const UPLOAD_CANCEL_REASON_STALE_DELETED_ASSET =
  'STALE_SESSION_DELETED_ASSET';

export interface CanceledSessionRow {
  id: number;
  uuid: string;
  media_asset_id: number;
  upload_transport: string | null;
  r2_temp_key: string | null;
  r2_upload_id: string | null;
}

export interface CancelPreSendSessionsOptions {
  assetIds?: number[];
  now: Date;
  reason: string;
  limit?: number;
}

const logger = new Logger('StaleUploadSessionCancel');

/**
 * إلغاء جلسات الرفع قبل الإرسال المرتبطة بأصول محذوفة منطقياً (is_deleted = true) بشكل ذرّي
 * دون انتظار الأقفال (FOR UPDATE OF s SKIP LOCKED)، وتسجيل مفاتيح R2 المؤقتة للجلسات المباشرة
 * الملغاة فقط في طابور media_r2_orphan_cleanup بعد مهلة أمان 35 دقيقة.
 */
export async function cancelPreSendSessionsOfDeletedAssets(
  tx: Prisma.TransactionClient,
  opts: CancelPreSendSessionsOptions,
): Promise<CanceledSessionRow[]> {
  const normalizedAssetIds =
    opts.assetIds !== undefined
      ? Array.from(
          new Set(
            opts.assetIds.filter(
              (id): id is number =>
                typeof id === 'number' && Number.isInteger(id) && id > 0,
            ),
          ),
        )
      : undefined;

  if (normalizedAssetIds !== undefined && normalizedAssetIds.length === 0) {
    return [];
  }

  if (typeof tx.$queryRaw !== 'function') {
    return [];
  }

  const limit =
    opts.limit !== undefined && Number.isFinite(opts.limit) && opts.limit > 0
      ? Math.floor(opts.limit)
      : 200;

  const assetFilterSql = normalizedAssetIds
    ? Prisma.sql`AND s.media_asset_id = ANY(${normalizedAssetIds}::int[])`
    : Prisma.empty;

  const rawResult = await tx.$queryRaw<CanceledSessionRow[]>(Prisma.sql`
    WITH target AS (
      SELECT s.id
      FROM media_upload_sessions s
      JOIN media_assets a ON a.id = s.media_asset_id
      WHERE a.is_deleted = true
        AND s.status::text IN ('INITIATED', 'UPLOADING')
        AND s.complete_request_started_at IS NULL
        AND (
          s.completion_phase IS NULL
          OR s.completion_phase NOT IN (
            'COMPLETE_REQUESTED',
            'COMPLETE_CONFIRMED',
            'OBJECT_VERIFIED'
          )
        )
        ${assetFilterSql}
      ORDER BY s.id ASC
      LIMIT ${limit}
      FOR UPDATE OF s SKIP LOCKED
    )
    UPDATE media_upload_sessions s
    SET status = 'CANCELED'::"MediaUploadStatus",
        canceled_at = ${opts.now},
        last_error = ${opts.reason},
        updated_at = ${opts.now}
    FROM target
    WHERE s.id = target.id
      AND s.status::text IN ('INITIATED', 'UPLOADING')
      AND s.complete_request_started_at IS NULL
    RETURNING
      s.id,
      s.uuid,
      s.media_asset_id,
      s.upload_transport,
      s.r2_temp_key,
      s.r2_upload_id
  `);

  const canceledRows: CanceledSessionRow[] = Array.isArray(rawResult)
    ? rawResult.filter(
        (r): r is CanceledSessionRow => r != null && typeof r.id === 'number',
      )
    : [];

  if (canceledRows.length === 0) {
    return [];
  }

  const nextRetryAt = new Date(
    opts.now.getTime() + CANCELED_SESSION_R2_CLEANUP_DELAY_SEC * 1000,
  );
  const cleanupReason = `UPLOAD_CANCELED_${opts.reason}`.slice(0, 120);

  if (typeof tx.mediaR2OrphanCleanup?.create === 'function') {
    for (const row of canceledRows) {
      if (
        row.upload_transport &&
        row.upload_transport !== 'VPS_CHUNKED' &&
        row.r2_temp_key
      ) {
        await tx.mediaR2OrphanCleanup.create({
          data: {
            storageKey: row.r2_temp_key,
            r2UploadId: row.r2_upload_id ?? null,
            sessionId: row.id,
            assetId: row.media_asset_id,
            reason: cleanupReason,
            status: 'PENDING',
            nextRetryAt,
          },
        });
      }
    }
  }

  logger.log(
    `🛑 تم إلغاء ${canceledRows.length} جلسة رفع قبل الإرسال لأصول محذوفة (${opts.reason}).`,
  );

  return canceledRows;
}

