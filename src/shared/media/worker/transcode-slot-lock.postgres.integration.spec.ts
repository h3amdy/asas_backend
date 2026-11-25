// src/shared/media/worker/transcode-slot-lock.postgres.integration.spec.ts
// ═══════════════════════════════════════════════════════════════
// 🔒 M3 Gate R3 — اختبارات التكامل الحقيقية لقفل التزامن العام (PostgreSQL Session Lock + flock + ESRCH)
// مرجع: docs/Media/M3-DIRECT-VIDEO-UPLOAD-DESIGN.md (v1.3 §5.3 — Tests 1..6)
// ═══════════════════════════════════════════════════════════════

import { AppType, MediaKind, ProcessingStatus } from '@prisma/client';
import { ChildProcess, execFile, spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { PrismaService } from '../../../prisma/prisma.service';
import { MediaJobQueueService } from '../queue/media-job-queue.service';
import { VideoMediaConfig } from '../video-media.config';
import {
  killAndVerifyProcessExited,
  TranscodeSlotLockHandle,
  TranscodeSlotLockService,
} from './transcode-slot-lock.service';

const execFileAsync = promisify(execFile);
const PROJECT_ROOT = path.resolve(__dirname, '../../../..');

function assertSafeTestDb(dbName: string): void {
  if (!/^asas_m3_lock_pg_test_\d+_[a-f0-9]+$/.test(dbName)) {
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

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false;
    return true;
  }
}

function spawnSimulatedFfmpeg(): ChildProcess {
  return spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    shell: false,
    detached: true,
    stdio: 'ignore',
  });
}

describe('M3 Gate R3 — TranscodeSlotLockService PostgreSQL Integration Tests (1..6)', () => {
  jest.setTimeout(120_000);

  let prisma: PrismaService;
  let tempDbName = '';
  let tempDbUrl = '';
  let dbCreated = false;
  let tmpDir = '';
  let lockFilePath = '';
  let schoolId = 0;

  let config: VideoMediaConfig;
  let queue: MediaJobQueueService;
  let slotLockService: TranscodeSlotLockService;

  const activeChildren = new Set<ChildProcess>();
  const activeLocks = new Set<TranscodeSlotLockHandle>();

  beforeAll(async () => {
    tempDbName = `asas_m3_lock_pg_test_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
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

    const rows = await prisma.$queryRawUnsafe<Array<{ db: string }>>(
      'SELECT current_database() AS db',
    );
    if (rows[0]?.db !== tempDbName) {
      throw new Error(`ISOLATION FAILURE: got ${rows[0]?.db}`);
    }

    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'm3-r3-lock-'));
    lockFilePath = path.join(tmpDir, 'tmp', '.transcode-slot.lock');

    config = new VideoMediaConfig();
    queue = new MediaJobQueueService(prisma, config);
    slotLockService = new TranscodeSlotLockService(config);

    const school = await prisma.school.create({
      data: {
        name: 'مدرسة بوابة R3',
        schoolCode: 99303,
        appType: AppType.PUBLIC,
      },
    });
    schoolId = school.id;
  });

  afterEach(async () => {
    for (const lock of activeLocks) {
      await lock
        .releaseAfterProcessExit(async () => {
          for (const child of activeChildren) {
            if (child.pid) {
              await killAndVerifyProcessExited(child.pid, child).catch(
                () => undefined,
              );
            }
          }
        })
        .catch(() => undefined);
    }
    activeLocks.clear();
    for (const child of activeChildren) {
      if (child.pid) {
        await killAndVerifyProcessExited(child.pid, child).catch(
          () => undefined,
        );
      }
    }
    activeChildren.clear();
  });

  afterAll(async () => {
    await prisma?.$disconnect().catch(() => undefined);
    if (dbCreated && tempDbName) {
      assertSafeTestDb(tempDbName);
      await execFileAsync('dropdb', [
        '-h',
        'localhost',
        '-p',
        '5432',
        '--if-exists',
        tempDbName,
      ]).catch(() => undefined);
    }
    if (tmpDir) {
      await fsp
        .rm(tmpDir, { recursive: true, force: true })
        .catch(() => undefined);
    }
  });

  beforeEach(async () => {
    await prisma.mediaProcessingJob.deleteMany({});
    await prisma.mediaUploadSession.deleteMany({});
    await prisma.mediaAsset.deleteMany({});
  });

  async function enqueueTranscodeJob(suffix: string) {
    const assetUuid = crypto.randomUUID();
    const asset = await prisma.mediaAsset.create({
      data: {
        uuid: assetUuid,
        school: { connect: { id: schoolId } },
        ownerType: 'SCHOOL',
        kind: MediaKind.VIDEO,
        storageProvider: 'R2',
        originalStorageKey: `school-test/${assetUuid}/original.mp4`,
        contentType: 'video/mp4',
        sizeBytes: 1024n,
        processingStatus: ProcessingStatus.PENDING,
      },
    });
    const job = await prisma.mediaProcessingJob.create({
      data: {
        mediaAssetId: asset.id,
        jobType: 'TRANSCODE_VIDEO',
        status: 'PENDING',
        priority: 40,
        idempotencyKey: `TRANSCODE_VIDEO:${assetUuid}:${suffix}`,
        payloadJson: JSON.stringify({ assetUuid, sourceOrigin: 'R2_ORIGINAL' }),
        nextRetryAt: new Date(Date.now() - 1000),
      },
    });
    return { asset, job };
  }

  async function countAdvisoryLockHoldersForPid(pid: number): Promise<number> {
    const rows = await prisma.$queryRawUnsafe<Array<{ cnt: bigint }>>(
      `SELECT COUNT(*)::bigint AS cnt
       FROM pg_locks
       WHERE locktype = 'advisory'
         AND granted = true
         AND pid = $1::int`,
      pid,
    );
    return Number(rows[0]?.cnt ?? 0);
  }

  it('R3-1 & R3-2 & R3-3: Worker A يحتفظ بقفل الجلسة في pg_locks طوال التحويل وبعد انتهاء معاملة Claim، ويرفض Worker B (0 عمليات FFmpeg ثانية)', async () => {
    await enqueueTranscodeJob('j1');
    await enqueueTranscodeJob('j2');

    const lockA = await slotLockService.tryAcquire({
      databaseUrl: tempDbUrl,
      lockFilePath,
      watchdogMs: 200,
    });
    expect(lockA).not.toBeNull();
    activeLocks.add(lockA!);

    const childA = spawnSimulatedFfmpeg();
    activeChildren.add(childA);

    // 1. Worker A يسحب المهمة وتنتهي معاملة PG الخاصة بـ claim + runFencedMutation
    const claimedA = await queue.claimNextJob('worker-A', 60);
    expect(claimedA).not.toBeNull();
    await queue.runFencedMutation(
      {
        jobId: claimedA!.id,
        workerId: 'worker-A',
        fencingToken: BigInt(claimedA!.fencing_token),
      },
      () => Promise.resolve('tx-committed'),
    );

    // 2. إثبات أن انتهاء معاملات Worker A لم يحرر قفل الجلسة في PostgreSQL
    expect(
      await countAdvisoryLockHoldersForPid(lockA!.backendPid),
    ).toBeGreaterThanOrEqual(1);

    // 3. Worker B لا يستطيع اكتساب القفل وبالتالي لا يبدأ أي عملية FFmpeg ثانية
    let workerBStartedChild = false;
    const lockB = await slotLockService.tryAcquire({
      databaseUrl: tempDbUrl,
      lockFilePath,
    });
    if (lockB) {
      workerBStartedChild = true;
    }
    expect(lockB).toBeNull();
    expect(workerBStartedChild).toBe(false);

    await lockA!.releaseAfterProcessExit(async () => {
      await killAndVerifyProcessExited(childA.pid, childA);
    });
    expect(isPidAlive(childA.pid!)).toBe(false);
    expect(await countAdvisoryLockHoldersForPid(lockA!.backendPid)).toBe(0);
  });

  it('R3-4: انتهاء lease_until وحده لا يسمح لـ Worker B ببدء FFmpeg ثانٍ ما دامت عملية Worker A وقفل الجلسة حيين', async () => {
    await enqueueTranscodeJob('lease-expire-1');
    await enqueueTranscodeJob('lease-expire-2');

    const lockA = await slotLockService.tryAcquire({
      databaseUrl: tempDbUrl,
      lockFilePath,
      watchdogMs: 500,
    });
    expect(lockA).not.toBeNull();
    activeLocks.add(lockA!);

    const childA = spawnSimulatedFfmpeg();
    activeChildren.add(childA);

    const jobA = await queue.claimNextJob('worker-A', 60);
    expect(jobA).not.toBeNull();

    // تقادم القفل يدوياً في قاعدة البيانات (lease_until < now()) بينما FFmpeg #1 ما زالت تعمل!
    await prisma.$executeRawUnsafe(
      `UPDATE media_processing_jobs SET lease_until = now() - interval '10 seconds' WHERE id = $1`,
      jobA!.id,
    );
    await queue.recoverStaleLeases();

    // حتى بعد عودة المهمة إلى RETRYING، لا يستطيع Worker B بدء عملية تحويل ثانية!
    const lockB = await slotLockService.tryAcquire({
      databaseUrl: tempDbUrl,
      lockFilePath,
    });
    expect(lockB).toBeNull();
    expect(isPidAlive(childA.pid!)).toBe(true);

    await lockA!.releaseAfterProcessExit(async () => {
      await killAndVerifyProcessExited(childA.pid, childA);
    });
  });

  it('R3-5: قطع اتصال قفل PG (pg_terminate_backend) يُجبر Worker A على قتل FFmpeg والتأكد من ESRCH قبل السماح لـ Worker B بالعمل', async () => {
    await enqueueTranscodeJob('conn-loss-1');
    await enqueueTranscodeJob('conn-loss-2');

    const events: string[] = [];
    const childA = spawnSimulatedFfmpeg();
    activeChildren.add(childA);
    const childAPid = childA.pid!;
    expect(isPidAlive(childAPid)).toBe(true);

    let onLockLostResolve!: () => void;
    const lockLostHandled = new Promise<void>((r) => {
      onLockLostResolve = r;
    });

    let lockA: Awaited<ReturnType<TranscodeSlotLockService['tryAcquire']>> =
      null;
    lockA = await slotLockService.tryAcquire({
      databaseUrl: tempDbUrl,
      lockFilePath,
      watchdogMs: 100,
      probeTimeoutMs: 500,
      onLockLost: async () => {
        events.push('ON_LOCK_LOST_TRIGGERED');
        // أثناء المعالجة: لا يزال flock محجوزاً فلا يبدأ Worker B قبل موت childA!
        const earlyB = await slotLockService.tryAcquire({
          databaseUrl: tempDbUrl,
          lockFilePath,
        });
        expect(earlyB).toBeNull();
        events.push('EARLY_WORKER_B_BLOCKED_BY_FLOCK');

        await lockA!.releaseAfterProcessExit(async () => {
          await killAndVerifyProcessExited(childAPid, childA);
          events.push('OLD_FFMPEG_ESRCH_VERIFIED');
        });
        events.push('LOCKS_RELEASED_AFTER_ESRCH');
        onLockLostResolve();
      },
    });
    expect(lockA).not.toBeNull();
    activeLocks.add(lockA!);

    await queue.claimNextJob('worker-A', 60);

    // إسقاط اتصال جلسة القفل في PostgreSQL فعلياً
    await prisma.$queryRawUnsafe(
      `SELECT pg_terminate_backend($1::int)`,
      lockA!.backendPid,
    );

    await lockLostHandled;
    expect(isPidAlive(childAPid)).toBe(false);
    expect(events).toEqual([
      'ON_LOCK_LOST_TRIGGERED',
      'EARLY_WORKER_B_BLOCKED_BY_FLOCK',
      'OLD_FFMPEG_ESRCH_VERIFIED',
      'LOCKS_RELEASED_AFTER_ESRCH',
    ]);

    // الآن فقط (بعد تأكيد ESRCH لـ childA) يكتسب Worker B القفل بنجاح
    const lockB = await slotLockService.tryAcquire({
      databaseUrl: tempDbUrl,
      lockFilePath,
    });
    expect(lockB).not.toBeNull();
    activeLocks.add(lockB!);
    activeLocks.add(lockB!);
    const jobB = await queue.claimNextJob('worker-B', 60);
    expect(jobB).not.toBeNull();

    await lockB!.releaseAfterProcessExit(() => Promise.resolve());
  });

  it('R3-6: تحرير القفل بعد انتهاء التحويل النظيف والتحقق من خروج العملية يسمح لـ Worker B باستلام المهمة التالية', async () => {
    await enqueueTranscodeJob('seq-1');
    await enqueueTranscodeJob('seq-2');

    const lockA = await slotLockService.tryAcquire({
      databaseUrl: tempDbUrl,
      lockFilePath,
    });
    expect(lockA).not.toBeNull();
    activeLocks.add(lockA!);

    const job1 = await queue.claimNextJob('worker-A', 60);
    expect(job1).not.toBeNull();

    const childA = spawnSimulatedFfmpeg();
    activeChildren.add(childA);

    let exitVerified = false;
    await lockA!.releaseAfterProcessExit(async () => {
      await killAndVerifyProcessExited(childA.pid, childA);
      exitVerified = !isPidAlive(childA.pid!);
    });
    expect(exitVerified).toBe(true);

    // Worker B يكتسب القفل ويسحب المهمة الثانية بلا تعارض
    const lockB = await slotLockService.tryAcquire({
      databaseUrl: tempDbUrl,
      lockFilePath,
    });
    expect(lockB).not.toBeNull();
    activeLocks.add(lockB!);
    const job2 = await queue.claimNextJob('worker-B', 60);
    expect(job2).not.toBeNull();
    expect(job2!.id).not.toBe(job1!.id);

    await lockB!.releaseAfterProcessExit(() => Promise.resolve());
  });
});
