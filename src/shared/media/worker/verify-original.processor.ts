// src/shared/media/worker/verify-original.processor.ts
// ═══════════════════════════════════════════════════════════════
// 🛡️ M2 — معالج مهمة VERIFY_ORIGINAL للملفات الكبيرة (مثل 50 MiB)
// المرجع: docs/Media/MEDIA-PROCESSING-ARCH-001.md (v1.8 §3.2.3, §4.2 C Blocker 5)
// ═══════════════════════════════════════════════════════════════
// - يبث الكائن من R2 خارج أي معاملة PG لحساب SHA-256 الفعلي وفحص الحجم و Magic Bytes.
// - قبل نجاح التحقق يظل MediaAsset.original_status = 'UPLOADING'.
// - عند التطابق: يرفع الأصل إلى ORIGINAL_STORED مع فحص is_original_playable الصارم،
//   ولا يكتب variantsJson.original إلا إذا is_original_playable === true.
// - عند اختلاف الحجم: ORIGINAL_FAILED + حجر HOLD_FOR_REVIEW في media_r2_orphan_cleanup.
// ═══════════════════════════════════════════════════════════════

import { Injectable, Logger } from '@nestjs/common';
import { MediaKind, ProcessingStatus } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  isSniffCompatibleWithKind,
  normalizeSniffForKind,
  sniffMediaType,
} from '../media-magic-bytes';
import {
  ClaimedJobRow,
  JobLockContext,
  LeaseLostError,
  MediaJobQueueService,
} from '../queue/media-job-queue.service';
import { R2StorageProvider } from '../r2-storage.provider';
import {
  isOriginalMimePlayable,
  VERIFY_ORIGINAL_JOB,
} from '../direct-upload.service';

interface VerifyOriginalPayload {
  sessionId: number;
  sessionUuid: string;
  r2Key: string;
  expectedSizeBytes: number;
  expectedSha256: string;
  contentType: string;
  playable?: boolean;
}

@Injectable()
export class VerifyOriginalProcessor {
  private readonly logger = new Logger(VerifyOriginalProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly r2: R2StorageProvider,
    private readonly queue: MediaJobQueueService,
  ) {}

  async processClaimedJob(
    job: ClaimedJobRow,
    ctx: JobLockContext,
    abortSignal?: AbortSignal,
  ): Promise<void> {
    if (job.job_type !== VERIFY_ORIGINAL_JOB) return;

    let payload: VerifyOriginalPayload;
    try {
      payload = JSON.parse(job.payload_json ?? '{}') as VerifyOriginalPayload;
    } catch {
      await this.queue.failOrRetryJob(ctx, 'VERIFY_ORIGINAL_INVALID_PAYLOAD', {
        forceTerminalFailure: true,
      });
      return;
    }

    if (
      !payload.r2Key ||
      !payload.expectedSha256 ||
      !payload.expectedSizeBytes
    ) {
      await this.queue.failOrRetryJob(ctx, 'VERIFY_ORIGINAL_MISSING_FIELDS', {
        forceTerminalFailure: true,
      });
      return;
    }

    try {
      // 1. خارج المعاملة: HeadObject للحجم فقط
      const head = await this.r2.headObjectDetailed(payload.r2Key);
      if (head.kind === 'NOT_FOUND') {
        await this.markAssetOriginalFailedAndFinishJob(
          ctx,
          job.media_asset_id,
          payload,
          'OBJECT_NOT_FOUND_IN_R2',
        );
        return;
      }
      if (head.kind !== 'FOUND') {
        await this.queue.failOrRetryJob(
          ctx,
          `VERIFY_ORIGINAL_HEAD_${head.kind}`,
        );
        return;
      }
      if (head.info.sizeBytes !== payload.expectedSizeBytes) {
        await this.quarantineVerifyMismatch(
          ctx,
          job.media_asset_id,
          payload,
          `SIZE_MISMATCH_QUARANTINED (expected=${payload.expectedSizeBytes}, actual=${head.info.sizeBytes})`,
        );
        return;
      }

      // 2. فحص 4 KiB Magic Bytes
      const assetMeta = await this.prisma.mediaAsset.findUniqueOrThrow({
        where: { id: job.media_asset_id },
        select: { kind: true, uuid: true },
      });
      const headBytes = await this.r2.readObjectHeadBytes(payload.r2Key, 4096);
      const sniff = sniffMediaType(headBytes);
      if (!isSniffCompatibleWithKind(sniff, assetMeta.kind)) {
        await this.failAndEnqueueCleanup(
          ctx,
          job.media_asset_id,
          payload,
          'UNSUPPORTED_MEDIA_CONTENT',
        );
        return;
      }
      const normalized = normalizeSniffForKind(sniff!, assetMeta.kind);
      const playable = isOriginalMimePlayable(
        normalized.contentType,
        assetMeta.kind,
      );

      // 3. بث البايتات لحساب SHA-256 الفعلي
      const streamed = await this.r2.streamComputeSha256(payload.r2Key, {
        abortSignal,
      });
      if (
        streamed.bytes !== payload.expectedSizeBytes ||
        streamed.sha256Hex !== payload.expectedSha256.toLowerCase()
      ) {
        await this.failAndEnqueueCleanup(
          ctx,
          job.media_asset_id,
          payload,
          'SHA256_MISMATCH',
        );
        return;
      }

      // 4. تثبيت ORIGINAL_STORED + OBJECT_VERIFIED تحت السياج الأربعي
      //    وعند VIDEO: جدولة TRANSCODE_VIDEO (أولوية 40) عبر المسار الثقيل
      const isVideoAsset = assetMeta.kind === MediaKind.VIDEO;
      const now = new Date();
      const variantsJsonPayload = playable
        ? JSON.stringify({
            original: {
              status: 'VERIFIED',
              storage_key: payload.r2Key,
              size_bytes: payload.expectedSizeBytes,
              sha256: streamed.sha256Hex,
              etag: head.info.etag,
              content_type: normalized.contentType,
            },
          })
        : null;

      await this.queue.runFencedMutation(ctx, async (tx) => {
        await tx.mediaAsset.update({
          where: { id: job.media_asset_id },
          data: {
            originalStatus: 'ORIGINAL_STORED',
            isOriginalPlayable: playable,
            originalStorageKey: payload.r2Key,
            originalSha256: streamed.sha256Hex,
            originalSizeBytes: BigInt(payload.expectedSizeBytes),
            originalContentType: normalized.contentType,
            variantsStatus: isVideoAsset ? 'PENDING' : 'NOT_REQUIRED',
            processingStatus: isVideoAsset
              ? ProcessingStatus.PENDING
              : playable
                ? ProcessingStatus.DONE
                : ProcessingStatus.PROCESSING,
            sha256: streamed.sha256Hex,
            etag: head.info.etag,
            ...(variantsJsonPayload
              ? { variantsJson: variantsJsonPayload }
              : {}),
            rowVersion: { increment: 1 },
          },
        });
        await tx.mediaUploadSession.updateMany({
          where: { id: payload.sessionId },
          data: { completionPhase: 'OBJECT_VERIFIED' },
        });
        await tx.mediaProcessingJob.update({
          where: { id: ctx.jobId },
          data: {
            status: 'COMPLETED',
            progressPercent: 100,
            lastProgressAt: now,
            finishedAt: now,
            lockedBy: null,
            leaseUntil: null,
          },
        });
        if (isVideoAsset) {
          await tx.mediaProcessingJob.upsert({
            where: {
              idempotencyKey: `TRANSCODE_VIDEO:${assetMeta.uuid}`,
            },
            create: {
              mediaAssetId: job.media_asset_id,
              jobType: 'TRANSCODE_VIDEO',
              status: 'PENDING',
              priority: 40,
              workerType: 'HEAVY_VIDEO',
              idempotencyKey: `TRANSCODE_VIDEO:${assetMeta.uuid}`,
              payloadJson: JSON.stringify({
                assetUuid: assetMeta.uuid,
                sourceOrigin: 'R2_ORIGINAL',
                originalStorageKey: payload.r2Key,
                contentType: normalized.contentType,
                sizeBytes: payload.expectedSizeBytes,
              }),
            },
            update: {},
          });
        }
      });
    } catch (err) {
      if (err instanceof LeaseLostError) {
        this.logger.warn(err.message);
        return;
      }
      await this.queue
        .failOrRetryJob(
          ctx,
          `VERIFY_ORIGINAL_ERROR: ${err instanceof Error ? err.message : String(err)}`,
        )
        .catch(() => undefined);
    }
  }

  private async quarantineVerifyMismatch(
    ctx: JobLockContext,
    assetId: number,
    payload: VerifyOriginalPayload,
    reason: string,
  ): Promise<void> {
    const now = new Date();
    await this.queue.runFencedMutation(ctx, async (tx) => {
      await tx.mediaAsset.update({
        where: { id: assetId },
        data: {
          originalStatus: 'ORIGINAL_FAILED',
          isOriginalPlayable: false,
          processingStatus: ProcessingStatus.ERROR,
        },
      });
      await tx.mediaUploadSession.updateMany({
        where: { id: payload.sessionId },
        data: { status: 'FAILED', lastError: 'SIZE_MISMATCH_QUARANTINED' },
      });
      await tx.mediaR2OrphanCleanup.create({
        data: {
          storageKey: payload.r2Key,
          sessionId: payload.sessionId,
          assetId,
          reason,
          status: 'HOLD_FOR_REVIEW',
        },
      });
      await tx.mediaProcessingJob.update({
        where: { id: ctx.jobId },
        data: {
          status: 'FAILED',
          lastError: reason,
          finishedAt: now,
          lockedBy: null,
          leaseUntil: null,
        },
      });
    });
  }

  private async failAndEnqueueCleanup(
    ctx: JobLockContext,
    assetId: number,
    payload: VerifyOriginalPayload,
    reason: string,
  ): Promise<void> {
    await this.markAssetOriginalFailedAndFinishJob(
      ctx,
      assetId,
      payload,
      reason,
    );
    let cleaned = false;
    try {
      await this.r2.deleteObject(payload.r2Key);
      const h = await this.r2.headObject(payload.r2Key);
      cleaned = h.kind === 'NOT_FOUND';
    } catch {
      cleaned = false;
    }
    if (!cleaned) {
      await this.prisma.mediaR2OrphanCleanup.create({
        data: {
          storageKey: payload.r2Key,
          sessionId: payload.sessionId,
          assetId,
          reason,
          status: 'PENDING',
        },
      });
    }
  }

  private async markAssetOriginalFailedAndFinishJob(
    ctx: JobLockContext,
    assetId: number,
    payload: VerifyOriginalPayload,
    reason: string,
  ): Promise<void> {
    const now = new Date();
    await this.queue.runFencedMutation(ctx, async (tx) => {
      await tx.mediaAsset.update({
        where: { id: assetId },
        data: {
          originalStatus: 'ORIGINAL_FAILED',
          isOriginalPlayable: false,
          processingStatus: ProcessingStatus.ERROR,
        },
      });
      await tx.mediaUploadSession.updateMany({
        where: { id: payload.sessionId },
        data: { status: 'FAILED', lastError: reason },
      });
      await tx.mediaProcessingJob.update({
        where: { id: ctx.jobId },
        data: {
          status: 'FAILED',
          lastError: reason,
          finishedAt: now,
          lockedBy: null,
          leaseUntil: null,
        },
      });
    });
  }
}
