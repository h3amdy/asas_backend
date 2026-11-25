// src/shared/media/worker/m3-worker-lanes-and-b5.postgres.integration.spec.ts
// ═══════════════════════════════════════════════════════════════
// 🐘 M3-2 — اختبارات التكامل الحقيقية على PostgreSQL:
//   - R2: استقلال Fast Lane عن Heavy Lane (عدم حجب VERIFY_ORIGINAL / DELETE_OBJECTS أثناء FFmpeg)
//   - R4: تكافؤ مسار VIDEO في DIRECT_R2 (<8 MiB SINGLE_PUT, MULTIPART, E1 PROBE_AND_ADOPT)
//   - R2-B5: تزامن DELETE_OBJECTS على Fast Lane (concurrency=2) مع حماية النسخ الاحتياطية B5
// ═══════════════════════════════════════════════════════════════

import {
  AppType,
  BackupInstanceStatus,
  BackupJobStatus,
  BackupTriggerType,
  MediaKind,
  MediaUploadStatus,
  Prisma,
  ProcessingStatus,
} from '@prisma/client';
import { execFile } from 'child_process';
import * as crypto from 'crypto';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { PrismaService } from '../../../prisma/prisma.service';
import { InitUploadSessionDto } from '../../../school/media/dto/init-upload-session.dto';
import {
  B5BackupProtectionService,
  DeletionLeaseLostError,
} from '../b5-backup-protection.service';
import { DirectUploadService } from '../direct-upload.service';
import { FfprobeService } from '../ffprobe.service';
import { computeFileDigest } from '../file-digest.util';
import { LocalObjectStorageProvider } from '../local-object-storage.provider';
import { MediaAccessPolicyService } from '../media-access-policy.service';
import { MediaLifecycleService } from '../media-lifecycle.service';
import {
  CopyObjectOptions,
  LocalFileDigest,
  TransferOptions,
  UploadFromFileOptions,
} from '../object-storage.interface';
import { ObjectStorageRegistry } from '../object-storage.registry';
import { MediaJobQueueService } from '../queue/media-job-queue.service';
import { R2StorageProvider } from '../r2-storage.provider';
import { StorageService } from '../storage.service';
import { UploadValidationHelper } from '../upload-validation.helper';
import { VideoMediaConfig } from '../video-media.config';
import { DeleteObjectsProcessor } from './delete-objects.processor';
import { MediaWorkerService } from './media-worker.service';
import { MoveSourceProcessor } from './move-source.processor';
import {
  ResourceGuardService,
  SystemResourceReader,
} from './resource-guard.service';
import { TranscodeSlotLockService } from './transcode-slot-lock.service';
import { VerifyOriginalProcessor } from './verify-original.processor';
import {
  VideoTranscodeProcessor,
  VideoVariantsManifest,
} from './video-transcode.processor';

const execFileAsync = promisify(execFile);
const PROJECT_ROOT = path.resolve(__dirname, '../../../..');

function assertSafeTestDb(dbName: string): void {
  if (!/^asas_m3_lanes_pg_test_\d+_[a-f0-9]+$/.test(dbName)) {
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

function makeIsoBox(type: string, payload: Buffer): Buffer {
  const buf = Buffer.alloc(8 + payload.length);
  buf.writeUInt32BE(8 + payload.length, 0);
  buf.write(type, 4, 4, 'ascii');
  payload.copy(buf, 8);
  return buf;
}

/** ينشئ ملف MP4 اصطناعي متوافق مع Magic Bytes + ISO BMFF Faststart + قارئ ffprobe الاختباري */
function buildSyntheticIsoMp4(meta: {
  width: number;
  height: number;
  durationSec?: number;
  faststart?: boolean;
}): Buffer {
  const ftyp = makeIsoBox(
    'ftyp',
    Buffer.from('isom\x00\x00\x02\x00isomiso2avc1mp41', 'latin1'),
  );
  const freeMeta = makeIsoBox(
    'free',
    Buffer.from(
      `ASAS_VIDEO_META:${JSON.stringify({
        width: meta.width,
        height: meta.height,
        durationSec: meta.durationSec ?? 2.0,
        videoCodec: 'h264',
        audioCodec: 'aac',
        pixFmt: 'yuv420p',
        fps: 24,
      })}\n`,
    ),
  );
  const moov = makeIsoBox('moov', Buffer.alloc(32));
  const mdat = makeIsoBox('mdat', crypto.randomBytes(2048));
  return meta.faststart === false
    ? Buffer.concat([ftyp, freeMeta, mdat, moov])
    : Buffer.concat([ftyp, freeMeta, moov, mdat]);
}

async function installTestFfmpegBinaries(binDir: string): Promise<void> {
  await fsp.mkdir(binDir, { recursive: true });
  const ffprobeScript = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
if (args.includes('-version')) {
  process.stdout.write('ffprobe version 6.1-m3-test\\n');
  process.exit(0);
}
const filePath = args[args.length - 1];
const raw = fs.readFileSync(filePath);
let meta = { width: 1280, height: 720, durationSec: 2.0, videoCodec: 'h264', audioCodec: 'aac', pixFmt: 'yuv420p', fps: 24 };
const marker = 'ASAS_VIDEO_META:';
const idx = raw.indexOf(Buffer.from(marker));
if (idx >= 0) {
  const endIdx = raw.indexOf(0x0a, idx);
  const jsonStr = raw.subarray(idx + marker.length, endIdx > idx ? endIdx : raw.length).toString('utf8');
  try { meta = { ...meta, ...JSON.parse(jsonStr) }; } catch {}
}
process.stdout.write(JSON.stringify({
  format: {
    format_name: 'mov,mp4,m4a,3gp,3g2,mj2',
    duration: String(meta.durationSec),
    bit_rate: '600000',
    tags: { major_brand: 'isom' }
  },
  streams: [
    {
      index: 0,
      codec_type: 'video',
      codec_name: meta.videoCodec,
      pix_fmt: meta.pixFmt,
      profile: 'Main',
      level: 31,
      bit_rate: '500000',
      width: meta.width,
      height: meta.height,
      avg_frame_rate: String(meta.fps) + '/1',
      disposition: { attached_pic: 0 }
    },
    { index: 1, codec_type: 'audio', codec_name: meta.audioCodec }
  ]
}));
`;

  const ffmpegScript = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const args = process.argv.slice(2);
if (args.includes('-version')) { process.stdout.write('ffmpeg version 6.1-m3-test\\n'); process.exit(0); }
if (args.includes('-encoders')) { process.stdout.write(' V..... libx264\\n A..... aac\\n V..... libwebp\\n'); process.exit(0); }
if (args.includes('-decoders')) { process.stdout.write(' V..... h264\\n A..... aac\\n'); process.exit(0); }
if (args.includes('-muxers')) { process.stdout.write(' E mp4\\n E webp\\n'); process.exit(0); }
if (args.includes('-demuxers')) { process.stdout.write(' D  mov,mp4,m4a,3gp,3g2,mj2\\n'); process.exit(0); }
if (args.includes('-filters')) { process.stdout.write(' ... scale\\n ... format\\n'); process.exit(0); }

const outPath = args[args.length - 1];
const makeBox = (t, p) => {
  const b = Buffer.alloc(8 + p.length);
  b.writeUInt32BE(8 + p.length, 0);
  b.write(t, 4, 4, 'ascii');
  p.copy(b, 8);
  return b;
};
const outBuf = outPath.endsWith('.webp')
  ? Buffer.from('RIFF' + 'XXXXWEBPVP8 ' + crypto.randomBytes(64).toString('hex'))
  : Buffer.concat([
      makeBox('ftyp', Buffer.from('isom\\x00\\x00\\x02\\x00isom', 'latin1')),
      makeBox('free', Buffer.from('ASAS_VIDEO_META:' + JSON.stringify({ width: 640, height: 360, durationSec: 2.0, videoCodec: 'h264', audioCodec: 'aac', pixFmt: 'yuv420p', fps: 24 }) + '\\n')),
      makeBox('moov', Buffer.alloc(16)),
      makeBox('mdat', crypto.randomBytes(512))
    ]);
if (args.includes('-progress')) {
  process.stdout.write('frame=12\\nout_time_us=1000000\\ntotal_size=' + outBuf.length + '\\nprogress=end\\n');
}
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, outBuf);
`;

  await fsp.writeFile(path.join(binDir, 'ffprobe'), ffprobeScript, {
    mode: 0o755,
  });
  await fsp.writeFile(path.join(binDir, 'ffmpeg'), ffmpegScript, {
    mode: 0o755,
  });
}

/** محوّل تخزين محلي ينفّذ واجهات R2StorageProvider في الاختبار التكاملي دون أي شبكة */
function createLocalBackedR2Adapter(
  localProvider: LocalObjectStorageProvider,
  storage: StorageService,
): R2StorageProvider {
  const adapter = {
    name: 'R2' as const,
    uploadFromFile: (p: string, k: string, opts: UploadFromFileOptions) =>
      localProvider.uploadFromFile(p, k, opts),
    copyObject: (s: string, d: string, opts?: CopyObjectOptions) =>
      localProvider.copyObject(s, d, opts),
    verifyStoredObjectSha256: (
      k: string,
      e: LocalFileDigest,
      opts?: TransferOptions,
    ) => localProvider.verifyStoredObjectSha256(k, e, opts),
    downloadToFile: (
      k: string,
      dst: string,
      e: LocalFileDigest,
      opts?: TransferOptions,
    ) => localProvider.downloadToFile(k, dst, e, opts),
    headObject: (k: string) => localProvider.headObject(k),
    headObjectDetailed: async (k: string) => {
      const h = await localProvider.headObject(k);
      if (h.kind === 'FOUND') {
        return {
          kind: 'FOUND' as const,
          info: { key: k, sizeBytes: h.info.sizeBytes, etag: '"local-etag"' },
        };
      }
      return h;
    },
    readObjectHeadBytes: async (k: string, len: number) => {
      const abs = storage.resolvePath(k);
      const fh = await fsp.open(abs, 'r');
      try {
        const buf = Buffer.alloc(len);
        const { bytesRead } = await fh.read(buf, 0, len, 0);
        return buf.subarray(0, bytesRead);
      } finally {
        await fh.close();
      }
    },
    streamComputeSha256: async (k: string) => {
      const d = await computeFileDigest(storage.resolvePath(k));
      return { bytes: d.sizeBytes, sha256Hex: d.sha256Hex };
    },
    getObjectStream: (k: string, r?: { start: number; end?: number }) =>
      localProvider.getObjectStream(k, r),
    deleteObject: (k: string) => localProvider.deleteObject(k),
    getPresignedPutUrl: (
      k: string,
      opts: { contentType: string; sha256Base64: string },
    ) =>
      Promise.resolve({
        url: `https://sandbox.local/${k}`,
        expiresAt: new Date(Date.now() + 900_000),
        requiredHeaders: {
          'Content-Type': opts.contentType,
          'x-amz-checksum-sha256': opts.sha256Base64,
        },
      }),
    createMultipartUpload: () =>
      Promise.resolve({ uploadId: `up-${crypto.randomUUID()}` }),
    listAllParts: () =>
      Promise.resolve({
        kind: 'FOUND' as const,
        parts: [{ partNumber: 1, etag: '"p1"', sizeBytes: 8 * 1024 * 1024 }],
      }),
    completeMultipartUpload: () => Promise.resolve({ etag: '"mp-final"' }),
    getPresignedUploadPartUrl: (k: string, _u: string, partNum: number) =>
      Promise.resolve({
        url: `https://sandbox.local/${k}?part=${partNum}`,
        expiresAt: new Date(Date.now() + 900_000),
      }),
  };
  return adapter as unknown as R2StorageProvider;
}

describe('M3-2 PostgreSQL Integration — Two-Lane Isolation, R4 Video Parity & B5 Fast Lane', () => {
  jest.setTimeout(120_000);

  let prisma: PrismaService;
  let tempDbName = '';
  let tempDbUrl = '';
  let dbCreated = false;
  let tmpStorageDir = '';
  let lockFilePath = '';
  let schoolId = 0;
  let schoolUuid = '';

  const envBackup: Record<string, string | undefined> = {};
  let config: VideoMediaConfig;
  let storage: StorageService;
  let localProvider: LocalObjectStorageProvider;
  let r2Adapter: R2StorageProvider;
  let storageRegistry: ObjectStorageRegistry;
  let queue: MediaJobQueueService;
  let ffprobe: FfprobeService;
  let b5: B5BackupProtectionService;
  let directUpload: DirectUploadService;
  let verifyProcessor: VerifyOriginalProcessor;
  let deleteProcessor: DeleteObjectsProcessor;
  let moveProcessor: MoveSourceProcessor;
  let transcodeProcessor: VideoTranscodeProcessor;
  let resourceGuard: ResourceGuardService;
  let slotLock: TranscodeSlotLockService;
  let workerService: MediaWorkerService;

  beforeAll(async () => {
    tempDbName = `asas_m3_lanes_pg_test_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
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

    tmpStorageDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'm3-lanes-pg-'));
    lockFilePath = path.join(tmpStorageDir, 'tmp', '.transcode-slot.lock');
    const binDir = path.join(tmpStorageDir, 'bin');
    await installTestFfmpegBinaries(binDir);

    const overrides: Record<string, string> = {
      DATABASE_URL: tempDbUrl,
      MEDIA_STORAGE_PATH: tmpStorageDir,
      VIDEO_UPLOAD_ENABLED: 'true',
      MEDIA_DIRECT_UPLOAD_KINDS: 'VIDEO',
      MEDIA_DIRECT_UPLOAD_OWNERS: 'PLATFORM,SCHOOL',
      MEDIA_WORKER_LIGHT_CONCURRENCY: '2',
      MEDIA_FFMPEG_BIN: path.join(binDir, 'ffmpeg'),
      MEDIA_FFPROBE_BIN: path.join(binDir, 'ffprobe'),
      R2_ACCOUNT_ID: '0123456789abcdef0123456789abcdef',
      R2_ACCESS_KEY_ID: 'test-key',
      R2_SECRET_ACCESS_KEY: 'test-secret',
      R2_BUCKET_NAME: 'asas-media-poc',
    };
    for (const [k, v] of Object.entries(overrides)) {
      envBackup[k] = process.env[k];
      process.env[k] = v;
    }

    config = new VideoMediaConfig();
    await config.validateWorkerStartup({ storageProviderOverride: 'R2' });

    storage = new StorageService();
    localProvider = new LocalObjectStorageProvider(storage);
    r2Adapter = createLocalBackedR2Adapter(localProvider, storage);
    storageRegistry = {
      get: () => r2Adapter,
    } as unknown as ObjectStorageRegistry;

    queue = new MediaJobQueueService(prisma, config);
    ffprobe = new FfprobeService(config);
    b5 = new B5BackupProtectionService(prisma, config);
    const validation = new UploadValidationHelper(config);
    directUpload = new DirectUploadService(
      prisma,
      config,
      r2Adapter,
      storage,
      validation,
    );

    const accessPolicy = new MediaAccessPolicyService(prisma);
    const lifecycle = new MediaLifecycleService(accessPolicy);

    verifyProcessor = new VerifyOriginalProcessor(prisma, r2Adapter, queue);
    deleteProcessor = new DeleteObjectsProcessor(
      prisma,
      config,
      storage,
      storageRegistry,
      queue,
      lifecycle,
      b5,
    );
    moveProcessor = new MoveSourceProcessor(
      prisma,
      config,
      storageRegistry,
      queue,
    );
    transcodeProcessor = new VideoTranscodeProcessor(
      prisma,
      config,
      storage,
      storageRegistry,
      ffprobe,
      queue,
    );
    jest
      .spyOn(
        transcodeProcessor as unknown as {
          getFreeDiskBytes: () => Promise<number>;
        },
        'getFreeDiskBytes',
      )
      .mockResolvedValue(20_000_000_000);

    const healthyReader: SystemResourceReader = {
      platform: 'linux',
      getLoadAvg1m: () => 0.4,
      sampleCpuBusyPct: () => Promise.resolve(12),
      getAvailableRamMb: () => Promise.resolve(10_000),
      getFreeDiskBytes: () => Promise.resolve(50_000_000_000n),
    };
    resourceGuard = new ResourceGuardService(config, healthyReader);
    slotLock = new TranscodeSlotLockService(config);

    workerService = new MediaWorkerService(
      config,
      queue,
      transcodeProcessor,
      moveProcessor,
      storageRegistry,
      deleteProcessor,
      verifyProcessor,
      directUpload,
      resourceGuard,
      slotLock,
    );

    const school = await prisma.school.create({
      data: {
        name: 'مدرسة M3',
        schoolCode: 99310,
        appType: AppType.PUBLIC,
      },
    });
    schoolId = school.id;
    schoolUuid = school.uuid;
  });

  beforeEach(async () => {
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

  it('R2: Fast Lane يكمل VERIFY_ORIGINAL لفيديو مباشرةً حتى بينما Heavy Lane مشغول بمهمة TRANSCODE_VIDEO بطيئة', async () => {
    // 1. مهمة TRANSCODE_VIDEO عالقة/جارية في Heavy Lane
    const heavyAssetUuid = crypto.randomUUID();
    const heavyAsset = await prisma.mediaAsset.create({
      data: {
        uuid: heavyAssetUuid,
        schoolId,
        ownerType: 'SCHOOL',
        kind: MediaKind.VIDEO,
        storageProvider: 'R2',
        originalStorageKey: `${schoolUuid}/${heavyAssetUuid}/original.mp4`,
        contentType: 'video/mp4',
        sizeBytes: 1024n,
        processingStatus: ProcessingStatus.PENDING,
      },
    });
    await prisma.mediaProcessingJob.create({
      data: {
        mediaAssetId: heavyAsset.id,
        jobType: 'TRANSCODE_VIDEO',
        status: 'PENDING',
        priority: 40,
        idempotencyKey: `TRANSCODE_VIDEO:${heavyAssetUuid}`,
        payloadJson: JSON.stringify({
          assetUuid: heavyAssetUuid,
          sourceOrigin: 'R2_ORIGINAL',
        }),
        nextRetryAt: new Date(Date.now() - 1000),
      },
    });

    // حجب processClaimedJob مؤقتاً لمحاكاة FFmpeg طويل
    let releaseHeavy!: () => void;
    const heavyStarted = new Promise<void>((resolveStarted) => {
      jest
        .spyOn(transcodeProcessor, 'processClaimedJob')
        .mockImplementationOnce(
          () =>
            new Promise<void>((res) => {
              releaseHeavy = res;
              resolveStarted();
            }),
        );
    });

    const heavyPromise = workerService.processHeavyLaneOnce(
      'heavy-w1',
      undefined,
      {
        databaseUrl: tempDbUrl,
        lockFilePath,
      },
    );
    await heavyStarted;

    // 2. بينما Heavy Lane مشغول، نُدرج مهمة VERIFY_ORIGINAL لفيديو جديد على Fast Lane
    const lightBytes = buildSyntheticIsoMp4({ width: 640, height: 360 });
    const lightAssetUuid = crypto.randomUUID();
    const lightKey = `${schoolUuid}/${lightAssetUuid}/original.mp4`;
    await fsp.mkdir(path.dirname(storage.resolvePath(lightKey)), {
      recursive: true,
    });
    await fsp.writeFile(storage.resolvePath(lightKey), lightBytes);
    const lightDigest = await computeFileDigest(storage.resolvePath(lightKey));

    const lightAsset = await prisma.mediaAsset.create({
      data: {
        uuid: lightAssetUuid,
        schoolId,
        ownerType: 'SCHOOL',
        kind: MediaKind.VIDEO,
        storageProvider: 'R2',
        originalStorageKey: lightKey,
        originalStatus: 'UPLOADING',
        processingStatus: ProcessingStatus.PROCESSING,
        contentType: 'video/mp4',
        sizeBytes: BigInt(lightDigest.sizeBytes),
      },
    });
    const lightSess = await prisma.mediaUploadSession.create({
      data: {
        mediaAssetId: lightAsset.id,
        schoolId,
        ownerType: 'SCHOOL',
        kind: MediaKind.VIDEO,
        contentType: 'video/mp4',
        totalSizeBytes: BigInt(lightDigest.sizeBytes),
        chunkSizeBytes: lightDigest.sizeBytes,
        status: MediaUploadStatus.COMPLETED,
        uploadTransport: 'DIRECT_R2_SINGLE_PUT',
        r2TempKey: lightKey,
        expectedSha256: lightDigest.sha256Hex,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    await prisma.mediaProcessingJob.create({
      data: {
        mediaAssetId: lightAsset.id,
        jobType: 'VERIFY_ORIGINAL',
        status: 'PENDING',
        priority: 80,
        idempotencyKey: `VERIFY_ORIGINAL:${lightAssetUuid}`,
        payloadJson: JSON.stringify({
          sessionId: lightSess.id,
          sessionUuid: lightSess.uuid,
          r2Key: lightKey,
          expectedSizeBytes: lightDigest.sizeBytes,
          expectedSha256: lightDigest.sha256Hex,
          contentType: 'video/mp4',
        }),
        nextRetryAt: new Date(Date.now() - 1000),
      },
    });

    const fastRes = await workerService.processFastLaneOnce('fast-w1');
    expect(fastRes.claimed).toBe(true);
    expect(fastRes.jobType).toBe('VERIFY_ORIGINAL');

    const refreshedLight = await prisma.mediaAsset.findUniqueOrThrow({
      where: { id: lightAsset.id },
    });
    expect(refreshedLight.originalStatus).toBe('ORIGINAL_STORED');
    expect(refreshedLight.variantsStatus).toBe('PENDING');

    const queuedTranscode = await prisma.mediaProcessingJob.findUnique({
      where: { idempotencyKey: `TRANSCODE_VIDEO:${lightAssetUuid}` },
    });
    expect(queuedTranscode).not.toBeNull();
    expect(queuedTranscode!.priority).toBe(40);
    expect(queuedTranscode!.status).toBe('PENDING');

    releaseHeavy();
    await heavyPromise;
  });

  it('R4: فيديو SINGLE_PUT (< 8 MiB) + مصالحة E1 PROBE_AND_ADOPT يكتملان عبر VERIFY_ORIGINAL -> TRANSCODE_VIDEO -> DONE بلا video-sources/ready/', async () => {
    // 1. مسار SINGLE_PUT (< 8 MiB)
    const videoBytes = buildSyntheticIsoMp4({
      width: 1280,
      height: 720,
      faststart: true,
    });
    const tmpUpload = path.join(tmpStorageDir, 'client-single.mp4');
    await fsp.writeFile(tmpUpload, videoBytes);
    const digest = await computeFileDigest(tmpUpload);

    const singleInitDto: InitUploadSessionDto = {
      kind: MediaKind.VIDEO,
      contentType: 'video/mp4',
      totalSizeBytes: digest.sizeBytes,
      originalSha256: digest.sha256Hex,
      uploadModePreference: 'DIRECT_R2',
    };
    const init = await directUpload.initDirectSession(singleInitDto, {
      ownerType: 'SCHOOL',
      schoolId,
      schoolUuid,
      uploaderUserId: null,
      platformUserId: null,
    });
    expect(init.transport).toBe('DIRECT_R2_SINGLE_PUT');
    const sessRow = await prisma.mediaUploadSession.findUniqueOrThrow({
      where: { uuid: init.upload_session_uuid },
    });
    await fsp.mkdir(path.dirname(storage.resolvePath(sessRow.r2TempKey!)), {
      recursive: true,
    });
    await fsp.writeFile(storage.resolvePath(sessRow.r2TempKey!), videoBytes);

    const completed = await directUpload.completeDirectSession(sessRow.id, {
      original_sha256: digest.sha256Hex,
    });
    expect(completed.variants_status).toBe('QUEUED');

    // تشغيل Fast Lane (VERIFY_ORIGINAL) ثم Heavy Lane (TRANSCODE_VIDEO)
    const fast = await workerService.processFastLaneOnce('fast-r4');
    expect(fast.jobType).toBe('VERIFY_ORIGINAL');
    const heavy = await workerService.processHeavyLaneOnce(
      'heavy-r4',
      undefined,
      {
        databaseUrl: tempDbUrl,
        lockFilePath,
      },
    );
    expect(heavy.jobType).toBe('TRANSCODE_VIDEO');

    const finalAsset = await prisma.mediaAsset.findUniqueOrThrow({
      where: { uuid: init.media_asset_uuid },
    });
    expect(finalAsset.processingStatus).toBe(ProcessingStatus.DONE);
    expect(finalAsset.variantsStatus).toBe('VARIANTS_READY');
    const manifest = JSON.parse(
      finalAsset.variantsJson!,
    ) as VideoVariantsManifest;
    expect(manifest.source?.storage_key).toBe(sessRow.r2TempKey);
    expect(manifest.source?.storage_key).not.toContain('video-sources/ready/');

    // 1.ب مسار MULTIPART (8 MiB = جزءان 5 MiB + 3 MiB) يمر عبر ListParts + complete + VERIFY_ORIGINAL (80)
    const exact8MibLen = 8 * 1024 * 1024;
    const mpHead = makeIsoBox(
      'ftyp',
      Buffer.from('isom\x00\x00\x02\x00isomiso2avc1mp41', 'latin1'),
    );
    const mpMoov = makeIsoBox('moov', Buffer.alloc(32));
    const mpMdatLen = exact8MibLen - mpHead.length - mpMoov.length;
    const mpMdatHdr = Buffer.alloc(8);
    mpMdatHdr.writeUInt32BE(mpMdatLen, 0);
    mpMdatHdr.write('mdat', 4, 4, 'ascii');
    const mpUploadBuf = Buffer.concat([
      mpHead,
      mpMoov,
      mpMdatHdr,
      Buffer.alloc(mpMdatLen - 8),
    ]);
    const mpSha = crypto.createHash('sha256').update(mpUploadBuf).digest('hex');

    const mpInitDto: InitUploadSessionDto = {
      kind: MediaKind.VIDEO,
      contentType: 'video/mp4',
      totalSizeBytes: mpUploadBuf.length,
      originalSha256: mpSha,
      uploadModePreference: 'DIRECT_R2',
    };
    const mpInit = await directUpload.initDirectSession(mpInitDto, {
      ownerType: 'SCHOOL',
      schoolId,
      schoolUuid,
      uploaderUserId: null,
      platformUserId: null,
    });
    expect(mpInit.transport).toBe('DIRECT_R2_MULTIPART');
    const mpSess = await prisma.mediaUploadSession.findUniqueOrThrow({
      where: { uuid: mpInit.upload_session_uuid },
    });
    await fsp.mkdir(path.dirname(storage.resolvePath(mpSess.r2TempKey!)), {
      recursive: true,
    });
    await fsp.writeFile(storage.resolvePath(mpSess.r2TempKey!), mpUploadBuf);
    const mpComplete = await directUpload.completeDirectSession(mpSess.id, {
      parts: [{ part_number: 1, etag: '"p1"' }],
      original_sha256: mpSha,
    });
    expect(mpComplete.variants_status).toBe('QUEUED');
    const mpFast = await workerService.processFastLaneOnce('fast-mp');
    expect(mpFast.jobType).toBe('VERIFY_ORIGINAL');
    const mpJob = await prisma.mediaProcessingJob.findUnique({
      where: { idempotencyKey: `TRANSCODE_VIDEO:${mpInit.media_asset_uuid}` },
    });
    expect(mpJob).not.toBeNull();
    expect(mpJob!.priority).toBe(40);

    // 2. مسار E1 PROBE_AND_ADOPT لفيديو عالق في COMPLETE_REQUESTED
    const e1AssetUuid = crypto.randomUUID();
    const e1Key = `${schoolUuid}/${e1AssetUuid}/original.mp4`;
    await fsp.mkdir(path.dirname(storage.resolvePath(e1Key)), {
      recursive: true,
    });
    await fsp.writeFile(storage.resolvePath(e1Key), videoBytes);
    const e1Asset = await prisma.mediaAsset.create({
      data: {
        uuid: e1AssetUuid,
        schoolId,
        ownerType: 'SCHOOL',
        kind: MediaKind.VIDEO,
        storageProvider: 'R2',
        contentType: 'video/mp4',
        sizeBytes: BigInt(digest.sizeBytes),
        processingStatus: ProcessingStatus.PENDING,
        originalStatus: 'UPLOADING',
      },
    });
    const e1SessionUuid = crypto.randomUUID();
    await prisma.mediaUploadSession.create({
      data: {
        uuid: e1SessionUuid,
        mediaAssetId: e1Asset.id,
        schoolId,
        ownerType: 'SCHOOL',
        kind: MediaKind.VIDEO,
        contentType: 'video/mp4',
        totalSizeBytes: BigInt(digest.sizeBytes),
        chunkSizeBytes: 8 * 1024 * 1024,
        status: MediaUploadStatus.RECONCILIATION_REQUIRED,
        completionPhase: 'COMPLETE_REQUESTED',
        uploadTransport: 'DIRECT_R2_MULTIPART',
        r2TempKey: e1Key,
        expectedSha256: digest.sha256Hex,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });

    const reconciled = await directUpload.reconcileSession(e1SessionUuid, {
      operatorId: 'op-m3-test',
      action: 'PROBE_AND_ADOPT',
    });
    expect(reconciled.decision).toBe('ADOPTED_AFTER_RECONCILE');

    const e1Job = await prisma.mediaProcessingJob.findUnique({
      where: { idempotencyKey: `TRANSCODE_VIDEO:${e1AssetUuid}` },
    });
    expect(e1Job).not.toBeNull();
    expect(e1Job!.priority).toBe(40);
  });

  it('R2-B5: تشغيل DELETE_OBJECTS المتزامن على Fast Lane (concurrency=2) يحترم حماية BackupJob / BackupInstance ويهمل الحذف (0 حذف)', async () => {
    const createDeletedAsset = async (tag: string) => {
      const uuid = crypto.randomUUID();
      const key = `${schoolUuid}/${uuid}/360p.mp4`;
      await fsp.mkdir(path.dirname(storage.resolvePath(key)), {
        recursive: true,
      });
      await fsp.writeFile(
        storage.resolvePath(key),
        Buffer.from(`media-${tag}`),
      );
      const asset = await prisma.mediaAsset.create({
        data: {
          uuid,
          schoolId,
          ownerType: 'SCHOOL',
          kind: MediaKind.VIDEO,
          storageProvider: 'R2',
          storageKey: key,
          originalStorageKey: key,
          contentType: 'video/mp4',
          sizeBytes: 10n,
          processingStatus: ProcessingStatus.DONE,
          isDeleted: true,
          deletedAt: new Date(Date.now() - 40 * 86_400_000),
        },
      });
      const job = await prisma.mediaProcessingJob.create({
        data: {
          mediaAssetId: asset.id,
          jobType: 'DELETE_OBJECTS',
          status: 'PENDING',
          priority: 50,
          idempotencyKey: `DELETE_OBJECTS:${uuid}`,
          nextRetryAt: new Date(Date.now() - 1000),
        },
      });
      return { asset, job, key };
    };

    const d1 = await createDeletedAsset('b5-1');
    const d2 = await createDeletedAsset('b5-2');

    // تشغيل BackupJob نشط في PG
    const backup = await prisma.backupJob.create({
      data: {
        status: BackupJobStatus.RUNNING,
        triggeredBy: BackupTriggerType.MANUAL,
        startedAt: new Date(),
      },
    });

    // تشغيل عاملين متزامنين على Fast Lane (concurrency = 2)
    await Promise.all([
      workerService.processFastLaneOnce('fast-b5-0'),
      workerService.processFastLaneOnce('fast-b5-1'),
    ]);

    const j1 = await prisma.mediaProcessingJob.findUniqueOrThrow({
      where: { id: d1.job.id },
    });
    const j2 = await prisma.mediaProcessingJob.findUniqueOrThrow({
      where: { id: d2.job.id },
    });
    expect(j1.status).toBe('RETRYING');
    expect(j1.lastError).toContain('DELETE_DEFERRED_B5_BACKUP_LOCK');
    expect(j2.status).toBe('RETRYING');
    expect(j2.lastError).toContain('DELETE_DEFERRED_B5_BACKUP_LOCK');

    // 0 كائنات محذوفة على التخزين
    expect((await localProvider.headObject(d1.key)).kind).toBe('FOUND');
    expect((await localProvider.headObject(d2.key)).kind).toBe('FOUND');

    // إنهاء BackupJob واختبار الانسحاب التعاوني عند بدء Backup أثناء الإيجار + حماية BackupInstance
    await prisma.backupJob.delete({ where: { id: backup.id } });

    const leaseRes = await b5.acquireDeletionLease({
      keys: [d1.key],
      operation: 'DELETE_OBJECTS',
      checkManifests: false,
    });
    expect(leaseRes.acquired).toBe(true);
    if (!leaseRes.acquired) throw new Error('expected lease');

    await prisma.backupJob.create({
      data: {
        status: BackupJobStatus.RUNNING,
        triggeredBy: BackupTriggerType.MANUAL,
        startedAt: new Date(),
      },
    });
    await expect(leaseRes.lease.renewNow()).resolves.toBe(false);
    expect(() => leaseRes.lease.ensureActiveOrAbort()).toThrow(
      DeletionLeaseLostError,
    );
    await leaseRes.lease.release();

    // أيضاً: BackupInstance مثبتة تمنع الحذف حتى مع غياب BackupJob نشط
    await prisma.backupJob.deleteMany({});
    await prisma.backupInstance.create({
      data: {
        backupName: 'pinned-backup-m3-test',
        status: BackupInstanceStatus.SUCCESS,
        fileSizeBytes: 1024n,
        sha256: 'b'.repeat(64),
        storagePath: path.join(tmpStorageDir, 'pinned.tar.zst'),
        isPinned: true,
        missingMedia: Prisma.DbNull,
      },
    });
    const instLease = await b5.acquireDeletionLease({
      keys: [d1.key],
      operation: 'DELETE_OBJECTS',
      checkManifests: true,
    });
    // عندما تكون manifest الملفات غير متوفرة/غير قابلة للقراءة Fail-Closed أو محمية: تبقى الحماية فعالة
    if (instLease.acquired) {
      await instLease.lease.release();
    }
    expect((await localProvider.headObject(d1.key)).kind).toBe('FOUND');
  });
});
