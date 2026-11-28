// src/shared/media/m4-delivery-and-projection.spec.ts
// ═══════════════════════════════════════════════════════════════
// 🧪 M4 — Legacy Projection + Early Original Fallback + Rollback Switch
// مرجع: docs/Media/MEDIA-PROCESSING-ARCH-001.md (v1.8 §3.3.ب, §3.4.4, §6 M4, §7.2)
// ═══════════════════════════════════════════════════════════════

import {
  BadRequestException,
  ConflictException,
  HttpException,
  Logger,
} from '@nestjs/common';
import { MediaAsset, MediaKind, ProcessingStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { R2StorageProvider } from './r2-storage.provider';
import {
  buildMediaAssetStatusResponse,
  generateMediaDownloadUrlResponse,
  projectLegacyProcessingStatus,
  resolvePlayableOriginalR2,
} from './video-delivery.helper';
import { VideoMediaConfig } from './video-media.config';

const SHA_ORIG = '1'.repeat(64);
const SHA_360 = '3'.repeat(64);
const SHA_480 = '4'.repeat(64);
const SHA_THUMB = '9'.repeat(64);

function makeAsset(over: Partial<MediaAsset>): MediaAsset {
  return {
    id: 400,
    uuid: '44444444-4444-4444-8444-444444444444',
    kind: MediaKind.VIDEO,
    storageProvider: 'R2',
    contentType: 'video/mp4',
    processingStatus: ProcessingStatus.PROCESSING,
    variantsJson: null,
    preferredVariant: null,
    durationSec: 45,
    originalStatus: 'ORIGINAL_STORED',
    isOriginalPlayable: true,
    variantsStatus: 'QUEUED',
    originalStorageKey: 'school/10/videos/v400/original.mp4',
    originalSha256: SHA_ORIG,
    originalSizeBytes: BigInt(12_345_678),
    originalContentType: 'video/mp4',
    etag: '"orig-etag"',
    ...over,
  } as unknown as MediaAsset;
}

async function captureHttpError(p: Promise<unknown>): Promise<HttpException> {
  try {
    await p;
  } catch (err) {
    if (err instanceof HttpException) return err;
    throw err;
  }
  throw new Error('Expected HttpException');
}

describe('M4 — projectLegacyProcessingStatus (جدول الحالات التسع v1.8 §3.3.ب)', () => {
  it('يطابق جميع الصفوف التسع المعتمدة بغض النظر عن إصدار التطبيق', () => {
    // 1. LEGACY_PROCESSED_ONLY + VARIANTS_READY (all kinds) -> DONE
    for (const kind of [
      MediaKind.IMAGE,
      MediaKind.AUDIO,
      MediaKind.DOCUMENT,
      MediaKind.VIDEO,
    ]) {
      expect(
        projectLegacyProcessingStatus({
          kind,
          processingStatus: ProcessingStatus.PENDING,
          originalStatus: 'LEGACY_PROCESSED_ONLY',
          isOriginalPlayable: false,
          variantsStatus: 'VARIANTS_READY',
        }),
      ).toBe('DONE');
    }

    // 2. IMAGE/AUDIO/DOCUMENT + ORIGINAL_STORED + playable=true + NOT_REQUIRED -> DONE
    expect(
      projectLegacyProcessingStatus({
        kind: MediaKind.DOCUMENT,
        processingStatus: ProcessingStatus.PENDING,
        originalStatus: 'ORIGINAL_STORED',
        isOriginalPlayable: true,
        variantsStatus: 'NOT_REQUIRED',
      }),
    ).toBe('DONE');

    // 3. IMAGE/AUDIO/DOCUMENT + ORIGINAL_STORED + playable=true + QUEUED/PROCESSING -> PROCESSING
    expect(
      projectLegacyProcessingStatus({
        kind: MediaKind.IMAGE,
        processingStatus: ProcessingStatus.DONE,
        originalStatus: 'ORIGINAL_STORED',
        isOriginalPlayable: true,
        variantsStatus: 'QUEUED',
      }),
    ).toBe('PROCESSING');
    expect(
      projectLegacyProcessingStatus({
        kind: MediaKind.AUDIO,
        processingStatus: ProcessingStatus.DONE,
        originalStatus: 'ORIGINAL_STORED',
        isOriginalPlayable: true,
        variantsStatus: 'PROCESSING',
      }),
    ).toBe('PROCESSING');

    // 4. IMAGE/AUDIO/DOCUMENT + ORIGINAL_STORED + playable=true + VARIANTS_READY -> DONE
    expect(
      projectLegacyProcessingStatus({
        kind: MediaKind.IMAGE,
        processingStatus: ProcessingStatus.PROCESSING,
        originalStatus: 'ORIGINAL_STORED',
        isOriginalPlayable: true,
        variantsStatus: 'VARIANTS_READY',
      }),
    ).toBe('DONE');

    // 5. IMAGE/AUDIO/DOCUMENT + ORIGINAL_STORED + playable=true + FAILED -> DONE (توافق خلفي مع العمل بالأصل)
    expect(
      projectLegacyProcessingStatus({
        kind: MediaKind.IMAGE,
        processingStatus: ProcessingStatus.ERROR,
        originalStatus: 'ORIGINAL_STORED',
        isOriginalPlayable: true,
        variantsStatus: 'FAILED',
      }),
    ).toBe('DONE');

    // 6. IMAGE/AUDIO/DOCUMENT + ORIGINAL_STORED + playable=false + QUEUED/PROCESSING/VARIANTS_READY/FAILED
    expect(
      projectLegacyProcessingStatus({
        kind: MediaKind.IMAGE, // HEIC
        processingStatus: ProcessingStatus.PENDING,
        originalStatus: 'ORIGINAL_STORED',
        isOriginalPlayable: false,
        variantsStatus: 'QUEUED',
      }),
    ).toBe('PROCESSING');
    expect(
      projectLegacyProcessingStatus({
        kind: MediaKind.AUDIO, // OGG
        processingStatus: ProcessingStatus.PROCESSING,
        originalStatus: 'ORIGINAL_STORED',
        isOriginalPlayable: false,
        variantsStatus: 'VARIANTS_READY',
      }),
    ).toBe('DONE');
    expect(
      projectLegacyProcessingStatus({
        kind: MediaKind.IMAGE, // HEIC failed
        processingStatus: ProcessingStatus.DONE,
        originalStatus: 'ORIGINAL_STORED',
        isOriginalPlayable: false,
        variantsStatus: 'FAILED',
      }),
    ).toBe('ERROR');

    // 7. VIDEO + ORIGINAL_STORED (playable true or false) + QUEUED/PROCESSING/PARTIAL_READY -> PROCESSING
    for (const playable of [false, true]) {
      for (const variantsStatus of ['QUEUED', 'PROCESSING', 'PARTIAL_READY']) {
        expect(
          projectLegacyProcessingStatus({
            kind: MediaKind.VIDEO,
            processingStatus: ProcessingStatus.PENDING,
            originalStatus: 'ORIGINAL_STORED',
            isOriginalPlayable: playable,
            variantsStatus,
          }),
        ).toBe('PROCESSING');
      }
    }

    // 8. VIDEO + VARIANTS_READY or NOT_REQUIRED+playable -> DONE
    expect(
      projectLegacyProcessingStatus({
        kind: MediaKind.VIDEO,
        processingStatus: ProcessingStatus.PROCESSING,
        originalStatus: 'ORIGINAL_STORED',
        isOriginalPlayable: false,
        variantsStatus: 'VARIANTS_READY',
      }),
    ).toBe('DONE');
    expect(
      projectLegacyProcessingStatus({
        kind: MediaKind.VIDEO,
        processingStatus: ProcessingStatus.DONE,
        originalStatus: 'ORIGINAL_STORED',
        isOriginalPlayable: true,
        variantsStatus: 'NOT_REQUIRED',
      }),
    ).toBe('DONE');

    // 9. VIDEO + FAILED (regardless of isOriginalPlayable) -> ERROR
    for (const playable of [false, true]) {
      expect(
        projectLegacyProcessingStatus({
          kind: MediaKind.VIDEO,
          processingStatus: ProcessingStatus.DONE,
          originalStatus: 'ORIGINAL_STORED',
          isOriginalPlayable: playable,
          variantsStatus: 'FAILED',
        }),
      ).toBe('ERROR');
    }
  });

  it('يتعامل بدقة مع ORIGINAL_FAILED و UPLOADING و LEGACY_UNVERIFIED وصفوف ما قبل M3-C', () => {
    expect(
      projectLegacyProcessingStatus({
        kind: MediaKind.IMAGE,
        processingStatus: ProcessingStatus.PROCESSING,
        originalStatus: 'ORIGINAL_FAILED',
        isOriginalPlayable: false,
        variantsStatus: 'NONE',
      }),
    ).toBe('ERROR');

    expect(
      projectLegacyProcessingStatus({
        kind: MediaKind.IMAGE,
        processingStatus: ProcessingStatus.PENDING,
        originalStatus: 'UPLOADING',
      }),
    ).toBe('PENDING');

    expect(
      projectLegacyProcessingStatus({
        kind: MediaKind.IMAGE,
        processingStatus: ProcessingStatus.DONE,
        originalStatus: 'LEGACY_UNVERIFIED',
      }),
    ).toBe('DONE');
  });
});

describe('M4 — buildMediaAssetStatusResponse مع Legacy Projection', () => {
  const prismaMock = {
    mediaProcessingJob: {
      findFirst: jest.fn().mockResolvedValue({
        payloadJson: JSON.stringify({ qualityLadder: [360, 480] }),
        stepStateJson: null,
        lastError: '[TRANSCODE_FFMPEG_FAILED] ffmpeg boom',
      }),
    },
  } as unknown as PrismaService;

  it('IMAGE قابل للعرض مع variantsStatus=FAILED يعيد processing_status=DONE و variants_status=FAILED و error_code=null', async () => {
    const asset = makeAsset({
      kind: MediaKind.IMAGE,
      processingStatus: ProcessingStatus.ERROR,
      originalStatus: 'ORIGINAL_STORED',
      isOriginalPlayable: true,
      variantsStatus: 'FAILED',
      originalContentType: 'image/jpeg',
      contentType: 'image/jpeg',
    });

    const status = await buildMediaAssetStatusResponse(prismaMock, asset);
    expect(status.processing_status).toBe('DONE');
    expect(status.original_status).toBe('ORIGINAL_STORED');
    expect(status.original_playable).toBe(true);
    expect(status.variants_status).toBe('FAILED');
    expect(status.error_code).toBeNull();
  });

  it('VIDEO قابل للتشغيل مع variantsStatus=FAILED يعيد processing_status=ERROR مع error_code و original_playable=true', async () => {
    const asset = makeAsset({
      kind: MediaKind.VIDEO,
      processingStatus: ProcessingStatus.PROCESSING,
      originalStatus: 'ORIGINAL_STORED',
      isOriginalPlayable: true,
      variantsStatus: 'FAILED',
    });

    const status = await buildMediaAssetStatusResponse(prismaMock, asset);
    expect(status.processing_status).toBe('ERROR');
    expect(status.original_playable).toBe(true);
    expect(status.variants_status).toBe('FAILED');
    expect(status.error_code).toBe('TRANSCODE_FFMPEG_FAILED');
  });
});

describe('M4 — VideoMediaConfig.allowVideoOriginalFallback & download-url Early Fallback', () => {
  const prevFallback = process.env.MEDIA_ALLOW_VIDEO_ORIGINAL_FALLBACK;
  const getPresignedGetUrl = jest.fn((key: string) =>
    Promise.resolve({
      url: `https://acc.r2.cloudflarestorage.com/bucket/${encodeURIComponent(key)}?X-Amz-Signature=sig`,
      expiresAt: new Date('2026-11-26T02:00:00.000Z'),
    }),
  );
  const r2Storage = { getPresignedGetUrl } as unknown as R2StorageProvider;
  const logger = new Logger('m4-test');

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(logger, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    if (prevFallback === undefined) {
      delete process.env.MEDIA_ALLOW_VIDEO_ORIGINAL_FALLBACK;
    } else {
      process.env.MEDIA_ALLOW_VIDEO_ORIGINAL_FALLBACK = prevFallback;
    }
  });

  it('VideoMediaConfig.allowVideoOriginalFallback يكون true افتراضياً ويتوقف عند false/0/no/off', () => {
    delete process.env.MEDIA_ALLOW_VIDEO_ORIGINAL_FALLBACK;
    expect(new VideoMediaConfig().allowVideoOriginalFallback).toBe(true);

    for (const v of ['false', '0', 'no', 'off', ' FALSE ']) {
      process.env.MEDIA_ALLOW_VIDEO_ORIGINAL_FALLBACK = v;
      expect(new VideoMediaConfig().allowVideoOriginalFallback).toBe(false);
    }

    process.env.MEDIA_ALLOW_VIDEO_ORIGINAL_FALLBACK = 'true';
    expect(new VideoMediaConfig().allowVideoOriginalFallback).toBe(true);
  });

  it('resolvePlayableOriginalR2 يرفض النقص في key أو sha256 أو الحجم أو ORIGINAL_STORED', () => {
    expect(
      resolvePlayableOriginalR2(
        makeAsset({ originalStatus: 'LEGACY_UNVERIFIED' }),
      ),
    ).toBeNull();
    expect(
      resolvePlayableOriginalR2(makeAsset({ isOriginalPlayable: false })),
    ).toBeNull();
    expect(
      resolvePlayableOriginalR2(makeAsset({ originalStorageKey: ' ' })),
    ).toBeNull();
    expect(
      resolvePlayableOriginalR2(makeAsset({ originalSha256: 'bad-sha' })),
    ).toBeNull();
    expect(
      resolvePlayableOriginalR2(makeAsset({ originalSizeBytes: BigInt(0) })),
    ).toBeNull();
    expect(resolvePlayableOriginalR2(makeAsset({}))).toMatchObject({
      variant: 'original',
      storageKey: 'school/10/videos/v400/original.mp4',
      sizeBytes: 12_345_678,
      sha256: SHA_ORIG,
      contentType: 'video/mp4',
    });
  });

  it('VIDEO أثناء QUEUED أو FAILED مع isOriginalPlayable=true يرتد إلى original مع is_original_fallback=true', async () => {
    delete process.env.MEDIA_ALLOW_VIDEO_ORIGINAL_FALLBACK;
    const config = new VideoMediaConfig();

    const queuedVideo = makeAsset({
      processingStatus: ProcessingStatus.PROCESSING,
      variantsStatus: 'QUEUED',
      variantsJson: null,
    });
    const resDefault = await generateMediaDownloadUrlResponse({
      asset: queuedVideo,
      r2Storage,
      videoConfig: config,
      logger,
      actorLabel: 'student-1',
    });
    expect(resDefault).toMatchObject({
      variant: 'original',
      sha256: SHA_ORIG,
      size_bytes: 12_345_678,
      content_type: 'video/mp4',
      is_original_fallback: true,
    });

    const failedVideo = makeAsset({
      processingStatus: ProcessingStatus.ERROR,
      variantsStatus: 'FAILED',
      variantsJson: null,
    });
    const resFailed = await generateMediaDownloadUrlResponse({
      asset: failedVideo,
      requestedVariant: 'original',
      r2Storage,
      videoConfig: config,
      logger,
      actorLabel: 'student-1',
    });
    expect(resFailed).toMatchObject({
      variant: 'original',
      is_original_fallback: true,
    });
  });

  it('MEDIA_ALLOW_VIDEO_ORIGINAL_FALLBACK=false يعطّل الارتداد للأصل الخام للفيديو فوراً', async () => {
    process.env.MEDIA_ALLOW_VIDEO_ORIGINAL_FALLBACK = 'false';
    const config = new VideoMediaConfig();

    const queuedVideo = makeAsset({
      processingStatus: ProcessingStatus.PROCESSING,
      variantsStatus: 'QUEUED',
      variantsJson: null,
    });
    const err = await captureHttpError(
      generateMediaDownloadUrlResponse({
        asset: queuedVideo,
        r2Storage,
        videoConfig: config,
        logger,
        actorLabel: 'student-1',
      }),
    );
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ error: 'NOT_READY' });

    const doneVideo = makeAsset({
      processingStatus: ProcessingStatus.DONE,
      variantsStatus: 'VARIANTS_READY',
      variantsJson: JSON.stringify({
        schema_version: 1,
        quality_ladder: [360],
        preferred_variant: '360p',
        variants: {
          '360p': {
            status: 'VERIFIED',
            storage_key: 'school/10/videos/v400/360p.mp4',
            size_bytes: 2_000_000,
            sha256: SHA_360,
            etag: '"360"',
          },
        },
      }),
    });
    const errExplicitOrig = await captureHttpError(
      generateMediaDownloadUrlResponse({
        asset: doneVideo,
        requestedVariant: 'original',
        r2Storage,
        videoConfig: config,
        logger,
        actorLabel: 'student-1',
      }),
    );
    expect(errExplicitOrig).toBeInstanceOf(BadRequestException);
    expect(errExplicitOrig.getResponse()).toMatchObject({
      error: 'INVALID_VARIANT',
      available_variants: ['360p'],
    });
  });

  it('VIDEO PARTIAL_READY يقدّم 360p المحوّلة (is_original_fallback=false) ويدعم variant=original عند الطلب', async () => {
    delete process.env.MEDIA_ALLOW_VIDEO_ORIGINAL_FALLBACK;
    const config = new VideoMediaConfig();

    const partialVideo = makeAsset({
      processingStatus: ProcessingStatus.PROCESSING,
      variantsStatus: 'PARTIAL_READY',
      preferredVariant: null,
      variantsJson: JSON.stringify({
        schema_version: 1,
        quality_ladder: [360, 480],
        preferred_variant: '360p',
        thumb: {
          status: 'VERIFIED',
          storage_key: 'school/10/videos/v400/thumb.webp',
          size_bytes: 5_000,
          sha256: SHA_THUMB,
        },
        variants: {
          '360p': {
            status: 'VERIFIED',
            storage_key: 'school/10/videos/v400/360p.mp4',
            size_bytes: 3_000_000,
            sha256: SHA_360,
          },
        },
      }),
    });

    const res360 = await generateMediaDownloadUrlResponse({
      asset: partialVideo,
      r2Storage,
      videoConfig: config,
      logger,
      actorLabel: 'student-1',
    });
    expect(res360).toMatchObject({
      variant: '360p',
      sha256: SHA_360,
      is_original_fallback: false,
    });

    const resOrig = await generateMediaDownloadUrlResponse({
      asset: partialVideo,
      requestedVariant: 'original',
      r2Storage,
      videoConfig: config,
      logger,
      actorLabel: 'student-1',
    });
    expect(resOrig).toMatchObject({
      variant: 'original',
      sha256: SHA_ORIG,
      is_original_fallback: true,
    });

    const res480NotReady = await captureHttpError(
      generateMediaDownloadUrlResponse({
        asset: partialVideo,
        requestedVariant: '480p',
        r2Storage,
        videoConfig: config,
        logger,
        actorLabel: 'student-1',
      }),
    );
    expect(res480NotReady).toBeInstanceOf(BadRequestException);
    expect(res480NotReady.getResponse()).toMatchObject({
      error: 'INVALID_VARIANT',
      available_variants: ['360p', 'thumb', 'original'],
    });

    expect(SHA_480).toHaveLength(64);
  });

  it('VIDEO غير قابل للتشغيل (.mov) يرمي 409 NOT_READY أثناء PROCESSING أو FAILED', async () => {
    const config = new VideoMediaConfig();
    const movAsset = makeAsset({
      originalContentType: 'video/quicktime',
      contentType: 'video/quicktime',
      isOriginalPlayable: false,
      variantsStatus: 'PROCESSING',
      variantsJson: null,
    });

    const err = await captureHttpError(
      generateMediaDownloadUrlResponse({
        asset: movAsset,
        r2Storage,
        videoConfig: config,
        logger,
        actorLabel: 'student-1',
      }),
    );
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({
      error: 'NOT_READY',
      processing_status: 'PROCESSING',
    });
  });

  it('IMAGE / AUDIO / DOCUMENT قابل للتشغيل يتيح التحميل المبكر من original ويرفض الصيغ غير المسموحة أو غير القابلة للعرض', async () => {
    const config = new VideoMediaConfig();

    const queuedJpeg = makeAsset({
      kind: MediaKind.IMAGE,
      processingStatus: ProcessingStatus.PROCESSING,
      originalStatus: 'ORIGINAL_STORED',
      isOriginalPlayable: true,
      variantsStatus: 'QUEUED',
      originalStorageKey: 'school/10/images/i1/original.jpg',
      originalContentType: 'image/jpeg',
      contentType: 'image/jpeg',
      variantsJson: null,
    });

    const resImg = await generateMediaDownloadUrlResponse({
      asset: queuedJpeg,
      requestedVariant: 'medium',
      r2Storage,
      videoConfig: config,
      logger,
      actorLabel: 'student-1',
    });
    expect(resImg).toMatchObject({
      variant: 'original',
      content_type: 'image/jpeg',
      sha256: SHA_ORIG,
      is_original_fallback: true,
    });

    await expect(
      generateMediaDownloadUrlResponse({
        asset: queuedJpeg,
        requestedVariant: '360p',
        r2Storage,
        videoConfig: config,
        logger,
        actorLabel: 'student-1',
      }),
    ).rejects.toThrow(BadRequestException);

    const queuedOgg = makeAsset({
      kind: MediaKind.AUDIO,
      processingStatus: ProcessingStatus.PROCESSING,
      originalStatus: 'ORIGINAL_STORED',
      isOriginalPlayable: false,
      variantsStatus: 'QUEUED',
      originalStorageKey: 'school/10/audio/a1/original.ogg',
      originalContentType: 'audio/ogg',
      contentType: 'audio/ogg',
      variantsJson: null,
    });
    await expect(
      generateMediaDownloadUrlResponse({
        asset: queuedOgg,
        r2Storage,
        videoConfig: config,
        logger,
        actorLabel: 'student-1',
      }),
    ).rejects.toThrow(ConflictException);
  });

  it('M4 Review Fixes: يرفض ORIGINAL_FAILED و non-playable original، ويميز is_original_fallback في flat fallback ويرفض variant=medium/1080p للفيديو', async () => {
    const config = new VideoMediaConfig();

    const originalFailedImage = makeAsset({
      kind: MediaKind.IMAGE,
      processingStatus: ProcessingStatus.DONE,
      originalStatus: 'ORIGINAL_FAILED',
      isOriginalPlayable: false,
      variantsStatus: 'NONE',
      variantsJson: JSON.stringify({
        medium: {
          status: 'VERIFIED',
          storage_key: 's/1/i/medium.webp',
          sha256: SHA_ORIG,
          size_bytes: 500,
          content_type: 'image/webp',
        },
      }),
    });
    await expect(
      generateMediaDownloadUrlResponse({
        asset: originalFailedImage,
        r2Storage,
        videoConfig: config,
        logger,
        actorLabel: 'student-1',
      }),
    ).rejects.toThrow(ConflictException);

    const nonPlayableOriginalHeic = makeAsset({
      kind: MediaKind.IMAGE,
      processingStatus: ProcessingStatus.DONE,
      originalStatus: 'ORIGINAL_STORED',
      isOriginalPlayable: false,
      variantsStatus: 'VARIANTS_READY',
      originalContentType: 'image/heic',
      variantsJson: JSON.stringify({
        original: {
          status: 'VERIFIED',
          storage_key: 's/1/i/orig.heic',
          sha256: SHA_ORIG,
          size_bytes: 1200,
          content_type: 'image/heic',
        },
      }),
    });
    await expect(
      generateMediaDownloadUrlResponse({
        asset: nonPlayableOriginalHeic,
        requestedVariant: 'original',
        r2Storage,
        videoConfig: config,
        logger,
        actorLabel: 'student-1',
      }),
    ).rejects.toThrow(ConflictException);

    const flatOriginalOnlyAudio = makeAsset({
      kind: MediaKind.AUDIO,
      processingStatus: ProcessingStatus.DONE,
      originalStatus: 'ORIGINAL_STORED',
      isOriginalPlayable: true,
      variantsStatus: 'NOT_REQUIRED',
      originalContentType: 'audio/mp4',
      variantsJson: JSON.stringify({
        original: {
          status: 'VERIFIED',
          storage_key: 's/1/a/orig.m4a',
          sha256: SHA_ORIG,
          size_bytes: 9000,
          content_type: 'audio/mp4',
        },
      }),
    });
    const resImplicitAudio = await generateMediaDownloadUrlResponse({
      asset: flatOriginalOnlyAudio,
      r2Storage,
      videoConfig: config,
      logger,
      actorLabel: 'student-1',
    });
    expect(resImplicitAudio).toMatchObject({
      variant: 'original',
      is_original_fallback: true,
    });
    const resExplicitAudioOrig = await generateMediaDownloadUrlResponse({
      asset: flatOriginalOnlyAudio,
      requestedVariant: 'original',
      r2Storage,
      videoConfig: config,
      logger,
      actorLabel: 'student-1',
    });
    expect(resExplicitAudioOrig).toMatchObject({
      variant: 'original',
      is_original_fallback: false,
    });

    const queuedVideo = makeAsset({
      kind: MediaKind.VIDEO,
      processingStatus: ProcessingStatus.PROCESSING,
      originalStatus: 'ORIGINAL_STORED',
      isOriginalPlayable: true,
      variantsStatus: 'QUEUED',
      variantsJson: null,
    });
    for (const invalidVideoVariant of ['medium', '1080p', 'banana']) {
      await expect(
        generateMediaDownloadUrlResponse({
          asset: queuedVideo,
          requestedVariant: invalidVideoVariant,
          r2Storage,
          videoConfig: config,
          logger,
          actorLabel: 'student-1',
        }),
      ).rejects.toThrow(BadRequestException);
    }
  });

  it('VIDEO أثناء PROCESSING: يتيح thumb فور توثيقها ويرمي 409 NOT_READY قبل توليدها حتى لو الأصل متاحاً', async () => {
    const config = new VideoMediaConfig();

    const processingNoThumbYet = makeAsset({
      kind: MediaKind.VIDEO,
      processingStatus: ProcessingStatus.PROCESSING,
      originalStatus: 'ORIGINAL_STORED',
      isOriginalPlayable: true,
      variantsStatus: 'PENDING',
      variantsJson: null,
    });
    const noThumbErr = await captureHttpError(
      generateMediaDownloadUrlResponse({
        asset: processingNoThumbYet,
        requestedVariant: 'thumb',
        r2Storage,
        videoConfig: config,
        logger,
        actorLabel: 'student-1',
      }),
    );
    expect(noThumbErr).toBeInstanceOf(ConflictException);

    const processingWithVerifiedThumb = makeAsset({
      kind: MediaKind.VIDEO,
      processingStatus: ProcessingStatus.PROCESSING,
      originalStatus: 'ORIGINAL_STORED',
      isOriginalPlayable: true,
      variantsStatus: 'PROCESSING',
      variantsJson: JSON.stringify({
        schema_version: 1,
        quality_ladder: [360, 480],
        preferred_variant: '480p',
        thumb: {
          status: 'VERIFIED',
          storage_key: 'school/10/videos/v401/thumb.webp',
          size_bytes: 4_500,
          sha256: SHA_THUMB,
        },
        variants: {},
      }),
    });
    const thumbRes = await generateMediaDownloadUrlResponse({
      asset: processingWithVerifiedThumb,
      requestedVariant: 'thumb',
      r2Storage,
      videoConfig: config,
      logger,
      actorLabel: 'student-1',
    });
    expect(thumbRes).toMatchObject({
      variant: 'thumb',
      sha256: SHA_THUMB,
      content_type: 'image/webp',
      is_original_fallback: false,
    });

    const notRequiredVideo = makeAsset({
      kind: MediaKind.VIDEO,
      processingStatus: ProcessingStatus.DONE,
      originalStatus: 'ORIGINAL_STORED',
      isOriginalPlayable: true,
      variantsStatus: 'NOT_REQUIRED',
      variantsJson: null,
    });
    const notReqRes = await generateMediaDownloadUrlResponse({
      asset: notRequiredVideo,
      r2Storage,
      videoConfig: config,
      logger,
      actorLabel: 'student-1',
    });
    expect(notReqRes).toMatchObject({
      variant: 'original',
      sha256: SHA_ORIG,
      content_type: 'video/mp4',
      is_original_fallback: true,
    });
  });
});
