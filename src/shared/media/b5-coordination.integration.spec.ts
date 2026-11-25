// src/shared/media/b5-coordination.integration.spec.ts
// ═══════════════════════════════════════════════════════════════
// 🛡️ M2 B5 — اختبارات تزامن حقيقية على PostgreSQL للحاجز ذي المرحلتين
// ═══════════════════════════════════════════════════════════════
// - تنشئ قاعدة PostgreSQL مؤقتة معزولة (asas_b5_coord_test_*) ولا تلمس asas_dev أو الإنتاج.
// - تثبت السيناريوهات الستة المطلوبة في chat387.md:
//   1. يبدأ الحذف أولاً ثم يبدأ Backup (انتظار ثم انسحاب تعاوني ثم تفريغ).
//   2. يبدأ Backup أولاً ثم تحاول مسارات الحذف الخمسة التنفيذ (رفض ذري).
//   3. عملية حذف طويلة تتجاوز TTL + تحقق lease_token + منع Split-Brain عند انتهاء الإيجار.
//   4. محاكاة انهيار Worker أثناء الحذف وحصد الإيجار المنتهي دون Deadlock.
//   5. Restore متزامن مع الحذف (حظر، تفريغ، وتنظيف ذري بعد RESTORE_DB).
//   6. أكثر من 100 BackupInstance مع نسخة مثبتة قديمة (isPinned = true).
// ═══════════════════════════════════════════════════════════════

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { MediaKind, MediaUploadStatus, ProcessingStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { ConfigBackupEngine } from '../../owner/backup/engines/config-backup.engine';
import { MediaBackupEngine } from '../../owner/backup/engines/media-backup.engine';
import { PgDumpEngine } from '../../owner/backup/engines/pg-dump.engine';
import { DbRestoreEngine } from '../../owner/backup/engines/db-restore.engine';
import { BackupLoggerService } from '../../owner/backup/services/backup-logger.service';
import { BackupOrchestratorService } from '../../owner/backup/services/backup-orchestrator.service';
import { PreflightValidatorService } from '../../owner/backup/services/preflight-validator.service';
import { RestoreOrchestratorService } from '../../owner/backup/services/restore-orchestrator.service';
import { LocalStorageProvider } from '../../owner/backup/storage/local-storage.provider';
import { MediaCleanupService } from '../../school/media/media-cleanup.service';
import {
  B5BackupProtectionService,
  BACKUP_COORD_ADVISORY_LOCK,
  DeletionLeaseLostError,
} from './b5-backup-protection.service';
import { MediaAccessPolicyService } from './media-access-policy.service';
import { MediaLifecycleService } from './media-lifecycle.service';
import { MediaR2MigrationService } from './media-r2-migration.service';
import { ObjectStorageRegistry } from './object-storage.registry';
import { R2StorageProvider } from './r2-storage.provider';
import { MediaJobQueueService } from './queue/media-job-queue.service';
import { StorageService } from './storage.service';
import { VideoMediaConfig } from './video-media.config';
import { DeleteObjectsProcessor } from './worker/delete-objects.processor';

const execFileAsync = promisify(execFile);
const PROJECT_ROOT = path.resolve(__dirname, '../../..');

function assertSafeTestDb(dbName: string): void {
  if (!/^asas_b5_coord_test_\d+_[a-f0-9]+$/.test(dbName)) {
    throw new Error(`SAFETY: unexpected test database name "${dbName}"`);
  }
  const lower = dbName.toLowerCase();
  if (
    lower.includes('prod') ||
    lower.includes('staging') ||
    lower.includes('dev') ||
    lower === 'postgres'
  ) {
    throw new Error(`SAFETY: forbidden database name "${dbName}"`);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('M2 B5 Coordination — Real PostgreSQL Concurrency Tests', () => {
  let prisma: PrismaService;
  let b5: B5BackupProtectionService;
  let config: VideoMediaConfig;
  let tempDbName = '';
  let tempDbUrl = '';
  let dbCreated = false;
  let workDir = '';

  beforeAll(async () => {
    tempDbName = `asas_b5_coord_test_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    assertSafeTestDb(tempDbName);
    const dbUser = process.env.PGUSER || process.env.USER || 'postgres';
    tempDbUrl = `postgresql://${dbUser}@localhost:5432/${tempDbName}`;

    await execFileAsync('createdb', [
      '-h',
      'localhost',
      '-p',
      '5432',
      tempDbName,
    ]);
    dbCreated = true;

    await execFileAsync('npx', ['prisma', 'migrate', 'deploy'], {
      cwd: PROJECT_ROOT,
      env: { ...process.env, DATABASE_URL: tempDbUrl },
    });

    prisma = new PrismaService({
      datasourceUrl: tempDbUrl,
    } as unknown as ConstructorParameters<typeof PrismaService>[0]);
    await prisma.$connect();
    config = new VideoMediaConfig();
    b5 = new B5BackupProtectionService(prisma, config);
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b5-coord-pg-'));
  }, 120_000);

  afterEach(async () => {
    await prisma.$executeRawUnsafe('DELETE FROM media_backup_deletion_leases');
    await prisma.$executeRawUnsafe('DELETE FROM backup_jobs');
    await prisma.$executeRawUnsafe('DELETE FROM restore_jobs');
    await prisma.$executeRawUnsafe('DELETE FROM backup_instances');
    await prisma.$executeRawUnsafe('DELETE FROM media_r2_orphan_cleanup');
    await prisma.$executeRawUnsafe('DELETE FROM media_processing_jobs');
    await prisma.$executeRawUnsafe('DELETE FROM media_upload_sessions');
    await prisma.$executeRawUnsafe('DELETE FROM media_assets');
  });

  afterAll(async () => {
    if (workDir) {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
    try {
      await prisma?.$disconnect();
    } catch {
      // ignore
    }
    if (dbCreated) {
      try {
        await execFileAsync('psql', [
          '-h',
          'localhost',
          'postgres',
          '-c',
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${tempDbName}';`,
        ]);
        await execFileAsync('dropdb', [
          '-h',
          'localhost',
          '-p',
          '5432',
          '--if-exists',
          tempDbName,
        ]);
      } catch {
        // ignore
      }
    }
  }, 60_000);

  it('1. الحذف أولاً ثم Backup: ينتظر Backup تفريغ الإيجار وينسحب العامل تعاونياً قبل pg_dump', async () => {
    const acquireRes = await b5.acquireDeletionLease({
      keys: ['school/1/img/a.jpg'],
      operation: 'DELETE_OBJECTS',
      checkManifests: false,
      configOverride: {
        leaseTtlSec: 6,
        heartbeatIntervalSec: 0.4,
        safetyMarginSec: 1,
      },
    });
    expect(acquireRes.acquired).toBe(true);
    if (!acquireRes.acquired) return;
    const lease = acquireRes.lease;

    const trace: string[] = [];

    // محاكاة عامل حذف ينفذ عدّة مفاتيح ويفحص ensureActiveOrAbort قبل كل مفتاح
    const deleterTask = (async () => {
      trace.push('deleter:key1');
      await sleep(250);
      try {
        while (!lease.isYieldRequested) {
          lease.ensureActiveOrAbort();
          await sleep(100);
        }
        lease.ensureActiveOrAbort();
      } catch (err) {
        if (err instanceof DeletionLeaseLostError) {
          trace.push(`deleter:yielded:${err.reasonCode}`);
        } else {
          throw err;
        }
      } finally {
        await lease.release();
        trace.push('deleter:released');
      }
    })();

    // تأكد أن Backup لن ينتهي من drain بينما الإيجار ما زال بيد العامل
    await sleep(150);
    await prisma.backupJob.create({
      data: {
        triggeredBy: 'MANUAL',
        status: 'PENDING',
      },
    });
    trace.push('backup:job_pending_created');

    const drainRes = await b5.waitForActiveDeletionLeasesToDrain({
      ownerLabel: 'backup:test-1',
      pollIntervalMs: 100,
      timeoutMs: 8_000,
      maxRounds: 1,
    });
    trace.push('backup:drained_ready_for_pgdump');

    await deleterTask;

    expect(drainRes.drained).toBe(true);
    expect(trace).toContain('deleter:yielded:B5_YIELD_FOR_BACKUP_OR_RESTORE');
    expect(trace.indexOf('deleter:released')).toBeLessThan(
      trace.indexOf('backup:drained_ready_for_pgdump'),
    );
  });

  it('2. Backup أولاً ثم الحذف: رفض ذري لجميع مسارات الحذف الخمسة مع بقاء الأصول', async () => {
    await prisma.backupJob.create({
      data: {
        triggeredBy: 'SCHEDULED',
        status: 'PENDING',
      },
    });

    // أ) إنشاء بيانات لكل مسار
    const deletedR2Asset = await prisma.mediaAsset.create({
      data: {
        kind: MediaKind.IMAGE,
        contentType: 'image/jpeg',
        ownerType: 'PLATFORM',
        storageProvider: 'R2',
        storageKey: 'platform/a1/original.jpg',
        isDeleted: true,
        deletedAt: new Date(Date.now() - 40 * 86400_000),
      },
    });
    const deleteJob = await prisma.mediaProcessingJob.create({
      data: {
        mediaAssetId: deletedR2Asset.id,
        jobType: 'DELETE_OBJECTS',
        status: 'PROCESSING',
        idempotencyKey: `DELETE_OBJECTS:${deletedR2Asset.uuid}`,
        lockedBy: 'test-worker',
        leaseUntil: new Date(Date.now() + 60_000),
        fencingToken: BigInt(1),
      },
    });

    const orphanRow = await prisma.mediaR2OrphanCleanup.create({
      data: {
        storageKey: 'platform/orphan/k.pdf',
        reason: 'TEST',
        status: 'PENDING',
      },
    });

    const expiredDirectAsset = await prisma.mediaAsset.create({
      data: {
        kind: MediaKind.DOCUMENT,
        contentType: 'application/pdf',
        ownerType: 'PLATFORM',
      },
    });
    await prisma.mediaUploadSession.create({
      data: {
        mediaAssetId: expiredDirectAsset.id,
        kind: MediaKind.DOCUMENT,
        contentType: 'application/pdf',
        chunkSizeBytes: 0,
        status: MediaUploadStatus.UPLOADING,
        totalSizeBytes: BigInt(1024),
        expiresAt: new Date(Date.now() - 10_000),
        uploadTransport: 'DIRECT_R2_SINGLE_PUT',
        r2TempKey: 'platform/expired/doc.pdf',
      },
    });

    const deletedLocalAsset = await prisma.mediaAsset.create({
      data: {
        kind: MediaKind.AUDIO,
        contentType: 'audio/mpeg',
        ownerType: 'PLATFORM',
        storageProvider: 'LOCAL',
        isDeleted: true,
        deletedAt: new Date(Date.now() - 40 * 86400_000),
      },
    });

    const migratedContent = Buffer.from('local-file-content-for-b5-test');
    const migratedSha = crypto
      .createHash('sha256')
      .update(migratedContent)
      .digest('hex');
    const localRelKey = 'platform/mig-b5-test/original.pdf';
    const localAbs = path.join(workDir, localRelKey);
    fs.mkdirSync(path.dirname(localAbs), { recursive: true });
    fs.writeFileSync(localAbs, migratedContent);

    await prisma.mediaAsset.create({
      data: {
        kind: MediaKind.DOCUMENT,
        contentType: 'application/pdf',
        ownerType: 'PLATFORM',
        storageProvider: 'R2',
        processingStatus: ProcessingStatus.DONE,
        storageKey: localRelKey,
        sizeBytes: BigInt(migratedContent.length),
        updatedAt: new Date(Date.now() - 10 * 86400_000),
        variantsJson: JSON.stringify({
          original: {
            storage_key: localRelKey,
            size_bytes: migratedContent.length,
            sha256: migratedSha,
          },
        }),
      },
    });

    await prisma.backupInstance.create({
      data: {
        backupName: 'bk-success-for-mig.tar.gz',
        status: 'SUCCESS',
        fileSizeBytes: BigInt(100),
        sha256: 'a'.repeat(64),
        storagePath: path.join(workDir, 'bk-success-for-mig.tar.gz'),
      },
    });

    const r2Mock = {
      abortMultipartUpload: jest.fn(),
      deleteObject: jest.fn(),
      headObject: jest.fn().mockResolvedValue({
        kind: 'FOUND',
        info: {
          key: localRelKey,
          sizeBytes: migratedContent.length,
          etag: '"x"',
          contentType: 'application/pdf',
        },
      }),
    };
    const deleteAssetDirMock = jest.fn();
    const deleteFileMock = jest.fn();
    const storageSvc = {
      deleteVideoStagingDir: jest.fn(),
      deleteTempFile: jest.fn(),
      deleteAssetDir: deleteAssetDirMock,
      fileExists: (k: string) =>
        Promise.resolve(fs.existsSync(path.join(workDir, k))),
      getFileSize: (k: string) =>
        Promise.resolve(fs.statSync(path.join(workDir, k)).size),
      resolvePath: (k: string) => path.join(workDir, k),
      deleteFile: deleteFileMock,
    } as unknown as StorageService;

    const lifecycle = new MediaLifecycleService(
      new MediaAccessPolicyService(prisma),
    );
    const registryStub = {
      get: () => r2Mock,
    } as unknown as ObjectStorageRegistry;
    const queue = new MediaJobQueueService(prisma, config);

    // 1) DeleteObjectsProcessor
    const delProc = new DeleteObjectsProcessor(
      prisma,
      config,
      storageSvc,
      registryStub,
      queue,
      lifecycle,
      b5,
    );
    await delProc.processClaimedJob(
      {
        id: deleteJob.id,
        uuid: deleteJob.uuid,
        media_asset_id: deletedR2Asset.id,
        job_type: 'DELETE_OBJECTS',
        status: 'PROCESSING',
        idempotency_key: deleteJob.idempotencyKey,
        fencing_token: BigInt(1),
        attempt_count: 0,
        max_attempts: 5,
        next_retry_at: new Date(),
        locked_by: 'test-worker',
        lease_until: new Date(Date.now() + 60_000),
        heartbeat_at: new Date(),
        last_error: null,
        created_at: new Date(),
        updated_at: new Date(),
        finished_at: null,
        payload_json: JSON.stringify({ assetUuid: deletedR2Asset.uuid }),
        step_state_json: null,
      },
      { jobId: deleteJob.id, workerId: 'test-worker', fencingToken: BigInt(1) },
    );

    const updatedDelJob = await prisma.mediaProcessingJob.findUniqueOrThrow({
      where: { id: deleteJob.id },
    });
    expect(updatedDelJob.status).toBe('RETRYING');
    expect(updatedDelJob.lastError).toContain('ACTIVE_BACKUP_JOB_IN_PROGRESS');

    // 2) processOrphanCleanupQueue + 3) cleanupExpiredDirectSessionR2 + 4) cleanupDeletedAssets
    const cleanupSvc = new MediaCleanupService(
      prisma,
      storageSvc,
      lifecycle,
      config,
      r2Mock as unknown as R2StorageProvider,
      b5,
    );
    const orphanRes = await cleanupSvc.processOrphanCleanupQueue();
    expect(orphanRes.deferredB5).toBe(1);
    expect(orphanRes.cleaned).toBe(0);

    const updatedOrphan = await prisma.mediaR2OrphanCleanup.findUniqueOrThrow({
      where: { id: orphanRow.id },
    });
    expect(updatedOrphan.lastError).toContain('ACTIVE_BACKUP_JOB_IN_PROGRESS');

    const expiredCount = await cleanupSvc.cleanupExpiredSessions();
    expect(expiredCount).toBe(1);
    const queuedExpired = await prisma.mediaR2OrphanCleanup.findFirst({
      where: { storageKey: 'platform/expired/doc.pdf' },
    });
    expect(queuedExpired).not.toBeNull();
    expect(queuedExpired?.status).toBe('PENDING');

    const localPurged = await cleanupSvc.cleanupDeletedAssets();
    expect(localPurged).toBe(0);
    expect(deleteAssetDirMock).not.toHaveBeenCalled();
    expect(
      await prisma.mediaAsset.findUnique({
        where: { id: deletedLocalAsset.id },
      }),
    ).not.toBeNull();

    // 5) cleanupMigratedLocalFiles (cleanup-local)
    const migrationSvc = new MediaR2MigrationService(
      prisma,
      storageSvc,
      r2Mock as unknown as R2StorageProvider,
      b5,
    );
    const migRes = await migrationSvc.cleanupMigratedLocalFiles({
      dryRun: false,
      minAgeDays: 7,
    });
    expect(migRes.cleanedAssets).toBe(0);
    expect(migRes.skippedActiveBackupOrRestore).toBe(1);
    expect(fs.existsSync(localAbs)).toBe(true);

    expect(r2Mock.deleteObject).not.toHaveBeenCalled();
    expect(r2Mock.abortMultipartUpload).not.toHaveBeenCalled();
    expect(deleteFileMock).not.toHaveBeenCalled();
  });

  it('3. حذف طويل يتجاوز TTL + ملكية lease_token + إحباط Split-Brain عند انتهاء الإيجار', async () => {
    const res = await b5.acquireDeletionLease({
      keys: ['school/1/img/long.jpg'],
      operation: 'DELETE_OBJECTS',
      checkManifests: false,
      configOverride: {
        leaseTtlSec: 1.8,
        heartbeatIntervalSec: 0.4,
        safetyMarginSec: 0.5,
      },
    });
    expect(res.acquired).toBe(true);
    if (!res.acquired) return;
    const lease = res.lease;

    const beforeRows = await prisma.$queryRaw<
      Array<{ last_heartbeat_at: Date; expires_at: Date }>
    >`
      SELECT last_heartbeat_at, expires_at
      FROM media_backup_deletion_leases
      WHERE lease_token = ${lease.leaseToken}::uuid
    `;
    expect(beforeRows).toHaveLength(1);

    // الانتظار > 1.7x من TTL للتأكد أن التجديد التلقائي يبقي الإيجار نشطاً
    await sleep(3_100);
    expect(() => lease.ensureActiveOrAbort()).not.toThrow();

    const afterRows = await prisma.$queryRaw<
      Array<{ last_heartbeat_at: Date; expires_at: Date }>
    >`
      SELECT last_heartbeat_at, expires_at
      FROM media_backup_deletion_leases
      WHERE lease_token = ${lease.leaseToken}::uuid
    `;
    expect(afterRows).toHaveLength(1);
    expect(afterRows[0].last_heartbeat_at.getTime()).toBeGreaterThan(
      beforeRows[0].last_heartbeat_at.getTime(),
    );

    // رمز lease_token خاطئ لا يستطيع حذف إيجار حامل آخر
    const wrongToken = crypto.randomUUID();
    const wrongDel = await prisma.$executeRaw`
      DELETE FROM media_backup_deletion_leases
      WHERE lease_token = ${wrongToken}::uuid
    `;
    expect(wrongDel).toBe(0);

    // محاكاة اختفاء الإيجار خارجياً (انتهاء قسري): يجب أن يكتشف Heartbeat الفقد ويطلق Abort ولا يسمح بإحياء الإيجار
    await prisma.$executeRaw`
      DELETE FROM media_backup_deletion_leases
      WHERE lease_token = ${lease.leaseToken}::uuid
    `;
    const revived = await lease.renewNow();
    expect(revived).toBe(false);
    expect(lease.isRevoked).toBe(true);
    expect(lease.signal.aborted).toBe(true);
    expect(() => lease.ensureActiveOrAbort()).toThrow(DeletionLeaseLostError);

    await lease.release();
  });

  it('4. انهيار Worker أثناء الحذف: ينتهي الإيجار ويُحصد بـ B5_EXPIRED_DELETION_LEASE_REAPED دون Deadlock', async () => {
    const crashedToken = crypto.randomUUID();
    await prisma.$executeRaw`
      INSERT INTO media_backup_deletion_leases
        (lease_token, holder, operation, target_keys_count, acquired_at, last_heartbeat_at, expires_at)
      VALUES (
        ${crashedToken}::uuid,
        'crashed-worker:99999',
        'DELETE_OBJECTS',
        3,
        NOW(),
        NOW(),
        NOW() + make_interval(secs => 1.2::double precision)
      )
    `;

    // أ) إذا حاول drain بمهلة قصيرة جدًا (maxRounds=1, timeoutMs=200) قبل انتهاء TTL يفشل بصورة صريحة محدودة
    const tooShortDrain = await b5.waitForActiveDeletionLeasesToDrain({
      ownerLabel: 'backup:short-bound',
      timeoutMs: 250,
      pollIntervalMs: 100,
      maxRounds: 1,
    });
    expect(tooShortDrain.drained).toBe(false);
    expect(tooShortDrain.activeLeases).toHaveLength(1);

    // ب) بمهلة أكبر من TTL العامل المنهار: يُحصد الإيجار تلقائياً ويتحرر Backup دون Deadlock
    const drainAfterCrash = await b5.waitForActiveDeletionLeasesToDrain({
      ownerLabel: 'backup:crash-recovery',
      timeoutMs: 4_000,
      pollIntervalMs: 150,
      maxRounds: 1,
    });
    expect(drainAfterCrash.drained).toBe(true);
    expect(drainAfterCrash.reapedCount).toBe(1);

    const remaining = await prisma.mediaBackupDeletionLease.count();
    expect(remaining).toBe(0);
  });

  it('5. Restore متزامن مع الحذف: حظر + تفريغ الإيجار + إعادة الضبط الذري بعد RESTORE_DB', async () => {
    const backupArchivePath = path.join(workDir, 'restore-src.tar.gz');
    fs.writeFileSync(backupArchivePath, 'mock-archive');
    const sha256 = crypto
      .createHash('sha256')
      .update('mock-archive')
      .digest('hex');

    const backupInst = await prisma.backupInstance.create({
      data: {
        backupName: 'restore-src.tar.gz',
        status: 'SUCCESS',
        fileSizeBytes: BigInt(12),
        sha256,
        storagePath: backupArchivePath,
      },
    });

    // أ) إنشاء RestoreJob(PENDING) ذرياً تحت القفل لمنع أي حذف أو نسخ متزامن
    let releasePause!: () => void;
    const drainHold = new Promise<void>((resolve) => {
      releasePause = resolve;
    });
    const backupLoggerStub = {
      writeLog: jest.fn(async () => {
        await drainHold;
      }),
    } as unknown as BackupLoggerService;

    const restoreOrch = new RestoreOrchestratorService(
      prisma,
      {
        ensureDirectory: jest.fn(),
        deleteDirectory: jest.fn(),
      } as unknown as LocalStorageProvider,
      backupLoggerStub,
      {} as unknown as BackupOrchestratorService,
      {} as unknown as DbRestoreEngine,
      {} as unknown as R2StorageProvider,
      b5,
    );

    // 1. اتجاه الحذف أولاً ثم Restore: يحوز الحذف إيجاراً ثم يطلب Restore التفريغ
    const preLeaseRes = await b5.acquireDeletionLease({
      keys: ['platform/restore/pre.jpg'],
      operation: 'DELETE_OBJECTS',
      checkManifests: false,
      configOverride: {
        leaseTtlSec: 6,
        heartbeatIntervalSec: 0.4,
        safetyMarginSec: 1,
      },
    });
    expect(preLeaseRes.acquired).toBe(true);
    if (!preLeaseRes.acquired) return;

    const { jobUuid } = await restoreOrch.startRestore({
      backupInstanceId: backupInst.id,
      restoreDatabase: false,
      restoreMedia: true,
      restoreConfiguration: false,
      initiatedByUserUuid: 'owner-1',
    });

    // أثناء وجود RestoreJob(PENDING/RUNNING): يُرفض أي اكتساب جديد لإيجار حذف أو Backup جديد
    const delAttempt = await b5.acquireDeletionLease({
      keys: ['platform/test/k.jpg'],
      operation: 'DELETE_OBJECTS',
      checkManifests: false,
    });
    expect(delAttempt.acquired).toBe(false);
    if (!delAttempt.acquired) {
      expect(delAttempt.check.reason).toBe('ACTIVE_RESTORE_JOB_IN_PROGRESS');
    }

    const backupOrch = new BackupOrchestratorService(
      prisma,
      {} as unknown as LocalStorageProvider,
      {} as unknown as PreflightValidatorService,
      {} as unknown as BackupLoggerService,
      {} as unknown as PgDumpEngine,
      {} as unknown as MediaBackupEngine,
      {} as unknown as ConfigBackupEngine,
      b5,
    );
    await expect(
      backupOrch.startBackup({ triggeredBy: 'MANUAL' }),
    ).rejects.toThrow('RESTORE_ALREADY_RUNNING');

    // ينتظر القلب النابض للحذف فيكتشف RestoreJob ويستسلم تعاونياً
    const yieldWaitStart = Date.now();
    while (
      !preLeaseRes.lease.isYieldRequested &&
      Date.now() - yieldWaitStart < 3_000
    ) {
      await sleep(100);
    }
    expect(preLeaseRes.lease.isYieldRequested).toBe(true);
    await preLeaseRes.lease.release();

    // إثبات drain وتفكك الحظر بعد تسليم الإيجار
    const drainAfterYield = await b5.waitForActiveDeletionLeasesToDrain({
      ownerLabel: `restore:${jobUuid}`,
      pollIntervalMs: 100,
      timeoutMs: 3_000,
      maxRounds: 1,
    });
    expect(drainAfterYield.drained).toBe(true);

    // فك تعليق الخلفية ثم تنظيف Atomic Post-Restore Reset (تنظيف الإيجارات الموروثة تحت 8675309)
    releasePause();
    await sleep(100);

    const staleToken = crypto.randomUUID();
    await prisma.$executeRaw`
      INSERT INTO media_backup_deletion_leases
        (lease_token, holder, operation, target_keys_count, acquired_at, last_heartbeat_at, expires_at)
      VALUES (
        ${staleToken}::uuid,
        'restored-from-dump',
        'DELETE_OBJECTS',
        1,
        NOW(),
        NOW(),
        NOW() + make_interval(secs => 120::double precision)
      )
    `;

    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        `SELECT pg_advisory_xact_lock(${BACKUP_COORD_ADVISORY_LOCK})`,
      );
      await tx.restoreJob.updateMany({
        where: { uuid: jobUuid, status: { in: ['PENDING', 'RUNNING'] } },
        data: { status: 'FAILED', finishedAt: new Date() },
      });
      await b5.reapAllLeasesUnderLock(tx);
    });
    expect(await prisma.mediaBackupDeletionLease.count()).toBe(0);
  });

  it('6. أكثر من 100 BackupInstance مع نسخة مثبتة قديمة (isPinned=true): لا تسقط بـ take: 100', async () => {
    const oldPinnedPath = path.join(workDir, 'bk-001-pinned.tar.gz');
    fs.writeFileSync(
      `${oldPinnedPath}.r2_manifest.json`,
      JSON.stringify({
        keys: [{ storageKey: 'school/legacy-1/pinned-protected.pdf' }],
      }),
    );

    const oldDate = new Date(Date.now() - 365 * 86400_000);
    await prisma.backupInstance.create({
      data: {
        backupName: 'bk-pinned-001.tar.gz',
        status: 'SUCCESS',
        fileSizeBytes: BigInt(100),
        sha256: 'c'.repeat(64),
        storagePath: oldPinnedPath,
        isPinned: true,
        createdAt: oldDate,
        missingMedia: { r2MediaKeysCount: 1 },
      },
    });

    // إدراج 124 نسخة أحدث غير مثبتة ولا تحتوي مفاتيح R2
    await prisma.backupInstance.createMany({
      data: Array.from({ length: 124 }, (_, idx) => ({
        backupName: `bk-newer-${idx + 2}.tar.gz`,
        status: 'SUCCESS',
        fileSizeBytes: BigInt(100),
        sha256: 'd'.repeat(64),
        storagePath: path.join(workDir, `newer-${idx + 2}.tar.gz`),
        isPinned: false,
        createdAt: new Date(Date.now() - (idx + 1) * 3600_000),
      })),
    });

    const total = await prisma.backupInstance.count();
    expect(total).toBe(125);

    const checkRes = await b5.isAnyKeyProtectedByBackup([
      'school/legacy-1/pinned-protected.pdf',
    ]);
    expect(checkRes.protected).toBe(true);
    expect(checkRes.reason).toBe('KEY_IN_ACTIVE_OR_PINNED_BACKUP');
    expect(checkRes.backupNames).toEqual(['bk-pinned-001.tar.gz']);
  });

  it('7. M5-P2-2: دورة Backup (PgDumpEngine) → Restore → موجة DELETE_OBJECTS لأصول M3/M4 (VIDEO متداخل + IMAGE/AUDIO مسطح + original_storage_key)', async () => {
    const videoOrigKey = 'school/s1/videos/m5-v1/original.mp4';
    const video360Key = 'school/s1/videos/m5-v1/360p.mp4';
    const video480Key = 'school/s1/videos/m5-v1/480p.mp4';
    const videoThumbKey = 'school/s1/videos/m5-v1/thumb.webp';
    const imgOrigKey = 'school/s1/images/m5-i1/original.png';
    const imgMedKey = 'school/s1/images/m5-i1/medium.webp';
    const imgSmallKey = 'school/s1/images/m5-i1/small.webp';
    const audioOrigKey = 'school/s1/audio/m5-a1/original.ogg';
    const audioLowKey = 'school/s1/audio/m5-a1/low.m4a';

    const shaValid = 'e'.repeat(64);
    const oldDeletedAt = new Date(Date.now() - 40 * 86400_000);

    const videoAsset = await prisma.mediaAsset.create({
      data: {
        kind: MediaKind.VIDEO,
        contentType: 'video/mp4',
        ownerType: 'SCHOOL',
        storageProvider: 'R2',
        storageKey: video360Key,
        originalStorageKey: videoOrigKey,
        originalSha256: shaValid,
        originalSizeBytes: BigInt(10_000_000),
        originalStatus: 'ORIGINAL_STORED',
        isOriginalPlayable: true,
        variantsStatus: 'VARIANTS_READY',
        processingStatus: ProcessingStatus.DONE,
        variantsJson: JSON.stringify({
          schema_version: 1,
          quality_ladder: [360, 480],
          preferred_variant: '360p',
          thumb: {
            status: 'VERIFIED',
            storage_key: videoThumbKey,
            size_bytes: 4096,
            sha256: shaValid,
          },
          variants: {
            '360p': {
              status: 'VERIFIED',
              storage_key: video360Key,
              size_bytes: 2_000_000,
              sha256: shaValid,
            },
            '480p': {
              status: 'VERIFIED',
              storage_key: video480Key,
              size_bytes: 3_500_000,
              sha256: shaValid,
            },
          },
        }),
      },
    });

    const imageAsset = await prisma.mediaAsset.create({
      data: {
        kind: MediaKind.IMAGE,
        contentType: 'image/png',
        ownerType: 'PLATFORM',
        storageProvider: 'R2',
        storageKey: imgMedKey,
        originalStorageKey: imgOrigKey,
        originalSha256: shaValid,
        originalSizeBytes: BigInt(500_000),
        originalStatus: 'ORIGINAL_STORED',
        isOriginalPlayable: true,
        variantsStatus: 'VARIANTS_READY',
        processingStatus: ProcessingStatus.DONE,
        variantsJson: JSON.stringify({
          medium: {
            status: 'VERIFIED',
            storage_key: imgMedKey,
            size_bytes: 50_000,
            sha256: shaValid,
            content_type: 'image/webp',
          },
          small: {
            status: 'VERIFIED',
            storage_key: imgSmallKey,
            size_bytes: 20_000,
            sha256: shaValid,
            content_type: 'image/webp',
          },
        }),
      },
    });

    const audioAsset = await prisma.mediaAsset.create({
      data: {
        kind: MediaKind.AUDIO,
        contentType: 'audio/ogg',
        ownerType: 'PLATFORM',
        storageProvider: 'R2',
        storageKey: audioLowKey,
        originalStorageKey: audioOrigKey,
        originalSha256: shaValid,
        originalSizeBytes: BigInt(900_000),
        originalStatus: 'ORIGINAL_STORED',
        isOriginalPlayable: false,
        variantsStatus: 'VARIANTS_READY',
        processingStatus: ProcessingStatus.DONE,
        variantsJson: JSON.stringify({
          low: {
            status: 'VERIFIED',
            storage_key: audioLowKey,
            size_bytes: 250_000,
            sha256: shaValid,
            content_type: 'audio/mp4',
          },
        }),
      },
    });

    // 1. تشغيل PgDumpEngine الفعلي لاستخراج كافة مفاتيح M3/M4 إلى r2_manifest.json
    const pgDumpEngine = new PgDumpEngine();
    const dumpDir = path.join(workDir, 'm5-pgdump-work');
    const dumpRes = await pgDumpEngine.execute(dumpDir, tempDbUrl);
    expect(dumpRes.success).toBe(true);

    const expectedKeys = [
      videoOrigKey,
      video360Key,
      video480Key,
      videoThumbKey,
      imgOrigKey,
      imgMedKey,
      imgSmallKey,
      audioOrigKey,
      audioLowKey,
    ];
    const dumpedR2Keys = new Set(
      dumpRes.details.r2MediaKeys.map((e) => e.storageKey),
    );
    for (const key of expectedKeys) {
      expect(dumpedR2Keys.has(key)).toBe(true);
    }

    // 2. تسجيل نسخة احتياطية مثبتة مع ملفها الجانبي .r2_manifest.json ثم حذف الأصول منطقياً وإنشاء موجة DELETE_OBJECTS
    const archivePath = path.join(workDir, 'm5-backup-pinned.tar.gz');
    fs.writeFileSync(archivePath, 'm5-archive');
    const r2ManifestPayload = {
      version: '1.0',
      createdAt: new Date().toISOString(),
      totalKeys: dumpRes.details.r2MediaKeys.length,
      keys: dumpRes.details.r2MediaKeys,
    };
    fs.writeFileSync(
      `${archivePath}.r2_manifest.json`,
      JSON.stringify(r2ManifestPayload, null, 2),
    );
    const pinnedBackup = await prisma.backupInstance.create({
      data: {
        backupName: 'm5-backup-pinned.tar.gz',
        status: 'SUCCESS',
        fileSizeBytes: BigInt(10),
        sha256: shaValid,
        storagePath: archivePath,
        isPinned: true,
        missingMedia: { r2MediaKeysCount: dumpRes.details.r2MediaKeys.length },
      },
    });

    const assets = [videoAsset, imageAsset, audioAsset];
    for (const asset of assets) {
      await prisma.mediaAsset.update({
        where: { id: asset.id },
        data: { isDeleted: true, deletedAt: oldDeletedAt },
      });
    }

    const jobs = await Promise.all(
      assets.map((asset) =>
        prisma.mediaProcessingJob.create({
          data: {
            mediaAssetId: asset.id,
            jobType: 'DELETE_OBJECTS',
            status: 'PROCESSING',
            idempotencyKey: `DELETE_OBJECTS:${asset.uuid}`,
            lockedBy: 'm5-worker',
            leaseUntil: new Date(Date.now() + 60_000),
            fencingToken: BigInt(1),
            payloadJson: JSON.stringify({ assetUuid: asset.uuid }),
          },
        }),
      ),
    );

    const deletedKeyCalls: string[] = [];
    const liveKeys = new Set<string>(expectedKeys);
    const r2Mock = {
      deleteObject: jest.fn((key: string) => {
        deletedKeyCalls.push(key);
        liveKeys.delete(key);
        return Promise.resolve();
      }),
      headObject: jest.fn((key: string) =>
        Promise.resolve(
          liveKeys.has(key)
            ? {
                kind: 'FOUND',
                info: {
                  key,
                  sizeBytes: 100,
                  etag: '"e"',
                  contentType: 'application/octet-stream',
                },
              }
            : { kind: 'NOT_FOUND' },
        ),
      ),
    };
    const storageSvc = {
      deleteVideoStagingDir: jest.fn().mockResolvedValue(undefined),
      getVideoStagingDir: (assetUuid: string) =>
        path.join(workDir, 'nonexistent-staging', assetUuid),
      deleteTempFile: jest.fn(),
      deleteAssetDir: jest.fn().mockResolvedValue(undefined),
    } as unknown as StorageService;
    const registryStub = {
      get: () => r2Mock,
    } as unknown as ObjectStorageRegistry;
    const queue = new MediaJobQueueService(prisma, config);
    const lifecycle = new MediaLifecycleService(
      new MediaAccessPolicyService(prisma),
    );
    const delProc = new DeleteObjectsProcessor(
      prisma,
      config,
      storageSvc,
      registryStub,
      queue,
      lifecycle,
      b5,
    );

    const runDeleteWave = async (token: bigint) => {
      for (const job of jobs) {
        await delProc.processClaimedJob(
          {
            id: job.id,
            uuid: job.uuid,
            media_asset_id: job.mediaAssetId,
            job_type: 'DELETE_OBJECTS',
            status: 'PROCESSING',
            idempotency_key: job.idempotencyKey,
            fencing_token: token,
            attempt_count: 0,
            max_attempts: 5,
            next_retry_at: new Date(),
            locked_by: 'm5-worker',
            lease_until: new Date(Date.now() + 60_000),
            heartbeat_at: new Date(),
            last_error: null,
            created_at: new Date(),
            updated_at: new Date(),
            finished_at: null,
            payload_json: job.payloadJson,
            step_state_json: null,
          },
          { jobId: job.id, workerId: 'm5-worker', fencingToken: token },
        );
      }
    };

    // 3. أثناء تثبيت النسخة الاحتياطية: الحظر الكامل لموجة DELETE_OBJECTS (0 حذف من R2)
    await runDeleteWave(BigInt(1));
    expect(r2Mock.deleteObject).not.toHaveBeenCalled();
    for (const job of jobs) {
      const row = await prisma.mediaProcessingJob.findUniqueOrThrow({
        where: { id: job.id },
      });
      expect(row.status).toBe('RETRYING');
      expect(row.lastError).toContain('KEY_IN_ACTIVE_OR_PINNED_BACKUP');
    }

    // 4. أثناء RestoreJob(RUNNING): الحظر يستمر بسبب الاستعادة النشطة
    const restoreJob = await prisma.restoreJob.create({
      data: {
        backupInstanceId: pinnedBackup.id,
        restoreDatabase: true,
        restoreMedia: true,
        restoreConfiguration: false,
        initiatedByUserUuid: 'owner-m5',
        status: 'RUNNING',
      },
    });
    await prisma.mediaProcessingJob.updateMany({
      where: { id: { in: jobs.map((j) => j.id) } },
      data: {
        status: 'PROCESSING',
        fencingToken: BigInt(2),
        lockedBy: 'm5-worker',
        leaseUntil: new Date(Date.now() + 60_000),
      },
    });
    await runDeleteWave(BigInt(2));
    expect(r2Mock.deleteObject).not.toHaveBeenCalled();
    for (const job of jobs) {
      const row = await prisma.mediaProcessingJob.findUniqueOrThrow({
        where: { id: job.id },
      });
      expect(row.status).toBe('RETRYING');
      expect(row.lastError).toContain('ACTIVE_RESTORE_JOB_IN_PROGRESS');
    }

    // 4ب. التحقق عبر RestoreOrchestratorService.verifyR2ManifestSample من مطابقة رصد المفاتيح الـ 9 في R2
    const restoreWorkDir = path.join(workDir, 'm5-restore-work');
    fs.mkdirSync(restoreWorkDir, { recursive: true });
    fs.writeFileSync(
      path.join(restoreWorkDir, 'r2_manifest.json'),
      JSON.stringify(r2ManifestPayload, null, 2),
    );
    const restoreLogSpy = jest.fn().mockResolvedValue(undefined);
    const restoreOrchForVerify = new RestoreOrchestratorService(
      prisma,
      {
        ensureDirectory: jest.fn(),
        deleteDirectory: jest.fn(),
      } as unknown as LocalStorageProvider,
      { writeLog: restoreLogSpy } as unknown as BackupLoggerService,
      {} as unknown as BackupOrchestratorService,
      {} as unknown as DbRestoreEngine,
      r2Mock as unknown as R2StorageProvider,
      b5,
    );
    await (
      restoreOrchForVerify as unknown as {
        verifyR2ManifestSample(dir: string, id: number): Promise<void>;
      }
    ).verifyR2ManifestSample(restoreWorkDir, restoreJob.id);
    expect(restoreLogSpy).toHaveBeenCalledTimes(1);
    const verifyLogEntry = (
      restoreLogSpy.mock.calls[0] as Array<{
        restoreJobId: number;
        phase: string;
        level: string;
        metadata: {
          totalR2Keys: number;
          sampleSize: number;
          found: number;
          missing: number;
          errors: number;
        };
      }>
    )[0];
    expect(verifyLogEntry).toMatchObject({
      restoreJobId: restoreJob.id,
      phase: 'RESTORE_VERIFY',
      level: 'INFO',
    });
    expect(verifyLogEntry.metadata).toMatchObject({
      totalR2Keys: 9,
      sampleSize: 9,
      found: 9,
      missing: 0,
      errors: 0,
    });

    // 5. بعد إكمال Restore وانتهاء نافذة الاحتفاظ وفك تثبيت النسخة: حذف كافة المفاتيح الـ 9 (الأصل + المتداخل + المسطح) دون أي يتيم
    await prisma.restoreJob.update({
      where: { id: restoreJob.id },
      data: { status: 'COMPLETED', finishedAt: new Date() },
    });
    await prisma.backupInstance.update({
      where: { id: pinnedBackup.id },
      data: {
        isPinned: false,
        createdAt: new Date(Date.now() - 120 * 86400_000),
      },
    });
    await prisma.mediaProcessingJob.updateMany({
      where: { id: { in: jobs.map((j) => j.id) } },
      data: {
        status: 'PROCESSING',
        fencingToken: BigInt(3),
        lockedBy: 'm5-worker',
        leaseUntil: new Date(Date.now() + 60_000),
      },
    });
    await runDeleteWave(BigInt(3));

    expect(new Set(deletedKeyCalls)).toEqual(new Set(expectedKeys));
    expect(liveKeys.size).toBe(0);
    const remainingJobs = await prisma.mediaProcessingJob.count({
      where: { id: { in: jobs.map((j) => j.id) } },
    });
    expect(remainingJobs).toBe(0);
    const remainingAssets = await prisma.mediaAsset.count({
      where: { id: { in: assets.map((a) => a.id) } },
    });
    expect(remainingAssets).toBe(0);
  });
});
