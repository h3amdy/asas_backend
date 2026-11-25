// src/public/media/public-media.controller.ts
import {
  Controller,
  Get,
  Param,
  Query,
  Res,
  Headers,
  NotFoundException,
  ServiceUnavailableException,
  UseGuards,
  Logger,
  Optional,
} from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { Response } from 'express';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../../shared/media/storage.service';
import { sendLocalFile } from '../../shared/media/local-file-response.helper';
import { R2StorageProvider } from '../../shared/media/r2-storage.provider';
import { VideoMediaConfig } from '../../shared/media/video-media.config';
import {
  resolveFlatR2Variant,
  resolvePlayableOriginalR2,
  ResolvedFlatVariant,
} from '../../shared/media/video-delivery.helper';
import { isOriginalMimePlayable } from '../../shared/media/media-magic-bytes';
import { PresignedUrlCache } from './presigned-url-cache';

/** نسخ الصور المسموحة للشعارات العامة (تطابق سياسة IMAGE في download-url) */
const PUBLIC_LOGO_VARIANTS = ['original', 'medium', 'small', 'thumb'];

/**
 * 📥 Public Media Controller
 *
 * GET /public/media/:uuid — Download a public media file (school logos only)
 *
 * ⚠️ No authentication required — but scoped to assets
 * that are actively used as school logos.
 * B2: الشعارات المخزّنة في R2 تُوجَّه بـ 302 إلى رابط موقّع (لا تمرّ عبر الخادم).
 */
@Controller('public/media')
export class PublicMediaController {
  private readonly logger = new Logger(PublicMediaController.name);
  private readonly urlCache = new PresignedUrlCache();
  private readonly videoConfig: VideoMediaConfig;
  private readonly r2Storage: R2StorageProvider;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    @Optional() videoConfig?: VideoMediaConfig,
    @Optional() r2Storage?: R2StorageProvider,
  ) {
    this.videoConfig = videoConfig ?? new VideoMediaConfig();
    this.r2Storage = r2Storage ?? new R2StorageProvider(this.videoConfig);
  }

  @Get(':uuid')
  // SEC-MEDIA-06: حد سخي لكل IP (طلاب مدرسة كاملة قد يشتركون في IP واحد عبر Wi-Fi)
  @UseGuards(ThrottlerGuard)
  @Throttle({
    short: { ttl: 60_000, limit: 300 },
    long: { ttl: 3_600_000, limit: 3_000 },
  })
  async download(
    @Param('uuid') uuid: string,
    @Query('variant') variant: string | undefined,
    @Headers('range') rangeHeader: string | undefined,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res() res: Response,
  ) {
    // 1. Find the asset
    const asset = await this.prisma.mediaAsset.findFirst({
      where: { uuid, isDeleted: false },
    });
    if (!asset) throw new NotFoundException('ASSET_NOT_FOUND');
    // SEC-MEDIA-03: لا يُنشر للعامة إلا الصور
    if (asset.kind !== 'IMAGE') throw new NotFoundException('ASSET_NOT_PUBLIC');

    // 2. Verify asset is used as a school logo (security check)
    const school = await this.prisma.school.findFirst({
      where: { logoMediaAssetId: asset.id, isDeleted: false },
    });
    if (!school) {
      throw new NotFoundException('ASSET_NOT_PUBLIC');
    }

    // M4: منع تقديم أصول لم يتحقق من أصلها أو فشل التحقق منها على المسار العام
    if (
      asset.originalStatus === 'LEGACY_UNVERIFIED' ||
      asset.originalStatus === 'ORIGINAL_FAILED' ||
      (asset.originalStatus === 'UPLOADING' &&
        String(asset.processingStatus) !== 'DONE')
    ) {
      throw new NotFoundException('ASSET_NOT_READY');
    }

    // 3. Resolve variant
    const selectedVariant =
      variant || (asset.kind === 'IMAGE' ? 'medium' : 'low');

    // B2 + M4: الشعار على R2 ← 302 إلى رابط موقّع (أو fallback للأصل القابل للعرض عند الجاهزية المبكرة)
    if (asset.storageProvider === 'R2') {
      await this.redirectToR2(res, asset, selectedVariant, ifNoneMatch);
      return;
    }

    if (!asset.variantsJson) throw new NotFoundException('VARIANTS_NOT_READY');

    let variants: Record<
      string,
      {
        storage_key?: string;
        etag?: string;
        content_type?: string;
      }
    >;
    try {
      const parsed = JSON.parse(asset.variantsJson) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new NotFoundException('VARIANT_NOT_FOUND');
      }
      variants = parsed as typeof variants;
    } catch (err) {
      if (err instanceof NotFoundException) throw err;
      throw new NotFoundException('VARIANT_NOT_FOUND');
    }
    const variantData =
      variants[selectedVariant] || variants['medium'] || variants['original'];
    if (!variantData || !variantData.storage_key) {
      throw new NotFoundException('VARIANT_NOT_FOUND');
    }

    const effectiveContentType = variantData.content_type || asset.contentType;
    if (!this.isPlayablePublicImageMime(effectiveContentType)) {
      throw new NotFoundException('VARIANT_NOT_PLAYABLE');
    }
    if (
      variantData === variants['original'] &&
      asset.originalStatus === 'ORIGINAL_STORED' &&
      asset.isOriginalPlayable === false
    ) {
      throw new NotFoundException('VARIANT_NOT_PLAYABLE');
    }

    // 4. Check ETag (304 Not Modified)
    if (ifNoneMatch && variantData.etag && ifNoneMatch === variantData.etag) {
      res.status(304).end();
      return;
    }

    // 5. Check file exists
    const exists = await this.storage.fileExists(variantData.storage_key);
    if (!exists) throw new NotFoundException('FILE_NOT_FOUND');

    const fileSize = await this.storage.getFileSize(variantData.storage_key);

    // 6. Common headers
    if (variantData.etag) res.setHeader('ETag', variantData.etag);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', effectiveContentType);
    res.setHeader('Cache-Control', 'public, max-age=604800'); // 7 days — public cache

    // 7. SEC-MEDIA-05: Range مُقلَّص لحجم الملف + pipeline آمن
    await sendLocalFile(res, {
      fileSize,
      rangeHeader,
      openStream: (start, end) =>
        this.storage.getReadStream(variantData.storage_key!, start, end),
      logLabel: `public-media:${uuid}`,
    });
  }

  private isPlayablePublicImageMime(
    contentType: string | null | undefined,
  ): boolean {
    if (!contentType) return false;
    const normalized = contentType.trim().toLowerCase();
    return (
      normalized.startsWith('image/') &&
      isOriginalMimePlayable(normalized, 'IMAGE')
    );
  }

  /**
   * B2 + M4 — توجيه شعار مخزّن في R2:
   *  - نفس سياسة النسخ في download-url (الافتراضي medium مع fallback إلى original القابل للعرض).
   *  - نسخة غير معروفة ← الافتراضي (كسلوك المسار المحلي)، وأي خطأ آخر ← 404 عام.
   *  - يحجب الصور غير القابلة للعرض المباشر (heic/tiff/avif/svg) في جميع الحالات.
   *  - 304 عند تطابق ETag، وإلا 302 مع Cache-Control قصير أقل من صلاحية الرابط.
   */
  private async redirectToR2(
    res: Response,
    asset: {
      uuid: string;
      kind: string;
      variantsJson: string | null;
      originalStatus?: string | null;
      isOriginalPlayable?: boolean | null;
      originalStorageKey?: string | null;
      originalSha256?: string | null;
      originalSizeBytes?: bigint | number | null;
      originalContentType?: string | null;
      contentType?: string;
      etag?: string | null;
    },
    requestedVariant: string,
    ifNoneMatch: string | undefined,
  ): Promise<void> {
    const variantName = PUBLIC_LOGO_VARIANTS.includes(requestedVariant)
      ? requestedVariant
      : undefined;

    let resolved: ResolvedFlatVariant | null = null;
    if (asset.variantsJson && asset.variantsJson.trim() !== '') {
      try {
        resolved = resolveFlatR2Variant(
          'IMAGE',
          asset.variantsJson,
          variantName,
        );
      } catch {
        resolved = null;
      }
    }

    if (resolved) {
      if (
        !this.isPlayablePublicImageMime(resolved.contentType) ||
        (resolved.variant === 'original' &&
          asset.originalStatus === 'ORIGINAL_STORED' &&
          asset.isOriginalPlayable === false)
      ) {
        throw new NotFoundException('VARIANT_NOT_PLAYABLE');
      }
    } else {
      const fallbackOriginal = resolvePlayableOriginalR2(asset);
      if (
        !fallbackOriginal ||
        !this.isPlayablePublicImageMime(fallbackOriginal.contentType)
      ) {
        throw new NotFoundException('VARIANT_NOT_FOUND');
      }
      resolved = fallbackOriginal;
    }

    if (resolved.etag && ifNoneMatch && ifNoneMatch === resolved.etag) {
      res.status(304).end();
      return;
    }

    const cacheKey = `${asset.uuid}:${resolved.variant}:${resolved.etag ?? resolved.sha256}`;
    let signed = this.urlCache.get(cacheKey);
    if (!signed) {
      try {
        signed = await this.r2Storage.getPresignedGetUrl(
          resolved.storageKey,
          this.videoConfig.r2PresignedGetTtlSeconds,
        );
      } catch (err) {
        // ⚠️ لا نسجّل المفتاح ولا الرابط
        this.logger.error(
          `☁️ [PublicMedia] تعذّر توليد رابط R2 للشعار ${asset.uuid}: ${(err as Error).name}`,
        );
        throw new ServiceUnavailableException('STORAGE_PROVIDER_UNAVAILABLE');
      }
      this.urlCache.set(cacheKey, signed);
    }

    const remainingSec = Math.floor(
      (signed.expiresAt.getTime() - Date.now()) / 1000,
    );
    const maxAge = Math.max(0, Math.min(300, remainingSec - 60));
    if (resolved.etag) res.setHeader('ETag', resolved.etag);
    res.setHeader('Cache-Control', `public, max-age=${maxAge}`);
    res.redirect(302, signed.url);
  }
}
