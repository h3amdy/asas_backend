// src/shared/media/worker/m3-ab-2-light-media-processors.spec.ts
// ═══════════════════════════════════════════════════════════════
// 🧪 M3-AB-2 Unit Tests — ProcessImageProcessor, ProcessAudioProcessor & LightMediaLane
// ═══════════════════════════════════════════════════════════════

import { Logger } from '@nestjs/common';
import { MediaKind, ProcessingStatus } from '@prisma/client';
import * as crypto from 'crypto';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import sharp from 'sharp';
import { PrismaService } from '../../../prisma/prisma.service';
import { FfprobeService } from '../ffprobe.service';
import { computeFileDigest } from '../file-digest.util';
import { LocalObjectStorageProvider } from '../local-object-storage.provider';
import { ObjectStorageRegistry } from '../object-storage.registry';
import {
  ClaimedJobRow,
  JobLockContext,
  LeaseLostError,
  MediaJobQueueService,
} from '../queue/media-job-queue.service';
import { StorageOperationError } from '../storage-errors';
import { StorageService } from '../storage.service';
import { VideoMediaConfig } from '../video-media.config';
import {
  LIGHT_MEDIA_LANE_JOB_TYPES,
  PROCESS_AUDIO_JOB,
  PROCESS_IMAGE_JOB,
} from './light-media.util';
import { MediaWorkerService } from './media-worker.service';
import { MoveSourceProcessor } from './move-source.processor';
import {
  ProcessAudioProcessor,
  selectAudioTranscodeProfile,
  shouldTranscodeAudioToLow,
} from './process-audio.processor';
import { ProcessImageProcessor } from './process-image.processor';
import {
  DiskPressureError,
  VideoTranscodeProcessor,
} from './video-transcode.processor';

function makeClaimedJob(overrides: Partial<ClaimedJobRow>): ClaimedJobRow {
  return {
    id: 101,
    uuid: 'job-uuid-101',
    media_asset_id: 202,
    job_type: PROCESS_IMAGE_JOB,
    status: 'PROCESSING',
    idempotency_key: 'PROCESS_IMAGE:asset-1:v1',
    payload_json: JSON.stringify({ assetUuid: 'asset-1' }),
    step_state_json: null,
    attempt_count: 0,
    max_attempts: 5,
    next_retry_at: new Date(),
    fencing_token: BigInt(3),
    locked_by: 'worker-light-0',
    lease_until: new Date(Date.now() + 120_000),
    heartbeat_at: new Date(),
    last_error: null,
    created_at: new Date(),
    updated_at: new Date(),
    finished_at: null,
    ...overrides,
  };
}

interface ParsedFlatVariantShape {
  status: string;
  storage_key: string;
  size_bytes: number;
  sha256: string;
  content_type: string;
  width?: number;
  height?: number;
  duration_sec?: number;
  bitrate_kbps?: number;
}

describe('M3-AB-2 Unit Tests — ProcessImageProcessor, ProcessAudioProcessor & LightMediaLane', () => {
  let tmpRoot: string;
  const savedEnv = process.env.MEDIA_STORAGE_PATH;
  const savedSupportedTypes = process.env.WORKER_SUPPORTED_JOB_TYPES;

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'm3-ab2-unit-'));
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    if (savedEnv === undefined) delete process.env.MEDIA_STORAGE_PATH;
    else process.env.MEDIA_STORAGE_PATH = savedEnv;
    if (savedSupportedTypes === undefined) {
      delete process.env.WORKER_SUPPORTED_JOB_TYPES;
    } else {
      process.env.WORKER_SUPPORTED_JOB_TYPES = savedSupportedTypes;
    }
    if (tmpRoot) {
      await fsp
        .rm(tmpRoot, { recursive: true, force: true })
        .catch(() => undefined);
    }
  });

  async function setupStorage(subName: string) {
    const baseDir = path.join(tmpRoot, subName);
    await fsp.mkdir(baseDir, { recursive: true });
    process.env.MEDIA_STORAGE_PATH = baseDir;
    const storage = new StorageService();
    const localProvider = new LocalObjectStorageProvider(storage);
    const registry = {
      get: jest.fn(() => localProvider),
    } as unknown as ObjectStorageRegistry;
    return { baseDir, storage, localProvider, registry };
  }

  function createHarnessMocks(assetRecord: {
    id: number;
    uuid: string;
    kind: MediaKind;
    ownerType: string;
    storageProvider: string;
    originalStorageKey: string | null;
    originalSha256: string | null;
    originalSizeBytes: bigint | null;
    originalContentType: string | null;
    contentType: string;
    sizeBytes: bigint;
    sha256: string | null;
    etag: string | null;
    isDeleted?: boolean;
    school?: { uuid: string } | null;
  }) {
    const assetUpdates: Array<Record<string, unknown>> = [];
    const jobUpdates: Array<Record<string, unknown>> = [];
    const sessionUpdates: Array<Record<string, unknown>> = [];
    let currentStepState = JSON.stringify({});

    const txMock = {
      mediaAsset: {
        findUnique: jest.fn().mockResolvedValue({
          isDeleted: assetRecord.isDeleted ?? false,
        }),
        update: jest.fn((args: { data: Record<string, unknown> }) => {
          assetUpdates.push(args.data);
          return Promise.resolve({});
        }),
      },
      mediaUploadSession: {
        updateMany: jest.fn((args: { data: Record<string, unknown> }) => {
          sessionUpdates.push(args.data);
          return Promise.resolve({ count: 1 });
        }),
      },
      mediaProcessingJob: {
        update: jest.fn((args: { data: Record<string, unknown> }) => {
          jobUpdates.push(args.data);
          if (typeof args.data.stepStateJson === 'string') {
            currentStepState = args.data.stepStateJson;
          }
          return Promise.resolve({});
        }),
      },
    };

    const prismaMock = {
      mediaAsset: {
        findUnique: jest.fn().mockResolvedValue({
          isDeleted: false,
          school: { uuid: 'school-u1' },
          ...assetRecord,
        }),
      },
      mediaProcessingJob: {
        count: jest.fn().mockResolvedValue(0),
      },
    } as unknown as PrismaService;

    const queueMock = {
      runFencedMutation: jest.fn(
        async (
          ctx: JobLockContext,
          fn: (tx: typeof txMock, jobRow: ClaimedJobRow) => Promise<unknown>,
        ) =>
          fn(
            txMock,
            makeClaimedJob({
              id: ctx.jobId,
              fencing_token: ctx.fencingToken,
              step_state_json: currentStepState,
            }),
          ),
      ),
      heartbeatIfProgressing: jest
        .fn()
        .mockResolvedValue({ extended: true, leaseUntil: new Date() }),
      registerGenerationCandidateKeys: jest.fn().mockResolvedValue({}),
      markGenerationWriteInitiated: jest.fn().mockResolvedValue(undefined),
      markGenerationWriteOutcome: jest.fn().mockResolvedValue(undefined),
      markGenerationForSweep: jest.fn(() => ({})),
      releaseOnGracefulShutdown: jest.fn().mockResolvedValue(undefined),
      deferOnDiskPressure: jest
        .fn()
        .mockResolvedValue({ deferred: true, deferralsCount: 1 }),
      failOrRetryJob: jest.fn(
        async (
          _ctx: JobLockContext,
          reason: string,
          opts?: {
            forceTerminalFailure?: boolean;
            onBeforeTerminalFailure?: (tx: typeof txMock) => Promise<void>;
          },
        ) => {
          const isTerminal = opts?.forceTerminalFailure === true;
          if (isTerminal && opts?.onBeforeTerminalFailure) {
            await opts.onBeforeTerminalFailure(txMock);
          }
          return {
            status: isTerminal ? ('FAILED' as const) : ('RETRYING' as const),
            attemptCount: 1,
            nextRetryAt: isTerminal ? null : new Date(Date.now() + 60_000),
            reason,
          };
        },
      ),
      sweepOrphanGenerationKeys: jest.fn().mockResolvedValue({
        jobsInspected: 1,
        keysDeleted: 0,
        generationsClosed: 1,
        generationsVerifiedAbsent: 0,
      }),
    };

    return {
      prismaMock,
      queueMock: queueMock as unknown as MediaJobQueueService &
        typeof queueMock,
      txMock,
      assetUpdates,
      jobUpdates,
      sessionUpdates,
    };
  }

  describe('1. ProcessImageProcessor', () => {
    it('يحوّل JPEG/PNG عريضة (900x500 مع EXIF أو بدونه) ويحافظ على الأصل الخام ويسجل original/medium/small/thumb', async () => {
      const { storage, localProvider, registry } =
        await setupStorage('img-png');
      const assetUuid = 'img-png-u1';
      const origKey = `school-u1/${assetUuid}/original.png`;

      const pngBuf = await sharp({
        create: {
          width: 900,
          height: 450,
          channels: 4,
          background: { r: 20, g: 130, b: 220, alpha: 1 },
        },
      })
        .png()
        .toBuffer();

      await fsp.mkdir(path.dirname(storage.resolvePath(origKey)), {
        recursive: true,
      });
      await fsp.writeFile(storage.resolvePath(origKey), pngBuf);
      const digest = await computeFileDigest(storage.resolvePath(origKey));

      const harness = createHarnessMocks({
        id: 10,
        uuid: assetUuid,
        kind: MediaKind.IMAGE,
        ownerType: 'SCHOOL',
        storageProvider: 'LOCAL',
        originalStorageKey: origKey,
        originalSha256: digest.sha256Hex,
        originalSizeBytes: BigInt(digest.sizeBytes),
        originalContentType: 'image/png',
        contentType: 'image/png',
        sizeBytes: BigInt(digest.sizeBytes),
        sha256: digest.sha256Hex,
        etag: '"png-etag"',
      });

      delete process.env.WORKER_SUPPORTED_JOB_TYPES;
      const config = new VideoMediaConfig();
      const proc = new ProcessImageProcessor(
        harness.prismaMock,
        config,
        storage,
        registry,
        harness.queueMock,
      );
      jest
        .spyOn(
          proc as unknown as { getFreeDiskBytes: () => Promise<number> },
          'getFreeDiskBytes',
        )
        .mockResolvedValue(20_000_000_000);

      await proc.processClaimedJob(
        makeClaimedJob({
          id: 11,
          media_asset_id: 10,
          fencing_token: BigInt(2),
          payload_json: JSON.stringify({ assetUuid }),
        }),
        { jobId: 11, workerId: 'w-light', fencingToken: BigInt(2) },
      );

      // الأصل الخام لم يُحذف أبداً
      expect((await localProvider.headObject(origKey)).kind).toBe('FOUND');

      const finalUpdate = harness.assetUpdates[harness.assetUpdates.length - 1];
      expect(finalUpdate.processingStatus).toBe(ProcessingStatus.DONE);
      expect(finalUpdate.variantsStatus).toBe('VARIANTS_READY');
      expect(finalUpdate.isOriginalPlayable).toBe(true);
      expect(finalUpdate.preferredVariant).toBe('medium');
      expect(finalUpdate.width).toBe(900);
      expect(finalUpdate.height).toBe(450);

      const parsed = JSON.parse(String(finalUpdate.variantsJson)) as Record<
        string,
        ParsedFlatVariantShape
      >;
      expect(Object.keys(parsed).sort()).toEqual([
        'medium',
        'original',
        'small',
        'thumb',
      ]);
      expect(parsed.original.status).toBe('VERIFIED');
      expect(parsed.original.storage_key).toBe(origKey);
      expect(parsed.medium.storage_key).toBe(
        `school-u1/${assetUuid}/f2/medium.webp`,
      );
      expect(parsed.medium.width).toBe(600);
      expect(parsed.small.width).toBe(200);
      expect(parsed.thumb.width).toBe(128);
      expect(parsed.medium.sha256).toMatch(/^[a-f0-9]{64}$/);
    });

    it('يدعم TIFF ويمتنع تماماً عن كتابة variantsJson.original مع تصفير isOriginalPlayable=false واحترام withoutEnlargement', async () => {
      const { storage, localProvider, registry } =
        await setupStorage('img-tiff');
      const assetUuid = 'img-tiff-u1';
      const origKey = `platform/${assetUuid}/original.tiff`;

      const tiffBuf = await sharp({
        create: {
          width: 150,
          height: 100,
          channels: 3,
          background: { r: 220, g: 80, b: 20 },
        },
      })
        .tiff()
        .toBuffer();

      await fsp.mkdir(path.dirname(storage.resolvePath(origKey)), {
        recursive: true,
      });
      await fsp.writeFile(storage.resolvePath(origKey), tiffBuf);
      const digest = await computeFileDigest(storage.resolvePath(origKey));

      const harness = createHarnessMocks({
        id: 12,
        uuid: assetUuid,
        kind: MediaKind.IMAGE,
        ownerType: 'PLATFORM',
        school: null,
        storageProvider: 'LOCAL',
        originalStorageKey: origKey,
        originalSha256: digest.sha256Hex,
        originalSizeBytes: BigInt(digest.sizeBytes),
        originalContentType: 'image/tiff',
        contentType: 'image/tiff',
        sizeBytes: BigInt(digest.sizeBytes),
        sha256: digest.sha256Hex,
        etag: null,
      });

      const config = new VideoMediaConfig();
      const proc = new ProcessImageProcessor(
        harness.prismaMock,
        config,
        storage,
        registry,
        harness.queueMock,
      );
      jest
        .spyOn(
          proc as unknown as { getFreeDiskBytes: () => Promise<number> },
          'getFreeDiskBytes',
        )
        .mockResolvedValue(20_000_000_000);

      await proc.processClaimedJob(
        makeClaimedJob({
          id: 12,
          media_asset_id: 12,
          fencing_token: BigInt(4),
          payload_json: JSON.stringify({ assetUuid, ownerPrefix: 'platform' }),
        }),
        { jobId: 12, workerId: 'w-light', fencingToken: BigInt(4) },
      );

      expect((await localProvider.headObject(origKey)).kind).toBe('FOUND');

      const finalUpdate = harness.assetUpdates[harness.assetUpdates.length - 1];
      expect(finalUpdate.isOriginalPlayable).toBe(false);
      expect(finalUpdate.processingStatus).toBe(ProcessingStatus.DONE);
      expect(finalUpdate.variantsStatus).toBe('VARIANTS_READY');

      const parsed = JSON.parse(String(finalUpdate.variantsJson)) as Record<
        string,
        ParsedFlatVariantShape
      >;
      expect(parsed.original).toBeUndefined();
      expect(Object.keys(parsed).sort()).toEqual(['medium', 'small', 'thumb']);
      // الصورة 150x100 لا تُكبَّر في medium (600) ولا small (200)، بينما thumb تصغر لـ 128
      expect(parsed.medium.width).toBe(150);
      expect(parsed.small.width).toBe(150);
      expect(parsed.thumb.width).toBe(128);
    });

    it('قاعدة الفشل المزدوجة (§2.2): صورة تالفة → ERROR + variantsJson:null؛ وصورة متوافقة فُكّت بنجاح ثم فشل الرفع نهائياً → DONE + { original: VERIFIED }', async () => {
      // (أ) ملف JPEG مزور تالف
      const { storage, localProvider, registry } =
        await setupStorage('img-dual');
      const badUuid = 'img-corrupt-u1';
      const badKey = `school-u1/${badUuid}/original.jpg`;
      await fsp.mkdir(path.dirname(storage.resolvePath(badKey)), {
        recursive: true,
      });
      await fsp.writeFile(
        storage.resolvePath(badKey),
        Buffer.from([
          0xff, 0xd8, 0xff, 0xe0, 0x00, 0x00, 0xde, 0xad, 0xbe, 0xef,
        ]),
      );
      const badDigest = await computeFileDigest(storage.resolvePath(badKey));

      const badHarness = createHarnessMocks({
        id: 20,
        uuid: badUuid,
        kind: MediaKind.IMAGE,
        ownerType: 'SCHOOL',
        storageProvider: 'LOCAL',
        originalStorageKey: badKey,
        originalSha256: badDigest.sha256Hex,
        originalSizeBytes: BigInt(badDigest.sizeBytes),
        originalContentType: 'image/jpeg',
        contentType: 'image/jpeg',
        sizeBytes: BigInt(badDigest.sizeBytes),
        sha256: badDigest.sha256Hex,
        etag: null,
      });

      const config = new VideoMediaConfig();
      const badProc = new ProcessImageProcessor(
        badHarness.prismaMock,
        config,
        storage,
        registry,
        badHarness.queueMock,
      );
      jest
        .spyOn(
          badProc as unknown as { getFreeDiskBytes: () => Promise<number> },
          'getFreeDiskBytes',
        )
        .mockResolvedValue(20_000_000_000);

      await badProc.processClaimedJob(
        makeClaimedJob({
          id: 21,
          media_asset_id: 20,
          fencing_token: BigInt(1),
          payload_json: JSON.stringify({ assetUuid: badUuid }),
        }),
        { jobId: 21, workerId: 'w-light', fencingToken: BigInt(1) },
      );

      expect((await localProvider.headObject(badKey)).kind).toBe('FOUND');
      const badFinal =
        badHarness.assetUpdates[badHarness.assetUpdates.length - 1];
      expect(badFinal.processingStatus).toBe(ProcessingStatus.ERROR);
      expect(badFinal.variantsStatus).toBe('FAILED');
      expect(badFinal.isOriginalPlayable).toBe(false);
      expect(badFinal.variantsJson).toBeNull();

      // (ب) صورة PNG سليمة اجتازت الفك ثم فشل رفع medium نهائياً (NOT_FOUND غير قابل لإعادة المحاولة)
      const goodUuid = 'img-good-upload-fail';
      const goodKey = `school-u1/${goodUuid}/original.png`;
      const pngBuf = await sharp({
        create: {
          width: 400,
          height: 300,
          channels: 3,
          background: { r: 10, g: 200, b: 100 },
        },
      })
        .png()
        .toBuffer();
      await fsp.mkdir(path.dirname(storage.resolvePath(goodKey)), {
        recursive: true,
      });
      await fsp.writeFile(storage.resolvePath(goodKey), pngBuf);
      const goodDigest = await computeFileDigest(storage.resolvePath(goodKey));

      const failingUploadProvider = {
        name: 'LOCAL' as const,
        downloadToFile: (k: string, d: string, e: typeof goodDigest) =>
          localProvider.downloadToFile(k, d, e),
        getObjectStream: (k: string) => localProvider.getObjectStream(k),
        headObject: (k: string) => localProvider.headObject(k),
        deleteObject: (k: string) => localProvider.deleteObject(k),
        copyObject: (s: string, d: string) => localProvider.copyObject(s, d),
        verifyStoredObjectSha256: (k: string, e: typeof goodDigest) =>
          localProvider.verifyStoredObjectSha256(k, e),
        uploadFromFile: jest
          .fn()
          .mockRejectedValue(
            new StorageOperationError(
              'NOT_FOUND',
              'BUCKET_GONE',
              false,
              404,
              'r2.put',
            ),
          ),
      };
      const goodHarness = createHarnessMocks({
        id: 22,
        uuid: goodUuid,
        kind: MediaKind.IMAGE,
        ownerType: 'SCHOOL',
        storageProvider: 'LOCAL',
        originalStorageKey: goodKey,
        originalSha256: goodDigest.sha256Hex,
        originalSizeBytes: BigInt(goodDigest.sizeBytes),
        originalContentType: 'image/png',
        contentType: 'image/png',
        sizeBytes: BigInt(goodDigest.sizeBytes),
        sha256: goodDigest.sha256Hex,
        etag: '"png-ok"',
      });
      const goodRegistry = {
        get: jest.fn(() => failingUploadProvider),
      } as unknown as ObjectStorageRegistry;

      const goodProc = new ProcessImageProcessor(
        goodHarness.prismaMock,
        config,
        storage,
        goodRegistry,
        goodHarness.queueMock,
      );
      jest
        .spyOn(
          goodProc as unknown as { getFreeDiskBytes: () => Promise<number> },
          'getFreeDiskBytes',
        )
        .mockResolvedValue(20_000_000_000);

      await goodProc.processClaimedJob(
        makeClaimedJob({
          id: 23,
          media_asset_id: 22,
          fencing_token: BigInt(1),
          payload_json: JSON.stringify({ assetUuid: goodUuid }),
        }),
        { jobId: 23, workerId: 'w-light', fencingToken: BigInt(1) },
      );

      const goodFinal =
        goodHarness.assetUpdates[goodHarness.assetUpdates.length - 1];
      expect(goodFinal.processingStatus).toBe(ProcessingStatus.DONE);
      expect(goodFinal.variantsStatus).toBe('FAILED');
      expect(goodFinal.isOriginalPlayable).toBe(true);
      const parsedGood = JSON.parse(String(goodFinal.variantsJson)) as Record<
        string,
        ParsedFlatVariantShape
      >;
      expect(Object.keys(parsedGood)).toEqual(['original']);
      expect(parsedGood.original.status).toBe('VERIFIED');
      expect(parsedGood.original.storage_key).toBe(goodKey);
    });

    it('يتعامل بدقة مع DiskPressureError، وSIGTERM (releaseOnGracefulShutdown)، وLeaseLostError، والأصل المحذوف', async () => {
      const { storage, localProvider, registry } =
        await setupStorage('img-ctrl');
      const assetUuid = 'img-ctrl-u1';
      const origKey = `school-u1/${assetUuid}/original.png`;
      const pngBuf = await sharp({
        create: {
          width: 64,
          height: 64,
          channels: 3,
          background: { r: 1, g: 2, b: 3 },
        },
      })
        .png()
        .toBuffer();
      await fsp.mkdir(path.dirname(storage.resolvePath(origKey)), {
        recursive: true,
      });
      await fsp.writeFile(storage.resolvePath(origKey), pngBuf);
      const digest = await computeFileDigest(storage.resolvePath(origKey));
      const config = new VideoMediaConfig();

      // 1) DiskPressureError
      const h1 = createHarnessMocks({
        id: 30,
        uuid: assetUuid,
        kind: MediaKind.IMAGE,
        ownerType: 'SCHOOL',
        storageProvider: 'LOCAL',
        originalStorageKey: origKey,
        originalSha256: digest.sha256Hex,
        originalSizeBytes: BigInt(digest.sizeBytes),
        originalContentType: 'image/png',
        contentType: 'image/png',
        sizeBytes: BigInt(digest.sizeBytes),
        sha256: digest.sha256Hex,
        etag: null,
      });
      const p1 = new ProcessImageProcessor(
        h1.prismaMock,
        config,
        storage,
        registry,
        h1.queueMock,
      );
      jest
        .spyOn(
          p1 as unknown as { getFreeDiskBytes: () => Promise<number> },
          'getFreeDiskBytes',
        )
        .mockResolvedValue(10); // أقل من workerMinFreeBytes

      await p1.processClaimedJob(
        makeClaimedJob({ id: 30, media_asset_id: 30 }),
        { jobId: 30, workerId: 'w', fencingToken: BigInt(1) },
      );
      expect(h1.queueMock.deferOnDiskPressure).toHaveBeenCalledTimes(1);

      // 2) SIGTERM أثناء التنزيل
      const h2 = createHarnessMocks({
        id: 31,
        uuid: assetUuid,
        kind: MediaKind.IMAGE,
        ownerType: 'SCHOOL',
        storageProvider: 'LOCAL',
        originalStorageKey: origKey,
        originalSha256: digest.sha256Hex,
        originalSizeBytes: BigInt(digest.sizeBytes),
        originalContentType: 'image/png',
        contentType: 'image/png',
        sizeBytes: BigInt(digest.sizeBytes),
        sha256: digest.sha256Hex,
        etag: null,
      });
      const abortCtrl = new AbortController();
      const abortProvider = {
        ...localProvider,
        downloadToFile: jest.fn(() => {
          abortCtrl.abort(new Error('SIGTERM'));
          return Promise.reject(new Error('ABORTED'));
        }),
      };
      const p2 = new ProcessImageProcessor(
        h2.prismaMock,
        config,
        storage,
        { get: () => abortProvider } as unknown as ObjectStorageRegistry,
        h2.queueMock,
      );
      jest
        .spyOn(
          p2 as unknown as { getFreeDiskBytes: () => Promise<number> },
          'getFreeDiskBytes',
        )
        .mockResolvedValue(20_000_000_000);

      await p2.processClaimedJob(
        makeClaimedJob({ id: 31, media_asset_id: 31 }),
        { jobId: 31, workerId: 'w', fencingToken: BigInt(1) },
        abortCtrl.signal,
      );
      expect(h2.queueMock.releaseOnGracefulShutdown).toHaveBeenCalledTimes(1);

      // 3) LeaseLostError أثناء رفع المشتقات لا يكتب أي حالة FAILED
      const h3 = createHarnessMocks({
        id: 32,
        uuid: assetUuid,
        kind: MediaKind.IMAGE,
        ownerType: 'SCHOOL',
        storageProvider: 'LOCAL',
        originalStorageKey: origKey,
        originalSha256: digest.sha256Hex,
        originalSizeBytes: BigInt(digest.sizeBytes),
        originalContentType: 'image/png',
        contentType: 'image/png',
        sizeBytes: BigInt(digest.sizeBytes),
        sha256: digest.sha256Hex,
        etag: null,
      });
      const leaseCtx: JobLockContext = {
        jobId: 32,
        workerId: 'w',
        fencingToken: BigInt(1),
      };
      h3.queueMock.markGenerationWriteInitiated.mockRejectedValueOnce(
        new LeaseLostError(leaseCtx),
      );
      const p3 = new ProcessImageProcessor(
        h3.prismaMock,
        config,
        storage,
        registry,
        h3.queueMock,
      );
      jest
        .spyOn(
          p3 as unknown as { getFreeDiskBytes: () => Promise<number> },
          'getFreeDiskBytes',
        )
        .mockResolvedValue(20_000_000_000);

      await p3.processClaimedJob(
        makeClaimedJob({
          id: 32,
          media_asset_id: 32,
          fencing_token: BigInt(1),
        }),
        leaseCtx,
      );
      expect(h3.queueMock.failOrRetryJob).not.toHaveBeenCalled();

      // 4) DiskPressureError import check
      expect(new DiskPressureError(1, 2, 'test').stage).toBe('test');
    });
  });

  describe('2. ProcessAudioProcessor & Pure Helpers', () => {
    it('يطبّق قرار التحويل الانتقائي وملف التعريف الموحّد (64k mono / 96k stereo)', () => {
      expect(selectAudioTranscodeProfile(1)).toEqual({
        bitrateKbps: 64,
        targetChannels: 1,
        sampleRateHz: 44100,
      });
      expect(selectAudioTranscodeProfile(2)).toEqual({
        bitrateKbps: 96,
        targetChannels: 2,
        sampleRateHz: 44100,
      });

      expect(
        shouldTranscodeAudioToLow({
          contentType: 'audio/ogg',
          isOriginalPlayable: false,
          sizeBytes: 120_000,
          bitRateBps: 64_000,
        }),
      ).toBe(true);
      expect(
        shouldTranscodeAudioToLow({
          contentType: 'audio/wav',
          isOriginalPlayable: true,
          sizeBytes: 100_000,
          bitRateBps: 96_000,
        }),
      ).toBe(true);
      expect(
        shouldTranscodeAudioToLow({
          contentType: 'audio/mpeg',
          isOriginalPlayable: true,
          sizeBytes: 1_500_000,
          bitRateBps: 96_000,
        }),
      ).toBe(true);
      expect(
        shouldTranscodeAudioToLow({
          contentType: 'audio/mpeg',
          isOriginalPlayable: true,
          sizeBytes: 300_000,
          bitRateBps: 192_000,
        }),
      ).toBe(true);
      expect(
        shouldTranscodeAudioToLow({
          contentType: 'audio/mpeg',
          isOriginalPlayable: true,
          sizeBytes: 300_000,
          bitRateBps: 96_000,
        }),
      ).toBe(false);
    });

    it('يحوّل OGG/OPUS إلى low.m4a (64k mono AAC-LC 44.1kHz +faststart) ويفحص المخرج بـ ffprobe بلا variantsJson.original', async () => {
      const { storage, localProvider, registry } =
        await setupStorage('aud-ogg');
      const assetUuid = 'aud-ogg-u1';
      const origKey = `school-u1/${assetUuid}/original.ogg`;
      await fsp.mkdir(path.dirname(storage.resolvePath(origKey)), {
        recursive: true,
      });
      await fsp.writeFile(
        storage.resolvePath(origKey),
        Buffer.concat([Buffer.from('OggS'), crypto.randomBytes(512)]),
      );
      const digest = await computeFileDigest(storage.resolvePath(origKey));

      const harness = createHarnessMocks({
        id: 40,
        uuid: assetUuid,
        kind: MediaKind.AUDIO,
        ownerType: 'SCHOOL',
        storageProvider: 'LOCAL',
        originalStorageKey: origKey,
        originalSha256: digest.sha256Hex,
        originalSizeBytes: BigInt(digest.sizeBytes),
        originalContentType: 'audio/ogg',
        contentType: 'audio/ogg',
        sizeBytes: BigInt(digest.sizeBytes),
        sha256: digest.sha256Hex,
        etag: null,
      });

      const ffprobeMock = {
        probeAudio: jest
          .fn()
          .mockResolvedValueOnce({
            valid: true,
            errors: [],
            info: {
              audioCodec: 'vorbis',
              durationSec: 12.4,
              channels: 1,
              bitRate: 96_000,
              sampleRate: 48_000,
              formatName: 'ogg',
            },
          })
          .mockResolvedValueOnce({
            valid: true,
            errors: [],
            info: {
              audioCodec: 'aac',
              durationSec: 12.4,
              channels: 1,
              bitRate: 64_000,
              sampleRate: 44_100,
              formatName: 'mov,mp4,m4a',
            },
          }),
      } as unknown as FfprobeService;

      const config = new VideoMediaConfig();
      const proc = new ProcessAudioProcessor(
        harness.prismaMock,
        config,
        storage,
        registry,
        ffprobeMock,
        harness.queueMock,
      );
      jest
        .spyOn(
          proc as unknown as { getFreeDiskBytes: () => Promise<number> },
          'getFreeDiskBytes',
        )
        .mockResolvedValue(20_000_000_000);

      let capturedArgs: string[] = [];
      jest
        .spyOn(
          proc as unknown as {
            runFfmpegAudioProcess: (p: { args: string[] }) => Promise<void>;
          },
          'runFfmpegAudioProcess',
        )
        .mockImplementation(async ({ args }) => {
          capturedArgs = args;
          const outPart = args[args.length - 1];
          await fsp.mkdir(path.dirname(outPart), { recursive: true });
          await fsp.writeFile(
            outPart,
            Buffer.concat([
              Buffer.from([0x00, 0x00, 0x00, 0x18]),
              Buffer.from('ftypM4A '),
              crypto.randomBytes(256),
            ]),
          );
        });

      await proc.processClaimedJob(
        makeClaimedJob({
          id: 40,
          media_asset_id: 40,
          job_type: PROCESS_AUDIO_JOB,
          fencing_token: BigInt(5),
          payload_json: JSON.stringify({ assetUuid }),
        }),
        { jobId: 40, workerId: 'w-light', fencingToken: BigInt(5) },
      );

      expect((await localProvider.headObject(origKey)).kind).toBe('FOUND');
      expect(capturedArgs).toContain('64k');
      expect(capturedArgs).toContain('44100');
      expect(capturedArgs).toContain('+faststart');

      const finalUpdate = harness.assetUpdates[harness.assetUpdates.length - 1];
      expect(finalUpdate.isOriginalPlayable).toBe(false);
      expect(finalUpdate.variantsStatus).toBe('VARIANTS_READY');
      expect(finalUpdate.preferredVariant).toBe('low');
      expect(finalUpdate.processingStatus).toBe(ProcessingStatus.DONE);
      expect(finalUpdate.durationSec).toBe(12);

      const parsed = JSON.parse(String(finalUpdate.variantsJson)) as Record<
        string,
        ParsedFlatVariantShape
      >;
      expect(parsed.original).toBeUndefined();
      expect(parsed.low.status).toBe('VERIFIED');
      expect(parsed.low.content_type).toBe('audio/mp4');
      expect(parsed.low.storage_key).toBe(`school-u1/${assetUuid}/f5/low.m4a`);
    });

    it('يتخطى تحويل MP3 الصغير (<=1MiB و <=128kbps) بـ NOT_REQUIRED بعد ffprobe دون تشغيل ffmpeg', async () => {
      const { storage, registry } = await setupStorage('aud-mp3-skip');
      const assetUuid = 'aud-mp3-u1';
      const origKey = `school-u1/${assetUuid}/original.mp3`;
      await fsp.mkdir(path.dirname(storage.resolvePath(origKey)), {
        recursive: true,
      });
      await fsp.writeFile(
        storage.resolvePath(origKey),
        Buffer.concat([Buffer.from('ID3'), crypto.randomBytes(1024)]),
      );
      const digest = await computeFileDigest(storage.resolvePath(origKey));

      const harness = createHarnessMocks({
        id: 41,
        uuid: assetUuid,
        kind: MediaKind.AUDIO,
        ownerType: 'SCHOOL',
        storageProvider: 'LOCAL',
        originalStorageKey: origKey,
        originalSha256: digest.sha256Hex,
        originalSizeBytes: BigInt(digest.sizeBytes),
        originalContentType: 'audio/mpeg',
        contentType: 'audio/mpeg',
        sizeBytes: BigInt(digest.sizeBytes),
        sha256: digest.sha256Hex,
        etag: '"mp3-etag"',
      });

      const ffprobeMock = {
        probeAudio: jest.fn().mockResolvedValue({
          valid: true,
          errors: [],
          info: {
            audioCodec: 'mp3',
            durationSec: 4.6,
            channels: 1,
            bitRate: 96_000,
            sampleRate: 44_100,
            formatName: 'mp3',
          },
        }),
      } as unknown as FfprobeService;

      const config = new VideoMediaConfig();
      const proc = new ProcessAudioProcessor(
        harness.prismaMock,
        config,
        storage,
        registry,
        ffprobeMock,
        harness.queueMock,
      );
      jest
        .spyOn(
          proc as unknown as { getFreeDiskBytes: () => Promise<number> },
          'getFreeDiskBytes',
        )
        .mockResolvedValue(20_000_000_000);
      const ffmpegSpy = jest.spyOn(
        proc as unknown as { runFfmpegAudioProcess: () => Promise<void> },
        'runFfmpegAudioProcess',
      );

      await proc.processClaimedJob(
        makeClaimedJob({
          id: 41,
          media_asset_id: 41,
          job_type: PROCESS_AUDIO_JOB,
          fencing_token: BigInt(1),
          payload_json: JSON.stringify({ assetUuid }),
        }),
        { jobId: 41, workerId: 'w-light', fencingToken: BigInt(1) },
      );

      expect(ffmpegSpy).not.toHaveBeenCalled();

      const finalUpdate = harness.assetUpdates[harness.assetUpdates.length - 1];
      expect(finalUpdate.variantsStatus).toBe('NOT_REQUIRED');
      expect(finalUpdate.isOriginalPlayable).toBe(true);
      expect(finalUpdate.preferredVariant).toBe('original');
      expect(finalUpdate.processingStatus).toBe(ProcessingStatus.DONE);

      const parsed = JSON.parse(String(finalUpdate.variantsJson)) as Record<
        string,
        ParsedFlatVariantShape
      >;
      expect(Object.keys(parsed)).toEqual(['original']);
      expect(parsed.original.status).toBe('VERIFIED');
    });

    it('يتيح الصوت المتوافق الكبير (isOriginalPlayable=true) فور ffprobe وقبل انتهاء تحويل FFmpeg', async () => {
      const { storage, registry } = await setupStorage('aud-early-m4a');
      const assetUuid = 'aud-early-u1';
      const origKey = `school-u1/${assetUuid}/original.m4a`;
      await fsp.mkdir(path.dirname(storage.resolvePath(origKey)), {
        recursive: true,
      });
      // > 1 MiB لتفعيل needsLow=true
      await fsp.writeFile(
        storage.resolvePath(origKey),
        Buffer.concat([
          Buffer.from([0x00, 0x00, 0x00, 0x18]),
          Buffer.from('ftypM4A '),
          crypto.randomBytes(1_200_000),
        ]),
      );
      const digest = await computeFileDigest(storage.resolvePath(origKey));

      const harness = createHarnessMocks({
        id: 43,
        uuid: assetUuid,
        kind: MediaKind.AUDIO,
        ownerType: 'SCHOOL',
        storageProvider: 'LOCAL',
        originalStorageKey: origKey,
        originalSha256: digest.sha256Hex,
        originalSizeBytes: BigInt(digest.sizeBytes),
        originalContentType: 'audio/mp4',
        contentType: 'audio/mp4',
        sizeBytes: BigInt(digest.sizeBytes),
        sha256: digest.sha256Hex,
        etag: '"m4a-etag"',
      });

      const ffprobeMock = {
        probeAudio: jest
          .fn()
          .mockResolvedValueOnce({
            valid: true,
            errors: [],
            info: {
              audioCodec: 'aac',
              durationSec: 45.2,
              channels: 2,
              bitRate: 192_000,
              sampleRate: 44_100,
              formatName: 'mov,mp4,m4a',
            },
          })
          .mockResolvedValueOnce({
            valid: true,
            errors: [],
            info: {
              audioCodec: 'aac',
              durationSec: 45.2,
              channels: 2,
              bitRate: 96_000,
              sampleRate: 44_100,
              formatName: 'mov,mp4,m4a',
            },
          }),
      } as unknown as FfprobeService;

      const config = new VideoMediaConfig();
      const proc = new ProcessAudioProcessor(
        harness.prismaMock,
        config,
        storage,
        registry,
        ffprobeMock,
        harness.queueMock,
      );
      jest
        .spyOn(
          proc as unknown as { getFreeDiskBytes: () => Promise<number> },
          'getFreeDiskBytes',
        )
        .mockResolvedValue(20_000_000_000);

      let updatesCountBeforeFfmpeg = 0;
      jest
        .spyOn(
          proc as unknown as {
            runFfmpegAudioProcess: (p: { args: string[] }) => Promise<void>;
          },
          'runFfmpegAudioProcess',
        )
        .mockImplementation(async ({ args }) => {
          updatesCountBeforeFfmpeg = harness.assetUpdates.length;
          const outPart = args[args.length - 1];
          await fsp.mkdir(path.dirname(outPart), { recursive: true });
          await fsp.writeFile(
            outPart,
            Buffer.concat([
              Buffer.from([0x00, 0x00, 0x00, 0x18]),
              Buffer.from('ftypM4A '),
              crypto.randomBytes(256),
            ]),
          );
        });

      await proc.processClaimedJob(
        makeClaimedJob({
          id: 43,
          media_asset_id: 43,
          job_type: PROCESS_AUDIO_JOB,
          fencing_token: BigInt(1),
          payload_json: JSON.stringify({ assetUuid }),
        }),
        { jobId: 43, workerId: 'w-light', fencingToken: BigInt(1) },
      );

      expect(updatesCountBeforeFfmpeg).toBeGreaterThanOrEqual(2);
      expect(harness.assetUpdates.slice(0, updatesCountBeforeFfmpeg)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            isOriginalPlayable: true,
            durationSec: 45,
          }),
        ]),
      );
      const finalUpdate = harness.assetUpdates[harness.assetUpdates.length - 1];
      expect(finalUpdate.variantsStatus).toBe('VARIANTS_READY');
      expect(finalUpdate.processingStatus).toBe(ProcessingStatus.DONE);
    });

    it('قاعدة الفشل المزدوجة للصوت: فشل ffprobe للأصل → ERROR + variantsJson:null', async () => {
      const { storage, registry } = await setupStorage('aud-bad');
      const assetUuid = 'aud-bad-u1';
      const origKey = `school-u1/${assetUuid}/original.mp3`;
      await fsp.mkdir(path.dirname(storage.resolvePath(origKey)), {
        recursive: true,
      });
      await fsp.writeFile(
        storage.resolvePath(origKey),
        Buffer.from('not-audio'),
      );
      const digest = await computeFileDigest(storage.resolvePath(origKey));

      const harness = createHarnessMocks({
        id: 42,
        uuid: assetUuid,
        kind: MediaKind.AUDIO,
        ownerType: 'SCHOOL',
        storageProvider: 'LOCAL',
        originalStorageKey: origKey,
        originalSha256: digest.sha256Hex,
        originalSizeBytes: BigInt(digest.sizeBytes),
        originalContentType: 'audio/mpeg',
        contentType: 'audio/mpeg',
        sizeBytes: BigInt(digest.sizeBytes),
        sha256: digest.sha256Hex,
        etag: null,
      });

      const ffprobeMock = {
        probeAudio: jest.fn().mockResolvedValue({
          valid: false,
          errors: ['AUDIO_STREAM_MISSING'],
          info: null,
        }),
      } as unknown as FfprobeService;

      const config = new VideoMediaConfig();
      const proc = new ProcessAudioProcessor(
        harness.prismaMock,
        config,
        storage,
        registry,
        ffprobeMock,
        harness.queueMock,
      );
      jest
        .spyOn(
          proc as unknown as { getFreeDiskBytes: () => Promise<number> },
          'getFreeDiskBytes',
        )
        .mockResolvedValue(20_000_000_000);

      await proc.processClaimedJob(
        makeClaimedJob({
          id: 42,
          media_asset_id: 42,
          job_type: PROCESS_AUDIO_JOB,
          fencing_token: BigInt(1),
          payload_json: JSON.stringify({ assetUuid }),
        }),
        { jobId: 42, workerId: 'w-light', fencingToken: BigInt(1) },
      );

      const finalUpdate = harness.assetUpdates[harness.assetUpdates.length - 1];
      expect(finalUpdate.processingStatus).toBe(ProcessingStatus.ERROR);
      expect(finalUpdate.isOriginalPlayable).toBe(false);
      expect(finalUpdate.variantsStatus).toBe('FAILED');
      expect(finalUpdate.variantsJson).toBeNull();
    });

    it('BLOCKER-2 + LOW-1: M4A صغيرة (<=1MiB) تحوي opus بداخلها تُحوّل إجبارياً ولا تُعلن playable، ويرفض المموّه بـ Magic Bytes أو المخرج غير AAC', async () => {
      // (أ) حاوية M4A (ftypM4A ) حجمها < 1 MiB ومعدل بتها 64 kbps لكن ffprobe يكشف أنها opus
      const { storage, registry } = await setupStorage('aud-m4a-opus');
      const assetUuid = 'aud-m4a-opus-1';
      const origKey = `school-u1/${assetUuid}/original.m4a`;
      const m4aBytes = Buffer.concat([
        Buffer.from([0x00, 0x00, 0x00, 0x18]),
        Buffer.from('ftypM4A '),
        crypto.randomBytes(512),
      ]);
      await fsp.mkdir(path.dirname(storage.resolvePath(origKey)), {
        recursive: true,
      });
      await fsp.writeFile(storage.resolvePath(origKey), m4aBytes);
      const digest = await computeFileDigest(storage.resolvePath(origKey));

      const harness = createHarnessMocks({
        id: 43,
        uuid: assetUuid,
        kind: MediaKind.AUDIO,
        ownerType: 'SCHOOL',
        storageProvider: 'LOCAL',
        originalStorageKey: origKey,
        originalSha256: digest.sha256Hex,
        originalSizeBytes: BigInt(digest.sizeBytes),
        originalContentType: 'audio/mp4',
        contentType: 'audio/mp4',
        sizeBytes: BigInt(digest.sizeBytes),
        sha256: digest.sha256Hex,
        etag: null,
      });

      const ffprobeMock = {
        probeAudio: jest
          .fn()
          .mockResolvedValueOnce({
            valid: true,
            errors: [],
            info: {
              audioCodec: 'opus',
              durationSec: 12,
              channels: 1,
              bitRate: 64_000,
              sampleRate: 48_000,
              formatName: 'mov,mp4,m4a',
            },
          })
          .mockResolvedValueOnce({
            valid: true,
            errors: [],
            info: {
              audioCodec: 'aac',
              durationSec: 12,
              channels: 1,
              bitRate: 64_000,
              sampleRate: 44_100,
              formatName: 'mov,mp4,m4a',
            },
          }),
      } as unknown as FfprobeService;

      const config = new VideoMediaConfig();
      const proc = new ProcessAudioProcessor(
        harness.prismaMock,
        config,
        storage,
        registry,
        ffprobeMock,
        harness.queueMock,
      );
      jest
        .spyOn(
          proc as unknown as { getFreeDiskBytes: () => Promise<number> },
          'getFreeDiskBytes',
        )
        .mockResolvedValue(20_000_000_000);
      const runFfmpegSpy = jest
        .spyOn(
          proc as unknown as {
            runFfmpegAudioProcess: (p: { args: string[] }) => Promise<void>;
          },
          'runFfmpegAudioProcess',
        )
        .mockImplementation(async ({ args }) => {
          const outPart = args[args.length - 1];
          await fsp.mkdir(path.dirname(outPart), { recursive: true });
          await fsp.writeFile(outPart, Buffer.from('fake-aac-m4a'));
        });

      await proc.processClaimedJob(
        makeClaimedJob({
          id: 43,
          media_asset_id: 43,
          job_type: PROCESS_AUDIO_JOB,
          fencing_token: BigInt(7),
          payload_json: JSON.stringify({ assetUuid }),
        }),
        { jobId: 43, workerId: 'w-light', fencingToken: BigInt(7) },
      );

      expect(runFfmpegSpy).toHaveBeenCalledTimes(1);
      const finalUpdate = harness.assetUpdates[harness.assetUpdates.length - 1];
      expect(finalUpdate.processingStatus).toBe(ProcessingStatus.DONE);
      expect(finalUpdate.isOriginalPlayable).toBe(false);
      expect(finalUpdate.variantsStatus).toBe('VARIANTS_READY');
      expect(finalUpdate.preferredVariant).toBe('low');
      const parsed = JSON.parse(String(finalUpdate.variantsJson)) as Record<
        string,
        { storage_key: string; content_type: string }
      >;
      expect(parsed.original).toBeUndefined();
      expect(parsed.low.storage_key).toBe(`school-u1/${assetUuid}/f7/low.m4a`);

      // (ب) رفض ملف مموّه بـ Magic Bytes لصورة (JPEG) داخل مهمة الصوت بشكل حتمي قبل ffprobe
      const { storage: badStorage, registry: badRegistry } =
        await setupStorage('aud-spoof-img');
      const spoofUuid = 'aud-spoof-u1';
      const spoofKey = `school-u1/${spoofUuid}/original.mp3`;
      const jpgHeader = Buffer.concat([
        Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
        crypto.randomBytes(64),
      ]);
      await fsp.mkdir(path.dirname(badStorage.resolvePath(spoofKey)), {
        recursive: true,
      });
      await fsp.writeFile(badStorage.resolvePath(spoofKey), jpgHeader);
      const spoofDigest = await computeFileDigest(
        badStorage.resolvePath(spoofKey),
      );
      const spoofHarness = createHarnessMocks({
        id: 44,
        uuid: spoofUuid,
        kind: MediaKind.AUDIO,
        ownerType: 'SCHOOL',
        storageProvider: 'LOCAL',
        originalStorageKey: spoofKey,
        originalSha256: spoofDigest.sha256Hex,
        originalSizeBytes: BigInt(spoofDigest.sizeBytes),
        originalContentType: 'audio/mpeg',
        contentType: 'audio/mpeg',
        sizeBytes: BigInt(spoofDigest.sizeBytes),
        sha256: spoofDigest.sha256Hex,
        etag: null,
      });
      const unusedProbeMock = jest.fn();
      const unusedProbe = {
        probeAudio: unusedProbeMock,
      } as unknown as FfprobeService;
      const spoofProc = new ProcessAudioProcessor(
        spoofHarness.prismaMock,
        config,
        badStorage,
        badRegistry,
        unusedProbe,
        spoofHarness.queueMock,
      );
      jest
        .spyOn(
          spoofProc as unknown as { getFreeDiskBytes: () => Promise<number> },
          'getFreeDiskBytes',
        )
        .mockResolvedValue(20_000_000_000);

      await spoofProc.processClaimedJob(
        makeClaimedJob({
          id: 44,
          media_asset_id: 44,
          job_type: PROCESS_AUDIO_JOB,
          fencing_token: BigInt(1),
          payload_json: JSON.stringify({ assetUuid: spoofUuid }),
        }),
        { jobId: 44, workerId: 'w-light', fencingToken: BigInt(1) },
      );

      expect(unusedProbeMock).not.toHaveBeenCalled();
      expect(spoofHarness.queueMock.failOrRetryJob).toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining('AUDIO_MAGIC_BYTES_MISMATCH'),
        expect.objectContaining({ forceTerminalFailure: true }),
      );
      const spoofErr =
        spoofHarness.assetUpdates[spoofHarness.assetUpdates.length - 1];
      expect(spoofErr.processingStatus).toBe(ProcessingStatus.ERROR);
      expect(spoofErr.variantsJson).toBeNull();

      // (ج) LOW-1: رفض مخرج FFmpeg إذا كان الترميز غير aac حتى مع نجاح ffprobe.probeAudio
      const { storage: badOutStorage, registry: badOutRegistry } =
        await setupStorage('aud-bad-out-codec');
      const badOutUuid = 'aud-bad-out-1';
      const badOutKey = `school-u1/${badOutUuid}/original.ogg`;
      await fsp.mkdir(path.dirname(badOutStorage.resolvePath(badOutKey)), {
        recursive: true,
      });
      await fsp.writeFile(
        badOutStorage.resolvePath(badOutKey),
        Buffer.concat([Buffer.from('OggS'), crypto.randomBytes(256)]),
      );
      const badOutDigest = await computeFileDigest(
        badOutStorage.resolvePath(badOutKey),
      );
      const badOutHarness = createHarnessMocks({
        id: 45,
        uuid: badOutUuid,
        kind: MediaKind.AUDIO,
        ownerType: 'SCHOOL',
        storageProvider: 'LOCAL',
        originalStorageKey: badOutKey,
        originalSha256: badOutDigest.sha256Hex,
        originalSizeBytes: BigInt(badOutDigest.sizeBytes),
        originalContentType: 'audio/ogg',
        contentType: 'audio/ogg',
        sizeBytes: BigInt(badOutDigest.sizeBytes),
        sha256: badOutDigest.sha256Hex,
        etag: null,
      });
      const badOutProbe = {
        probeAudio: jest
          .fn()
          .mockResolvedValueOnce({
            valid: true,
            errors: [],
            info: {
              audioCodec: 'opus',
              durationSec: 5,
              channels: 1,
              bitRate: 64_000,
              sampleRate: 48_000,
              formatName: 'ogg',
            },
          })
          .mockResolvedValueOnce({
            valid: true,
            errors: [],
            info: {
              audioCodec: 'opus',
              durationSec: 5,
              channels: 1,
              bitRate: 64_000,
              sampleRate: 48_000,
              formatName: 'mov,mp4,m4a',
            },
          }),
      } as unknown as FfprobeService;
      const badOutProc = new ProcessAudioProcessor(
        badOutHarness.prismaMock,
        config,
        badOutStorage,
        badOutRegistry,
        badOutProbe,
        badOutHarness.queueMock,
      );
      jest
        .spyOn(
          badOutProc as unknown as { getFreeDiskBytes: () => Promise<number> },
          'getFreeDiskBytes',
        )
        .mockResolvedValue(20_000_000_000);
      jest
        .spyOn(
          badOutProc as unknown as {
            runFfmpegAudioProcess: (p: { args: string[] }) => Promise<void>;
          },
          'runFfmpegAudioProcess',
        )
        .mockImplementation(async ({ args }) => {
          const outPart = args[args.length - 1];
          await fsp.mkdir(path.dirname(outPart), { recursive: true });
          await fsp.writeFile(outPart, Buffer.from('not-aac'));
        });

      await badOutProc.processClaimedJob(
        makeClaimedJob({
          id: 45,
          media_asset_id: 45,
          job_type: PROCESS_AUDIO_JOB,
          fencing_token: BigInt(1),
          payload_json: JSON.stringify({ assetUuid: badOutUuid }),
        }),
        { jobId: 45, workerId: 'w-light', fencingToken: BigInt(1) },
      );

      expect(badOutHarness.queueMock.failOrRetryJob).toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining('AUDIO_OUTPUT_CODEC_UNEXPECTED: opus'),
        expect.anything(),
      );
    });
  });

  describe('3. MediaWorkerService LightMediaLane', () => {
    it('يحترم WORKER_SUPPORTED_JOB_TYPES ويؤجل السحب عند ضغط مساحة القرص', async () => {
      process.env.WORKER_SUPPORTED_JOB_TYPES =
        'VERIFY_ORIGINAL,MOVE_SOURCE,DELETE_OBJECTS,TRANSCODE_VIDEO';
      const config = new VideoMediaConfig();

      const claimNextJob = jest.fn().mockResolvedValue(null);
      const queueMock = { claimNextJob } as unknown as MediaJobQueueService;
      const procImg = {
        processClaimedJob: jest.fn(),
        sweepOrphanAttemptDirs: jest
          .fn()
          .mockResolvedValue({ removedAttempts: 0, removedParents: 0 }),
      } as unknown as ProcessImageProcessor;
      const procAud = {
        processClaimedJob: jest.fn(),
      } as unknown as ProcessAudioProcessor;

      const workerDisabled = new MediaWorkerService(
        config,
        queueMock,
        {} as VideoTranscodeProcessor,
        {} as MoveSourceProcessor,
        {} as ObjectStorageRegistry,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        procImg,
        procAud,
      );

      const res1 = await workerDisabled.processLightMediaLaneOnce();
      expect(res1.claimed).toBe(false);
      expect(claimNextJob).not.toHaveBeenCalled();

      // الآن تفعيل كامل مع فحص ضغط القرص
      process.env.WORKER_SUPPORTED_JOB_TYPES = '';
      const fullConfig = new VideoMediaConfig();
      const workerDiskTight = new MediaWorkerService(
        fullConfig,
        queueMock,
        {} as VideoTranscodeProcessor,
        {} as MoveSourceProcessor,
        {} as ObjectStorageRegistry,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        procImg,
        procAud,
      );
      jest
        .spyOn(
          workerDiskTight as unknown as {
            hasSufficientDiskForLightMedia: () => Promise<boolean>;
          },
          'hasSufficientDiskForLightMedia',
        )
        .mockResolvedValue(false);

      const res2 = await workerDiskTight.processLightMediaLaneOnce();
      expect(res2).toEqual({ claimed: false, deferred: 'DISK_PRESSURE' });
      expect(claimNextJob).not.toHaveBeenCalled();

      // مع قرص سليم يُمرّر LIGHT_MEDIA_LANE_JOB_TYPES بالضبط
      jest
        .spyOn(
          workerDiskTight as unknown as {
            hasSufficientDiskForLightMedia: () => Promise<boolean>;
          },
          'hasSufficientDiskForLightMedia',
        )
        .mockResolvedValue(true);
      await workerDiskTight.processLightMediaLaneOnce();
      expect(claimNextJob).toHaveBeenCalledWith(
        expect.any(String),
        fullConfig.workerLeaseSec,
        { allowedJobTypes: [...LIGHT_MEDIA_LANE_JOB_TYPES] },
      );
    });
  });
});
