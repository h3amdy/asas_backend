// src/shared/media/m2-b5-and-backfill.spec.ts
// ═══════════════════════════════════════════════════════════════
// 🛡️ M2 Unit Tests — B5 Backup Lock, PgDumpEngine, DeleteObjects & Classified Backfill
// ═══════════════════════════════════════════════════════════════
import { MediaKind, ProcessingStatus } from '@prisma/client';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PgDumpEngine } from '../../owner/backup/engines/pg-dump.engine';
import {
  B5BackupProtectionService,
  DeletionLeaseLostError,
} from './b5-backup-protection.service';
import { BackupOrchestratorService } from '../../owner/backup/services/backup-orchestrator.service';
import { MediaCleanupService } from '../../school/media/media-cleanup.service';
import { MediaBackfillService } from './media-backfill.service';
import { MediaR2MigrationService } from './media-r2-migration.service';
import {
  extractAdoptedStorageKeys,
  MediaJobQueueService,
} from './queue/media-job-queue.service';
import { VideoMediaConfig } from './video-media.config';
import { DeleteObjectsProcessor } from './worker/delete-objects.processor';

describe('M2 B5 Backup Protection, PgDumpEngine, Cleanup-Local & Classified Backfill', () => {
  describe('1. PgDumpEngine & extractAdoptedStorageKeys (Flat + Nested + original_storage_key)', () => {
    it('يستخرج original_storage_key والنسخ المسطحة والمتداخلة من نسخة pg_dump SQL', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm2-pgdump-'));
      try {
        const dumpPath = path.join(tmpDir, 'db.sql');
        const flatVariants = JSON.stringify({
          original: { storage_key: 'school/1/img/original.webp', status: 'VERIFIED' },
          medium: { storage_key: 'school/1/img/medium.webp', status: 'VERIFIED' },
        });
        const videoVariants = JSON.stringify({
          source: { storage_key: 'video-sources/ready/a1/orig.mp4' },
          thumb: { storage_key: 'school/1/vid/thumb.webp', status: 'VERIFIED' },
          variants: {
            '360p': { storage_key: 'school/1/vid/360p.mp4', status: 'VERIFIED' },
            '480p': { storage_key: 'school/1/vid/480p.mp4', status: 'VERIFIED' },
          },
        });

        const sql = [
          'COPY public.media_assets (id, uuid, storage_key, original_storage_key, variants_json, storage_provider) FROM stdin;',
          `1\tuuid-1\tschool/1/img/original.webp\tschool/1/img/raw.jpg\t${flatVariants}\tR2`,
          `2\tuuid-2\tschool/1/vid/360p.mp4\tvideo-sources/ready/a1/raw-orig.mp4\t${videoVariants}\tR2`,
          '\\.',
        ].join('\n');
        fs.writeFileSync(dumpPath, sql, 'utf-8');

        const engine = new PgDumpEngine();
        const extracted = await (engine as any).extractMediaKeysFromDump(dumpPath);
        const extractedStorageKeys = extracted.r2Keys.map(
          (k: { storageKey: string }) => k.storageKey,
        );

        expect(extractedStorageKeys).toContain('school/1/img/original.webp');
        expect(extractedStorageKeys).toContain('school/1/img/raw.jpg');
        expect(extractedStorageKeys).toContain('school/1/img/medium.webp');
        expect(extractedStorageKeys).toContain('school/1/vid/360p.mp4');
        expect(extractedStorageKeys).toContain('school/1/vid/480p.mp4');
        expect(extractedStorageKeys).toContain('school/1/vid/thumb.webp');
        expect(extractedStorageKeys).toContain('video-sources/ready/a1/orig.mp4');
        expect(extractedStorageKeys).toContain(
          'video-sources/ready/a1/raw-orig.mp4',
        );

        const adopted = extractAdoptedStorageKeys(
          videoVariants,
          'video-sources/ready/a1/raw-orig.mp4',
        );
        expect(Array.from(adopted)).toEqual(
          expect.arrayContaining([
            'video-sources/ready/a1/raw-orig.mp4',
            'video-sources/ready/a1/orig.mp4',
            'school/1/vid/thumb.webp',
            'school/1/vid/360p.mp4',
            'school/1/vid/480p.mp4',
          ]),
        );
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('2. B5BackupProtectionService & DeleteObjectsProcessor Deferral', () => {
    it('يحمي المفاتيح في النسخ السارية والمثبتة ويفشل بأمان Fail-Closed عند تعذر قراءة manifest', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm2-b5-'));
      try {
        const now = new Date('2026-11-24T12:00:00.000Z');
        const activeArchive = path.join(tmpDir, 'active.tar.gz');
        const pinnedArchive = path.join(tmpDir, 'pinned.tar.gz');
        const oldArchive = path.join(tmpDir, 'expired.tar.gz');
        const missingManifestArchive = path.join(tmpDir, 'broken.tar.gz');

        fs.writeFileSync(
          `${activeArchive}.r2_manifest.json`,
          JSON.stringify({ keys: [{ storageKey: 'k/active-orig.pdf' }] }),
        );
        fs.writeFileSync(
          `${pinnedArchive}.r2_manifest.json`,
          JSON.stringify({ keys: [{ storageKey: 'k/pinned-orig.mp3' }] }),
        );
        fs.writeFileSync(
          `${oldArchive}.r2_manifest.json`,
          JSON.stringify({ keys: [{ storageKey: 'k/expired-orig.jpg' }] }),
        );

        const prismaMock: any = {
          backupInstance: {
            findMany: jest.fn(),
          },
        };
        const service = new B5BackupProtectionService(prismaMock);

        prismaMock.backupInstance.findMany.mockResolvedValue([
          {
            backupName: 'bk-active',
            storagePath: activeArchive,
            isPinned: false,
            createdAt: new Date(now.getTime() - 10 * 86400_000),
            plan: { maxAgeDays: 90 },
            missingMedia: { r2MediaKeysCount: 1 },
          },
          {
            backupName: 'bk-pinned',
            storagePath: pinnedArchive,
            isPinned: true,
            createdAt: new Date(now.getTime() - 200 * 86400_000),
            plan: { maxAgeDays: 90 },
            missingMedia: { r2MediaKeysCount: 1 },
          },
          {
            backupName: 'bk-expired',
            storagePath: oldArchive,
            isPinned: false,
            createdAt: new Date(now.getTime() - 120 * 86400_000),
            plan: { maxAgeDays: 90 },
            missingMedia: { r2MediaKeysCount: 1 },
          },
        ]);

        const activeRes = await service.isAnyKeyProtectedByBackup(
          ['k/active-orig.pdf'],
          now,
        );
        expect(activeRes.protected).toBe(true);
        expect(activeRes.reason).toBe('KEY_IN_ACTIVE_OR_PINNED_BACKUP');

        const pinnedRes = await service.isAnyKeyProtectedByBackup(
          ['k/pinned-orig.mp3'],
          now,
        );
        expect(pinnedRes.protected).toBe(true);

        const expiredRes = await service.isAnyKeyProtectedByBackup(
          ['k/expired-orig.jpg'],
          now,
        );
        expect(expiredRes.protected).toBe(false);

        // Fail-closed: نسخة سارية ذات مفاتيح R2 لكن ملف .r2_manifest.json غير قابل للقراءة
        prismaMock.backupInstance.findMany.mockResolvedValue([
          {
            backupName: 'bk-broken',
            storagePath: missingManifestArchive,
            isPinned: false,
            createdAt: new Date(now.getTime() - 5 * 86400_000),
            plan: { maxAgeDays: 90 },
            missingMedia: { r2MediaKeysCount: 4 },
          },
        ]);
        const brokenRes = await service.isAnyKeyProtectedByBackup(
          ['k/anything.mp4'],
          now,
        );
        expect(brokenRes.protected).toBe(true);
        expect(brokenRes.reason).toBe('BACKUP_MANIFEST_UNREADABLE');
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('يمنع الحذف أثناء تشغيل BackupJob (RUNNING) ويتحرر تلقائياً عند فشل المهمة (FAILED)', async () => {
      const prismaMock: any = {
        backupJob: {
          findFirst: jest.fn(),
        },
        backupInstance: {
          findMany: jest.fn().mockResolvedValue([]),
        },
      };
      const service = new B5BackupProtectionService(prismaMock);

      // 1) أثناء تشغيل BackupJob (RUNNING) ← محمي
      prismaMock.backupJob.findFirst.mockResolvedValueOnce({
        id: 10,
        uuid: 'bk-job-run-1',
        status: 'RUNNING',
      });
      const duringRun = await service.isAnyKeyProtectedByBackup([
        'school/1/img/orig.jpg',
      ]);
      expect(duringRun.protected).toBe(true);
      expect(duringRun.reason).toBe('ACTIVE_BACKUP_JOB_IN_PROGRESS');
      expect(duringRun.backupNames).toEqual(['backup-job:bk-job-run-1']);

      // 2) بعد انتقال BackupJob إلى FAILED (لم يعد PENDING/RUNNING، ولا توجد BackupInstance حامية) ← يتحرر تلقائياً
      prismaMock.backupJob.findFirst.mockResolvedValueOnce(null);
      const afterFail = await service.isAnyKeyProtectedByBackup([
        'school/1/img/orig.jpg',
      ]);
      expect(afterFail.protected).toBe(false);
    });

    it('يؤجل DeleteObjectsProcessor حذف مفاتيح R2 المحمية بقفل B5 دون زيادة attempt_count', async () => {
      const assetRecord = {
        id: 7,
        uuid: 'a7',
        isDeleted: true,
        storageProvider: 'R2',
        storageKey: 'school/1/img/medium.webp',
        originalStorageKey: 'school/1/img/raw.png',
        variantsJson: JSON.stringify({
          medium: { storage_key: 'school/1/img/medium.webp' },
        }),
      };
      const prismaMock: any = {
        mediaAsset: {
          findUnique: jest.fn().mockResolvedValue(assetRecord),
          findUniqueOrThrow: jest.fn().mockResolvedValue(assetRecord),
        },
        mediaProcessingJob: {
          findMany: jest.fn().mockResolvedValue([]),
          update: jest.fn(),
        },
      };
      const jobRow = {
        id: 99,
        uuid: 'j99',
        media_asset_id: 7,
        job_type: 'DELETE_OBJECTS',
        status: 'PROCESSING',
        fencing_token: BigInt(1),
        attempt_count: 0,
        max_attempts: 5,
        payload_json: JSON.stringify({
          assetId: 7,
          assetUuid: 'a7',
          provider: 'R2',
          keysToDelete: ['school/1/img/medium.webp'],
        }),
      };
      const queueMock: any = {
        runFencedMutation: jest.fn(async (_ctx: any, cb: any) =>
          cb(prismaMock, jobRow),
        ),
        failOrRetryJob: jest.fn().mockResolvedValue(undefined),
      };
      const storageMock: any = {
        deleteObject: jest.fn(),
        headObject: jest.fn(),
      };
      const b5Mock: any = {
        isAnyKeyProtectedByBackup: jest.fn().mockResolvedValue({
          protected: true,
          matchedKeys: ['school/1/img/raw.png'],
          reason: 'KEY_IN_ACTIVE_OR_PINNED_BACKUP',
          backupNames: ['daily-1'],
        }),
      };

      const processor = new DeleteObjectsProcessor(
        prismaMock,
        new VideoMediaConfig(),
        { deleteVideoStagingDir: jest.fn().mockResolvedValue(undefined) } as any,
        { get: () => storageMock } as any,
        queueMock as MediaJobQueueService,
        {
          lockMediaAssetsForUpdate: jest
            .fn()
            .mockResolvedValue([{ id: 7, isDeleted: true, storageProvider: 'R2' }]),
          countAllActiveReferences: jest.fn().mockResolvedValue(0),
          countNonTerminalJobs: jest.fn().mockResolvedValue(0),
        } as any,
        b5Mock,
      );

      await processor.processClaimedJob(
        {
          id: 99,
          uuid: 'j99',
          media_asset_id: 7,
          job_type: 'DELETE_OBJECTS',
          status: 'PROCESSING',
          fencing_token: BigInt(1),
          payload_json: JSON.stringify({
            assetId: 7,
            assetUuid: 'a7',
            provider: 'R2',
            keysToDelete: ['school/1/img/medium.webp'],
          }),
        } as any,
        { jobId: 99, workerId: 'w1', fencingToken: BigInt(1) },
      );

      expect(storageMock.deleteObject).not.toHaveBeenCalled();
      expect(prismaMock.mediaProcessingJob.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 99 },
          data: expect.objectContaining({
            status: 'RETRYING',
            lastError: expect.stringContaining('DELETE_DEFERRED_B5_BACKUP_LOCK'),
          }),
        }),
      );
    });
  });

  describe('3. حظر Size-Only في cleanup-local بدون SHA-256 (M2)', () => {
    it('يرفض حذف الملف المحلي متى غابت بصمة sha256 المسجلة', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm2-cleanup-local-'));
      try {
        const key = 'school/1/doc/test.jpg';
        const fullPath = path.join(tmpDir, key);
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.writeFileSync(fullPath, Buffer.from('hello-bytes'));

        const oldDate = new Date(Date.now() - 30 * 86400_000);
        const prismaMock: any = {
          mediaAsset: {
            findMany: jest.fn().mockResolvedValue([
              {
                id: 1,
                uuid: 'asset-no-sha',
                kind: MediaKind.IMAGE,
                ownerType: 'SCHOOL',
                storageKey: key,
                sizeBytes: BigInt(11),
                sha256: null, // غياب البصمة
                variantsJson: JSON.stringify({
                  original: {
                    storage_key: key,
                    status: 'VERIFIED',
                    size_bytes: 11,
                  },
                }),
                updatedAt: oldDate,
              },
            ]),
          },
          backupInstance: { findFirst: jest.fn().mockResolvedValue({ id: 1 }) },
        };
        const r2Mock: any = {
          headObject: jest.fn().mockResolvedValue({
            kind: 'FOUND',
            info: {
              sizeBytes: 11,
              etag: '"e"',
            },
          }),
        };
        const storageMock: any = {
          resolvePath: (k: string) => path.join(tmpDir, k),
          fileExists: jest.fn(async (k: string) =>
            fs.existsSync(path.join(tmpDir, k)),
          ),
          getFileSize: jest.fn(async (k: string) =>
            fs.statSync(path.join(tmpDir, k)).size,
          ),
        };

        const svc = new MediaR2MigrationService(prismaMock, storageMock, r2Mock);
        const report = await svc.cleanupMigratedLocalFiles({
          dryRun: false,
          minAgeDays: 7,
          skipBackupCheck: true,
        });

        expect(fs.existsSync(fullPath)).toBe(true);
        expect(report.deletedFilesCount).toBe(0);
        expect(report.skippedSha256Mismatch).toBe(1);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('4. MediaBackfillService (§7.1 مصفوفة التصنيف + Zero-Diff عند إعادة التشغيل)', () => {
    it('يصنّف جميع الأنواع بدقة ولا ينسخ 360p/original.webp ولا يمنح الفيديو ORIGINAL_STORED دون SHA-256 فعلي', async () => {
      const videoSourceBytes = Buffer.from('raw-mp4-source-bytes');
      const videoSourceSha = createHash('sha256')
        .update(videoSourceBytes)
        .digest('hex');

      const assets = [
        // 1) IMAGE محوّل إلى original.webp ← LEGACY_PROCESSED_ONLY, originalStorageKey=null
        {
          id: 1,
          uuid: 'img-webp',
          kind: MediaKind.IMAGE,
          ownerType: 'SCHOOL',
          storageProvider: 'R2',
          storageKey: 'school/1/img/original.webp',
          contentType: 'image/webp',
          sizeBytes: BigInt(5000),
          sha256: '1'.repeat(64),
          variantsJson: JSON.stringify({
            original: {
              status: 'VERIFIED',
              storage_key: 'school/1/img/original.webp',
              size_bytes: 5000,
              sha256: '1'.repeat(64),
              content_type: 'image/webp',
            },
          }),
          processingStatus: ProcessingStatus.DONE,
          isDeleted: false,
          rowVersion: 0,
          originalStorageKey: null,
          originalSha256: null,
          originalSizeBytes: null,
          originalContentType: null,
          originalStatus: 'UPLOADING',
          isOriginalPlayable: false,
          variantsStatus: 'NONE',
        },
        // 2) IMAGE خام غير WebP موثّق ← ORIGINAL_STORED, isOriginalPlayable=true
        {
          id: 2,
          uuid: 'img-raw-jpg',
          kind: MediaKind.IMAGE,
          ownerType: 'SCHOOL',
          storageProvider: 'R2',
          storageKey: 'school/1/img/raw.jpg',
          contentType: 'image/jpeg',
          sizeBytes: BigInt(4000),
          sha256: '2'.repeat(64),
          variantsJson: JSON.stringify({
            original: {
              status: 'VERIFIED',
              storage_key: 'school/1/img/raw.jpg',
              size_bytes: 4000,
              sha256: '2'.repeat(64),
              content_type: 'image/jpeg',
            },
          }),
          processingStatus: ProcessingStatus.DONE,
          isDeleted: false,
          rowVersion: 0,
          originalStorageKey: null,
          originalSha256: null,
          originalSizeBytes: null,
          originalContentType: null,
          originalStatus: 'UPLOADING',
          isOriginalPlayable: false,
          variantsStatus: 'NONE',
        },
        // 3) AUDIO متوافق mp3 ← ORIGINAL_STORED, isOriginalPlayable=true
        {
          id: 3,
          uuid: 'aud-mp3',
          kind: MediaKind.AUDIO,
          ownerType: 'SCHOOL',
          storageProvider: 'R2',
          storageKey: 'school/1/aud/orig.mp3',
          contentType: 'audio/mpeg',
          sizeBytes: BigInt(8000),
          sha256: '3'.repeat(64),
          variantsJson: JSON.stringify({
            original: {
              status: 'VERIFIED',
              storage_key: 'school/1/aud/orig.mp3',
              size_bytes: 8000,
              sha256: '3'.repeat(64),
              content_type: 'audio/mpeg',
            },
          }),
          processingStatus: ProcessingStatus.DONE,
          isDeleted: false,
          rowVersion: 0,
          originalStorageKey: null,
          originalSha256: null,
          originalSizeBytes: null,
          originalContentType: null,
          originalStatus: 'UPLOADING',
          isOriginalPlayable: false,
          variantsStatus: 'NONE',
        },
        // 4) AUDIO غير متوافق ogg ← ORIGINAL_STORED, isOriginalPlayable=false
        {
          id: 4,
          uuid: 'aud-ogg',
          kind: MediaKind.AUDIO,
          ownerType: 'SCHOOL',
          storageProvider: 'R2',
          storageKey: 'school/1/aud/orig.ogg',
          contentType: 'audio/ogg',
          sizeBytes: BigInt(8000),
          sha256: '4'.repeat(64),
          variantsJson: JSON.stringify({
            original: {
              status: 'VERIFIED',
              storage_key: 'school/1/aud/orig.ogg',
              size_bytes: 8000,
              sha256: '4'.repeat(64),
              content_type: 'audio/ogg',
            },
          }),
          processingStatus: ProcessingStatus.DONE,
          isDeleted: false,
          rowVersion: 0,
          originalStorageKey: null,
          originalSha256: null,
          originalSizeBytes: null,
          originalContentType: null,
          originalStatus: 'UPLOADING',
          isOriginalPlayable: false,
          variantsStatus: 'NONE',
        },
        // 5) DOCUMENT PLATFORM PDF ← ORIGINAL_STORED, NOT_REQUIRED, playable=true
        {
          id: 5,
          uuid: 'doc-pdf',
          kind: MediaKind.DOCUMENT,
          ownerType: 'PLATFORM',
          storageProvider: 'R2',
          storageKey: 'platform/doc/book.pdf',
          contentType: 'application/pdf',
          sizeBytes: BigInt(12000),
          sha256: '5'.repeat(64),
          variantsJson: JSON.stringify({
            original: {
              status: 'VERIFIED',
              storage_key: 'platform/doc/book.pdf',
              size_bytes: 12000,
              sha256: '5'.repeat(64),
              content_type: 'application/pdf',
            },
          }),
          processingStatus: ProcessingStatus.DONE,
          isDeleted: false,
          rowVersion: 0,
          originalStorageKey: null,
          originalSha256: null,
          originalSizeBytes: null,
          originalContentType: null,
          originalStatus: 'UPLOADING',
          isOriginalPlayable: false,
          variantsStatus: 'NONE',
        },
        // 6) VIDEO بمصدر صالح في R2 (بدون verify-video-sha256 → LEGACY_UNVERIFIED، ومعه → ORIGINAL_STORED مع playable=false)
        {
          id: 6,
          uuid: 'vid-with-src',
          kind: MediaKind.VIDEO,
          ownerType: 'SCHOOL',
          storageProvider: 'R2',
          storageKey: 'school/1/vid/360p.mp4', // لا يجوز نسخه!
          contentType: 'video/mp4',
          sizeBytes: BigInt(90000),
          sha256: '6'.repeat(64),
          variantsJson: JSON.stringify({
            source: {
              storage_key: 'video-sources/ready/vid6/orig.mp4',
              sha256: videoSourceSha,
              size_bytes: videoSourceBytes.length,
              content_type: 'video/mp4',
            },
            variants: {
              '360p': { storage_key: 'school/1/vid/360p.mp4', status: 'VERIFIED' },
            },
          }),
          processingStatus: ProcessingStatus.DONE,
          isDeleted: false,
          rowVersion: 0,
          originalStorageKey: null,
          originalSha256: null,
          originalSizeBytes: null,
          originalContentType: null,
          originalStatus: 'UPLOADING',
          isOriginalPlayable: false,
          variantsStatus: 'NONE',
        },
        // 7) VIDEO المصدر غير موجود في R2 ← LEGACY_PROCESSED_ONLY
        {
          id: 7,
          uuid: 'vid-no-src',
          kind: MediaKind.VIDEO,
          ownerType: 'SCHOOL',
          storageProvider: 'R2',
          storageKey: 'school/1/vid7/360p.mp4',
          contentType: 'video/mp4',
          sizeBytes: BigInt(90000),
          sha256: null,
          variantsJson: JSON.stringify({
            source: { storage_key: 'video-sources/ready/vid7/missing.mp4' },
            variants: {
              '360p': { storage_key: 'school/1/vid7/360p.mp4', status: 'VERIFIED' },
            },
          }),
          processingStatus: ProcessingStatus.DONE,
          isDeleted: false,
          rowVersion: 0,
          originalStorageKey: null,
          originalSha256: null,
          originalSizeBytes: null,
          originalContentType: null,
          originalStatus: 'UPLOADING',
          isOriginalPlayable: false,
          variantsStatus: 'NONE',
        },
        // 8) أصل على LOCAL ← LEGACY_UNVERIFIED
        {
          id: 8,
          uuid: 'local-img',
          kind: MediaKind.IMAGE,
          ownerType: 'SCHOOL',
          storageProvider: 'LOCAL',
          storageKey: 'school/1/img8/original.webp',
          contentType: 'image/webp',
          sizeBytes: BigInt(1000),
          sha256: '8'.repeat(64),
          variantsJson: '{}',
          processingStatus: ProcessingStatus.DONE,
          isDeleted: false,
          rowVersion: 0,
          originalStorageKey: null,
          originalSha256: null,
          originalSizeBytes: null,
          originalContentType: null,
          originalStatus: 'UPLOADING',
          isOriginalPlayable: false,
          variantsStatus: 'NONE',
        },
      ];

      const prismaMock: any = {
        mediaAsset: {
          findMany: jest.fn(async ({ where }: any) => {
            const gt = where?.id?.gt ?? 0;
            return assets.filter((a) => a.id > gt);
          }),
          updateMany: jest.fn(async ({ where, data }: any) => {
            const row = assets.find(
              (a) => a.id === where.id && a.rowVersion === where.rowVersion,
            );
            if (!row) return { count: 0 };
            Object.assign(row, {
              originalStatus: data.originalStatus,
              originalStorageKey: data.originalStorageKey,
              originalSha256: data.originalSha256,
              originalSizeBytes: data.originalSizeBytes,
              originalContentType: data.originalContentType,
              isOriginalPlayable: data.isOriginalPlayable,
              variantsStatus: data.variantsStatus,
              rowVersion: row.rowVersion + 1,
            });
            return { count: 1 };
          }),
        },
      };
      const r2Mock: any = {
        headObjectDetailed: jest.fn(async (key: string) => {
          if (key === 'video-sources/ready/vid6/orig.mp4') {
            return {
              kind: 'FOUND',
              info: {
                key,
                sizeBytes: videoSourceBytes.length,
                etag: '"v6"',
                contentType: 'video/mp4',
                checksumSha256Base64: null,
              },
            };
          }
          return { kind: 'NOT_FOUND' };
        }),
        streamComputeSha256: jest.fn(async () => ({
          sha256Hex: videoSourceSha,
          bytes: videoSourceBytes.length,
        })),
      };

      const svc = new MediaBackfillService(prismaMock, r2Mock);

      // أ) Dry-run بدون verifyVideoSha256: لا تعديل DB والفيديو ذو المصدر يُصنف LEGACY_UNVERIFIED
      const dryReport = await svc.runBackfill({
        dryRun: true,
        verifyVideoSha256: false,
      });
      expect(dryReport.scannedCount).toBe(8);
      expect(dryReport.wouldUpdateCount).toBe(8);
      expect(dryReport.updatedCount).toBe(0);
      expect(r2Mock.streamComputeSha256).not.toHaveBeenCalled();

      // ب) تنفيذ فعلي مع --verify-video-sha256
      const execReport = await svc.runBackfill({
        dryRun: false,
        verifyVideoSha256: true,
      });
      expect(execReport.updatedCount).toBe(8);
      expect(execReport.videoSha256VerifiedCount).toBe(1);
      expect(execReport.videoSourceHeadNotFoundCount).toBe(1);

      expect(assets[0].originalStatus).toBe('LEGACY_PROCESSED_ONLY');
      expect(assets[0].originalStorageKey).toBeNull();
      expect(assets[1].originalStatus).toBe('ORIGINAL_STORED');
      expect(assets[1].isOriginalPlayable).toBe(true);
      expect(assets[2].originalStatus).toBe('ORIGINAL_STORED');
      expect(assets[2].isOriginalPlayable).toBe(true);
      expect(assets[3].originalStatus).toBe('ORIGINAL_STORED');
      expect(assets[3].isOriginalPlayable).toBe(false);
      expect(assets[4].originalStatus).toBe('ORIGINAL_STORED');
      expect(assets[4].variantsStatus).toBe('NOT_REQUIRED');
      expect(assets[5].originalStatus).toBe('ORIGINAL_STORED');
      expect(assets[5].originalStorageKey).toBe('video-sources/ready/vid6/orig.mp4');
      expect(assets[5].originalSha256).toBe(videoSourceSha);
      expect(assets[5].isOriginalPlayable).toBe(false);
      expect(assets[6].originalStatus).toBe('LEGACY_PROCESSED_ONLY');
      expect(assets[7].originalStatus).toBe('LEGACY_UNVERIFIED');

      // ج) إعادة تشغيل بدون verify-video-sha256 ثم معه ← صفر فروقات (Zero-Diff)!
      const rerunNoVerify = await svc.runBackfill({
        dryRun: false,
        verifyVideoSha256: false,
      });
      expect(rerunNoVerify.updatedCount).toBe(0);
      expect(rerunNoVerify.wouldUpdateCount).toBe(0);

      const rerunVerify = await svc.runBackfill({
        dryRun: false,
        verifyVideoSha256: true,
      });
      expect(rerunVerify.updatedCount).toBe(0);
      expect(rerunVerify.wouldUpdateCount).toBe(0);
    });
  });

  describe('5. B5 Two-Phase Lease Barrier Unit Coverage (RestoreJob, Pagination, All Deletion Paths & Atomic Manifest)', () => {
    it('يحمي المفاتيح أثناء RestoreJob (PENDING/RUNNING) ويتصفح أكثر من 100 نسخة لحماية المعلّقة القديمة (isPinned)', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm2-b5-page-'));
      try {
        const now = new Date('2026-11-24T12:00:00.000Z');
        const pinnedArchive = path.join(tmpDir, 'pinned-old.tar.gz');
        fs.writeFileSync(
          `${pinnedArchive}.r2_manifest.json`,
          JSON.stringify({ keys: [{ storageKey: 'pinned/very-old.pdf' }] }),
        );

        const page1 = Array.from({ length: 200 }, (_, i) => ({
          id: i + 1,
          backupName: `bk-${i + 1}`,
          storagePath: path.join(tmpDir, `none-${i + 1}.tar.gz`),
          isPinned: false,
          createdAt: new Date(now.getTime() - 200 * 86400_000),
          plan: { maxAgeDays: 90 },
          missingMedia: { r2MediaKeysCount: 0 },
        }));
        const page2 = [
          {
            id: 201,
            backupName: 'bk-pinned-201',
            storagePath: pinnedArchive,
            isPinned: true,
            createdAt: new Date(now.getTime() - 365 * 86400_000),
            plan: { maxAgeDays: 90 },
            missingMedia: { r2MediaKeysCount: 1 },
          },
        ];

        const prismaMock: any = {
          backupJob: { findFirst: jest.fn().mockResolvedValue(null) },
          restoreJob: { findFirst: jest.fn().mockResolvedValue(null) },
          backupInstance: {
            findMany: jest
              .fn()
              .mockResolvedValueOnce(page1)
              .mockResolvedValueOnce(page2),
          },
        };

        const svc = new B5BackupProtectionService(prismaMock);
        const pageRes = await svc.isAnyKeyProtectedByBackup(
          ['pinned/very-old.pdf'],
          now,
        );
        expect(pageRes.protected).toBe(true);
        expect(pageRes.reason).toBe('KEY_IN_ACTIVE_OR_PINNED_BACKUP');
        expect(pageRes.backupNames).toEqual(['bk-pinned-201']);
        expect(prismaMock.backupInstance.findMany).toHaveBeenCalledTimes(2);

        prismaMock.restoreJob.findFirst.mockResolvedValueOnce({
          id: 44,
          uuid: 'restore-pend-1',
          status: 'PENDING',
        });
        const duringRestore = await svc.isAnyKeyProtectedByBackup(
          ['any/key.jpg'],
          now,
        );
        expect(duringRestore.protected).toBe(true);
        expect(duringRestore.reason).toBe('ACTIVE_RESTORE_JOB_IN_PROGRESS');
        expect(duringRestore.backupNames).toEqual(['restore-job:restore-pend-1']);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('يدعم التوقف التعاوني (DeletionLeaseLostError) في DeleteObjectsProcessor و processOrphanCleanupQueue و cleanup-local و cleanupDeletedAssets', async () => {
      const releaseMock = jest.fn().mockResolvedValue(undefined);
      const b5LeaseLostMock: any = {
        acquireDeletionLease: jest.fn().mockResolvedValue({
          acquired: true,
          lease: {
            leaseToken: 'tok-1',
            signal: new AbortController().signal,
            isYieldRequested: true,
            isRevoked: false,
            ensureActiveOrAbort: () => {
              throw new DeletionLeaseLostError('B5_YIELD_FOR_BACKUP_OR_RESTORE');
            },
            renewNow: jest.fn().mockResolvedValue(false),
            release: releaseMock,
          },
        }),
      };

      // 1) DeleteObjectsProcessor يتوقف قبل deleteObject ويؤجل RETRYING دون زيادة attemptCount
      const procPrisma: any = {
        mediaAsset: {
          findUnique: jest.fn(),
          findUniqueOrThrow: jest.fn().mockResolvedValue({
            uuid: 'a-yield',
            variantsJson: null,
            storageKey: 'school/1/img/x.jpg',
            originalStorageKey: null,
          }),
        },
        mediaProcessingJob: {
          findMany: jest.fn().mockResolvedValue([]),
          update: jest.fn().mockResolvedValue({}),
        },
      };
      const queueMock: any = {
        runFencedMutation: jest.fn(async (_ctx: any, cb: any) =>
          cb(procPrisma, {
            id: 55,
            media_asset_id: 5,
            step_state_json: null,
          }),
        ),
        failOrRetryJob: jest.fn(),
      };
      const r2StorageMock: any = {
        deleteObject: jest.fn(),
        headObject: jest.fn(),
      };
      const processor = new DeleteObjectsProcessor(
        procPrisma,
        new VideoMediaConfig(),
        { deleteVideoStagingDir: jest.fn() } as any,
        { get: () => r2StorageMock } as any,
        queueMock,
        {
          lockMediaAssetsForUpdate: jest
            .fn()
            .mockResolvedValue([{ id: 5, isDeleted: true, storageProvider: 'R2' }]),
          countAllActiveReferences: jest.fn().mockResolvedValue(0),
          countNonTerminalJobs: jest.fn().mockResolvedValue(0),
        } as any,
        b5LeaseLostMock,
      );
      await processor.processClaimedJob(
        { id: 55, uuid: 'j55', media_asset_id: 5 } as any,
        { jobId: 55, workerId: 'w1', fencingToken: BigInt(1) },
      );
      expect(r2StorageMock.deleteObject).not.toHaveBeenCalled();
      expect(releaseMock).toHaveBeenCalledTimes(1);
      expect(procPrisma.mediaProcessingJob.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 55 },
          data: expect.objectContaining({
            status: 'RETRYING',
            lastError: expect.stringContaining('B5_YIELD_FOR_BACKUP_OR_RESTORE'),
          }),
        }),
      );

      // 2) MediaCleanupService.processOrphanCleanupQueue يتوقف عند DeletionLeaseLostError دون increment
      const cleanupPrisma: any = {
        mediaR2OrphanCleanup: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 88,
              storageKey: 'school/1/tmp/orphan.pdf',
              r2UploadId: null,
              sessionId: null,
              attemptCount: 0,
            },
          ]),
          update: jest.fn().mockResolvedValue({}),
        },
        mediaAsset: {
          findMany: jest.fn().mockResolvedValue([{ id: 12, uuid: 'u12' }]),
        },
      };
      const storageLocalMock: any = { deleteAssetDir: jest.fn() };
      const cleanup = new MediaCleanupService(
        cleanupPrisma,
        storageLocalMock,
        undefined,
        new VideoMediaConfig(),
        r2StorageMock,
        b5LeaseLostMock,
      );
      const orphanRes = await cleanup.processOrphanCleanupQueue();
      expect(orphanRes.deferredB5).toBe(1);
      expect(orphanRes.cleaned).toBe(0);
      expect(r2StorageMock.deleteObject).not.toHaveBeenCalled();

      // 3) cleanupDeletedAssets يحجز الإيجار ويحترم المنع
      const b5BlockedMock: any = {
        acquireDeletionLease: jest.fn().mockResolvedValue({
          acquired: false,
          check: {
            protected: true,
            matchedKeys: [],
            reason: 'ACTIVE_BACKUP_JOB_IN_PROGRESS',
            backupNames: ['backup-job:b1'],
          },
        }),
      };
      const cleanupBlocked = new MediaCleanupService(
        cleanupPrisma,
        storageLocalMock,
        undefined,
        new VideoMediaConfig(),
        r2StorageMock,
        b5BlockedMock,
      );
      const purgedLocal = await cleanupBlocked.cleanupDeletedAssets();
      expect(purgedLocal).toBe(0);
      expect(storageLocalMock.deleteAssetDir).not.toHaveBeenCalled();

      // 4) BackupOrchestratorService.startBackup يرفض إذا وجد BackupJob بحالة PENDING
      const backupPrismaMock: any = {
        backupPlan: { findFirst: jest.fn().mockResolvedValue({ id: 1 }) },
        $transaction: jest.fn(async (cb: any) =>
          cb({
            $executeRawUnsafe: jest.fn().mockResolvedValue(1),
            backupJob: {
              findFirst: jest.fn().mockResolvedValue({ id: 9, status: 'PENDING' }),
            },
            restoreJob: { findFirst: jest.fn().mockResolvedValue(null) },
          }),
        ),
      };
      const orch = new BackupOrchestratorService(
        backupPrismaMock,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        b5BlockedMock,
      );
      await expect(
        orch.startBackup({ triggeredBy: 'MANUAL' as any }),
      ).rejects.toThrow('BACKUP_ALREADY_RUNNING');
    });
  });
});

