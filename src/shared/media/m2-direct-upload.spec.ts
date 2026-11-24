// src/shared/media/m2-direct-upload.spec.ts
// ═══════════════════════════════════════════════════════════════
// 🧪 M2 Unit Tests — Direct R2 Upload, E1 Protocol, D1–D5, Cleanup & Security
// ═══════════════════════════════════════════════════════════════
import { ConflictException, ValidationPipe } from '@nestjs/common';
import {
  MediaAsset,
  MediaKind,
  MediaUploadStatus,
  ProcessingStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CompleteUploadSessionDto } from '../../school/media/dto/complete-upload-session.dto';
import { InitUploadSessionDto } from '../../school/media/dto/init-upload-session.dto';
import { RequestUploadPartsDto } from '../../school/media/dto/request-upload-parts.dto';
import { MediaCleanupService } from '../../school/media/media-cleanup.service';
import { B5BackupProtectionService } from './b5-backup-protection.service';
import {
  assertAllowedPhaseTransition,
  DirectUploadService,
  MIN_MULTIPART_PART_BYTES,
  POST_SEND_PHASES,
  PRE_SEND_PHASES,
} from './direct-upload.service';
import { R2StorageProvider } from './r2-storage.provider';
import { StorageService } from './storage.service';
import { UploadValidationHelper } from './upload-validation.helper';
import { buildMediaAssetStatusResponse } from './video-delivery.helper';
import {
  parseDirectUploadConfig,
  VideoMediaConfig,
} from './video-media.config';

interface DirectUploadServiceInternal {
  verifyAndAdoptCompletedObject(
    params: Record<string, unknown>,
  ): Promise<unknown>;
}

function withTempEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => T,
): T {
  const prev: Record<string, string | undefined> = {};
  for (const k of Object.keys(overrides)) {
    prev[k] = process.env[k];
    if (overrides[k] === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = overrides[k];
    }
  }
  try {
    return fn();
  } finally {
    for (const k of Object.keys(overrides)) {
      if (prev[k] === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = prev[k];
      }
    }
  }
}

describe('M2 DirectUpload — Config, DTOs, ListParts, E1 & Cleanup Guards', () => {
  describe('1. Explicit Client Opt-In & M2 Config Guards', () => {
    it('يُبقي VIDEO مستبعداً من MEDIA_DIRECT_UPLOAD_KINDS في M2 ويفشل عند REQUEST_TIMEOUT >= COMPLETE_LEASE', () => {
      const cfg = parseDirectUploadConfig({
        MEDIA_DIRECT_UPLOAD_KINDS: 'IMAGE,AUDIO,DOCUMENT,VIDEO',
        MEDIA_DIRECT_UPLOAD_OWNERS: 'PLATFORM,SCHOOL',
        MEDIA_DIRECT_UPLOAD_SCHOOL_UUIDS: 'school-uuid-1',
        MEDIA_R2_REQUEST_TIMEOUT_SEC: '60',
        MEDIA_COMPLETE_LEASE_SEC: '120',
      });
      expect(cfg.kinds).toEqual(['IMAGE', 'AUDIO', 'DOCUMENT']);
      expect(cfg.kinds).not.toContain('VIDEO');
      expect(cfg.owners).toEqual(['PLATFORM', 'SCHOOL']);
      expect(cfg.schoolUuids).toEqual(['school-uuid-1']);

      const badCfg = parseDirectUploadConfig({
        MEDIA_R2_REQUEST_TIMEOUT_SEC: '120',
        MEDIA_COMPLETE_LEASE_SEC: '120',
      });
      expect(badCfg.problems.join(' ')).toMatch(/MEDIA_R2_REQUEST_TIMEOUT_SEC/);
    });

    it('يشترط Explicit Client Opt-In (uploadModePreference === DIRECT_R2) مع علم الخادم وقائمة المدارس', () => {
      const config = withTempEnv(
        {
          MEDIA_DIRECT_UPLOAD_KINDS: 'IMAGE,AUDIO,DOCUMENT',
          MEDIA_DIRECT_UPLOAD_OWNERS: 'PLATFORM,SCHOOL',
          MEDIA_DIRECT_UPLOAD_SCHOOL_UUIDS: 'school-allowed',
          R2_ACCOUNT_ID: '0123456789abcdef0123456789abcdef',
          R2_ACCESS_KEY_ID: 'test-access-key',
          R2_SECRET_ACCESS_KEY: 'test-secret-key',
          R2_BUCKET_NAME: 'test-bucket',
        },
        () => new VideoMediaConfig(),
      );
      const service = new DirectUploadService(
        {} as unknown as PrismaService,
        config,
        {} as unknown as R2StorageProvider,
        {} as unknown as StorageService,
        new UploadValidationHelper(config),
      );

      // تطبيق قديم لا يرسل uploadModePreference ← VPS_CHUNKED
      expect(
        service.shouldUseDirectR2(
          {
            kind: MediaKind.IMAGE,
            contentType: 'image/jpeg',
            totalSizeBytes: 1024,
          },
          { ownerType: 'SCHOOL', schoolUuid: 'school-allowed' },
        ),
      ).toBe(false);

      // عميل يطلب DIRECT_R2 للـ VIDEO في M2 ← مرفوض (يبقى VPS_CHUNKED)
      expect(
        service.shouldUseDirectR2(
          {
            kind: MediaKind.VIDEO,
            contentType: 'video/mp4',
            totalSizeBytes: 10_000_000,
            uploadModePreference: 'DIRECT_R2',
          },
          { ownerType: 'SCHOOL', schoolUuid: 'school-allowed' },
        ),
      ).toBe(false);

      // مدرسه خارج القائمة البيضاء ← مرفوض
      expect(
        service.shouldUseDirectR2(
          {
            kind: MediaKind.IMAGE,
            contentType: 'image/png',
            totalSizeBytes: 1024,
            uploadModePreference: 'DIRECT_R2',
          },
          { ownerType: 'SCHOOL', schoolUuid: 'school-blocked' },
        ),
      ).toBe(false);

      // مدرسة مسموحة + Explicit Opt-In ← مسموح
      expect(
        service.shouldUseDirectR2(
          {
            kind: MediaKind.IMAGE,
            contentType: 'image/png',
            totalSizeBytes: 1024,
            uploadModePreference: 'DIRECT_R2',
          },
          { ownerType: 'SCHOOL', schoolUuid: 'school-allowed' },
        ),
      ).toBe(true);

      // DOCUMENT للمدارس ممنوع في M2 بينما مسموح للمنصة
      expect(
        service.shouldUseDirectR2(
          {
            kind: MediaKind.DOCUMENT,
            contentType: 'application/pdf',
            totalSizeBytes: 1024,
            uploadModePreference: 'DIRECT_R2',
          },
          { ownerType: 'SCHOOL', schoolUuid: 'school-allowed' },
        ),
      ).toBe(false);

      expect(
        service.shouldUseDirectR2(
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

  describe('2. توافق DTO مع ValidationPipe({ forbidNonWhitelisted: true }) (S9)', () => {
    const pipe = new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    });

    it('يقبل الطلبات القديمة والجديدة ويرفض الحقول المجهولة فقط', async () => {
      const legacyInit = (await pipe.transform(
        {
          kind: 'IMAGE',
          contentType: 'image/jpeg',
          totalSizeBytes: 2048,
        },
        { type: 'body', metatype: InitUploadSessionDto },
      )) as InitUploadSessionDto;
      expect(legacyInit.kind).toBe('IMAGE');

      const directInit = (await pipe.transform(
        {
          kind: 'AUDIO',
          contentType: 'audio/mpeg',
          totalSizeBytes: 9 * 1024 * 1024,
          uploadModePreference: 'DIRECT_R2',
          originalSha256: 'a'.repeat(64),
          clientRequestUuid: '550e8400-e29b-41d4-a716-446655440000',
        },
        { type: 'body', metatype: InitUploadSessionDto },
      )) as InitUploadSessionDto;
      expect(directInit.uploadModePreference).toBe('DIRECT_R2');

      const emptyComplete = (await pipe.transform(
        {},
        { type: 'body', metatype: CompleteUploadSessionDto },
      )) as CompleteUploadSessionDto;
      expect(emptyComplete).toEqual({});

      const multipartComplete = (await pipe.transform(
        {
          parts: [{ part_number: 1, etag: '"abc"' }],
          original_sha256: 'b'.repeat(64),
        },
        { type: 'body', metatype: CompleteUploadSessionDto },
      )) as CompleteUploadSessionDto;
      expect(multipartComplete.parts).toHaveLength(1);

      await expect(
        pipe.transform(
          { unknownField: true },
          { type: 'body', metatype: CompleteUploadSessionDto },
        ),
      ).rejects.toThrow();

      const validParts = (await pipe.transform(
        { part_numbers: [1, 2, 3] },
        { type: 'body', metatype: RequestUploadPartsDto },
      )) as RequestUploadPartsDto;
      expect(validParts.part_numbers).toEqual([1, 2, 3]);
    });
  });

  describe('3. فحوصات ListParts الستة (S7) والانتقالات الصريحة (D3)', () => {
    const config = new VideoMediaConfig();
    const service = new DirectUploadService(
      {} as unknown as PrismaService,
      config,
      {} as unknown as R2StorageProvider,
      {} as unknown as StorageService,
      new UploadValidationHelper(config),
    );
    const partSize = 8 * 1024 * 1024;
    const totalSize = partSize + 1024;

    it('يجتاز الأجزاء السليمة ويرفض التلاعبات الخمسة', () => {
      expect(
        service.validateSixListPartsRules({
          listedParts: [
            { partNumber: 1, etag: '"e1"', sizeBytes: partSize },
            { partNumber: 2, etag: '"e2"', sizeBytes: 1024 },
          ],
          clientParts: [
            { part_number: 1, etag: 'e1' },
            { part_number: 2, etag: '"e2"' },
          ],
          partSizeBytes: partSize,
          totalSizeBytes: totalSize,
        }),
      ).toBeNull();

      // فجوة في الأجزاء
      expect(
        service.validateSixListPartsRules({
          listedParts: [
            { partNumber: 1, etag: '"e1"', sizeBytes: partSize },
            { partNumber: 3, etag: '"e3"', sizeBytes: 1024 },
          ],
          partSizeBytes: partSize,
          totalSizeBytes: totalSize,
        })?.error,
      ).toBe('INVALID_PART_LIST');

      // ETag مختلف عن العميل
      expect(
        service.validateSixListPartsRules({
          listedParts: [
            { partNumber: 1, etag: '"e1"', sizeBytes: partSize },
            { partNumber: 2, etag: '"e2"', sizeBytes: 1024 },
          ],
          clientParts: [
            { part_number: 1, etag: '"WRONG"' },
            { part_number: 2, etag: '"e2"' },
          ],
          partSizeBytes: partSize,
          totalSizeBytes: totalSize,
        })?.error,
      ).toBe('PART_ETAG_MISMATCH');

      // عدد أجزاء مختلف
      expect(
        service.validateSixListPartsRules({
          listedParts: [{ partNumber: 1, etag: '"e1"', sizeBytes: partSize }],
          partSizeBytes: partSize,
          totalSizeBytes: totalSize,
        })?.error,
      ).toBe('INCOMPLETE_UPLOAD');

      // جزء غير أخير أقل من 5 MiB
      expect(
        service.validateSixListPartsRules({
          listedParts: [
            {
              partNumber: 1,
              etag: '"e1"',
              sizeBytes: MIN_MULTIPART_PART_BYTES - 1,
            },
            { partNumber: 2, etag: '"e2"', sizeBytes: 1024 },
          ],
          partSizeBytes: MIN_MULTIPART_PART_BYTES - 1,
          totalSizeBytes: MIN_MULTIPART_PART_BYTES - 1 + 1024,
        })?.error,
      ).toBe('PART_SIZE_BELOW_MINIMUM');

      // إجمالي الحجم مختلف
      expect(
        service.validateSixListPartsRules({
          listedParts: [
            { partNumber: 1, etag: '"e1"', sizeBytes: partSize },
            { partNumber: 2, etag: '"e2"', sizeBytes: 999 },
          ],
          partSizeBytes: partSize,
          totalSizeBytes: totalSize,
        })?.error,
      ).toBe('INCOMPLETE_UPLOAD');
    });

    it('يفصل PRE_SEND_PHASES عن POST_SEND_PHASES ويمنع أي انتقال عكسي (D3)', () => {
      expect(PRE_SEND_PHASES.has('PRE_VERIFY')).toBe(true);
      expect(PRE_SEND_PHASES.has('PARTS_VERIFIED')).toBe(true);
      expect(PRE_SEND_PHASES.has('COMPLETE_REQUESTED')).toBe(false);

      expect(POST_SEND_PHASES.has('COMPLETE_REQUESTED')).toBe(true);
      expect(POST_SEND_PHASES.has('COMPLETE_CONFIRMED')).toBe(true);
      expect(POST_SEND_PHASES.has('OBJECT_VERIFIED')).toBe(true);
      expect(POST_SEND_PHASES.has('PARTS_VERIFIED')).toBe(false);

      expect(() =>
        assertAllowedPhaseTransition('COMPLETE_REQUESTED', 'PRE_VERIFY'),
      ).toThrow(/Conflict Exception/);
      try {
        assertAllowedPhaseTransition('COMPLETE_CONFIRMED', 'PARTS_VERIFIED');
        fail('Expected ConflictException');
      } catch (err: unknown) {
        expect(err).toBeInstanceOf(ConflictException);
        if (err instanceof ConflictException) {
          expect((err.getResponse() as { error?: string }).error).toBe(
            'INVALID_COMPLETION_PHASE_TRANSITION',
          );
        }
      }
      expect(() =>
        assertAllowedPhaseTransition('PARTS_VERIFIED', 'COMPLETE_REQUESTED'),
      ).not.toThrow();
    });
  });

  describe('4. البروتوكول المحافظ E1 وحماية المصالحة والتنظيف + رفض HeadObject كبديل SHA-256', () => {
    it('يرفض المصالحة أثناء سريان Lease ويشترط quietPeriod + absent في R2 ولا يدرج DeleteObject عند CLOSED_NOT_IN_R2', async () => {
      const now = new Date('2026-11-24T12:00:00.000Z');
      const config = withTempEnv(
        {
          MEDIA_COMPLETE_QUIET_PERIOD_SEC: '900',
          MEDIA_COMPLETE_UNKNOWN_WINDOW_SEC: '86400',
        },
        () => new VideoMediaConfig(),
      );

      const baseSession = {
        id: 11,
        uuid: 'sess-e1-11',
        mediaAssetId: 22,
        kind: MediaKind.AUDIO,
        status: MediaUploadStatus.RECONCILIATION_REQUIRED,
        completionPhase: 'COMPLETE_REQUESTED',
        completingLeaseUntil: new Date(now.getTime() - 10_000),
        completeRequestStartedAt: new Date(now.getTime() - 25 * 3600 * 1000),
        lastCompleteAttemptAt: new Date(now.getTime() - 2000 * 1000),
        uploadTransport: 'DIRECT_R2_MULTIPART',
        r2TempKey: 'school/1/audio/orig.mp3',
        r2UploadId: 'up-11',
        totalSizeBytes: BigInt(9_000_000),
        expectedSha256: 'c'.repeat(64),
        mediaAsset: {
          id: 22,
          uuid: 'asset-22',
          originalStatus: 'UPLOADING',
        },
      };

      const prismaMock = {
        mediaUploadSession: {
          findUnique: jest.fn(),
          update: jest.fn(),
        },
        mediaAsset: { update: jest.fn() },
        mediaR2OrphanCleanup: { create: jest.fn() },
        $transaction: jest.fn((cb: (tx: unknown) => unknown): unknown =>
          cb(prismaMock),
        ),
      };
      const r2Mock = {
        headObjectDetailed: jest.fn(),
        listAllParts: jest.fn(),
        abortMultipartUpload: jest.fn(),
        deleteObject: jest.fn(),
      };
      const service = new DirectUploadService(
        prismaMock as unknown as PrismaService,
        config,
        r2Mock as unknown as R2StorageProvider,
        {} as unknown as StorageService,
        new UploadValidationHelper(config),
      );

      // 1) Lease سارٍ ← ممنوع المصالحة
      prismaMock.mediaUploadSession.findUnique.mockResolvedValueOnce({
        ...baseSession,
        status: MediaUploadStatus.COMPLETING,
        completingLeaseUntil: new Date(now.getTime() + 60_000),
      });
      await expect(
        service.reconcileSession('sess-e1-11', {
          action: 'CLOSE_NOT_IN_R2',
          operatorId: 'op-1',
          now,
        }),
      ).rejects.toMatchObject({
        response: {
          error: 'RECONCILE_FORBIDDEN_ACTIVE_LEASE',
        },
      });

      // 2) لم تنقضِ quietPeriod (900s) ← مرفوض
      prismaMock.mediaUploadSession.findUnique.mockResolvedValueOnce({
        ...baseSession,
        lastCompleteAttemptAt: new Date(now.getTime() - 300 * 1000),
      });
      r2Mock.headObjectDetailed.mockResolvedValueOnce({ kind: 'NOT_FOUND' });
      await expect(
        service.reconcileSession('sess-e1-11', {
          action: 'CLOSE_NOT_IN_R2',
          operatorId: 'op-1',
          now,
        }),
      ).rejects.toMatchObject({
        response: {
          error: 'CLOSED_NOT_IN_R2_QUIET_PERIOD_NOT_ELAPSED',
        },
      });

      // 3) ListParts = FOUND ← مرفوض (E1 البند 4)
      prismaMock.mediaUploadSession.findUnique.mockResolvedValueOnce(
        baseSession,
      );
      r2Mock.headObjectDetailed.mockResolvedValueOnce({ kind: 'NOT_FOUND' });
      r2Mock.listAllParts.mockResolvedValueOnce({
        kind: 'FOUND',
        parts: [{ partNumber: 1, etag: '"e1"', sizeBytes: 9_000_000 }],
      });
      await expect(
        service.reconcileSession('sess-e1-11', {
          action: 'CLOSE_NOT_IN_R2',
          operatorId: 'op-1',
          now,
        }),
      ).rejects.toMatchObject({
        response: {
          error: 'CLOSED_NOT_IN_R2_FORBIDDEN_LIST_PARTS_FOUND',
        },
      });

      // 4) استيفاء الشروط → CLOSED_NOT_IN_R2 مع صفر DeleteObject و صفر AbortMultipart
      prismaMock.mediaUploadSession.findUnique.mockResolvedValueOnce(
        baseSession,
      );
      r2Mock.headObjectDetailed.mockResolvedValueOnce({ kind: 'NOT_FOUND' });
      r2Mock.listAllParts.mockResolvedValueOnce({ kind: 'NO_SUCH_UPLOAD' });
      const res = await service.reconcileSession('sess-e1-11', {
        action: 'CLOSE_NOT_IN_R2',
        operatorId: 'op-1',
        now,
      });
      expect(res.decision).toBe('CLOSED_NOT_IN_R2');
      expect(prismaMock.mediaR2OrphanCleanup.create).not.toHaveBeenCalled();
      expect(r2Mock.abortMultipartUpload).not.toHaveBeenCalled();
      expect(r2Mock.deleteObject).not.toHaveBeenCalled();
    });

    it('لا يعتبر HeadObject.ChecksumSHA256 بديلاً عن البث الفعلي لـ SHA-256 قبل ORIGINAL_STORED', async () => {
      const payload = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]); // JPEG magic
      const wrongSha = 'e'.repeat(64);
      const expectedSha = 'a'.repeat(64);
      const expectedB64 = Buffer.from(expectedSha, 'hex').toString('base64');

      const config = new VideoMediaConfig();
      const prismaMock = {
        $transaction: jest.fn((cb: (tx: unknown) => unknown): unknown =>
          cb(prismaMock),
        ),
        $executeRaw: jest.fn().mockResolvedValue(1),
        mediaAsset: { update: jest.fn() },
        mediaUploadSession: { updateMany: jest.fn() },
        mediaR2OrphanCleanup: { create: jest.fn() },
      };
      const r2Mock = {
        headObjectDetailed: jest.fn().mockResolvedValue({
          kind: 'FOUND',
          info: {
            key: 'k/orig.jpg',
            sizeBytes: payload.length,
            etag: '"etag1"',
            contentType: 'image/jpeg',
            checksumSha256Base64: expectedB64, // حتى لو تطابق Header!
          },
        }),
        readObjectHeadBytes: jest.fn().mockResolvedValue(payload),
        streamComputeSha256: jest.fn().mockResolvedValue({
          sha256Hex: wrongSha,
          bytes: payload.length,
        }),
        deleteObject: jest.fn().mockResolvedValue(undefined),
        headObject: jest.fn().mockResolvedValue({ kind: 'NOT_FOUND' }),
      };

      const service = new DirectUploadService(
        prismaMock as unknown as PrismaService,
        config,
        r2Mock as unknown as R2StorageProvider,
        {} as unknown as StorageService,
        new UploadValidationHelper(config),
      );

      await expect(
        (
          service as unknown as DirectUploadServiceInternal
        ).verifyAndAdoptCompletedObject({
          snap: {
            id: 1,
            uuid: 'u1',
            assetId: 2,
            assetUuid: 'au1',
            ownerType: 'SCHOOL',
            kind: MediaKind.IMAGE,
            uploadTransport: 'DIRECT_R2_SINGLE_PUT',
            totalSizeBytes: payload.length,
            chunkSizeBytes: 8_388_608,
            r2TempKey: 'k/orig.jpg',
            r2UploadId: null,
            expectedSha256: expectedSha,
            completeAttemptCount: 0,
          },
          token: BigInt(1),
          currentPhase: 'PRE_VERIFY',
          expectedSha256: expectedSha,
          now: new Date(),
        }),
      ).rejects.toMatchObject({ response: { error: 'SHA256_MISMATCH' } });

      expect(r2Mock.streamComputeSha256).toHaveBeenCalledTimes(1);
    });

    it('يحظر MediaCleanupService الهدم على complete_request_started_at غير محسومة أو CLOSED_NOT_IN_R2 ويحترم قفل B5', async () => {
      const now = new Date('2026-11-24T12:00:00.000Z');
      const prismaMock = {
        mediaR2OrphanCleanup: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 1,
              storageKey: 'school/1/e1-protected.mp3',
              r2UploadId: 'u1',
              sessionId: 50,
              attemptCount: 0,
            },
            {
              id: 2,
              storageKey: 'school/1/b5-protected.jpg',
              r2UploadId: null,
              sessionId: null,
              attemptCount: 0,
            },
          ]),
          update: jest.fn(),
        },
        mediaUploadSession: {
          findUnique: jest.fn().mockResolvedValue({
            status: MediaUploadStatus.FAILED,
            completeRequestStartedAt: now,
            reconciliationDecision: 'CLOSED_NOT_IN_R2',
          }),
        },
      };
      const r2Mock = {
        abortMultipartUpload: jest.fn(),
        deleteObject: jest.fn(),
        headObject: jest.fn(),
      };
      const b5Mock = {
        isAnyKeyProtectedByBackup: jest.fn().mockResolvedValue({
          protected: true,
          reason: 'KEY_IN_ACTIVE_OR_PINNED_BACKUP',
          matchedKeys: ['school/1/b5-protected.jpg'],
          backupNames: ['bk-1'],
        }),
      };

      const cleanup = new MediaCleanupService(
        prismaMock as unknown as PrismaService,
        {} as unknown as StorageService,
        undefined,
        new VideoMediaConfig(),
        r2Mock as unknown as R2StorageProvider,
        b5Mock as unknown as B5BackupProtectionService,
      );

      const res = await cleanup.processOrphanCleanupQueue(now);
      expect(res).toEqual({
        processed: 2,
        cleaned: 0,
        deferredB5: 1,
        blockedE1: 1,
        retried: 0,
      });
      expect(r2Mock.abortMultipartUpload).not.toHaveBeenCalled();
      expect(r2Mock.deleteObject).not.toHaveBeenCalled();
      expect(prismaMock.mediaR2OrphanCleanup.update).toHaveBeenNthCalledWith(
        1,
        {
          where: { id: 1 },
          data: {
            status: 'HOLD_FOR_REVIEW',
            lastError: 'BLOCKED_BY_E1_UNRESOLVED_OR_CLOSED_NOT_IN_R2',
          },
        },
      );
      expect(prismaMock.mediaR2OrphanCleanup.update).toHaveBeenNthCalledWith(
        2,
        {
          where: { id: 2 },
          data: {
            status: 'RETRYING',
            nextRetryAt: new Date(now.getTime() + 24 * 60 * 60 * 1000),
            lastError: 'DEFERRED_B5_KEY_IN_ACTIVE_OR_PINNED_BACKUP',
          },
        },
      );
    });

    it('يعيد original_status = LEGACY_UNVERIFIED في /status لأصول DONE التي تحمل القيمة الافتراضية UPLOADING قبل Backfill', async () => {
      const dummyPrisma = {} as unknown as PrismaService;

      const legacyDoneWithDefault = {
        id: 101,
        uuid: 'asset-legacy-done',
        kind: MediaKind.IMAGE,
        processingStatus: ProcessingStatus.DONE,
        originalStatus: 'UPLOADING',
        isOriginalPlayable: false,
        variantsStatus: 'NONE',
        variantsJson: JSON.stringify({
          original: {
            status: 'VERIFIED',
            size_bytes: 1024,
            content_type: 'image/webp',
          },
        }),
        preferredVariant: 'original',
        durationSec: null,
      } as unknown as MediaAsset;

      const legacyStatus = await buildMediaAssetStatusResponse(
        dummyPrisma,
        legacyDoneWithDefault,
      );
      expect(legacyStatus.processing_status).toBe('DONE');
      expect(legacyStatus.original_status).toBe('LEGACY_UNVERIFIED');

      const pendingVerifyOriginal = {
        ...legacyDoneWithDefault,
        uuid: 'asset-verify-pending',
        processingStatus: ProcessingStatus.PROCESSING,
        originalStatus: 'UPLOADING',
      } as unknown as MediaAsset;
      const pendingStatus = await buildMediaAssetStatusResponse(
        dummyPrisma,
        pendingVerifyOriginal,
      );
      expect(pendingStatus.original_status).toBe('UPLOADING');

      const storedDone = {
        ...legacyDoneWithDefault,
        uuid: 'asset-stored-done',
        processingStatus: ProcessingStatus.DONE,
        originalStatus: 'ORIGINAL_STORED',
        isOriginalPlayable: true,
        variantsStatus: 'NOT_REQUIRED',
      } as unknown as MediaAsset;
      const storedStatus = await buildMediaAssetStatusResponse(
        dummyPrisma,
        storedDone,
      );
      expect(storedStatus.original_status).toBe('ORIGINAL_STORED');
    });
  });
});
