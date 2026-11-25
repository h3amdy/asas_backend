// src/shared/media/m3-4-rollback-and-sessions.postgres.integration.spec.ts
// ═══════════════════════════════════════════════════════════════
// 🐘 M3-4 PostgreSQL Integration Suite — Dual Transport, Rollback,
//    Tenant Isolation, COMPLETE_REQUESTED & RECONCILIATION_REQUIRED
// ═══════════════════════════════════════════════════════════════
import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  AppType,
  MediaKind,
  MediaUploadStatus,
  UserType,
} from '@prisma/client';
import { execFile } from 'child_process';
import * as crypto from 'crypto';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { PrismaService } from '../../prisma/prisma.service';
import { InitUploadSessionDto } from '../../school/media/dto/init-upload-session.dto';
import { MediaUploadService } from '../../school/media/media-upload.service';
import { DirectUploadService } from './direct-upload.service';
import { DiskSpaceGuardService } from './disk-space-guard.service';
import { FfprobeService } from './ffprobe.service';
import { MediaAccessPolicyService } from './media-access-policy.service';
import { MediaProcessingService } from './media-processing.service';
import { MediaJobQueueService } from './queue/media-job-queue.service';
import { R2StorageProvider } from './r2-storage.provider';
import { StorageService } from './storage.service';
import { UploadValidationHelper } from './upload-validation.helper';
import { VideoMediaConfig } from './video-media.config';
import { VideoUploadService } from './video-upload.service';
import { VerifyOriginalProcessor } from './worker/verify-original.processor';

const execFileAsync = promisify(execFile);
const PROJECT_ROOT = path.resolve(__dirname, '../../..');

function assertSafeTestDb(dbName: string): void {
  if (!/^asas_m3_4_pg_test_\d+_[a-f0-9]+$/.test(dbName)) {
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

function buildValidMp4HeaderBuffer(): Buffer {
  const ftyp = Buffer.from(
    '00000018667479706d703432000000006d70343269736f6d',
    'hex',
  );
  return Buffer.concat([ftyp, Buffer.alloc(64)]);
}

interface MockR2State {
  multipartUploads: Map<
    string,
    Array<{ partNumber: number; etag: string; sizeBytes: number }>
  >;
  objects: Map<
    string,
    { sizeBytes: number; etag: string; sha256Hex: string; header: Buffer }
  >;
  abortCalls: string[];
  deleteCalls: string[];
  completeCalls: string[];
}

function createMockR2Provider(state: MockR2State): R2StorageProvider {
  const provider = {
    name: 'R2' as const,
    createMultipartUpload: jest.fn((key: string) => {
      const uploadId = `mp-${crypto.randomUUID()}`;
      state.multipartUploads.set(uploadId, []);
      return Promise.resolve({ uploadId, key });
    }),
    getPresignedPutUrl: jest.fn((key: string) =>
      Promise.resolve({
        url: `https://r2-sandbox.test/put/${key}`,
        expiresAt: new Date(Date.now() + 900_000),
        requiredHeaders: { 'x-amz-checksum-sha256': 'stub=' },
      }),
    ),
    getPresignedUploadPartUrl: jest.fn(
      (key: string, uploadId: string, partNumber: number) =>
        Promise.resolve({
          url: `https://r2-sandbox.test/part/${key}?uploadId=${uploadId}&partNumber=${partNumber}`,
          expiresAt: new Date(Date.now() + 900_000),
        }),
    ),
    listAllParts: jest.fn((_key: string, uploadId: string) => {
      const parts = state.multipartUploads.get(uploadId);
      if (!parts) return Promise.resolve({ kind: 'NO_SUCH_UPLOAD' as const });
      return Promise.resolve({ kind: 'FOUND' as const, parts });
    }),
    completeMultipartUpload: jest.fn((key: string, uploadId: string) => {
      state.completeCalls.push(`${key}:${uploadId}`);
      const parts = state.multipartUploads.get(uploadId);
      if (!parts) {
        return Promise.resolve({ kind: 'NO_SUCH_UPLOAD' as const });
      }
      const total = parts.reduce((acc, p) => acc + p.sizeBytes, 0);
      const etag = `"${crypto.createHash('md5').update(key).digest('hex')}-${parts.length}"`;
      state.objects.set(key, {
        sizeBytes: total,
        etag,
        sha256Hex: crypto.createHash('sha256').update(key).digest('hex'),
        header: buildValidMp4HeaderBuffer(),
      });
      return Promise.resolve({ etag });
    }),
    headObjectDetailed: jest.fn((key: string) => {
      const obj = state.objects.get(key);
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
    headObject: jest.fn((key: string) => {
      const obj = state.objects.get(key);
      if (!obj) return Promise.resolve({ kind: 'NOT_FOUND' as const });
      return Promise.resolve({
        kind: 'FOUND' as const,
        info: { key, sizeBytes: obj.sizeBytes, etag: obj.etag },
      });
    }),
    readObjectHeadBytes: jest.fn((key: string) => {
      const obj = state.objects.get(key);
      return Promise.resolve(obj ? obj.header : buildValidMp4HeaderBuffer());
    }),
    streamComputeSha256: jest.fn((key: string) => {
      const obj = state.objects.get(key);
      if (!obj) return Promise.reject(new Error(`OBJECT_NOT_FOUND: ${key}`));
      return Promise.resolve({
        bytes: obj.sizeBytes,
        sha256Hex: obj.sha256Hex,
      });
    }),
    abortMultipartUpload: jest.fn((key: string, uploadId: string) => {
      state.abortCalls.push(`${key}:${uploadId}`);
      state.multipartUploads.delete(uploadId);
      return Promise.resolve();
    }),
    deleteObject: jest.fn((key: string) => {
      state.deleteCalls.push(key);
      state.objects.delete(key);
      return Promise.resolve();
    }),
  };
  return provider as unknown as R2StorageProvider;
}

describe('M3-4 PostgreSQL Integration — Dual Transport, Rollback, Tenant Isolation & Recovery', () => {
  jest.setTimeout(90_000);

  let tempDbName = '';
  let tempDbUrl = '';
  let dbCreated = false;
  let prisma: PrismaService;
  let tmpStorageDir = '';

  let schoolAId = 0;
  let schoolAUuid = '';
  let schoolBId = 0;
  let schoolBUuid = '';
  let teacherA1Id = 0;
  let teacherA2Id = 0;
  let teacherB1Id = 0;

  const envKeys = [
    'DATABASE_URL',
    'MEDIA_STORAGE_PATH',
    'VIDEO_UPLOAD_ENABLED',
    'MEDIA_R2_KINDS',
    'MEDIA_R2_OWNERS',
    'MEDIA_DIRECT_UPLOAD_KINDS',
    'MEDIA_DIRECT_UPLOAD_OWNERS',
    'MEDIA_DIRECT_UPLOAD_SCHOOL_UUIDS',
    'R2_ACCOUNT_ID',
    'R2_ACCESS_KEY_ID',
    'R2_SECRET_ACCESS_KEY',
    'R2_BUCKET_NAME',
  ];
  const envBackup: Record<string, string | undefined> = {};

  function buildStack(
    r2State: MockR2State,
    flagOverrides: Partial<Record<string, string | undefined>>,
  ) {
    const saved: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(flagOverrides)) {
      saved[k] = process.env[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    const cfg = new VideoMediaConfig();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }

    const r2 = createMockR2Provider(r2State);
    const storage = new StorageService();
    const validation = new UploadValidationHelper(cfg);
    const diskGuard = new DiskSpaceGuardService(prisma);
    const ffprobe = new FfprobeService(cfg);
    const videoSvc = new VideoUploadService(
      prisma,
      storage,
      cfg,
      diskGuard,
      ffprobe,
      validation,
    );
    const directUpload = new DirectUploadService(
      prisma,
      cfg,
      r2,
      storage,
      validation,
    );
    const processing = new MediaProcessingService(prisma, storage, cfg, r2);
    const accessPolicy = {
      assertSchoolUploadAllowed: jest.fn(() => Promise.resolve(undefined)),
    } as unknown as MediaAccessPolicyService;
    const schoolUpload = new MediaUploadService(
      prisma,
      storage,
      processing,
      videoSvc,
      validation,
      accessPolicy,
      directUpload,
    );
    const queue = new MediaJobQueueService(prisma, cfg);
    const verifyProcessor = new VerifyOriginalProcessor(prisma, r2, queue);

    return {
      cfg,
      r2,
      storage,
      diskGuard,
      directUpload,
      schoolUpload,
      verifyProcessor,
      queue,
    };
  }

  beforeAll(async () => {
    for (const k of envKeys) envBackup[k] = process.env[k];
    tempDbName = `asas_m3_4_pg_test_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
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

    tmpStorageDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'm3-4-pg-'));
    process.env.DATABASE_URL = tempDbUrl;
    process.env.MEDIA_STORAGE_PATH = tmpStorageDir;
    process.env.R2_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
    process.env.R2_ACCESS_KEY_ID = 'test-key';
    process.env.R2_SECRET_ACCESS_KEY = 'test-secret';
    process.env.R2_BUCKET_NAME = 'asas-media-poc';

    prisma = new PrismaService({
      datasourceUrl: tempDbUrl,
    } as unknown as ConstructorParameters<typeof PrismaService>[0]);
    await prisma.$connect();

    const sA = await prisma.school.create({
      data: {
        name: 'مدرسة الاختبار أ',
        schoolCode: 99341,
        appType: AppType.PUBLIC,
      },
    });
    const sB = await prisma.school.create({
      data: {
        name: 'مدرسة الاختبار ب',
        schoolCode: 99342,
        appType: AppType.PUBLIC,
      },
    });
    schoolAId = sA.id;
    schoolAUuid = sA.uuid;
    schoolBId = sB.id;
    schoolBUuid = sB.uuid;

    const uA1 = await prisma.user.create({
      data: {
        schoolId: schoolAId,
        userType: UserType.TEACHER,
        code: 2299341,
        name: 'معلم أ1',
        passwordHash: 'hash',
        isActive: true,
      },
    });
    const uA2 = await prisma.user.create({
      data: {
        schoolId: schoolAId,
        userType: UserType.TEACHER,
        code: 2299342,
        name: 'معلم أ2',
        passwordHash: 'hash',
        isActive: true,
      },
    });
    const uB1 = await prisma.user.create({
      data: {
        schoolId: schoolBId,
        userType: UserType.TEACHER,
        code: 2299343,
        name: 'معلم ب1',
        passwordHash: 'hash',
        isActive: true,
      },
    });
    teacherA1Id = uA1.id;
    teacherA2Id = uA2.id;
    teacherB1Id = uB1.id;
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe('DELETE FROM media_r2_orphan_cleanup');
    await prisma.$executeRawUnsafe('DELETE FROM media_processing_jobs');
    await prisma.$executeRawUnsafe('DELETE FROM media_upload_sessions');
    await prisma.$executeRawUnsafe('DELETE FROM media_assets');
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
    for (const [k, v] of Object.entries(envBackup)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (tmpStorageDir) {
      await fsp
        .rm(tmpStorageDir, { recursive: true, force: true })
        .catch(() => undefined);
    }
  });

  it('السيناريو 1: تعايش Dual Transport وحجز قرص VPS_CHUNKED دون DIRECT_R2 وعزل المستأجر والمستخدم في PostgreSQL', async () => {
    const r2State: MockR2State = {
      multipartUploads: new Map(),
      objects: new Map(),
      abortCalls: [],
      deleteCalls: [],
      completeCalls: [],
    };
    const stack = buildStack(r2State, {
      VIDEO_UPLOAD_ENABLED: 'true',
      MEDIA_DIRECT_UPLOAD_KINDS: 'VIDEO',
      MEDIA_DIRECT_UPLOAD_OWNERS: 'SCHOOL',
      MEDIA_DIRECT_UPLOAD_SCHOOL_UUIDS: schoolAUuid,
    });

    // 1. مدرسة A تطلب DIRECT_R2 (24 MiB) -> DIRECT_R2_MULTIPART
    const directDtoA: InitUploadSessionDto = {
      kind: MediaKind.VIDEO,
      contentType: 'video/mp4',
      totalSizeBytes: 24 * 1024 * 1024,
      uploadModePreference: 'DIRECT_R2',
    };
    const directRes = (await stack.schoolUpload.initSession(
      directDtoA,
      schoolAId,
      schoolAUuid,
      { userId: teacherA1Id, role: 'TEACHER' },
    )) as Record<string, unknown>;
    expect(directRes.transport).toBe('DIRECT_R2_MULTIPART');

    // 2. مدرسة A بتطبيق قديم (بدون uploadModePreference) -> VPS_CHUNKED (10 MB)
    const legacyDtoA: InitUploadSessionDto = {
      kind: MediaKind.VIDEO,
      contentType: 'video/mp4',
      totalSizeBytes: 10_000_000,
    };
    const legacyRes = (await stack.schoolUpload.initSession(
      legacyDtoA,
      schoolAId,
      schoolAUuid,
      { userId: teacherA1Id, role: 'TEACHER' },
    )) as Record<string, unknown>;
    expect(legacyRes.transport).toBeUndefined();
    expect(legacyRes.chunk_size_bytes).toBeGreaterThan(0);

    // 3. مدرسة B غير مدرجة في allowlist تطلب DIRECT_R2 -> تسقط بأمان إلى VPS_CHUNKED (8 MB)
    const fallbackDtoB: InitUploadSessionDto = {
      kind: MediaKind.VIDEO,
      contentType: 'video/mp4',
      totalSizeBytes: 8_000_000,
      uploadModePreference: 'DIRECT_R2',
    };
    const schoolBFallback = (await stack.schoolUpload.initSession(
      fallbackDtoB,
      schoolBId,
      schoolBUuid,
      { userId: teacherB1Id, role: 'TEACHER' },
    )) as Record<string, unknown>;
    expect(schoolBFallback.transport).toBeUndefined();

    // 4. فحص DiskSpaceGuardService: يحسب 10MB + 8MB فقط (VPS_CHUNKED) ولا يحسب 24 MiB DIRECT_R2
    const snap = await stack.diskGuard.snapshot(prisma);
    expect(snap.reservedByActiveUploads).toBe(18_000_000n);
    expect(snap.activeVideoSessionCount).toBe(2);

    // 5. عزل المستأجر والمستخدم على الجلسة المباشرة في PostgreSQL
    const directSessUuid = String(directRes.upload_session_uuid);
    await expect(
      stack.schoolUpload.probeSession(directSessUuid, schoolBId, teacherB1Id),
    ).rejects.toThrow(NotFoundException);
    await expect(
      stack.schoolUpload.completeSession(
        directSessUuid,
        schoolBId,
        schoolBUuid,
        teacherB1Id,
      ),
    ).rejects.toThrow(NotFoundException);
    await expect(
      stack.schoolUpload.cancelSession(directSessUuid, schoolBId, teacherB1Id),
    ).rejects.toThrow(NotFoundException);

    // معلم آخر في المدرسة نفسها مرفوض (W-063)
    await expect(
      stack.schoolUpload.probeSession(directSessUuid, schoolAId, teacherA2Id),
    ).rejects.toThrow(ForbiddenException);
  });

  it('السيناريو 2: التراجع اللين (Soft Rollback) يُرجع الطلبات الجديدة إلى VPS_CHUNKED ويكمل الجلسات الجارية بنجاح', async () => {
    const r2State: MockR2State = {
      multipartUploads: new Map(),
      objects: new Map(),
      abortCalls: [],
      deleteCalls: [],
      completeCalls: [],
    };
    const enabledStack = buildStack(r2State, {
      VIDEO_UPLOAD_ENABLED: 'true',
      MEDIA_DIRECT_UPLOAD_KINDS: 'VIDEO',
      MEDIA_DIRECT_UPLOAD_OWNERS: 'SCHOOL',
      MEDIA_DIRECT_UPLOAD_SCHOOL_UUIDS: schoolAUuid,
    });

    const totalSize = 10 * 1024 * 1024; // 10 MiB = 8 MiB + 2 MiB (2 parts)
    const initDto2: InitUploadSessionDto = {
      kind: MediaKind.VIDEO,
      contentType: 'video/mp4',
      totalSizeBytes: totalSize,
      uploadModePreference: 'DIRECT_R2',
    };
    const initRes = (await enabledStack.schoolUpload.initSession(
      initDto2,
      schoolAId,
      schoolAUuid,
      { userId: teacherA1Id, role: 'TEACHER' },
    )) as Record<string, unknown>;
    const sessionUuid = String(initRes.upload_session_uuid);

    const sessRow = await prisma.mediaUploadSession.findUniqueOrThrow({
      where: { uuid: sessionUuid },
    });
    const uploadId = sessRow.r2UploadId!;
    const r2Key = sessRow.r2TempKey!;
    r2State.multipartUploads.set(uploadId, [
      { partNumber: 1, etag: '"e1"', sizeBytes: 8 * 1024 * 1024 },
      { partNumber: 2, etag: '"e2"', sizeBytes: 2 * 1024 * 1024 },
    ]);

    // محاكاة Rollback لين: إزالة VIDEO من MEDIA_DIRECT_UPLOAD_KINDS مع بقاء VIDEO_UPLOAD_ENABLED=true
    const rolledBackStack = buildStack(r2State, {
      VIDEO_UPLOAD_ENABLED: 'true',
      MEDIA_DIRECT_UPLOAD_KINDS: '',
      MEDIA_DIRECT_UPLOAD_OWNERS: 'SCHOOL',
      MEDIA_DIRECT_UPLOAD_SCHOOL_UUIDS: '',
    });

    // 1. أي طلب initSession جديد حتى مع uploadModePreference='DIRECT_R2' يتجه إلى VPS_CHUNKED
    const postRollbackDto: InitUploadSessionDto = {
      kind: MediaKind.VIDEO,
      contentType: 'video/mp4',
      totalSizeBytes: 5_000_000,
      uploadModePreference: 'DIRECT_R2',
    };
    const newPostRollback = (await rolledBackStack.schoolUpload.initSession(
      postRollbackDto,
      schoolAId,
      schoolAUuid,
      { userId: teacherA1Id, role: 'TEACHER' },
    )) as Record<string, unknown>;
    expect(newPostRollback.transport).toBeUndefined();

    // 2. الجلسة الجارية التي بدأت قبل التراجع تكمل probe + parts + complete + VERIFY_ORIGINAL بأمان
    const probeAfterRollback = (await rolledBackStack.schoolUpload.probeSession(
      sessionUuid,
      schoolAId,
      teacherA1Id,
    )) as Record<string, unknown>;
    expect(probeAfterRollback.transport).toBe('DIRECT_R2_MULTIPART');

    const partsAfterRollback =
      (await rolledBackStack.schoolUpload.requestUploadParts(
        sessionUuid,
        schoolAId,
        [2],
        teacherA1Id,
      )) as Record<string, unknown>;
    expect(Array.isArray(partsAfterRollback.parts)).toBe(true);

    const expectedSha = crypto.createHash('sha256').update(r2Key).digest('hex');
    const completeRes = (await rolledBackStack.schoolUpload.completeSession(
      sessionUuid,
      schoolAId,
      schoolAUuid,
      teacherA1Id,
      { original_sha256: expectedSha },
    )) as Record<string, unknown>;
    expect(completeRes.original_status).toBe('UPLOADING');
    expect(completeRes.processing_status).toBe('PROCESSING');

    // VerifyOriginalProcessor يكمل التثبيت (ORIGINAL_STORED) ويجدول TRANSCODE_VIDEO (40)
    const claimedVerify = await rolledBackStack.queue.claimNextJob(
      'rollback-verify-w1',
      120,
      {
        allowedJobTypes: ['VERIFY_ORIGINAL'],
      },
    );
    expect(claimedVerify?.job_type).toBe('VERIFY_ORIGINAL');
    await rolledBackStack.verifyProcessor.processClaimedJob(claimedVerify!, {
      jobId: claimedVerify!.id,
      workerId: 'rollback-verify-w1',
      fencingToken: BigInt(claimedVerify!.fencing_token),
    });

    const asset = await prisma.mediaAsset.findUniqueOrThrow({
      where: { id: sessRow.mediaAssetId },
    });
    expect(asset.originalStatus).toBe('ORIGINAL_STORED');
    expect(asset.variantsStatus).toBe('PENDING');

    const transcodeJob = await prisma.mediaProcessingJob.findUnique({
      where: { idempotencyKey: `TRANSCODE_VIDEO:${asset.uuid}` },
    });
    expect(transcodeJob?.priority).toBe(40);
    expect(transcodeJob?.status).toBe('PENDING');
  });

  it('السيناريو 3: مفتاح الإيقاف الشامل (VIDEO_UPLOAD_ENABLED=false) يوقف المسارين (503) دون تعطيل R2 للوسائط القائمة', async () => {
    const r2State: MockR2State = {
      multipartUploads: new Map(),
      objects: new Map(),
      abortCalls: [],
      deleteCalls: [],
      completeCalls: [],
    };
    const enabledStack = buildStack(r2State, {
      VIDEO_UPLOAD_ENABLED: 'true',
      MEDIA_DIRECT_UPLOAD_KINDS: 'VIDEO',
      MEDIA_DIRECT_UPLOAD_OWNERS: 'SCHOOL',
      MEDIA_DIRECT_UPLOAD_SCHOOL_UUIDS: schoolAUuid,
    });

    const initDto3: InitUploadSessionDto = {
      kind: MediaKind.VIDEO,
      contentType: 'video/mp4',
      totalSizeBytes: 12 * 1024 * 1024,
      uploadModePreference: 'DIRECT_R2',
    };
    const initRes = (await enabledStack.schoolUpload.initSession(
      initDto3,
      schoolAId,
      schoolAUuid,
      { userId: teacherA1Id, role: 'TEACHER' },
    )) as Record<string, unknown>;
    const sessionUuid = String(initRes.upload_session_uuid);

    // إيقاف شامل لميزة الفيديو مع إبقاء MEDIA_R2_KINDS=IMAGE,AUDIO,DOCUMENT (مثل بيئة الإنتاج)
    const killSwitchStack = buildStack(r2State, {
      VIDEO_UPLOAD_ENABLED: 'false',
      MEDIA_R2_KINDS: 'IMAGE,AUDIO,DOCUMENT',
      MEDIA_DIRECT_UPLOAD_KINDS: '',
    });

    const killDirectDto: InitUploadSessionDto = {
      kind: MediaKind.VIDEO,
      contentType: 'video/mp4',
      totalSizeBytes: 5_000_000,
      uploadModePreference: 'DIRECT_R2',
    };
    await expect(
      killSwitchStack.schoolUpload.initSession(
        killDirectDto,
        schoolAId,
        schoolAUuid,
        { userId: teacherA1Id, role: 'TEACHER' },
      ),
    ).rejects.toThrow(ServiceUnavailableException);

    const killLegacyDto: InitUploadSessionDto = {
      kind: MediaKind.VIDEO,
      contentType: 'video/mp4',
      totalSizeBytes: 5_000_000,
    };
    await expect(
      killSwitchStack.schoolUpload.initSession(
        killLegacyDto,
        schoolAId,
        schoolAUuid,
        { userId: teacherA1Id, role: 'TEACHER' },
      ),
    ).rejects.toThrow(ServiceUnavailableException);

    // R2 و probeSession للجلسات القائمة يظلان يعملان دون انهيار
    expect(killSwitchStack.cfg.getR2Credentials().bucketName).toBe(
      'asas-media-poc',
    );
    const probeRes = (await killSwitchStack.schoolUpload.probeSession(
      sessionUuid,
      schoolAId,
      teacherA1Id,
    )) as Record<string, unknown>;
    expect(probeRes.status).toBe('INITIATED');
  });

  it('السيناريو 4: حماية COMPLETE_REQUESTED و RECONCILIATION_REQUIRED (PROBE_AND_ADOPT و CLOSE_NOT_IN_R2) بعد الانقطاع والتراجع', async () => {
    const r2State: MockR2State = {
      multipartUploads: new Map(),
      objects: new Map(),
      abortCalls: [],
      deleteCalls: [],
      completeCalls: [],
    };
    const enabledStack = buildStack(r2State, {
      VIDEO_UPLOAD_ENABLED: 'true',
      MEDIA_DIRECT_UPLOAD_KINDS: 'VIDEO',
      MEDIA_DIRECT_UPLOAD_OWNERS: 'SCHOOL',
      MEDIA_DIRECT_UPLOAD_SCHOOL_UUIDS: schoolAUuid,
    });

    const recMultipartDto: InitUploadSessionDto = {
      kind: MediaKind.VIDEO,
      contentType: 'video/mp4',
      totalSizeBytes: 10 * 1024 * 1024,
      uploadModePreference: 'DIRECT_R2',
    };

    // أ) جلسة عالقة في COMPLETING + COMPLETE_REQUESTED مع وجود الكائن لاحقاً في R2 -> استرداد تلقائي
    const initA = (await enabledStack.schoolUpload.initSession(
      recMultipartDto,
      schoolAId,
      schoolAUuid,
      { userId: teacherA1Id, role: 'TEACHER' },
    )) as Record<string, unknown>;
    const sessAUuid = String(initA.upload_session_uuid);
    const sessA = await prisma.mediaUploadSession.findUniqueOrThrow({
      where: { uuid: sessAUuid },
    });
    const shaA = crypto
      .createHash('sha256')
      .update('video-payload-a')
      .digest('hex');

    await prisma.mediaUploadSession.update({
      where: { id: sessA.id },
      data: {
        status: MediaUploadStatus.COMPLETING,
        completionPhase: 'COMPLETE_REQUESTED',
        completingStartedAt: new Date(Date.now() - 300_000),
        completingLeaseUntil: new Date(Date.now() + 60_000),
        completeRequestStartedAt: new Date(Date.now() - 200_000),
        completeAttemptCount: 1,
        lastCompleteAttemptAt: new Date(Date.now() - 200_000),
        expectedSha256: shaA,
        verifiedPartsJson: [
          { part_number: 1, etag: '"e1"', size_bytes: 8 * 1024 * 1024 },
          { part_number: 2, etag: '"e2"', size_bytes: 2 * 1024 * 1024 },
        ],
      },
    });

    const rolledBack = buildStack(r2State, {
      VIDEO_UPLOAD_ENABLED: 'true',
      MEDIA_DIRECT_UPLOAD_KINDS: '',
    });

    // محاولة الإلغاء في COMPLETE_REQUESTED مرفوضة تماماً بلا Abort/Delete
    await expect(
      rolledBack.schoolUpload.cancelSession(sessAUuid, schoolAId, teacherA1Id),
    ).rejects.toThrow(ConflictException);
    expect(r2State.abortCalls).toHaveLength(0);
    expect(r2State.deleteCalls).toHaveLength(0);

    // فحص الجلسة في COMPLETING يُرجع الحالة المانعة لإعادة الرفع أو فتح جلسة مكررة
    const probeComp = (await rolledBack.schoolUpload.probeSession(
      sessAUuid,
      schoolAId,
      teacherA1Id,
    )) as Record<string, unknown>;
    expect(probeComp).toMatchObject({
      status: 'COMPLETING',
      completion_phase: 'COMPLETE_REQUESTED',
      allow_reupload_same_session: false,
      allow_new_session: false,
    });

    // انتهاء Lease ونجاح الكائن في R2 -> recoverStaleCompletingSessions يتعافى تلقائياً ويجدول VERIFY_ORIGINAL
    r2State.objects.set(sessA.r2TempKey!, {
      sizeBytes: 10 * 1024 * 1024,
      etag: '"final-a"',
      sha256Hex: shaA,
      header: buildValidMp4HeaderBuffer(),
    });
    await prisma.mediaUploadSession.update({
      where: { id: sessA.id },
      data: { completingLeaseUntil: new Date(Date.now() - 5_000) },
    });
    const recoveredCount =
      await rolledBack.directUpload.recoverStaleCompletingSessions(new Date());
    expect(recoveredCount).toBe(1);

    const sessAAfter = await prisma.mediaUploadSession.findUniqueOrThrow({
      where: { id: sessA.id },
    });
    expect(sessAAfter.status).toBe(MediaUploadStatus.COMPLETED);

    // ب) جلسة تتجاوز unknownWindow -> RECONCILIATION_REQUIRED ثم PROBE_AND_ADOPT و CLOSE_NOT_IN_R2
    const initB = (await enabledStack.schoolUpload.initSession(
      recMultipartDto,
      schoolAId,
      schoolAUuid,
      { userId: teacherA1Id, role: 'TEACHER' },
    )) as Record<string, unknown>;
    const sessBUuid = String(initB.upload_session_uuid);
    const sessB = await prisma.mediaUploadSession.findUniqueOrThrow({
      where: { uuid: sessBUuid },
    });
    const shaB = crypto
      .createHash('sha256')
      .update(sessB.r2TempKey!)
      .digest('hex');

    // إزالة uploadId من R2 (NoSuchUpload) + عدم وجود الكائن (404) + استنفاد نافذة 24h
    r2State.multipartUploads.delete(sessB.r2UploadId!);
    const oldStart = new Date(Date.now() - 90_000 * 1000); // > 86,400s
    await prisma.mediaUploadSession.update({
      where: { id: sessB.id },
      data: {
        status: MediaUploadStatus.COMPLETING,
        completionPhase: 'COMPLETE_REQUESTED',
        completingStartedAt: oldStart,
        completingLeaseUntil: new Date(Date.now() - 5_000),
        completeRequestStartedAt: oldStart,
        lastCompleteAttemptAt: new Date(Date.now() - 2_000 * 1000),
        expectedSha256: shaB,
        verifiedPartsJson: [
          { part_number: 1, etag: '"e1"', size_bytes: 8 * 1024 * 1024 },
          { part_number: 2, etag: '"e2"', size_bytes: 2 * 1024 * 1024 },
        ],
      },
    });

    await rolledBack.directUpload.recoverStaleCompletingSessions(new Date());
    const sessBRec = await prisma.mediaUploadSession.findUniqueOrThrow({
      where: { id: sessB.id },
    });
    expect(sessBRec.status).toBe(MediaUploadStatus.RECONCILIATION_REQUIRED);

    // Probe في RECONCILIATION_REQUIRED يسمح بجلسة جديدة فقط، والـ Cancel مرفوض
    const probeRec = (await rolledBack.schoolUpload.probeSession(
      sessBUuid,
      schoolAId,
      teacherA1Id,
    )) as Record<string, unknown>;
    expect(probeRec).toMatchObject({
      status: 'RECONCILIATION_REQUIRED',
      code: 'COMPLETE_OUTCOME_LOST',
      allow_reupload_same_session: false,
      allow_new_session: true,
    });
    await expect(
      rolledBack.schoolUpload.cancelSession(sessBUuid, schoolAId, teacherA1Id),
    ).rejects.toThrow(ConflictException);

    // بعد التراجع، الجلسة الجديدة للمستخدم نفسه تُفتح على VPS_CHUNKED دون مساس بـ sessB
    const freshDtoAfterRec: InitUploadSessionDto = {
      kind: MediaKind.VIDEO,
      contentType: 'video/mp4',
      totalSizeBytes: 6_000_000,
      uploadModePreference: 'DIRECT_R2',
    };
    const freshAfterRec = (await rolledBack.schoolUpload.initSession(
      freshDtoAfterRec,
      schoolAId,
      schoolAUuid,
      { userId: teacherA1Id, role: 'TEACHER' },
    )) as Record<string, unknown>;
    expect(freshAfterRec.transport).toBeUndefined();
    expect(freshAfterRec.upload_session_uuid).not.toBe(sessBUuid);

    // إذا ظهر الكائن متأخراً: PROBE_AND_ADOPT يعتمده ويجدول TRANSCODE_VIDEO (40)
    r2State.objects.set(sessB.r2TempKey!, {
      sizeBytes: 10 * 1024 * 1024,
      etag: '"late-b"',
      sha256Hex: shaB,
      header: buildValidMp4HeaderBuffer(),
    });
    const adopted = await rolledBack.directUpload.reconcileSession(sessBUuid, {
      operatorId: 'ops-verify',
      action: 'PROBE_AND_ADOPT',
      now: new Date(),
    });
    expect(adopted.decision).toBe('ADOPTED_AFTER_RECONCILE');
    expect(adopted.sessionStatus).toBe('COMPLETED');
    expect(adopted.originalStatus).toBe('ORIGINAL_STORED');

    const assetB = await prisma.mediaAsset.findUniqueOrThrow({
      where: { id: sessB.mediaAssetId },
    });
    const transcodeB = await prisma.mediaProcessingJob.findUnique({
      where: { idempotencyKey: `TRANSCODE_VIDEO:${assetB.uuid}` },
    });
    expect(transcodeB?.priority).toBe(40);

    // ج) CLOSE_NOT_IN_R2 بعد انتهاء quietPeriod + unknownWindow: لا يحذف ولا يدرج في media_r2_orphan_cleanup
    const initC = (await enabledStack.schoolUpload.initSession(
      recMultipartDto,
      schoolAId,
      schoolAUuid,
      { userId: teacherA1Id, role: 'TEACHER' },
    )) as Record<string, unknown>;
    const sessCUuid = String(initC.upload_session_uuid);
    const sessC = await prisma.mediaUploadSession.findUniqueOrThrow({
      where: { uuid: sessCUuid },
    });
    r2State.multipartUploads.delete(sessC.r2UploadId!);
    await prisma.mediaUploadSession.update({
      where: { id: sessC.id },
      data: {
        status: MediaUploadStatus.RECONCILIATION_REQUIRED,
        completionPhase: 'COMPLETE_REQUESTED',
        completeRequestStartedAt: new Date(Date.now() - 90_000 * 1000),
        lastCompleteAttemptAt: new Date(Date.now() - 2_000 * 1000),
        expectedSha256: 'c'.repeat(64),
      },
    });

    const closed = await rolledBack.directUpload.reconcileSession(sessCUuid, {
      operatorId: 'ops-verify',
      action: 'CLOSE_NOT_IN_R2',
      now: new Date(),
    });
    expect(closed.decision).toBe('CLOSED_NOT_IN_R2');
    expect(closed.sessionStatus).toBe('FAILED');
    expect(await prisma.mediaR2OrphanCleanup.count()).toBe(0);
    expect(r2State.abortCalls).toHaveLength(0);
    expect(r2State.deleteCalls).toHaveLength(0);
  });
});
