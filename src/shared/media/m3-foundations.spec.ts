// src/shared/media/m3-foundations.spec.ts
// ═══════════════════════════════════════════════════════════════
// 🧪 M3-1 Unit Tests — Foundations, Bug Fixes, Faststart, ResourceGuard & R7 Truth Table
// ═══════════════════════════════════════════════════════════════
import {
  BadRequestException,
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { MediaAsset, MediaKind, ProcessingStatus } from '@prisma/client';
import * as crypto from 'crypto';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';
import { PrismaService } from '../../prisma/prisma.service';
import { PlatformMediaUploadService } from '../../platform/media/platform-media-upload.service';
import { InitUploadSessionDto } from '../../school/media/dto/init-upload-session.dto';
import { MediaUploadService } from '../../school/media/media-upload.service';
import { DirectUploadService } from './direct-upload.service';
import { DiskSpaceGuardService } from './disk-space-guard.service';
import { FfprobeService } from './ffprobe.service';
import { LocalObjectStorageProvider } from './local-object-storage.provider';
import { MediaAccessPolicyService } from './media-access-policy.service';
import { MediaProcessingService } from './media-processing.service';
import { inspectMp4Faststart } from './mp4-faststart.util';
import { R2StorageProvider } from './r2-storage.provider';
import { StorageOperationError } from './storage-errors';
import { StorageService } from './storage.service';
import { UploadValidationHelper } from './upload-validation.helper';
import { buildMediaAssetStatusResponse } from './video-delivery.helper';
import { VideoMediaConfig } from './video-media.config';
import { VideoUploadService } from './video-upload.service';
import {
  computeCpuBusyPctFromSamples,
  parseLinuxMemAvailableMb,
  parseLinuxProcStatCpuLine,
  ResourceGuardService,
  SystemResourceReader,
} from './worker/resource-guard.service';

function makeBox(type: string, payloadSize: number): Buffer {
  const total = 8 + payloadSize;
  const buf = Buffer.alloc(total);
  buf.writeUInt32BE(total, 0);
  buf.write(type, 4, 4, 'ascii');
  return buf;
}

function makeLargeBox(type: string, payloadSize: number): Buffer {
  const total = 16 + payloadSize;
  const buf = Buffer.alloc(total);
  buf.writeUInt32BE(1, 0);
  buf.write(type, 4, 4, 'ascii');
  buf.writeBigUInt64BE(BigInt(total), 8);
  return buf;
}

function makeSizeZeroBox(type: string, payloadSize: number): Buffer {
  const buf = Buffer.alloc(8 + payloadSize);
  buf.writeUInt32BE(0, 0);
  buf.write(type, 4, 4, 'ascii');
  return buf;
}

function sha256Digest(buf: Buffer) {
  const hex = crypto.createHash('sha256').update(buf).digest('hex');
  return {
    sizeBytes: buf.length,
    sha256Hex: hex,
    sha256Base64: Buffer.from(hex, 'hex').toString('base64'),
  };
}

function withEnvSync<T>(
  overrides: Record<string, string | undefined>,
  fn: () => T,
): T {
  const prev: Record<string, string | undefined> = {};
  for (const k of Object.keys(overrides)) {
    prev[k] = process.env[k];
    if (overrides[k] === undefined) delete process.env[k];
    else process.env[k] = overrides[k];
  }
  try {
    return fn();
  } finally {
    for (const k of Object.keys(overrides)) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
}

async function withEnvAsync<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T>,
): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const k of Object.keys(overrides)) {
    prev[k] = process.env[k];
    if (overrides[k] === undefined) delete process.env[k];
    else process.env[k] = overrides[k];
  }
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(overrides)) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
}

describe('M3-1 Foundations — Bugs, downloadToFile, Faststart, ResourceGuard, R7 Truth Table', () => {
  let tmpDir = '';

  beforeAll(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'm3-1-foundations-'));
  });

  afterAll(async () => {
    if (tmpDir) {
      await fsp
        .rm(tmpDir, { recursive: true, force: true })
        .catch(() => undefined);
    }
  });

  describe('1. Bug Fix — DiskSpaceGuardService يحصر حجوزات القرص بجلسات VPS_CHUNKED فقط', () => {
    it('يضيف شرط upload_transport IS NULL OR upload_transport = VPS_CHUNKED إلى استعلام snapshot', async () => {
      const capturedSql: string[] = [];
      const mockTx = {
        $queryRaw: jest.fn((strings: TemplateStringsArray) => {
          const sql = strings.join(' ');
          capturedSql.push(sql);
          if (sql.includes('media_upload_sessions')) {
            return Promise.resolve([{ reserved: 0n, video_count: 0n }]);
          }
          return Promise.resolve([{ cnt: 0n }]);
        }),
      } as unknown as Parameters<DiskSpaceGuardService['snapshot']>[0];

      const guard = new DiskSpaceGuardService({} as PrismaService);
      jest
        .spyOn(
          guard as unknown as { measureFreeBytes: () => Promise<bigint> },
          'measureFreeBytes',
        )
        .mockResolvedValue(20_000_000_000n);

      const snap = await guard.snapshot(mockTx);
      expect(snap.reservedByActiveUploads).toBe(0n);
      expect(capturedSql[0]).toContain('upload_transport');
      expect(capturedSql[0]).toContain('VPS_CHUNKED');
    });
  });

  describe('2. Bug Fix — video-delivery.helper يعيد error_code عند ERROR حتى مع variantsJson جزئي', () => {
    it('يعيد كود الخطأ الحقيقي بدلاً من null إذا فشل التحويل بعد إنشاء thumb جزئياً', async () => {
      const mockPrisma = {
        mediaProcessingJob: {
          findFirst: jest.fn().mockResolvedValue({
            lastError: '[TRANSCODE_FFMPEG_FAILED] codec error',
          }),
        },
      } as unknown as PrismaService;

      const asset = {
        id: 42,
        uuid: 'asset-err-42',
        kind: MediaKind.VIDEO,
        processingStatus: ProcessingStatus.ERROR,
        variantsJson: JSON.stringify({
          quality_ladder: [360, 480],
          preferred_variant: '480p',
          thumb: {
            status: 'VERIFIED',
            storage_key: 't',
            size_bytes: 100,
            sha256: 'a'.repeat(64),
          },
          variants: {},
        }),
        preferredVariant: null,
        durationSec: 12,
        originalStatus: 'ORIGINAL_STORED',
        isOriginalPlayable: false,
        variantsStatus: 'PENDING',
      } as unknown as MediaAsset;

      const status = await buildMediaAssetStatusResponse(mockPrisma, asset);
      expect(status.processing_status).toBe(ProcessingStatus.ERROR);
      expect(status.error_code).toBe('TRANSCODE_FFMPEG_FAILED');
    });
  });

  describe('3. downloadToFile على Local & R2 Providers', () => {
    it('ينزّل الملف عبر .part ويتحقق من الحجم و SHA-256 قبل rename الذرّي', async () => {
      const root = path.join(tmpDir, 'local-store');
      await fsp.mkdir(root, { recursive: true });
      const prevPath = process.env.MEDIA_STORAGE_PATH;
      process.env.MEDIA_STORAGE_PATH = root;
      try {
        const storage = new StorageService();
        const provider = new LocalObjectStorageProvider(storage);
        const content = Buffer.from('hello-m3-direct-video-payload-12345');
        const key = 'platform/asset-1/original.mp4';
        const srcTarget = path.join(root, key);
        await fsp.mkdir(path.dirname(srcTarget), { recursive: true });
        await fsp.writeFile(srcTarget, content);

        const dest = path.join(tmpDir, 'attempt-f1', 'source.mp4');
        const expected = sha256Digest(content);
        const res = await provider.downloadToFile(key, dest, expected);
        expect(res.sha256Hex).toBe(expected.sha256Hex);
        expect(res.sizeBytes).toBe(content.length);
        expect(await fsp.readFile(dest)).toEqual(content);

        // عند اختلاف SHA-256 يفشل وينظف الملف الجزئي ولا يُنشئ destBad
        const destBad = path.join(tmpDir, 'attempt-f1', 'bad.mp4');
        await expect(
          provider.downloadToFile(key, destBad, {
            ...expected,
            sha256Hex: 'f'.repeat(64),
          }),
        ).rejects.toThrow(StorageOperationError);
        await expect(fsp.access(destBad)).rejects.toThrow();
      } finally {
        if (prevPath === undefined) delete process.env.MEDIA_STORAGE_PATH;
        else process.env.MEDIA_STORAGE_PATH = prevPath;
      }
    });

    it('R2StorageProvider.downloadToFile يبث GetObjectCommand وينظف .part عند الإجهاض أو اختلاف البصمة', async () => {
      const cfg = withEnvSync(
        {
          VIDEO_UPLOAD_ENABLED: 'true',
          R2_ACCOUNT_ID: '0123456789abcdef0123456789abcdef',
          R2_ACCESS_KEY_ID: 'k',
          R2_SECRET_ACCESS_KEY: 's',
          R2_BUCKET_NAME: 'asas-media-poc',
        },
        () => new VideoMediaConfig(),
      );
      const r2 = new R2StorageProvider(cfg);
      const payload = Buffer.from('r2-stream-bytes-0123456789');
      const fakeClient = {
        send: jest.fn(() =>
          Promise.resolve({
            Body: Readable.from([
              payload.subarray(0, 10),
              payload.subarray(10),
            ]),
          }),
        ),
      };
      jest
        .spyOn(r2 as unknown as { createClient: () => unknown }, 'createClient')
        .mockReturnValue(fakeClient);

      const dest = path.join(tmpDir, 'r2-dl', 'source.mp4');
      const res = await r2.downloadToFile(
        'platform/a1/original.mp4',
        dest,
        sha256Digest(payload),
      );
      expect(res.sizeBytes).toBe(payload.length);
      expect(await fsp.readFile(dest)).toEqual(payload);

      const badDest = path.join(tmpDir, 'r2-dl', 'mismatch.mp4');
      await expect(
        r2.downloadToFile('platform/a1/original.mp4', badDest, {
          sizeBytes: payload.length + 5,
          sha256Hex: sha256Digest(payload).sha256Hex,
          sha256Base64: sha256Digest(payload).sha256Base64,
        }),
      ).rejects.toThrow(StorageOperationError);
      const files = await fsp.readdir(path.dirname(badDest));
      expect(files.filter((f) => f.includes('.part-'))).toEqual([]);
    });
  });

  describe('4. Fail-Closed MP4 Faststart Parser & Extended FfprobeService', () => {
    it('يمرر moov قبل mdat (32-bit و 64-bit largesize) ويرفض mdat<moov والملفات المقطوعة/الفاسدة', async () => {
      const ok32 = path.join(tmpDir, 'ok32.mp4');
      await fsp.writeFile(
        ok32,
        Buffer.concat([
          makeBox('ftyp', 12),
          makeBox('moov', 16),
          makeBox('mdat', 24),
        ]),
      );
      expect(await inspectMp4Faststart(ok32)).toBe(true);

      const badOrder = path.join(tmpDir, 'bad-order.mp4');
      await fsp.writeFile(
        badOrder,
        Buffer.concat([
          makeBox('ftyp', 12),
          makeBox('mdat', 24),
          makeBox('moov', 16),
        ]),
      );
      expect(await inspectMp4Faststart(badOrder)).toBe(false);

      const ok64 = path.join(tmpDir, 'ok64.mp4');
      await fsp.writeFile(
        ok64,
        Buffer.concat([
          makeBox('ftyp', 12),
          makeLargeBox('free', 16),
          makeBox('moov', 16),
          makeBox('mdat', 20),
        ]),
      );
      expect(await inspectMp4Faststart(ok64)).toBe(true);

      const sizeZeroMdat = path.join(tmpDir, 'size-zero-mdat.mp4');
      await fsp.writeFile(
        sizeZeroMdat,
        Buffer.concat([makeBox('ftyp', 12), makeSizeZeroBox('mdat', 32)]),
      );
      expect(await inspectMp4Faststart(sizeZeroMdat)).toBe(false);

      const invalidSize = path.join(tmpDir, 'invalid-size.mp4');
      const broken = Buffer.concat([makeBox('ftyp', 12), Buffer.alloc(12)]);
      broken.writeUInt32BE(5, 20); // size < 8 (5)
      broken.write('moov', 24, 4, 'ascii');
      await fsp.writeFile(invalidSize, broken);
      expect(await inspectMp4Faststart(invalidSize)).toBe(false);

      const truncated = path.join(tmpDir, 'truncated.mp4');
      const truncBuf = makeBox('ftyp', 12);
      const headerOnly = Buffer.alloc(12);
      headerOnly.writeUInt32BE(9999, 0);
      headerOnly.write('moov', 4, 4, 'ascii');
      await fsp.writeFile(truncated, Buffer.concat([truncBuf, headerOnly]));
      expect(await inspectMp4Faststart(truncated)).toBe(false);
    });

    it('FfprobeService.probe يدمج pixFmt و profile و level و bitRate و hasFaststart', async () => {
      const okFile = path.join(tmpDir, 'probe-faststart.mp4');
      await fsp.writeFile(
        okFile,
        Buffer.concat([
          makeBox('ftyp', 12),
          makeBox('moov', 16),
          makeBox('mdat', 24),
        ]),
      );

      const cfg = new VideoMediaConfig();
      const ffprobe = new FfprobeService(cfg);
      jest
        .spyOn(
          ffprobe as unknown as { execFfprobe: (p: string) => Promise<string> },
          'execFfprobe',
        )
        .mockResolvedValue(
          JSON.stringify({
            format: {
              format_name: 'mov,mp4,m4a,3gp,3g2,mj2',
              duration: '12.5',
              bit_rate: '900000',
              tags: { major_brand: 'isom' },
            },
            streams: [
              {
                index: 0,
                codec_type: 'video',
                codec_name: 'h264',
                pix_fmt: 'yuv420p',
                profile: 'High',
                level: 40,
                bit_rate: '780000',
                width: 1280,
                height: 720,
                avg_frame_rate: '30/1',
                disposition: { attached_pic: 0 },
              },
              { index: 1, codec_type: 'audio', codec_name: 'aac' },
            ],
          }),
        );

      const res = await ffprobe.probe(okFile);
      expect(res.valid).toBe(true);
      expect(res.info).toMatchObject({
        pixFmt: 'yuv420p',
        profile: 'high',
        level: 40,
        bitRate: 780000,
        hasFaststart: true,
      });
    });
  });

  describe('5. ResourceGuardService — KVM 4 Admission Control & Linux /proc Parsers', () => {
    it('يستخرج MemAvailable و /proc/stat CPU% ويرفض عند تجاوز كل حد من الحدود الأربعة', async () => {
      expect(
        parseLinuxMemAvailableMb(
          'MemTotal:       16384000 kB\nMemFree:          102400 kB\nMemAvailable:   12582912 kB\n',
        ),
      ).toBe(12288);

      const s1 = parseLinuxProcStatCpuLine('cpu  1000 0 500 8500 0 0 0 0 0 0');
      const s2 = parseLinuxProcStatCpuLine('cpu  1800 0 600 8600 0 0 0 0 0 0');
      expect(s1).not.toBeNull();
      expect(s2).not.toBeNull();
      expect(computeCpuBusyPctFromSamples(s1!, s2!)).toBe(90);

      let state = {
        load: 1.0,
        cpu: 30,
        ramMb: 4096,
        diskBytes: 20_000_000_000n,
      };
      const fakeReader: SystemResourceReader = {
        platform: 'linux',
        getLoadAvg1m: () => state.load,
        sampleCpuBusyPct: () => Promise.resolve(state.cpu),
        getAvailableRamMb: () => Promise.resolve(state.ramMb),
        getFreeDiskBytes: () => Promise.resolve(state.diskBytes),
      };
      const guard = new ResourceGuardService(undefined, fakeReader);

      expect((await guard.canAdmitTranscode()).admitted).toBe(true);

      state = { load: 3.1, cpu: 20, ramMb: 8192, diskBytes: 20_000_000_000n };
      expect((await guard.canAdmitTranscode()).reasons[0]).toMatch(
        /LOAD_AVG_HIGH/,
      );

      state = { load: 1.0, cpu: 85, ramMb: 8192, diskBytes: 20_000_000_000n };
      expect((await guard.canAdmitTranscode()).reasons[0]).toMatch(
        /CPU_BUSY_HIGH/,
      );

      state = { load: 1.0, cpu: 20, ramMb: 1024, diskBytes: 20_000_000_000n };
      expect((await guard.canAdmitTranscode()).reasons[0]).toMatch(/RAM_LOW/);

      state = { load: 1.0, cpu: 20, ramMb: 8192, diskBytes: 1_000_000_000n };
      expect((await guard.canAdmitTranscode()).reasons[0]).toMatch(/DISK_LOW/);
    });
  });

  describe('6. Feature Flag Truth Table (R7) & الترتيب 503 -> 403 -> 400 للمدرسة والمنصة', () => {
    function buildUploadHarness(env: Record<string, string | undefined>) {
      return withEnvSync(
        {
          R2_ACCOUNT_ID: '0123456789abcdef0123456789abcdef',
          R2_ACCESS_KEY_ID: 'k',
          R2_SECRET_ACCESS_KEY: 's',
          R2_BUCKET_NAME: 'asas-media-poc',
          ...env,
        },
        () => {
          const config = new VideoMediaConfig();
          const validation = new UploadValidationHelper(config);
          const initDirectSession = jest
            .fn()
            .mockResolvedValue({ transport: 'DIRECT_R2_MULTIPART' });
          const initVideoSession = jest
            .fn()
            .mockResolvedValue({ transport: 'VPS_CHUNKED' });
          const directUpload = {
            shouldUseDirectR2: (
              dto: InitUploadSessionDto,
              ctx: { ownerType: string; schoolUuid: string | null },
            ) =>
              dto.uploadModePreference === 'DIRECT_R2' &&
              config.isDirectUploadAllowed({
                kind: dto.kind,
                ownerType: ctx.ownerType,
                schoolUuid: ctx.schoolUuid,
              }),
            initDirectSession,
          } as unknown as DirectUploadService;

          const videoService = {
            assertFeatureEnabled: () => config.assertUploadEnabled(),
            initVideoSession,
          } as unknown as VideoUploadService;

          const accessPolicy = {
            assertSchoolUploadAllowed: jest.fn().mockResolvedValue(undefined),
            assertPlatformUploadAllowed: jest.fn().mockResolvedValue(undefined),
          } as unknown as MediaAccessPolicyService;

          const schoolSvc = new MediaUploadService(
            {} as PrismaService,
            {} as StorageService,
            {} as MediaProcessingService,
            videoService,
            validation,
            accessPolicy,
            directUpload,
          );
          const platformSvc = new PlatformMediaUploadService(
            {} as PrismaService,
            {} as StorageService,
            {} as MediaProcessingService,
            videoService,
            validation,
            accessPolicy,
            config,
            {} as R2StorageProvider,
            directUpload,
          );
          return {
            schoolSvc,
            platformSvc,
            initDirectSession,
            initVideoSession,
            accessPolicy,
          };
        },
      );
    }

    it('VIDEO_UPLOAD_ENABLED=false يمنع المسارين (503 VIDEO_FEATURE_DISABLED) حتى لو MEDIA_DIRECT_UPLOAD_KINDS=VIDEO', async () => {
      const h = buildUploadHarness({
        VIDEO_UPLOAD_ENABLED: 'false',
        MEDIA_DIRECT_UPLOAD_KINDS: 'VIDEO',
        MEDIA_DIRECT_UPLOAD_OWNERS: 'PLATFORM,SCHOOL',
      });
      const dto: InitUploadSessionDto = {
        kind: MediaKind.VIDEO,
        contentType: 'video/mp4',
        totalSizeBytes: 10_000_000,
        uploadModePreference: 'DIRECT_R2',
      };
      await expect(
        h.schoolSvc.initSession(dto, 1, 'school-1', {
          userId: 7,
          role: 'ADMIN',
        }),
      ).rejects.toThrow(ServiceUnavailableException);
      await expect(
        h.platformSvc.initSession(dto, {
          platformUserId: 9,
          role: 'PLATFORM_ADMIN',
        }),
      ).rejects.toThrow(ServiceUnavailableException);
    });

    it('التطبيق القديم (بلا uploadModePreference) والتطبيق غير المدرج بالـ allowlist يستمران على VPS_CHUNKED عند تفعيل VIDEO', async () => {
      const h = buildUploadHarness({
        VIDEO_UPLOAD_ENABLED: 'true',
        MEDIA_DIRECT_UPLOAD_KINDS: 'VIDEO',
        MEDIA_DIRECT_UPLOAD_OWNERS: 'PLATFORM,SCHOOL',
        MEDIA_DIRECT_UPLOAD_SCHOOL_UUIDS: 'school-canary',
      });

      const legacyDto: InitUploadSessionDto = {
        kind: MediaKind.VIDEO,
        contentType: 'video/mp4',
        totalSizeBytes: 10_000_000,
      };
      const directDto: InitUploadSessionDto = {
        kind: MediaKind.VIDEO,
        contentType: 'video/mp4',
        totalSizeBytes: 10_000_000,
        uploadModePreference: 'DIRECT_R2',
      };

      // 1. تطبيق منشور قديم (لا يرسل uploadModePreference) -> VPS_CHUNKED
      await h.schoolSvc.initSession(legacyDto, 1, 'school-canary', {
        userId: 7,
        role: 'ADMIN',
      });
      expect(h.initVideoSession).toHaveBeenCalledTimes(1);
      expect(h.initDirectSession).toHaveBeenCalledTimes(0);

      // 2. تطبيق حديث بمدرسة غير مدرجة -> تراجع آمن إلى VPS_CHUNKED
      await h.schoolSvc.initSession(directDto, 2, 'school-other', {
        userId: 8,
        role: 'ADMIN',
      });
      expect(h.initVideoSession).toHaveBeenCalledTimes(2);
      expect(h.initDirectSession).toHaveBeenCalledTimes(0);

      // 3. مدرسة كناري مفعّلة مع DIRECT_R2 + منصة -> DIRECT_R2
      await h.schoolSvc.initSession(directDto, 1, 'school-canary', {
        userId: 7,
        role: 'ADMIN',
      });
      await h.platformSvc.initSession(directDto, {
        platformUserId: 9,
        role: 'PLATFORM_ADMIN',
      });
      expect(h.initDirectSession).toHaveBeenCalledTimes(2);
    });

    it('يحترم ترتيب الأخطاء 503 -> 403 -> 400 على Direct Video Upload أيضاً', async () => {
      const h403 = buildUploadHarness({
        VIDEO_UPLOAD_ENABLED: 'true',
        MEDIA_DIRECT_UPLOAD_KINDS: 'VIDEO',
        MEDIA_DIRECT_UPLOAD_OWNERS: 'SCHOOL',
      });
      (
        h403.accessPolicy.assertSchoolUploadAllowed as jest.Mock
      ).mockRejectedValueOnce(new ForbiddenException('NOT_ASSIGNED_TEACHER'));
      const invalidMimeDto: InitUploadSessionDto = {
        kind: MediaKind.VIDEO,
        contentType: 'video/plain', // غير صالح لكن 403 تسبق 400
        totalSizeBytes: 10_000_000,
        uploadModePreference: 'DIRECT_R2',
      };
      await expect(
        h403.schoolSvc.initSession(invalidMimeDto, 1, 's-1', {
          userId: 5,
          role: 'TEACHER',
        }),
      ).rejects.toThrow(ForbiddenException);

      // 400 عند فشل validateContentType أو validateFileSize في DirectUploadService الحقيقي
      await withEnvAsync(
        {
          VIDEO_UPLOAD_ENABLED: 'true',
          MEDIA_DIRECT_UPLOAD_KINDS: 'VIDEO',
          MEDIA_DIRECT_UPLOAD_OWNERS: 'PLATFORM',
          R2_ACCOUNT_ID: '0123456789abcdef0123456789abcdef',
          R2_ACCESS_KEY_ID: 'k',
          R2_SECRET_ACCESS_KEY: 's',
          R2_BUCKET_NAME: 'asas-media-poc',
        },
        async () => {
          const cfg = new VideoMediaConfig();
          const svc = new DirectUploadService(
            {} as PrismaService,
            cfg,
            {} as R2StorageProvider,
            {} as StorageService,
            new UploadValidationHelper(cfg),
          );
          const badDto: InitUploadSessionDto = {
            kind: MediaKind.VIDEO,
            contentType: 'video/x-msvideo', // avi مرفوض -> 400
            totalSizeBytes: 10_000_000,
            originalSha256: 'a'.repeat(64),
          };
          await expect(
            svc.initDirectSession(badDto, {
              ownerType: 'PLATFORM',
              schoolId: null,
              schoolUuid: null,
              uploaderUserId: null,
              platformUserId: 1,
            }),
          ).rejects.toThrow(BadRequestException);
        },
      );
    });
  });
});
