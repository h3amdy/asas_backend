// src/shared/media/media-backfill.service.ts
// ═══════════════════════════════════════════════════════════════
// 📊 M2 §7.1 — خدمة Backfill المصنّفة والقابلة للتدقيق (Idempotent + Zero-Diff)
// المرجع: docs/Media/MEDIA-PROCESSING-ARCH-001.md (v1.8 §7.1)
// الشروط الحاكمة (chat384.md):
//   1. لا UPDATE أعمى، ولا تعيين تلقائي لـ is_original_playable = true.
//   2. لا يُنسخ original.webp أو 360p/480p.mp4 إلى original_storage_key أبداً.
//   3. للفيديو: لا تُمنح ORIGINAL_STORED بمجرد HeadObject؛ يتطلب --verify-video-sha256
//      وتطابق SHA-256 الفعلي، وإلا يظل LEGACY_UNVERIFIED.
//   4. يدعم --dry-run (افتراضياً)، وتجزئة بالمؤشر id > cursorId، وتزامن تفاؤلي rowVersion،
//      وإعادة التشغيل بعد التنفيذ تعطي updatedCount = 0 (Zero-Diff).
// ═══════════════════════════════════════════════════════════════

import { Injectable, Logger } from '@nestjs/common';
import { MediaKind, Prisma, ProcessingStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { isOriginalMimePlayable } from './direct-upload.service';
import { R2StorageProvider } from './r2-storage.provider';

const SHA256_RE = /^[a-f0-9]{64}$/i;
const DIRECTLY_PLAYABLE_RAW_IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.gif'];
const DIRECTLY_PLAYABLE_RAW_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
]);

export interface MediaBackfillOptions {
  dryRun?: boolean;
  verifyVideoSha256?: boolean;
  batchSize?: number;
  limit?: number;
}

export interface UnverifiedBackfillAsset {
  id: number;
  uuid: string;
  kind: MediaKind;
  reason: string;
  candidateSourceKey?: string | null;
}

export interface BackfillAnomaly {
  id: number;
  uuid: string;
  kind: MediaKind;
  reason: string;
}

export interface MediaBackfillReport {
  dryRun: boolean;
  verifyVideoSha256: boolean;
  scannedCount: number;
  wouldUpdateCount: number;
  updatedCount: number;
  unchangedCount: number;
  skippedCount: number;
  conflictCount: number;
  videoSourceHeadNotFoundCount: number;
  videoSha256VerifiedCount: number;
  countsByKindAndStatus: Record<string, number>;
  unverifiedAssets: UnverifiedBackfillAsset[];
  anomalies: BackfillAnomaly[];
}

interface ClassificationTarget {
  originalStatus: string;
  originalStorageKey: string | null;
  originalSha256: string | null;
  originalSizeBytes: bigint | null;
  originalContentType: string | null;
  isOriginalPlayable: boolean;
  variantsStatus: string;
}

type AssetRow = {
  id: number;
  uuid: string;
  kind: MediaKind;
  ownerType: string;
  storageProvider: string;
  storageKey: string;
  contentType: string;
  sizeBytes: bigint;
  sha256: string | null;
  variantsJson: string | null;
  processingStatus: ProcessingStatus;
  isDeleted: boolean;
  rowVersion: number;
  originalStorageKey: string | null;
  originalSha256: string | null;
  originalSizeBytes: bigint | null;
  originalContentType: string | null;
  originalStatus: string;
  isOriginalPlayable: boolean;
  variantsStatus: string;
};

@Injectable()
export class MediaBackfillService {
  private readonly logger = new Logger(MediaBackfillService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly r2: R2StorageProvider,
  ) {}

  async runBackfill(
    options: MediaBackfillOptions = {},
  ): Promise<MediaBackfillReport> {
    const dryRun = options.dryRun ?? true;
    const verifyVideoSha256 = options.verifyVideoSha256 ?? false;
    const batchSize = Math.max(1, Math.min(200, options.batchSize ?? 100));
    const maxLimit = options.limit;

    const report: MediaBackfillReport = {
      dryRun,
      verifyVideoSha256,
      scannedCount: 0,
      wouldUpdateCount: 0,
      updatedCount: 0,
      unchangedCount: 0,
      skippedCount: 0,
      conflictCount: 0,
      videoSourceHeadNotFoundCount: 0,
      videoSha256VerifiedCount: 0,
      countsByKindAndStatus: {},
      unverifiedAssets: [],
      anomalies: [],
    };

    let cursorId = 0;

    while (true) {
      const remaining =
        maxLimit !== undefined
          ? Math.max(0, maxLimit - report.scannedCount)
          : batchSize;
      if (remaining === 0) break;

      const rows = (await this.prisma.mediaAsset.findMany({
        where: { id: { gt: cursorId } },
        orderBy: { id: 'asc' },
        take: Math.min(batchSize, remaining),
        select: {
          id: true,
          uuid: true,
          kind: true,
          ownerType: true,
          storageProvider: true,
          storageKey: true,
          contentType: true,
          sizeBytes: true,
          sha256: true,
          variantsJson: true,
          processingStatus: true,
          isDeleted: true,
          rowVersion: true,
          originalStorageKey: true,
          originalSha256: true,
          originalSizeBytes: true,
          originalContentType: true,
          originalStatus: true,
          isOriginalPlayable: true,
          variantsStatus: true,
        },
      })) as AssetRow[];

      if (rows.length === 0) break;

      for (const asset of rows) {
        cursorId = asset.id;
        report.scannedCount++;

        const classification = await this.classifyAsset(asset, {
          verifyVideoSha256,
          report,
        });

        if (!classification) {
          report.skippedCount++;
          continue;
        }

        const bucketKey = `${asset.kind}:${classification.originalStatus}:${classification.variantsStatus}`;
        report.countsByKindAndStatus[bucketKey] =
          (report.countsByKindAndStatus[bucketKey] ?? 0) + 1;

        if (this.matchesCurrentRow(asset, classification)) {
          report.unchangedCount++;
          continue;
        }

        report.wouldUpdateCount++;

        if (!dryRun) {
          const updated = await this.prisma.mediaAsset.updateMany({
            where: {
              id: asset.id,
              rowVersion: asset.rowVersion,
            },
            data: {
              originalStatus: classification.originalStatus,
              originalStorageKey: classification.originalStorageKey,
              originalSha256: classification.originalSha256,
              originalSizeBytes: classification.originalSizeBytes,
              originalContentType: classification.originalContentType,
              isOriginalPlayable: classification.isOriginalPlayable,
              variantsStatus: classification.variantsStatus,
              rowVersion: { increment: 1 },
            },
          });

          if (updated.count === 1) {
            report.updatedCount++;
          } else {
            report.conflictCount++;
            report.anomalies.push({
              id: asset.id,
              uuid: asset.uuid,
              kind: asset.kind,
              reason: 'OPTIMISTIC_CONCURRENCY_ROW_VERSION_CONFLICT',
            });
          }
        }
      }

      if (rows.length < Math.min(batchSize, remaining)) break;
    }

    this.logger.log(
      `Backfill summary (dryRun=${dryRun}, verifyVideoSha256=${verifyVideoSha256}): scanned=${report.scannedCount}, wouldUpdate=${report.wouldUpdateCount}, updated=${report.updatedCount}, unchanged=${report.unchangedCount}`,
    );

    return report;
  }

  private async classifyAsset(
    asset: AssetRow,
    ctx: { verifyVideoSha256: boolean; report: MediaBackfillReport },
  ): Promise<ClassificationTarget | null> {
    // الحالات المحذوفة أو غير المنتهية لا تُزيَّف إلى ORIGINAL_STORED
    if (asset.isDeleted) {
      return null;
    }

    if (asset.processingStatus !== ProcessingStatus.DONE) {
      if (
        asset.processingStatus === ProcessingStatus.ERROR &&
        asset.originalStatus === 'UPLOADING'
      ) {
        return {
          originalStatus: 'ORIGINAL_FAILED',
          originalStorageKey: null,
          originalSha256: null,
          originalSizeBytes: null,
          originalContentType: null,
          isOriginalPlayable: false,
          variantsStatus:
            asset.variantsStatus === 'NONE' ? 'FAILED' : asset.variantsStatus,
        };
      }
      return null;
    }

    // أي نوع DONE على LOCAL أو بحجم غير صالح ← LEGACY_UNVERIFIED (بلا حذف وبدون true)
    if (
      asset.storageProvider !== 'R2' ||
      !asset.sizeBytes ||
      asset.sizeBytes <= BigInt(0)
    ) {
      const reason =
        asset.storageProvider !== 'R2'
          ? `LOCAL_OR_NON_R2_PROVIDER:${asset.storageProvider}`
          : 'INVALID_ASSET_SIZE_BYTES';
      ctx.report.unverifiedAssets.push({
        id: asset.id,
        uuid: asset.uuid,
        kind: asset.kind,
        reason,
      });
      return {
        originalStatus: 'LEGACY_UNVERIFIED',
        originalStorageKey: null,
        originalSha256: null,
        originalSizeBytes: null,
        originalContentType: null,
        isOriginalPlayable: false,
        variantsStatus: 'NONE',
      };
    }

    const parsed = this.tryParseVariantsJson(asset.variantsJson);
    if (!parsed) {
      ctx.report.anomalies.push({
        id: asset.id,
        uuid: asset.uuid,
        kind: asset.kind,
        reason: 'MISSING_OR_CORRUPT_VARIANTS_JSON',
      });
      ctx.report.unverifiedAssets.push({
        id: asset.id,
        uuid: asset.uuid,
        kind: asset.kind,
        reason: 'MISSING_OR_CORRUPT_VARIANTS_JSON',
      });
      return {
        originalStatus: 'LEGACY_UNVERIFIED',
        originalStorageKey: null,
        originalSha256: null,
        originalSizeBytes: null,
        originalContentType: null,
        isOriginalPlayable: false,
        variantsStatus: 'NONE',
      };
    }

    if (asset.kind === MediaKind.VIDEO) {
      return this.classifyVideoAsset(asset, parsed, ctx);
    }

    if (asset.kind === MediaKind.IMAGE) {
      return this.classifyImageAsset(asset, parsed, ctx.report);
    }

    if (asset.kind === MediaKind.AUDIO) {
      return this.classifyAudioAsset(asset, parsed, ctx.report);
    }

    if (asset.kind === MediaKind.DOCUMENT) {
      return this.classifyDocumentAsset(asset, parsed, ctx.report);
    }

    return null;
  }

  private classifyImageAsset(
    asset: AssetRow,
    parsed: Record<string, unknown>,
    report: MediaBackfillReport,
  ): ClassificationTarget {
    const orig = this.asRecord(parsed.original);
    const hasVerifiedFlat = ['original', 'medium', 'small', 'low', 'thumb'].some(
      (k) => this.asRecord(parsed[k])?.status === 'VERIFIED',
    );
    const nestedVars = this.asRecord(parsed.variants);
    const hasVerifiedNested = nestedVars
      ? Object.values(nestedVars).some(
          (v) => this.asRecord(v)?.status === 'VERIFIED',
        )
      : false;
    const hasOtherVariants = ['medium', 'small', 'low', 'thumb'].some(
      (k) => this.asRecord(parsed[k])?.status === 'VERIFIED',
    );

    const origKey =
      typeof orig?.storage_key === 'string' && orig.storage_key.length > 0
        ? orig.storage_key
        : null;
    const origSha = this.extractValidSha256(orig?.sha256, asset.sha256);
    const origSize =
      typeof orig?.size_bytes === 'number' && orig.size_bytes > 0
        ? orig.size_bytes
        : Number(asset.sizeBytes);
    const origCt = (
      (typeof orig?.content_type === 'string' ? orig.content_type : null) ??
      asset.contentType ??
      ''
    ).toLowerCase();

    const looksProcessedWebp =
      !origKey ||
      origKey.toLowerCase().endsWith('.webp') ||
      origCt === 'image/webp' ||
      asset.storageKey.toLowerCase().endsWith('.webp');

    const isRawNonWebpVerified =
      !looksProcessedWebp &&
      orig?.status === 'VERIFIED' &&
      origKey !== null &&
      origSha !== null &&
      origSize > 0 &&
      DIRECTLY_PLAYABLE_RAW_IMAGE_MIMES.has(origCt) &&
      DIRECTLY_PLAYABLE_RAW_IMAGE_EXTS.some((ext) =>
        origKey.toLowerCase().endsWith(ext),
      );

    if (isRawNonWebpVerified && origKey && origSha) {
      return {
        originalStatus: 'ORIGINAL_STORED',
        originalStorageKey: origKey,
        originalSha256: origSha,
        originalSizeBytes: BigInt(origSize),
        originalContentType: origCt,
        isOriginalPlayable: true,
        variantsStatus: hasOtherVariants ? 'VARIANTS_READY' : 'NOT_REQUIRED',
      };
    }

    if ((hasVerifiedFlat || hasVerifiedNested) && (origSha || origSize > 0)) {
      // original.webp أو صور معالجة بعد حذف الخام: ممنوع نسخها إلى original_storage_key (§7.1)
      return {
        originalStatus: 'LEGACY_PROCESSED_ONLY',
        originalStorageKey: null,
        originalSha256: null,
        originalSizeBytes: null,
        originalContentType: null,
        isOriginalPlayable: false,
        variantsStatus: 'VARIANTS_READY',
      };
    }

    report.unverifiedAssets.push({
      id: asset.id,
      uuid: asset.uuid,
      kind: asset.kind,
      reason: 'IMAGE_NO_VERIFIED_VARIANT_OR_SHA256',
    });
    return {
      originalStatus: 'LEGACY_UNVERIFIED',
      originalStorageKey: null,
      originalSha256: null,
      originalSizeBytes: null,
      originalContentType: null,
      isOriginalPlayable: false,
      variantsStatus: 'NONE',
    };
  }

  private classifyAudioAsset(
    asset: AssetRow,
    parsed: Record<string, unknown>,
    report: MediaBackfillReport,
  ): ClassificationTarget {
    const orig = this.asRecord(parsed.original);
    const low = this.asRecord(parsed.low);
    const hasLowVerified = low?.status === 'VERIFIED';

    const origKey =
      typeof orig?.storage_key === 'string' && orig.storage_key.length > 0
        ? orig.storage_key
        : null;
    const origSha = this.extractValidSha256(orig?.sha256, asset.sha256);
    const origSize =
      typeof orig?.size_bytes === 'number' && orig.size_bytes > 0
        ? orig.size_bytes
        : Number(asset.sizeBytes);
    const ct = (
      (typeof orig?.content_type === 'string' ? orig.content_type : null) ??
      asset.contentType ??
      ''
    ).toLowerCase();

    if (
      orig?.status === 'VERIFIED' &&
      origKey &&
      origSha &&
      origSize > 0
    ) {
      const playable =
        !origKey.toLowerCase().endsWith('.bin') &&
        isOriginalMimePlayable(ct, MediaKind.AUDIO);
      return {
        originalStatus: 'ORIGINAL_STORED',
        originalStorageKey: origKey,
        originalSha256: origSha,
        originalSizeBytes: BigInt(origSize),
        originalContentType: ct || null,
        isOriginalPlayable: playable,
        variantsStatus: hasLowVerified ? 'VARIANTS_READY' : 'NOT_REQUIRED',
      };
    }

    report.unverifiedAssets.push({
      id: asset.id,
      uuid: asset.uuid,
      kind: asset.kind,
      reason: 'AUDIO_MISSING_VERIFIED_ORIGINAL_OR_SHA256',
    });
    return {
      originalStatus: 'LEGACY_UNVERIFIED',
      originalStorageKey: null,
      originalSha256: null,
      originalSizeBytes: null,
      originalContentType: null,
      isOriginalPlayable: false,
      variantsStatus: hasLowVerified ? 'VARIANTS_READY' : 'NONE',
    };
  }

  private classifyDocumentAsset(
    asset: AssetRow,
    parsed: Record<string, unknown>,
    report: MediaBackfillReport,
  ): ClassificationTarget {
    const orig = this.asRecord(parsed.original);
    const origKey =
      typeof orig?.storage_key === 'string' && orig.storage_key.length > 0
        ? orig.storage_key
        : null;
    const origSha = this.extractValidSha256(orig?.sha256, asset.sha256);
    const origSize =
      typeof orig?.size_bytes === 'number' && orig.size_bytes > 0
        ? orig.size_bytes
        : Number(asset.sizeBytes);
    const ct = (
      (typeof orig?.content_type === 'string' ? orig.content_type : null) ??
      asset.contentType ??
      ''
    ).toLowerCase();

    if (
      asset.ownerType === 'PLATFORM' &&
      ct === 'application/pdf' &&
      orig?.status === 'VERIFIED' &&
      origKey &&
      origSha &&
      origSize > 0
    ) {
      return {
        originalStatus: 'ORIGINAL_STORED',
        originalStorageKey: origKey,
        originalSha256: origSha,
        originalSizeBytes: BigInt(origSize),
        originalContentType: 'application/pdf',
        isOriginalPlayable: true,
        variantsStatus: 'NOT_REQUIRED',
      };
    }

    report.unverifiedAssets.push({
      id: asset.id,
      uuid: asset.uuid,
      kind: asset.kind,
      reason: 'DOCUMENT_UNVERIFIED_OR_NON_PLATFORM_PDF',
    });
    return {
      originalStatus: 'LEGACY_UNVERIFIED',
      originalStorageKey: null,
      originalSha256: null,
      originalSizeBytes: null,
      originalContentType: null,
      isOriginalPlayable: false,
      variantsStatus: 'NONE',
    };
  }

  private async classifyVideoAsset(
    asset: AssetRow,
    parsed: Record<string, unknown>,
    ctx: { verifyVideoSha256: boolean; report: MediaBackfillReport },
  ): Promise<ClassificationTarget | null> {
    const nestedVars = this.asRecord(parsed.variants);
    const hasVerifiedVariants = nestedVars
      ? Object.values(nestedVars).some(
          (v) => this.asRecord(v)?.status === 'VERIFIED',
        )
      : false;
    const variantsStatus = hasVerifiedVariants ? 'VARIANTS_READY' : 'NONE';

    const source = this.asRecord(parsed.source);
    const sourceKey =
      typeof source?.storage_key === 'string' && source.storage_key.length > 0
        ? source.storage_key
        : null;

    // ممنوع نسخ asset.storageKey (360p/480p.mp4) إلى original_storage_key!
    if (!sourceKey) {
      return {
        originalStatus: 'LEGACY_PROCESSED_ONLY',
        originalStorageKey: null,
        originalSha256: null,
        originalSizeBytes: null,
        originalContentType: null,
        isOriginalPlayable: false,
        variantsStatus,
      };
    }

    const sourceSha = this.extractValidSha256(source?.sha256, null);

    // إذا كان قد ثُبّت سابقاً بـ ORIGINAL_STORED + originalSha256 مطابق لـ source.sha256: نحافظ عليه Zero-Diff
    if (
      asset.originalStatus === 'ORIGINAL_STORED' &&
      asset.originalStorageKey === sourceKey &&
      sourceSha &&
      asset.originalSha256?.toLowerCase() === sourceSha
    ) {
      return {
        originalStatus: 'ORIGINAL_STORED',
        originalStorageKey: sourceKey,
        originalSha256: sourceSha,
        originalSizeBytes: asset.originalSizeBytes,
        originalContentType: asset.originalContentType,
        isOriginalPlayable: false,
        variantsStatus,
      };
    }

    const head = await this.r2.headObjectDetailed(sourceKey);
    if (head.kind === 'NOT_FOUND') {
      ctx.report.videoSourceHeadNotFoundCount++;
      return {
        originalStatus: 'LEGACY_PROCESSED_ONLY',
        originalStorageKey: null,
        originalSha256: null,
        originalSizeBytes: null,
        originalContentType: null,
        isOriginalPlayable: false,
        variantsStatus,
      };
    }

    if (head.kind !== 'FOUND') {
      ctx.report.anomalies.push({
        id: asset.id,
        uuid: asset.uuid,
        kind: asset.kind,
        reason: `VIDEO_SOURCE_HEAD_${head.kind}`,
      });
      return null;
    }

    if (!sourceSha || !ctx.verifyVideoSha256) {
      ctx.report.unverifiedAssets.push({
        id: asset.id,
        uuid: asset.uuid,
        kind: asset.kind,
        reason: !sourceSha
          ? 'VIDEO_SOURCE_SHA256_MISSING'
          : 'VIDEO_SHA256_NOT_VERIFIED_YET',
        candidateSourceKey: sourceKey,
      });
      return {
        originalStatus: 'LEGACY_UNVERIFIED',
        originalStorageKey: null,
        originalSha256: null,
        originalSizeBytes: null,
        originalContentType: null,
        isOriginalPlayable: false,
        variantsStatus,
      };
    }

    // --verify-video-sha256: التحقق الفعلي من بايتات المصدر بالبث
    const streamed = await this.r2.streamComputeSha256(sourceKey);
    const expectedSize =
      typeof source?.size_bytes === 'number' && source.size_bytes > 0
        ? source.size_bytes
        : head.info.sizeBytes;

    if (
      streamed.sha256Hex !== sourceSha ||
      (expectedSize > 0 && streamed.bytes !== expectedSize)
    ) {
      ctx.report.anomalies.push({
        id: asset.id,
        uuid: asset.uuid,
        kind: asset.kind,
        reason: `VIDEO_SOURCE_SHA256_MISMATCH (expected=${sourceSha}, actual=${streamed.sha256Hex})`,
      });
      return {
        originalStatus: 'ORIGINAL_FAILED',
        originalStorageKey: null,
        originalSha256: null,
        originalSizeBytes: null,
        originalContentType: null,
        isOriginalPlayable: false,
        variantsStatus,
      };
    }

    ctx.report.videoSha256VerifiedCount++;
    return {
      originalStatus: 'ORIGINAL_STORED',
      originalStorageKey: sourceKey,
      originalSha256: streamed.sha256Hex,
      originalSizeBytes: BigInt(streamed.bytes),
      originalContentType:
        typeof source?.content_type === 'string' ? source.content_type : null,
      // §7.1: لم يُفحص H.264/AAC/faststart للمصدر بعد ← تبقى false
      isOriginalPlayable: false,
      variantsStatus,
    };
  }

  private matchesCurrentRow(
    asset: AssetRow,
    target: ClassificationTarget,
  ): boolean {
    return (
      asset.originalStatus === target.originalStatus &&
      (asset.originalStorageKey ?? null) === target.originalStorageKey &&
      (asset.originalSha256 ?? null) === target.originalSha256 &&
      (asset.originalSizeBytes ?? null) === target.originalSizeBytes &&
      (asset.originalContentType ?? null) === target.originalContentType &&
      asset.isOriginalPlayable === target.isOriginalPlayable &&
      asset.variantsStatus === target.variantsStatus
    );
  }

  private tryParseVariantsJson(
    raw: string | null,
  ): Record<string, unknown> | null {
    if (!raw || raw.trim() === '') return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return null;
      }
      return parsed as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  private asRecord(val: unknown): Record<string, unknown> | null {
    if (!val || typeof val !== 'object' || Array.isArray(val)) return null;
    return val as Record<string, unknown>;
  }

  private extractValidSha256(
    primary: unknown,
    fallback: string | null,
  ): string | null {
    if (typeof primary === 'string' && SHA256_RE.test(primary.trim())) {
      return primary.trim().toLowerCase();
    }
    if (typeof fallback === 'string' && SHA256_RE.test(fallback.trim())) {
      return fallback.trim().toLowerCase();
    }
    return null;
  }
}

