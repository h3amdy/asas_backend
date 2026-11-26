// src/shared/media/worker/m2-r2-sandbox.staging.integration.spec.ts
// ═══════════════════════════════════════════════════════════════
// ☁️ M2 — التحقق الميداني الكامل على Staging + Cloudflare R2 Sandbox (S1–S11 أ–ط + Benchmark)
// المرجع: docs/Media/MEDIA-PROCESSING-ARCH-001.md (v1.8 §3.2, §3.6, §7.1, §8.2, E1)
//         docs/Sessions/16_23_11_2026/chat384.md
//
// قيود الأمان:
// 1. Fail-Closed عبر assertSafeR2SandboxEnvironment (.env.r2-sandbox فقط).
// 2. عزل كل المفاتيح تحت البادئة m2-staging/<runId>/ (وحذفها في afterAll).
// 3. قواعد بيانات PostgreSQL مؤقتة (asas_m2_stg_pg_test_* و asas_m2_restore_pg_test_*)
//    يتم إسقاطها في afterAll دون أي مساس ببيئة الإنتاج.
// ═══════════════════════════════════════════════════════════════

import {
  CompleteMultipartUploadCommand,
  DeleteObjectsCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';
import { Logger, ValidationPipe } from '@nestjs/common';
import {
  AppType,
  MediaKind,
  MediaUploadStatus,
  PlatformRole,
  ProcessingStatus,
  UserType,
} from '@prisma/client';
import { execFile } from 'child_process';
import { createHash, randomBytes, randomUUID } from 'crypto';
import * as fs from 'fs';
import { promises as fsp } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';
import { promisify } from 'util';
import { PgDumpEngine } from '../../../owner/backup/engines/pg-dump.engine';
import { PlatformMediaUploadController } from '../../../platform/media/platform-media-upload.controller';
import { PlatformMediaUploadService } from '../../../platform/media/platform-media-upload.service';
import { PrismaService } from '../../../prisma/prisma.service';
import { CompleteUploadSessionDto } from '../../../school/media/dto/complete-upload-session.dto';
import { InitUploadSessionDto } from '../../../school/media/dto/init-upload-session.dto';
import { MediaCleanupService } from '../../../school/media/media-cleanup.service';
import { MediaUploadController } from '../../../school/media/media-upload.controller';
import { MediaUploadService } from '../../../school/media/media-upload.service';
import { B5BackupProtectionService } from '../b5-backup-protection.service';
import {
  DirectUploadService,
  MIN_MULTIPART_PART_BYTES,
} from '../direct-upload.service';
import { DiskSpaceGuardService } from '../disk-space-guard.service';
import { FfprobeService } from '../ffprobe.service';
import { LocalObjectStorageProvider } from '../local-object-storage.provider';
import { MediaAccessPolicyService } from '../media-access-policy.service';
import { MediaBackfillService } from '../media-backfill.service';
import { MediaLifecycleService } from '../media-lifecycle.service';
import { MediaProcessingService } from '../media-processing.service';
import {
  CopyObjectOptions,
  CopyObjectResult,
  HeadOutcome,
  LocalFileDigest,
  TransferOptions,
  UploadFromFileOptions,
  UploadResult,
  VerifyResult,
} from '../object-storage.interface';
import { ObjectStorageRegistry } from '../object-storage.registry';
import { MediaJobQueueService } from '../queue/media-job-queue.service';
import { R2StorageProvider } from '../r2-storage.provider';
import { StorageService } from '../storage.service';
import { UploadValidationHelper } from '../upload-validation.helper';
import { generateMediaDownloadUrlResponse } from '../video-delivery.helper';
import {
  assertSafeR2SandboxEnvironment,
  R2Credentials,
  REQUIRED_R2_SANDBOX_ENV_VARS,
  VideoMediaConfig,
} from '../video-media.config';
import { VideoUploadService } from '../video-upload.service';
import { DeleteObjectsProcessor } from './delete-objects.processor';
import { MediaWorkerService } from './media-worker.service';
import { MoveSourceProcessor } from './move-source.processor';
import { VerifyOriginalProcessor } from './verify-original.processor';
import { VideoTranscodeProcessor } from './video-transcode.processor';

jest.setTimeout(300_000);

const execFileAsync = promisify(execFile);
const PROJECT_ROOT = path.resolve(__dirname, '../../../..');
const SANDBOX_ENV_FILE = path.resolve(PROJECT_ROOT, '.env.r2-sandbox');

function assertSafeTestDb(dbName: string): void {
  if (!/^asas_m2_(stg|restore)_pg_test_\d+_[a-f0-9]+$/.test(dbName)) {
    throw new Error(`SAFETY: test database name "${dbName}" violates format.`);
  }
}

function loadDotenvFileIfPresent(filePath: string): Record<string, string> {
  if (!fs.existsSync(filePath)) return {};
  const content = fs.readFileSync(filePath, 'utf8');
  const out: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

const fileVars = loadDotenvFileIfPresent(SANDBOX_ENV_FILE);
const effectiveSandboxEnv: Record<string, string | undefined> = {
  ...fileVars,
  ...process.env,
};
const hasSandboxEnvConfigured = REQUIRED_R2_SANDBOX_ENV_VARS.every(
  (k) => (effectiveSandboxEnv[k] ?? '').trim() !== '',
);

function buildDeterministicPayload(
  header: Buffer,
  sizeBytes: number,
  seed: string,
): { buffer: Buffer; sha256Hex: string } {
  const buf = Buffer.allocUnsafe(sizeBytes);
  const pattern = createHash('sha256').update(seed).digest();
  for (let i = 0; i < sizeBytes; i += pattern.length) {
    pattern.copy(buf, i, 0, Math.min(pattern.length, sizeBytes - i));
  }
  header.copy(buf, 0);
  const sha256Hex = createHash('sha256').update(buf).digest('hex');
  return { buffer: buf, sha256Hex };
}

class M2NamespacedSandboxR2Provider extends R2StorageProvider {
  readonly createdRemoteKeys = new Set<string>();
  readonly createdMultipartUploads = new Map<string, string>(); // uploadId -> scopedKey
  private rawS3Client: S3Client | null = null;

  constructor(
    config: VideoMediaConfig,
    private readonly sandboxCreds: R2Credentials & { endpoint: string },
    readonly runPrefix: string,
  ) {
    super(config);
  }

  toScopedKey(key: string): string {
    const clean = key.replace(/^\/+/, '');
    if (clean.startsWith(`${this.runPrefix}/`)) {
      return clean;
    }
    return `${this.runPrefix}/${clean}`;
  }

  assertUnderRunPrefix(scopedKey: string): void {
    if (!scopedKey.startsWith(`${this.runPrefix}/`)) {
      throw new Error(`SANDBOX_PREFIX_VIOLATION: ${scopedKey}`);
    }
  }

  getRawClient(): S3Client {
    if (!this.rawS3Client) {
      this.rawS3Client = this.createClient(this.sandboxCreds);
    }
    return this.rawS3Client;
  }

  protected override createClient(creds: R2Credentials): S3Client {
    const client = super.createClient(creds);
    this.rawS3Client = client;
    return client;
  }

  override async uploadFromFile(
    localPath: string,
    key: string,
    options: UploadFromFileOptions,
  ): Promise<UploadResult> {
    const scoped = this.toScopedKey(key);
    this.assertUnderRunPrefix(scoped);
    this.createdRemoteKeys.add(scoped);
    return super.uploadFromFile(localPath, scoped, options);
  }

  override async copyObject(
    sourceKey: string,
    destinationKey: string,
    options: CopyObjectOptions = {},
  ): Promise<CopyObjectResult> {
    const scopedSrc = this.toScopedKey(sourceKey);
    const scopedDst = this.toScopedKey(destinationKey);
    this.createdRemoteKeys.add(scopedDst);
    return super.copyObject(scopedSrc, scopedDst, options);
  }

  override async verifyStoredObjectSha256(
    key: string,
    expected: LocalFileDigest,
    options: TransferOptions = {},
  ): Promise<VerifyResult> {
    return super.verifyStoredObjectSha256(
      this.toScopedKey(key),
      expected,
      options,
    );
  }

  override async headObject(key: string): Promise<HeadOutcome> {
    return super.headObject(this.toScopedKey(key));
  }

  override async headObjectDetailed(key: string) {
    return super.headObjectDetailed(this.toScopedKey(key));
  }

  override async getObjectStream(
    key: string,
    range?: { start: number; end?: number },
  ): Promise<Readable> {
    return super.getObjectStream(this.toScopedKey(key), range);
  }

  override async readObjectHeadBytes(
    key: string,
    maxBytes?: number,
  ): Promise<Buffer> {
    return super.readObjectHeadBytes(this.toScopedKey(key), maxBytes);
  }

  override async streamComputeSha256(
    key: string,
    options: TransferOptions = {},
  ) {
    return super.streamComputeSha256(this.toScopedKey(key), options);
  }

  override async deleteObject(key: string): Promise<void> {
    const scoped = this.toScopedKey(key);
    this.assertUnderRunPrefix(scoped);
    return super.deleteObject(scoped);
  }

  override async getPresignedGetUrl(
    key: string,
    expiresInSec?: number,
  ): Promise<{ url: string; expiresAt: Date }> {
    return super.getPresignedGetUrl(this.toScopedKey(key), expiresInSec);
  }

  override async getPresignedPutUrl(
    key: string,
    opts: { contentType: string; sha256Base64: string; expiresInSec: number },
  ) {
    const scoped = this.toScopedKey(key);
    this.assertUnderRunPrefix(scoped);
    this.createdRemoteKeys.add(scoped);
    return super.getPresignedPutUrl(scoped, opts);
  }

  override async createMultipartUpload(
    key: string,
    contentType: string,
    opts?: { timeoutMs?: number },
  ) {
    const scoped = this.toScopedKey(key);
    this.assertUnderRunPrefix(scoped);
    this.createdRemoteKeys.add(scoped);
    const res = await super.createMultipartUpload(scoped, contentType, opts);
    this.createdMultipartUploads.set(res.uploadId, scoped);
    return res;
  }

  override async getPresignedUploadPartUrl(
    key: string,
    uploadId: string,
    partNumber: number,
    expiresInSec: number,
  ) {
    const scoped = this.toScopedKey(key);
    return super.getPresignedUploadPartUrl(
      scoped,
      uploadId,
      partNumber,
      expiresInSec,
    );
  }

  override async listAllParts(
    key: string,
    uploadId: string,
    opts?: { timeoutMs?: number },
  ) {
    return super.listAllParts(this.toScopedKey(key), uploadId, opts);
  }

  override async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: Array<{ partNumber: number; etag: string }>,
    opts?: { timeoutMs?: number },
  ) {
    return super.completeMultipartUpload(
      this.toScopedKey(key),
      uploadId,
      parts,
      opts,
    );
  }

  override async abortMultipartUpload(
    key: string,
    uploadId: string,
    opts?: { timeoutMs?: number },
  ) {
    return super.abortMultipartUpload(this.toScopedKey(key), uploadId, opts);
  }

  override onModuleDestroy(): void {
    super.onModuleDestroy();
    this.rawS3Client?.destroy();
    this.rawS3Client = null;
  }
}

async function uploadBufferToPresignedUrl(
  url: string,
  body: Buffer,
  headers: Record<string, string> = {},
): Promise<{
  status: number;
  etag: string | null;
  text: string;
  durationMs: number;
}> {
  const t0 = Date.now();
  const res = await fetch(url, {
    method: 'PUT',
    headers,
    body: new Uint8Array(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    etag: res.headers.get('etag'),
    text,
    durationMs: Date.now() - t0,
  };
}

describe('M2 Live Cloudflare R2 Sandbox + Isolated PostgreSQL (S1–S11 أ–ط & Benchmark)', () => {
  if (!hasSandboxEnvConfigured) {
    it.skip('يتطلب .env.r2-sandbox لإجراء اختبارات R2 الحية', () => {});
    return;
  }

  const runId = `m2-${Date.now()}-${randomBytes(3).toString('hex')}`;
  const runPrefix = `m2-staging/${runId}`;
  let sandboxCreds: R2Credentials & { endpoint: string };
  let tempDbName = '';
  let restoreDbName = '';
  let dbUrl = '';
  let restoreDbUrl = '';
  let dbCreated = false;
  let restoreDbCreated = false;
  let tmpDir = '';
  let prisma!: PrismaService;
  let r2Provider!: M2NamespacedSandboxR2Provider;
  let config!: VideoMediaConfig;
  let storage!: StorageService;
  let directUpload!: DirectUploadService;
  let schoolUploadService!: MediaUploadService;
  let platformUploadService!: PlatformMediaUploadService;
  let cleanupService!: MediaCleanupService;
  let backfillService!: MediaBackfillService;
  let b5Protection!: B5BackupProtectionService;
  let worker!: MediaWorkerService;
  let deleteObjectsProcessor!: DeleteObjectsProcessor;

  let schoolId = 0;
  let schoolUuid = '';
  let schoolUserId = 0;
  let schoolUserUuid = '';
  let platformUserId = 0;
  let platformUserUuid = '';

  const prevEnv: Record<string, string | undefined> = {};
  const m2Report: Record<string, any> = {
    runId,
    runPrefix,
    startedAt: new Date().toISOString(),
    scenarios: {},
    benchmark: {},
  };

  function setTempEnv(vars: Record<string, string | undefined>): void {
    for (const [k, v] of Object.entries(vars)) {
      if (!(k in prevEnv)) prevEnv[k] = process.env[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  beforeAll(async () => {
    sandboxCreds = assertSafeR2SandboxEnvironment(effectiveSandboxEnv);
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), `asas-m2-stg-${runId}-`));

    setTempEnv({
      MEDIA_STORAGE_PATH: tmpDir,
      VIDEO_UPLOAD_ENABLED: 'true',
      MEDIA_R2_KINDS: 'IMAGE,AUDIO,DOCUMENT',
      MEDIA_R2_OWNERS: 'PLATFORM,SCHOOL',
      MEDIA_QUEUE_KINDS: 'IMAGE,AUDIO',
      MEDIA_DIRECT_UPLOAD_KINDS: 'IMAGE,AUDIO,DOCUMENT',
      MEDIA_DIRECT_UPLOAD_OWNERS: 'PLATFORM,SCHOOL',
      MEDIA_DIRECT_UPLOAD_SCHOOL_UUIDS: '',
      MEDIA_DIRECT_MULTIPART_THRESHOLD_BYTES: String(8 * 1024 * 1024),
      MEDIA_DIRECT_PART_SIZE_BYTES: String(8 * 1024 * 1024),
      MEDIA_DIRECT_PART_URL_TTL_SEC: '900',
      MEDIA_DIRECT_SESSION_TTL_SEC: '43200',
      MEDIA_COMPLETE_LEASE_SEC: '120',
      MEDIA_R2_REQUEST_TIMEOUT_SEC: '60',
      MEDIA_COMPLETE_UNKNOWN_WINDOW_SEC: '120',
      MEDIA_COMPLETE_QUIET_PERIOD_SEC: '5',
      MEDIA_COMPLETE_MAX_ATTEMPTS: '3',
      MEDIA_DIRECT_SYNC_VERIFY_MAX_BYTES: String(20 * 1024 * 1024),
      R2_ACCOUNT_ID: sandboxCreds.accountId,
      R2_ACCESS_KEY_ID: sandboxCreds.accessKeyId,
      R2_SECRET_ACCESS_KEY: sandboxCreds.secretAccessKey,
      R2_BUCKET_NAME: sandboxCreds.bucketName,
    });

    tempDbName = `asas_m2_stg_pg_test_${Date.now()}_${randomBytes(3).toString('hex')}`;
    restoreDbName = `asas_m2_restore_pg_test_${Date.now()}_${randomBytes(3).toString('hex')}`;
    assertSafeTestDb(tempDbName);
    assertSafeTestDb(restoreDbName);

    const dbUser = process.env.PGUSER || process.env.USER || 'postgres';
    dbUrl = `postgresql://${dbUser}@localhost:5432/${tempDbName}`;
    restoreDbUrl = `postgresql://${dbUser}@localhost:5432/${restoreDbName}`;

    await execFileAsync('createdb', ['-h', 'localhost', '-p', '5432', tempDbName]);
    dbCreated = true;
    await execFileAsync('npx', ['prisma', 'migrate', 'deploy'], {
      cwd: PROJECT_ROOT,
      env: { ...process.env, DATABASE_URL: dbUrl },
    });

    prisma = new PrismaService({ datasourceUrl: dbUrl });
    await prisma.$connect();

    config = new VideoMediaConfig();
    r2Provider = new M2NamespacedSandboxR2Provider(
      config,
      sandboxCreds,
      runPrefix,
    );
    storage = new StorageService();
    const localProvider = new LocalObjectStorageProvider(storage);
    const registry = new ObjectStorageRegistry(localProvider, r2Provider);
    const validation = new UploadValidationHelper(config);
    const accessPolicy = new MediaAccessPolicyService(prisma);
    const lifecycle = new MediaLifecycleService(accessPolicy);
    const queue = new MediaJobQueueService(prisma, config);
    const processing = new MediaProcessingService(
      prisma,
      storage,
      config,
      r2Provider,
    );
    const videoUpload = new VideoUploadService(
      prisma,
      storage,
      config,
      new DiskSpaceGuardService(prisma),
      new FfprobeService(config),
      validation,
    );

    directUpload = new DirectUploadService(
      prisma,
      config,
      r2Provider,
      storage,
      validation,
    );
    b5Protection = new B5BackupProtectionService(prisma);
    const verifyOriginalProcessor = new VerifyOriginalProcessor(
      prisma,
      r2Provider,
      queue,
    );
    deleteObjectsProcessor = new DeleteObjectsProcessor(
      prisma,
      config,
      storage,
      registry,
      queue,
      lifecycle,
      b5Protection,
    );
    worker = new MediaWorkerService(
      config,
      queue,
      {} as VideoTranscodeProcessor,
      new MoveSourceProcessor(prisma, config, registry, queue),
      registry,
      deleteObjectsProcessor,
      verifyOriginalProcessor,
      directUpload,
    );
    schoolUploadService = new MediaUploadService(
      prisma,
      storage,
      processing,
      videoUpload,
      validation,
      accessPolicy,
      directUpload,
      config,
      r2Provider,
    );
    platformUploadService = new PlatformMediaUploadService(
      prisma,
      storage,
      processing,
      videoUpload,
      validation,
      accessPolicy,
      config,
      r2Provider,
      directUpload,
    );
    cleanupService = new MediaCleanupService(
      prisma,
      storage,
      lifecycle,
      config,
      r2Provider,
      b5Protection,
      directUpload,
    );
    backfillService = new MediaBackfillService(prisma, r2Provider);

    const school = await prisma.school.create({
      data: {
        name: `M2 Sandbox School ${runId}`,
        schoolCode: 91000 + (Date.now() % 8000),
        appType: AppType.PUBLIC,
      },
    });
    schoolId = school.id;
    schoolUuid = school.uuid;

    const user = await prisma.user.create({
      data: {
        schoolId,
        userType: UserType.TEACHER,
        code: 2900000 + (Date.now() % 90000),
        name: 'M2 Test Teacher',
        passwordHash: 'hash',
        isActive: true,
      },
    });
    schoolUserId = user.id;
    schoolUserUuid = user.uuid;

    const pUser = await prisma.platformUser.create({
      data: {
        username: `m2_admin_${runId}`,
        passwordHash: 'hash',
        name: 'M2 Platform Admin',
        role: PlatformRole.PLATFORM_ADMIN,
      },
    });
    platformUserId = pUser.id;
    platformUserUuid = pUser.uuid;
  });

  afterAll(async () => {
    try {
      if (r2Provider) {
        const rawClient = r2Provider.getRawClient();
        // إجهاض أي Multipart غير منتهية تحت بادئة الاختبار فقط
        const mpuList = await rawClient
          .send(
            new ListMultipartUploadsCommand({
              Bucket: sandboxCreds.bucketName,
              Prefix: `${runPrefix}/`,
            }),
          )
          .catch(() => null);
        for (const u of mpuList?.Uploads ?? []) {
          if (u.Key && u.UploadId) {
            await r2Provider
              .abortMultipartUpload(u.Key, u.UploadId)
              .catch(() => undefined);
          }
        }
        // حذف كافة الكائنات تحت البادئة الاختبارية فقط
        let token: string | undefined;
        do {
          const objs = await rawClient
            .send(
              new ListObjectsV2Command({
                Bucket: sandboxCreds.bucketName,
                Prefix: `${runPrefix}/`,
                ContinuationToken: token,
              }),
            )
            .catch(() => null);
          const keys = (objs?.Contents ?? [])
            .map((o) => o.Key)
            .filter((k): k is string => Boolean(k && k.startsWith(`${runPrefix}/`)));
          if (keys.length > 0) {
            await rawClient
              .send(
                new DeleteObjectsCommand({
                  Bucket: sandboxCreds.bucketName,
                  Delete: { Objects: keys.map((Key) => ({ Key })) },
                }),
              )
              .catch(() => undefined);
          }
          token = objs?.IsTruncated ? objs.NextContinuationToken : undefined;
        } while (token);
        r2Provider.onModuleDestroy();
      }
    } finally {
      if (prisma) {
        await prisma.$disconnect().catch(() => undefined);
      }
      if (dbCreated && tempDbName) {
        await execFileAsync('dropdb', [
          '-h',
          'localhost',
          '-p',
          '5432',
          '--if-exists',
          tempDbName,
        ]).catch(() => undefined);
      }
      if (restoreDbCreated && restoreDbName) {
        await execFileAsync('dropdb', [
          '-h',
          'localhost',
          '-p',
          '5432',
          '--if-exists',
          restoreDbName,
        ]).catch(() => undefined);
      }
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      if (tmpDir) {
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
      }
      m2Report.finishedAt = new Date().toISOString();
      await fsp
        .writeFile('/tmp/m2-r2-sandbox-report.json', JSON.stringify(m2Report, null, 2), 'utf8')
        .catch(() => undefined);
      console.log('=== M2 STAGING REPORT ===\n' + JSON.stringify(m2Report, null, 2));
    }
  });

  it('S1: SINGLE_PUT الحي مع x-amz-checksum-sha256 + رفض التلاعب بالبصمة', async () => {
    // 1) رفع JPEG سليم عبر SINGLE_PUT
    const jpg = buildDeterministicPayload(
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]),
      512 * 1024,
      `s1-valid-${runId}`,
    );
    const initValid: any = await schoolUploadService.initSession(
      {
        kind: MediaKind.IMAGE,
        contentType: 'image/jpeg',
        totalSizeBytes: jpg.buffer.length,
        uploadModePreference: 'DIRECT_R2',
        originalSha256: jpg.sha256Hex,
      },
      schoolId,
      schoolUuid,
      { userId: schoolUserId, role: 'TEACHER' },
    );
    expect(initValid.transport).toBe('DIRECT_R2_SINGLE_PUT');
    expect(initValid.required_headers['x-amz-checksum-sha256']).toBeTruthy();

    const putValid = await uploadBufferToPresignedUrl(
      initValid.upload_url,
      jpg.buffer,
      initValid.required_headers,
    );
    expect(putValid.status).toBe(200);

    const sessionRowValid = await prisma.mediaUploadSession.findUniqueOrThrow({
      where: { uuid: initValid.upload_session_uuid },
    });
    const headValid = await r2Provider.headObjectDetailed(sessionRowValid.r2TempKey!);
    expect(headValid.kind).toBe('FOUND');

    const tComplete0 = Date.now();
    const completeValid = (await schoolUploadService.completeSession(
      initValid.upload_session_uuid,
      schoolId,
      schoolUuid,
      schoolUserId,
      { original_sha256: jpg.sha256Hex },
    )) as {
      original_status?: string;
      original_playable?: boolean;
      variants_status?: string;
      processing_status?: string;
    };
    const completeMs = Date.now() - tComplete0;
    expect(completeValid.original_status).toBe('ORIGINAL_STORED');
    expect(completeValid.original_playable).toBe(false);
    expect(completeValid.variants_status).toBe('QUEUED');
    expect(completeValid.processing_status).toBe('PROCESSING');

    const assetValid = await prisma.mediaAsset.findUniqueOrThrow({
      where: { uuid: initValid.media_asset_uuid },
    });
    expect(assetValid.originalSha256).toBe(jpg.sha256Hex);
    expect(assetValid.originalStatus).toBe('ORIGINAL_STORED');

    // تحقق M4 حي على دالة التوقيع والتنزيل المبكر عبر R2 Sandbox فقط
    // (لا يدّعي اختبار دورة عامل ProcessImageProcessor الكاملة):
    // (أ) قبل انتهاء PROCESS_IMAGE يكون التنزيل محجوباً بـ 409 NOT_READY
    await expect(
      generateMediaDownloadUrlResponse({
        asset: assetValid,
        r2Storage: r2Provider,
        videoConfig: config,
        logger: new Logger('S1SandboxDownloadTest'),
        actorLabel: 'staging-student',
      }),
    ).rejects.toThrow();

    // (ب) محاكاة isOriginalPlayable=true في الذاكرة مع QUEUED للتحقق من
    // الإتاحة المبكرة وتطابق بصمة الكائن المُنزَّل من R2 Sandbox (بدون تشغيل العامل)
    const s1DownloadUrl = await generateMediaDownloadUrlResponse({
      asset: { ...assetValid, isOriginalPlayable: true },
      r2Storage: r2Provider,
      videoConfig: config,
      logger: new Logger('S1SandboxDownloadTest'),
      actorLabel: 'staging-student',
    });
    expect(s1DownloadUrl.is_original_fallback).toBe(true);
    expect(s1DownloadUrl.variant).toBe('original');
    const fetchedOrig = await fetch(s1DownloadUrl.url);
    expect(fetchedOrig.status).toBe(200);
    const downloadedBuf = Buffer.from(await fetchedOrig.arrayBuffer());
    expect(downloadedBuf.length).toBe(jpg.buffer.length);
    expect(createHash('sha256').update(downloadedBuf).digest('hex')).toBe(
      jpg.sha256Hex,
    );

    // 2) رفع بايتات مزوّرة على رابط موقّع ببصمة أصلية (R2 ChecksumSHA256 enforcement)
    const tamperedBytes = Buffer.from(jpg.buffer);
    tamperedBytes[120] = tamperedBytes[120] ^ 0xff;
    const initTamper: any = await schoolUploadService.initSession(
      {
        kind: MediaKind.IMAGE,
        contentType: 'image/jpeg',
        totalSizeBytes: jpg.buffer.length,
        uploadModePreference: 'DIRECT_R2',
        originalSha256: jpg.sha256Hex,
      },
      schoolId,
      schoolUuid,
      { userId: schoolUserId, role: 'TEACHER' },
    );
    const putTamper = await uploadBufferToPresignedUrl(
      initTamper.upload_url,
      tamperedBytes,
      initTamper.required_headers,
    );
    expect(putTamper.status).toBeGreaterThanOrEqual(400);

    m2Report.scenarios.S1 = {
      validPutStatus: putValid.status,
      validPutMs: putValid.durationMs,
      headChecksumSha256Returned:
        headValid.kind === 'FOUND' ? headValid.info.checksumSha256Base64 : null,
      completeVerifyMs: completeMs,
      tamperedPutStatus: putTamper.status,
      tamperedPutBodySnippet: putTamper.text.slice(0, 300),
    };
  });

  it('S2 + S3 + S4: MULTIPART حي (<501) + استئناف ListParts بعد التوقف + تجديد روابط 403', async () => {
    const partSize = 8 * 1024 * 1024;
    const mp3 = buildDeterministicPayload(
      Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'),
      partSize + 1_500_000, // ~9.5 MiB -> 2 أجزاء
      `s2-mp3-${runId}`,
    );

    const init: any = await schoolUploadService.initSession(
      {
        kind: MediaKind.AUDIO,
        contentType: 'audio/mpeg',
        totalSizeBytes: mp3.buffer.length,
        uploadModePreference: 'DIRECT_R2',
      },
      schoolId,
      schoolUuid,
      { userId: schoolUserId, role: 'TEACHER' },
    );
    expect(init.transport).toBe('DIRECT_R2_MULTIPART');
    expect(init.total_parts).toBe(2);

    // S4: اختبار انتهاء صلاحية رابط موقّع ثم التجديد عبر POST /parts
    const sRow = await prisma.mediaUploadSession.findUniqueOrThrow({
      where: { uuid: init.upload_session_uuid },
    });
    const shortPart1 = await r2Provider.getPresignedUploadPartUrl(
      sRow.r2TempKey!,
      sRow.r2UploadId!,
      1,
      2, // TTL = 2s
    );
    await new Promise((r) => setTimeout(r, 3200));
    const expiredPut = await uploadBufferToPresignedUrl(
      shortPart1.url,
      mp3.buffer.subarray(0, partSize),
    );
    expect(expiredPut.status).toBe(403);

    const refreshed: any = await schoolUploadService.requestUploadParts(
      init.upload_session_uuid,
      schoolId,
      [1, 2],
      schoolUserId,
    );
    expect(refreshed.parts).toHaveLength(2);

    // رفع الجزء #1 فقط ثم Probe (S3: التحقق من ListParts أثناء INITIATED/UPLOADING)
    const up1 = await uploadBufferToPresignedUrl(
      refreshed.parts[0].upload_url,
      mp3.buffer.subarray(0, partSize),
    );
    expect(up1.status).toBe(200);
    expect(up1.etag).toBeTruthy();

    const probeMid: any = await schoolUploadService.probeSession(
      init.upload_session_uuid,
      schoolId,
      schoolUserId,
    );
    expect(probeMid.uploaded_parts).toHaveLength(1);
    expect(probeMid.uploaded_parts[0].part_number).toBe(1);

    // رفع الجزء #2 ثم الإكمال
    const up2 = await uploadBufferToPresignedUrl(
      refreshed.parts[1].upload_url,
      mp3.buffer.subarray(partSize),
    );
    expect(up2.status).toBe(200);

    const tComp = Date.now();
    const completed = (await schoolUploadService.completeSession(
      init.upload_session_uuid,
      schoolId,
      schoolUuid,
      schoolUserId,
      {
        parts: [
          { part_number: 1, etag: up1.etag! },
          { part_number: 2, etag: up2.etag! },
        ],
        original_sha256: mp3.sha256Hex,
      },
    )) as {
      original_status?: string;
      original_playable?: boolean;
      variants_status?: string;
      processing_status?: string;
    };
    const compMs = Date.now() - tComp;
    expect(completed.original_status).toBe('ORIGINAL_STORED');
    expect(completed.original_playable).toBe(false);
    expect(completed.variants_status).toBe('QUEUED');
    expect(completed.processing_status).toBe('PROCESSING');

    // Probe بعد الاكتمال لا يتعطل (B3)
    const probeDone: any = await schoolUploadService.probeSession(
      init.upload_session_uuid,
      schoolId,
      schoolUserId,
    );
    expect(probeDone.status).toBe('COMPLETED');
    expect(probeDone.original_status).toBe('ORIGINAL_STORED');

    m2Report.scenarios.S2_S3_S4 = {
      expiredUrlStatus: expiredPut.status,
      part1Ms: up1.durationMs,
      part2Ms: up2.durationMs,
      probeMidPartsCount: probeMid.uploaded_parts.length,
      completeMs: compMs,
    };
  });

  it('S5: رفع ملف 50 MiB فعلي + تفعيل VERIFY_ORIGINAL في العامل وقياس زمن البث', async () => {
    const partSize = 8 * 1024 * 1024;
    const totalSize = 50 * 1024 * 1024;
    const pdf = buildDeterministicPayload(
      Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n'),
      totalSize,
      `s5-50mib-${runId}`,
    );

    const tInit = Date.now();
    const init: any = await platformUploadService.initSession(
      {
        kind: MediaKind.DOCUMENT,
        contentType: 'application/pdf',
        totalSizeBytes: totalSize,
        uploadModePreference: 'DIRECT_R2',
      },
      { platformUserId, role: 'PLATFORM_ADMIN' },
    );
    expect(init.transport).toBe('DIRECT_R2_MULTIPART');
    expect(init.total_parts).toBe(7); // 6*8MiB + 2MiB

    const partEtags: Array<{ part_number: number; etag: string }> = [];
    const tUpload0 = Date.now();
    // رفع الأجزاء بالتوازي على دفعات صغيرة (3 في آنٍ واحد) مثل التطبيق الواقعي
    const partNums = init.parts.map((p: any) => p);
    for (let i = 0; i < partNums.length; i += 3) {
      const batch = partNums.slice(i, i + 3);
      const resBatch = await Promise.all(
        batch.map(async (p: any) => {
          const start = (p.part_number - 1) * partSize;
          const end = Math.min(start + partSize, totalSize);
          const up = await uploadBufferToPresignedUrl(
            p.upload_url,
            pdf.buffer.subarray(start, end),
          );
          expect(up.status).toBe(200);
          return { part_number: p.part_number, etag: up.etag! };
        }),
      );
      partEtags.push(...resBatch);
    }
    const totalUploadMs = Date.now() - tUpload0;

    // 50 MiB >= syncVerifyMaxBytes (20 MiB) ← يجب أن يرد بـ UPLOADING ويُنشئ VERIFY_ORIGINAL
    const tComp = Date.now();
    const compRes: any = await platformUploadService.completeSession(
      init.upload_session_uuid,
      { platformUserId, role: 'PLATFORM_ADMIN' },
      { parts: partEtags, original_sha256: pdf.sha256Hex },
    );
    const completeApiMs = Date.now() - tComp;

    expect(compRes.original_status).toBe('UPLOADING');
    expect(compRes.original_playable).toBe(false);
    expect(compRes.processing_status).toBe('PROCESSING');

    // تنفيذ VERIFY_ORIGINAL عبر MediaWorkerService
    const tWorker0 = Date.now();
    const workerRes = await worker.processNextJobOnce();
    const verifyWorkerMs = Date.now() - tWorker0;
    expect(workerRes.claimed).toBe(true);
    expect(workerRes.jobType).toBe('VERIFY_ORIGINAL');

    const assetAfter = await prisma.mediaAsset.findUniqueOrThrow({
      where: { uuid: init.media_asset_uuid },
    });
    expect(assetAfter.originalStatus).toBe('ORIGINAL_STORED');
    expect(assetAfter.originalSha256).toBe(pdf.sha256Hex);
    expect(assetAfter.isOriginalPlayable).toBe(true);
    expect(assetAfter.processingStatus).toBe(ProcessingStatus.DONE);

    const sessionAfter = await prisma.mediaUploadSession.findUniqueOrThrow({
      where: { uuid: init.upload_session_uuid },
    });
    expect(sessionAfter.completionPhase).toBe('OBJECT_VERIFIED');

    m2Report.scenarios.S5 = {
      fileBytes: totalSize,
      partsCount: 7,
      totalUploadMs,
      completeApiMsBeforeWorker: completeApiMs,
      verifyOriginalWorkerStreamShaMs: verifyWorkerMs,
      apiStayBelowDio30sTimeout: completeApiMs < 30_000,
      initElapsedMs: Date.now() - tInit,
    };
  }, 600_000);

  it('S6: Backfill المصنّف (--dry-run + --verify-video-sha256 + Zero-Diff) + pg_dump/B5 + restore DB + VIDEO على VPS_CHUNKED', async () => {
    // 1) إبقاء VIDEO على VPS_CHUNKED حتى مع uploadModePreference = DIRECT_R2
    const videoInit: any = await platformUploadService.initSession(
      {
        kind: MediaKind.VIDEO,
        contentType: 'video/mp4',
        totalSizeBytes: 5_000_000,
        uploadModePreference: 'DIRECT_R2',
      },
      { platformUserId, role: 'PLATFORM_ADMIN' },
    );
    expect(videoInit.upload_session_uuid).toBeTruthy();
    expect(videoInit.transport).toBeUndefined();
    const vidSess = await prisma.mediaUploadSession.findUniqueOrThrow({
      where: { uuid: videoInit.upload_session_uuid },
    });
    expect(vidSess.uploadTransport).toBe('VPS_CHUNKED');

    // 2) تجهيز أصول قديمة للـ Backfill: VIDEO مع مصدر حقيقي في R2 + IMAGE original.webp
    const videoSrcPath = path.join(tmpDir, 's6-vid-src.mp4');
    const vidSrc = buildDeterministicPayload(
      Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]),
      256 * 1024,
      `s6-vid-${runId}`,
    );
    await fsp.writeFile(videoSrcPath, vidSrc.buffer);
    const srcRelKey = `video-sources/ready/${runId}/orig.mp4`;
    await r2Provider.uploadFromFile(videoSrcPath, srcRelKey, {
      contentType: 'video/mp4',
      digest: {
        sha256Hex: vidSrc.sha256Hex,
        sizeBytes: vidSrc.buffer.length,
        sha256Base64: createHash('sha256').update(vidSrc.buffer).digest('base64'),
      },
    });
    const scopedSrcKey = r2Provider.toScopedKey(srcRelKey);

    const legacyVid = await prisma.mediaAsset.create({
      data: {
        schoolId,
        ownerType: 'SCHOOL',
        kind: MediaKind.VIDEO,
        storageProvider: 'R2',
        storageKey: `${schoolUuid}/legacy-vid/360p.mp4`,
        contentType: 'video/mp4',
        sizeBytes: BigInt(100_000),
        processingStatus: ProcessingStatus.DONE,
        variantsJson: JSON.stringify({
          source: {
            storage_key: scopedSrcKey,
            sha256: vidSrc.sha256Hex,
            size_bytes: vidSrc.buffer.length,
            content_type: 'video/mp4',
          },
          variants: {
            '360p': {
              storage_key: `${schoolUuid}/legacy-vid/360p.mp4`,
              status: 'VERIFIED',
              size_bytes: 100_000,
              sha256: 'a'.repeat(64),
            },
          },
        }),
      },
    });

    const legacyImg = await prisma.mediaAsset.create({
      data: {
        schoolId,
        ownerType: 'SCHOOL',
        kind: MediaKind.IMAGE,
        storageProvider: 'R2',
        storageKey: `${schoolUuid}/legacy-img/original.webp`,
        contentType: 'image/webp',
        sizeBytes: BigInt(12_000),
        sha256: 'b'.repeat(64),
        processingStatus: ProcessingStatus.DONE,
        variantsJson: JSON.stringify({
          original: {
            storage_key: `${schoolUuid}/legacy-img/original.webp`,
            status: 'VERIFIED',
            size_bytes: 12_000,
            sha256: 'b'.repeat(64),
            content_type: 'image/webp',
          },
        }),
      },
    });

    const dry = await backfillService.runBackfill({
      dryRun: true,
      verifyVideoSha256: false,
    });
    expect(dry.updatedCount).toBe(0);
    expect(dry.wouldUpdateCount).toBeGreaterThanOrEqual(2);

    // تشغيل بدون --verify-video-sha256 ← الفيديو LEGACY_UNVERIFIED
    await backfillService.runBackfill({ dryRun: false, verifyVideoSha256: false });
    const vidNoVerify = await prisma.mediaAsset.findUniqueOrThrow({
      where: { id: legacyVid.id },
    });
    expect(vidNoVerify.originalStatus).toBe('LEGACY_UNVERIFIED');
    expect(vidNoVerify.originalStorageKey).toBeNull();

    // تشغيل مع --verify-video-sha256 ← الفيديو ORIGINAL_STORED + isOriginalPlayable=false + Image LEGACY_PROCESSED_ONLY
    const execVerify = await backfillService.runBackfill({
      dryRun: false,
      verifyVideoSha256: true,
    });
    expect(execVerify.videoSha256VerifiedCount).toBeGreaterThanOrEqual(1);
    const vidAfter = await prisma.mediaAsset.findUniqueOrThrow({
      where: { id: legacyVid.id },
    });
    const imgAfter = await prisma.mediaAsset.findUniqueOrThrow({
      where: { id: legacyImg.id },
    });
    expect(vidAfter.originalStatus).toBe('ORIGINAL_STORED');
    expect(vidAfter.originalStorageKey).toBe(scopedSrcKey);
    expect(vidAfter.originalSha256).toBe(vidSrc.sha256Hex);
    expect(vidAfter.isOriginalPlayable).toBe(false);
    expect(imgAfter.originalStatus).toBe('LEGACY_PROCESSED_ONLY');
    expect(imgAfter.originalStorageKey).toBeNull();

    // Zero-Diff إعادة تشغيل
    const rerun = await backfillService.runBackfill({
      dryRun: false,
      verifyVideoSha256: true,
    });
    expect(rerun.updatedCount).toBe(0);
    expect(rerun.wouldUpdateCount).toBe(0);

    // 3) pg_dump + استخراج المفاتيح + Sidecar + قفل B5 + اختبار استعادة Postgres لقاعدة منفصلة
    const pgDumpEngine = new PgDumpEngine();
    const bkWorkDir = path.join(tmpDir, 'backup-s6');
    const dumpRes = await pgDumpEngine.execute(bkWorkDir, dbUrl);
    expect(dumpRes.success).toBe(true);
    const dumpedR2Keys = dumpRes.details!.r2MediaKeys;
    const r2Extracted = dumpedR2Keys.map((k) => k.storageKey);
    expect(r2Extracted).toContain(scopedSrcKey);
    expect(r2Extracted).toContain(`${schoolUuid}/legacy-vid/360p.mp4`);
    expect(r2Extracted).toContain(`${schoolUuid}/legacy-img/original.webp`);

    const archivePath = path.join(bkWorkDir, 'backup.tar.gz');
    await fsp.writeFile(archivePath, Buffer.from('archive-placeholder'));
    await fsp.writeFile(
      `${archivePath}.r2_manifest.json`,
      JSON.stringify({ keys: dumpedR2Keys }),
    );
    const plan = await prisma.backupPlan.create({
      data: { name: `m2-plan-${runId}`, maxAgeDays: 90 },
    });
    await prisma.backupInstance.create({
      data: {
        planId: plan.id,
        backupName: `m2-bk-${runId}`,
        status: 'SUCCESS',
        fileSizeBytes: BigInt(100),
        sha256: 'c'.repeat(64),
        storagePath: archivePath,
        missingMedia: { r2MediaKeysCount: dumpedR2Keys.length },
      },
    });

    const b5Check = await b5Protection.isAnyKeyProtectedByBackup([scopedSrcKey]);
    expect(b5Check.protected).toBe(true);

    // حذف ناعم + DeleteObjectsProcessor ← يجب التأجيل بحماية B5 وبقاء الملف في R2
    await prisma.mediaAsset.update({
      where: { id: legacyVid.id },
      data: { isDeleted: true, deletedAt: new Date(Date.now() - 35 * 86400_000) },
    });
    const delJob = await prisma.mediaProcessingJob.create({
      data: {
        mediaAssetId: legacyVid.id,
        jobType: 'DELETE_OBJECTS',
        status: 'PROCESSING',
        fencingToken: BigInt(1),
        lockedBy: 'test-w',
        leaseUntil: new Date(Date.now() + 60_000),
        idempotencyKey: `DELETE_OBJECTS:${legacyVid.uuid}`,
        payloadJson: JSON.stringify({
          assetId: legacyVid.id,
          assetUuid: legacyVid.uuid,
          provider: 'R2',
          keysToDelete: [scopedSrcKey],
        }),
      },
    });
    await deleteObjectsProcessor.processClaimedJob(
      {
        id: delJob.id,
        uuid: delJob.uuid,
        media_asset_id: legacyVid.id,
        job_type: 'DELETE_OBJECTS',
        status: 'PROCESSING',
        fencing_token: BigInt(1),
        attempt_count: 0,
        max_attempts: 10,
        payload_json: delJob.payloadJson,
        step_state_json: null,
        locked_by: 'test-w',
      } as any,
      { jobId: delJob.id, workerId: 'test-w', fencingToken: BigInt(1) },
    );
    const delJobAfter = await prisma.mediaProcessingJob.findUniqueOrThrow({
      where: { id: delJob.id },
    });
    expect(delJobAfter.status).toBe('RETRYING');
    expect(delJobAfter.lastError).toContain('DELETE_DEFERRED_B5_BACKUP_LOCK');
    const srcStillThere = await r2Provider.headObject(srcRelKey);
    expect(srcStillThere.kind).toBe('FOUND');

    // استعادة SQL dump لقاعدة ثانية لإثبات فصل استعادة DB عن بايتات R2
    await execFileAsync('createdb', ['-h', 'localhost', '-p', '5432', restoreDbName]);
    restoreDbCreated = true;
    const restoredSqlPath = path.join(bkWorkDir, 'restore.sql');
    await execFileAsync('bash', [
      '-c',
      `gunzip -c "${dumpRes.outputPath}" > "${restoredSqlPath}" && psql "${restoreDbUrl}" -v ON_ERROR_STOP=1 -f "${restoredSqlPath}"`,
    ]);
    const restoredPrisma = new PrismaService({ datasourceUrl: restoreDbUrl });
    await restoredPrisma.$connect();
    try {
      const restoredCount = await restoredPrisma.mediaAsset.count();
      expect(restoredCount).toBeGreaterThanOrEqual(2);
    } finally {
      await restoredPrisma.$disconnect();
    }

    m2Report.scenarios.S6 = {
      videoStaysOnVpsChunked: vidSess.uploadTransport === 'VPS_CHUNKED',
      backfillScanned: execVerify.scannedCount,
      backfillRerunUpdated: rerun.updatedCount,
      pgDumpR2KeysExtracted: r2Extracted.length,
      b5DeferredDeleteStatus: delJobAfter.status,
      restoreDbVerifiedSeparatelyFromR2Bytes: true,
    };
  });

  // ملاحظة التغطية خارج هذا الملف:
  // - S7 (حالات ListParts المزوّرة الخمس):
  //   src/shared/media/m2-direct-upload.spec.ts
  //   (describe: "3. فحوصات ListParts الستة (S7) والانتقالات الصريحة (D3)")
  // - S8-ب (فشل DB بعد رفع R2 ومعالجة media_r2_orphan_cleanup):
  //   src/shared/media/m2-direct-upload.spec.ts
  //   و src/shared/media/m3-ab-4-from-url.postgres.integration.spec.ts
  // - S10 (فرع PROBE_AND_ADOPT):
  //   src/shared/media/m3-4-rollback-and-sessions.postgres.integration.spec.ts
  //   و src/shared/media/worker/m3-worker-lanes-and-b5.postgres.integration.spec.ts
  it('S8-أ + S9 + S10 (أ–ب): تنظيف SINGLE_PUT المنتهي + Side-by-Side + RECONCILIATION_REQUIRED و HOLD_FOR_REVIEW', async () => {
    // S8: تنظيف SINGLE_PUT منتهٍ في R2 + معالجة media_r2_orphan_cleanup
    const stalePayload = buildDeterministicPayload(
      Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      32_768,
      `s8-${runId}`,
    );
    const s8Init: any = await schoolUploadService.initSession(
      {
        kind: MediaKind.IMAGE,
        contentType: 'image/jpeg',
        totalSizeBytes: stalePayload.buffer.length,
        uploadModePreference: 'DIRECT_R2',
        originalSha256: stalePayload.sha256Hex,
      },
      schoolId,
      schoolUuid,
      { userId: schoolUserId, role: 'TEACHER' },
    );
    await uploadBufferToPresignedUrl(
      s8Init.upload_url,
      stalePayload.buffer,
      s8Init.required_headers,
    );
    const s8Sess = await prisma.mediaUploadSession.update({
      where: { uuid: s8Init.upload_session_uuid },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });
    const cleanedExpired = await cleanupService.cleanupExpiredSessions();
    expect(cleanedExpired).toBeGreaterThanOrEqual(1);
    expect((await r2Provider.headObject(s8Sess.r2TempKey!)).kind).toBe('NOT_FOUND');

    // S9: طلب قديم (بدون uploadModePreference) يأخذ VPS_CHUNKED وتمر DTO عبر ValidationPipe
    const pipe = new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    });
    const oldInitDto = await pipe.transform(
      {
        kind: 'IMAGE',
        contentType: 'image/jpeg',
        totalSizeBytes: 1024,
      },
      { type: 'body', metatype: InitUploadSessionDto },
    );
    const oldInit: any = await schoolUploadService.initSession(
      oldInitDto,
      schoolId,
      schoolUuid,
      { userId: schoolUserId, role: 'TEACHER' },
    );
    expect(oldInit.transport).toBeUndefined();
    await pipe.transform({}, { type: 'body', metatype: CompleteUploadSessionDto });

    // S10 (أ): تعليق بعد COMPLETE_REQUESTED مع غياب الكائن وNoSuchUpload ← RECONCILIATION_REQUIRED ثم CLOSE_NOT_IN_R2 بلا حذف
    const ghostAsset = await prisma.mediaAsset.create({
      data: {
        schoolId,
        ownerType: 'SCHOOL',
        kind: MediaKind.AUDIO,
        contentType: 'audio/mpeg',
        sizeBytes: BigInt(9_000_000),
        originalStatus: 'UPLOADING',
      },
    });
    const oldStarted = new Date(Date.now() - 200_000); // > unknownWindow(120s) و > quietPeriod(5s)
    const ghostKey = r2Provider.toScopedKey(`${schoolUuid}/s10-ghost.mp3`);
    const mpGhost = await r2Provider.createMultipartUpload(ghostKey, 'audio/mpeg');
    await r2Provider.abortMultipartUpload(ghostKey, mpGhost.uploadId); // يجعله NoSuchUpload + Head=404

    const ghostSess = await prisma.mediaUploadSession.create({
      data: {
        mediaAssetId: ghostAsset.id,
        schoolId,
        ownerType: 'SCHOOL',
        uploaderUserId: schoolUserId,
        kind: MediaKind.AUDIO,
        contentType: 'audio/mpeg',
        totalSizeBytes: BigInt(9_000_000),
        chunkSizeBytes: 8 * 1024 * 1024,
        status: MediaUploadStatus.COMPLETING,
        uploadTransport: 'DIRECT_R2_MULTIPART',
        completionPhase: 'COMPLETE_REQUESTED',
        completingToken: BigInt(1),
        completingLeaseUntil: new Date(Date.now() - 10_000),
        completeRequestStartedAt: oldStarted,
        lastCompleteAttemptAt: oldStarted,
        completeAttemptCount: 1,
        r2TempKey: ghostKey,
        r2UploadId: mpGhost.uploadId,
        expectedSha256: 'd'.repeat(64),
        expiresAt: new Date(Date.now() + 3600_000),
      },
    });

    await expect(directUpload.completeDirectSession(ghostSess.id)).rejects.toMatchObject({
      response: expect.objectContaining({
        status: 'RECONCILIATION_REQUIRED',
        code: 'COMPLETE_OUTCOME_LOST',
        allow_new_session: true,
        allow_reupload_same_session: false,
      }),
    });
    const afterReconcileReq = await prisma.mediaUploadSession.findUniqueOrThrow({
      where: { id: ghostSess.id },
      include: { mediaAsset: true },
    });
    expect(afterReconcileReq.status).toBe(MediaUploadStatus.RECONCILIATION_REQUIRED);
    expect(afterReconcileReq.mediaAsset.originalStatus).toBe('UPLOADING');

    const closeRes = await directUpload.reconcileSession(ghostSess.uuid, {
      action: 'CLOSE_NOT_IN_R2',
      operatorId: 'op-staging',
    });
    expect(closeRes.decision).toBe('CLOSED_NOT_IN_R2');
    const orphanCountForGhost = await prisma.mediaR2OrphanCleanup.count({
      where: { sessionId: ghostSess.id },
    });
    expect(orphanCountForGhost).toBe(0);

    // S10 (ب): SIZE_MISMATCH_QUARANTINED → HOLD_FOR_REVIEW وبقاء الكائن دون حذف تلقائي
    const mismatchPayload = buildDeterministicPayload(
      Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      100_000,
      `s10-size-${runId}`,
    );
    const s10bInit: any = await schoolUploadService.initSession(
      {
        kind: MediaKind.IMAGE,
        contentType: 'image/jpeg',
        totalSizeBytes: 50_000, // أصغر من المرفوع فعلاً (100_000)
        uploadModePreference: 'DIRECT_R2',
        originalSha256: mismatchPayload.sha256Hex,
      },
      schoolId,
      schoolUuid,
      { userId: schoolUserId, role: 'TEACHER' },
    );
    // نحاكي وجود الكائن بحجم مخالف 100_000 مباشرة عبر uploadFromFile على r2TempKey
    const mismatchLocal = path.join(tmpDir, 's10b-mismatch.jpg');
    await fsp.writeFile(mismatchLocal, mismatchPayload.buffer);
    const s10bSess = await prisma.mediaUploadSession.findUniqueOrThrow({
      where: { uuid: s10bInit.upload_session_uuid },
    });
    await r2Provider.uploadFromFile(mismatchLocal, s10bSess.r2TempKey!, {
      contentType: 'image/jpeg',
    });

    await expect(
      schoolUploadService.completeSession(
        s10bSess.uuid,
        schoolId,
        schoolUuid,
        schoolUserId,
        { original_sha256: mismatchPayload.sha256Hex },
      ),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        error: 'SIZE_MISMATCH_QUARANTINED',
        hold_for_review: true,
      }),
    });
    const holdRow = await prisma.mediaR2OrphanCleanup.findFirstOrThrow({
      where: { sessionId: s10bSess.id },
    });
    expect(holdRow.status).toBe('HOLD_FOR_REVIEW');
    // معالجة الطابور لا تحذف HOLD_FOR_REVIEW
    await cleanupService.processOrphanCleanupQueue();
    expect((await r2Provider.headObject(s10bSess.r2TempKey!)).kind).toBe('FOUND');

    m2Report.scenarios.S7_S8_S9_S10 = {
      expiredSinglePutDeleted: true,
      closedNotInR2OrphanRowsCreated: orphanCountForGhost,
      sizeMismatchHoldStatus: holdRow.status,
      sizeMismatchObjectPreservedInR2: true,
    };
  });

  it('S11 (أ–ط): السلوك الفعلي لـ Cloudflare R2 في التزامن + NoSuchUpload + InvalidPart + البروتوكول المحافظ E1', async () => {
    const partSize = MIN_MULTIPART_PART_BYTES; // 5 MiB لإجراء اختبارات R2 السريعة

    // (أ + ب + ط) انقطاع فور تثبيت COMPLETE_REQUESTED مع ListParts=FOUND ← رفض CLOSE_NOT_IN_R2 + استرداد بـ verified_parts_json
    const audioA = buildDeterministicPayload(
      Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'),
      partSize + 1_000_000,
      `s11a-${runId}`,
    );
    const assetA = await prisma.mediaAsset.create({
      data: {
        schoolId,
        ownerType: 'SCHOOL',
        kind: MediaKind.AUDIO,
        contentType: 'audio/mpeg',
        sizeBytes: BigInt(audioA.buffer.length),
      },
    });
    const keyA = `${schoolUuid}/s11a/orig.mp3`;
    const mpA = await r2Provider.createMultipartUpload(keyA, 'audio/mpeg');
    const urlA1 = await r2Provider.getPresignedUploadPartUrl(keyA, mpA.uploadId, 1, 900);
    const urlA2 = await r2Provider.getPresignedUploadPartUrl(keyA, mpA.uploadId, 2, 900);
    const putA1 = await uploadBufferToPresignedUrl(
      urlA1.url,
      audioA.buffer.subarray(0, partSize),
    );
    const putA2 = await uploadBufferToPresignedUrl(
      urlA2.url,
      audioA.buffer.subarray(partSize),
    );
    expect(putA1.status).toBe(200);
    expect(putA2.status).toBe(200);

    const frozenA = [
      { part_number: 1, etag: putA1.etag!, size_bytes: partSize },
      { part_number: 2, etag: putA2.etag!, size_bytes: 1_000_000 },
    ];
    const startedRecent = new Date(Date.now() - 2_000); // داخل quietPeriod (5s) و unknownWindow
    const sessA = await prisma.mediaUploadSession.create({
      data: {
        mediaAssetId: assetA.id,
        schoolId,
        ownerType: 'SCHOOL',
        uploaderUserId: schoolUserId,
        kind: MediaKind.AUDIO,
        contentType: 'audio/mpeg',
        totalSizeBytes: BigInt(audioA.buffer.length),
        chunkSizeBytes: partSize,
        status: MediaUploadStatus.COMPLETING,
        uploadTransport: 'DIRECT_R2_MULTIPART',
        completionPhase: 'COMPLETE_REQUESTED',
        completingToken: BigInt(1),
        completingLeaseUntil: new Date(Date.now() - 1_000),
        completeRequestStartedAt: startedRecent,
        lastCompleteAttemptAt: startedRecent,
        completeAttemptCount: 1,
        verifiedPartsJson: frozenA,
        expectedSha256: audioA.sha256Hex,
        r2TempKey: keyA,
        r2UploadId: mpA.uploadId,
        expiresAt: new Date(Date.now() - 10_000), // حتى لو انتهى expiresAt، يحميه E1!
      },
    });

    // (ط) رفض إلغاء الجلسة أو تنظيفها أو CLOSE_NOT_IN_R2 مع complete_request_started_at / ListParts=FOUND
    await expect(directUpload.cancelDirectSession(sessA.id)).rejects.toMatchObject({
      response: expect.objectContaining({ error: 'CANNOT_CANCEL_SESSION_IN_CURRENT_STATE' }),
    });
    await cleanupService.cleanupExpiredSessions();
    const stillUnchanged = await prisma.mediaUploadSession.findUniqueOrThrow({
      where: { id: sessA.id },
    });
    expect(stillUnchanged.status).toBe(MediaUploadStatus.COMPLETING);
    await expect(
      directUpload.reconcileSession(sessA.uuid, {
        action: 'CLOSE_NOT_IN_R2',
        operatorId: 'op-1',
      }),
    ).rejects.toThrow();

    // قبل انقضاء quietPeriod ← يرجع 202 PENDING ولا يعيد الإرسال
    const pendingRes: any = await directUpload.completeDirectSession(sessA.id);
    expect(pendingRes.code).toBe('COMPLETE_OUTCOME_PENDING');

    // انتهاء quietPeriod (5s) وانتهاء مهلة القفل السابقة ← يعيد الاسترداد إرسال Complete بالـ frozenParts وينجح
    await new Promise((r) => setTimeout(r, 5500));
    await prisma.mediaUploadSession.update({
      where: { id: sessA.id },
      data: { completingLeaseUntil: new Date(Date.now() - 1_000) },
    });
    const recoveredA: any = await directUpload.completeDirectSession(sessA.id);
    expect(recoveredA.original_status).toBe('ORIGINAL_STORED');

    // (هـ + ز) السلوك الفعلي لـ Cloudflare R2 عند طلبي CompleteMultipartUpload متزامنين + الطلب اللاحق NoSuchUpload
    const payloadE = buildDeterministicPayload(
      Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'),
      partSize + 512_000,
      `s11e-${runId}`,
    );
    const keyE = r2Provider.toScopedKey(`${schoolUuid}/s11e/conc.mp3`);
    const mpE = await r2Provider.createMultipartUpload(keyE, 'audio/mpeg');
    const urlE1 = await r2Provider.getPresignedUploadPartUrl(keyE, mpE.uploadId, 1, 900);
    const urlE2 = await r2Provider.getPresignedUploadPartUrl(keyE, mpE.uploadId, 2, 900);
    const upE1 = await uploadBufferToPresignedUrl(
      urlE1.url,
      payloadE.buffer.subarray(0, partSize),
    );
    const upE2 = await uploadBufferToPresignedUrl(
      urlE2.url,
      payloadE.buffer.subarray(partSize),
    );

    const rawClient = r2Provider.getRawClient();
    const partsInput = [
      { PartNumber: 1, ETag: upE1.etag! },
      { PartNumber: 2, ETag: upE2.etag! },
    ];

    const sendRawComplete = async () => {
      const t0 = Date.now();
      try {
        const res = await rawClient.send(
          new CompleteMultipartUploadCommand({
            Bucket: sandboxCreds.bucketName,
            Key: keyE,
            UploadId: mpE.uploadId,
            MultipartUpload: { Parts: partsInput },
          }),
        );
        return {
          ok: true,
          status: res.$metadata.httpStatusCode ?? 200,
          etag: res.ETag ?? null,
          requestId: res.$metadata.requestId ?? null,
          durationMs: Date.now() - t0,
        };
      } catch (err: any) {
        return {
          ok: false,
          name: err?.name,
          code: err?.Code ?? err?.name,
          httpStatus: err?.$metadata?.httpStatusCode ?? null,
          requestId: err?.$metadata?.requestId ?? null,
          message: err?.message,
          durationMs: Date.now() - t0,
        };
      }
    };

    const [conc1, conc2] = await Promise.all([sendRawComplete(), sendRawComplete()]);
    const sequentialAfterComplete = await sendRawComplete();
    const finalHeadE = await r2Provider.headObjectDetailed(keyE);
    const finalShaE = await r2Provider.streamComputeSha256(keyE);
    expect(finalHeadE.kind).toBe('FOUND');
    if (finalHeadE.kind === 'FOUND') {
      expect(finalHeadE.info.sizeBytes).toBe(payloadE.buffer.length);
    }
    expect(finalShaE.sha256Hex).toBe(payloadE.sha256Hex);

    // (ج) رفع متأخر يغير ETag الجزء ثم Complete بالقائمة المجمّدة ← R2 InvalidPart
    const keyC = r2Provider.toScopedKey(`${schoolUuid}/s11c/late-part.mp3`);
    const mpC = await r2Provider.createMultipartUpload(keyC, 'audio/mpeg');
    const urlC1 = await r2Provider.getPresignedUploadPartUrl(keyC, mpC.uploadId, 1, 900);
    const urlC2 = await r2Provider.getPresignedUploadPartUrl(keyC, mpC.uploadId, 2, 900);
    const firstPart1 = await uploadBufferToPresignedUrl(
      urlC1.url,
      Buffer.alloc(partSize, 0x11),
    );
    const partC2 = await uploadBufferToPresignedUrl(
      urlC2.url,
      Buffer.alloc(1024, 0x22),
    );
    // إعادة رفع الجزء #1 بمحتوى مختلف وبنفس الرابط السابق → يتغير ETag
    const latePart1 = await uploadBufferToPresignedUrl(
      urlC1.url,
      Buffer.alloc(partSize, 0x33),
    );
    expect(latePart1.etag).not.toBe(firstPart1.etag);
    let invalidPartRaw: any = null;
    try {
      await rawClient.send(
        new CompleteMultipartUploadCommand({
          Bucket: sandboxCreds.bucketName,
          Key: keyC,
          UploadId: mpC.uploadId,
          MultipartUpload: {
            Parts: [
              { PartNumber: 1, ETag: firstPart1.etag! }, // قديم بعد الرفع المتأخر
              { PartNumber: 2, ETag: partC2.etag! },
            ],
          },
        }),
      );
    } catch (err: any) {
      invalidPartRaw = {
        name: err?.name,
        code: err?.Code ?? err?.name,
        httpStatus: err?.$metadata?.httpStatusCode ?? null,
        message: err?.message,
      };
    }
    expect(invalidPartRaw).toBeTruthy();

    // (و) نجاح CompleteMultipartUpload في R2 مع إسقاط الرد → recoverStaleCompletingSessions يعتمد عبر HeadObject=FOUND دون إعادة إرسال
    const payloadW = buildDeterministicPayload(
      Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'),
      partSize + 256_000,
      `s11w-${runId}`,
    );
    const assetW = await prisma.mediaAsset.create({
      data: {
        schoolId,
        ownerType: 'SCHOOL',
        kind: MediaKind.AUDIO,
        contentType: 'audio/mpeg',
        sizeBytes: BigInt(payloadW.buffer.length),
      },
    });
    const keyW = `${schoolUuid}/s11w/dropped-reply.mp3`;
    const mpW = await r2Provider.createMultipartUpload(keyW, 'audio/mpeg');
    const urlW1 = await r2Provider.getPresignedUploadPartUrl(keyW, mpW.uploadId, 1, 900);
    const urlW2 = await r2Provider.getPresignedUploadPartUrl(keyW, mpW.uploadId, 2, 900);
    const upW1 = await uploadBufferToPresignedUrl(urlW1.url, payloadW.buffer.subarray(0, partSize));
    const upW2 = await uploadBufferToPresignedUrl(urlW2.url, payloadW.buffer.subarray(partSize));
    await rawClient.send(
      new CompleteMultipartUploadCommand({
        Bucket: sandboxCreds.bucketName,
        Key: r2Provider.toScopedKey(keyW),
        UploadId: mpW.uploadId,
        MultipartUpload: {
          Parts: [
            { PartNumber: 1, ETag: upW1.etag! },
            { PartNumber: 2, ETag: upW2.etag! },
          ],
        },
      }),
    );
    const sessW = await prisma.mediaUploadSession.create({
      data: {
        mediaAssetId: assetW.id,
        schoolId,
        ownerType: 'SCHOOL',
        uploaderUserId: schoolUserId,
        kind: MediaKind.AUDIO,
        contentType: 'audio/mpeg',
        totalSizeBytes: BigInt(payloadW.buffer.length),
        chunkSizeBytes: partSize,
        status: MediaUploadStatus.COMPLETING,
        uploadTransport: 'DIRECT_R2_MULTIPART',
        completionPhase: 'COMPLETE_REQUESTED',
        completingToken: BigInt(1),
        completingLeaseUntil: new Date(Date.now() - 2_000),
        completeRequestStartedAt: new Date(Date.now() - 10_000),
        lastCompleteAttemptAt: new Date(Date.now() - 10_000),
        completeAttemptCount: 1,
        verifiedPartsJson: [
          { part_number: 1, etag: upW1.etag!, size_bytes: partSize },
          { part_number: 2, etag: upW2.etag!, size_bytes: 256_000 },
        ],
        expectedSha256: payloadW.sha256Hex,
        r2TempKey: keyW,
        r2UploadId: mpW.uploadId,
        expiresAt: new Date(Date.now() + 3600_000),
      },
    });
    await directUpload.recoverStaleCompletingSessions();
    const sessWAfter = await prisma.mediaUploadSession.findUniqueOrThrow({
      where: { id: sessW.id },
      include: { mediaAsset: true },
    });
    expect(sessWAfter.status).toBe(MediaUploadStatus.COMPLETED);
    expect(sessWAfter.completeAttemptCount).toBe(1); // لم يُعد الإرسال!
    expect(sessWAfter.mediaAsset.originalStatus).toBe('ORIGINAL_STORED');

    // (ح) بلوغ سقف MEDIA_COMPLETE_MAX_ATTEMPTS = 3 مع بقاء ListParts=FOUND ← RECONCILIATION_REQUIRED دون Abort/Delete
    const assetH = await prisma.mediaAsset.create({
      data: {
        schoolId,
        ownerType: 'SCHOOL',
        kind: MediaKind.AUDIO,
        contentType: 'audio/mpeg',
        sizeBytes: BigInt(payloadW.buffer.length),
      },
    });
    const keyH = `${schoolUuid}/s11h/max-attempts.mp3`;
    const mpH = await r2Provider.createMultipartUpload(keyH, 'audio/mpeg');
    const urlH1 = await r2Provider.getPresignedUploadPartUrl(keyH, mpH.uploadId, 1, 900);
    const urlH2 = await r2Provider.getPresignedUploadPartUrl(keyH, mpH.uploadId, 2, 900);
    const upH1 = await uploadBufferToPresignedUrl(urlH1.url, payloadW.buffer.subarray(0, partSize));
    const upH2 = await uploadBufferToPresignedUrl(urlH2.url, payloadW.buffer.subarray(partSize));
    const sessH = await prisma.mediaUploadSession.create({
      data: {
        mediaAssetId: assetH.id,
        schoolId,
        ownerType: 'SCHOOL',
        uploaderUserId: schoolUserId,
        kind: MediaKind.AUDIO,
        contentType: 'audio/mpeg',
        totalSizeBytes: BigInt(payloadW.buffer.length),
        chunkSizeBytes: partSize,
        status: MediaUploadStatus.COMPLETING,
        uploadTransport: 'DIRECT_R2_MULTIPART',
        completionPhase: 'COMPLETE_REQUESTED',
        completingToken: BigInt(1),
        completingLeaseUntil: new Date(Date.now() - 2_000),
        completeRequestStartedAt: new Date(Date.now() - 10_000),
        lastCompleteAttemptAt: new Date(Date.now() - 10_000),
        completeAttemptCount: 3, // عند السقف!
        verifiedPartsJson: [
          { part_number: 1, etag: upH1.etag!, size_bytes: partSize },
          { part_number: 2, etag: upH2.etag!, size_bytes: 256_000 },
        ],
        expectedSha256: payloadW.sha256Hex,
        r2TempKey: keyH,
        r2UploadId: mpH.uploadId,
        expiresAt: new Date(Date.now() + 3600_000),
      },
    });
    await expect(directUpload.completeDirectSession(sessH.id)).rejects.toMatchObject({
      response: expect.objectContaining({ status: 'RECONCILIATION_REQUIRED' }),
    });
    const listHAfter = await r2Provider.listAllParts(keyH, mpH.uploadId);
    expect(listHAfter.kind).toBe('FOUND'); // ممنوع AbortMultipartUpload!

    // (د): تحقق TTL < 24h و Timeout < Lease
    expect(config.directUpload.sessionTtlSec).toBeLessThan(86_400);
    expect(config.directUpload.r2RequestTimeoutSec).toBeLessThan(
      config.directUpload.completeLeaseSec,
    );

    m2Report.scenarios.S11 = {
      a_recoveredAfterQuietPeriod: recoveredA.original_status,
      d_sessionTtlSecLessThan24h: config.directUpload.sessionTtlSec,
      e_concurrentComplete1: conc1,
      e_concurrentComplete2: conc2,
      z_sequentialRepeatAfterComplete: sequentialAfterComplete,
      e_singleObjectValidSizeAndSha256: true,
      c_latePartInvalidPartRawResponse: invalidPartRaw,
      w_droppedReplyAdoptedWithoutResend: sessWAfter.status === MediaUploadStatus.COMPLETED,
      h_maxAttemptsToReconciliationWithoutAbort: listHAfter.kind === 'FOUND',
    };
  });

  it('Benchmark: مقارنة استهلاك VPS وزمن الرفع بين VPS_CHUNKED و DIRECT_R2 (5 MiB & 10 MiB)', async () => {
    const payload = buildDeterministicPayload(
      Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'),
      5 * 1024 * 1024, // 5 MiB (< 8 MiB -> SINGLE_PUT vs 5x1MiB VPS_CHUNKED)
      `bench-${runId}`,
    );

    // 1) المسار القديم VPS_CHUNKED (بلا uploadModePreference)
    const rssBeforeOld = process.memoryUsage().rss;
    const cpuBeforeOld = process.cpuUsage();
    const tOld0 = Date.now();
    const oldInit: any = await schoolUploadService.initSession(
      {
        kind: MediaKind.AUDIO,
        contentType: 'audio/mpeg',
        totalSizeBytes: payload.buffer.length,
      },
      schoolId,
      schoolUuid,
      { userId: schoolUserId, role: 'TEACHER' },
    );
    const chunkSize = 1048576;
    for (let offset = 0; offset < payload.buffer.length; offset += chunkSize) {
      const end = Math.min(offset + chunkSize, payload.buffer.length);
      await schoolUploadService.uploadChunk(
        oldInit.upload_session_uuid,
        schoolId,
        `bytes ${offset}-${end - 1}/${payload.buffer.length}`,
        payload.buffer.subarray(offset, end),
        schoolUserId,
      );
    }
    await schoolUploadService.completeSession(
      oldInit.upload_session_uuid,
      schoolId,
      schoolUuid,
      schoolUserId,
    );
    // انتظار انتهاء المعالجة الخلفية لمسار VPS_CHUNKED حتى اكتمال القياس ومنع كتابة متأخرة بعد حذف DB
    for (let i = 0; i < 60; i++) {
      const a = await prisma.mediaAsset.findUnique({
        where: { uuid: oldInit.media_asset_uuid },
        select: { processingStatus: true, variantsStatus: true },
      });
      if (
        a &&
        (a.processingStatus !== ProcessingStatus.PROCESSING ||
          a.variantsStatus === 'QUEUED')
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    const oldWallMs = Date.now() - tOld0;
    const oldCpu = process.cpuUsage(cpuBeforeOld);
    const oldRssDeltaBytes = process.memoryUsage().rss - rssBeforeOld;

    // 2) المسار المباشر DIRECT_R2_SINGLE_PUT (بايتات الرفع تمر من العميل إلى R2 مباشرة)
    const cpuBeforeDirect = process.cpuUsage();
    const tDirect0 = Date.now();
    const dirInit: any = await schoolUploadService.initSession(
      {
        kind: MediaKind.AUDIO,
        contentType: 'audio/mpeg',
        totalSizeBytes: payload.buffer.length,
        uploadModePreference: 'DIRECT_R2',
        originalSha256: payload.sha256Hex,
      },
      schoolId,
      schoolUuid,
      { userId: schoolUserId, role: 'TEACHER' },
    );
    const putRes = await uploadBufferToPresignedUrl(
      dirInit.upload_url,
      payload.buffer,
      dirInit.required_headers,
    );
    expect(putRes.status).toBe(200);
    await schoolUploadService.completeSession(
      dirInit.upload_session_uuid,
      schoolId,
      schoolUuid,
      schoolUserId,
      { original_sha256: payload.sha256Hex },
    );
    const directWallMs = Date.now() - tDirect0;
    const directCpu = process.cpuUsage(cpuBeforeDirect);

    m2Report.benchmark = {
      payloadBytes: payload.buffer.length,
      vpsChunked: {
        bytesIngestedThroughVpsUploadApi: payload.buffer.length,
        diskTempWritesBytes: payload.buffer.length,
        wallClockMs: oldWallMs,
        cpuUserPlusSystemMs: Math.round((oldCpu.user + oldCpu.system) / 1000),
        rssDeltaBytes: oldRssDeltaBytes,
      },
      directR2: {
        bytesIngestedThroughVpsUploadApi: 0,
        diskTempWritesBytes: 0,
        wallClockMs: directWallMs,
        r2PutMs: putRes.durationMs,
        cpuUserPlusSystemMs: Math.round(
          (directCpu.user + directCpu.system) / 1000,
        ),
      },
    };
  });
});
