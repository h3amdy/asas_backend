// src/shared/media/worker/process-image.processor.ts
// ═══════════════════════════════════════════════════════════════
// 🖼️ M3-AB-2 — معالج الصور الخلفي (PROCESS_IMAGE)
// مرجع: docs/Media/M3-IMAGE-AUDIO-FROM-URL-DESIGN.md (v1.3 §2–§5)
// ═══════════════════════════════════════════════════════════════

import { Injectable, Logger } from '@nestjs/common';
import { MediaKind, ProcessingStatus } from '@prisma/client';
import * as fsp from 'fs/promises';
import * as path from 'path';
import sharp from 'sharp';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  isOriginalMimePlayable,
  isUnsupportedImageMime,
  sniffMediaType,
} from '../media-magic-bytes';
import { StorageProviderName } from '../object-storage.interface';
import { ObjectStorageRegistry } from '../object-storage.registry';
import {
  ClaimedJobRow,
  JobLockContext,
  LeaseLostError,
  MAX_DISK_DEFERRALS,
  MediaJobQueueService,
  parseJobStepState,
} from '../queue/media-job-queue.service';
import { StorageService } from '../storage.service';
import { VideoMediaConfig } from '../video-media.config';
import {
  buildLightMediaAttemptDir,
  cleanupLightMediaAttemptDir,
  DeterministicLightMediaError,
  downloadOriginalToAttempt,
  HEX_SHA256_RE,
  isTerminalLightMediaError,
  LIGHT_MEDIA_MAX_IMAGE_BYTES,
  parseLightMediaPayload,
  sweepOrphanLightMediaAttemptDirs,
  uploadLightMediaVariant,
  VerifiedFlatVariantRecord,
} from './light-media.util';
import { DiskPressureError } from './video-transcode.processor';

const IMAGE_SHARP_OPTS = {
  limitInputPixels: 40_000_000,
  failOn: 'error' as const,
  animated: false,
};

@Injectable()
export class ProcessImageProcessor {
  private readonly logger = new Logger('ProcessImageProcessor');

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: VideoMediaConfig,
    private readonly storage: StorageService,
    private readonly storageRegistry: ObjectStorageRegistry,
    private readonly queue: MediaJobQueueService,
  ) {}

  protected async getFreeDiskBytes(): Promise<number> {
    const stat = await fsp.statfs(this.storage.getBasePath());
    return Number(stat.bavail) * Number(stat.bsize);
  }

  async sweepOrphanAttemptDirs(
    now: Date = new Date(),
  ): Promise<{ removedAttempts: number; removedParents: number }> {
    const graceMs = Math.max(this.config.workerLeaseSec * 1000, 1_800_000);
    return sweepOrphanLightMediaAttemptDirs({
      storageBasePath: this.storage.getBasePath(),
      prisma: this.prisma,
      graceMs,
      now,
    });
  }

  async processClaimedJob(
    job: ClaimedJobRow,
    ctx: JobLockContext,
    externalAbortSignal?: AbortSignal,
  ): Promise<void> {
    const asset = await this.prisma.mediaAsset.findUnique({
      where: { id: job.media_asset_id },
      include: { school: { select: { uuid: true } } },
    });

    if (!asset || asset.isDeleted) {
      await this.queue.runFencedMutation(ctx, async (tx) => {
        await tx.mediaProcessingJob.update({
          where: { id: ctx.jobId },
          data: {
            status: 'CANCELED',
            finishedAt: new Date(),
            lockedBy: null,
            leaseUntil: null,
            lastError: 'ASSET_DELETED_OR_MISSING',
          },
        });
      });
      return;
    }

    const payload = parseLightMediaPayload(job.payload_json, asset.uuid);
    const ownerPrefix =
      payload.ownerPrefix ??
      (asset.ownerType === 'PLATFORM'
        ? 'platform'
        : (asset.school?.uuid ?? 'unknown-school'));
    const providerName: StorageProviderName =
      payload.sourceProvider ??
      (asset.storageProvider === 'R2' ? 'R2' : 'LOCAL');
    const provider = this.storageRegistry.get(providerName);

    // الخطوة 2: تثبيت حالة المعالجة تحت التسييج وإعادة فحص الحذف
    const abortedBeforeStart = await this.queue.runFencedMutation(
      ctx,
      async (tx) => {
        const fresh = await tx.mediaAsset.findUnique({
          where: { id: asset.id },
          select: { isDeleted: true },
        });
        if (!fresh || fresh.isDeleted) {
          await tx.mediaProcessingJob.update({
            where: { id: ctx.jobId },
            data: {
              status: 'CANCELED',
              finishedAt: new Date(),
              lockedBy: null,
              leaseUntil: null,
              lastError: 'ASSET_DELETED_OR_MISSING',
            },
          });
          return true;
        }
        await tx.mediaAsset.update({
          where: { id: asset.id },
          data: {
            variantsStatus: 'PROCESSING',
          },
        });
        await tx.mediaProcessingJob.update({
          where: { id: ctx.jobId },
          data: {
            progressPercent: 5,
            lastProgressAt: new Date(),
          },
        });
        return false;
      },
    );
    if (abortedBeforeStart) return;

    // الخطوة 3: التسجيل المسبق لمفاتيح الجيل الحالي قبل أي كتابة خارجية
    const buildGenerationKeys = (token: bigint): string[] => {
      const f = token.toString();
      return [
        `${ownerPrefix}/${asset.uuid}/f${f}/medium.webp`,
        `${ownerPrefix}/${asset.uuid}/f${f}/small.webp`,
        `${ownerPrefix}/${asset.uuid}/f${f}/thumb.webp`,
      ];
    };

    await this.queue.registerGenerationCandidateKeys(
      ctx,
      buildGenerationKeys(ctx.fencingToken),
      buildGenerationKeys,
    );

    const { assetTmpDir, attemptDir } = buildLightMediaAttemptDir(
      this.storage.getBasePath(),
      asset.uuid,
      ctx.fencingToken,
    );

    const jobAbort = new AbortController();
    const onExternalAbort = (): void => {
      jobAbort.abort(
        externalAbortSignal?.reason ?? new Error('EXTERNAL_SHUTDOWN_ABORT'),
      );
    };
    if (externalAbortSignal) {
      if (externalAbortSignal.aborted) {
        onExternalAbort();
      } else {
        externalAbortSignal.addEventListener('abort', onExternalAbort, {
          once: true,
        });
      }
    }

    const tracker = {
      startedAt: Date.now(),
      lastProgressAt: Date.now(),
    };
    let leaseLostDuringHeartbeat: LeaseLostError | null = null;
    const heartbeatTimer = setInterval(() => {
      void (async () => {
        try {
          const hb = await this.queue.heartbeatIfProgressing(ctx, tracker);
          if (!hb.extended) {
            jobAbort.abort(new Error(hb.reason));
          }
        } catch (err: unknown) {
          if (err instanceof LeaseLostError) {
            leaseLostDuringHeartbeat = err;
            jobAbort.abort(err);
          }
        }
      })();
    }, this.config.workerHeartbeatMs);
    heartbeatTimer.unref?.();

    let verifiedOriginalRecord: VerifiedFlatVariantRecord | null = null;
    let orientedWidth: number | null = null;
    let orientedHeight: number | null = null;

    try {
      const originalStorageKey =
        payload.originalStorageKey ??
        asset.originalStorageKey ??
        asset.storageKey ??
        '';
      const originalSha256 = (
        payload.originalSha256 ??
        asset.originalSha256 ??
        asset.sha256 ??
        ''
      ).trim();
      const rawSize =
        payload.originalSizeBytes ??
        Number(asset.originalSizeBytes ?? asset.sizeBytes ?? 0);
      const declaredContentType =
        payload.originalContentType ??
        asset.originalContentType ??
        asset.contentType;

      if (!originalStorageKey || !HEX_SHA256_RE.test(originalSha256)) {
        throw new DeterministicLightMediaError(
          'INVALID_ORIGINAL_METADATA: missing storageKey or sha256',
        );
      }
      if (
        !Number.isFinite(rawSize) ||
        rawSize <= 0 ||
        rawSize > LIGHT_MEDIA_MAX_IMAGE_BYTES
      ) {
        throw new DeterministicLightMediaError(
          `IMAGE_SIZE_OUT_OF_BOUNDS: ${String(rawSize)}`,
        );
      }

      const freeBytes = await this.getFreeDiskBytes();
      if (freeBytes < this.config.workerMinFreeBytes) {
        throw new DiskPressureError(
          freeBytes,
          this.config.workerMinFreeBytes,
          'light-image:pre-download',
        );
      }

      await fsp.mkdir(attemptDir, { recursive: true });
      const origExt =
        path.extname(originalStorageKey).replace(/^\./, '') || 'bin';
      const originalPath = path.join(attemptDir, `original.${origExt}`);

      // الخطوة 4: تنزيل الأصل الخام بالتدفق مع إثبات البصمة والحجم
      await downloadOriginalToAttempt({
        provider,
        key: originalStorageKey,
        destPath: originalPath,
        expectedDigest: {
          sizeBytes: rawSize,
          sha256Hex: originalSha256.toLowerCase(),
          sha256Base64: Buffer.from(originalSha256, 'hex').toString('base64'),
        },
        abortSignal: jobAbort.signal,
        tracker,
      });

      if (jobAbort.signal.aborted) {
        throw jobAbort.signal.reason instanceof Error
          ? jobAbort.signal.reason
          : new Error('PROCESS_IMAGE_ABORTED');
      }

      // فحص Magic Bytes الفعلي لأول 4 KiB (البوابة الدفاعية داخل العامل)
      const headBuf = await this.readHeadBytes(originalPath, 4096);
      const sniff = sniffMediaType(headBuf);
      if (
        isUnsupportedImageMime(declaredContentType) ||
        (sniff && isUnsupportedImageMime(sniff.contentType))
      ) {
        throw new DeterministicLightMediaError('UNSUPPORTED_IMAGE_FORMAT_HEIC');
      }

      const effectiveMime =
        sniff && sniff.contentType.startsWith('image/')
          ? sniff.contentType
          : declaredContentType;

      // الخطوة 5: بوابة فك الصورة الفعلية (Decode Gate) عبر sharp + حماية القنابل الذاكرية
      sharp.concurrency(1);
      sharp.cache(false);

      let decodedWidth = 0;
      let decodedHeight = 0;
      try {
        const meta = await sharp(originalPath, IMAGE_SHARP_OPTS).metadata();
        if (
          !meta.width ||
          !meta.height ||
          meta.width <= 0 ||
          meta.height <= 0
        ) {
          throw new Error('CORRUPT_IMAGE_INVALID_DIMENSIONS');
        }
        const rotated = await sharp(originalPath, IMAGE_SHARP_OPTS)
          .rotate()
          .toBuffer({ resolveWithObject: true });
        decodedWidth = rotated.info.width;
        decodedHeight = rotated.info.height;
      } catch (sharpErr: unknown) {
        const msg =
          sharpErr instanceof Error ? sharpErr.message : String(sharpErr);
        if (/pixel limit|input image exceeds pixel limit/i.test(msg)) {
          throw new DeterministicLightMediaError(`DECOMPRESSION_BOMB: ${msg}`);
        }
        throw new DeterministicLightMediaError(
          `CORRUPT_IMAGE_DECODE_FAILED: ${msg}`,
        );
      }

      if (decodedWidth <= 0 || decodedHeight <= 0) {
        throw new DeterministicLightMediaError(
          'CORRUPT_IMAGE_INVALID_DIMENSIONS',
        );
      }

      orientedWidth = decodedWidth;
      orientedHeight = decodedHeight;
      tracker.lastProgressAt = Date.now();

      const mimePlayable = isOriginalMimePlayable(
        effectiveMime,
        MediaKind.IMAGE,
      );
      if (mimePlayable) {
        verifiedOriginalRecord = {
          status: 'VERIFIED',
          storage_key: originalStorageKey,
          size_bytes: rawSize,
          sha256: originalSha256.toLowerCase(),
          etag: asset.etag ?? null,
          content_type: effectiveMime,
          width: decodedWidth,
          height: decodedHeight,
          verified_at: new Date().toISOString(),
        };
      }

      // توليد النسخ الثلاث (medium 600px, small 200px, thumb 128px) بدون تكبير ومع إزالة EXIF
      const variantSpecs = [
        { name: 'medium', width: 600, quality: 80 },
        { name: 'small', width: 200, quality: 70 },
        { name: 'thumb', width: 128, quality: 65 },
      ] as const;

      const fStr = ctx.fencingToken.toString();
      const variantsMap: Record<string, VerifiedFlatVariantRecord> = {};
      if (verifiedOriginalRecord) {
        variantsMap.original = verifiedOriginalRecord;
      }

      for (const spec of variantSpecs) {
        if (jobAbort.signal.aborted) {
          throw jobAbort.signal.reason instanceof Error
            ? jobAbort.signal.reason
            : new Error('PROCESS_IMAGE_ABORTED');
        }

        const localVariantPath = path.join(attemptDir, `${spec.name}.webp`);
        const info = await sharp(originalPath, IMAGE_SHARP_OPTS)
          .rotate()
          .resize({ width: spec.width, withoutEnlargement: true })
          .webp({ quality: spec.quality })
          .toFile(localVariantPath);

        tracker.lastProgressAt = Date.now();

        const targetKey = `${ownerPrefix}/${asset.uuid}/f${fStr}/${spec.name}.webp`;
        const uploaded = await uploadLightMediaVariant({
          ctx,
          queue: this.queue,
          provider,
          localFilePath: localVariantPath,
          targetKey,
          contentType: 'image/webp',
          abortSignal: jobAbort.signal,
          uploadMaxDurationMs: this.config.uploadMaxDurationMs,
          tracker,
        });

        variantsMap[spec.name] = {
          status: 'VERIFIED',
          storage_key: targetKey,
          size_bytes: uploaded.digest.sizeBytes,
          sha256: uploaded.digest.sha256Hex,
          etag: uploaded.etag,
          content_type: 'image/webp',
          width: info.width,
          height: info.height,
          verified_at: new Date().toISOString(),
        };
      }

      // الخطوة 7: المعاملة النهائية المسيّجة (إعادة فحص الحذف + اعتماد variantsJson + DONE)
      await this.queue.runFencedMutation(ctx, async (tx, jobRow) => {
        const fresh = await tx.mediaAsset.findUnique({
          where: { id: asset.id },
          select: { isDeleted: true },
        });
        const now = new Date();
        if (!fresh || fresh.isDeleted) {
          const state = parseJobStepState(jobRow.step_state_json);
          const nextState = {
            ...state,
            generations_registry: this.queue.markGenerationForSweep(
              state.generations_registry,
              ctx.fencingToken,
            ),
          };
          await tx.mediaProcessingJob.update({
            where: { id: ctx.jobId },
            data: {
              status: 'CANCELED',
              finishedAt: now,
              lockedBy: null,
              leaseUntil: null,
              stepStateJson: JSON.stringify(nextState),
              lastError: 'ASSET_DELETED_DURING_PROCESSING',
            },
          });
          return;
        }

        await tx.mediaAsset.update({
          where: { id: asset.id },
          data: {
            isOriginalPlayable: mimePlayable,
            variantsStatus: 'VARIANTS_READY',
            processingStatus: ProcessingStatus.DONE,
            variantsJson: JSON.stringify(variantsMap),
            width: decodedWidth,
            height: decodedHeight,
            preferredVariant: 'medium',
            rowVersion: { increment: 1 },
          },
        });
        await tx.mediaUploadSession.updateMany({
          where: { mediaAssetId: asset.id },
          data: { processingStatus: ProcessingStatus.DONE },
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
            lastError: null,
          },
        });
      });

      this.logger.log(
        `تمت معالجة الصورة ${asset.uuid} (job=#${ctx.jobId}, playable=${String(mimePlayable)})`,
      );
    } catch (err: unknown) {
      await this.handleError({
        err,
        ctx,
        assetId: asset.id,
        externalAbortSignal,
        leaseLostDuringHeartbeat,
        verifiedOriginalRecord,
        orientedWidth,
        orientedHeight,
      });
    } finally {
      clearInterval(heartbeatTimer);
      if (externalAbortSignal) {
        externalAbortSignal.removeEventListener('abort', onExternalAbort);
      }
      await cleanupLightMediaAttemptDir(assetTmpDir, attemptDir);
    }
  }

  private async handleError(params: {
    err: unknown;
    ctx: JobLockContext;
    assetId: number;
    externalAbortSignal?: AbortSignal;
    leaseLostDuringHeartbeat: LeaseLostError | null;
    verifiedOriginalRecord: VerifiedFlatVariantRecord | null;
    orientedWidth: number | null;
    orientedHeight: number | null;
  }): Promise<void> {
    const {
      err,
      ctx,
      assetId,
      externalAbortSignal,
      leaseLostDuringHeartbeat,
      verifiedOriginalRecord,
      orientedWidth,
      orientedHeight,
    } = params;

    if (leaseLostDuringHeartbeat || err instanceof LeaseLostError) {
      this.logger.warn(
        (leaseLostDuringHeartbeat ?? (err as LeaseLostError)).message,
      );
      return;
    }

    if (externalAbortSignal?.aborted) {
      await this.queue.releaseOnGracefulShutdown(ctx).catch(() => undefined);
      return;
    }

    try {
      if (err instanceof DiskPressureError) {
        const snapshot = await this.queue.runFencedMutation(
          ctx,
          (_tx, jobRow) =>
            Promise.resolve(parseJobStepState(jobRow.step_state_json)),
        );
        const currentDeferrals = snapshot.disk_deferral_count ?? 0;
        if (currentDeferrals + 1 < MAX_DISK_DEFERRALS) {
          await this.queue.deferOnDiskPressure(ctx, err.message);
          return;
        }
      }

      const errorReason = err instanceof Error ? err.message : String(err);
      const forceTerminalFailure = isTerminalLightMediaError(err);

      const failRes = await this.queue.failOrRetryJob(ctx, errorReason, {
        forceTerminalFailure,
        onBeforeTerminalFailure: async (tx) => {
          // قاعدة الفشل المزدوجة (§2.2):
          // إذا نجح فك الأصل المتوافق أولاً ثم فشل المشتق فقط ← DONE مع { original: VERIFIED }
          // إذا فشل فك الأصل أو كان غير متوافق ← ERROR مع variantsJson = null
          if (verifiedOriginalRecord !== null) {
            await tx.mediaAsset.update({
              where: { id: assetId },
              data: {
                isOriginalPlayable: true,
                variantsStatus: 'FAILED',
                processingStatus: ProcessingStatus.DONE,
                variantsJson: JSON.stringify({
                  original: verifiedOriginalRecord,
                }),
                preferredVariant: 'original',
                width: orientedWidth,
                height: orientedHeight,
                rowVersion: { increment: 1 },
              },
            });
            await tx.mediaUploadSession.updateMany({
              where: { mediaAssetId: assetId },
              data: { processingStatus: ProcessingStatus.DONE },
            });
          } else {
            await tx.mediaAsset.update({
              where: { id: assetId },
              data: {
                isOriginalPlayable: false,
                variantsStatus: 'FAILED',
                processingStatus: ProcessingStatus.ERROR,
                variantsJson: null,
                rowVersion: { increment: 1 },
              },
            });
            await tx.mediaUploadSession.updateMany({
              where: { mediaAssetId: assetId },
              data: {
                processingStatus: ProcessingStatus.ERROR,
                lastError: errorReason.slice(0, 2000),
              },
            });
          }
        },
      });

      if (failRes.status === 'FAILED') {
        await this.queue
          .sweepOrphanGenerationKeys(
            (name: StorageProviderName) => this.storageRegistry.get(name),
            { jobId: ctx.jobId },
          )
          .catch(() => undefined);
      }
    } catch (innerErr: unknown) {
      if (innerErr instanceof LeaseLostError) {
        this.logger.warn(innerErr.message);
        return;
      }
      this.logger.error(
        `فشل معالجة خطأ مهمة الصورة #${ctx.jobId}: ${String(innerErr)}`,
      );
    }
  }

  private async readHeadBytes(
    filePath: string,
    maxBytes: number,
  ): Promise<Buffer> {
    const fh = await fsp.open(filePath, 'r');
    try {
      const buf = Buffer.alloc(maxBytes);
      const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
      return buf.subarray(0, bytesRead);
    } finally {
      await fh.close();
    }
  }
}
