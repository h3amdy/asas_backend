// src/shared/media/worker/m5-resource-guard.postgres.integration.spec.ts
// ═══════════════════════════════════════════════════════════════
// 🛡️ M5 — ResourceGuard (CPU/Load/RAM/Disk) + Low Priority + Recovery on PostgreSQL
// مرجع: docs/Media/MEDIA-PROCESSING-ARCH-001.md (v1.8 §3.5, §6 M5)
// ═══════════════════════════════════════════════════════════════

import { Logger } from '@nestjs/common';
import { AppType, MediaKind, ProcessingStatus } from '@prisma/client';
import { execFile } from 'child_process';
import * as crypto from 'crypto';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { PrismaService } from '../../../prisma/prisma.service';
import { applyWorkerLowPriority } from '../../../worker.main';
import { ObjectStorageRegistry } from '../object-storage.registry';
import { MediaJobQueueService } from '../queue/media-job-queue.service';
import { VideoMediaConfig } from '../video-media.config';
import { MediaWorkerService } from './media-worker.service';
import { MoveSourceProcessor } from './move-source.processor';
import { ProcessImageProcessor } from './process-image.processor';
import {
  ResourceGuardService,
  SystemResourceReader,
} from './resource-guard.service';
import { VerifyOriginalProcessor } from './verify-original.processor';
import { VideoTranscodeProcessor } from './video-transcode.processor';

const execFileAsync = promisify(execFile);
const PROJECT_ROOT = path.resolve(__dirname, '../../../..');

function assertSafeTestDb(dbName: string): void {
  if (!/^asas_m5_rg_pg_test_\d+_[a-f0-9]+$/.test(dbName)) {
    throw new Error(`SAFETY: invalid test DB name "${dbName}"`);
  }
  const lower = dbName.toLowerCase();
  if (
    lower.includes('prod') ||
    lower.includes('staging') ||
    lower.includes('dev')
  ) {
    throw new Error(`SAFETY: protected DB name "${dbName}"`);
  }
}

describe('M5 — Resource-Aware Worker & OS Priority (Real PostgreSQL)', () => {
  let prisma: PrismaService;
  let tempDbName = '';
  let tempDbUrl = '';
  let dbCreated = false;
  let tmpStorageDir = '';
  const envBackup: Record<string, string | undefined> = {};
  let schoolId = 0;

  beforeAll(async () => {
    tempDbName = `asas_m5_rg_pg_test_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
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

    tmpStorageDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'm5-rg-pg-'));
    const overrides: Record<string, string> = {
      DATABASE_URL: tempDbUrl,
      MEDIA_STORAGE_PATH: tmpStorageDir,
      VIDEO_UPLOAD_ENABLED: 'true',
      MEDIA_QUEUE_KINDS: 'IMAGE,AUDIO',
      WORKER_MAX_LOAD_AVG: '2.6',
      WORKER_MAX_CPU_PCT: '70',
      WORKER_MIN_FREE_RAM_MB: '2048',
      MEDIA_WORKER_MIN_FREE_BYTES: String(2_000_000_000),
      R2_ACCOUNT_ID: '0123456789abcdef0123456789abcdef',
      R2_ACCESS_KEY_ID: 'test-key',
      R2_SECRET_ACCESS_KEY: 'test-secret',
      R2_BUCKET_NAME: 'asas-media-poc',
    };
    for (const [k, v] of Object.entries(overrides)) {
      envBackup[k] = process.env[k];
      process.env[k] = v;
    }

    const school = await prisma.school.create({
      data: {
        name: 'مدرسة M5',
        schoolCode: 99510,
        appType: AppType.PUBLIC,
      },
    });
    schoolId = school.id;
  }, 120_000);

  afterEach(async () => {
    await prisma.$executeRawUnsafe('DELETE FROM media_processing_jobs');
    await prisma.$executeRawUnsafe('DELETE FROM media_assets');
  });

  afterAll(async () => {
    for (const [k, v] of Object.entries(envBackup)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (tmpStorageDir) {
      await fsp
        .rm(tmpStorageDir, { recursive: true, force: true })
        .catch(() => undefined);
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

  describe('1. applyWorkerLowPriority (worker.main.ts)', () => {
    it('يضبط nice ضمن النطاق [0..19] ويتحمل أخطاء الصلاحيات EPERM دون تعطيل الإقلاع', () => {
      const logger = new Logger('M5PriorityTest');
      const logSpy = jest
        .spyOn(logger, 'log')
        .mockImplementation(() => undefined);
      const warnSpy = jest
        .spyOn(logger, 'warn')
        .mockImplementation(() => undefined);

      const mockSetPriority = jest.fn();
      const okRes = applyWorkerLowPriority(15, logger, mockSetPriority);
      expect(okRes).toEqual({ applied: true, priority: 15 });
      expect(mockSetPriority).toHaveBeenCalledWith(0, 15);
      expect(logSpy).toHaveBeenCalledTimes(1);

      const clamped = applyWorkerLowPriority(99, logger, mockSetPriority);
      expect(clamped).toEqual({ applied: true, priority: 19 });
      expect(mockSetPriority).toHaveBeenCalledWith(0, 19);

      const failRes = applyWorkerLowPriority(15, logger, () => {
        throw new Error('EPERM: operation not permitted');
      });
      expect(failRes.applied).toBe(false);
      expect(failRes.priority).toBe(15);
      expect(failRes.error).toContain('EPERM');
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('2. دورة الضغط والتأجيل والاستئناف في MediaWorkerService + ResourceGuard (PostgreSQL)', () => {
    it('يؤجّل TRANSCODE_VIDEO عند ضغط CPU/Load/RAM أو القرص دون حجب Fast/Light ثم يستأنف تلقائياً عند زوال الضغط', async () => {
      const config = new VideoMediaConfig();
      const queue = new MediaJobQueueService(prisma, config);
      const storageRegistry = {
        get: () => ({}),
      } as unknown as ObjectStorageRegistry;

      let telemetry = {
        load1m: 4.2,
        cpuBusyPct: 88,
        memAvailableMb: 512,
        diskFreeBytes: 20_000_000_000n,
      };
      const dynamicReader: SystemResourceReader = {
        platform: 'linux',
        getLoadAvg1m: () => telemetry.load1m,
        sampleCpuBusyPct: () => Promise.resolve(telemetry.cpuBusyPct),
        getAvailableRamMb: () => Promise.resolve(telemetry.memAvailableMb),
        getFreeDiskBytes: () => Promise.resolve(telemetry.diskFreeBytes),
      };
      const guard = new ResourceGuardService(config, dynamicReader);
      const warnSpy = jest
        .spyOn((guard as unknown as { logger: Logger }).logger, 'warn')
        .mockImplementation(() => undefined);

      const transcodeProcessFn = jest.fn(async (job: { id: number }) => {
        await prisma.mediaProcessingJob.update({
          where: { id: job.id },
          data: { status: 'COMPLETED', finishedAt: new Date() },
        });
      });
      const transcodeMock = {
        processClaimedJob: transcodeProcessFn,
      } as unknown as VideoTranscodeProcessor;

      const verifyMock = {
        processClaimedJob: jest.fn(async (job: { id: number }) => {
          await prisma.mediaProcessingJob.update({
            where: { id: job.id },
            data: { status: 'COMPLETED', finishedAt: new Date() },
          });
        }),
      } as unknown as VerifyOriginalProcessor;

      const processImageMock = {
        processClaimedJob: jest.fn(async (job: { id: number }) => {
          await prisma.mediaProcessingJob.update({
            where: { id: job.id },
            data: { status: 'COMPLETED', finishedAt: new Date() },
          });
        }),
      } as unknown as ProcessImageProcessor;

      const worker = new MediaWorkerService(
        config,
        queue,
        transcodeMock,
        {} as unknown as MoveSourceProcessor,
        storageRegistry,
        undefined,
        verifyMock,
        undefined,
        guard,
        undefined,
        processImageMock,
      );
      jest
        .spyOn(
          worker as unknown as {
            hasSufficientDiskForLightMedia: () => Promise<boolean>;
          },
          'hasSufficientDiskForLightMedia',
        )
        .mockResolvedValue(true);

      const videoAsset = await prisma.mediaAsset.create({
        data: {
          schoolId,
          ownerType: 'SCHOOL',
          kind: MediaKind.VIDEO,
          contentType: 'video/mp4',
          storageProvider: 'R2',
          processingStatus: ProcessingStatus.PROCESSING,
        },
      });
      const verifyAsset = await prisma.mediaAsset.create({
        data: {
          schoolId,
          ownerType: 'SCHOOL',
          kind: MediaKind.IMAGE,
          contentType: 'image/jpeg',
          storageProvider: 'R2',
          processingStatus: ProcessingStatus.PENDING,
        },
      });
      const imageAsset = await prisma.mediaAsset.create({
        data: {
          schoolId,
          ownerType: 'SCHOOL',
          kind: MediaKind.IMAGE,
          contentType: 'image/png',
          storageProvider: 'R2',
          processingStatus: ProcessingStatus.PROCESSING,
        },
      });

      const videoJob = await prisma.mediaProcessingJob.create({
        data: {
          mediaAssetId: videoAsset.id,
          jobType: 'TRANSCODE_VIDEO',
          status: 'PENDING',
          idempotencyKey: `TRANSCODE_VIDEO:${videoAsset.uuid}`,
          payloadJson: JSON.stringify({ assetUuid: videoAsset.uuid }),
        },
      });
      const verifyJob = await prisma.mediaProcessingJob.create({
        data: {
          mediaAssetId: verifyAsset.id,
          jobType: 'VERIFY_ORIGINAL',
          status: 'PENDING',
          idempotencyKey: `VERIFY_ORIGINAL:${verifyAsset.uuid}`,
          payloadJson: JSON.stringify({ assetUuid: verifyAsset.uuid }),
        },
      });
      const imageJob = await prisma.mediaProcessingJob.create({
        data: {
          mediaAssetId: imageAsset.id,
          jobType: 'PROCESS_IMAGE',
          status: 'PENDING',
          idempotencyKey: `PROCESS_IMAGE:${imageAsset.uuid}`,
          payloadJson: JSON.stringify({ assetUuid: imageAsset.uuid }),
        },
      });

      // أ) تحت ضغط CPU/Load/RAM: Heavy Lane يؤجَّل ولا يمس الصف، بينما Fast Lane و Light Media Lane ينفّذان
      const deferredCpu = await worker.processHeavyLaneOnce();
      expect(deferredCpu).toEqual({
        claimed: false,
        deferred: 'RESOURCE_GUARD',
      });
      expect(transcodeProcessFn).not.toHaveBeenCalled();

      const loggedPayload = JSON.parse(String(warnSpy.mock.calls[0][0])) as {
        event: string;
        reasons: string[];
      };
      expect(loggedPayload.event).toBe('RESOURCE_GUARD_DEFERRED');
      expect(loggedPayload.reasons.join('|')).toContain('LOAD_AVG_HIGH');
      expect(loggedPayload.reasons.join('|')).toContain('CPU_BUSY_HIGH');
      expect(loggedPayload.reasons.join('|')).toContain('RAM_LOW');

      const pendingVideoRow = await prisma.mediaProcessingJob.findUniqueOrThrow(
        {
          where: { id: videoJob.id },
        },
      );
      expect(pendingVideoRow.status).toBe('PENDING');
      expect(pendingVideoRow.attemptCount).toBe(0);
      expect(pendingVideoRow.lockedBy).toBeNull();

      const fastRes = await worker.processFastLaneOnce();
      expect(fastRes).toMatchObject({
        claimed: true,
        jobId: verifyJob.id,
        jobType: 'VERIFY_ORIGINAL',
      });
      const lightRes = await worker.processLightMediaLaneOnce();
      expect(lightRes).toMatchObject({
        claimed: true,
        jobId: imageJob.id,
        jobType: 'PROCESS_IMAGE',
      });

      // ب) تحت ضغط القرص فقط: يستمر تأجيل Heavy Lane
      telemetry = {
        load1m: 0.7,
        cpuBusyPct: 15,
        memAvailableMb: 4096,
        diskFreeBytes: 100_000_000n,
      };
      const deferredDisk = await worker.processHeavyLaneOnce();
      expect(deferredDisk).toEqual({
        claimed: false,
        deferred: 'RESOURCE_GUARD',
      });
      expect(transcodeProcessFn).not.toHaveBeenCalled();

      // ج) بعد زوال الضغط: يسحب العامل المهمة المؤجلة وينفذها تلقائياً
      telemetry = {
        load1m: 0.7,
        cpuBusyPct: 15,
        memAvailableMb: 4096,
        diskFreeBytes: 20_000_000_000n,
      };
      const resumed = await worker.processHeavyLaneOnce();
      expect(resumed).toEqual({
        claimed: true,
        jobId: videoJob.id,
        jobType: 'TRANSCODE_VIDEO',
      });
      expect(transcodeProcessFn).toHaveBeenCalledTimes(1);

      const completedVideoRow =
        await prisma.mediaProcessingJob.findUniqueOrThrow({
          where: { id: videoJob.id },
        });
      expect(completedVideoRow.status).toBe('COMPLETED');
    });
  });
});
