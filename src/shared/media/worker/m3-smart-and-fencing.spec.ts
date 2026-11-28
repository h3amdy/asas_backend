// src/shared/media/worker/m3-smart-and-fencing.spec.ts
// ═══════════════════════════════════════════════════════════════
// 🧪 M3-2 Unit Tests — Smart Decision, USE_AS_IS SHA-256, R1 Source Retention & R6 Fencing Cleanup
// ═══════════════════════════════════════════════════════════════
import { ProcessingStatus } from '@prisma/client';
import * as crypto from 'crypto';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { PrismaService } from '../../../prisma/prisma.service';
import { FfprobeService, VideoInfo } from '../ffprobe.service';
import { ObjectStorageProvider } from '../object-storage.interface';
import { ObjectStorageRegistry } from '../object-storage.registry';
import {
  ClaimedJobRow,
  JobLockContext,
  MediaJobQueueService,
} from '../queue/media-job-queue.service';
import { StorageService } from '../storage.service';
import { VideoMediaConfig } from '../video-media.config';
import {
  decideSmartVideoPlan,
  isVideoOriginalPlayable,
} from './smart-video-decision';
import {
  DeterministicTranscodeError,
  VideoTranscodeProcessor,
  VideoVariantsManifest,
} from './video-transcode.processor';

function makeInfo(overrides: Partial<VideoInfo> = {}): VideoInfo {
  return {
    width: 640,
    height: 360,
    durationSec: 60,
    videoCodec: 'h264',
    audioCodec: 'aac',
    fps: 30,
    formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
    isSilent: false,
    rotation: 0,
    pixFmt: 'yuv420p',
    profile: 'main',
    level: 31,
    bitRate: 500_000,
    hasFaststart: true,
    ...overrides,
  };
}

describe('M3-2 — Smart Video Decision, USE_AS_IS Post-Copy SHA-256, R1 & R6 Cleanup', () => {
  let tmpDir = '';

  beforeAll(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'm3-smart-fencing-'));
  });

  afterAll(async () => {
    if (tmpDir) {
      await fsp
        .rm(tmpDir, { recursive: true, force: true })
        .catch(() => undefined);
    }
  });

  describe('1. Smart Video Decision Engine (Decision #3: rotation === 0)', () => {
    it('يختار USE_AS_IS فقط عند rotation=0 + h264 + yuv420p + hasFaststart=true ومستوى واحد', () => {
      const plan = decideSmartVideoPlan(makeInfo(), 4_000_000);
      expect(plan.route).toBe('USE_AS_IS');
      expect(plan.ladder).toEqual([360]);
    });

    it('يختار REMUX عند rotation=0 وتوافق الترميز مع غياب hasFaststart', () => {
      const plan = decideSmartVideoPlan(
        makeInfo({ hasFaststart: false }),
        4_000_000,
      );
      expect(plan.route).toBe('REMUX');
    });

    it('يجبر TRANSCODE عند rotation !== 0 أو HEVC أو 10-bit أو تعدد الجودات', () => {
      expect(
        decideSmartVideoPlan(makeInfo({ rotation: 90 }), 4_000_000).route,
      ).toBe('TRANSCODE');
      expect(
        decideSmartVideoPlan(makeInfo({ videoCodec: 'hevc' }), 4_000_000).route,
      ).toBe('TRANSCODE');
      expect(
        decideSmartVideoPlan(makeInfo({ pixFmt: 'yuv420p10le' }), 4_000_000)
          .route,
      ).toBe('TRANSCODE');
      expect(
        decideSmartVideoPlan(
          makeInfo({ width: 1280, height: 720, bitRate: 1_200_000 }),
          10_000_000,
        ).route,
      ).toBe('TRANSCODE');
    });

    it('M3-C Per-Tier Fast-Path (13-VIDEO §5.2): 480x864 يرمّز 360p وينسخ/يُريمكس 480p، و720p ينسخ 720p، و1080p يثبت isOriginalPlayable=true', () => {
      // (أ) فيديو 480×864 (مشابه لـ a6fb343d): [360, 480] → 360p TRANSCODE + 480p USE_AS_IS
      const plan480 = decideSmartVideoPlan(
        makeInfo({ width: 480, height: 864, bitRate: 1_400_000 }),
        18_000_000,
      );
      expect(plan480.ladder).toEqual([360, 480]);
      expect(plan480.route).toBe('TRANSCODE');
      expect(plan480.tierRoutes).toEqual({
        '360p': 'TRANSCODE',
        '480p': 'USE_AS_IS',
      });
      expect(plan480.isOriginalPlayable).toBe(true);

      // (ب) عند غياب faststart على 480×864: 360p TRANSCODE + 480p REMUX + isOriginalPlayable=false
      const plan480Remux = decideSmartVideoPlan(
        makeInfo({
          width: 480,
          height: 864,
          bitRate: 1_400_000,
          hasFaststart: false,
        }),
        18_000_000,
      );
      expect(plan480Remux.tierRoutes).toEqual({
        '360p': 'TRANSCODE',
        '480p': 'REMUX',
      });
      expect(plan480Remux.isOriginalPlayable).toBe(false);

      // (ج) فيديو 1280×720 متوافق: [360, 480, 720] → الدرجات الدنيا TRANSCODE و720p USE_AS_IS
      const plan720 = decideSmartVideoPlan(
        makeInfo({ width: 1280, height: 720, bitRate: 1_200_000 }),
        10_000_000,
      );
      expect(plan720.ladder).toEqual([360, 480, 720]);
      expect(plan720.tierRoutes).toEqual({
        '360p': 'TRANSCODE',
        '480p': 'TRANSCODE',
        '720p': 'USE_AS_IS',
      });
      expect(plan720.isOriginalPlayable).toBe(true);

      // (د) فيديو 1920×1080 متوافق (>780p): ترميز كل الدرجات لكن isOriginalPlayable=true للمرحلة M4
      const plan1080 = decideSmartVideoPlan(
        makeInfo({ width: 1920, height: 1080, bitRate: 2_500_000 }),
        30_000_000,
      );
      expect(plan1080.tierRoutes).toEqual({
        '360p': 'TRANSCODE',
        '480p': 'TRANSCODE',
        '720p': 'TRANSCODE',
      });
      expect(plan1080.isOriginalPlayable).toBe(true);

      // (هـ) حاوية QuickTime (.mov) لا تُعتمد USE_AS_IS ولا playable مباشرة بل تدخل REMUX
      const movPlan = decideSmartVideoPlan(
        makeInfo({ formatName: 'mov,mp4,m4a,3gp,3g2,mj2' }),
        4_000_000,
        { contentType: 'video/quicktime', ext: 'mov' },
      );
      expect(isVideoOriginalPlayable(makeInfo(), { ext: 'mov' })).toBe(false);
      expect(movPlan.isOriginalPlayable).toBe(false);
      expect(movPlan.route).toBe('REMUX');

      // (و) علم التراجع VIDEO_FASTPATH_ENABLED=false يجبر TRANSCODE للكل مع بقاء دقة isOriginalPlayable
      const disabledPlan = decideSmartVideoPlan(makeInfo(), 4_000_000, {
        fastpathEnabled: false,
      });
      expect(disabledPlan.route).toBe('TRANSCODE');
      expect(disabledPlan.tierRoutes).toEqual({ '360p': 'TRANSCODE' });
      expect(disabledPlan.isOriginalPlayable).toBe(true);

      const saved = process.env.VIDEO_FASTPATH_ENABLED;
      delete process.env.VIDEO_FASTPATH_ENABLED;
      expect(new VideoMediaConfig().videoFastpathEnabled).toBe(true);
      process.env.VIDEO_FASTPATH_ENABLED = 'false';
      expect(new VideoMediaConfig().videoFastpathEnabled).toBe(false);
      if (saved === undefined) delete process.env.VIDEO_FASTPATH_ENABLED;
      else process.env.VIDEO_FASTPATH_ENABLED = saved;
    });
  });

  describe('2. R1 (no ready/ or hold/), Adjustment C (USE_AS_IS SHA-256) & R6 (Zombie-Safe Cleanup)', () => {
    function setupHarness(options: {
      tmpRoot: string;
      assetUuid: string;
      sourceContent: Buffer;
      isDirectR2?: boolean;
      verifyCopyOk?: boolean;
      probeFail?: boolean;
    }) {
      const {
        tmpRoot,
        assetUuid,
        sourceContent,
        isDirectR2 = true,
        verifyCopyOk = true,
        probeFail = false,
      } = options;
      const sha = crypto
        .createHash('sha256')
        .update(sourceContent)
        .digest('hex');
      const originalKey = `platform/${assetUuid}/original.mp4`;

      let assetVariantsJson: string | null = null;
      let assetStatus: ProcessingStatus = ProcessingStatus.PENDING;
      let assetVariantsStatus = 'PENDING';
      let assetOriginalPlayable = false;

      const prisma = {
        mediaAsset: {
          findUnique: jest.fn().mockImplementation(() =>
            Promise.resolve({
              id: 101,
              uuid: assetUuid,
              ownerType: 'PLATFORM',
              storageProvider: 'R2',
              originalStorageKey: isDirectR2 ? originalKey : null,
              originalSha256: isDirectR2 ? sha : null,
              originalSizeBytes: isDirectR2
                ? BigInt(sourceContent.length)
                : null,
              originalContentType: 'video/mp4',
              etag: '"src-etag"',
              isDeleted: false,
              variantsJson: assetVariantsJson,
              processingStatus: assetStatus,
              school: null,
            }),
          ),
          findUniqueOrThrow: jest.fn().mockImplementation(() =>
            Promise.resolve({
              variantsJson: assetVariantsJson,
            }),
          ),
          update: jest.fn().mockImplementation(
            ({
              data,
            }: {
              data: {
                variantsJson?: string;
                processingStatus?: ProcessingStatus;
                variantsStatus?: string;
                isOriginalPlayable?: boolean;
              };
            }) => {
              if (typeof data.variantsJson === 'string') {
                assetVariantsJson = data.variantsJson;
              }
              if (data.processingStatus) {
                assetStatus = data.processingStatus;
              }
              if (typeof data.variantsStatus === 'string') {
                assetVariantsStatus = data.variantsStatus;
              }
              if (typeof data.isOriginalPlayable === 'boolean') {
                assetOriginalPlayable = data.isOriginalPlayable;
              }
              return Promise.resolve({});
            },
          ),
        },
        mediaUploadSession: {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        mediaProcessingJob: {
          update: jest.fn().mockResolvedValue({}),
          count: jest.fn().mockResolvedValue(0),
        },
      } as unknown as PrismaService;

      const prevStorage = process.env.MEDIA_STORAGE_PATH;
      process.env.MEDIA_STORAGE_PATH = tmpRoot;
      const config = new VideoMediaConfig();
      const storage = new StorageService();
      if (prevStorage === undefined) delete process.env.MEDIA_STORAGE_PATH;
      else process.env.MEDIA_STORAGE_PATH = prevStorage;

      const uploadCalls: string[] = [];
      const copyCalls: Array<{ src: string; dst: string }> = [];
      const verifyCopyCalls: string[] = [];
      const storedObjects = new Map<
        string,
        { sizeBytes: number; etag: string }
      >([
        [originalKey, { sizeBytes: sourceContent.length, etag: '"src-etag"' }],
      ]);

      const provider: ObjectStorageProvider = {
        name: 'R2',
        downloadToFile: jest.fn(async (_key, destPath) => {
          await fsp.mkdir(path.dirname(destPath), { recursive: true });
          await fsp.writeFile(destPath, sourceContent);
          return {
            sizeBytes: sourceContent.length,
            sha256Hex: sha,
            sha256Base64: Buffer.from(sha, 'hex').toString('base64'),
          };
        }),
        uploadFromFile: jest.fn(async (localPath, key) => {
          uploadCalls.push(key);
          const st = await fsp.stat(localPath);
          const etag = '"up-etag"';
          storedObjects.set(key, { sizeBytes: st.size, etag });
          return {
            key,
            sizeBytes: st.size,
            etag,
            sha256Hex: 'a'.repeat(64),
            verified: true,
          };
        }),
        copyObject: jest.fn((src: string, dst: string) => {
          copyCalls.push({ src, dst });
          const etag = '"same-etag"';
          storedObjects.set(dst, { sizeBytes: sourceContent.length, etag });
          return Promise.resolve({ key: dst, etag });
        }),
        verifyStoredObjectSha256: jest.fn((key: string) => {
          verifyCopyCalls.push(key);
          return Promise.resolve(
            verifyCopyOk
              ? {
                  ok: true,
                  remoteBytesRead: sourceContent.length,
                  remoteSha256Hex: sha,
                }
              : {
                  ok: false,
                  remoteBytesRead: sourceContent.length,
                  remoteSha256Hex: 'f'.repeat(64),
                  reason: 'SHA256_MISMATCH' as const,
                },
          );
        }),
        headObject: jest.fn((key: string) => {
          const obj = storedObjects.get(key);
          if (!obj) return Promise.resolve({ kind: 'NOT_FOUND' as const });
          return Promise.resolve({
            kind: 'FOUND' as const,
            info: {
              key,
              sizeBytes: obj.sizeBytes,
              etag: obj.etag,
            },
          });
        }),
        getObjectStream: jest.fn(),
        deleteObject: jest.fn(),
      };

      const storageRegistry = {
        get: () => provider,
      } as unknown as ObjectStorageRegistry;

      const ffprobe = {
        probe: jest
          .fn()
          .mockResolvedValue(
            probeFail
              ? { valid: false, errors: ['INVALID_CONTAINER'], info: null }
              : { valid: true, errors: [], info: makeInfo() },
          ),
        buildQualityVariantSpecs: jest.fn().mockReturnValue([
          {
            quality: '360p',
            tierHeight: 360,
            targetWidth: 640,
            targetHeight: 360,
          },
        ]),
      } as unknown as FfprobeService;

      const queue = {
        registerGenerationCandidateKeys: jest.fn().mockResolvedValue(undefined),
        heartbeatIfProgressing: jest
          .fn()
          .mockResolvedValue({ extended: true, leaseUntil: new Date() }),
        markGenerationWriteInitiated: jest.fn().mockResolvedValue(undefined),
        markGenerationWriteOutcome: jest.fn().mockResolvedValue(undefined),
        sweepOrphanGenerationKeys: jest
          .fn()
          .mockResolvedValue({ keysDeleted: 0 }),
        releaseOnGracefulShutdown: jest.fn().mockResolvedValue(undefined),
        runFencedMutation: jest.fn(
          (
            _ctx: JobLockContext,
            fn: (
              tx: PrismaService,
              jobRow: {
                id: number;
                step_state_json: string;
                attempt_count: number;
                max_attempts: number;
              },
            ) => Promise<unknown>,
          ) =>
            fn(prisma, {
              id: 1,
              step_state_json: '{}',
              attempt_count: 0,
              max_attempts: 4,
            }),
        ),
        failOrRetryJob: jest.fn(
          async (
            _ctx: JobLockContext,
            _reason: string,
            opts?: {
              onBeforeTerminalFailure?: (
                tx: PrismaService,
                a: Record<string, unknown>,
                b: Record<string, unknown>,
              ) => Promise<void>;
            },
          ) => {
            if (opts?.onBeforeTerminalFailure) {
              await opts.onBeforeTerminalFailure(prisma, {}, {});
            }
            return { status: 'FAILED' };
          },
        ),
      } as unknown as MediaJobQueueService;

      const processor = new VideoTranscodeProcessor(
        prisma,
        config,
        storage,
        storageRegistry,
        ffprobe,
        queue,
      );

      jest
        .spyOn(
          processor as unknown as { getFreeDiskBytes: () => Promise<number> },
          'getFreeDiskBytes',
        )
        .mockResolvedValue(20_000_000_000);
      jest
        .spyOn(
          processor as unknown as {
            extractThumbnail: (src: string, dir: string) => Promise<string>;
          },
          'extractThumbnail',
        )
        .mockImplementation(async (_src: string, dir: string) => {
          const thumb = path.join(dir, 'thumb.webp');
          await fsp.writeFile(thumb, Buffer.from('webp-thumb'));
          return thumb;
        });

      return {
        processor,
        provider,
        storage,
        prisma,
        ffprobe,
        originalKey,
        uploadCalls,
        copyCalls,
        verifyCopyCalls,
        getVariantsJson: () => assetVariantsJson,
        getStatus: () => assetStatus,
        getVariantsStatus: () => assetVariantsStatus,
        getOriginalPlayable: () => assetOriginalPlayable,
      };
    }

    it('USE_AS_IS ينفذ CopyObject + verifyStoredObjectSha256، ويحافظ على originalStorageKey بلا رفع لـ ready/، ويحفظ مجلد محاولة شقيقة attempt-f1', async () => {
      const root = path.join(tmpDir, 'use-as-is-ok');
      const assetUuid = crypto.randomUUID();
      const h = setupHarness({
        tmpRoot: root,
        assetUuid,
        sourceContent: Buffer.from('synthetic-h264-faststart-payload'),
        verifyCopyOk: true,
      });

      // إنشاء مجلد محاولة شقيقة أقدم لمحاكاة عامل متأخر/موازي (R6)
      const stagingDir = h.storage.getVideoStagingDir(assetUuid);
      const siblingAttempt = path.join(stagingDir, 'attempt-f1');
      await fsp.mkdir(siblingAttempt, { recursive: true });
      await fsp.writeFile(path.join(siblingAttempt, 'source.mp4'), 'sibling');

      const job: ClaimedJobRow = {
        id: 1,
        uuid: 'j1',
        media_asset_id: 101,
        job_type: 'TRANSCODE_VIDEO',
        status: 'PROCESSING',
        idempotency_key: `TRANSCODE_VIDEO:${assetUuid}`,
        payload_json: JSON.stringify({
          assetUuid,
          sourceOrigin: 'R2_ORIGINAL',
          originalStorageKey: h.originalKey,
          contentType: 'video/mp4',
        }),
        step_state_json: null,
        attempt_count: 0,
        max_attempts: 4,
        next_retry_at: new Date(),
        fencing_token: 2n,
        locked_by: 'w2',
        lease_until: new Date(Date.now() + 60_000),
        heartbeat_at: new Date(),
        last_error: null,
        created_at: new Date(),
        updated_at: new Date(),
        finished_at: null,
      };
      const ctx: JobLockContext = {
        jobId: 1,
        workerId: 'w2',
        fencingToken: 2n,
      };

      await h.processor.processClaimedJob(job, ctx);

      expect(h.getStatus()).toBe(ProcessingStatus.DONE);
      // Adjustment C: copyObject + verifyStoredObjectSha256
      expect(h.copyCalls).toHaveLength(1);
      expect(h.verifyCopyCalls).toEqual([h.copyCalls[0].dst]);
      // R1: صفر رفع إلى video-sources/ready/
      expect(
        h.uploadCalls.some((k) => k.includes('video-sources/ready/')),
      ).toBe(false);
      const manifest = JSON.parse(
        h.getVariantsJson()!,
      ) as VideoVariantsManifest;
      expect(manifest.source?.storage_key).toBe(h.originalKey);
      expect(manifest.variants['360p'].status).toBe('VERIFIED');
      // R6: حذف attempt-f2 فقط مع بقاء attempt-f1 سليماً
      await expect(
        fsp.access(path.join(stagingDir, 'attempt-f2')),
      ).rejects.toThrow();
      await expect(
        fsp.access(path.join(siblingAttempt, 'source.mp4')),
      ).resolves.toBeUndefined();
    });

    it('USE_AS_IS يفشل عند فشل verifyStoredObjectSha256 حتى مع تطابق ETag (Adjustment C)، ولا يرفع لـ hold/ في DIRECT_R2 (R1)', async () => {
      const root = path.join(tmpDir, 'use-as-is-bad-hash');
      const assetUuid = crypto.randomUUID();
      const h = setupHarness({
        tmpRoot: root,
        assetUuid,
        sourceContent: Buffer.from('corrupt-copy-target'),
        verifyCopyOk: false,
      });

      const job: ClaimedJobRow = {
        id: 2,
        uuid: 'j2',
        media_asset_id: 101,
        job_type: 'TRANSCODE_VIDEO',
        status: 'PROCESSING',
        idempotency_key: `TRANSCODE_VIDEO:${assetUuid}`,
        payload_json: JSON.stringify({
          assetUuid,
          sourceOrigin: 'R2_ORIGINAL',
          originalStorageKey: h.originalKey,
        }),
        step_state_json: null,
        attempt_count: 3, // سيصل للفشل النهائي
        max_attempts: 4,
        next_retry_at: new Date(),
        fencing_token: 1n,
        locked_by: 'w1',
        lease_until: new Date(Date.now() + 60_000),
        heartbeat_at: new Date(),
        last_error: null,
        created_at: new Date(),
        updated_at: new Date(),
        finished_at: null,
      };
      await h.processor.processClaimedJob(job, {
        jobId: 2,
        workerId: 'w1',
        fencingToken: 1n,
      });

      expect(h.getStatus()).toBe(ProcessingStatus.ERROR);
      expect(h.verifyCopyCalls).toHaveLength(1);
      // R1: صفر رفع إلى video-sources/hold/
      expect(h.uploadCalls.some((k) => k.includes('video-sources/hold/'))).toBe(
        false,
      );
      // R6: عندما يفرغ الأب بعد حذف attempt-f1 يُحذف المجلد الأب بـ rmdir
      const stagingDir = h.storage.getVideoStagingDir(assetUuid);
      await fsp.rmdir(stagingDir).catch(() => undefined);
      await expect(
        fsp.access(path.join(stagingDir, 'attempt-f1')),
      ).rejects.toThrow();
    });

    it('REMUX يشغل ffmpeg -c copy -movflags +faststart عند غياب hasFaststart ويرفع الناتج إلى DONE', async () => {
      const root = path.join(tmpDir, 'remux-ok');
      const assetUuid = crypto.randomUUID();
      const h = setupHarness({
        tmpRoot: root,
        assetUuid,
        sourceContent: Buffer.from('synthetic-h264-no-faststart'),
      });
      (h.ffprobe.probe as jest.Mock).mockResolvedValue({
        valid: true,
        errors: [],
        info: makeInfo({ hasFaststart: false }),
      });
      const ffmpegCalls: string[][] = [];
      jest
        .spyOn(
          h.processor as unknown as {
            runFfmpegProcess: (params: { args: string[] }) => Promise<void>;
          },
          'runFfmpegProcess',
        )
        .mockImplementation(async (params: { args: string[] }) => {
          ffmpegCalls.push(params.args);
          const outArg = params.args[params.args.length - 1];
          await fsp.mkdir(path.dirname(outArg), { recursive: true });
          await fsp.writeFile(outArg, Buffer.from('remuxed-faststart-mp4'));
        });

      const job: ClaimedJobRow = {
        id: 3,
        uuid: 'j3',
        media_asset_id: 101,
        job_type: 'TRANSCODE_VIDEO',
        status: 'PROCESSING',
        idempotency_key: `TRANSCODE_VIDEO:${assetUuid}`,
        payload_json: JSON.stringify({
          assetUuid,
          sourceOrigin: 'R2_ORIGINAL',
          originalStorageKey: h.originalKey,
        }),
        step_state_json: null,
        attempt_count: 0,
        max_attempts: 4,
        next_retry_at: new Date(),
        fencing_token: 3n,
        locked_by: 'w3',
        lease_until: new Date(Date.now() + 60_000),
        heartbeat_at: new Date(),
        last_error: null,
        created_at: new Date(),
        updated_at: new Date(),
        finished_at: null,
      };
      await h.processor.processClaimedJob(job, {
        jobId: 3,
        workerId: 'w3',
        fencingToken: 3n,
      });

      expect(h.getStatus()).toBe(ProcessingStatus.DONE);
      expect(ffmpegCalls).toHaveLength(1);
      expect(ffmpegCalls[0]).toContain('copy');
      expect(ffmpegCalls[0]).toContain('+faststart');
      expect(h.uploadCalls.some((k) => k.endsWith('/360p.mp4'))).toBe(true);
    });

    it('sweepOrphanAttemptDirs يمسح attempt-f1 القديم لمهمة منتهية ويترك المجلد الحديث', async () => {
      const root = path.join(tmpDir, 'orphan-sweep');
      const assetUuid = crypto.randomUUID();
      const h = setupHarness({
        tmpRoot: root,
        assetUuid,
        sourceContent: Buffer.from('x'),
      });
      const stagingDir = h.storage.getVideoStagingDir(assetUuid);
      const oldDir = path.join(stagingDir, 'attempt-f1');
      const freshDir = path.join(stagingDir, 'attempt-f2');
      await fsp.mkdir(oldDir, { recursive: true });
      await fsp.mkdir(freshDir, { recursive: true });
      const oldTime = new Date(Date.now() - 3_600_000); // منذ ساعة
      await fsp.utimes(oldDir, oldTime, oldTime);

      const res = await h.processor.sweepOrphanAttemptDirs(new Date());
      expect(res.removedAttempts).toBe(1);
      await expect(fsp.access(oldDir)).rejects.toThrow();
      await expect(fsp.access(freshDir)).resolves.toBeUndefined();
    });

    it('M3-C Per-Tier Execution: 480x864 DIRECT_R2 يرمّز 360p فقط وينسخ 480p بـ copyObject مع تحديث variantsStatus و isOriginalPlayable', async () => {
      const root = path.join(tmpDir, 'per-tier-480');
      const assetUuid = crypto.randomUUID();
      const h = setupHarness({
        tmpRoot: root,
        assetUuid,
        sourceContent: Buffer.from('synthetic-480x864-h264-faststart'),
        verifyCopyOk: true,
      });
      (h.ffprobe.probe as jest.Mock).mockResolvedValue({
        valid: true,
        errors: [],
        info: makeInfo({ width: 480, height: 864, bitRate: 1_200_000 }),
      });

      const encodedTiers: string[] = [];
      jest
        .spyOn(
          h.processor as unknown as {
            encodeQualityVariant: (params: {
              attemptDir: string;
              spec: { quality: string };
            }) => Promise<string>;
          },
          'encodeQualityVariant',
        )
        .mockImplementation(async (params) => {
          encodedTiers.push(params.spec.quality);
          const out = path.join(
            params.attemptDir,
            `${params.spec.quality}.mp4`,
          );
          await fsp.mkdir(path.dirname(out), { recursive: true });
          await fsp.writeFile(out, Buffer.from('encoded-360p'));
          return out;
        });

      const job: ClaimedJobRow = {
        id: 4,
        uuid: 'j4',
        media_asset_id: 101,
        job_type: 'TRANSCODE_VIDEO',
        status: 'PROCESSING',
        idempotency_key: `TRANSCODE_VIDEO:${assetUuid}`,
        payload_json: JSON.stringify({
          assetUuid,
          sourceOrigin: 'R2_ORIGINAL',
          originalStorageKey: h.originalKey,
        }),
        step_state_json: null,
        attempt_count: 0,
        max_attempts: 4,
        next_retry_at: new Date(),
        fencing_token: 4n,
        locked_by: 'w4',
        lease_until: new Date(Date.now() + 60_000),
        heartbeat_at: new Date(),
        last_error: null,
        created_at: new Date(),
        updated_at: new Date(),
        finished_at: null,
      };
      await h.processor.processClaimedJob(job, {
        jobId: 4,
        workerId: 'w4',
        fencingToken: 4n,
      });

      expect(encodedTiers).toEqual(['360p']);
      expect(h.copyCalls).toHaveLength(1);
      expect(h.copyCalls[0].dst).toBe(
        `media/platform/${assetUuid}/f4/480p.mp4`,
      );
      expect(h.verifyCopyCalls).toEqual([
        `media/platform/${assetUuid}/f4/480p.mp4`,
      ]);
      expect(h.getStatus()).toBe(ProcessingStatus.DONE);
      expect(h.getVariantsStatus()).toBe('VARIANTS_READY');
      expect(h.getOriginalPlayable()).toBe(true);
    });

    it('M3-C Failure State: الفشل النهائي يضبط variantsStatus=FAILED مع إبقاء isOriginalPlayable=true للملف المتوافق', async () => {
      const root = path.join(tmpDir, 'fail-variants-status');
      const assetUuid = crypto.randomUUID();
      const h = setupHarness({
        tmpRoot: root,
        assetUuid,
        sourceContent: Buffer.from('synthetic-1080p-compliant'),
      });
      (h.ffprobe.probe as jest.Mock).mockResolvedValue({
        valid: true,
        errors: [],
        info: makeInfo({ width: 1920, height: 1080, bitRate: 2_500_000 }),
      });

      jest
        .spyOn(
          h.processor as unknown as {
            encodeQualityVariant: () => Promise<string>;
          },
          'encodeQualityVariant',
        )
        .mockRejectedValue(
          new DeterministicTranscodeError('SYNTHETIC_ENCODE_FATAL'),
        );

      const job: ClaimedJobRow = {
        id: 5,
        uuid: 'j5',
        media_asset_id: 101,
        job_type: 'TRANSCODE_VIDEO',
        status: 'PROCESSING',
        idempotency_key: `TRANSCODE_VIDEO:${assetUuid}`,
        payload_json: JSON.stringify({
          assetUuid,
          sourceOrigin: 'R2_ORIGINAL',
          originalStorageKey: h.originalKey,
        }),
        step_state_json: null,
        attempt_count: 0,
        max_attempts: 4,
        next_retry_at: new Date(),
        fencing_token: 5n,
        locked_by: 'w5',
        lease_until: new Date(Date.now() + 60_000),
        heartbeat_at: new Date(),
        last_error: null,
        created_at: new Date(),
        updated_at: new Date(),
        finished_at: null,
      };
      await h.processor.processClaimedJob(job, {
        jobId: 5,
        workerId: 'w5',
        fencingToken: 5n,
      });

      expect(h.getStatus()).toBe(ProcessingStatus.ERROR);
      expect(h.getVariantsStatus()).toBe('FAILED');
      expect(h.getOriginalPlayable()).toBe(true);
    });

    it('تقديم المسار السريع (USE_AS_IS / REMUX) قبل TRANSCODE وإبقاء isOriginalPlayable=true لـ MP4 H.264/AAC دون faststart', async () => {
      const root = path.join(tmpDir, 'remux-first-order');
      const assetUuid = crypto.randomUUID();
      const h = setupHarness({
        tmpRoot: root,
        assetUuid,
        sourceContent: Buffer.from('synthetic-480p-no-faststart'),
        verifyCopyOk: true,
      });
      (h.ffprobe.probe as jest.Mock).mockResolvedValue({
        valid: true,
        errors: [],
        info: makeInfo({
          width: 854,
          height: 480,
          bitRate: 1_200_000,
          hasFaststart: false,
        }),
      });

      const executionOrder: string[] = [];
      jest
        .spyOn(
          h.processor as unknown as {
            remuxFaststartVariant: (params: {
              attemptDir: string;
              spec: { quality: string };
            }) => Promise<string>;
          },
          'remuxFaststartVariant',
        )
        .mockImplementation(async (params) => {
          executionOrder.push(`REMUX:${params.spec.quality}`);
          const out = path.join(
            params.attemptDir,
            `${params.spec.quality}.mp4`,
          );
          await fsp.mkdir(path.dirname(out), { recursive: true });
          await fsp.writeFile(out, Buffer.from('remuxed-480p'));
          return out;
        });

      jest
        .spyOn(
          h.processor as unknown as {
            encodeQualityVariant: (params: {
              attemptDir: string;
              spec: { quality: string };
            }) => Promise<string>;
          },
          'encodeQualityVariant',
        )
        .mockImplementation(async (params) => {
          executionOrder.push(`TRANSCODE:${params.spec.quality}`);
          const out = path.join(
            params.attemptDir,
            `${params.spec.quality}.mp4`,
          );
          await fsp.mkdir(path.dirname(out), { recursive: true });
          await fsp.writeFile(out, Buffer.from('encoded-360p'));
          return out;
        });

      const job: ClaimedJobRow = {
        id: 6,
        uuid: 'j6',
        media_asset_id: 101,
        job_type: 'TRANSCODE_VIDEO',
        status: 'PROCESSING',
        idempotency_key: `TRANSCODE_VIDEO:${assetUuid}`,
        payload_json: JSON.stringify({
          assetUuid,
          sourceOrigin: 'R2_ORIGINAL',
          originalStorageKey: h.originalKey,
        }),
        step_state_json: null,
        attempt_count: 0,
        max_attempts: 4,
        next_retry_at: new Date(),
        fencing_token: 6n,
        locked_by: 'w6',
        lease_until: new Date(Date.now() + 60_000),
        heartbeat_at: new Date(),
        last_error: null,
        created_at: new Date(),
        updated_at: new Date(),
        finished_at: null,
      };
      await h.processor.processClaimedJob(job, {
        jobId: 6,
        workerId: 'w6',
        fencingToken: 6n,
      });

      expect(executionOrder).toEqual(['REMUX:480p', 'TRANSCODE:360p']);
      expect(h.getOriginalPlayable()).toBe(true);
      expect(h.getStatus()).toBe(ProcessingStatus.DONE);
    });
  });
});
