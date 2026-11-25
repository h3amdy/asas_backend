// src/shared/media/m3-4-dual-transport-and-rollback.spec.ts
// ═══════════════════════════════════════════════════════════════
// 🛡️ M3-4 Verification Suite — Feature Flags, Dual Transport,
//    Tenant Isolation & Real DisplayMatrix Rotation MP4
// ═══════════════════════════════════════════════════════════════
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { MediaKind, MediaUploadStatus } from '@prisma/client';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { PrismaService } from '../../prisma/prisma.service';
import { PlatformMediaUploadService } from '../../platform/media/platform-media-upload.service';
import { MediaUploadService } from '../../school/media/media-upload.service';
import { DirectUploadService } from './direct-upload.service';
import { FfprobeService } from './ffprobe.service';
import { MediaAccessPolicyService } from './media-access-policy.service';
import { MediaProcessingService } from './media-processing.service';
import { inspectMp4Faststart } from './mp4-faststart.util';
import { R2StorageProvider } from './r2-storage.provider';
import { StorageService } from './storage.service';
import { UploadValidationHelper } from './upload-validation.helper';
import {
  parseDirectUploadConfig,
  parseVideoMediaEnv,
  VideoMediaConfig,
} from './video-media.config';
import { VideoUploadService } from './video-upload.service';
import { decideSmartVideoPlan } from './worker/smart-video-decision';

const DISPLAYMATRIX_FIXTURE_PATH = path.resolve(
  __dirname,
  '__fixtures__/displaymatrix-rotate90.mp4',
);

/** المخرج الحقيقي المُلتقط من ffprobe 6.1.1 على الملف displaymatrix-rotate90.mp4 */
const CAPTURED_REAL_FFPROBE_OUTPUT = JSON.stringify({
  streams: [
    {
      index: 0,
      codec_type: 'video',
      codec_name: 'h264',
      profile: 'Main',
      pix_fmt: 'yuv420p',
      level: 31,
      width: 320,
      height: 180,
      r_frame_rate: '24/1',
      avg_frame_rate: '24/1',
      duration: '1.000000',
      bit_rate: '145576',
      disposition: { attached_pic: 0 },
      side_data_list: [
        {
          side_data_type: 'Display Matrix',
          rotation: 90,
        },
      ],
    },
    {
      index: 1,
      codec_type: 'audio',
      codec_name: 'aac',
      bit_rate: '65721',
    },
  ],
  format: {
    format_name: 'mov,mp4,m4a,3gp,3g2,mj2',
    duration: '1.000000',
    size: '28809',
    bit_rate: '230472',
    tags: { major_brand: 'isom' },
  },
});

function withEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T> | T,
): Promise<T> | T {
  const keys = Object.keys(overrides);
  const prev: Record<string, string | undefined> = {};
  for (const k of keys) {
    prev[k] = process.env[k];
    if (overrides[k] === undefined) delete process.env[k];
    else process.env[k] = overrides[k];
  }
  const restore = () => {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  };
  try {
    const out = fn();
    if (out && typeof (out as Promise<unknown>).then === 'function') {
      return (out as Promise<T>).finally(restore);
    }
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

describe('M3-4 Feature Flags, Dual Transport, Tenant Isolation & DisplayMatrix Rotation', () => {
  describe('1. Feature Flags & Production Defaults Proof', () => {
    it('في البيئة الافتراضية الفارغة {} تكون جميع أعلام الفيديو والرفع المباشر معطلة تماماً', () => {
      const parsed = parseVideoMediaEnv({});
      expect(parsed.settings.uploadEnabled).toBe(false);
      expect(parsed.directUpload.kinds).toEqual([]);
      expect(parsed.directUpload.owners).toEqual(['PLATFORM']);
      expect(parsed.directUpload.schoolUuids).toEqual([]);
      expect(parsed.r2Required).toBe(false);
      expect(parsed.r2).toBeNull();

      const directOnly = parseDirectUploadConfig({});
      expect(directOnly.kinds).toEqual([]);
      expect(directOnly.owners).toEqual(['PLATFORM']);
      expect(directOnly.schoolUuids).toEqual([]);
    });

    it('في إعدادات الإنتاج الحالية (VIDEO_UPLOAD_ENABLED=true + MEDIA_R2_KINDS دون MEDIA_DIRECT_UPLOAD_*) يظل DIRECT_R2 معطلاً تماماً', () => {
      const cfg = withEnv(
        {
          VIDEO_UPLOAD_ENABLED: 'true',
          MEDIA_R2_KINDS: 'IMAGE,AUDIO,DOCUMENT',
          MEDIA_R2_OWNERS: 'PLATFORM,SCHOOL',
          MEDIA_DIRECT_UPLOAD_KINDS: undefined,
          MEDIA_DIRECT_UPLOAD_OWNERS: undefined,
          MEDIA_DIRECT_UPLOAD_SCHOOL_UUIDS: undefined,
          R2_ACCOUNT_ID: '0123456789abcdef0123456789abcdef',
          R2_ACCESS_KEY_ID: 'k',
          R2_SECRET_ACCESS_KEY: 's',
          R2_BUCKET_NAME: 'asas-media-poc',
        },
        () => new VideoMediaConfig(),
      );

      expect(cfg.isUploadEnabled).toBe(true);
      expect(
        cfg.isDirectUploadAllowed({
          kind: 'VIDEO',
          ownerType: 'PLATFORM',
        }),
      ).toBe(false);
      expect(
        cfg.isDirectUploadAllowed({
          kind: 'VIDEO',
          ownerType: 'SCHOOL',
          schoolUuid: '11111111-1111-1111-1111-111111111111',
        }),
      ).toBe(false);
      expect(
        cfg.isDirectUploadAllowed({
          kind: 'IMAGE',
          ownerType: 'SCHOOL',
          schoolUuid: '11111111-1111-1111-1111-111111111111',
        }),
      ).toBe(false);
    });

    it('عند تفعيل MEDIA_DIRECT_UPLOAD_KINDS=VIDEO دون MEDIA_DIRECT_UPLOAD_OWNERS يقتصر التفعيل على PLATFORM ولا يتفعل للمدارس', () => {
      const cfg = withEnv(
        {
          VIDEO_UPLOAD_ENABLED: 'true',
          MEDIA_DIRECT_UPLOAD_KINDS: 'VIDEO',
          MEDIA_DIRECT_UPLOAD_OWNERS: undefined,
          MEDIA_DIRECT_UPLOAD_SCHOOL_UUIDS: undefined,
          R2_ACCOUNT_ID: '0123456789abcdef0123456789abcdef',
          R2_ACCESS_KEY_ID: 'k',
          R2_SECRET_ACCESS_KEY: 's',
          R2_BUCKET_NAME: 'asas-media-poc',
        },
        () => new VideoMediaConfig(),
      );

      expect(
        cfg.isDirectUploadAllowed({ kind: 'VIDEO', ownerType: 'PLATFORM' }),
      ).toBe(true);
      expect(
        cfg.isDirectUploadAllowed({
          kind: 'VIDEO',
          ownerType: 'SCHOOL',
          schoolUuid: 'school-any',
        }),
      ).toBe(false);
    });
  });

  describe('2. Tenant Isolation (School Allowlist + Cross-School + Cross-User)', () => {
    it('MEDIA_DIRECT_UPLOAD_SCHOOL_UUIDS يقيد DIRECT_R2 بالمدرسة المسموحة فقط ويرفض غيرها', async () => {
      await withEnv(
        {
          VIDEO_UPLOAD_ENABLED: 'true',
          MEDIA_DIRECT_UPLOAD_KINDS: 'VIDEO',
          MEDIA_DIRECT_UPLOAD_OWNERS: 'SCHOOL',
          MEDIA_DIRECT_UPLOAD_SCHOOL_UUIDS: 'pilot-school-uuid',
          R2_ACCOUNT_ID: '0123456789abcdef0123456789abcdef',
          R2_ACCESS_KEY_ID: 'k',
          R2_SECRET_ACCESS_KEY: 's',
          R2_BUCKET_NAME: 'asas-media-poc',
        },
        async () => {
          const cfg = new VideoMediaConfig();
          const validation = new UploadValidationHelper(cfg);
          const r2Mock = {
            getPresignedPutUrl: jest.fn(async (key: string) => ({
              url: `https://r2.example.test/${key}`,
              expiresAt: new Date(Date.now() + 900_000),
              requiredHeaders: { 'x-amz-checksum-sha256': 'abc=' },
            })),
          } as unknown as R2StorageProvider;

          const createdAssets: Array<Record<string, unknown>> = [];
          const createdSessions: Array<Record<string, unknown>> = [];
          const prismaMock = {
            $transaction: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) =>
              cb({
                mediaAsset: {
                  create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
                    createdAssets.push(data);
                    return { id: 101, uuid: data.uuid };
                  }),
                },
                mediaUploadSession: {
                  create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
                    createdSessions.push(data);
                    return { id: 202, uuid: data.uuid };
                  }),
                },
              }),
            ),
            mediaUploadSession: { findFirst: jest.fn(async () => null) },
          } as unknown as PrismaService;

          const directUpload = new DirectUploadService(
            prismaMock,
            cfg,
            r2Mock,
            {} as StorageService,
            validation,
          );
          const initVideoSession = jest.fn(async () => ({
            upload_session_uuid: 'vps-sess-1',
            media_asset_uuid: 'vps-asset-1',
            chunk_size_bytes: 1_048_576,
            max_size_bytes: 150_000_000,
            expires_at: new Date().toISOString(),
          }));
          const accessPolicy = {
            assertSchoolUploadAllowed: jest.fn(async () => undefined),
          } as unknown as MediaAccessPolicyService;
          const schoolSvc = new MediaUploadService(
            prismaMock,
            {} as StorageService,
            {} as MediaProcessingService,
            {
              assertFeatureEnabled: () => cfg.assertUploadEnabled(),
              initVideoSession,
            } as unknown as VideoUploadService,
            validation,
            accessPolicy,
            directUpload,
          );

          // مدرسة أخرى غير مصرح لها ← تسقط بأمان إلى VPS_CHUNKED عبر initSession
          const otherRes = await schoolSvc.initSession(
            {
              kind: MediaKind.VIDEO,
              contentType: 'video/mp4',
              totalSizeBytes: 5_000_000,
              originalSha256: 'a'.repeat(64),
              uploadModePreference: 'DIRECT_R2',
            } as any,
            2,
            'other-school-uuid',
            { userId: 10, role: 'ADMIN' },
          );
          expect((otherRes as Record<string, unknown>).upload_session_uuid).toBe(
            'vps-sess-1',
          );
          expect(initVideoSession).toHaveBeenCalledTimes(1);

          // استدعاء initDirectSession مباشرة لمدرسة غير مصرح لها ← يُرفض صراحة
          await expect(
            directUpload.initDirectSession(
              {
                kind: MediaKind.VIDEO,
                contentType: 'video/mp4',
                totalSizeBytes: 5_000_000,
                originalSha256: 'a'.repeat(64),
              } as any,
              {
                ownerType: 'SCHOOL',
                schoolId: 2,
                schoolUuid: 'other-school-uuid',
                uploaderUserId: 10,
                platformUserId: null,
              },
            ),
          ).rejects.toThrow(BadRequestException);

          // المدرسة المسموحة (pilot-school-uuid) ← تستخدم DIRECT_R2 ومفتاح R2 يبدأ بـ pilot-school-uuid/
          const pilotRes = await schoolSvc.initSession(
            {
              kind: MediaKind.VIDEO,
              contentType: 'video/mp4',
              totalSizeBytes: 5_000_000,
              originalSha256: 'b'.repeat(64),
              uploadModePreference: 'DIRECT_R2',
            } as any,
            1,
            'pilot-school-uuid',
            { userId: 7, role: 'TEACHER' },
          );
          expect((pilotRes as Record<string, unknown>).transport).toBe(
            'DIRECT_R2_SINGLE_PUT',
          );
          expect(String(createdSessions[0]?.r2TempKey)).toMatch(
            /^pilot-school-uuid\/[a-f0-9-]+\/original\.mp4$/,
          );
        },
      );
    });

    it('يمنع وصول مدرسة B أو مستخدم آخر غير المالك (W-063) إلى جلسة DIRECT_R2 لمدرسة A', async () => {
      const cfg = new VideoMediaConfig();
      const validation = new UploadValidationHelper(cfg);

      const sessionOwnedBySchoolAUser7 = {
        id: 55,
        uuid: 'sess-55',
        mediaAssetId: 88,
        schoolId: 1,
        ownerType: 'SCHOOL',
        uploaderUserId: 7,
        kind: MediaKind.VIDEO,
        contentType: 'video/mp4',
        totalSizeBytes: 20_000_000n,
        chunkSizeBytes: 8_388_608,
        bytesReceived: 0n,
        status: MediaUploadStatus.INITIATED,
        uploadTransport: 'DIRECT_R2_MULTIPART',
        expiresAt: new Date(Date.now() + 3_600_000),
        mediaAsset: { id: 88, uuid: 'asset-88' },
      };

      const prismaMock = {
        mediaUploadSession: {
          findFirst: jest.fn(
            async ({ where }: { where: { uuid: string; schoolId: number } }) =>
              where.uuid === 'sess-55' && where.schoolId === 1
                ? sessionOwnedBySchoolAUser7
                : null,
          ),
        },
      } as unknown as PrismaService;

      const schoolSvc = new MediaUploadService(
        prismaMock,
        {} as StorageService,
        {} as MediaProcessingService,
        {} as VideoUploadService,
        validation,
        {} as MediaAccessPolicyService,
        {} as DirectUploadService,
      );

      // عزل المستأجر: مدرسة 2 لا ترى جلسة مدرسة 1 إطلاقاً
      await expect(schoolSvc.probeSession('sess-55', 2, 7)).rejects.toThrow(
        NotFoundException,
      );
      await expect(
        schoolSvc.requestUploadParts('sess-55', 2, [1], 7),
      ).rejects.toThrow(NotFoundException);
      await expect(schoolSvc.completeSession('sess-55', 2, 's2', 7)).rejects.toThrow(
        NotFoundException,
      );
      await expect(schoolSvc.cancelSession('sess-55', 2, 7)).rejects.toThrow(
        NotFoundException,
      );

      // عزل المستخدم داخل المدرسة نفسها (W-063): مستخدم 99 مرفوض على جلسة مستخدم 7
      await expect(schoolSvc.probeSession('sess-55', 1, 99)).rejects.toThrow(
        ForbiddenException,
      );
      await expect(
        schoolSvc.requestUploadParts('sess-55', 1, [1], 99),
      ).rejects.toThrow(ForbiddenException);
      await expect(schoolSvc.cancelSession('sess-55', 1, 99)).rejects.toThrow(
        ForbiddenException,
      );
    });
  });

  describe('3. Dual Transport Cross-Endpoint Guards', () => {
    it('يرفض requestUploadParts على جلسة VPS_CHUNKED ويرفض uploadChunk على جلسة DIRECT_R2', async () => {
      const cfg = new VideoMediaConfig();
      const validation = new UploadValidationHelper(cfg);

      let currentTransport = 'VPS_CHUNKED';
      const prismaMock = {
        mediaUploadSession: {
          findFirst: jest.fn(async () => ({
            id: 1,
            uuid: 'sess-1',
            mediaAssetId: 2,
            schoolId: 1,
            ownerType: 'SCHOOL',
            uploaderUserId: 7,
            kind: MediaKind.VIDEO,
            contentType: 'video/mp4',
            totalSizeBytes: 20_000_000n,
            chunkSizeBytes: 1_048_576,
            bytesReceived: 0n,
            status: MediaUploadStatus.INITIATED,
            uploadTransport: currentTransport,
            expiresAt: new Date(Date.now() + 3_600_000),
            mediaAsset: { id: 2, uuid: 'asset-2' },
          })),
        },
      } as unknown as PrismaService;

      const schoolSvc = new MediaUploadService(
        prismaMock,
        {} as StorageService,
        {} as MediaProcessingService,
        {} as VideoUploadService,
        validation,
        {} as MediaAccessPolicyService,
        { requestUploadParts: jest.fn() } as unknown as DirectUploadService,
      );

      currentTransport = 'VPS_CHUNKED';
      await expect(
        schoolSvc.requestUploadParts('sess-1', 1, [1], 7),
      ).rejects.toThrow(BadRequestException);

      currentTransport = 'DIRECT_R2_SINGLE_PUT';
      await expect(
        schoolSvc.requestUploadParts('sess-1', 1, [1], 7),
      ).rejects.toThrow(BadRequestException);

      currentTransport = 'DIRECT_R2_MULTIPART';
      await expect(
        schoolSvc.uploadChunk('sess-1', 1, 'bytes 0-3/10', Buffer.from('abcd'), 7),
      ).rejects.toThrow(BadRequestException);
    });

    it('في وضع PLATFORM + Dual Transport: الطلب بدون uploadModePreference يذهب لـ VPS_CHUNKED ومع التفضيل يذهب لـ DIRECT_R2', async () => {
      await withEnv(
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
          const validation = new UploadValidationHelper(cfg);
          const initVideoSession = jest.fn(async () => ({ transport: 'VPS_CHUNKED' }));
          const initDirectSession = jest.fn(async () => ({ transport: 'DIRECT_R2_SINGLE_PUT' }));
          const accessPolicy = {
            assertPlatformUploadAllowed: jest.fn(async () => undefined),
          } as unknown as MediaAccessPolicyService;

          const platformSvc = new PlatformMediaUploadService(
            {} as PrismaService,
            {} as StorageService,
            {} as MediaProcessingService,
            {
              assertFeatureEnabled: () => cfg.assertUploadEnabled(),
              initVideoSession,
            } as unknown as VideoUploadService,
            validation,
            accessPolicy,
            cfg,
            {} as R2StorageProvider,
            {
              shouldUseDirectR2: (dto: any, ctx: any) =>
                dto.uploadModePreference === 'DIRECT_R2' &&
                cfg.isDirectUploadAllowed({
                  kind: dto.kind,
                  ownerType: ctx.ownerType,
                  schoolUuid: ctx.schoolUuid,
                }),
              initDirectSession,
            } as unknown as DirectUploadService,
          );

          await platformSvc.initSession(
            {
              kind: MediaKind.VIDEO,
              contentType: 'video/mp4',
              totalSizeBytes: 5_000_000,
            } as any,
            { platformUserId: 1, role: 'PLATFORM_ADMIN' },
          );
          await platformSvc.initSession(
            {
              kind: MediaKind.VIDEO,
              contentType: 'video/mp4',
              totalSizeBytes: 5_000_000,
              uploadModePreference: 'DIRECT_R2',
            } as any,
            { platformUserId: 1, role: 'PLATFORM_ADMIN' },
          );

          expect(initVideoSession).toHaveBeenCalledTimes(1);
          expect(initDirectSession).toHaveBeenCalledTimes(1);
        },
      );
    });

    it('VIDEO_UPLOAD_ENABLED=false يعيد 503 لكل من VPS_CHUNKED و DIRECT_R2', async () => {
      await withEnv(
        {
          VIDEO_UPLOAD_ENABLED: 'false',
          MEDIA_DIRECT_UPLOAD_KINDS: 'VIDEO',
          MEDIA_DIRECT_UPLOAD_OWNERS: 'PLATFORM,SCHOOL',
        },
        async () => {
          const cfg = new VideoMediaConfig();
          const validation = new UploadValidationHelper(cfg);
          const directUpload = new DirectUploadService(
            {} as PrismaService,
            cfg,
            {} as R2StorageProvider,
            {} as StorageService,
            validation,
          );
          await expect(
            directUpload.initDirectSession(
              {
                kind: MediaKind.VIDEO,
                contentType: 'video/mp4',
                totalSizeBytes: 1_000_000,
                originalSha256: 'a'.repeat(64),
              } as any,
              {
                ownerType: 'PLATFORM',
                schoolId: null,
                schoolUuid: null,
                uploaderUserId: null,
                platformUserId: 1,
              },
            ),
          ).rejects.toThrow(ServiceUnavailableException);
        },
      );
    });
  });

  describe('4. Real DisplayMatrix Rotation MP4 Verification', () => {
    it('يفحص ملف MP4 حقيقي بـ DisplayMatrix rotation=90 عبر faststart و ffprobe ويوجّهه إلزامياً إلى TRANSCODE', async () => {
      const stat = await fsp.stat(DISPLAYMATRIX_FIXTURE_PATH);
      expect(stat.size).toBeGreaterThan(10_000);

      // 1. فحص صندوق ISO BMFF على البايتات الحقيقية المولّدة من ffmpeg 6.1.1
      const hasFaststart = await inspectMp4Faststart(DISPLAYMATRIX_FIXTURE_PATH);
      expect(hasFaststart).toBe(true);

      // 2. التحقق من FfprobeService على مخرج ffprobe 6.1.1 الحقيقي لملف Display Matrix
      const cfg = new VideoMediaConfig();
      const ffprobe = new FfprobeService(cfg);
      jest
        .spyOn(
          ffprobe as unknown as { execFfprobe: (p: string) => Promise<string> },
          'execFfprobe',
        )
        .mockResolvedValueOnce(CAPTURED_REAL_FFPROBE_OUTPUT);

      const probe = await ffprobe.probe(DISPLAYMATRIX_FIXTURE_PATH);
      expect(probe.valid).toBe(true);
      expect(probe.info).not.toBeNull();
      // الأبعاد الفعالة مقلوبة (180x320 بدلاً من 320x180) والدوران مسجل (90)
      expect(probe.info!.rotation).toBe(90);
      expect(probe.info!.width).toBe(180);
      expect(probe.info!.height).toBe(320);
      expect(probe.info!.hasFaststart).toBe(true);

      // 3. بالرغم من H.264 + AAC + yuv420p + faststart + سلم أحادي + معدل بت منخفض،
      //    وجود DisplayMatrix rotation=90 يمنع USE_AS_IS/REMUX ويجبر TRANSCODE.
      const plan = decideSmartVideoPlan(probe.info!, stat.size);
      expect(plan.route).toBe('TRANSCODE');
      expect(plan.reason).toContain('ROTATION_NON_ZERO');
    });
  });
});

