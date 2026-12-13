// src/platform/media/platform-media-adopt.service.ts
// ═══════════════════════════════════════════════════════════════
// 🔄 PLATFORM-LESSON-IMPORT-MEDIA-MIGRATION (P1 & P2)
// ترحيل ملكية مراجع الوسائط من نطاق المدرسة إلى نطاق المنصة بنمط Saga/Compensation
// ═══════════════════════════════════════════════════════════════

import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import {
  MediaAsset,
  MediaKind,
  Prisma,
  ProcessingStatus,
} from '@prisma/client';
import { randomUUID } from 'crypto';
import * as path from 'path';
import { PrismaService } from '../../prisma/prisma.service';
import { assertValidObjectKey, computeFileDigest, hashReadable } from '../../shared/media/file-digest.util';
import {
  ObjectStorageProvider,
  StorageProviderName,
} from '../../shared/media/object-storage.interface';
import { ObjectStorageRegistry } from '../../shared/media/object-storage.registry';
import { extractAdoptedStorageKeys } from '../../shared/media/queue/media-job-queue.service';
import { StorageService } from '../../shared/media/storage.service';
import {
  parseVariantsManifest,
  VideoVariantsManifest,
} from '../../shared/media/worker/video-transcode.processor';
import { VideoQualityTier } from '../../shared/media/video-media.config';
import { AdoptFromSchoolDto } from './dto/adopt-from-school.dto';

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const FLAT_VARIANT_NAMES = ['original', 'medium', 'small', 'thumb', 'low'] as const;
const PLATFORM_ALLOWED_KEY_RE =
  /^(platform\/|media\/platform\/|video-sources\/(ready|hold)\/platform\/)/;
const NON_TERMINAL_VARIANTS_STATUSES = new Set([
  'PENDING',
  'QUEUED',
  'PROCESSING',
  'PARTIAL_READY',
  'FAILED',
]);

export interface AdoptedAssetItemResult {
  sourceUuid: string;
  targetUuid: string;
  kind: MediaKind;
  status: 'ADOPTED' | 'REUSED' | 'ALREADY_PLATFORM';
}

export interface AdoptFromSchoolResult {
  operationUuid: string | null;
  mapping: Record<string, string>;
  summary: {
    adopted: number;
    reused: number;
    alreadyPlatform: number;
  };
  items: AdoptedAssetItemResult[];
}

export interface AdoptionPreflightFailure {
  uuid: string;
  code: string;
  message: string;
}

interface NormalizedAdoptRequestItem {
  uuid: string;
  expectedKind?: MediaKind;
}

interface PlannedCopyEntry {
  sourceKey: string;
  destKey: string;
  expectedSizeBytes?: number;
  expectedSha256?: string;
  sourceEtag?: string | null;
  headSizeBytes: number;
}

interface VerifiedCopyResult {
  sourceKey: string;
  destKey: string;
  sizeBytes: number;
  sha256Hex: string;
  etag: string;
}

interface FlatVariantMeta {
  variantName: string;
  sourceKey: string;
  contentType: string;
  width?: number;
  height?: number;
}

interface VideoPlanMeta {
  manifest: VideoVariantsManifest;
  variantSourceKeys: Record<string, string>;
  thumbSourceKey?: string;
  sourceRecordKey?: string;
}

interface AssetCopyPlan {
  source: MediaAsset;
  provider: ObjectStorageProvider;
  providerName: StorageProviderName;
  newUuid: string;
  copyEntries: PlannedCopyEntry[];
  sourceKeysSet: Set<string>;
  flatVariants: FlatVariantMeta[];
  videoMeta?: VideoPlanMeta;
  primarySourceKey?: string;
  originalSourceKey?: string;
}

export type TrackedKeyState = 'PLANNED' | 'COPIED';

export interface ReconcilePendingOperationResult {
  operationUuid: string;
  status: 'COMPENSATED' | 'COMPENSATION_FAILED' | 'SKIPPED';
  deletedKeys: string[];
  unresolvedKeys: string[];
  deletedAssetCount: number;
}

interface CopiedKeyRecord {
  provider: StorageProviderName;
  key: string;
  state: TrackedKeyState;
}

function getExtensionFromKeyOrMime(
  storageKey: string | null | undefined,
  contentType: string | null | undefined,
  fallback = 'bin',
): string {
  if (storageKey) {
    const ext = path.posix.extname(storageKey).replace(/^\./, '').toLowerCase();
    if (ext && /^[a-z0-9]{1,10}$/.test(ext)) {
      return ext;
    }
  }
  const ct = (contentType ?? '').toLowerCase().split(';')[0].trim();
  const mimeMap: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'audio/mpeg': 'mp3',
    'audio/aac': 'aac',
    'audio/ogg': 'ogg',
    'audio/opus': 'opus',
    'audio/wav': 'wav',
    'audio/mp4': 'm4a',
    'video/mp4': 'mp4',
    'video/quicktime': 'mov',
    'application/pdf': 'pdf',
  };
  return mimeMap[ct] ?? fallback;
}

function isPositiveFiniteNumber(val: unknown): val is number {
  return typeof val === 'number' && Number.isFinite(val) && val > 0;
}

@Injectable()
export class PlatformMediaAdoptService {
  private readonly logger = new Logger(PlatformMediaAdoptService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storageRegistry: ObjectStorageRegistry,
    private readonly storage: StorageService,
  ) {}

  /**
   * ترحيل مجموعة أصول وسائط من ملكية المدرسة إلى ملكية المنصة بنمط All-or-Nothing + Saga/Compensation.
   */
  async adoptFromSchool(
    dto: AdoptFromSchoolDto,
    actorPlatformUserId: number,
  ): Promise<AdoptFromSchoolResult> {
    const requested = this.normalizeAndDeduplicateRequests(dto);

    const { preResolvedItems, copyPlans } = await this.preflightValidateAndPlan(
      requested,
    );

    // إذا كانت كل الأصول موجودة مسبقاً في المنصة أو مُعاد استخدامها، لا حاجة لأي عملية نسخ أو Saga
    if (copyPlans.length === 0) {
      return this.buildResult(null, preResolvedItems);
    }

    // 2. Write-Ahead: إنشاء سجل العملية بحالة PENDING مع كافة المفاتيح المتوقعة بحالة PLANNED قبل أي copyObject
    const copiedObjects: CopiedKeyRecord[] = [];
    for (const plan of copyPlans) {
      for (const entry of plan.copyEntries) {
        copiedObjects.push({
          provider: plan.providerName,
          key: entry.destKey,
          state: 'PLANNED',
        });
      }
    }

    const operation = await this.prisma.mediaAdoptionOperation.create({
      data: {
        actorPlatformUserId,
        status: 'PENDING',
        requestedUuidsJson: requested.map((r) => ({
          uuid: r.uuid,
          ...(r.expectedKind ? { expectedKind: r.expectedKind } : {}),
        })) as Prisma.InputJsonValue,
        copiedKeysJson: copiedObjects.map((c) => ({
          ...c,
        })) as unknown as Prisma.InputJsonValue,
        createdAssetIdsJson: [] as Prisma.InputJsonValue,
      },
    });

    const createdAssetIds: number[] = [];
    const adoptedItems: AdoptedAssetItemResult[] = [...preResolvedItems];

    try {
      for (const plan of copyPlans) {
        const outcome = await this.executeSingleAssetAdoption(
          operation.id,
          plan,
          copiedObjects,
          createdAssetIds,
        );
        adoptedItems.push(outcome);
      }

      const finalResult = this.buildResult(operation.uuid, adoptedItems);

      // 6. تحديث العملية إلى COMPLETED
      await this.prisma.mediaAdoptionOperation.update({
        where: { id: operation.id },
        data: {
          status: 'COMPLETED',
          mappingJson: finalResult.mapping as Prisma.InputJsonValue,
          createdAssetIdsJson: [...createdAssetIds] as Prisma.InputJsonValue,
          copiedKeysJson: copiedObjects.map((c) => ({
            ...c,
          })) as unknown as Prisma.InputJsonValue,
          finishedAt: new Date(),
        },
      });

      this.logger.log(
        `✅ [MediaAdopt] op=${operation.uuid} completed: adopted=${finalResult.summary.adopted}, reused=${finalResult.summary.reused}, alreadyPlatform=${finalResult.summary.alreadyPlatform}`,
      );

      return finalResult;
    } catch (err: unknown) {
      const errorMessage =
        err instanceof Error ? err.message : String(err);
      await this.compensateOperation(
        operation.id,
        operation.uuid,
        createdAssetIds,
        copiedObjects,
        errorMessage,
      );

      if (err instanceof BadRequestException) {
        throw err;
      }
      throw new InternalServerErrorException({
        error: 'MEDIA_ADOPTION_FAILED',
        operationUuid: operation.uuid,
        message: 'فشل ترحيل الوسائط إلى المنصة وتم التراجع عن التغييرات الجزئية',
      });
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // 1) تطبيع وإزالة التكرارات من المدخلات
  // ═══════════════════════════════════════════════════════════════

  private normalizeAndDeduplicateRequests(
    dto: AdoptFromSchoolDto,
  ): NormalizedAdoptRequestItem[] {
    const byUuid = new Map<string, NormalizedAdoptRequestItem>();

    for (const item of dto.assets) {
      const uuid = item.uuid.trim().toLowerCase();
      const existing = byUuid.get(uuid);
      if (!existing) {
        byUuid.set(uuid, { uuid, expectedKind: item.expectedKind });
        continue;
      }
      if (
        item.expectedKind &&
        existing.expectedKind &&
        item.expectedKind !== existing.expectedKind
      ) {
        throw new BadRequestException({
          error: 'CONFLICTING_EXPECTED_KIND',
          uuid,
          message: `الوسيط ${uuid} مكرر في الطلب بنوعين متعارضين (${existing.expectedKind} و ${item.expectedKind})`,
        });
      }
      if (!existing.expectedKind && item.expectedKind) {
        existing.expectedKind = item.expectedKind;
      }
    }

    return Array.from(byUuid.values());
  }

  // ═══════════════════════════════════════════════════════════════
  // 2) مرحلة التحقق المسبق الكامل وبناء خطط النسخ (صفر كتابة)
  // ═══════════════════════════════════════════════════════════════

  private async preflightValidateAndPlan(
    requested: NormalizedAdoptRequestItem[],
  ): Promise<{
    preResolvedItems: AdoptedAssetItemResult[];
    copyPlans: AssetCopyPlan[];
  }> {
    const preResolvedItems: AdoptedAssetItemResult[] = [];
    const copyPlans: AssetCopyPlan[] = [];
    const failures: AdoptionPreflightFailure[] = [];

    for (const req of requested) {
      // (أ) هل هو أصل منصة أصلاً؟
      const existingPlatform = await this.prisma.mediaAsset.findFirst({
        where: {
          uuid: req.uuid,
          ownerType: 'PLATFORM',
          schoolId: null,
          isDeleted: false,
        },
      });
      if (existingPlatform) {
        const failure = this.validateCommonAssetConstraints(
          req.uuid,
          existingPlatform,
          req.expectedKind,
        );
        if (failure) {
          failures.push(failure);
          continue;
        }
        const readinessFailure = await this.validateAssetReadiness(
          req.uuid,
          existingPlatform,
        );
        if (readinessFailure) {
          failures.push(readinessFailure);
          continue;
        }
        preResolvedItems.push({
          sourceUuid: req.uuid,
          targetUuid: existingPlatform.uuid,
          kind: existingPlatform.kind,
          status: 'ALREADY_PLATFORM',
        });
        continue;
      }

      // (ب) هل تم ترحيله مسبقاً للمنصة؟ (Idempotency عبر sourceAssetUuid المستقل)
      const previouslyAdopted = await this.prisma.mediaAsset.findFirst({
        where: {
          sourceAssetUuid: req.uuid,
          ownerType: 'PLATFORM',
          schoolId: null,
          isDeleted: false,
        },
      });
      if (previouslyAdopted) {
        const failure = this.validateCommonAssetConstraints(
          req.uuid,
          previouslyAdopted,
          req.expectedKind,
        );
        if (failure) {
          failures.push(failure);
          continue;
        }
        const readinessFailure = await this.validateAssetReadiness(
          req.uuid,
          previouslyAdopted,
        );
        if (readinessFailure) {
          failures.push(readinessFailure);
          continue;
        }
        preResolvedItems.push({
          sourceUuid: req.uuid,
          targetUuid: previouslyAdopted.uuid,
          kind: previouslyAdopted.kind,
          status: 'REUSED',
        });
        continue;
      }

      // (ج) البحث عن الأصل المدرسي
      const schoolAsset = await this.prisma.mediaAsset.findFirst({
        where: {
          uuid: req.uuid,
          ownerType: 'SCHOOL',
          isDeleted: false,
        },
      });
      if (!schoolAsset) {
        failures.push({
          uuid: req.uuid,
          code: 'ASSET_NOT_FOUND',
          message: `الوسيط ${req.uuid} غير موجود أو محذوف`,
        });
        continue;
      }

      const commonFailure = this.validateCommonAssetConstraints(
        req.uuid,
        schoolAsset,
        req.expectedKind,
      );
      if (commonFailure) {
        failures.push(commonFailure);
        continue;
      }

      // SEC-PRF-01: منع تسريب الصور الشخصية أو شعارات المدارس
      const [avatarCount, logoCount] = await Promise.all([
        this.prisma.user.count({
          where: { avatarMediaAssetId: schoolAsset.id },
        }),
        this.prisma.school.count({
          where: { logoMediaAssetId: schoolAsset.id },
        }),
      ]);
      if (avatarCount > 0 || logoCount > 0) {
        failures.push({
          uuid: req.uuid,
          code: 'NON_EDUCATIONAL_ASSET_FORBIDDEN',
          message: `الوسيط ${req.uuid} مرتبط بصورة شخصية أو شعار مدرسة ولا يمكن ترحيله للمحتوى العام`,
        });
        continue;
      }

      const readinessFailure = await this.validateAssetReadiness(
        req.uuid,
        schoolAsset,
      );
      if (readinessFailure) {
        failures.push(readinessFailure);
        continue;
      }

      const planResult = await this.buildAssetCopyPlan(schoolAsset);
      if ('failure' in planResult) {
        failures.push(planResult.failure);
        continue;
      }

      copyPlans.push(planResult.plan);
    }

    if (failures.length > 0) {
      throw new BadRequestException({
        error: 'MEDIA_ADOPTION_PREFLIGHT_FAILED',
        message: `تعذّر ترحيل ${failures.length} وسيط: ${failures[0].message}`,
        failures,
      });
    }

    return { preResolvedItems, copyPlans };
  }

  private validateCommonAssetConstraints(
    requestedUuid: string,
    asset: MediaAsset,
    expectedKind?: MediaKind,
  ): AdoptionPreflightFailure | null {
    if (expectedKind && asset.kind !== expectedKind) {
      return {
        uuid: requestedUuid,
        code: 'MEDIA_KIND_MISMATCH',
        message: `نوع الوسيط ${requestedUuid} (${asset.kind}) لا يطابق النوع المطلوب (${expectedKind})`,
      };
    }
    return null;
  }

  private async validateAssetReadiness(
    requestedUuid: string,
    asset: MediaAsset,
  ): Promise<AdoptionPreflightFailure | null> {
    if (
      asset.originalStatus === 'ORIGINAL_FAILED' ||
      asset.processingStatus === ProcessingStatus.ERROR
    ) {
      return {
        uuid: requestedUuid,
        code: 'ASSET_PROCESSING_FAILED',
        message: `الوسيط ${requestedUuid} فشلت معالجته ولا يمكن ترحيله`,
      };
    }

    if (asset.processingStatus !== ProcessingStatus.DONE) {
      return {
        uuid: requestedUuid,
        code: 'ASSET_NOT_READY',
        message: `الوسيط ${requestedUuid} ما زال قيد المعالجة (${asset.processingStatus})؛ انتظر اكتماله قبل الاستيراد`,
      };
    }

    if (
      asset.variantsStatus &&
      NON_TERMINAL_VARIANTS_STATUSES.has(asset.variantsStatus)
    ) {
      return {
        uuid: requestedUuid,
        code: 'ASSET_NOT_READY',
        message: `نسخ الوسيط ${requestedUuid} غير مكتملة (${asset.variantsStatus})؛ انتظر اكتمال المعالجة`,
      };
    }

    const activeJobs = await this.prisma.mediaProcessingJob.count({
      where: {
        mediaAssetId: asset.id,
        status: { in: ['PENDING', 'PROCESSING', 'RETRYING'] },
      },
    });
    if (activeJobs > 0) {
      return {
        uuid: requestedUuid,
        code: 'ASSET_NOT_READY',
        message: `الوسيط ${requestedUuid} لديه مهمة معالجة نشطة حالياً؛ انتظر انتهاءها`,
      };
    }

    return null;
  }

  private async buildAssetCopyPlan(
    source: MediaAsset,
  ): Promise<{ plan: AssetCopyPlan } | { failure: AdoptionPreflightFailure }> {
    const providerName = (source.storageProvider || 'LOCAL') as StorageProviderName;
    if (providerName !== 'LOCAL' && providerName !== 'R2') {
      return {
        failure: {
          uuid: source.uuid,
          code: 'UNSUPPORTED_STORAGE_PROVIDER',
          message: `مزود التخزين (${source.storageProvider}) غير مدعوم للوسيط ${source.uuid}`,
        },
      };
    }

    let provider: ObjectStorageProvider;
    try {
      provider = this.storageRegistry.get(providerName);
    } catch {
      return {
        failure: {
          uuid: source.uuid,
          code: 'UNSUPPORTED_STORAGE_PROVIDER',
          message: `مزود التخزين (${providerName}) غير متاح للوسيط ${source.uuid}`,
        },
      };
    }

    const newUuid = randomUUID();
    const copyMap = new Map<string, PlannedCopyEntry>();
    const usedDestKeys = new Set<string>();

    const registerCopy = (params: {
      sourceKey: string;
      preferredDestKey: string;
      expectedSizeBytes?: number;
      expectedSha256?: string;
      sourceEtag?: string | null;
    }): string => {
      const normalizedSource = params.sourceKey.trim();
      assertValidObjectKey(normalizedSource);
      const existing = copyMap.get(normalizedSource);
      if (existing) {
        if (!existing.expectedSha256 && params.expectedSha256) {
          existing.expectedSha256 = params.expectedSha256;
        }
        if (!existing.expectedSizeBytes && params.expectedSizeBytes) {
          existing.expectedSizeBytes = params.expectedSizeBytes;
        }
        return existing.destKey;
      }

      let destKey = params.preferredDestKey;
      if (usedDestKeys.has(destKey)) {
        const ext = path.posix.extname(destKey);
        const base = destKey.slice(0, destKey.length - ext.length);
        let counter = 2;
        while (usedDestKeys.has(`${base}-${counter}${ext}`)) {
          counter++;
        }
        destKey = `${base}-${counter}${ext}`;
      }
      assertValidObjectKey(destKey);
      usedDestKeys.add(destKey);

      copyMap.set(normalizedSource, {
        sourceKey: normalizedSource,
        destKey,
        expectedSizeBytes: params.expectedSizeBytes,
        expectedSha256:
          params.expectedSha256 && SHA256_HEX_RE.test(params.expectedSha256)
            ? params.expectedSha256.toLowerCase()
            : undefined,
        sourceEtag: params.sourceEtag,
        headSizeBytes: 0,
      });
      return destKey;
    };

    const flatVariants: FlatVariantMeta[] = [];
    let videoMeta: VideoPlanMeta | undefined;
    let originalSourceKey: string | undefined;
    let primarySourceKey: string | undefined;

    try {
      if (source.kind === MediaKind.VIDEO) {
        const manifest = parseVariantsManifest(source.variantsJson);
        const variantSourceKeys: Record<string, string> = {};

        for (const [tier, rec] of Object.entries(manifest.variants)) {
          if (
            rec &&
            rec.status === 'VERIFIED' &&
            typeof rec.storage_key === 'string' &&
            rec.storage_key.trim().length > 0
          ) {
            const ext = getExtensionFromKeyOrMime(
              rec.storage_key,
              'video/mp4',
              'mp4',
            );
            registerCopy({
              sourceKey: rec.storage_key,
              preferredDestKey: `media/platform/${newUuid}/v1/${tier}.${ext}`,
              expectedSizeBytes: isPositiveFiniteNumber(rec.size_bytes)
                ? rec.size_bytes
                : undefined,
              expectedSha256: rec.sha256,
              sourceEtag: rec.etag ?? null,
            });
            variantSourceKeys[tier] = rec.storage_key.trim();
          }
        }

        let thumbSourceKey: string | undefined;
        if (
          manifest.thumb &&
          manifest.thumb.status === 'VERIFIED' &&
          typeof manifest.thumb.storage_key === 'string' &&
          manifest.thumb.storage_key.trim().length > 0
        ) {
          registerCopy({
            sourceKey: manifest.thumb.storage_key,
            preferredDestKey: `media/platform/${newUuid}/v1/thumb.webp`,
            expectedSizeBytes: isPositiveFiniteNumber(manifest.thumb.size_bytes)
              ? manifest.thumb.size_bytes
              : undefined,
            expectedSha256: manifest.thumb.sha256,
            sourceEtag: manifest.thumb.etag ?? null,
          });
          thumbSourceKey = manifest.thumb.storage_key.trim();
        }

        let sourceRecordKey: string | undefined;
        if (
          manifest.source &&
          manifest.source.status === 'VERIFIED' &&
          typeof manifest.source.storage_key === 'string' &&
          manifest.source.storage_key.trim().length > 0
        ) {
          const ext =
            manifest.source.ext ||
            getExtensionFromKeyOrMime(
              manifest.source.storage_key,
              source.originalContentType ?? source.contentType,
              'mp4',
            );
          const loc = manifest.source.location === 'HOLD' ? 'hold' : 'ready';
          registerCopy({
            sourceKey: manifest.source.storage_key,
            preferredDestKey: `video-sources/${loc}/platform/${newUuid}/v1/original.${ext}`,
            expectedSizeBytes: isPositiveFiniteNumber(manifest.source.size_bytes)
              ? manifest.source.size_bytes
              : undefined,
            expectedSha256: manifest.source.sha256,
            sourceEtag: manifest.source.etag ?? null,
          });
          sourceRecordKey = manifest.source.storage_key.trim();
        }

        const hasVerifiedVideoVariant = Object.keys(variantSourceKeys).length > 0;
        const hasPlayableOriginal =
          source.originalStatus === 'ORIGINAL_STORED' &&
          source.isOriginalPlayable === true &&
          typeof source.originalStorageKey === 'string' &&
          source.originalStorageKey.trim().length > 0;

        if (!hasVerifiedVideoVariant && !hasPlayableOriginal) {
          return {
            failure: {
              uuid: source.uuid,
              code: 'ASSET_NO_COPYABLE_FILES',
              message: `الفيديو ${source.uuid} لا يملك نسخاً معتمدة أو أصلاً قابلاً للتشغيل`,
            },
          };
        }

        videoMeta = {
          manifest,
          variantSourceKeys,
          thumbSourceKey,
          sourceRecordKey,
        };
      } else {
        // IMAGE | AUDIO | DOCUMENT — flat variantsJson
        if (source.variantsJson && source.variantsJson.trim() !== '') {
          let parsed: Record<string, unknown> = {};
          try {
            const raw = JSON.parse(source.variantsJson) as unknown;
            if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
              parsed = raw as Record<string, unknown>;
            }
          } catch {
            parsed = {};
          }

          for (const variantName of FLAT_VARIANT_NAMES) {
            const entry = parsed[variantName];
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
              continue;
            }
            const rec = entry as Record<string, unknown>;
            const srcKey =
              typeof rec.storage_key === 'string' ? rec.storage_key.trim() : '';
            if (!srcKey) continue;
            if (
              providerName === 'R2' &&
              typeof rec.status === 'string' &&
              rec.status !== 'VERIFIED'
            ) {
              continue;
            }

            const contentType =
              typeof rec.content_type === 'string' && rec.content_type
                ? rec.content_type
                : source.contentType;
            const ext = getExtensionFromKeyOrMime(srcKey, contentType);
            registerCopy({
              sourceKey: srcKey,
              preferredDestKey: `platform/${newUuid}/${variantName}.${ext}`,
              expectedSizeBytes: isPositiveFiniteNumber(rec.size_bytes)
                ? rec.size_bytes
                : undefined,
              expectedSha256:
                typeof rec.sha256 === 'string' ? rec.sha256 : undefined,
              sourceEtag: typeof rec.etag === 'string' ? rec.etag : null,
            });
            flatVariants.push({
              variantName,
              sourceKey: srcKey,
              contentType,
              width: typeof rec.width === 'number' ? rec.width : undefined,
              height: typeof rec.height === 'number' ? rec.height : undefined,
            });
          }
        }
      }

      if (
        source.originalStorageKey &&
        source.originalStorageKey.trim() !== '' &&
        !source.originalStorageKey.trim().startsWith('tmp/')
      ) {
        const origKey = source.originalStorageKey.trim();
        const ext = getExtensionFromKeyOrMime(
          origKey,
          source.originalContentType ?? source.contentType,
        );
        registerCopy({
          sourceKey: origKey,
          preferredDestKey: `platform/${newUuid}/original.${ext}`,
          expectedSizeBytes:
            source.originalSizeBytes && Number(source.originalSizeBytes) > 0
              ? Number(source.originalSizeBytes)
              : undefined,
          expectedSha256: source.originalSha256 ?? undefined,
        });
        originalSourceKey = origKey;
      }

      if (
        source.storageKey &&
        source.storageKey.trim() !== '' &&
        !source.storageKey.trim().startsWith('tmp/')
      ) {
        const sk = source.storageKey.trim();
        const ext = getExtensionFromKeyOrMime(sk, source.contentType);
        registerCopy({
          sourceKey: sk,
          preferredDestKey:
            source.kind === MediaKind.VIDEO
              ? `media/platform/${newUuid}/v1/primary.${ext}`
              : `platform/${newUuid}/primary.${ext}`,
          expectedSizeBytes:
            Number(source.sizeBytes) > 0 ? Number(source.sizeBytes) : undefined,
          expectedSha256: source.sha256 ?? undefined,
          sourceEtag: source.etag ?? null,
        });
        primarySourceKey = sk;
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `[MediaAdopt] Invalid storage key while planning asset=${source.uuid}: ${msg}`,
      );
      return {
        failure: {
          uuid: source.uuid,
          code: 'INVALID_SOURCE_STORAGE_KEY',
          message: `مسار التخزين الداخلي للوسيط ${source.uuid} غير صالح`,
        },
      };
    }

    const copyEntries = Array.from(copyMap.values());
    if (copyEntries.length === 0) {
      return {
        failure: {
          uuid: source.uuid,
          code: 'ASSET_NO_COPYABLE_FILES',
          message: `الوسيط ${source.uuid} لا يحتوي على ملفات صالحة للنسخ`,
        },
      };
    }

    // فحص وجود كل كائن مصدر فعلياً على مزود التخزين قبل بدء أي نسخ
    for (const entry of copyEntries) {
      const head = await provider.headObject(entry.sourceKey);
      if (head.kind !== 'FOUND' || head.info.sizeBytes <= 0) {
        this.logger.warn(
          `[MediaAdopt] Missing source object for asset=${source.uuid} key=${entry.sourceKey}`,
        );
        return {
          failure: {
            uuid: source.uuid,
            code: 'SOURCE_OBJECT_MISSING',
            message: `الملف الفعلي للوسيط ${source.uuid} غير متوفر في التخزين`,
          },
        };
      }
      entry.headSizeBytes = head.info.sizeBytes;
    }

    return {
      plan: {
        source,
        provider,
        providerName,
        newUuid,
        copyEntries,
        sourceKeysSet: new Set(copyEntries.map((e) => e.sourceKey)),
        flatVariants,
        videoMeta,
        primarySourceKey,
        originalSourceKey,
      },
    };
  }

  // ═══════════════════════════════════════════════════════════════
  // 3) تنفيذ نسخ + تحقق + إنشاء سجل المنصة لأصل واحد
  // ═══════════════════════════════════════════════════════════════

  private async executeSingleAssetAdoption(
    operationId: number,
    plan: AssetCopyPlan,
    allCopiedObjects: CopiedKeyRecord[],
    createdAssetIds: number[],
  ): Promise<AdoptedAssetItemResult> {
    const assetCopiedKeys: CopiedKeyRecord[] = [];
    const verifiedBySourceKey = new Map<string, VerifiedCopyResult>();

    for (const entry of plan.copyEntries) {
      const verified = await this.copyAndVerifyEntry(
        operationId,
        createdAssetIds,
        plan.provider,
        entry,
        allCopiedObjects,
        assetCopiedKeys,
      );
      verifiedBySourceKey.set(entry.sourceKey, verified);
    }

    const built = this.rebuildPlatformAssetPayload(plan, verifiedBySourceKey);

    this.assertStorageKeyIsolation(plan.sourceKeysSet, [
      built.storageKey,
      built.originalStorageKey,
      ...extractAdoptedStorageKeys(built.variantsJson, built.originalStorageKey),
    ]);

    try {
      const created = await this.prisma.mediaAsset.create({
        data: {
          uuid: plan.newUuid,
          schoolId: null,
          ownerType: 'PLATFORM',
          sourceAssetId: plan.source.id,
          sourceAssetUuid: plan.source.uuid,
          kind: plan.source.kind,
          storageProvider: plan.providerName,
          storageKey: built.storageKey,
          originalUrl: null,
          contentType: built.contentType,
          sizeBytes: built.sizeBytes,
          etag: built.etag,
          sha256: built.sha256,
          width: plan.source.width,
          height: plan.source.height,
          durationSec: plan.source.durationSec,
          variantsJson: built.variantsJson,
          preferredVariant: built.preferredVariant,
          processingStatus: ProcessingStatus.DONE,
          originalStorageKey: built.originalStorageKey,
          originalSha256: built.originalSha256,
          originalSizeBytes: built.originalSizeBytes,
          originalContentType: built.originalContentType,
          originalStatus: built.originalStatus,
          isOriginalPlayable: built.isOriginalPlayable,
          variantsStatus: built.variantsStatus,
          processingProfileVersion: plan.source.processingProfileVersion,
        },
      });

      createdAssetIds.push(created.id);
      await this.persistOperationProgress(
        operationId,
        allCopiedObjects,
        createdAssetIds,
      );
      return {
        sourceUuid: plan.source.uuid,
        targetUuid: created.uuid,
        kind: created.kind,
        status: 'ADOPTED',
      };
    } catch (err: unknown) {
      // معالجة التزامن: إذا سبقه طلب متوازٍ بنفس sourceAssetUuid (P2002)
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        await this.cleanupLoserRaceCopies(
          plan.provider,
          assetCopiedKeys,
          allCopiedObjects,
        );
        try {
          await this.persistOperationProgress(
            operationId,
            allCopiedObjects,
            createdAssetIds,
          );
        } catch (persistErr: unknown) {
          this.logger.warn(
            `[MediaAdopt] Non-fatal progress update error after race cleanup on op=${operationId}: ${String(persistErr)}`,
          );
        }
        const winner = await this.prisma.mediaAsset.findFirst({
          where: {
            sourceAssetUuid: plan.source.uuid,
            ownerType: 'PLATFORM',
            schoolId: null,
            isDeleted: false,
          },
        });
        if (winner) {
          return {
            sourceUuid: plan.source.uuid,
            targetUuid: winner.uuid,
            kind: winner.kind,
            status: 'REUSED',
          };
        }
      }
      throw err;
    }
  }

  private async persistOperationProgress(
    operationId: number,
    copiedObjects: CopiedKeyRecord[],
    createdAssetIds: number[],
  ): Promise<void> {
    await this.prisma.mediaAdoptionOperation.update({
      where: { id: operationId },
      data: {
        copiedKeysJson: copiedObjects.map((c) => ({
          ...c,
        })) as unknown as Prisma.InputJsonValue,
        createdAssetIdsJson: [...createdAssetIds] as Prisma.InputJsonValue,
      },
    });
  }

  private async copyAndVerifyEntry(
    operationId: number,
    createdAssetIds: number[],
    provider: ObjectStorageProvider,
    entry: PlannedCopyEntry,
    allCopiedObjects: CopiedKeyRecord[],
    assetCopiedKeys: CopiedKeyRecord[],
  ): Promise<VerifiedCopyResult> {
    let expectedSha256 = entry.expectedSha256;
    let expectedSizeBytes = entry.expectedSizeBytes ?? entry.headSizeBytes;

    // إذا كان المزود محلياً ولم تكن البصمة مسجلة، نحسبها بالتدفق من المصدر قبل النسخ
    if (!expectedSha256 && provider.name === 'LOCAL') {
      const localDigest = await computeFileDigest(
        this.storage.resolvePath(entry.sourceKey),
      );
      expectedSha256 = localDigest.sha256Hex;
      expectedSizeBytes = localDigest.sizeBytes;
    }

    const copyRes = await provider.copyObject(entry.sourceKey, entry.destKey);
    let rec = allCopiedObjects.find(
      (c) => c.key === entry.destKey && c.provider === provider.name,
    );
    if (!rec) {
      rec = { provider: provider.name, key: entry.destKey, state: 'PLANNED' };
      allCopiedObjects.push(rec);
    }
    assetCopiedKeys.push(rec);

    const destHead = await provider.headObject(entry.destKey);
    if (destHead.kind !== 'FOUND' || destHead.info.sizeBytes <= 0) {
      throw new Error(
        `COPY_VERIFY_MISSING: destination ${entry.destKey} missing after copy`,
      );
    }

    if (
      expectedSizeBytes > 0 &&
      destHead.info.sizeBytes !== expectedSizeBytes
    ) {
      throw new Error(
        `COPY_VERIFY_SIZE_MISMATCH: ${entry.destKey} expected=${expectedSizeBytes} actual=${destHead.info.sizeBytes}`,
      );
    }

    let verifiedSha256: string;
    if (expectedSha256) {
      const verify = await provider.verifyStoredObjectSha256(entry.destKey, {
        sizeBytes: destHead.info.sizeBytes,
        sha256Hex: expectedSha256,
        sha256Base64: Buffer.from(expectedSha256, 'hex').toString('base64'),
      });
      if (!verify.ok) {
        throw new Error(
          `COPY_VERIFY_CHECKSUM_FAILED: ${entry.destKey} reason=${verify.reason ?? 'UNKNOWN'}`,
        );
      }
      verifiedSha256 = verify.remoteSha256Hex;
    } else {
      const stream = await provider.getObjectStream(entry.destKey);
      const hashed = await hashReadable(stream);
      if (hashed.bytes !== destHead.info.sizeBytes) {
        throw new Error(
          `COPY_VERIFY_STREAM_SIZE_MISMATCH: ${entry.destKey} head=${destHead.info.sizeBytes} read=${hashed.bytes}`,
        );
      }
      verifiedSha256 = hashed.sha256Hex;
    }

    rec.state = 'COPIED';
    try {
      await this.persistOperationProgress(
        operationId,
        allCopiedObjects,
        createdAssetIds,
      );
    } catch (persistErr: unknown) {
      const msg =
        persistErr instanceof Error ? persistErr.message : String(persistErr);
      this.logger.error(
        `[MediaAdopt] Failed persisting copied key progress for op=${operationId}, key=${entry.destKey}; treating copied object as unconfirmed and aborting for compensation: ${msg}`,
      );
      throw new Error(`COPY_PROGRESS_PERSIST_FAILED: ${msg}`);
    }

    const etag =
      copyRes.etag ||
      destHead.info.etag ||
      entry.sourceEtag ||
      `"${verifiedSha256.slice(0, 32)}"`;

    return {
      sourceKey: entry.sourceKey,
      destKey: entry.destKey,
      sizeBytes: destHead.info.sizeBytes,
      sha256Hex: verifiedSha256,
      etag,
    };
  }

  private rebuildPlatformAssetPayload(
    plan: AssetCopyPlan,
    verifiedBySourceKey: Map<string, VerifiedCopyResult>,
  ): {
    storageKey: string | null;
    contentType: string;
    sizeBytes: bigint;
    etag: string | null;
    sha256: string | null;
    variantsJson: string | null;
    preferredVariant: string | null;
    originalStorageKey: string | null;
    originalSha256: string | null;
    originalSizeBytes: bigint | null;
    originalContentType: string | null;
    originalStatus: string;
    isOriginalPlayable: boolean;
    variantsStatus: string;
  } {
    const nowIso = new Date().toISOString();
    const { source } = plan;

    let variantsJson: string | null = null;
    let fallbackPrimaryVerified: VerifiedCopyResult | undefined;
    let preferredVariant = source.preferredVariant ?? null;
    let variantsStatus = source.variantsStatus || 'NONE';

    if (source.kind === MediaKind.VIDEO && plan.videoMeta) {
      const srcManifest = plan.videoMeta.manifest;
      const newVariants: VideoVariantsManifest['variants'] = {};

      for (const [tier, srcKey] of Object.entries(
        plan.videoMeta.variantSourceKeys,
      )) {
        const srcRec = srcManifest.variants[tier];
        const v = verifiedBySourceKey.get(srcKey);
        if (!srcRec || !v) continue;
        newVariants[tier] = {
          storage_key: v.destKey,
          height: srcRec.height,
          width: srcRec.width,
          size_bytes: v.sizeBytes,
          sha256: v.sha256Hex,
          etag: v.etag,
          status: 'VERIFIED',
          verified_at: nowIso,
        };
      }

      let newThumb: VideoVariantsManifest['thumb'];
      if (plan.videoMeta.thumbSourceKey) {
        const vThumb = verifiedBySourceKey.get(plan.videoMeta.thumbSourceKey);
        if (vThumb) {
          newThumb = {
            storage_key: vThumb.destKey,
            size_bytes: vThumb.sizeBytes,
            sha256: vThumb.sha256Hex,
            etag: vThumb.etag,
            status: 'VERIFIED',
            verified_at: nowIso,
          };
        }
      }

      let newSource: VideoVariantsManifest['source'];
      if (plan.videoMeta.sourceRecordKey && srcManifest.source) {
        const vSrc = verifiedBySourceKey.get(plan.videoMeta.sourceRecordKey);
        if (vSrc) {
          newSource = {
            storage_key: vSrc.destKey,
            ext: srcManifest.source.ext,
            location: srcManifest.source.location,
            size_bytes: vSrc.sizeBytes,
            sha256: vSrc.sha256Hex,
            etag: vSrc.etag,
            status: 'VERIFIED',
            verified_at: nowIso,
          };
        }
      }

      const verifiedTierKeys = Object.keys(newVariants);
      const hasVariants = verifiedTierKeys.length > 0;
      const ladderSet = new Set<number>();
      for (const h of srcManifest.quality_ladder ?? []) {
        if (newVariants[`${h}p`]) {
          ladderSet.add(h);
        }
      }
      for (const tier of verifiedTierKeys) {
        const match = /^(\d+)p$/.exec(tier);
        if (match) {
          ladderSet.add(Number(match[1]));
        }
      }
      const verifiedLadder = Array.from(ladderSet).sort((a, b) => a - b);

      let resolvedPreferred: string | null = null;
      if (hasVariants) {
        if (source.preferredVariant && newVariants[source.preferredVariant]) {
          resolvedPreferred = source.preferredVariant;
        } else if (
          srcManifest.preferred_variant &&
          newVariants[srcManifest.preferred_variant]
        ) {
          resolvedPreferred = srcManifest.preferred_variant;
        } else if (verifiedLadder.length > 0) {
          resolvedPreferred = `${verifiedLadder[verifiedLadder.length - 1]}p`;
        } else {
          resolvedPreferred = verifiedTierKeys[0];
        }
      }

      if (hasVariants || newThumb || newSource) {
        const rebuiltManifest: VideoVariantsManifest = {
          schema_version: 1,
          quality_ladder: hasVariants ? verifiedLadder : [],
          preferred_variant: (resolvedPreferred ??
            srcManifest.preferred_variant) as VideoQualityTier,
          variants: newVariants,
          ...(newThumb ? { thumb: newThumb } : {}),
          ...(newSource ? { source: newSource } : {}),
        };
        variantsJson = JSON.stringify(rebuiltManifest);
      }

      const preferredKey =
        (resolvedPreferred
          ? plan.videoMeta.variantSourceKeys[resolvedPreferred]
          : undefined) ?? Object.values(plan.videoMeta.variantSourceKeys)[0];
      if (preferredKey) {
        fallbackPrimaryVerified = verifiedBySourceKey.get(preferredKey);
      }
      if (hasVariants) {
        variantsStatus = 'VARIANTS_READY';
        preferredVariant = resolvedPreferred;
      } else {
        preferredVariant = null;
        if (source.variantsStatus === 'NOT_REQUIRED') {
          variantsStatus = 'NOT_REQUIRED';
        }
      }
    } else if (plan.flatVariants.length > 0) {
      const rebuiltFlat: Record<string, Record<string, unknown>> = {};
      for (const meta of plan.flatVariants) {
        const v = verifiedBySourceKey.get(meta.sourceKey);
        if (!v) continue;
        rebuiltFlat[meta.variantName] = {
          storage_key: v.destKey,
          etag: v.etag,
          sha256: v.sha256Hex,
          size_bytes: v.sizeBytes,
          content_type: meta.contentType,
          ...(meta.width !== undefined ? { width: meta.width } : {}),
          ...(meta.height !== undefined ? { height: meta.height } : {}),
          status: 'VERIFIED',
          verified_at: nowIso,
        };
      }
      if (Object.keys(rebuiltFlat).length > 0) {
        variantsJson = JSON.stringify(rebuiltFlat);
        variantsStatus = 'VARIANTS_READY';
      }
      const primaryVariantMeta =
        plan.flatVariants.find((v) => v.variantName === 'medium') ??
        plan.flatVariants.find((v) => v.variantName === 'low') ??
        plan.flatVariants.find((v) => v.variantName === 'original') ??
        plan.flatVariants[0];
      if (primaryVariantMeta) {
        fallbackPrimaryVerified = verifiedBySourceKey.get(
          primaryVariantMeta.sourceKey,
        );
      }
    }

    const originalVerified = plan.originalSourceKey
      ? verifiedBySourceKey.get(plan.originalSourceKey)
      : undefined;

    const primaryVerified =
      (plan.primarySourceKey
        ? verifiedBySourceKey.get(plan.primarySourceKey)
        : undefined) ??
      fallbackPrimaryVerified ??
      originalVerified;

    if (!primaryVerified) {
      throw new Error(
        `REBUILD_METADATA_ERROR: no verified primary file for asset ${source.uuid}`,
      );
    }

    const originalPlayable =
      Boolean(originalVerified) && source.isOriginalPlayable === true;
    const originalStatus = originalVerified
      ? source.originalStatus === 'ORIGINAL_STORED'
        ? 'ORIGINAL_STORED'
        : 'LEGACY_PROCESSED_ONLY'
      : source.originalStatus === 'LEGACY_PROCESSED_ONLY'
        ? 'LEGACY_PROCESSED_ONLY'
        : 'LEGACY_UNVERIFIED';

    return {
      storageKey: primaryVerified.destKey,
      contentType: source.contentType,
      sizeBytes: BigInt(primaryVerified.sizeBytes),
      etag: primaryVerified.etag,
      sha256: primaryVerified.sha256Hex,
      variantsJson,
      preferredVariant,
      originalStorageKey: originalVerified?.destKey ?? null,
      originalSha256: originalVerified?.sha256Hex ?? null,
      originalSizeBytes: originalVerified
        ? BigInt(originalVerified.sizeBytes)
        : null,
      originalContentType: originalVerified
        ? (source.originalContentType ?? source.contentType)
        : null,
      originalStatus,
      isOriginalPlayable: originalPlayable,
      variantsStatus,
    };
  }

  private assertStorageKeyIsolation(
    sourceKeys: Set<string>,
    newKeys: Iterable<string | null | undefined>,
  ): void {
    for (const key of newKeys) {
      if (!key) continue;
      if (!PLATFORM_ALLOWED_KEY_RE.test(key)) {
        throw new Error(
          `ISOLATION_INVARIANT_VIOLATION: key "${key}" is not under platform prefix`,
        );
      }
      if (sourceKeys.has(key)) {
        throw new Error(
          `ISOLATION_INVARIANT_VIOLATION: key "${key}" collides with school source key`,
        );
      }
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // 4) التنظيف والتعويض (Saga Compensation)
  // ═══════════════════════════════════════════════════════════════

  private async cleanupLoserRaceCopies(
    provider: ObjectStorageProvider,
    assetCopiedKeys: CopiedKeyRecord[],
    allCopiedObjects: CopiedKeyRecord[],
  ): Promise<void> {
    for (const rec of assetCopiedKeys) {
      const deleted = await this.deleteAndVerifyKey(
        provider,
        rec,
        'PLATFORM_ADOPTION_RACE_CLEANUP',
      );
      if (deleted) {
        for (let i = allCopiedObjects.length - 1; i >= 0; i--) {
          if (
            allCopiedObjects[i].key === rec.key &&
            allCopiedObjects[i].provider === rec.provider
          ) {
            allCopiedObjects.splice(i, 1);
          }
        }
      }
    }
  }

  /**
   * استعادة وتنظيف عملية PENDING عالقة بعد توقف مفاجئ (SIGKILL / إعادة تشغيل PM2).
   * تفحص كافة المفاتيح المسجلة مسبقاً (PLANNED و COPIED) عبر headObject، وتحذف أي كائن وُجد فعلياً،
   * ولا تعتبر العملية COMPENSATED إلا إذا حُسمت جميع الموارد والسجلات.
   */
  async reconcileStalePendingOperation(
    operationUuid: string,
  ): Promise<ReconcilePendingOperationResult> {
    const op = await this.prisma.mediaAdoptionOperation.findUnique({
      where: { uuid: operationUuid },
    });
    if (!op || op.status !== 'PENDING') {
      return {
        operationUuid,
        status: 'SKIPPED',
        deletedKeys: [],
        unresolvedKeys: [],
        deletedAssetCount: 0,
      };
    }

    const trackedObjects = this.parseTrackedKeyRecords(op.copiedKeysJson);
    const createdAssetIds = this.parseNumberArray(op.createdAssetIdsJson);

    return this.executeCompensationCleanup(
      op.id,
      op.uuid,
      createdAssetIds,
      trackedObjects,
      'STALE_PENDING_OPERATION_RECONCILED_AFTER_CRASH',
      'PLATFORM_ADOPTION_CRASH_RECOVERY_FAILED',
    );
  }

  /**
   * فحص وتنظيف جميع العمليات العالقة بحالة PENDING التي تجاوزت المهلة المحددة.
   */
  async reconcileStalePendingOperations(
    olderThanMs = 15 * 60 * 1000,
  ): Promise<ReconcilePendingOperationResult[]> {
    const cutoff = new Date(Date.now() - olderThanMs);
    const staleOps = await this.prisma.mediaAdoptionOperation.findMany({
      where: {
        status: 'PENDING',
        createdAt: { lt: cutoff },
      },
      select: { uuid: true },
      orderBy: { createdAt: 'asc' },
    });

    const results: ReconcilePendingOperationResult[] = [];
    for (const op of staleOps) {
      results.push(await this.reconcileStalePendingOperation(op.uuid));
    }
    return results;
  }

  private async compensateOperation(
    operationId: number,
    operationUuid: string,
    createdAssetIds: number[],
    copiedObjects: CopiedKeyRecord[],
    errorMessage: string,
  ): Promise<void> {
    this.logger.warn(
      `⚠️ [MediaAdopt] Compensating failed operation op=${operationUuid}: ${errorMessage}`,
    );
    await this.executeCompensationCleanup(
      operationId,
      operationUuid,
      createdAssetIds,
      copiedObjects,
      errorMessage,
      'PLATFORM_ADOPTION_ROLLBACK_FAILED',
    );
  }

  private async executeCompensationCleanup(
    operationId: number,
    operationUuid: string,
    createdAssetIds: number[],
    trackedObjects: CopiedKeyRecord[],
    errorMessage: string,
    orphanReason: string,
  ): Promise<ReconcilePendingOperationResult> {
    const validTracked: CopiedKeyRecord[] = [];
    const failedCleanupKeys: CopiedKeyRecord[] = [];
    const unresolvedKeys: string[] = [];
    const deletedKeys: string[] = [];

    for (const rec of trackedObjects) {
      if (!PLATFORM_ALLOWED_KEY_RE.test(rec.key)) {
        this.logger.error(
          `[MediaAdopt] Refusing storage cleanup for non-platform key during compensation/recovery: op=${operationUuid}, key=${rec.key}`,
        );
        failedCleanupKeys.push(rec);
        unresolvedKeys.push(rec.key);
      } else {
        validTracked.push(rec);
      }
    }

    const validKeyStrings = validTracked.map((c) => c.key);
    let dbCleanupFailed = false;
    let deletedAssetCount = 0;

    if (createdAssetIds.length > 0 || validKeyStrings.length > 0) {
      const orClauses: Prisma.MediaAssetWhereInput[] = [];
      if (createdAssetIds.length > 0) {
        orClauses.push({ id: { in: createdAssetIds } });
      }
      if (validKeyStrings.length > 0) {
        orClauses.push({ storageKey: { in: validKeyStrings } });
        orClauses.push({ originalStorageKey: { in: validKeyStrings } });
      }
      try {
        const res = await this.prisma.mediaAsset.deleteMany({
          where: {
            ownerType: 'PLATFORM',
            schoolId: null,
            OR: orClauses,
          },
        });
        deletedAssetCount = res.count;
      } catch (dbErr: unknown) {
        dbCleanupFailed = true;
        this.logger.error(
          `Failed deleting created MediaAsset rows during compensation for op=${operationUuid}: ${String(dbErr)}`,
        );
      }
    }

    for (const rec of validTracked) {
      try {
        const provider = this.storageRegistry.get(rec.provider);
        const head = await provider.headObject(rec.key);
        if (head.kind === 'NOT_FOUND') {
          continue;
        }
        if (head.kind === 'FOUND') {
          const deleted = await this.deleteAndVerifyKey(
            provider,
            rec,
            orphanReason,
          );
          if (deleted) {
            deletedKeys.push(rec.key);
          } else {
            failedCleanupKeys.push(rec);
            unresolvedKeys.push(rec.key);
          }
        } else {
          await this.recordR2OrphanIfApplicable(
            rec,
            orphanReason,
            `HEAD_UNEXPECTED_STATUS=${head.kind}`,
          );
          failedCleanupKeys.push(rec);
          unresolvedKeys.push(rec.key);
        }
      } catch (cleanupErr: unknown) {
        const msg =
          cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
        this.logger.error(
          `Unexpected error compensating key ${rec.key}: ${msg}`,
        );
        await this.recordR2OrphanIfApplicable(rec, orphanReason, msg);
        failedCleanupKeys.push(rec);
        unresolvedKeys.push(rec.key);
      }
    }

    const status: 'COMPENSATED' | 'COMPENSATION_FAILED' =
      !dbCleanupFailed && failedCleanupKeys.length === 0
        ? 'COMPENSATED'
        : 'COMPENSATION_FAILED';

    try {
      await this.prisma.mediaAdoptionOperation.update({
        where: { id: operationId },
        data: {
          status,
          createdAssetIdsJson: [...createdAssetIds] as Prisma.InputJsonValue,
          copiedKeysJson: trackedObjects.map((c) => ({
            ...c,
          })) as unknown as Prisma.InputJsonValue,
          failedCleanupKeysJson:
            failedCleanupKeys.length > 0
              ? (failedCleanupKeys.map((c) => ({
                  ...c,
                })) as unknown as Prisma.InputJsonValue)
              : Prisma.JsonNull,
          errorMessage: errorMessage.slice(0, 2000),
          finishedAt: new Date(),
        },
      });
    } catch (opErr: unknown) {
      this.logger.error(
        `Failed updating MediaAdoptionOperation ${operationUuid} to ${status}: ${String(opErr)}`,
      );
    }

    return {
      operationUuid,
      status,
      deletedKeys,
      unresolvedKeys,
      deletedAssetCount,
    };
  }

  private parseTrackedKeyRecords(raw: unknown): CopiedKeyRecord[] {
    if (!Array.isArray(raw)) return [];
    const result: CopiedKeyRecord[] = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const key = typeof obj.key === 'string' ? obj.key.trim() : '';
      const provider = obj.provider;
      if (!key || (provider !== 'LOCAL' && provider !== 'R2')) continue;
      const state: TrackedKeyState =
        obj.state === 'COPIED' ? 'COPIED' : 'PLANNED';
      result.push({ provider, key, state });
    }
    return result;
  }

  private parseNumberArray(raw: unknown): number[] {
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (v): v is number => typeof v === 'number' && Number.isFinite(v),
    );
  }

  private async recordR2OrphanIfApplicable(
    rec: CopiedKeyRecord,
    orphanReason: string,
    lastError: string,
  ): Promise<void> {
    if (rec.provider !== 'R2') return;
    try {
      await this.prisma.mediaR2OrphanCleanup.create({
        data: {
          storageKey: rec.key,
          reason: orphanReason,
          status: 'PENDING',
          lastError: lastError ? lastError.slice(0, 1000) : null,
        },
      });
    } catch (orphanErr: unknown) {
      this.logger.error(
        `Failed recording R2 orphan cleanup for ${rec.key}: ${String(orphanErr)}`,
      );
    }
  }

  private async deleteAndVerifyKey(
    provider: ObjectStorageProvider,
    rec: CopiedKeyRecord,
    orphanReason: string,
  ): Promise<boolean> {
    let verifiedGone = false;
    let lastError = '';

    try {
      await provider.deleteObject(rec.key);
      const head = await provider.headObject(rec.key);
      verifiedGone = head.kind === 'NOT_FOUND';
      if (!verifiedGone) {
        lastError = `POST_DELETE_HEAD_STATUS=${head.kind}`;
      }
    } catch (err: unknown) {
      lastError = err instanceof Error ? err.message : String(err);
    }

    if (!verifiedGone && rec.provider === 'R2') {
      try {
        await this.prisma.mediaR2OrphanCleanup.create({
          data: {
            storageKey: rec.key,
            reason: orphanReason,
            status: 'PENDING',
            lastError: lastError ? lastError.slice(0, 1000) : null,
          },
        });
      } catch (orphanErr: unknown) {
        this.logger.error(
          `Failed recording R2 orphan cleanup for ${rec.key}: ${String(orphanErr)}`,
        );
      }
    }

    return verifiedGone;
  }

  private buildResult(
    operationUuid: string | null,
    items: AdoptedAssetItemResult[],
  ): AdoptFromSchoolResult {
    const mapping: Record<string, string> = {};
    let adopted = 0;
    let reused = 0;
    let alreadyPlatform = 0;

    for (const item of items) {
      mapping[item.sourceUuid] = item.targetUuid;
      if (item.status === 'ADOPTED') adopted++;
      else if (item.status === 'REUSED') reused++;
      else alreadyPlatform++;
    }

    return {
      operationUuid,
      mapping,
      summary: { adopted, reused, alreadyPlatform },
      items,
    };
  }
}

