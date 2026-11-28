// src/shared/media/m3-ab-1-config-and-guards.spec.ts
// ═══════════════════════════════════════════════════════════════
// 🧪 M3-AB-1 — اختبارات الأعلام، قدرات الإقلاع، حظر HEIC الثلاثي، وحماية التراجع
// المرجع: docs/Media/M3-IMAGE-AUDIO-FROM-URL-DESIGN.md (v1.3 §4, §6.3, §10.2, §11)
// ═══════════════════════════════════════════════════════════════

import {
  ConflictException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { MediaKind, ProcessingStatus } from '@prisma/client';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import sharp from 'sharp';
import { PrismaService } from '../../prisma/prisma.service';
import { DirectUploadService } from './direct-upload.service';
import { FfprobeService } from './ffprobe.service';
import {
  isOriginalMimePlayable,
  isProbedAudioPlayable,
  isUnsupportedImageMime,
  sniffMediaType,
} from './media-magic-bytes';
import { MediaProcessingService } from './media-processing.service';
import { R2StorageProvider } from './r2-storage.provider';
import { StorageService } from './storage.service';
import { UploadValidationHelper } from './upload-validation.helper';
import {
  ALL_WORKER_JOB_TYPES,
  AUDIO_EXTRA_DECODERS,
  parseQueuedMediaKinds,
  parseVideoMediaEnv,
  parseWorkerSupportedJobTypes,
  VideoMediaConfig,
  VideoMediaConfigError,
} from './video-media.config';
import { VerifyOriginalProcessor } from './worker/verify-original.processor';
import {
  JobLockContext,
  MediaJobQueueService,
} from './queue/media-job-queue.service';

function withEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T>,
): Promise<T>;
function withEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => T,
): T;
function withEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => T | Promise<T>,
): T | Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const restore = () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const res = fn();
    if (res instanceof Promise) {
      return res.finally(restore);
    }
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

const VALID_R2_ENV = {
  VIDEO_UPLOAD_ENABLED: 'true',
  R2_ACCOUNT_ID: '0123456789abcdef0123456789abcdef',
  R2_ACCESS_KEY_ID: 'test-key',
  R2_SECRET_ACCESS_KEY: 'test-secret',
  R2_BUCKET_NAME: 'test-bucket',
};

describe('M3-AB-1 — Config Flags, Startup Checks, 3-Gate HEIC Guard & Safe Rollback', () => {
  describe('1. MEDIA_QUEUE_KINDS, WORKER_SUPPORTED_JOB_TYPES & workerLightMediaConcurrency', () => {
    it('القيم الافتراضية آمنة: MEDIA_QUEUE_KINDS فارغ، WORKER_SUPPORTED_JOB_TYPES=null، والتزامن=1', () => {
      expect(parseQueuedMediaKinds({})).toEqual({ kinds: [], problems: [] });
      expect(parseWorkerSupportedJobTypes({})).toEqual({
        jobTypes: null,
        problems: [],
      });

      const cfg = withEnv(
        {
          MEDIA_QUEUE_KINDS: undefined,
          WORKER_SUPPORTED_JOB_TYPES: undefined,
          WORKER_LIGHT_MEDIA_CONCURRENCY: undefined,
        },
        () => new VideoMediaConfig(),
      );
      expect(cfg.queuedMediaKinds).toEqual([]);
      expect(cfg.isQueuedProcessingEnabled('IMAGE')).toBe(false);
      expect(cfg.isQueuedProcessingEnabled('AUDIO')).toBe(false);
      expect(cfg.workerSupportedJobTypes).toBeNull();
      expect(cfg.isWorkerJobTypeEnabled('PROCESS_IMAGE')).toBe(true);
      expect(cfg.isWorkerJobTypeEnabled('TRANSCODE_VIDEO')).toBe(true);
      expect(cfg.workerLightMediaConcurrency).toBe(1);
    });

    it('يرفض القيم غير المعروفة في MEDIA_QUEUE_KINDS و WORKER_SUPPORTED_JOB_TYPES (Fail-Closed)', () => {
      const q = parseQueuedMediaKinds({ MEDIA_QUEUE_KINDS: 'IMAGE,BOGUS' });
      expect(q.kinds).toEqual(['IMAGE']);
      expect(q.problems.length).toBe(1);

      const w = parseWorkerSupportedJobTypes({
        WORKER_SUPPORTED_JOB_TYPES: 'TRANSCODE_VIDEO,UNKNOWN_JOB',
      });
      expect(w.jobTypes).toEqual(['TRANSCODE_VIDEO']);
      expect(w.problems.length).toBe(1);

      const parsed = parseVideoMediaEnv({
        ...VALID_R2_ENV,
        MEDIA_QUEUE_KINDS: 'IMAGE,AUDIO',
        WORKER_SUPPORTED_JOB_TYPES: ALL_WORKER_JOB_TYPES.join(','),
      });
      expect(parsed.queueKinds).toEqual(['IMAGE', 'AUDIO']);
      expect(parsed.workerSupportedJobTypes).toHaveLength(
        ALL_WORKER_JOB_TYPES.length,
      );
      expect(parsed.queueProblems).toEqual([]);
    });

    it('HIGH-2: VideoMediaConfig.onModuleInit يرفض إقلاع الـ API (Fail-Closed) عند خطأ في MEDIA_QUEUE_KINDS أو WORKER_SUPPORTED_JOB_TYPES', async () => {
      await withEnv(
        {
          VIDEO_UPLOAD_ENABLED: 'false',
          MEDIA_QUEUE_KINDS: 'IMGE',
          WORKER_SUPPORTED_JOB_TYPES: '',
        },
        async () => {
          const cfg = new VideoMediaConfig();
          await expect(cfg.onModuleInit()).rejects.toThrow(
            VideoMediaConfigError,
          );
        },
      );

      await withEnv(
        {
          VIDEO_UPLOAD_ENABLED: 'false',
          MEDIA_QUEUE_KINDS: '',
          WORKER_SUPPORTED_JOB_TYPES: 'BAD_JOB_TYPE',
        },
        async () => {
          const cfg = new VideoMediaConfig();
          await expect(cfg.onModuleInit()).rejects.toThrow(
            VideoMediaConfigError,
          );
        },
      );
    });

    it('isProbedAudioPlayable يتحقق من تطابق الـ codec الفعلي مع الحاوية ولا يسمح بـ opus/flac داخل audio/mp4', () => {
      expect(isProbedAudioPlayable('audio/mp4', 'aac')).toBe(true);
      expect(isProbedAudioPlayable('audio/mp4', 'opus')).toBe(false);
      expect(isProbedAudioPlayable('audio/mp4', 'flac')).toBe(false);
      expect(isProbedAudioPlayable('audio/mp4', 'alac')).toBe(false);
      expect(isProbedAudioPlayable('audio/mpeg', 'mp3')).toBe(true);
      expect(isProbedAudioPlayable('audio/wav', 'pcm_s16le')).toBe(true);
      expect(isProbedAudioPlayable('audio/ogg', 'opus')).toBe(false);
    });

    it('validateWorkerStartup يفحص مفككات الصوت عند AUDIO وsharp عند IMAGE ويرفض القيم الشاذة', async () => {
      const cfg = withEnv(
        {
          ...VALID_R2_ENV,
          MEDIA_QUEUE_KINDS: 'IMAGE,AUDIO',
        },
        () => new VideoMediaConfig(),
      );
      const ffmpegSpy = jest
        .spyOn(
          cfg as unknown as {
            checkFfmpegCapabilities: (
              bin: string,
              opts?: { requireAudioDecoders?: boolean },
            ) => Promise<string[]>;
          },
          'checkFfmpegCapabilities',
        )
        .mockResolvedValue([]);
      const ffprobeSpy = jest
        .spyOn(
          cfg as unknown as {
            checkFfprobe: (bin: string) => Promise<string | null>;
          },
          'checkFfprobe',
        )
        .mockResolvedValue(null);
      const sharpSpy = jest
        .spyOn(
          cfg as unknown as { checkSharpCapabilities: () => Promise<string[]> },
          'checkSharpCapabilities',
        )
        .mockResolvedValue([]);

      await expect(
        cfg.validateWorkerStartup({ storageProviderOverride: 'R2' }),
      ).resolves.toBeUndefined();
      expect(ffprobeSpy).toHaveBeenCalledTimes(1);
      expect(ffmpegSpy).toHaveBeenCalledWith(expect.any(String), {
        requireAudioDecoders: true,
      });
      expect(sharpSpy).toHaveBeenCalledTimes(1);
      expect(AUDIO_EXTRA_DECODERS).toEqual([
        'vorbis',
        'opus',
        'flac',
        'amrnb',
        'amrwb',
      ]);

      const badCfg = withEnv(
        {
          ...VALID_R2_ENV,
          MEDIA_QUEUE_KINDS: 'IMAGE,NOPE',
        },
        () => new VideoMediaConfig(),
      );
      await expect(
        badCfg.validateWorkerStartup({ storageProviderOverride: 'R2' }),
      ).rejects.toThrow(VideoMediaConfigError);
    });
  });

  describe('2. DirectUploadService.shouldUseDirectR2 — حارس التراجع وP0-2', () => {
    it('يعيد false للصور والصوت عند تعطيل MEDIA_QUEUE_KINDS حتى لو كانت في MEDIA_DIRECT_UPLOAD_KINDS', () => {
      const cfg = withEnv(
        {
          ...VALID_R2_ENV,
          MEDIA_DIRECT_UPLOAD_KINDS: 'IMAGE,AUDIO,DOCUMENT',
          MEDIA_DIRECT_UPLOAD_OWNERS: 'PLATFORM,SCHOOL',
          MEDIA_QUEUE_KINDS: '',
        },
        () => new VideoMediaConfig(),
      );
      const svc = new DirectUploadService(
        {} as unknown as PrismaService,
        cfg,
        {} as unknown as R2StorageProvider,
        {} as unknown as StorageService,
        new UploadValidationHelper(cfg),
      );

      expect(
        svc.shouldUseDirectR2(
          {
            kind: MediaKind.IMAGE,
            contentType: 'image/jpeg',
            totalSizeBytes: 1024,
            uploadModePreference: 'DIRECT_R2',
          },
          { ownerType: 'PLATFORM', schoolUuid: null },
        ),
      ).toBe(false);

      expect(
        svc.shouldUseDirectR2(
          {
            kind: MediaKind.AUDIO,
            contentType: 'audio/mpeg',
            totalSizeBytes: 1024,
            uploadModePreference: 'DIRECT_R2',
          },
          { ownerType: 'PLATFORM', schoolUuid: null },
        ),
      ).toBe(false);

      // DOCUMENT لا يحتاج طابور معالجة ويستمر DIRECT_R2
      expect(
        svc.shouldUseDirectR2(
          {
            kind: MediaKind.DOCUMENT,
            contentType: 'application/pdf',
            totalSizeBytes: 1024,
            uploadModePreference: 'DIRECT_R2',
          },
          { ownerType: 'PLATFORM', schoolUuid: null },
        ),
      ).toBe(true);
    });
  });

  describe('3. البوابات الثلاث لحظر HEIC/HEIF + الحذف التعويضي في R2 (P1-3 & #6)', () => {
    const heicHead = Buffer.from('\0\0\0\x18ftypheic\0\0', 'latin1');

    it('البوابة #1: UploadValidationHelper يرفض image/heic و image/heif بـ 422 UNSUPPORTED_IMAGE_FORMAT', () => {
      const helper = new UploadValidationHelper({} as VideoMediaConfig);
      expect(isUnsupportedImageMime('IMAGE/HEIC')).toBe(true);
      expect(isUnsupportedImageMime('image/heif')).toBe(true);
      expect(isOriginalMimePlayable('image/tiff', 'IMAGE')).toBe(false);
      expect(isOriginalMimePlayable('image/jpeg', 'IMAGE')).toBe(true);
      expect(sniffMediaType(heicHead)?.contentType).toBe('image/heic');

      try {
        helper.validateContentType('image/heic', MediaKind.IMAGE, 'SCHOOL');
        throw new Error('Expected UnprocessableEntityException');
      } catch (err) {
        expect(err).toBeInstanceOf(UnprocessableEntityException);
        expect((err as UnprocessableEntityException).getResponse()).toEqual(
          expect.objectContaining({ error: 'UNSUPPORTED_IMAGE_FORMAT' }),
        );
      }
    });

    it('البوابة #2 (/complete): تزوير image/jpeg لملف HEIC مع فشل deleteObject ← 422 + ORIGINAL_FAILED + variantsJson:null + إدراج media_r2_orphan_cleanup', async () => {
      const cfg = withEnv(
        {
          ...VALID_R2_ENV,
          MEDIA_DIRECT_UPLOAD_KINDS: 'IMAGE',
          MEDIA_DIRECT_UPLOAD_OWNERS: 'PLATFORM',
          MEDIA_QUEUE_KINDS: 'IMAGE',
        },
        () => new VideoMediaConfig(),
      );

      const mediaAssetUpdate = jest.fn().mockResolvedValue({});
      const orphanCreate = jest.fn().mockResolvedValue({ id: 99 });
      const prismaMock = {
        $transaction: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) =>
          cb({
            $queryRaw: jest.fn(),
            $executeRaw: jest.fn().mockResolvedValue(1),
            mediaAsset: { update: mediaAssetUpdate },
          }),
        ),
        $executeRaw: jest.fn().mockResolvedValue(1),
        $queryRaw: jest.fn().mockResolvedValue([
          {
            id: 10,
            uuid: 'sess-heic-1',
            media_asset_id: 20,
            asset_uuid: 'asset-heic-1',
            owner_type: 'PLATFORM',
            school_id: null,
            kind: 'IMAGE',
            content_type: 'image/jpeg',
            status: 'COMPLETING',
            upload_transport: 'DIRECT_R2_SINGLE_PUT',
            total_size_bytes: BigInt(100),
            r2_temp_key: 'platform/asset-heic-1/original.jpg',
            r2_upload_id: null,
            expected_sha256: 'a'.repeat(64),
            completion_phase: 'PRE_VERIFY',
            completing_token: BigInt(2),
            completing_lease_until: new Date(Date.now() + 60_000),
            verified_parts_json: null,
            complete_request_started_at: null,
            complete_attempt_count: 0,
            last_complete_attempt_at: null,
          },
        ]),
        mediaR2OrphanCleanup: { create: orphanCreate },
      };

      const r2Mock = {
        headObjectDetailed: jest.fn().mockResolvedValue({
          kind: 'FOUND',
          info: { sizeBytes: 100, etag: '"e1"' },
        }),
        readObjectHeadBytes: jest.fn().mockResolvedValue(heicHead),
        deleteObject: jest.fn().mockRejectedValue(new Error('R2_DELETE_503')),
        headObject: jest.fn(),
      };

      const svc = new DirectUploadService(
        prismaMock as unknown as PrismaService,
        cfg,
        r2Mock as unknown as R2StorageProvider,
        {} as unknown as StorageService,
        new UploadValidationHelper(cfg),
      );

      // اختبار الدالة المباشرة verifyAndAdoptCompletedObject
      await expect(
        (
          svc as unknown as {
            verifyAndAdoptCompletedObject: (params: {
              snap: unknown;
              token: bigint;
              currentPhase: string;
              expectedSha256: string;
              now: Date;
            }) => Promise<unknown>;
          }
        ).verifyAndAdoptCompletedObject({
          snap: {
            id: 10,
            uuid: 'sess-heic-1',
            assetId: 20,
            assetUuid: 'asset-heic-1',
            ownerType: 'PLATFORM',
            schoolId: null,
            kind: MediaKind.IMAGE,
            contentType: 'image/jpeg',
            status: 'COMPLETING',
            uploadTransport: 'DIRECT_R2_SINGLE_PUT',
            totalSizeBytes: 100,
            r2TempKey: 'platform/asset-heic-1/original.jpg',
            r2UploadId: null,
            expectedSha256: 'a'.repeat(64),
            completionPhase: 'PRE_VERIFY',
            completingToken: BigInt(2),
            completingLeaseUntil: new Date(Date.now() + 60_000),
            verifiedPartsJson: null,
            completeRequestStartedAt: null,
            completeAttemptCount: 0,
            lastCompleteAttemptAt: null,
          },
          token: BigInt(2),
          currentPhase: 'PRE_VERIFY',
          expectedSha256: 'a'.repeat(64),
          now: new Date(),
        }),
      ).rejects.toThrow(UnprocessableEntityException);

      expect(mediaAssetUpdate).toHaveBeenCalledWith({
        where: { id: 20 },
        data: {
          originalStatus: 'ORIGINAL_FAILED',
          isOriginalPlayable: false,
          variantsJson: null,
          processingStatus: ProcessingStatus.ERROR,
        },
      });
      expect(r2Mock.deleteObject).toHaveBeenCalledWith(
        'platform/asset-heic-1/original.jpg',
      );
      expect(orphanCreate).toHaveBeenCalledWith({
        data: {
          storageKey: 'platform/asset-heic-1/original.jpg',
          r2UploadId: null,
          sessionId: 10,
          assetId: 20,
          reason: 'UNSUPPORTED_IMAGE_FORMAT_HEIC',
          status: 'PENDING',
        },
      });
    });

    it('البوابة #3 (VerifyOriginalProcessor): تزوير Multipart ببايتات HEIC + فشل حذف R2 ← ORIGINAL_FAILED + variantsJson:null + إدراج تنظيف دائم', async () => {
      const assetUpdate = jest.fn().mockResolvedValue({});
      const sessionUpdateMany = jest.fn().mockResolvedValue({ count: 1 });
      const jobUpdate = jest.fn<
        Promise<unknown>,
        [{ data: { status: string; lastError: string } }]
      >(() => Promise.resolve({}));
      const orphanCreate = jest.fn().mockResolvedValue({ id: 77 });

      const prismaMock = {
        mediaAsset: {
          findUniqueOrThrow: jest.fn().mockResolvedValue({
            kind: MediaKind.IMAGE,
            uuid: 'asset-mp-heic',
          }),
        },
        mediaR2OrphanCleanup: { create: orphanCreate },
      };

      const queueMock = {
        runFencedMutation: jest.fn(
          async (_ctx: JobLockContext, fn: (tx: unknown) => Promise<unknown>) =>
            fn({
              mediaAsset: { update: assetUpdate },
              mediaUploadSession: { updateMany: sessionUpdateMany },
              mediaProcessingJob: { update: jobUpdate },
            }),
        ),
        failOrRetryJob: jest.fn(),
      };

      const r2Mock = {
        headObjectDetailed: jest.fn().mockResolvedValue({
          kind: 'FOUND',
          info: { sizeBytes: 10_000_000, etag: '"mp1"' },
        }),
        readObjectHeadBytes: jest.fn().mockResolvedValue(heicHead),
        deleteObject: jest.fn().mockRejectedValue(new Error('R2_TIMEOUT')),
        headObject: jest.fn(),
        streamComputeSha256: jest.fn(),
      };

      const processor = new VerifyOriginalProcessor(
        prismaMock as unknown as PrismaService,
        r2Mock as unknown as R2StorageProvider,
        queueMock as unknown as MediaJobQueueService,
      );

      await processor.processClaimedJob(
        {
          id: 50,
          uuid: 'job-heic-1',
          media_asset_id: 30,
          job_type: 'VERIFY_ORIGINAL',
          status: 'PROCESSING',
          idempotency_key: 'VERIFY_ORIGINAL:asset-mp-heic',
          payload_json: JSON.stringify({
            sessionId: 15,
            sessionUuid: 'sess-mp-15',
            r2Key: 'platform/asset-mp-heic/original.jpg',
            expectedSizeBytes: 10_000_000,
            expectedSha256: 'b'.repeat(64),
            contentType: 'image/jpeg',
          }),
          step_state_json: null,
          attempt_count: 0,
          max_attempts: 5,
          next_retry_at: new Date(),
          fencing_token: BigInt(1),
          locked_by: 'w1',
          lease_until: new Date(Date.now() + 60_000),
          heartbeat_at: new Date(),
          last_error: null,
          created_at: new Date(),
          updated_at: new Date(),
          finished_at: null,
        },
        { jobId: 50, workerId: 'w1', fencingToken: BigInt(1) },
      );

      expect(r2Mock.streamComputeSha256).not.toHaveBeenCalled();
      expect(assetUpdate).toHaveBeenCalledWith({
        where: { id: 30 },
        data: {
          originalStatus: 'ORIGINAL_FAILED',
          isOriginalPlayable: false,
          variantsJson: null,
          processingStatus: ProcessingStatus.ERROR,
        },
      });
      const lastJobArg = jobUpdate.mock.calls[0]?.[0];
      expect(lastJobArg?.data.status).toBe('FAILED');
      expect(lastJobArg?.data.lastError).toBe('UNSUPPORTED_IMAGE_FORMAT_HEIC');
      expect(orphanCreate).toHaveBeenCalledWith({
        data: {
          storageKey: 'platform/asset-mp-heic/original.jpg',
          sessionId: 15,
          assetId: 30,
          reason: 'UNSUPPORTED_IMAGE_FORMAT_HEIC',
          status: 'PENDING',
        },
      });
    });

    it('التصميم (ب): VerifyOriginalProcessor يتيح video/mp4 فوراً (isOriginalPlayable=true) ويبقي video/quicktime على false', async () => {
      const mp4Head = Buffer.from([
        0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32,
      ]);
      const movHead = Buffer.from([
        0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20,
      ]);
      const expectedSha = 'c'.repeat(64);

      for (const tc of [
        {
          uuid: 'asset-v-mp4',
          head: mp4Head,
          ct: 'video/mp4',
          key: 'school/1/asset-v-mp4/original.mp4',
          expectedPlayable: true,
        },
        {
          uuid: 'asset-v-mov',
          head: movHead,
          ct: 'video/quicktime',
          key: 'school/1/asset-v-mov/original.mov',
          expectedPlayable: false,
        },
      ]) {
        const assetUpdate = jest.fn().mockResolvedValue({});
        const sessionUpdateMany = jest.fn().mockResolvedValue({ count: 1 });
        const jobUpdate = jest.fn().mockResolvedValue({});
        const jobUpsert = jest.fn().mockResolvedValue({});

        const prismaMock = {
          mediaAsset: {
            findUniqueOrThrow: jest.fn().mockResolvedValue({
              kind: MediaKind.VIDEO,
              uuid: tc.uuid,
              processingProfileVersion: 1,
            }),
          },
        };
        const queueMock = {
          runFencedMutation: jest.fn(
            async (
              _ctx: JobLockContext,
              fn: (tx: unknown) => Promise<unknown>,
            ) =>
              fn({
                mediaAsset: { update: assetUpdate },
                mediaUploadSession: { updateMany: sessionUpdateMany },
                mediaProcessingJob: { update: jobUpdate, upsert: jobUpsert },
              }),
          ),
          failOrRetryJob: jest.fn(),
        };
        const r2Mock = {
          headObjectDetailed: jest.fn().mockResolvedValue({
            kind: 'FOUND',
            info: { sizeBytes: 12_000_000, etag: '"mpv1"' },
          }),
          readObjectHeadBytes: jest.fn().mockResolvedValue(tc.head),
          streamComputeSha256: jest.fn().mockResolvedValue({
            bytes: 12_000_000,
            sha256Hex: expectedSha,
          }),
        };

        const processor = new VerifyOriginalProcessor(
          prismaMock as unknown as PrismaService,
          r2Mock as unknown as R2StorageProvider,
          queueMock as unknown as MediaJobQueueService,
        );
        await processor.processClaimedJob(
          {
            id: 51,
            uuid: `job-${tc.uuid}`,
            media_asset_id: 31,
            job_type: 'VERIFY_ORIGINAL',
            status: 'PROCESSING',
            idempotency_key: `VERIFY_ORIGINAL:${tc.uuid}`,
            payload_json: JSON.stringify({
              sessionId: 16,
              sessionUuid: `sess-${tc.uuid}`,
              r2Key: tc.key,
              expectedSizeBytes: 12_000_000,
              expectedSha256: expectedSha,
              contentType: tc.ct,
            }),
            step_state_json: null,
            attempt_count: 0,
            max_attempts: 5,
            next_retry_at: new Date(),
            fencing_token: BigInt(1),
            locked_by: 'w1',
            lease_until: new Date(Date.now() + 60_000),
            heartbeat_at: new Date(),
            last_error: null,
            created_at: new Date(),
            updated_at: new Date(),
            finished_at: null,
          },
          { jobId: 51, workerId: 'w1', fencingToken: BigInt(1) },
        );

        expect(assetUpdate).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              originalStatus: 'ORIGINAL_STORED',
              isOriginalPlayable: tc.expectedPlayable,
              variantsStatus: 'PENDING',
            }),
          }),
        );
        expect(jobUpsert).toHaveBeenCalledTimes(1);
      }
    });

    it('WP-1 & URS-6: VerifyOriginalProcessor يتيح JPEG/MP3 فوراً، ويبقي TIFF/WebM على false، ويدعم تعطيل المعالجة الخلفية (NONE)', async () => {
      const jpegHead = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
      const mp3Head = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00]); // ID3
      const tiffHead = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00]);
      const mp4Head = Buffer.from([
        0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32,
      ]);
      const expectedSha = 'd'.repeat(64);

      const prevBg = process.env.MEDIA_BACKGROUND_PROCESSING_KINDS;
      try {
        // 1) المعالجة الخلفية مفعلة: JPEG و MP3 متاحان فوراً مع QUEUED؛ TIFF يبقى false
        delete process.env.MEDIA_BACKGROUND_PROCESSING_KINDS;
        const defaultCfg = new VideoMediaConfig();

        for (const tc of [
          {
            kind: MediaKind.IMAGE,
            uuid: 'asset-wp1-jpg',
            head: jpegHead,
            ct: 'image/jpeg',
            key: 'school/1/asset-wp1-jpg/original.jpg',
            playable: true,
          },
          {
            kind: MediaKind.AUDIO,
            uuid: 'asset-wp1-mp3',
            head: mp3Head,
            ct: 'audio/mpeg',
            key: 'school/1/asset-wp1-mp3/original.mp3',
            playable: true,
          },
          {
            kind: MediaKind.IMAGE,
            uuid: 'asset-wp1-tiff',
            head: tiffHead,
            ct: 'image/tiff',
            key: 'school/1/asset-wp1-tiff/original.tiff',
            playable: false,
          },
        ]) {
          const assetUpdate = jest.fn().mockResolvedValue({});
          const sessionUpdateMany = jest.fn().mockResolvedValue({ count: 1 });
          const jobUpdate = jest.fn().mockResolvedValue({});
          const jobUpsert = jest.fn().mockResolvedValue({});

          const processor = new VerifyOriginalProcessor(
            {
              mediaAsset: {
                findUniqueOrThrow: jest.fn().mockResolvedValue({
                  kind: tc.kind,
                  uuid: tc.uuid,
                  processingProfileVersion: 1,
                }),
              },
            } as unknown as PrismaService,
            {
              headObjectDetailed: jest.fn().mockResolvedValue({
                kind: 'FOUND',
                info: { sizeBytes: 5_000_000, etag: '"e1"' },
              }),
              readObjectHeadBytes: jest.fn().mockResolvedValue(tc.head),
              streamComputeSha256: jest.fn().mockResolvedValue({
                bytes: 5_000_000,
                sha256Hex: expectedSha,
              }),
            } as unknown as R2StorageProvider,
            {
              runFencedMutation: jest.fn(
                async (
                  _ctx: JobLockContext,
                  fn: (tx: unknown) => Promise<unknown>,
                ) =>
                  fn({
                    mediaAsset: { update: assetUpdate },
                    mediaUploadSession: { updateMany: sessionUpdateMany },
                    mediaProcessingJob: { update: jobUpdate, upsert: jobUpsert },
                  }),
              ),
              failOrRetryJob: jest.fn(),
            } as unknown as MediaJobQueueService,
            defaultCfg,
          );

          await processor.processClaimedJob(
            {
              id: 52,
              uuid: `job-${tc.uuid}`,
              media_asset_id: 32,
              job_type: 'VERIFY_ORIGINAL',
              status: 'PROCESSING',
              idempotency_key: `VERIFY_ORIGINAL:${tc.uuid}`,
              payload_json: JSON.stringify({
                sessionId: 17,
                sessionUuid: `sess-${tc.uuid}`,
                r2Key: tc.key,
                expectedSizeBytes: 5_000_000,
                expectedSha256: expectedSha,
                contentType: tc.ct,
              }),
              step_state_json: null,
              attempt_count: 0,
              max_attempts: 5,
              next_retry_at: new Date(),
              fencing_token: BigInt(1),
              locked_by: 'w1',
              lease_until: new Date(Date.now() + 60_000),
              heartbeat_at: new Date(),
              last_error: null,
              created_at: new Date(),
              updated_at: new Date(),
              finished_at: null,
            },
            { jobId: 52, workerId: 'w1', fencingToken: BigInt(1) },
          );

          expect(assetUpdate).toHaveBeenCalledWith(
            expect.objectContaining({
              data: expect.objectContaining({
                originalStatus: 'ORIGINAL_STORED',
                isOriginalPlayable: tc.playable,
                variantsStatus: 'QUEUED',
              }),
            }),
          );
          expect(jobUpsert).toHaveBeenCalledTimes(1);
        }

        // 2) MEDIA_BACKGROUND_PROCESSING_KINDS=NONE: فيديو MP4 وصورة JPEG ينتهيان فوراً إلى DONE + NOT_REQUIRED دون جدولة معالجة
        process.env.MEDIA_BACKGROUND_PROCESSING_KINDS = 'NONE';
        const offCfg = new VideoMediaConfig();

        for (const tc of [
          {
            kind: MediaKind.VIDEO,
            uuid: 'asset-wp2-mp4-off',
            head: mp4Head,
            ct: 'video/mp4',
            key: 'school/1/asset-wp2-mp4-off/original.mp4',
          },
          {
            kind: MediaKind.IMAGE,
            uuid: 'asset-wp2-jpg-off',
            head: jpegHead,
            ct: 'image/jpeg',
            key: 'school/1/asset-wp2-jpg-off/original.jpg',
          },
        ]) {
          const assetUpdate = jest.fn().mockResolvedValue({});
          const sessionUpdateMany = jest.fn().mockResolvedValue({ count: 1 });
          const jobUpdate = jest.fn().mockResolvedValue({});
          const jobUpsert = jest.fn().mockResolvedValue({});

          const processor = new VerifyOriginalProcessor(
            {
              mediaAsset: {
                findUniqueOrThrow: jest.fn().mockResolvedValue({
                  kind: tc.kind,
                  uuid: tc.uuid,
                  processingProfileVersion: 1,
                }),
              },
            } as unknown as PrismaService,
            {
              headObjectDetailed: jest.fn().mockResolvedValue({
                kind: 'FOUND',
                info: { sizeBytes: 5_000_000, etag: '"e2"' },
              }),
              readObjectHeadBytes: jest.fn().mockResolvedValue(tc.head),
              streamComputeSha256: jest.fn().mockResolvedValue({
                bytes: 5_000_000,
                sha256Hex: expectedSha,
              }),
            } as unknown as R2StorageProvider,
            {
              runFencedMutation: jest.fn(
                async (
                  _ctx: JobLockContext,
                  fn: (tx: unknown) => Promise<unknown>,
                ) =>
                  fn({
                    mediaAsset: { update: assetUpdate },
                    mediaUploadSession: { updateMany: sessionUpdateMany },
                    mediaProcessingJob: { update: jobUpdate, upsert: jobUpsert },
                  }),
              ),
              failOrRetryJob: jest.fn(),
            } as unknown as MediaJobQueueService,
            offCfg,
          );

          await processor.processClaimedJob(
            {
              id: 53,
              uuid: `job-${tc.uuid}`,
              media_asset_id: 33,
              job_type: 'VERIFY_ORIGINAL',
              status: 'PROCESSING',
              idempotency_key: `VERIFY_ORIGINAL:${tc.uuid}`,
              payload_json: JSON.stringify({
                sessionId: 18,
                sessionUuid: `sess-${tc.uuid}`,
                r2Key: tc.key,
                expectedSizeBytes: 5_000_000,
                expectedSha256: expectedSha,
                contentType: tc.ct,
              }),
              step_state_json: null,
              attempt_count: 0,
              max_attempts: 5,
              next_retry_at: new Date(),
              fencing_token: BigInt(1),
              locked_by: 'w1',
              lease_until: new Date(Date.now() + 60_000),
              heartbeat_at: new Date(),
              last_error: null,
              created_at: new Date(),
              updated_at: new Date(),
              finished_at: null,
            },
            { jobId: 53, workerId: 'w1', fencingToken: BigInt(1) },
          );

          expect(assetUpdate).toHaveBeenCalledWith(
            expect.objectContaining({
              data: expect.objectContaining({
                originalStatus: 'ORIGINAL_STORED',
                isOriginalPlayable: true,
                variantsStatus: 'NOT_REQUIRED',
                processingStatus: ProcessingStatus.DONE,
              }),
            }),
          );
          expect(jobUpsert).not.toHaveBeenCalled();
        }
      } finally {
        if (prevBg === undefined) {
          delete process.env.MEDIA_BACKGROUND_PROCESSING_KINDS;
        } else {
          process.env.MEDIA_BACKGROUND_PROCESSING_KINDS = prevBg;
        }
      }
    });
  });

  describe('4. MediaProcessingService — تحصين التراجع (عدم حذف الخام + فحص الفك + منع وسم غير المتوافق)', () => {
    let tmpRoot: string;
    let savedStoragePath: string | undefined;
    let storage: StorageService;

    beforeAll(() => {
      savedStoragePath = process.env.MEDIA_STORAGE_PATH;
      tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm3-ab-1-proc-'));
      process.env.MEDIA_STORAGE_PATH = tmpRoot;
      storage = new StorageService();
    });

    afterAll(() => {
      if (savedStoragePath === undefined) delete process.env.MEDIA_STORAGE_PATH;
      else process.env.MEDIA_STORAGE_PATH = savedStoragePath;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    type MockAssetUpdateCall = {
      where: { id: number };
      data: {
        originalStorageKey?: string;
        originalStatus?: string;
        isOriginalPlayable?: boolean;
        variantsStatus?: string;
        preferredVariant?: string;
        variantsJson?: string | null;
        processingStatus?: ProcessingStatus;
      };
    };

    function createProcService(ffprobeMock?: Partial<FfprobeService>) {
      const assetUpdateMock = jest.fn<Promise<unknown>, [MockAssetUpdateCall]>(
        () => Promise.resolve({}),
      );
      const prismaMock = {
        mediaAsset: { update: assetUpdateMock },
      };
      const cfgMock = {
        resolveTargetProvider: jest.fn().mockReturnValue('LOCAL'),
      };
      const r2Mock = {};
      const svc = new MediaProcessingService(
        prismaMock as unknown as PrismaService,
        storage,
        cfgMock as unknown as VideoMediaConfig,
        r2Mock as unknown as R2StorageProvider,
        ffprobeMock as unknown as FfprobeService,
      );
      return { svc, assetUpdateMock };
    }

    it('PNG متوافقة: لا يحذف الأصل الخام، يبقي original.png في variants.original + originalStorageKey، ويولد medium/small/thumb WebP', async () => {
      const assetUuid = 'img-png-1';
      const origKey = `platform/${assetUuid}/original.png`;
      const origPath = storage.resolvePath(origKey);
      await fs.promises.mkdir(path.dirname(origPath), { recursive: true });
      const pngBuf = await sharp({
        create: {
          width: 800,
          height: 600,
          channels: 3,
          background: { r: 20, g: 120, b: 220 },
        },
      })
        .png()
        .toBuffer();
      await fs.promises.writeFile(origPath, pngBuf);

      const { svc, assetUpdateMock } = createProcService();
      await svc.processAsset(
        101,
        'platform',
        assetUuid,
        origKey,
        MediaKind.IMAGE,
        'image/png',
      );

      // الأصل الخام لم يُحذف أبداً!
      expect(fs.existsSync(origPath)).toBe(true);
      const finalCall = assetUpdateMock.mock.calls.find(
        (c) => c[0].data.processingStatus === ProcessingStatus.DONE,
      );
      expect(finalCall).toBeDefined();
      const data = finalCall![0].data;
      expect(data.originalStorageKey).toBe(origKey);
      expect(data.originalStatus).toBe('ORIGINAL_STORED');
      expect(data.isOriginalPlayable).toBe(true);
      const parsed = JSON.parse(data.variantsJson!) as Record<
        string,
        { storage_key: string; content_type: string }
      >;
      expect(parsed.original.storage_key).toBe(origKey);
      expect(parsed.original.content_type).toBe('image/png');
      expect(parsed.medium.storage_key).toBe(
        `platform/${assetUuid}/medium.webp`,
      );
      expect(parsed.small.storage_key).toBe(`platform/${assetUuid}/small.webp`);
      expect(parsed.thumb.storage_key).toBe(`platform/${assetUuid}/thumb.webp`);
    });

    it('TIFF غير متوافقة: لا يحذف الأصل الخام، يحوّل medium/small/thumb WebP، ولا يكتب variants.original (isOriginalPlayable=false)', async () => {
      const assetUuid = 'img-tiff-1';
      const origKey = `platform/${assetUuid}/original.tiff`;
      const origPath = storage.resolvePath(origKey);
      await fs.promises.mkdir(path.dirname(origPath), { recursive: true });
      const tiffBuf = await sharp({
        create: {
          width: 400,
          height: 300,
          channels: 3,
          background: { r: 100, g: 50, b: 10 },
        },
      })
        .tiff()
        .toBuffer();
      await fs.promises.writeFile(origPath, tiffBuf);

      const { svc, assetUpdateMock } = createProcService();
      await svc.processAsset(
        102,
        'platform',
        assetUuid,
        origKey,
        MediaKind.IMAGE,
        'image/tiff',
      );

      expect(fs.existsSync(origPath)).toBe(true);
      const finalCall = assetUpdateMock.mock.calls.find(
        (c) => c[0].data.processingStatus === ProcessingStatus.DONE,
      );
      expect(finalCall).toBeDefined();
      const data = finalCall![0].data;
      expect(data.originalStorageKey).toBe(origKey);
      expect(data.isOriginalPlayable).toBe(false);
      expect(data.preferredVariant).toBe('medium');
      const parsed = JSON.parse(data.variantsJson!) as Record<string, unknown>;
      expect(parsed.original).toBeUndefined();
      expect(parsed.medium).toBeDefined();
      expect(parsed.small).toBeDefined();
      expect(parsed.thumb).toBeDefined();
    });

    it('HIGH-1: TIFF في المسار الاحتياطي مع targetProvider=R2 يرفع originalStorageKey إلى R2 أيضاً رغم استبعاد variants.original', async () => {
      const assetUuid = 'img-tiff-r2-fallback';
      const origKey = `platform/${assetUuid}/original.tiff`;
      const origPath = storage.resolvePath(origKey);
      await fs.promises.mkdir(path.dirname(origPath), { recursive: true });
      const tiffBuf = await sharp({
        create: {
          width: 320,
          height: 240,
          channels: 3,
          background: { r: 30, g: 140, b: 200 },
        },
      })
        .tiff()
        .toBuffer();
      await fs.promises.writeFile(origPath, tiffBuf);

      const assetUpdateMock = jest.fn(() => Promise.resolve({}));
      const uploadFromFileMock = jest
        .fn()
        .mockImplementation((localPath: string, key: string) =>
          Promise.resolve({
            key,
            sizeBytes: fs.statSync(localPath).size,
            sha256Hex: 'a'.repeat(64),
          }),
        );
      const svc = new MediaProcessingService(
        { mediaAsset: { update: assetUpdateMock } } as unknown as PrismaService,
        storage,
        {
          resolveTargetProvider: jest.fn().mockReturnValue('R2'),
        } as unknown as VideoMediaConfig,
        {
          uploadFromFile: uploadFromFileMock,
          deleteObject: jest.fn(),
        } as unknown as R2StorageProvider,
      );

      await svc.processAsset(
        199,
        'platform',
        assetUuid,
        origKey,
        MediaKind.IMAGE,
        'image/tiff',
      );

      const uploadedKeys = (
        uploadFromFileMock.mock.calls as Array<[string, string]>
      ).map((c) => c[1]);
      expect(uploadedKeys).toContain(origKey);
      expect(uploadedKeys).toContain(`platform/${assetUuid}/medium.webp`);
      expect(uploadedKeys).toContain(`platform/${assetUuid}/small.webp`);
      expect(uploadedKeys).toContain(`platform/${assetUuid}/thumb.webp`);

      const typedCalls = assetUpdateMock.mock.calls as unknown as Array<
        [
          {
            data: {
              storageProvider: string;
              originalStorageKey: string;
              isOriginalPlayable: boolean;
              variantsJson: string;
            };
          },
        ]
      >;
      const finalCall = typedCalls.at(-1)![0];
      expect(finalCall.data.storageProvider).toBe('R2');
      expect(finalCall.data.originalStorageKey).toBe(origKey);
      expect(finalCall.data.isOriginalPlayable).toBe(false);
      const parsed = JSON.parse(finalCall.data.variantsJson) as Record<
        string,
        unknown
      >;
      expect(parsed.original).toBeUndefined();
      expect(parsed.medium).toBeDefined();
    });

    it('صورة تالفة بامتداد JPEG: تفشل عند sharp ← processingStatus=ERROR + variantsJson=null + بقاء الأصل الخام', async () => {
      const assetUuid = 'img-corrupt-1';
      const origKey = `platform/${assetUuid}/original.jpg`;
      const origPath = storage.resolvePath(origKey);
      await fs.promises.mkdir(path.dirname(origPath), { recursive: true });
      await fs.promises.writeFile(
        origPath,
        Buffer.from('not-a-valid-jpeg-bytes'),
      );

      const { svc, assetUpdateMock } = createProcService();
      await svc.processAsset(
        103,
        'platform',
        assetUuid,
        origKey,
        MediaKind.IMAGE,
        'image/jpeg',
      );

      expect(fs.existsSync(origPath)).toBe(true);
      const errCall = assetUpdateMock.mock.calls.find(
        (c) => c[0].data.processingStatus === ProcessingStatus.ERROR,
      );
      expect(errCall).toBeDefined();
      expect(errCall![0].data).toMatchObject({
        originalStorageKey: origKey,
        isOriginalPlayable: false,
        variantsStatus: 'FAILED',
        variantsJson: null,
        processingStatus: ProcessingStatus.ERROR,
      });
    });

    it('الصوت: يرفض audio/ogg عند تعطيل الطابور ويرفض MP3 تالف يفشل في ffprobe، ويمرر MP3 صالح', async () => {
      const oggUuid = 'aud-ogg-1';
      const oggKey = `platform/${oggUuid}/original.ogg`;
      const oggPath = storage.resolvePath(oggKey);
      await fs.promises.mkdir(path.dirname(oggPath), { recursive: true });
      await fs.promises.writeFile(oggPath, Buffer.from('OggS-test'));

      const oggProbe = { probeAudio: jest.fn() };
      const { svc: oggSvc, assetUpdateMock: oggUpdates } =
        createProcService(oggProbe);
      await oggSvc.processAsset(
        201,
        'platform',
        oggUuid,
        oggKey,
        MediaKind.AUDIO,
        'audio/ogg',
      );
      expect(oggProbe.probeAudio).not.toHaveBeenCalled();
      const oggErr = oggUpdates.mock.calls.at(-1)?.[0];
      expect(oggErr?.where).toEqual({ id: 201 });
      expect(oggErr?.data).toMatchObject({
        processingStatus: ProcessingStatus.ERROR,
        variantsJson: null,
        variantsStatus: 'FAILED',
        isOriginalPlayable: false,
      });

      const badMp3Uuid = 'aud-bad-mp3';
      const badMp3Key = `platform/${badMp3Uuid}/original.mp3`;
      const badMp3Path = storage.resolvePath(badMp3Key);
      await fs.promises.mkdir(path.dirname(badMp3Path), { recursive: true });
      await fs.promises.writeFile(badMp3Path, Buffer.from('ID3-corrupt'));

      const failProbe = {
        probeAudio: jest.fn().mockResolvedValue({
          valid: false,
          errors: ['AUDIO_STREAM_MISSING'],
          info: null,
        }),
      };
      const { svc: badSvc, assetUpdateMock: badUpdates } =
        createProcService(failProbe);
      await badSvc.processAsset(
        202,
        'platform',
        badMp3Uuid,
        badMp3Key,
        MediaKind.AUDIO,
        'audio/mpeg',
      );
      expect(failProbe.probeAudio).toHaveBeenCalledTimes(1);
      const badErr = badUpdates.mock.calls.at(-1)?.[0];
      expect(badErr?.where).toEqual({ id: 202 });
      expect(badErr?.data).toMatchObject({
        processingStatus: ProcessingStatus.ERROR,
        variantsJson: null,
        isOriginalPlayable: false,
      });

      const okMp3Uuid = 'aud-ok-mp3';
      const okMp3Key = `platform/${okMp3Uuid}/original.mp3`;
      const okMp3Path = storage.resolvePath(okMp3Key);
      await fs.promises.mkdir(path.dirname(okMp3Path), { recursive: true });
      await fs.promises.writeFile(okMp3Path, Buffer.from('ID3-valid-audio'));

      const okProbe = {
        probeAudio: jest.fn().mockResolvedValue({
          valid: true,
          errors: [],
          info: {
            audioCodec: 'mp3',
            durationSec: 12.5,
            channels: 1,
            bitRate: 64_000,
            sampleRate: 44_100,
            formatName: 'mp3',
          },
        }),
      };
      const { svc: okSvc, assetUpdateMock: okUpdates } =
        createProcService(okProbe);
      await okSvc.processAsset(
        203,
        'platform',
        okMp3Uuid,
        okMp3Key,
        MediaKind.AUDIO,
        'audio/mpeg',
      );
      const okLast = okUpdates.mock.calls.at(-1)?.[0];
      expect(okLast?.where).toEqual({ id: 203 });
      expect(okLast?.data).toMatchObject({
        processingStatus: ProcessingStatus.DONE,
        originalStorageKey: okMp3Key,
        isOriginalPlayable: true,
      });
    });
  });

  describe('5. FfprobeService.probeAudio — التحقق من المسار الصوتي والمدة', () => {
    it('يقبل مساراً صوتياً صحيحاً ويرفض الفيديو الصامت أو التالف', async () => {
      const cfg = new VideoMediaConfig();
      const ffprobe = new FfprobeService(cfg);
      const execSpy = jest.spyOn(
        ffprobe as unknown as {
          execFfprobe: (p: string) => Promise<string>;
        },
        'execFfprobe',
      );

      execSpy.mockResolvedValueOnce(
        JSON.stringify({
          format: { format_name: 'mp3', duration: '15.25', bit_rate: '96000' },
          streams: [
            {
              codec_type: 'audio',
              codec_name: 'mp3',
              channels: 2,
              sample_rate: '44100',
              bit_rate: '96000',
            },
          ],
        }),
      );
      const valid = await ffprobe.probeAudio('/tmp/ok.mp3');
      expect(valid).toEqual({
        valid: true,
        errors: [],
        info: {
          audioCodec: 'mp3',
          durationSec: 15.25,
          channels: 2,
          bitRate: 96_000,
          sampleRate: 44_100,
          formatName: 'mp3',
        },
      });

      execSpy.mockResolvedValueOnce(
        JSON.stringify({
          format: { format_name: 'mov,mp4', duration: '10.0' },
          streams: [{ codec_type: 'video', codec_name: 'h264' }],
        }),
      );
      const silentVideo = await ffprobe.probeAudio('/tmp/video-only.mp4');
      expect(silentVideo.valid).toBe(false);
      expect(silentVideo.errors[0]).toContain('AUDIO_STREAM_MISSING');

      execSpy.mockRejectedValueOnce(new Error('Invalid data found'));
      const corrupt = await ffprobe.probeAudio('/tmp/corrupt.mp3');
      expect(corrupt.valid).toBe(false);
      expect(corrupt.errors[0]).toContain('AUDIO_FFPROBE_FAILED');
    });
  });
});

// التحقق من استخدام MediaProcessingService.deleteFile متوافق مع الاختبارات دون أي حذف للأصل
export { ConflictException };
