// src/school/media/media-cleanup.service.ts
// ═══════════════════════════════════════════════════════════════
// 🧹 خدمة تنظيف الوسائط — MVP Cleanup + VIDEO P4-3 (W-064)
// ═══════════════════════════════════════════════════════════════
// ① كل ساعة: تنظيف جلسات الرفع المنتهية غير المكتملة + حذف tmp/{sessionUuid}.part فقط.
//   - W-064: لا تمس أبداً مسار tmp/video-staging/{assetUuid}/ الخاص بالجلسات المكتملة
//     التي تنتظر عامل TRANSCODE_VIDEO.
//   - تحديث حالة الجلسة مشروط بـ status NOT IN (COMPLETED, CANCELED) لمنع أي سباق مع complete.
// ② كل يوم (VIDEO P4-6 — §9.2 الخطوة 4 و §9.3):
//   أ) cleanupUnlinkedAssets: وسم أصول الفيديو المرفوعة غير المرتبطة بعد MEDIA_UNLINKED_ASSET_TTL_HOURS.
//   ب) scheduleDeleteObjectsJobs: جدولة DELETE_OBJECTS لأصول الفيديو/R2 المحذوفة ناعماً بعد مهلة الأمان
//      دون حذف صف MediaAsset (W-059) — الحذف الفعلي في DeleteObjectsProcessor (الخطوات 5–7).
//   ج) cleanupDeletedAssets: حذف ملفات الأصول المحلية (غير الفيديو) لكلا النوعين SCHOOL و PLATFORM (W-028).
// كل قرار حذف يُتخذ داخل معاملة تقفل صف الأصل FOR UPDATE وتعيد التحقق من isDeleted والمراجع.
// ═══════════════════════════════════════════════════════════════

import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { MediaKind, MediaUploadStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  ActiveDeletionLeaseHandle,
  B5BackupProtectionService,
  DeletionLeaseLostError,
} from '../../shared/media/b5-backup-protection.service';
import {
  DirectUploadService,
  POST_SEND_PHASES,
  TERMINAL_SESSION_STATUSES,
} from '../../shared/media/direct-upload.service';
import { R2StorageProvider } from '../../shared/media/r2-storage.provider';
import { StorageService } from '../../shared/media/storage.service';
import { MediaAccessPolicyService } from '../../shared/media/media-access-policy.service';
import { MediaLifecycleService } from '../../shared/media/media-lifecycle.service';
import { VideoMediaConfig } from '../../shared/media/video-media.config';
import { cleanupOrphanedBlockItemsForDeletedAsset } from '../../shared/media/orphan-block-item-cleanup.helper';
import {
  CANCELED_SESSION_R2_CLEANUP_DELAY_SEC,
  cancelPreSendSessionsOfDeletedAssets,
  UPLOAD_CANCEL_REASON_STALE_DELETED_ASSET,
} from '../../shared/media/stale-upload-session-cancel.helper';
import {
  DELETE_OBJECTS_JOB,
  deleteObjectsIdempotencyKey,
} from '../../shared/media/worker/delete-objects.processor';

const DAY_MS = 24 * 60 * 60 * 1000;
const CLEANUP_BATCH_SIZE = 50;

@Injectable()
export class MediaCleanupService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MediaCleanupService.name);
  private hourlyInterval: NodeJS.Timeout | null = null;
  private dailyInterval: NodeJS.Timeout | null = null;
  private readonly lifecycle: MediaLifecycleService;
  private readonly config: VideoMediaConfig;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    @Optional() lifecycle?: MediaLifecycleService,
    @Optional() config?: VideoMediaConfig,
    @Optional() private readonly r2?: R2StorageProvider,
    @Optional() private readonly b5Protection?: B5BackupProtectionService,
    @Optional() private readonly directUpload?: DirectUploadService,
  ) {
    this.lifecycle =
      lifecycle ??
      new MediaLifecycleService(new MediaAccessPolicyService(prisma));
    this.config = config ?? new VideoMediaConfig();
  }

  onModuleInit() {
    // كل ساعة: تنظيف sessions المنتهية + طابور تعويض R2 + استرداد COMPLETING العالقة
    this.hourlyInterval = setInterval(
      () => {
        void this.runHourlyMaintenanceCycle();
      },
      60 * 60 * 1000, // 1 hour
    );

    // كل 24 ساعة: دورة الحذف الآمن (§9.3 ثم §9.2 الخطوة 4 ثم W-028)
    this.dailyInterval = setInterval(
      () => {
        void this.runDailyDeletionCycle().catch((e: unknown) =>
          this.logger.error('Daily cleanup failed:', e),
        );
      },
      24 * 60 * 60 * 1000, // 24 hours
    );

    // Run initial cleanup after 5 minutes (let app settle)
    setTimeout(
      () => {
        void this.runHourlyMaintenanceCycle();
      },
      5 * 60 * 1000,
    );

    this.logger.log('🧹 Media cleanup service started');
  }

  async runHourlyMaintenanceCycle(): Promise<void> {
    await this.cleanupExpiredSessions().catch((e: unknown) =>
      this.logger.error('Hourly expired-session cleanup failed:', e),
    );
    await this.cancelStaleSessionsOfDeletedAssets().catch((e: unknown) =>
      this.logger.error('Hourly stale-deleted-asset session cancel failed:', e),
    );
    await this.processOrphanCleanupQueue().catch((e: unknown) =>
      this.logger.error('Hourly orphan-cleanup queue failed:', e),
    );
    await this.cleanupCanceledVpsTempFiles().catch((e: unknown) =>
      this.logger.error('Hourly canceled-VPS temp-file cleanup failed:', e),
    );
    await this.directUpload?.recoverStaleCompletingSessions().catch((e: unknown) =>
      this.logger.error('Hourly stale-completing recovery failed:', e),
    );
  }

  onModuleDestroy() {
    if (this.hourlyInterval) clearInterval(this.hourlyInterval);
    if (this.dailyInterval) clearInterval(this.dailyInterval);
  }

  /**
   * ① تنظيف جلسات الرفع المنتهية غير المكتملة (W-064)
   * - البحث عن sessions لم تكتمل وانتهت صلاحيتها
   * - تحديث حالة session → CANCELED بشكل مشروط (فقط إن لم تكتمل في هذه الأثناء)
   * - حذف ملف tmp/{sessionUuid}.part فقط (لا لمس لـ tmp/video-staging/ إطلاقاً)
   * - soft-delete placeholder asset
   */
  async cleanupExpiredSessions(): Promise<number> {
    const now = new Date();

    const expiredSessions = await this.prisma.mediaUploadSession.findMany({
      where: {
        expiresAt: { lt: now },
        status: {
          notIn: [
            MediaUploadStatus.COMPLETED,
            MediaUploadStatus.CANCELED,
            MediaUploadStatus.RECONCILIATION_REQUIRED,
          ],
        },
      },
      include: {
        mediaAsset: { select: { id: true, uuid: true, isDeleted: true } },
      },
      take: 100,
    });

    if (expiredSessions.length === 0) return 0;

    this.logger.log(
      `🧹 Cleaning up ${expiredSessions.length} expired upload sessions`,
    );

    let cleaned = 0;
    for (const session of expiredSessions) {
      if (session.completeRequestStartedAt != null) {
        continue;
      }
      try {
        type TxCancelOutcome =
          | { canceled: false }
          | {
              canceled: true;
              uploadTransport: string;
              r2TempKey: string | null;
              r2UploadId: string | null;
            };

        const runInTx = async (
          tx: Prisma.TransactionClient,
        ): Promise<TxCancelOutcome> => {
          if (typeof tx.$queryRaw === 'function') {
            const rows = await tx.$queryRaw<
              Array<{
                id: number;
                status: string;
                expires_at: Date | string;
                media_asset_id: number;
                upload_transport: string | null;
                r2_temp_key: string | null;
                r2_upload_id: string | null;
                complete_request_started_at: Date | string | null;
                completion_phase: string | null;
                completing_lease_until: Date | string | null;
              }>
            >`
              SELECT id, status::text AS status, expires_at, media_asset_id,
                     upload_transport, r2_temp_key, r2_upload_id,
                     complete_request_started_at, completion_phase, completing_lease_until
              FROM media_upload_sessions
              WHERE id = ${session.id}
              FOR UPDATE
            `;
            const locked = rows[0];
            if (
              !locked ||
              locked.complete_request_started_at != null ||
              locked.status === MediaUploadStatus.COMPLETED ||
              locked.status === MediaUploadStatus.CANCELED ||
              locked.status === MediaUploadStatus.RECONCILIATION_REQUIRED ||
              (locked.completion_phase != null &&
                POST_SEND_PHASES.has(locked.completion_phase)) ||
              (locked.status === MediaUploadStatus.COMPLETING &&
                locked.completing_lease_until != null &&
                new Date(locked.completing_lease_until) > now) ||
              new Date(locked.expires_at) >= now
            ) {
              return { canceled: false };
            }
            await tx.mediaUploadSession.update({
              where: { id: locked.id },
              data: {
                status: MediaUploadStatus.CANCELED,
                canceledAt: now,
              },
            });
            if (typeof tx.mediaAsset?.updateMany === 'function') {
              await tx.mediaAsset.updateMany({
                where: { id: locked.media_asset_id, isDeleted: false },
                data: {
                  isDeleted: true,
                  deletedAt: now,
                },
              });
            } else if (session.mediaAsset && !session.mediaAsset.isDeleted) {
              await tx.mediaAsset.update({
                where: { id: locked.media_asset_id },
                data: {
                  isDeleted: true,
                  deletedAt: now,
                },
              });
            }
            await cleanupOrphanedBlockItemsForDeletedAsset(
              tx,
              locked.media_asset_id,
              now,
            );
            return {
              canceled: true,
              uploadTransport: locked.upload_transport ?? 'VPS_CHUNKED',
              r2TempKey: locked.r2_temp_key,
              r2UploadId: locked.r2_upload_id,
            };
          }

          // Fallback لمحاكيات الاختبار البسيطة بدون $queryRaw
          if (session.completeRequestStartedAt != null) {
            return { canceled: false };
          }
          const updated = await tx.mediaUploadSession.updateMany({
            where: {
              id: session.id,
              expiresAt: { lt: now },
              status: {
                notIn: [
                  MediaUploadStatus.COMPLETED,
                  MediaUploadStatus.CANCELED,
                  MediaUploadStatus.RECONCILIATION_REQUIRED,
                ],
              },
            },
            data: {
              status: MediaUploadStatus.CANCELED,
              canceledAt: now,
            },
          });
          if (updated.count === 0) {
            return { canceled: false };
          }
          if (session.mediaAsset && !session.mediaAsset.isDeleted) {
            await tx.mediaAsset.update({
              where: { id: session.mediaAsset.id },
              data: {
                isDeleted: true,
                deletedAt: now,
              },
            });
            await cleanupOrphanedBlockItemsForDeletedAsset(
              tx,
              session.mediaAsset.id,
              now,
            );
          }
          return {
            canceled: true,
            uploadTransport: session.uploadTransport ?? 'VPS_CHUNKED',
            r2TempKey: session.r2TempKey ?? null,
            r2UploadId: session.r2UploadId ?? null,
          };
        };

        const outcome =
          typeof this.prisma.$transaction === 'function'
            ? await this.prisma.$transaction(runInTx, {
                timeout: 15_000,
                maxWait: 10_000,
              })
            : await runInTx(this.prisma as unknown as Prisma.TransactionClient);

        if (!outcome.canceled) {
          continue;
        }

        // 2) تنظيف الأثر بعد التزام المعاملة (E1: لم يصل الطلب لمرحلة POST_SEND هنا مطلقاً)
        if (outcome.uploadTransport !== 'VPS_CHUNKED' && outcome.r2TempKey) {
          await this.cleanupExpiredDirectSessionR2({
            key: outcome.r2TempKey,
            uploadId: outcome.r2UploadId,
            sessionId: session.id,
            assetId: session.mediaAssetId,
          });
        } else {
          // W-064: حذف ملف .part المؤقت فقط (لا يُلمس video-staging أبداً)
          await this.storage.deleteTempFile(session.uuid);
        }

        cleaned++;
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        this.logger.error(`Failed to cleanup session ${session.uuid}: ${msg}`);
      }
    }

    this.logger.log(`🧹 Cleaned ${cleaned} expired sessions`);
    return cleaned;
  }

  /**
   * ①.أ-2 كنس جلسات الرفع قبل الإرسال لأصول محذوفة منطقياً (ذاتي الإصلاح):
   * يلتقط الجلسات العالقة التي فاتها الحذف الفوري (مثل القفل المتزامن أثناء SKIP LOCKED).
   */
  async cancelStaleSessionsOfDeletedAssets(
    now: Date = new Date(),
  ): Promise<number> {
    if (typeof this.prisma.$transaction !== 'function') {
      return 0;
    }

    const batchSize = 200;
    const maxBatches = 10;
    let totalCanceled = 0;

    for (let batch = 0; batch < maxBatches; batch++) {
      const canceled = await this.prisma.$transaction(
        (tx) =>
          cancelPreSendSessionsOfDeletedAssets(tx, {
            now,
            reason: UPLOAD_CANCEL_REASON_STALE_DELETED_ASSET,
            limit: batchSize,
          }),
        { timeout: 15_000, maxWait: 10_000 },
      );
      totalCanceled += canceled.length;
      if (canceled.length < batchSize) {
        break;
      }
    }

    if (totalCanceled > 0) {
      this.logger.log(
        `🧹 [Sweep] ألغيت ${totalCanceled} جلسة رفع قبل الإرسال لأصول محذوفة.`,
      );
    }

    return totalCanceled;
  }

  /**
   * ①.ج تنظيف ملفات tmp/{sessionUuid}.part لجلسات VPS_CHUNKED الملغاة بعد مهلة الأمان (35 دقيقة .. 48 ساعة).
   * - لا يمس أبداً tmp/video-staging/ (ملفات المعالجة) ولا الجلسات المكتملة.
   * - آمن للتكرار (deleteTempFile يتجاهل ENOENT).
   */
  async cleanupCanceledVpsTempFiles(now: Date = new Date()): Promise<number> {
    if (typeof this.prisma.mediaUploadSession?.findMany !== 'function') {
      return 0;
    }

    const minCanceledAt = new Date(now.getTime() - 48 * 60 * 60 * 1000);
    const maxCanceledAt = new Date(
      now.getTime() - CANCELED_SESSION_R2_CLEANUP_DELAY_SEC * 1000,
    );

    const sessions = await this.prisma.mediaUploadSession.findMany({
      where: {
        status: MediaUploadStatus.CANCELED,
        uploadTransport: 'VPS_CHUNKED',
        canceledAt: {
          gte: minCanceledAt,
          lte: maxCanceledAt,
        },
      },
      select: { uuid: true },
      orderBy: { canceledAt: 'asc' },
      take: 500,
    });

    let cleaned = 0;
    for (const s of sessions) {
      try {
        await this.storage.deleteTempFile(s.uuid);
        cleaned++;
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        this.logger.warn(
          `Failed to delete temp .part for canceled VPS session ${s.uuid}: ${msg}`,
        );
      }
    }

    return cleaned;
  }

  private async cleanupExpiredDirectSessionR2(params: {
    key: string;
    uploadId: string | null;
    sessionId: number;
    assetId: number;
  }): Promise<void> {
    let clean = false;
    if (this.r2) {
      let lease: ActiveDeletionLeaseHandle | null = null;
      let b5Blocked = false;
      try {
        if (this.b5Protection) {
          const leaseRes = await this.b5Protection.acquireDeletionLease({
            keys: [params.key],
            operation: 'EXPIRED_DIRECT_SESSION',
            checkManifests: false,
          });
          if (!leaseRes.acquired) {
            b5Blocked = true;
          } else {
            lease = leaseRes.lease;
          }
        }
        if (!b5Blocked) {
          if (params.uploadId) {
            lease?.ensureActiveOrAbort();
            await this.r2.abortMultipartUpload(params.key, params.uploadId);
          }
          lease?.ensureActiveOrAbort();
          await this.r2.deleteObject(params.key);
          const h = await this.r2.headObject(params.key);
          clean = h.kind === 'NOT_FOUND';
        }
      } catch {
        clean = false;
      } finally {
        await lease?.release();
      }
    }
    if (!clean && this.prisma.mediaR2OrphanCleanup) {
      await this.prisma.mediaR2OrphanCleanup.create({
        data: {
          storageKey: params.key,
          r2UploadId: params.uploadId,
          sessionId: params.sessionId,
          assetId: params.assetId,
          reason: 'SESSION_EXPIRED_PRE_SEND',
          status: 'PENDING',
        },
      });
    }
  }

  /**
   * ①.ب معالجة طابور تعويض الأيتام (media_r2_orphan_cleanup — M2 E1 + B5)
   * - يعالج فقط PENDING/RETRYING (لا يلمس HOLD_FOR_REVIEW أبداً).
   * - يحظر الهدم على أي جلسة تحمل complete_request_started_at غير محسومة أو CLOSED_NOT_IN_R2.
   * - يتحقق من قفل النسخ الاحتياطي B5 قبل حذف أي كائن R2.
   * - لا يُوسم DONE إلا بعد إثبات HeadObject = 404 (NOT_FOUND).
   */
  async processOrphanCleanupQueue(now: Date = new Date()): Promise<{
    processed: number;
    cleaned: number;
    deferredB5: number;
    blockedE1: number;
    retried: number;
  }> {
    if (!this.prisma.mediaR2OrphanCleanup) {
      return { processed: 0, cleaned: 0, deferredB5: 0, blockedE1: 0, retried: 0 };
    }

    const rows = await this.prisma.mediaR2OrphanCleanup.findMany({
      where: {
        status: { in: ['PENDING', 'RETRYING'] },
        nextRetryAt: { lte: now },
      },
      orderBy: { id: 'asc' },
      take: CLEANUP_BATCH_SIZE,
    });

    let cleaned = 0;
    let deferredB5 = 0;
    let blockedE1 = 0;
    let retried = 0;

    for (const row of rows) {
      // قاعدة E1 الصارمة: لا abort/delete لجلسة لها complete_request_started_at غير نهائية أو CLOSED_NOT_IN_R2
      if (row.sessionId !== null && row.sessionId !== undefined) {
        const sess = await this.prisma.mediaUploadSession.findUnique({
          where: { id: row.sessionId },
          select: {
            status: true,
            completeRequestStartedAt: true,
            reconciliationDecision: true,
          },
        });
        if (
          sess &&
          ((sess.completeRequestStartedAt !== null &&
            (!TERMINAL_SESSION_STATUSES.has(sess.status) ||
              sess.reconciliationDecision === 'CLOSED_NOT_IN_R2')) ||
            sess.status === MediaUploadStatus.RECONCILIATION_REQUIRED)
        ) {
          await this.prisma.mediaR2OrphanCleanup.update({
            where: { id: row.id },
            data: {
              status: 'HOLD_FOR_REVIEW',
              lastError: 'BLOCKED_BY_E1_UNRESOLVED_OR_CLOSED_NOT_IN_R2',
            },
          });
          blockedE1++;
          continue;
        }
      }

      // قفل وحاجز B5 ذرياً للنسخ الاحتياطي والاستعادة (تأجيل دون زيادة المحاولات)
      let lease: ActiveDeletionLeaseHandle | null = null;
      if (this.b5Protection) {
        const b5Res =
          typeof this.b5Protection.acquireDeletionLease === 'function'
            ? await this.b5Protection.acquireDeletionLease({
                keys: [row.storageKey],
                operation: 'ORPHAN_CLEANUP',
                checkManifests: true,
                now,
              })
            : await (async () => {
                const prot =
                  await this.b5Protection!.isAnyKeyProtectedByBackup(
                    [row.storageKey],
                    now,
                  );
                return prot.protected
                  ? { acquired: false as const, check: prot }
                  : { acquired: true as const, lease: null };
              })();

        if (!b5Res.acquired) {
          const isJobLock =
            b5Res.check.reason === 'ACTIVE_BACKUP_JOB_IN_PROGRESS' ||
            b5Res.check.reason === 'ACTIVE_RESTORE_JOB_IN_PROGRESS' ||
            b5Res.check.reason === 'LEASE_ACQUIRE_FAILED';
          await this.prisma.mediaR2OrphanCleanup.update({
            where: { id: row.id },
            data: {
              status: 'RETRYING',
              nextRetryAt: new Date(
                now.getTime() + (isJobLock ? 5 * 60_000 : DAY_MS),
              ),
              lastError: `DEFERRED_B5_${b5Res.check.reason ?? 'BACKUP_LOCK'}`,
            },
          });
          deferredB5++;
          continue;
        }
        lease = b5Res.lease ?? null;
      }

      if (!this.r2) {
        await lease?.release();
        await this.prisma.mediaR2OrphanCleanup.update({
          where: { id: row.id },
          data: {
            status: 'RETRYING',
            nextRetryAt: new Date(now.getTime() + 5 * 60 * 1000),
            lastError: 'R2_PROVIDER_UNAVAILABLE',
          },
        });
        retried++;
        continue;
      }

      try {
        if (row.r2UploadId) {
          lease?.ensureActiveOrAbort();
          await this.r2.abortMultipartUpload(row.storageKey, row.r2UploadId);
        }
        lease?.ensureActiveOrAbort();
        await this.r2.deleteObject(row.storageKey);
        const h = await this.r2.headObject(row.storageKey);
        if (h.kind === 'NOT_FOUND') {
          await this.prisma.mediaR2OrphanCleanup.update({
            where: { id: row.id },
            data: { status: 'DONE', lastError: null },
          });
          cleaned++;
        } else {
          throw new Error(`HEAD_NOT_ABSENT_${h.kind}`);
        }
      } catch (err: unknown) {
        if (err instanceof DeletionLeaseLostError) {
          await this.prisma.mediaR2OrphanCleanup.update({
            where: { id: row.id },
            data: {
              status: 'RETRYING',
              nextRetryAt: new Date(now.getTime() + 5 * 60_000),
              lastError: `DEFERRED_B5_${err.reasonCode}`,
            },
          });
          deferredB5++;
          continue;
        }
        const nextAttempt = row.attemptCount + 1;
        const msg = err instanceof Error ? err.message : String(err);
        const backoffMs = Math.min(DAY_MS, 60_000 * Math.pow(2, nextAttempt));
        await this.prisma.mediaR2OrphanCleanup.update({
          where: { id: row.id },
          data: {
            status: nextAttempt >= 12 ? 'FAILED' : 'RETRYING',
            attemptCount: nextAttempt,
            nextRetryAt: new Date(now.getTime() + backoffMs),
            lastError: msg.slice(0, 500),
          },
        });
        retried++;
      } finally {
        await lease?.release();
      }
    }

    return {
      processed: rows.length,
      cleaned,
      deferredB5,
      blockedE1,
      retried,
    };
  }

  /**
   * ② دورة الحذف اليومية (VIDEO P4-6) بالترتيب: §9.3 ← §9.2 الخطوة 4 ← W-028.
   * فشل مرحلة لا يمنع تنفيذ المراحل التالية.
   */
  async runDailyDeletionCycle(): Promise<{
    unlinkedSoftDeleted: number;
    deleteJobsScheduled: number;
    localPurged: number;
  }> {
    const safe = async (name: string, fn: () => Promise<number>) => {
      try {
        return await fn();
      } catch (e: unknown) {
        this.logger.error(`${name} failed: ${String(e)}`);
        return 0;
      }
    };
    const unlinkedSoftDeleted = await safe('cleanupUnlinkedAssets', () =>
      this.cleanupUnlinkedAssets(),
    );
    const deleteJobsScheduled = await safe('scheduleDeleteObjectsJobs', () =>
      this.scheduleDeleteObjectsJobs(),
    );
    const localPurged = await safe('cleanupDeletedAssets', () =>
      this.cleanupDeletedAssets(),
    );
    return { unlinkedSoftDeleted, deleteJobsScheduled, localPurged };
  }

  /**
   * §9.3 — وسم أصول الفيديو المرفوعة غير المرتبطة بأي مرجع بعد مهلة الاحتفاظ.
   * الشروط الأربعة تُعاد داخل معاملة تقفل الأصل FOR UPDATE:
   *   1) is_deleted = false والعمر منذ GREATEST(updated_at, created_at) > TTL.
   *   2) لا جلسة رفع نشطة (INITIATED / UPLOADING مع expires_at > now).
   *   3) لا مهمة معالجة غير منتهية (PENDING / PROCESSING / RETRYING).
   *   4) صفر مراجع (العدّ الشامل المحافظ).
   * النطاق: kind = VIDEO فقط (الصور والصوت والمستندات خارج هذه السياسة).
   */
  async cleanupUnlinkedAssets(now: Date = new Date()): Promise<number> {
    const ttlHours = this.config.unlinkedAssetTtlHours;
    const cutoff = new Date(now.getTime() - ttlHours * 60 * 60 * 1000);

    const candidates = await this.prisma.$queryRaw<Array<{ id: number }>>`
      SELECT id
      FROM media_assets
      WHERE kind = 'VIDEO'
        AND is_deleted = false
        AND GREATEST(updated_at, created_at) < ${cutoff}
      ORDER BY id ASC
      LIMIT ${CLEANUP_BATCH_SIZE}
    `;

    let softDeleted = 0;
    for (const { id } of candidates) {
      try {
        const done = await this.prisma.$transaction(async (tx) => {
          const [locked] = await this.lifecycle.lockMediaAssetsForUpdate(tx, [
            id,
          ]);
          if (!locked || locked.isDeleted) return false;

          const asset = await tx.mediaAsset.findUniqueOrThrow({
            where: { id },
            select: {
              uuid: true,
              kind: true,
              storageProvider: true,
              ownerType: true,
              schoolId: true,
              createdAt: true,
              updatedAt: true,
            },
          });
          const lastTouched = Math.max(
            asset.createdAt.getTime(),
            asset.updatedAt.getTime(),
          );
          if (
            asset.kind !== MediaKind.VIDEO ||
            lastTouched >= cutoff.getTime()
          ) {
            return false;
          }

          const activeSession = await tx.mediaUploadSession.findFirst({
            where: {
              mediaAssetId: id,
              status: {
                in: [MediaUploadStatus.INITIATED, MediaUploadStatus.UPLOADING],
              },
              expiresAt: { gt: now },
            },
            select: { id: true, uploaderUserId: true },
          });
          if (activeSession) return false;

          if ((await this.lifecycle.countNonTerminalJobs(tx, id)) > 0) {
            return false;
          }
          if ((await this.lifecycle.countAllActiveReferences(tx, id)) > 0) {
            return false;
          }

          const uploader = await tx.mediaUploadSession.findFirst({
            where: { mediaAssetId: id },
            orderBy: { id: 'desc' },
            select: { uploaderUserId: true, platformUserId: true },
          });

          await tx.mediaAsset.update({
            where: { id },
            data: {
              isDeleted: true,
              deletedAt: now,
              rowVersion: { increment: 1 },
            },
          });

          this.logger.log(
            JSON.stringify({
              event: 'MEDIA_ASSET_AUTO_CLEANUP',
              reason: 'UNLINKED_ASSET_TTL_EXPIRED',
              assetUuid: asset.uuid,
              kind: asset.kind,
              storageProvider: asset.storageProvider,
              ownerType: asset.ownerType,
              schoolId: asset.schoolId,
              uploaderUserId:
                uploader?.uploaderUserId ?? uploader?.platformUserId ?? null,
              createdAt: asset.createdAt.toISOString(),
              ageHours: Math.floor((now.getTime() - lastTouched) / 3_600_000),
            }),
          );
          return true;
        });
        if (done) softDeleted++;
      } catch (e: unknown) {
        this.logger.error(
          `cleanupUnlinkedAssets: asset #${id} failed: ${String(e)}`,
        );
      }
    }
    return softDeleted;
  }

  /**
   * §9.2 الخطوة 4 — جدولة DELETE_OBJECTS لأصول الفيديو / R2 المحذوفة ناعماً بعد مهلة الأمان.
   * لا يُحذف صف MediaAsset هنا إطلاقاً (W-059). المفتاح المثالي يمنع التكرار:
   * idempotency_key = DELETE_OBJECTS:{assetUuid}.
   */
  async scheduleDeleteObjectsJobs(now: Date = new Date()): Promise<number> {
    const cutoff = new Date(
      now.getTime() - this.config.mediaDeleteGraceDays * DAY_MS,
    );

    const candidates = await this.prisma.$queryRaw<Array<{ id: number }>>`
      SELECT a.id
      FROM media_assets a
      WHERE a.is_deleted = true
        AND a.deleted_at < ${cutoff}
        AND (a.kind = 'VIDEO' OR a.storage_provider = 'R2')
        AND NOT EXISTS (
          SELECT 1 FROM media_processing_jobs j
          WHERE j.media_asset_id = a.id AND j.job_type = ${DELETE_OBJECTS_JOB}
        )
      ORDER BY a.id ASC
      LIMIT ${CLEANUP_BATCH_SIZE}
    `;

    let scheduled = 0;
    for (const { id } of candidates) {
      try {
        const created = await this.prisma.$transaction(async (tx) => {
          const [locked] = await this.lifecycle.lockMediaAssetsForUpdate(tx, [
            id,
          ]);
          if (!locked || !locked.isDeleted) return false;

          const asset = await tx.mediaAsset.findUniqueOrThrow({
            where: { id },
            select: { uuid: true, deletedAt: true },
          });
          if (!asset.deletedAt || asset.deletedAt >= cutoff) return false;

          const refs = await this.lifecycle.countAllActiveReferences(tx, id);
          if (refs > 0) {
            this.logger.warn(
              JSON.stringify({
                event: 'MEDIA_DELETE_SKIPPED_ACTIVE_REFERENCES',
                assetUuid: asset.uuid,
                activeReferences: refs,
              }),
            );
            return false;
          }
          if ((await this.lifecycle.countNonTerminalJobs(tx, id)) > 0) {
            return false;
          }

          return this.upsertDeleteObjectsJob(tx, id, asset.uuid);
        });
        if (created) scheduled++;
      } catch (e: unknown) {
        this.logger.error(
          `scheduleDeleteObjectsJobs: asset #${id} failed: ${String(e)}`,
        );
      }
    }
    if (scheduled > 0) {
      this.logger.log(`🗑️ Scheduled ${scheduled} DELETE_OBJECTS jobs`);
    }

    if (!this.config.isUploadEnabled) {
      const pendingDeleteJobs = await this.prisma.mediaProcessingJob.count({
        where: {
          jobType: DELETE_OBJECTS_JOB,
          status: { in: ['PENDING', 'RETRYING'] },
        },
      });
      if (pendingDeleteJobs > 0) {
        this.logger.warn(
          JSON.stringify({
            event: 'MEDIA_DELETE_JOBS_QUEUED_WHILE_WORKER_DISABLED',
            pendingDeleteJobs,
            videoUploadEnabled: false,
          }),
        );
      }
    }

    return scheduled;
  }

  private async upsertDeleteObjectsJob(
    tx: Prisma.TransactionClient,
    assetId: number,
    assetUuid: string,
  ): Promise<boolean> {
    const idempotencyKey = deleteObjectsIdempotencyKey(assetUuid);
    const existing = await tx.mediaProcessingJob.findUnique({
      where: { idempotencyKey },
      select: { id: true },
    });
    if (existing) return false;
    await tx.mediaProcessingJob.create({
      data: {
        mediaAssetId: assetId,
        jobType: DELETE_OBJECTS_JOB,
        status: 'PENDING',
        idempotencyKey,
        maxAttempts: this.config.mediaDeleteMaxAttempts,
        payloadJson: JSON.stringify({ assetUuid }),
        nextRetryAt: new Date(),
      },
    });
    return true;
  }

  /**
   * §9.2 الخطوة 4 (LOCAL) + W-028 — حذف ملفات الأصول المحلية غير الفيديو بعد مهلة الأمان
   * لكلا النوعين SCHOOL ({schoolUuid}/{assetUuid}) و PLATFORM (platform/{assetUuid})،
   * ثم حذف الصف — كل ذلك داخل معاملة تقفل الأصل وتعيد التحقق من isDeleted والمراجع.
   * أصول الفيديو و R2 لا تمر من هنا أبداً (DELETE_OBJECTS).
   */
  async cleanupDeletedAssets(now: Date = new Date()): Promise<number> {
    const cutoff = new Date(
      now.getTime() - this.config.mediaDeleteGraceDays * DAY_MS,
    );

    const deletedAssets = await this.prisma.mediaAsset.findMany({
      where: {
        isDeleted: true,
        deletedAt: { lt: cutoff },
        storageProvider: 'LOCAL',
        kind: { not: MediaKind.VIDEO },
        processingJobs: { none: {} },
      },
      select: { id: true, uuid: true },
      orderBy: { id: 'asc' },
      take: CLEANUP_BATCH_SIZE,
    });

    if (deletedAssets.length === 0) return 0;

    let purged = 0;
    for (const candidate of deletedAssets) {
      let lease: ActiveDeletionLeaseHandle | null = null;
      try {
        if (
          this.b5Protection &&
          typeof this.b5Protection.acquireDeletionLease === 'function'
        ) {
          const leaseRes = await this.b5Protection.acquireDeletionLease({
            keys: [],
            operation: 'CLEANUP_DELETED_LOCAL',
            checkManifests: false,
          });
          if (!leaseRes.acquired) {
            this.logger.warn(
              JSON.stringify({
                event: 'LOCAL_CLEANUP_DEFERRED_B5_BACKUP_LOCK',
                assetUuid: candidate.uuid,
                reason: leaseRes.check.reason,
              }),
            );
            continue;
          }
          lease = leaseRes.lease;
        }

        const done = await this.prisma.$transaction(
          async (tx) => {
            const [locked] = await this.lifecycle.lockMediaAssetsForUpdate(tx, [
              candidate.id,
            ]);
            if (!locked || !locked.isDeleted) return false;
            if (
              String(locked.kind) === 'VIDEO' ||
              locked.storageProvider !== 'LOCAL'
            ) {
              return false;
            }
            const asset = await tx.mediaAsset.findUniqueOrThrow({
              where: { id: candidate.id },
              select: {
                deletedAt: true,
                ownerType: true,
                school: { select: { uuid: true } },
              },
            });
            if (!asset.deletedAt || asset.deletedAt >= cutoff) return false;

            const refs = await this.lifecycle.countAllActiveReferences(
              tx,
              candidate.id,
            );
            if (refs > 0) {
              this.logger.warn(
                JSON.stringify({
                  event: 'MEDIA_DELETE_SKIPPED_ACTIVE_REFERENCES',
                  assetUuid: candidate.uuid,
                  activeReferences: refs,
                }),
              );
              return false;
            }
            if (
              (await this.lifecycle.countNonTerminalJobs(tx, candidate.id)) > 0
            ) {
              return false;
            }

            // W-028: مجلد الأصل حسب المالك
            const ownerDir =
              asset.ownerType === 'PLATFORM' ? 'platform' : asset.school?.uuid;
            if (ownerDir) {
              lease?.ensureActiveOrAbort();
              await this.storage.deleteAssetDir(ownerDir, candidate.uuid);
            }

            await tx.mediaUploadSession.deleteMany({
              where: { mediaAssetId: candidate.id },
            });
            await tx.mediaAsset.delete({ where: { id: candidate.id } });
            return true;
          },
          { timeout: 30_000, maxWait: 10_000 },
        );
        if (done) purged++;
      } catch (e: unknown) {
        if (e instanceof DeletionLeaseLostError) {
          this.logger.warn(
            `Deferred local cleanup for asset ${candidate.uuid}: ${e.reasonCode}`,
          );
          continue;
        }
        const msg = e instanceof Error ? e.message : String(e);
        this.logger.error(`Failed to purge asset ${candidate.uuid}: ${msg}`);
      } finally {
        await lease?.release();
      }
    }

    if (purged > 0) this.logger.log(`🗑️ Purged ${purged} old deleted assets`);
    return purged;
  }
}
