// src/shared/media/media-from-url-import.service.ts
// ═══════════════════════════════════════════════════════════════
// 🌐 M3-AB-4 (M3-B) — خدمة استيراد الوسائط الموحدة من رابط خارجي عبر الطابور
// مرجع: docs/Media/M3-IMAGE-AUDIO-FROM-URL-DESIGN.md (v1.3 §6.1–§6.3, §10.2)
// ═══════════════════════════════════════════════════════════════

import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { MediaKind, ProcessingStatus } from '@prisma/client';
import { randomUUID } from 'crypto';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { PrismaService } from '../../prisma/prisma.service';
import { computeFileDigest } from './file-digest.util';
import {
  isOriginalMimePlayable,
  isSniffCompatibleWithKind,
  isUnsupportedImageMime,
  normalizeSniffForKind,
  sniffFileMediaType,
} from './media-magic-bytes';
import { MediaProcessingService } from './media-processing.service';
import { R2StorageProvider } from './r2-storage.provider';
import {
  SafeFetchError,
  SafeFetchOptions,
  safeFetchToFile,
} from './safe-url-fetcher';
import { StorageService } from './storage.service';
import { VideoMediaConfig } from './video-media.config';
import { buildLightMediaJobSpec } from './worker/light-media.util';

export type FromUrlKind = 'IMAGE' | 'AUDIO';

export interface FromUrlImportParams {
  url: string;
  kind: FromUrlKind;
  ownerType: 'SCHOOL' | 'PLATFORM';
  schoolId: number | null;
  scopePrefix: string;
  actorId: number;
  fetchOptionsOverride?: Partial<SafeFetchOptions>;
}

@Injectable()
export class MediaFromUrlImportService {
  private readonly logger = new Logger(MediaFromUrlImportService.name);
  private readonly MAX_FILE_SIZE = 20 * 1024 * 1024; // 20 MiB
  private readonly DOWNLOAD_TIMEOUT_MS = 60_000;
  private readonly MAX_REDIRECTS = 3;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly processing: MediaProcessingService,
    private readonly config: VideoMediaConfig,
    private readonly r2Storage: R2StorageProvider,
  ) {}

  async importFromUrl(
    params: FromUrlImportParams,
  ): Promise<{ media_asset_uuid: string; processing_status: string }> {
    const { url, kind, ownerType, schoolId, scopePrefix, actorId } = params;
    const prefix = ownerType === 'SCHOOL' ? 'school-url-import' : 'url-import';
    const tempPath = this.storage.getTempPath(
      `${prefix}-${Date.now()}-${randomUUID().slice(0, 8)}`,
    );

    try {
      // 1. التنزيل الآمن خارج أي معاملة (SSRF + DNS Rebinding + Streaming Bound)
      try {
        await safeFetchToFile(url, tempPath, {
          maxBytes: this.MAX_FILE_SIZE,
          timeoutMs: this.DOWNLOAD_TIMEOUT_MS,
          maxRedirects: this.MAX_REDIRECTS,
          ...params.fetchOptionsOverride,
        });
      } catch (err) {
        if (err instanceof SafeFetchError) {
          // لا نسجّل الرابط كاملاً (قد يحوي توقيعات)؛ المضيف ورمز الخطأ فقط
          this.logger.warn(
            `from-url rejected: code=${err.code} host=${this.safeHost(url)} owner=${ownerType} scope=${scopePrefix} actor=${actorId}`,
          );
          throw new BadRequestException({
            error: `FROM_URL_${err.code}`,
            message: `فشل تنزيل الملف من الرابط: ${err.message}`,
          });
        }
        throw err;
      }

      // 2. فحص Magic Bytes الفعلي + بوابة HEIC + حارس التراجع
      const sniff = await sniffFileMediaType(tempPath);
      if (sniff && isUnsupportedImageMime(sniff.contentType)) {
        this.logger.warn(
          `from-url unsupported HEIC: detected=${sniff.contentType} host=${this.safeHost(url)} scope=${scopePrefix}`,
        );
        throw new UnprocessableEntityException({
          error: 'UNSUPPORTED_IMAGE_FORMAT',
          detected: sniff.contentType,
          message:
            'صيغة HEIC/HEIF غير مدعومة حالياً؛ يرجى تحويل الصورة إلى JPEG أو PNG أو WebP',
        });
      }

      if (!sniff || !isSniffCompatibleWithKind(sniff, kind)) {
        this.logger.warn(
          `from-url content mismatch: kind=${kind} detected=${sniff?.contentType ?? 'unknown'} host=${this.safeHost(url)} scope=${scopePrefix}`,
        );
        throw new BadRequestException({
          error: 'FROM_URL_CONTENT_MISMATCH',
          message:
            kind === 'IMAGE'
              ? 'الرابط لا يشير إلى صورة صالحة (JPEG/PNG/WebP/GIF/TIFF/AVIF)'
              : 'الرابط لا يشير إلى ملف صوتي صالح (MP3/M4A/AAC/OGG/WAV/FLAC/AMR)',
        });
      }

      const { contentType, ext } = normalizeSniffForKind(sniff, kind);
      const queueEnabled = this.config.isQueuedProcessingEnabled(kind);

      if (
        !queueEnabled &&
        kind === 'AUDIO' &&
        !isOriginalMimePlayable(contentType, MediaKind.AUDIO)
      ) {
        throw new UnprocessableEntityException({
          error: 'UNSUPPORTED_MEDIA_FORMAT_QUEUE_DISABLED',
          detected: contentType,
          message:
            'صيغة الصوت غير مدعومة حالياً عند تعطيل طابور المعالجة؛ يرجى استخدام MP3 أو AAC أو M4A أو WAV',
        });
      }

      // 3. حساب SHA-256 بالتدفق + تثبيت المفتاح القانوني للأصل الخام
      const digest = await computeFileDigest(tempPath);
      const assetUuid = randomUUID();
      const originalKey = this.storage.buildStorageKey(
        scopePrefix,
        assetUuid,
        'original',
        ext,
      );

      // المسار أ: الطابور مفعّل → حفظ الخام في targetProvider ثم معاملة PG ذرية + تعويض الأيتام
      if (queueEnabled) {
        const targetProvider = this.config.resolveTargetProvider(
          kind,
          ownerType,
        );
        let uploadedEtag: string | null = null;

        if (targetProvider === 'R2') {
          try {
            const uploadRes = await this.r2Storage.uploadFromFile(
              tempPath,
              originalKey,
              { contentType, digest },
            );
            uploadedEtag = uploadRes.etag ?? null;
          } catch (r2Error: unknown) {
            const msg =
              r2Error instanceof Error ? r2Error.message : String(r2Error);
            this.logger.error(
              `from-url R2 upload failed for ${assetUuid} (no silent LOCAL fallback): ${msg}`,
            );
            throw new ServiceUnavailableException({
              error: 'STORAGE_PROVIDER_UNAVAILABLE',
              message:
                'تعذّر حفظ الملف في مزود التخزين حالياً؛ يرجى إعادة المحاولة لاحقاً',
            });
          }
        } else {
          const finalPath = this.storage.resolvePath(originalKey);
          await fsp.mkdir(path.dirname(finalPath), { recursive: true });
          await fsp.copyFile(tempPath, finalPath);
        }

        try {
          await this.prisma.$transaction(async (tx) => {
            const createdAsset = await tx.mediaAsset.create({
              data: {
                uuid: assetUuid,
                ownerType,
                schoolId,
                kind: kind as MediaKind,
                contentType,
                sizeBytes: BigInt(digest.sizeBytes),
                sha256: digest.sha256Hex,
                etag: uploadedEtag,
                storageProvider: targetProvider,
                storageKey: originalKey,
                originalStorageKey: originalKey,
                originalSha256: digest.sha256Hex,
                originalSizeBytes: BigInt(digest.sizeBytes),
                originalContentType: contentType,
                originalStatus: 'ORIGINAL_STORED',
                isOriginalPlayable: false,
                variantsStatus: 'QUEUED',
                processingStatus: ProcessingStatus.PROCESSING,
                variantsJson: null,
              },
              select: {
                id: true,
                uuid: true,
                processingProfileVersion: true,
              },
            });

            const spec = buildLightMediaJobSpec({
              kind: kind as MediaKind,
              assetId: createdAsset.id,
              assetUuid: createdAsset.uuid,
              ownerPrefix: scopePrefix,
              sourceProvider: targetProvider,
              originalStorageKey: originalKey,
              originalContentType: contentType,
              originalSha256: digest.sha256Hex,
              originalSizeBytes: digest.sizeBytes,
              profileVersion: createdAsset.processingProfileVersion,
            });

            await tx.mediaProcessingJob.upsert({
              where: { idempotencyKey: spec.idempotencyKey },
              create: {
                mediaAssetId: createdAsset.id,
                jobType: spec.jobType,
                status: 'PENDING',
                priority: spec.priority,
                workerType: spec.workerType,
                profileVersion: spec.profileVersion,
                idempotencyKey: spec.idempotencyKey,
                payloadJson: spec.payloadJson,
              },
              update: {},
            });
          });
        } catch (dbErr) {
          if (targetProvider === 'R2') {
            let cleaned = false;
            try {
              await this.r2Storage.deleteObject(originalKey);
              const h = await this.r2Storage.headObject(originalKey);
              cleaned = h.kind === 'NOT_FOUND';
            } catch {
              cleaned = false;
            }
            if (!cleaned) {
              await this.prisma.mediaR2OrphanCleanup
                .create({
                  data: {
                    storageKey: originalKey,
                    reason: 'FROM_URL_TX_FAILED_AFTER_R2_UPLOAD',
                    status: 'PENDING',
                  },
                })
                .catch(() => undefined);
            }
          } else {
            await this.storage.deleteFile(originalKey).catch(() => undefined);
          }
          throw dbErr;
        }

        this.logger.log(
          `✅ Imported from URL (queued ${targetProvider}): host=${this.safeHost(url)} → ${assetUuid} (${(digest.sizeBytes / 1024).toFixed(0)}KB, ${contentType}, scope=${scopePrefix})`,
        );

        return {
          media_asset_uuid: assetUuid,
          processing_status: 'PROCESSING',
        };
      }

      // المسار ب: وضع التراجع (MEDIA_QUEUE_KINDS="" — حفظ الخام محلياً وتشغيل المسار الاحتياطي المحصّن)
      const finalPath = this.storage.resolvePath(originalKey);
      await fsp.mkdir(path.dirname(finalPath), { recursive: true });
      await fsp.copyFile(tempPath, finalPath);

      let asset: { id: number; uuid: string };
      try {
        asset = await this.prisma.mediaAsset.create({
          data: {
            uuid: assetUuid,
            ownerType,
            schoolId,
            kind: kind as MediaKind,
            contentType,
            sizeBytes: BigInt(digest.sizeBytes),
            sha256: digest.sha256Hex,
            storageProvider: 'LOCAL',
            storageKey: originalKey,
            originalStorageKey: originalKey,
            originalSha256: digest.sha256Hex,
            originalSizeBytes: BigInt(digest.sizeBytes),
            originalContentType: contentType,
            originalStatus: 'ORIGINAL_STORED',
            isOriginalPlayable: false,
            variantsStatus: 'PROCESSING',
            processingStatus: ProcessingStatus.PROCESSING,
            variantsJson: null,
          },
          select: { id: true, uuid: true },
        });
      } catch (dbErr) {
        await this.storage.deleteFile(originalKey).catch(() => undefined);
        throw dbErr;
      }

      this.processing
        .processAsset(
          asset.id,
          scopePrefix,
          asset.uuid,
          originalKey,
          kind as MediaKind,
          contentType,
        )
        .catch((err) => {
          this.logger.error(
            `Background fallback processing failed for ${asset.uuid}:`,
            err,
          );
        });

      this.logger.log(
        `✅ Imported from URL (fallback): host=${this.safeHost(url)} → ${asset.uuid} (${(digest.sizeBytes / 1024).toFixed(0)}KB, ${contentType}, scope=${scopePrefix})`,
      );

      return {
        media_asset_uuid: asset.uuid,
        processing_status: 'PROCESSING',
      };
    } finally {
      await fsp.rm(tempPath, { force: true }).catch(() => undefined);
    }
  }

  private safeHost(url: string): string {
    try {
      return new URL(url).host;
    } catch {
      return 'invalid';
    }
  }
}
