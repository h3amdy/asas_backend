/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-member-access */
// src/shared/media/upload-cancel-on-unlink.postgres.integration.spec.ts
// ═══════════════════════════════════════════════════════════════
// 🐘 اختبارات تكامل PostgreSQL حقيقية لاتصالين متزامنين:
//    1. إلغاء الجلسة ذرّياً + إدراج orphan عند حذف آخر مرجع
//    2. سباق complete/delete: SKIP LOCKED لا يحجب ولا يلغي جلسة مقفولة بـ complete، والكنّاس يتجاهلها
//    3. سباق عكسي: delete يلغي أولاً ثم complete يرى SESSION_CANCELED عند القفل
//    4. عدم حدوث Deadlock بين قفل session→asset (نمط cancelDirectSession) وقفل asset→SKIP LOCKED(session)
// ═══════════════════════════════════════════════════════════════

import {
  AppType,
  MediaKind,
  MediaUploadStatus,
  ProcessingStatus,
} from '@prisma/client';
import { execFile } from 'child_process';
import * as crypto from 'crypto';
import * as path from 'path';
import { promisify } from 'util';
import { PrismaService } from '../../prisma/prisma.service';
import { MediaCleanupService } from '../../school/media/media-cleanup.service';
import { MediaAccessPolicyService } from './media-access-policy.service';
import { MediaLifecycleService } from './media-lifecycle.service';

const execFileAsync = promisify(execFile);
const PROJECT_ROOT = path.resolve(__dirname, '../../..');

function assertSafeTestDb(dbName: string): void {
  if (!/^asas_upload_cancel_pg_test_\d+_[a-f0-9]+$/.test(dbName)) {
    throw new Error(`SAFETY: invalid test database name "${dbName}"`);
  }
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('PostgreSQL Concurrency — Cancel upload sessions on asset unlink (SKIP LOCKED)', () => {
  jest.setTimeout(120_000);

  let tempDbName = '';
  let tempDbUrl = '';
  let dbCreated = false;

  let prismaA: PrismaService;
  let prismaB: PrismaService;
  let lifecycleA: MediaLifecycleService;
  let lifecycleB: MediaLifecycleService;
  let cleanupB: MediaCleanupService;

  let schoolId: number;
  let blockId: number;

  beforeAll(async () => {
    tempDbName = `asas_upload_cancel_pg_test_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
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

    prismaA = new PrismaService({ datasourceUrl: tempDbUrl } as any);
    prismaB = new PrismaService({ datasourceUrl: tempDbUrl } as any);
    await prismaA.$connect();
    await prismaB.$connect();

    const policyA = new MediaAccessPolicyService(prismaA);
    const policyB = new MediaAccessPolicyService(prismaB);
    lifecycleA = new MediaLifecycleService(policyA);
    lifecycleB = new MediaLifecycleService(policyB);
    cleanupB = new MediaCleanupService(
      prismaB,
      { deleteTempFile: jest.fn().mockResolvedValue(undefined) } as any,
      lifecycleB,
    );

    const school = await prismaA.school.create({
      data: {
        name: 'مدرسة اختبار إلغاء الرفع',
        schoolCode: 99701,
        appType: AppType.PUBLIC,
      },
    });
    schoolId = school.id;

    const tpl = await prismaA.lessonTemplate.create({
      data: {
        ownerType: 'SCHOOL',
        schoolId,
        title: 'درس اختبار',
        orderIndex: 1,
      },
    });
    const blk = await prismaA.lessonContentBlock.create({
      data: {
        templateId: tpl.id,
        title: 'فقرة 1',
        orderIndex: 1,
      },
    });
    blockId = blk.id;
  });

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    await prismaB?.$disconnect().catch(() => undefined);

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
  });

  async function seedVideoWithSession(opts: {
    transport: 'DIRECT_R2_MULTIPART' | 'VPS_CHUNKED';
    linked?: boolean;
  }) {
    const asset = await prismaA.mediaAsset.create({
      data: {
        schoolId,
        ownerType: 'SCHOOL',
        kind: MediaKind.VIDEO,
        storageProvider: opts.transport === 'VPS_CHUNKED' ? 'LOCAL' : 'R2',
        contentType: 'video/mp4',
        originalStatus: 'UPLOADING',
        processingStatus: ProcessingStatus.PENDING,
        isDeleted: false,
      },
    });

    const session = await prismaA.mediaUploadSession.create({
      data: {
        mediaAssetId: asset.id,
        schoolId,
        kind: MediaKind.VIDEO,
        contentType: 'video/mp4',
        chunkSizeBytes: 8 * 1024 * 1024,
        totalSizeBytes: BigInt(20_000_000),
        status: MediaUploadStatus.UPLOADING,
        uploadTransport: opts.transport,
        r2TempKey:
          opts.transport === 'DIRECT_R2_MULTIPART'
            ? `school-${schoolId}/${asset.uuid}/orig.mp4`
            : null,
        r2UploadId:
          opts.transport === 'DIRECT_R2_MULTIPART' ? `r2-${asset.uuid}` : null,
        expiresAt: new Date(Date.now() + 12 * 3600 * 1000),
      },
    });

    let itemId: number | null = null;
    if (opts.linked !== false) {
      const item = await prismaA.lessonBlockItem.create({
        data: {
          blockId,
          itemType: 'VIDEO',
          orderIndex: 1,
          mediaAssetId: asset.id,
        },
      });
      itemId = item.id;
    }

    return { asset, session, itemId };
  }

  it('1) حذف آخر مرجع يلغي الجلسة ذرّياً ويدرج صف تنظيف R2 بموعد +35 دقيقة', async () => {
    const { asset, session, itemId } = await seedVideoWithSession({
      transport: 'DIRECT_R2_MULTIPART',
    });

    const result = await prismaB.$transaction(async (tx) => {
      await lifecycleB.lockMediaAssetsForUpdate(tx, [asset.id]);
      await tx.lessonBlockItem.update({
        where: { id: itemId! },
        data: { isDeleted: true, deletedAt: new Date() },
      });
      return lifecycleB.reconcileUnlinkedAssetsUnderLock(tx, [asset.id]);
    });

    expect(result.softDeletedAssetIds).toEqual([asset.id]);
    expect(result.softDeletedAssetUuids).toEqual([asset.uuid]);
    expect(result.canceledUploadSessionIds).toEqual([session.id]);

    const freshSession = await prismaA.mediaUploadSession.findUnique({
      where: { id: session.id },
    });
    expect(freshSession?.status).toBe(MediaUploadStatus.CANCELED);
    expect(freshSession?.lastError).toBe('ASSET_UNLINKED');
    expect(freshSession?.canceledAt).toBeTruthy();

    const orphans = await prismaA.mediaR2OrphanCleanup.findMany({
      where: { sessionId: session.id },
    });
    expect(orphans).toHaveLength(1);
    expect(orphans[0].storageKey).toBe(session.r2TempKey);
    expect(orphans[0].r2UploadId).toBe(session.r2UploadId);
    expect(orphans[0].status).toBe('PENDING');
    expect(orphans[0].nextRetryAt.getTime()).toBeGreaterThan(
      Date.now() + 30 * 60 * 1000,
    );
  });

  it('2) سباق complete مع delete: SKIP LOCKED يمرّ دون انتظار ولا يلغي جلسة يكمّلها اتصال آخر، والكنّاس يتجاهلها', async () => {
    const { asset, session, itemId } = await seedVideoWithSession({
      transport: 'DIRECT_R2_MULTIPART',
    });

    const completeLockedSession = createDeferred<void>();
    const releaseComplete = createDeferred<void>();

    // الاتصال A يحاكي completeDirectSession: يقفل صف الجلسة ثم يحوّلها إلى COMPLETING قبل الالتزام
    const txA = prismaA.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM media_upload_sessions WHERE id = ${session.id} FOR UPDATE
      `;
      completeLockedSession.resolve();
      await releaseComplete.promise;
      await tx.mediaUploadSession.update({
        where: { id: session.id },
        data: {
          status: MediaUploadStatus.COMPLETING,
          completionPhase: 'PRE_VERIFY',
          completeRequestStartedAt: new Date(),
        },
      });
    });

    await completeLockedSession.promise;

    // الاتصال B يحذف العنصر بينما A ما زال يحمل قفل صف الجلسة (يجب ألا ينتظر ولا يعلق)
    const startB = Date.now();
    const resB = await prismaB.$transaction(async (tx) => {
      await lifecycleB.lockMediaAssetsForUpdate(tx, [asset.id]);
      await tx.lessonBlockItem.update({
        where: { id: itemId! },
        data: { isDeleted: true, deletedAt: new Date() },
      });
      return lifecycleB.reconcileUnlinkedAssetsUnderLock(tx, [asset.id]);
    });
    const elapsedB = Date.now() - startB;

    expect(elapsedB).toBeLessThan(3_000);
    expect(resB.softDeletedAssetIds).toEqual([asset.id]);
    expect(resB.canceledUploadSessionIds).toEqual([]);

    releaseComplete.resolve();
    await txA;

    const afterSession = await prismaA.mediaUploadSession.findUnique({
      where: { id: session.id },
    });
    expect(afterSession?.status).toBe(MediaUploadStatus.COMPLETING);

    const orphans = await prismaA.mediaR2OrphanCleanup.findMany({
      where: { sessionId: session.id },
    });
    expect(orphans).toHaveLength(0);

    // الكنّاس أيضاً لا يلمس COMPLETING
    await cleanupB.cancelStaleSessionsOfDeletedAssets();
    const afterSweep = await prismaA.mediaUploadSession.findUnique({
      where: { id: session.id },
    });
    expect(afterSweep?.status).toBe(MediaUploadStatus.COMPLETING);
  });

  it('3) سباق عكسي: delete يلغي الجلسة أولاً ثم complete يرى الحالة CANCELED تحت القفل', async () => {
    const { asset, session, itemId } = await seedVideoWithSession({
      transport: 'VPS_CHUNKED',
    });

    await prismaB.$transaction(async (tx) => {
      await lifecycleB.lockMediaAssetsForUpdate(tx, [asset.id]);
      await tx.lessonBlockItem.update({
        where: { id: itemId! },
        data: { isDeleted: true, deletedAt: new Date() },
      });
      await lifecycleB.reconcileUnlinkedAssetsUnderLock(tx, [asset.id]);
    });

    const lockedStatus = await prismaA.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ status: string }>>`
        SELECT status::text AS status FROM media_upload_sessions
        WHERE id = ${session.id} FOR UPDATE
      `;
      return rows[0]?.status;
    });

    expect(lockedStatus).toBe('CANCELED');
  });

  it('4) لا Deadlock عندما يحمل A قفل الجلسة وينتظر قفل الأصل (نمط cancelDirectSession) بينما B يحمل قفل الأصل وينفذ reconcile', async () => {
    const { asset, session, itemId } = await seedVideoWithSession({
      transport: 'DIRECT_R2_MULTIPART',
    });

    const aLockedSession = createDeferred<void>();
    const bLockedAsset = createDeferred<void>();

    const txA = prismaA.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM media_upload_sessions WHERE id = ${session.id} FOR UPDATE
      `;
      aLockedSession.resolve();
      await bLockedAsset.promise;
      // الآن A يحاول قفل الأصل بعد ما التزم/انتهى B
      await tx.$queryRaw`
        SELECT id FROM media_assets WHERE id = ${asset.id} FOR UPDATE
      `;
      return 'A_DONE';
    });

    const txB = (async () => {
      await aLockedSession.promise;
      return prismaB.$transaction(async (tx) => {
        await lifecycleB.lockMediaAssetsForUpdate(tx, [asset.id]);
        bLockedAsset.resolve();
        // مهلة قصيرة لضمان أن A قد بدأ فعلاً انتظار قفل الأصل قبل أن يكمل B نحو الجلسة
        await new Promise((r) => setTimeout(r, 80));
        await tx.lessonBlockItem.update({
          where: { id: itemId! },
          data: { isDeleted: true, deletedAt: new Date() },
        });
        const res = await lifecycleB.reconcileUnlinkedAssetsUnderLock(tx, [
          asset.id,
        ]);
        return { kind: 'B_DONE', canceled: res.canceledUploadSessionIds };
      });
    })();

    const [resA, resB] = await Promise.all([txA, txB]);
    expect(resA).toBe('A_DONE');
    expect(resB.kind).toBe('B_DONE');
    // SKIP LOCKED تخطى الجلسة لأن A كان يقفلها
    expect(resB.canceled).toEqual([]);
  });
});

