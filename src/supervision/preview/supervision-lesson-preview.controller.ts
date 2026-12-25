// src/supervision/preview/supervision-lesson-preview.controller.ts
import {
  ConflictException,
  Controller,
  Get,
  Headers,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { sendLocalFile } from '../../shared/media/local-file-response.helper';
import { StorageService } from '../../shared/media/storage.service';
import { SupervisionJwtAuthGuard } from '../auth/guards/supervision-jwt-auth.guard';
import { SupervisionUserThrottlerGuard } from '../auth/guards/supervision-user-throttler.guard';
import { SupervisionAuthenticatedActor } from '../scope/supervision-scope.types';
import { SupervisionLessonPreviewService } from './supervision-lesson-preview.service';

interface SupervisionRequest {
  supervisionActor: SupervisionAuthenticatedActor;
}

/**
 * قائمة الأنواع الآمنة فقط للعرض المباشر (Inline) على نفس نطاق البوابة.
 * تستبعد صراحةً SVG وHTML وXML وأي محتوى قابل لتنفيذ سكربتات (XSS).
 */
export const SAFE_INLINE_MEDIA_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
  'audio/mpeg',
  'audio/mp4',
  'audio/ogg',
  'audio/opus',
  'audio/webm',
  'audio/wav',
  'audio/aac',
  'video/mp4',
  'video/webm',
  'video/ogg',
  'application/pdf',
]);

export function resolveSafeMediaResponseHeaders(
  rawContentType: string | null | undefined,
  assetUuid: string,
): {
  contentType: string;
  contentDisposition: string;
  csp: string;
} {
  const normalized = (rawContentType ?? '').split(';')[0].trim().toLowerCase();
  const isSafeInline = SAFE_INLINE_MEDIA_MIME_TYPES.has(normalized);
  if (isSafeInline) {
    return {
      contentType: normalized,
      contentDisposition: 'inline',
      csp: "default-src 'none'; sandbox",
    };
  }
  return {
    contentType: 'application/octet-stream',
    contentDisposition: `attachment; filename="media-${assetUuid}.bin"`,
    csp: "default-src 'none'; sandbox",
  };
}

@Controller('supervision/lessons')
@UseGuards(SupervisionJwtAuthGuard)
export class SupervisionLessonPreviewController {
  constructor(
    private readonly previewService: SupervisionLessonPreviewService,
    private readonly storage: StorageService,
  ) {}

  /** الشاشة 5: معاينة الدرس قراءة فقط (الشرح + الأسئلة في قائمة واحدة) */
  @Get(':lessonUuid/preview')
  getLessonPreview(
    @Req() req: SupervisionRequest,
    @Param('lessonUuid', new ParseUUIDPipe()) lessonUuid: string,
  ) {
    return this.previewService.getLessonPreview(req.supervisionActor, lessonUuid);
  }

  /** البيانات الوصفية المعقمة لأصل وسائط داخل الدرس (بالتحقق الثلاثي) */
  @Get(':lessonUuid/media/:assetUuid/meta')
  getMediaMeta(
    @Req() req: SupervisionRequest,
    @Param('lessonUuid', new ParseUUIDPipe()) lessonUuid: string,
    @Param('assetUuid', new ParseUUIDPipe()) assetUuid: string,
  ) {
    return this.previewService.getLessonMediaMeta(
      req.supervisionActor,
      lessonUuid,
      assetUuid,
    );
  }

  /** إصدار رابط Presigned R2 مؤقت لأصل وسائط داخل الدرس (180/min، 1200/hour) */
  @Get(':lessonUuid/media/:assetUuid/download-url')
  @UseGuards(SupervisionUserThrottlerGuard)
  @Throttle({
    short: { ttl: 60000, limit: 180 },
    long: { ttl: 3600000, limit: 1200 },
  })
  getMediaDownloadUrl(
    @Req() req: SupervisionRequest,
    @Param('lessonUuid', new ParseUUIDPipe()) lessonUuid: string,
    @Param('assetUuid', new ParseUUIDPipe()) assetUuid: string,
    @Query('variant') variant?: string,
    @Query('quality') quality?: string,
  ) {
    return this.previewService.getLessonMediaDownloadUrl(
      req.supervisionActor,
      lessonUuid,
      assetUuid,
      variant || quality,
    );
  }

  /** بث مباشر للملفات المحلية LOCAL فقط (ويرفض R2 بـ 409 USE_DOWNLOAD_URL) */
  @Get(':lessonUuid/media/:assetUuid')
  async streamLocalMedia(
    @Req() req: SupervisionRequest,
    @Param('lessonUuid', new ParseUUIDPipe()) lessonUuid: string,
    @Param('assetUuid', new ParseUUIDPipe()) assetUuid: string,
    @Query('variant') variant: string | undefined,
    @Headers('range') rangeHeader: string | undefined,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res() res: Response,
  ) {
    const { asset, resolved } =
      await this.previewService.resolveLessonLocalMediaVariant(
        req.supervisionActor,
        lessonUuid,
        assetUuid,
        variant,
      );

    if (asset.storageProvider === 'R2') {
      throw new ConflictException({
        error: 'USE_DOWNLOAD_URL',
        download_url_endpoint: `/api/v1/supervision/lessons/${lessonUuid}/media/${asset.uuid}/download-url`,
      });
    }

    if (ifNoneMatch && ifNoneMatch === resolved.etag) {
      res.status(304).end();
      return;
    }

    const exists = await this.storage.fileExists(resolved.storageKey);
    if (!exists) {
      throw new NotFoundException('FILE_NOT_FOUND');
    }

    const fileSize = await this.storage.getFileSize(resolved.storageKey);
    const safeHeaders = resolveSafeMediaResponseHeaders(
      resolved.contentType,
      asset.uuid,
    );
    res.setHeader('ETag', resolved.etag);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', safeHeaders.contentType);
    res.setHeader('Content-Disposition', safeHeaders.contentDisposition);
    res.setHeader('Content-Security-Policy', safeHeaders.csp);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=3600');

    await sendLocalFile(res, {
      fileSize,
      rangeHeader,
      openStream: (start, end) =>
        this.storage.getReadStream(resolved.storageKey, start, end),
      logLabel: `supervision-lesson-media:${lessonUuid}:${assetUuid}`,
    });
  }
}
