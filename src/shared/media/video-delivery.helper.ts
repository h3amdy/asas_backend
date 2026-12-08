// src/shared/media/video-delivery.helper.ts
// ═══════════════════════════════════════════════════════════════
// 🎬 VIDEO P4-5b — دوال التسليم المشتركة (حالة المعالجة، تنقية النسخ، والروابط الموقّعة)
// مرجع: docs/features/video/06-VIDEO-API-001.md (§3.4, §3.5, §7, §8)
//        docs/features/video/10-VIDEO-BACKEND-IMPLEMENTATION-PLAN.md (v1.2 §4.3)
// ═══════════════════════════════════════════════════════════════

import { BadRequestException, ConflictException, Logger } from '@nestjs/common';
import { MediaAsset } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  JobStepState,
  parseJobStepState,
} from './queue/media-job-queue.service';
import { R2StorageProvider } from './r2-storage.provider';
import { VideoMediaConfig } from './video-media.config';
import {
  parseVariantsManifest,
  TranscodeJobPayload,
} from './worker/video-transcode.processor';

export interface SanitizedVariantMeta {
  etag: string | null;
  size_bytes: number;
  sha256?: string;
  content_type: string;
  width?: number;
  height?: number;
}

export interface MediaAssetStatusResponse {
  asset_uuid: string;
  kind: string;
  processing_status: string;
  original_status?: string;
  original_playable?: boolean;
  variants_status?: string;
  variants_ready: string[];
  variants_planned: string[];
  preferred_variant: string | null;
  duration_sec: number | null;
  error_code: string | null;
}

function buildAssetOriginalStatusFields(
  asset: MediaAsset,
): Pick<
  MediaAssetStatusResponse,
  'original_status' | 'original_playable' | 'variants_status'
> {
  const effectiveOriginalStatus =
    typeof asset.originalStatus === 'string'
      ? String(asset.processingStatus) === 'DONE' &&
        asset.originalStatus === 'UPLOADING'
        ? 'LEGACY_UNVERIFIED'
        : asset.originalStatus
      : undefined;

  return {
    ...(effectiveOriginalStatus !== undefined
      ? { original_status: effectiveOriginalStatus }
      : {}),
    ...(typeof asset.isOriginalPlayable === 'boolean'
      ? { original_playable: asset.isOriginalPlayable }
      : {}),
    ...(typeof asset.variantsStatus === 'string'
      ? { variants_status: asset.variantsStatus }
      : {}),
  };
}

export interface MediaDownloadUrlResponse {
  url: string;
  expires_at: string;
  variant: string;
  size_bytes: number;
  sha256: string;
  etag: string | null;
  content_type: string;
  is_original_fallback: boolean;
}

/**
 * M4 (v1.8 §3.3.ب): إسقاط حتمي موحّد (Version-Independent Legacy Projection) من الحالة الثلاثية
 * (`originalStatus` + `isOriginalPlayable` + `variantsStatus`) إلى `processing_status` التاريخي.
 */
export function projectLegacyProcessingStatus(
  asset: { kind: string; processingStatus: string } & Partial<
    Pick<MediaAsset, 'originalStatus' | 'isOriginalPlayable' | 'variantsStatus'>
  >,
): string {
  const rawStatus = String(asset.processingStatus);
  const kind = String(asset.kind).toUpperCase();
  const origStatus =
    typeof asset.originalStatus === 'string' ? asset.originalStatus : undefined;
  const variantsStatus =
    typeof asset.variantsStatus === 'string' ? asset.variantsStatus : undefined;
  const playable = asset.isOriginalPlayable === true;

  if (
    !origStatus ||
    origStatus === 'UPLOADING' ||
    origStatus === 'LEGACY_UNVERIFIED'
  ) {
    return rawStatus;
  }

  if (origStatus === 'ORIGINAL_FAILED') {
    return 'ERROR';
  }

  if (origStatus === 'LEGACY_PROCESSED_ONLY') {
    if (variantsStatus === 'VARIANTS_READY') return 'DONE';
    return rawStatus;
  }

  if (origStatus === 'ORIGINAL_STORED') {
    if (kind === 'VIDEO') {
      if (variantsStatus === 'NOT_REQUIRED' && playable) return 'DONE';
      if (variantsStatus === 'VARIANTS_READY') return 'DONE';
      if (variantsStatus === 'FAILED') return 'ERROR';
      if (
        variantsStatus === 'QUEUED' ||
        variantsStatus === 'PROCESSING' ||
        variantsStatus === 'PARTIAL_READY'
      ) {
        return 'PROCESSING';
      }
      if (variantsStatus === 'PENDING') {
        return rawStatus === 'ERROR' ? 'ERROR' : 'PROCESSING';
      }
      return rawStatus;
    }

    // IMAGE / AUDIO / DOCUMENT
    if (playable) {
      if (
        variantsStatus === 'NOT_REQUIRED' ||
        variantsStatus === 'VARIANTS_READY' ||
        variantsStatus === 'FAILED'
      ) {
        return 'DONE';
      }
      if (
        variantsStatus === 'QUEUED' ||
        variantsStatus === 'PROCESSING' ||
        variantsStatus === 'PARTIAL_READY'
      ) {
        return 'PROCESSING';
      }
      return rawStatus;
    }

    // IMAGE / AUDIO / DOCUMENT مع isOriginalPlayable = false
    if (variantsStatus === 'VARIANTS_READY') return 'DONE';
    if (variantsStatus === 'FAILED') return 'ERROR';
    if (
      variantsStatus === 'QUEUED' ||
      variantsStatus === 'PROCESSING' ||
      variantsStatus === 'PARTIAL_READY'
    ) {
      return 'PROCESSING';
    }
    if (variantsStatus === 'PENDING') {
      return rawStatus === 'ERROR' ? 'ERROR' : 'PROCESSING';
    }
    return rawStatus;
  }

  return rawStatus;
}

/**
 * يستخرج قائمة الجودات والبيانات الوصفية الآمنة للعميل من variants_json
 * مع تجريد كافة المسارات الداخلية (storage_key, source, verified_at) بالكامل.
 */
export function buildSanitizedVariantsMap(
  kind: string,
  variantsJson: string | null,
): Record<string, SanitizedVariantMeta> {
  if (!variantsJson) return {};

  if (kind === 'VIDEO') {
    const manifest = parseVariantsManifest(variantsJson);
    if (!manifest) return {};

    const clientVariants: Record<string, SanitizedVariantMeta> = {};
    for (const [tier, rec] of Object.entries(manifest.variants)) {
      if (rec && rec.status === 'VERIFIED') {
        clientVariants[tier] = {
          etag: rec.etag ?? null,
          size_bytes: rec.size_bytes,
          sha256: rec.sha256,
          content_type: 'video/mp4',
          width: rec.width,
          height: rec.height,
        };
      }
    }

    if (manifest.thumb && manifest.thumb.status === 'VERIFIED') {
      clientVariants.thumb = {
        etag: manifest.thumb.etag ?? null,
        size_bytes: manifest.thumb.size_bytes,
        sha256: manifest.thumb.sha256,
        content_type: 'image/webp',
      };
    }

    return clientVariants;
  }

  try {
    const parsed = JSON.parse(variantsJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }

    const clientVariants: Record<string, SanitizedVariantMeta> = {};
    for (const [key, val] of Object.entries(parsed)) {
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        const v = val as Record<string, unknown>;
        clientVariants[key] = {
          etag: typeof v.etag === 'string' ? v.etag : null,
          size_bytes: typeof v.size_bytes === 'number' ? v.size_bytes : 0,
          ...(typeof v.sha256 === 'string' ? { sha256: v.sha256 } : {}),
          content_type:
            typeof v.content_type === 'string' ? v.content_type : '',
          width: typeof v.width === 'number' ? v.width : undefined,
          height: typeof v.height === 'number' ? v.height : undefined,
        };
      }
    }
    return clientVariants;
  } catch {
    return {};
  }
}

/**
 * يستخرج رمز خطأ نظيف وآمن للعرض من رسالة خطأ المهمة دون تسريب أي مسارات داخلية.
 */
function extractSafeErrorCode(lastError: string | null | undefined): string {
  if (!lastError) return 'TRANSCODE_FAILED';
  const bracketMatch = lastError.match(/\[([A-Z0-9_]{3,64})\]/);
  if (bracketMatch?.[1]) {
    return bracketMatch[1];
  }
  const codeMatch = lastError.match(/^([A-Z0-9_]{3,64}):/);
  if (codeMatch?.[1]) {
    return codeMatch[1];
  }
  return 'TRANSCODE_FAILED';
}

/**
 * يبني استجابة GET /{school|platform}/media/:uuid/status بدون أي مفاتيح تخزين داخلية.
 */
export async function buildMediaAssetStatusResponse(
  prisma: PrismaService,
  asset: MediaAsset,
): Promise<MediaAssetStatusResponse> {
  const projectedStatus = projectLegacyProcessingStatus(asset);

  if (String(asset.kind) !== 'VIDEO') {
    const sanitized = buildSanitizedVariantsMap(asset.kind, asset.variantsJson);
    const keys = Object.keys(sanitized);
    return {
      asset_uuid: asset.uuid,
      kind: asset.kind,
      processing_status: projectedStatus,
      ...buildAssetOriginalStatusFields(asset),
      variants_ready: keys,
      variants_planned: keys,
      preferred_variant: asset.preferredVariant ?? null,
      duration_sec: asset.durationSec ?? null,
      error_code: projectedStatus === 'ERROR' ? 'PROCESSING_FAILED' : null,
    };
  }

  if (asset.variantsJson && asset.variantsJson.trim() !== '') {
    const manifest = parseVariantsManifest(asset.variantsJson);
    const planned = manifest.quality_ladder.map((h) => `${h}p`);
    const ready = Object.entries(manifest.variants)
      .filter(([, rec]) => rec?.status === 'VERIFIED')
      .map(([tier]) => tier);

    let errorCode: string | null = null;
    if (projectedStatus === 'ERROR') {
      const latestErrJob = await prisma.mediaProcessingJob.findFirst({
        where: {
          mediaAssetId: asset.id,
          jobType: 'TRANSCODE_VIDEO',
        },
        orderBy: { id: 'desc' },
        select: { lastError: true },
      });
      errorCode = extractSafeErrorCode(latestErrJob?.lastError);
    }

    return {
      asset_uuid: asset.uuid,
      kind: asset.kind,
      processing_status: projectedStatus,
      ...buildAssetOriginalStatusFields(asset),
      variants_ready: ready,
      variants_planned: planned,
      preferred_variant:
        asset.preferredVariant ?? manifest.preferred_variant ?? null,
      duration_sec: asset.durationSec ?? null,
      error_code: errorCode,
    };
  }

  // أثناء PENDING / PROCESSING / ERROR قبل كتابة variants_json النهائي: نقرأ التقدم من أحدث مهمة TRANSCODE_VIDEO
  const latestJob = await prisma.mediaProcessingJob.findFirst({
    where: {
      mediaAssetId: asset.id,
      jobType: 'TRANSCODE_VIDEO',
    },
    orderBy: { id: 'desc' },
    select: {
      payloadJson: true,
      stepStateJson: true,
      lastError: true,
    },
  });

  let variantsPlanned: string[] = [];
  if (latestJob?.payloadJson) {
    try {
      const payload = JSON.parse(latestJob.payloadJson) as TranscodeJobPayload;
      if (Array.isArray(payload.qualityLadder)) {
        variantsPlanned = payload.qualityLadder.map((h) => `${h}p`);
      }
    } catch {
      variantsPlanned = [];
    }
  }

  const stepState = parseJobStepState(
    latestJob?.stepStateJson ?? null,
  ) as JobStepState & {
    variants?: Record<string, string | boolean>;
  };
  const verifiedMap: Record<string, string | boolean> =
    stepState.variants_verified ?? stepState.variants ?? {};
  const variantsReady = Object.entries(verifiedMap)
    .filter(([, val]) => val === true || val === 'VERIFIED')
    .map(([tier]) => tier);

  const errorCode =
    projectedStatus === 'ERROR'
      ? extractSafeErrorCode(latestJob?.lastError)
      : null;

  return {
    asset_uuid: asset.uuid,
    kind: asset.kind,
    processing_status: projectedStatus,
    ...buildAssetOriginalStatusFields(asset),
    variants_ready: variantsReady,
    variants_planned: variantsPlanned,
    preferred_variant: asset.preferredVariant ?? null,
    duration_sec: asset.durationSec ?? null,
    error_code: errorCode,
  };
}

/**
 * سياسة نسخ الأنواع غير الفيديو (صور/صوت/وثائق) عند تقديمها من R2.
 * - allowed: النسخ المسموح طلبها.
 * - defaultVariant: يطابق افتراضيات مسار التنزيل المباشر الحالي.
 * - fallbackToOriginal: إن لم تتوفر النسخة المطلوبة نقدّم original (مثل السلوك المحلي).
 */
const FLAT_VARIANT_POLICY: Record<
  string,
  { allowed: string[]; defaultVariant: string; fallbackToOriginal: boolean }
> = {
  IMAGE: {
    allowed: ['original', 'medium', 'small', 'thumb'],
    defaultVariant: 'medium',
    fallbackToOriginal: true,
  },
  AUDIO: {
    allowed: ['original', 'low'],
    defaultVariant: 'low',
    fallbackToOriginal: true,
  },
  DOCUMENT: {
    allowed: ['original'],
    defaultVariant: 'original',
    fallbackToOriginal: false,
  },
};

/**
 * توافق خلفي مقصود مع الإصدارات القديمة غير المحدَّثة من التطبيقات:
 * تُطبع `'thumbnail'` و`'large'` لنوع IMAGE فقط إلى `'medium'` لأن `'medium'` مضمونة
 * التوليد في كل الأصول (بما فيها الأصول الأقدم التي قد لا تملك `'thumb'`)، وبذلك
 * تُرجع استجابة موثقة (`is_original_fallback: false`) يخزنها `DownloadWorker` القديم
 * تحت اسم النسخة التي طلبها كـ `READY` دون تلويث كاش `'original'` أو فشل `INVALID_VARIANT`.
 * (في المقابل يطبع العميل الجديد `'thumbnail'` إلى `'thumb'` لتفعيل Smart Fallback المحلي).
 */
const LEGACY_IMAGE_VARIANT_ALIASES: Record<string, string> = {
  thumbnail: 'medium',
  large: 'medium',
};

function normalizeFlatRequestedVariant(
  kind: string,
  requestedVariant?: string,
): string {
  const trimmed = (requestedVariant ?? '').trim();
  if (!trimmed) return '';
  if (kind === 'IMAGE') {
    return LEGACY_IMAGE_VARIANT_ALIASES[trimmed.toLowerCase()] ?? trimmed;
  }
  return trimmed;
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

export interface ResolvedFlatVariant {
  variant: string;
  storageKey: string;
  sizeBytes: number;
  sha256: string;
  etag: string | null;
  contentType: string;
}

/**
 * يحدد النسخة المطلوب تقديمها من variants_json المسطح (original/medium/small/low/thumb)
 * لأصل غير فيديو مخزّن على R2.
 *
 * لا تُعتبر النسخة متاحة إلا إذا كانت status = 'VERIFIED' ولها storage_key و sha256 و size_bytes،
 * أي أنها رُفعت إلى R2 وتم التحقق من بصمتها فعلاً.
 */
export function resolveFlatR2Variant(
  kind: string,
  variantsJson: string,
  requestedVariant?: string,
): ResolvedFlatVariant {
  const policy = FLAT_VARIANT_POLICY[kind];
  if (!policy) {
    throw new BadRequestException({
      error: 'UNSUPPORTED_KIND',
      message: 'نوع الوسيط غير مدعوم في التنزيل عبر الرابط الموقّع',
    });
  }

  let parsed: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(variantsJson) as unknown;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      parsed = raw as Record<string, unknown>;
    }
  } catch {
    parsed = {};
  }

  const verified: Record<string, ResolvedFlatVariant> = {};
  for (const name of policy.allowed) {
    const rec = parsed[name];
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue;
    const v = rec as Record<string, unknown>;
    if (
      v.status === 'VERIFIED' &&
      typeof v.storage_key === 'string' &&
      v.storage_key.length > 0 &&
      typeof v.sha256 === 'string' &&
      SHA256_HEX_RE.test(v.sha256) &&
      typeof v.size_bytes === 'number' &&
      v.size_bytes > 0
    ) {
      verified[name] = {
        variant: name,
        storageKey: v.storage_key,
        sizeBytes: v.size_bytes,
        sha256: v.sha256.toLowerCase(),
        etag: typeof v.etag === 'string' ? v.etag : null,
        contentType:
          typeof v.content_type === 'string' && v.content_type
            ? v.content_type
            : kind === 'DOCUMENT'
              ? 'application/pdf'
              : 'application/octet-stream',
      };
    }
  }

  const availableVariants = Object.keys(verified);
  if (availableVariants.length === 0) {
    throw new ConflictException({
      error: 'NOT_READY',
      message: 'لا توجد نسخ متحقق منها لهذا الملف بعد',
    });
  }

  const target =
    normalizeFlatRequestedVariant(kind, requestedVariant) || policy.defaultVariant;
  if (!policy.allowed.includes(target)) {
    throw new BadRequestException({
      error: 'INVALID_VARIANT',
      available_variants: availableVariants,
      message: `النسخة المطلوبة (${target}) غير مسموحة لهذا النوع من الملفات`,
    });
  }

  if (verified[target]) return verified[target];
  if (policy.fallbackToOriginal && verified.original) return verified.original;

  throw new BadRequestException({
    error: 'INVALID_VARIANT',
    available_variants: availableVariants,
    message: `النسخة المطلوبة (${target}) غير متوفرة لهذا الملف`,
  });
}

const DEFAULT_CONTENT_TYPE_BY_KIND: Record<string, string> = {
  IMAGE: 'application/octet-stream',
  AUDIO: 'application/octet-stream',
  DOCUMENT: 'application/pdf',
  VIDEO: 'video/mp4',
};

export interface PlayableOriginalAssetInput {
  kind: string;
  originalStatus?: string | null;
  isOriginalPlayable?: boolean | null;
  originalStorageKey?: string | null;
  originalSha256?: string | null;
  originalSizeBytes?: bigint | number | null;
  originalContentType?: string | null;
  contentType?: string | null;
  etag?: string | null;
}

/**
 * M4 (v1.8 §3.4.4): يرجع بيانات الأصل الخام المخزّن على R2 إذا وفقط إذا كان بحالة ORIGINAL_STORED
 * وقابل للتشغيل/العرض مباشرة (isOriginalPlayable = true) مع مفتاح وبصمة SHA-256 وحجم صالح.
 */
export function resolvePlayableOriginalR2(
  asset: PlayableOriginalAssetInput,
): ResolvedFlatVariant | null {
  if (asset.originalStatus !== 'ORIGINAL_STORED') return null;
  if (asset.isOriginalPlayable !== true) return null;

  const storageKey =
    typeof asset.originalStorageKey === 'string'
      ? asset.originalStorageKey.trim()
      : '';
  if (!storageKey) return null;

  const rawSha =
    typeof asset.originalSha256 === 'string' ? asset.originalSha256.trim() : '';
  if (!SHA256_HEX_RE.test(rawSha)) return null;

  const rawSize = asset.originalSizeBytes;
  const sizeBytes =
    typeof rawSize === 'bigint'
      ? Number(rawSize)
      : typeof rawSize === 'number'
        ? rawSize
        : 0;
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) return null;

  const kindUpper = String(asset.kind).toUpperCase();
  const contentType =
    (typeof asset.originalContentType === 'string' &&
    asset.originalContentType.trim()
      ? asset.originalContentType.trim()
      : '') ||
    (typeof asset.contentType === 'string' && asset.contentType.trim()
      ? asset.contentType.trim()
      : '') ||
    DEFAULT_CONTENT_TYPE_BY_KIND[kindUpper] ||
    'application/octet-stream';

  return {
    variant: 'original',
    storageKey,
    sizeBytes,
    sha256: rawSha.toLowerCase(),
    etag: typeof asset.etag === 'string' ? asset.etag : null,
    contentType,
  };
}

async function signAndBuildDownloadUrlResponse(params: {
  r2Storage: R2StorageProvider;
  ttlSec: number;
  storageKey: string;
  variant: string;
  sizeBytes: number;
  sha256: string;
  etag: string | null;
  contentType: string;
  isOriginalFallback: boolean;
  logger: Logger;
  actorLabel: string;
  assetUuid: string;
  kind: string;
}): Promise<MediaDownloadUrlResponse> {
  const signed = await params.r2Storage.getPresignedGetUrl(
    params.storageKey,
    params.ttlSec,
  );

  // ⚠️ قاعدة أمنية صارمة: لا نسجّل signed.url ولا storageKey في أي سجل أبداً
  params.logger.log(
    `🔗 [DownloadUrl] صدر رابط موقّع: actor=${params.actorLabel}, asset=${params.assetUuid}, kind=${params.kind}, variant=${params.variant}, fallback=${String(params.isOriginalFallback)}, ttl=${params.ttlSec}s`,
  );

  return {
    url: signed.url,
    expires_at: signed.expiresAt.toISOString(),
    variant: params.variant,
    size_bytes: params.sizeBytes,
    sha256: params.sha256,
    etag: params.etag,
    content_type: params.contentType,
    is_original_fallback: params.isOriginalFallback,
  };
}

/**
 * يبني استجابة GET /{school|platform}/media/:uuid/download-url?variant=...
 * مع تطبيق حراس الجاهزية والأصل القابل للتشغيل (M4 early original fallback) وتوليد رابط R2 موقّع.
 * يدعم جميع الأنواع: VIDEO (manifest متداخل) و IMAGE/AUDIO/DOCUMENT (variants_json مسطح).
 */
export async function generateMediaDownloadUrlResponse(params: {
  asset: MediaAsset;
  requestedVariant?: string;
  r2Storage: R2StorageProvider;
  videoConfig: VideoMediaConfig;
  logger: Logger;
  actorLabel: string;
}): Promise<MediaDownloadUrlResponse> {
  const {
    asset,
    requestedVariant,
    r2Storage,
    videoConfig,
    logger,
    actorLabel,
  } = params;

  if (asset.storageProvider !== 'R2') {
    throw new BadRequestException({
      error: 'DIRECT_STREAM_ASSET',
      message:
        'هذا الوسيط مخزّن محلياً ويُنزَّل عبر مسار التنزيل المباشر وليس عبر download-url',
    });
  }

  const isVideo = String(asset.kind) === 'VIDEO';
  const ttlSec = videoConfig.r2PresignedGetTtlSeconds;
  const trimmedReq = (requestedVariant ?? '').trim();
  const projectedStatus = projectLegacyProcessingStatus(asset);
  const playableOriginal = resolvePlayableOriginalR2(asset);
  const ALLOWED_VIDEO_TIERS = new Set(['360p', '480p', '720p']);

  if (!isVideo) {
    const kindStr = String(asset.kind);
    const policy = FLAT_VARIANT_POLICY[kindStr];
    if (!policy) {
      throw new BadRequestException({
        error: 'UNSUPPORTED_KIND',
        message: 'نوع الوسيط غير مدعوم في التنزيل عبر الرابط الموقّع',
      });
    }

    const effectiveReq = normalizeFlatRequestedVariant(kindStr, requestedVariant);

    if (asset.originalStatus === 'ORIGINAL_FAILED') {
      throw new ConflictException({
        error: 'NOT_READY',
        processing_status: projectedStatus,
        message: 'الملف لا يزال قيد المعالجة أو غير جاهز للتنزيل',
      });
    }

    const hasVariantsJson = Boolean(
      asset.variantsJson && asset.variantsJson.trim() !== '',
    );
    const canServeFlatVariants =
      String(asset.processingStatus) === 'DONE' ||
      asset.variantsStatus === 'VARIANTS_READY' ||
      asset.variantsStatus === 'NOT_REQUIRED' ||
      (asset.variantsStatus === 'FAILED' &&
        asset.originalStatus === 'ORIGINAL_STORED' &&
        asset.isOriginalPlayable === true);

    if (effectiveReq && !policy.allowed.includes(effectiveReq)) {
      if (canServeFlatVariants && hasVariantsJson) {
        resolveFlatR2Variant(kindStr, asset.variantsJson!, effectiveReq);
      }
      throw new BadRequestException({
        error: 'INVALID_VARIANT',
        available_variants: playableOriginal ? ['original'] : [],
        message: `النسخة المطلوبة (${effectiveReq}) غير مسموحة لهذا النوع من الملفات`,
      });
    }

    if (canServeFlatVariants && hasVariantsJson) {
      try {
        const resolved = resolveFlatR2Variant(
          kindStr,
          asset.variantsJson!,
          effectiveReq,
        );
        if (
          resolved.variant === 'original' &&
          asset.originalStatus === 'ORIGINAL_STORED' &&
          asset.isOriginalPlayable === false
        ) {
          throw new ConflictException({
            error: 'NOT_READY',
            processing_status: projectedStatus,
            message: 'الملف لا يزال قيد المعالجة أو غير جاهز للتنزيل',
          });
        }
        const isImplicitOriginalFallback =
          resolved.variant === 'original' &&
          effectiveReq !== 'original' &&
          policy.defaultVariant !== 'original';
        return signAndBuildDownloadUrlResponse({
          r2Storage,
          ttlSec,
          storageKey: resolved.storageKey,
          variant: resolved.variant,
          sizeBytes: resolved.sizeBytes,
          sha256: resolved.sha256,
          etag: resolved.etag,
          contentType: resolved.contentType,
          isOriginalFallback: isImplicitOriginalFallback,
          logger,
          actorLabel,
          assetUuid: asset.uuid,
          kind: kindStr,
        });
      } catch (err) {
        if (err instanceof BadRequestException) {
          const canFallback =
            playableOriginal !== null &&
            (effectiveReq === 'original' || policy.fallbackToOriginal);
          if (!canFallback) throw err;
        } else if (err instanceof ConflictException) {
          if (
            asset.originalStatus === 'ORIGINAL_STORED' &&
            asset.isOriginalPlayable === false
          ) {
            throw err;
          }
        } else {
          throw err;
        }
      }
    }

    const canServeNonVideoOriginalFallback =
      playableOriginal !== null &&
      (effectiveReq === '' ||
        effectiveReq === 'original' ||
        (policy.fallbackToOriginal && policy.allowed.includes(effectiveReq)));

    if (canServeNonVideoOriginalFallback && playableOriginal) {
      return signAndBuildDownloadUrlResponse({
        r2Storage,
        ttlSec,
        storageKey: playableOriginal.storageKey,
        variant: 'original',
        sizeBytes: playableOriginal.sizeBytes,
        sha256: playableOriginal.sha256,
        etag: playableOriginal.etag,
        contentType: playableOriginal.contentType,
        isOriginalFallback: true,
        logger,
        actorLabel,
        assetUuid: asset.uuid,
        kind: kindStr,
      });
    }

    throw new ConflictException({
      error: 'NOT_READY',
      processing_status: projectedStatus,
      message: 'الملف لا يزال قيد المعالجة أو غير جاهز للتنزيل',
    });
  }

  // VIDEO
  const allowVideoFallback = videoConfig.allowVideoOriginalFallback !== false;
  const canUseVideoOriginalFallback =
    allowVideoFallback && playableOriginal !== null;

  const rawManifest =
    asset.originalStatus !== 'ORIGINAL_FAILED' &&
    asset.variantsJson &&
    asset.variantsJson.trim() !== ''
      ? parseVariantsManifest(asset.variantsJson)
      : null;

  const canServeManifestVariants =
    asset.originalStatus !== 'ORIGINAL_FAILED' &&
    (String(asset.processingStatus) === 'DONE' ||
      asset.variantsStatus === 'VARIANTS_READY' ||
      asset.variantsStatus === 'PARTIAL_READY');

  const manifest = canServeManifestVariants ? rawManifest : null;

  const verifiedTiers = manifest
    ? Object.keys(manifest.variants).filter(
        (tier) => manifest.variants[tier]?.status === 'VERIFIED',
      )
    : [];
  const hasVerifiedThumb = Boolean(
    rawManifest && rawManifest.thumb?.status === 'VERIFIED',
  );

  const availableVariants: string[] = [
    ...verifiedTiers,
    ...(hasVerifiedThumb ? ['thumb'] : []),
    ...(canUseVideoOriginalFallback ? ['original'] : []),
  ];

  const signVideoOriginalFallback = () =>
    signAndBuildDownloadUrlResponse({
      r2Storage,
      ttlSec,
      storageKey: playableOriginal!.storageKey,
      variant: 'original',
      sizeBytes: playableOriginal!.sizeBytes,
      sha256: playableOriginal!.sha256,
      etag: playableOriginal!.etag,
      contentType: playableOriginal!.contentType || 'video/mp4',
      isOriginalFallback: true,
      logger,
      actorLabel,
      assetUuid: asset.uuid,
      kind: 'VIDEO',
    });

  if (trimmedReq === 'original') {
    if (canUseVideoOriginalFallback) {
      return signVideoOriginalFallback();
    }
    if (availableVariants.length > 0) {
      throw new BadRequestException({
        error: 'INVALID_VARIANT',
        available_variants: availableVariants,
        message: 'النسخة المطلوبة (original) غير متوفرة لهذا الفيديو',
      });
    }
    throw new ConflictException({
      error: 'NOT_READY',
      processing_status: projectedStatus,
      message: 'الفيديو لا يزال قيد المعالجة أو غير جاهز للتنزيل',
    });
  }

  if (trimmedReq === 'thumb') {
    if (hasVerifiedThumb && rawManifest?.thumb) {
      return signAndBuildDownloadUrlResponse({
        r2Storage,
        ttlSec,
        storageKey: rawManifest.thumb.storage_key,
        variant: 'thumb',
        sizeBytes: rawManifest.thumb.size_bytes,
        sha256: rawManifest.thumb.sha256,
        etag: rawManifest.thumb.etag ?? null,
        contentType: 'image/webp',
        isOriginalFallback: false,
        logger,
        actorLabel,
        assetUuid: asset.uuid,
        kind: 'VIDEO',
      });
    }
    const isTerminalVariantsState =
      String(asset.processingStatus) === 'DONE' ||
      asset.variantsStatus === 'VARIANTS_READY' ||
      asset.variantsStatus === 'FAILED';
    if (availableVariants.length > 0 && isTerminalVariantsState) {
      throw new BadRequestException({
        error: 'INVALID_VARIANT',
        available_variants: availableVariants,
        message: 'الصورة المصغّرة (thumb) غير متوفرة لهذا الفيديو',
      });
    }
    throw new ConflictException({
      error: 'NOT_READY',
      processing_status: projectedStatus,
      message: 'الفيديو لا يزال قيد المعالجة أو غير جاهز للتنزيل',
    });
  }

  if (trimmedReq !== '') {
    if (!ALLOWED_VIDEO_TIERS.has(trimmedReq)) {
      throw new BadRequestException({
        error: 'INVALID_VARIANT',
        available_variants: availableVariants,
        message: `الجودة المطلوبة (${trimmedReq}) غير متوفرة لهذا الفيديو`,
      });
    }
    const rec = manifest?.variants[trimmedReq];
    if (canServeManifestVariants && rec?.status === 'VERIFIED') {
      return signAndBuildDownloadUrlResponse({
        r2Storage,
        ttlSec,
        storageKey: rec.storage_key,
        variant: trimmedReq,
        sizeBytes: rec.size_bytes,
        sha256: rec.sha256,
        etag: rec.etag ?? null,
        contentType: 'video/mp4',
        isOriginalFallback: false,
        logger,
        actorLabel,
        assetUuid: asset.uuid,
        kind: 'VIDEO',
      });
    }
    if (verifiedTiers.length > 0) {
      throw new BadRequestException({
        error: 'INVALID_VARIANT',
        available_variants: availableVariants,
        message: `الجودة المطلوبة (${trimmedReq}) غير متوفرة لهذا الفيديو`,
      });
    }
    if (canUseVideoOriginalFallback) {
      return signVideoOriginalFallback();
    }
    throw new ConflictException({
      error: 'NOT_READY',
      processing_status: projectedStatus,
      message: 'الفيديو لا يزال قيد المعالجة أو غير جاهز للتنزيل',
    });
  }

  // الطلب الافتراضي (دون تحديد variant)
  if (canServeManifestVariants && manifest && verifiedTiers.length > 0) {
    const preferredFromAsset =
      asset.preferredVariant &&
      manifest.variants[asset.preferredVariant]?.status === 'VERIFIED'
        ? asset.preferredVariant
        : null;
    const preferredFromManifest =
      manifest.preferred_variant &&
      manifest.variants[manifest.preferred_variant]?.status === 'VERIFIED'
        ? manifest.preferred_variant
        : null;
    const targetVariant =
      preferredFromAsset || preferredFromManifest || verifiedTiers[0];
    const rec = manifest.variants[targetVariant];
    return signAndBuildDownloadUrlResponse({
      r2Storage,
      ttlSec,
      storageKey: rec.storage_key,
      variant: targetVariant,
      sizeBytes: rec.size_bytes,
      sha256: rec.sha256,
      etag: rec.etag ?? null,
      contentType: 'video/mp4',
      isOriginalFallback: false,
      logger,
      actorLabel,
      assetUuid: asset.uuid,
      kind: 'VIDEO',
    });
  }

  if (canUseVideoOriginalFallback) {
    return signVideoOriginalFallback();
  }

  throw new ConflictException({
    error: 'NOT_READY',
    processing_status: projectedStatus,
    message: 'الفيديو لا يزال قيد المعالجة أو غير جاهز للتنزيل',
  });
}

/**
 * حارس W-049 لنقاط التنزيل المباشر القديمة GET /{school|platform}/media/:uuid:
 * يرفض الأصول المخزنة على R2 بـ 409 USE_DOWNLOAD_URL مع إرشاد العميل إلى نقطة download-url.
 */
export function assertNotR2DirectStreamAsset(
  asset: Pick<MediaAsset, 'uuid' | 'storageProvider'>,
  endpointPrefix: '/school/media' | '/platform/media',
): void {
  if (asset.storageProvider === 'R2') {
    throw new ConflictException({
      error: 'USE_DOWNLOAD_URL',
      download_url_endpoint: `${endpointPrefix}/${asset.uuid}/download-url`,
    });
  }
}
