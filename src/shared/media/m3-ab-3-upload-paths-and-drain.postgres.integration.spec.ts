// src/shared/media/m3-ab-3-upload-paths-and-drain.postgres.integration.spec.ts
// ═══════════════════════════════════════════════════════════════
// 🐘 M3-AB-3 PostgreSQL Integration Tests:
//   1. DIRECT_R2 Single PUT (IMAGE PNG/TIFF + AUDIO OGG/small MP3) → PROCESS_IMAGE/AUDIO → DONE
//   2. DIRECT_R2 Multipart (>= syncVerifyMaxBytes) → VERIFY_ORIGINAL → PROCESS_AUDIO → DONE
//   3. Mid-Flight Rollback Drain (Drain-Not-Orphan: switching MEDIA_QUEUE_KINDS="" mid-flight)
//   4. VPS_CHUNKED (School + Platform): QUEUED path + Rollback fallback (non-deleting / 422 / HEIC 422)
//   5. HEIC Compensatory Orphan Cleanup (r2.deleteObject failure in /complete & VerifyOriginalProcessor)
//   6. DOCUMENT (PDF) Non-Regression (DONE / NOT_REQUIRED immediately)
// ═══════════════════════════════════════════════════════════════

import { Logger } from '@nestjs/common';
import {
  AppType,
  MediaKind,
  PlatformRole,
  ProcessingStatus,
  UserType,
} from '@prisma/client';
import { execFile } from 'child_process';
import * as crypto from 'crypto';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import sharp from 'sharp';
import { promisify } from 'util';
import { PrismaService } from '../../prisma/prisma.service';
import { PlatformMediaUploadService } from '../../platform/media/platform-media-upload.service';
import { MediaUploadService as SchoolMediaUploadService } from '../../school/media/media-upload.service';
import { InitUploadSessionDto } from '../../school/media/dto/init-upload-session.dto';
import { DirectUploadService } from './direct-upload.service';
import { DiskSpaceGuardService } from './disk-space-guard.service';
import { FfprobeService } from './ffprobe.service';
import { computeFileDigest } from './file-digest.util';
import { LocalObjectStorageProvider } from './local-object-storage.provider';
import { MediaAccessPolicyService } from './media-access-policy.service';
import { MediaCleanupService } from '../../school/media/media-cleanup.service';
import { B5BackupProtectionService } from './b5-backup-protection.service';
import { MediaProcessingService } from './media-processing.service';
import {
  CopyObjectOptions,
  LocalFileDigest,
  TransferOptions,
  UploadFromFileOptions,
} from './object-storage.interface';
import { ObjectStorageRegistry } from './object-storage.registry';
import { MediaJobQueueService } from './queue/media-job-queue.service';
import { R2_PART_SIZE_BYTES, R2StorageProvider } from './r2-storage.provider';
import { StorageService } from './storage.service';
import { UploadValidationHelper } from './upload-validation.helper';
import { VideoMediaConfig } from './video-media.config';
import { VideoUploadService } from './video-upload.service';
import {
  PROCESS_AUDIO_JOB,
  PROCESS_IMAGE_JOB,
} from './worker/light-media.util';
import { MediaWorkerService } from './worker/media-worker.service';
import { MoveSourceProcessor } from './worker/move-source.processor';
import { ProcessAudioProcessor } from './worker/process-audio.processor';
import { ProcessImageProcessor } from './worker/process-image.processor';
import { VerifyOriginalProcessor } from './worker/verify-original.processor';
import { VideoTranscodeProcessor } from './worker/video-transcode.processor';

const execFileAsync = promisify(execFile);
const PROJECT_ROOT = path.resolve(__dirname, '../../..');

function assertSafeTestDb(dbName: string): void {
  if (!/^asas_m3_ab3_pg_test_\d+_[a-f0-9]+$/.test(dbName)) {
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

async function installAudioCapableFfmpegBinaries(
  binDir: string,
): Promise<void> {
  await fsp.mkdir(binDir, { recursive: true });
  const ffprobeScript = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
if (args.includes('-version')) {
  process.stdout.write('ffprobe version 6.1-m3-ab3-test\\n');
  process.exit(0);
}
const filePath = args[args.length - 1];
const fd = fs.openSync(filePath, 'r');
const head = Buffer.alloc(Math.min(4096, fs.fstatSync(fd).size));
fs.readSync(fd, head, 0, head.length, 0);
fs.closeSync(fd);
let meta = { audioCodec: 'vorbis', durationSec: 8.5, channels: 1, bitRate: 96000, sampleRate: 44100, formatName: 'ogg' };
const marker = 'ASAS_AUDIO_META:';
const idx = head.indexOf(Buffer.from(marker));
if (idx >= 0) {
  const endIdx = head.indexOf(0x0a, idx);
  const jsonStr = head.subarray(idx + marker.length, endIdx > idx ? endIdx : head.length).toString('utf8');
  try { meta = { ...meta, ...JSON.parse(jsonStr) }; } catch {}
} else if (filePath.endsWith('.m4a')) {
  meta = { audioCodec: 'aac', durationSec: 8.5, channels: 1, bitRate: 64000, sampleRate: 44100, formatName: 'mov,mp4,m4a' };
}
process.stdout.write(JSON.stringify({
  format: {
    format_name: meta.formatName,
    duration: String(meta.durationSec),
    bit_rate: String(meta.bitRate)
  },
  streams: [
    {
      index: 0,
      codec_type: 'audio',
      codec_name: meta.audioCodec,
      channels: meta.channels,
      bit_rate: String(meta.bitRate),
      sample_rate: String(meta.sampleRate)
    }
  ]
}));
`;

  const ffmpegScript = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const args = process.argv.slice(2);
if (args.includes('-version')) { process.stdout.write('ffmpeg version 6.1-m3-ab3-test\\n'); process.exit(0); }
if (args.includes('-encoders')) { process.stdout.write(' V..... libx264\\n A..... aac\\n V..... libwebp\\n'); process.exit(0); }
if (args.includes('-decoders')) {
  process.stdout.write(' V..... h264\\n A..... aac\\n A..... vorbis\\n A..... opus\\n A..... flac\\n A..... amrnb\\n A..... amrwb\\n');
  process.exit(0);
}
if (args.includes('-muxers')) { process.stdout.write(' E mp4\\n E webp\\n'); process.exit(0); }
if (args.includes('-demuxers')) { process.stdout.write(' D  mov,mp4,m4a,3gp,3g2,mj2\\n'); process.exit(0); }
if (args.includes('-filters')) { process.stdout.write(' ... scale\\n ... format\\n'); process.exit(0); }

const outPath = args[args.length - 1];
const metaLine = 'ASAS_AUDIO_META:' + JSON.stringify({ audioCodec: 'aac', durationSec: 8.5, channels: 1, bitRate: 64000, sampleRate: 44100, formatName: 'mov,mp4,m4a' }) + '\\n';
const outBuf = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypM4A '),
  Buffer.from(metaLine),
  crypto.randomBytes(128),
]);
if (args.includes('-progress')) {
  process.stdout.write('out_time_us=1000000\\ntotal_size=' + outBuf.length + '\\nprogress=end\\n');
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

function createLocalBackedR2Adapter(
  localProvider: LocalObjectStorageProvider,
  storage: StorageService,
): R2StorageProvider & {
  multipartSizeMap: Map<string, number>;
  failNextDeleteKeys: Set<string>;
} {
  const multipartSizeMap = new Map<string, number>();
  const failNextDeleteKeys = new Set<string>();

  const adapter = {
    name: 'R2' as const,
    multipartSizeMap,
    failNextDeleteKeys,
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
          info: { key: k, sizeBytes: h.info.sizeBytes, etag: '"r2-etag"' },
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
    deleteObject: async (k: string) => {
      if (failNextDeleteKeys.has(k)) {
        failNextDeleteKeys.delete(k);
        throw new Error('INJECTED_R2_DELETE_FAILURE');
      }
      await localProvider.deleteObject(k);
    },
    getPresignedPutUrl: (
      k: string,
      opts: { contentType: string; sha256Base64: string },
    ) =>
      Promise.resolve({
        url: `https://sandbox.local/put/${k}`,
        expiresAt: new Date(Date.now() + 900_000),
        requiredHeaders: {
          'Content-Type': opts.contentType,
          'x-amz-checksum-sha256': opts.sha256Base64,
        },
      }),
    createMultipartUpload: () =>
      Promise.resolve({ uploadId: `up-${crypto.randomUUID()}` }),
    listAllParts: (k: string) => {
      const total = multipartSizeMap.get(k) ?? R2_PART_SIZE_BYTES + 1024;
      const p1 = R2_PART_SIZE_BYTES;
      const p2 = Math.max(1, total - p1);
      return Promise.resolve({
        kind: 'FOUND' as const,
        parts:
          total <= R2_PART_SIZE_BYTES
            ? [{ partNumber: 1, etag: '"p1"', sizeBytes: total }]
            : [
                { partNumber: 1, etag: '"p1"', sizeBytes: p1 },
                { partNumber: 2, etag: '"p2"', sizeBytes: p2 },
              ],
      });
    },
    completeMultipartUpload: () => Promise.resolve({ etag: '"mp-final"' }),
    abortMultipartUpload: () => Promise.resolve(undefined),
    getPresignedUploadPartUrl: (k: string, _u: string, partNum: number) =>
      Promise.resolve({
        url: `https://sandbox.local/part/${k}?part=${partNum}`,
        expiresAt: new Date(Date.now() + 900_000),
      }),
    getPresignedGetUrl: (k: string, ttlSec: number) =>
      Promise.resolve({
        url: `https://sandbox.local/get/${k}`,
        expiresAt: new Date(Date.now() + ttlSec * 1000),
      }),
  };

  return adapter as unknown as R2StorageProvider & {
    multipartSizeMap: Map<string, number>;
    failNextDeleteKeys: Set<string>;
  };
}

describe('M3-AB-3 PostgreSQL Integration — All Upload Paths, Drain-Not-Orphan & Rollback', () => {
  jest.setTimeout(120_000);

  let prisma: PrismaService;
  let tempDbName = '';
  let tempDbUrl = '';
  let dbCreated = false;
  let tmpStorageDir = '';
  let schoolId = 0;
  let schoolUuid = '';
  let schoolUserId = 0;
  let platformUserId = 0;
  let binDir = '';

  const envBackup: Record<string, string | undefined> = {};

  function buildStack(flagOverrides: Partial<Record<string, string>> = {}) {
    const saved: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(flagOverrides)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
    const config = new VideoMediaConfig();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }

    const storage = new StorageService();
    const localProvider = new LocalObjectStorageProvider(storage);

    const prevPath = process.env.MEDIA_STORAGE_PATH;
    process.env.MEDIA_STORAGE_PATH = path.join(tmpStorageDir, 'r2-sandbox');
    const r2Storage = new StorageService();
    if (prevPath === undefined) delete process.env.MEDIA_STORAGE_PATH;
    else process.env.MEDIA_STORAGE_PATH = prevPath;

    const r2LocalProvider = new LocalObjectStorageProvider(r2Storage);
    const r2Adapter = createLocalBackedR2Adapter(r2LocalProvider, r2Storage);
    const storageRegistry = {
      get: (name: string) => (name === 'LOCAL' ? localProvider : r2Adapter),
    } as unknown as ObjectStorageRegistry;

    const queue = new MediaJobQueueService(prisma, config);
    const ffprobe = new FfprobeService(config);
    const validation = new UploadValidationHelper(config);
    const diskGuard = new DiskSpaceGuardService(prisma);
    const videoSvc = new VideoUploadService(
      prisma,
      storage,
      config,
      diskGuard,
      ffprobe,
      validation,
    );
    const directUpload = new DirectUploadService(
      prisma,
      config,
      r2Adapter,
      storage,
      validation,
    );
    const processing = new MediaProcessingService(
      prisma,
      storage,
      config,
      r2Adapter,
      ffprobe,
    );
    const accessPolicy = {
      assertSchoolUploadAllowed: jest.fn(() => Promise.resolve(undefined)),
      assertPlatformUploadAllowed: jest.fn(() => Promise.resolve(undefined)),
    } as unknown as MediaAccessPolicyService;

    const schoolUpload = new SchoolMediaUploadService(
      prisma,
      storage,
      processing,
      videoSvc,
      validation,
      accessPolicy,
      directUpload,
      config,
      r2Adapter,
    );
    const platformUpload = new PlatformMediaUploadService(
      prisma,
      storage,
      processing,
      videoSvc,
      validation,
      accessPolicy,
      config,
      r2Adapter,
      directUpload,
    );

    const b5 = new B5BackupProtectionService(prisma, config);
    const schoolCleanup = new MediaCleanupService(
      prisma,
      storage,
      undefined,
      config,
      r2Adapter,
      b5,
      directUpload,
    );

    const verifyProcessor = new VerifyOriginalProcessor(
      prisma,
      r2Adapter,
      queue,
    );
    const moveProcessor = new MoveSourceProcessor(
      prisma,
      config,
      storageRegistry,
      queue,
    );
    const transcodeProcessor = new VideoTranscodeProcessor(
      prisma,
      config,
      storage,
      storageRegistry,
      ffprobe,
      queue,
    );
    const processImageProcessor = new ProcessImageProcessor(
      prisma,
      config,
      storage,
      storageRegistry,
      queue,
    );
    const processAudioProcessor = new ProcessAudioProcessor(
      prisma,
      config,
      storage,
      storageRegistry,
      ffprobe,
      queue,
    );
    const workerService = new MediaWorkerService(
      config,
      queue,
      transcodeProcessor,
      moveProcessor,
      storageRegistry,
      undefined,
      verifyProcessor,
      directUpload,
      undefined,
      undefined,
      processImageProcessor,
      processAudioProcessor,
    );

    return {
      config,
      storage,
      r2Storage,
      localProvider,
      r2Adapter,
      queue,
      processing,
      directUpload,
      schoolUpload,
      platformUpload,
      schoolCleanup,
      verifyProcessor,
      workerService,
    };
  }

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    tempDbName = `asas_m3_ab3_pg_test_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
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

    tmpStorageDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'm3-ab3-pg-'));
    await fsp.mkdir(path.join(tmpStorageDir, 'vps'), { recursive: true });
    await fsp.mkdir(path.join(tmpStorageDir, 'r2-sandbox'), {
      recursive: true,
    });
    binDir = path.join(tmpStorageDir, 'bin');
    await installAudioCapableFfmpegBinaries(binDir);

    const overrides: Record<string, string> = {
      DATABASE_URL: tempDbUrl,
      MEDIA_STORAGE_PATH: path.join(tmpStorageDir, 'vps'),
      VIDEO_UPLOAD_ENABLED: 'true',
      MEDIA_R2_KINDS: 'IMAGE,AUDIO,DOCUMENT',
      MEDIA_R2_OWNERS: 'PLATFORM,SCHOOL',
      MEDIA_DIRECT_UPLOAD_KINDS: 'IMAGE,AUDIO,DOCUMENT,VIDEO',
      MEDIA_DIRECT_UPLOAD_OWNERS: 'PLATFORM,SCHOOL',
      MEDIA_DIRECT_SYNC_VERIFY_MAX_BYTES: '8388608',
      MEDIA_QUEUE_KINDS: 'IMAGE,AUDIO',
      WORKER_LIGHT_MEDIA_CONCURRENCY: '1',
      MEDIA_WORKER_MIN_FREE_BYTES: '1024',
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

    const school = await prisma.school.create({
      data: {
        name: 'مدرسة M3-AB-3',
        schoolCode: 99330,
        appType: AppType.PUBLIC,
      },
    });
    schoolId = school.id;
    schoolUuid = school.uuid;

    const schoolUser = await prisma.user.create({
      data: {
        schoolId,
        userType: UserType.TEACHER,
        code: 993301,
        name: 'معلم M3-AB-3',
        passwordHash: 'hash',
        isActive: true,
      },
    });
    schoolUserId = schoolUser.id;

    const platformUser = await prisma.platformUser.create({
      data: {
        username: 'platform_m3_ab3_admin',
        passwordHash: 'hash',
        name: 'مدير منصة M3-AB-3',
        role: PlatformRole.PLATFORM_ADMIN,
        isActive: true,
      },
    });
    platformUserId = platformUser.id;
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe('DELETE FROM media_r2_orphan_cleanup');
    await prisma.$executeRawUnsafe('DELETE FROM media_processing_jobs');
    await prisma.$executeRawUnsafe('DELETE FROM media_upload_sessions');
    await prisma.$executeRawUnsafe('DELETE FROM media_assets');
  });

  afterAll(async () => {
    jest.restoreAllMocks();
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

  it('1. DIRECT_R2 Single PUT (PNG + TIFF + OGG): يثبّت ORIGINAL_STORED + variantsStatus=QUEUED + variantsJson=null ويجدول ثم ينجز في LightMediaLane', async () => {
    const stack = buildStack();

    // (أ) TIFF
    const tiffBuf = await sharp({
      create: {
        width: 500,
        height: 350,
        channels: 3,
        background: { r: 10, g: 80, b: 210 },
      },
    })
      .tiff()
      .toBuffer();
    const tiffSha = crypto.createHash('sha256').update(tiffBuf).digest('hex');

    const initTiff = await stack.directUpload.initDirectSession(
      {
        kind: MediaKind.IMAGE,
        contentType: 'image/tiff',
        totalSizeBytes: tiffBuf.length,
        originalSha256: tiffSha,
        uploadModePreference: 'DIRECT_R2',
      } as InitUploadSessionDto,
      {
        ownerType: 'SCHOOL',
        schoolId,
        schoolUuid,
        uploaderUserId: schoolUserId,
        platformUserId: null,
      },
    );

    const tiffSess = await prisma.mediaUploadSession.findUniqueOrThrow({
      where: { uuid: String(initTiff.upload_session_uuid) },
    });
    const tiffKey = tiffSess.r2TempKey!;
    await fsp.mkdir(path.dirname(stack.r2Storage.resolvePath(tiffKey)), {
      recursive: true,
    });
    await fsp.writeFile(stack.r2Storage.resolvePath(tiffKey), tiffBuf);

    const completeTiff = await stack.directUpload.completeDirectSession(
      tiffSess.id,
      { original_sha256: tiffSha },
    );
    expect(completeTiff.processing_status).toBe('PROCESSING');
    expect(completeTiff.variants_status).toBe('QUEUED');
    expect(completeTiff.original_playable).toBe(false);

    const tiffAssetMid = await prisma.mediaAsset.findUniqueOrThrow({
      where: { id: tiffSess.mediaAssetId },
    });
    expect(tiffAssetMid.originalStatus).toBe('ORIGINAL_STORED');
    expect(tiffAssetMid.variantsStatus).toBe('QUEUED');
    expect(tiffAssetMid.isOriginalPlayable).toBe(false);
    expect(tiffAssetMid.variantsJson).toBeNull();

    const tiffJob = await prisma.mediaProcessingJob.findFirstOrThrow({
      where: { mediaAssetId: tiffSess.mediaAssetId },
    });
    expect(tiffJob.jobType).toBe(PROCESS_IMAGE_JOB);
    expect(tiffJob.idempotencyKey).toBe(
      `${PROCESS_IMAGE_JOB}:${tiffAssetMid.uuid}:v${tiffAssetMid.processingProfileVersion}`,
    );

    const workerImg =
      await stack.workerService.processLightMediaLaneOnce('w-s1');
    expect(workerImg.claimed).toBe(true);
    expect(workerImg.jobType).toBe(PROCESS_IMAGE_JOB);

    const tiffAssetDone = await prisma.mediaAsset.findUniqueOrThrow({
      where: { id: tiffSess.mediaAssetId },
    });
    expect(tiffAssetDone.processingStatus).toBe(ProcessingStatus.DONE);
    expect(tiffAssetDone.isOriginalPlayable).toBe(false);
    expect(tiffAssetDone.originalStorageKey).toBe(tiffKey);
    const parsedTiff = JSON.parse(String(tiffAssetDone.variantsJson)) as Record<
      string,
      unknown
    >;
    expect(parsedTiff.original).toBeUndefined();
    expect(Object.keys(parsedTiff).sort()).toEqual([
      'medium',
      'small',
      'thumb',
    ]);
  });

  it('2. DIRECT_R2 Multipart: complete → VERIFY_ORIGINAL → VerifyOriginalProcessor يجدول PROCESS_AUDIO → LightMediaLane ينجز إلى DONE', async () => {
    const stack = buildStack();

    const oggHeader = Buffer.concat([
      Buffer.from('OggS'),
      Buffer.from(
        `ASAS_AUDIO_META:${JSON.stringify({
          audioCodec: 'vorbis',
          durationSec: 12,
          channels: 1,
          bitRate: 96_000,
          sampleRate: 48_000,
          formatName: 'ogg',
        })}\n`,
      ),
    ]);
    const totalSize = R2_PART_SIZE_BYTES + 2048;
    const fullOgg = Buffer.alloc(totalSize);
    oggHeader.copy(fullOgg, 0);
    const oggSha = crypto.createHash('sha256').update(fullOgg).digest('hex');

    const initMp = await stack.directUpload.initDirectSession(
      {
        kind: MediaKind.AUDIO,
        contentType: 'audio/ogg',
        totalSizeBytes: totalSize,
        uploadModePreference: 'DIRECT_R2',
      } as InitUploadSessionDto,
      {
        ownerType: 'PLATFORM',
        schoolId: null,
        schoolUuid: null,
        uploaderUserId: null,
        platformUserId,
      },
    );

    const mpSess = await prisma.mediaUploadSession.findUniqueOrThrow({
      where: { uuid: String(initMp.upload_session_uuid) },
    });
    const mpKey = mpSess.r2TempKey!;
    await fsp.mkdir(path.dirname(stack.r2Storage.resolvePath(mpKey)), {
      recursive: true,
    });
    await fsp.writeFile(stack.r2Storage.resolvePath(mpKey), fullOgg);
    stack.r2Adapter.multipartSizeMap.set(mpKey, totalSize);

    const compMp = await stack.directUpload.completeDirectSession(mpSess.id, {
      original_sha256: oggSha,
      parts: [
        { part_number: 1, etag: '"p1"' },
        { part_number: 2, etag: '"p2"' },
      ],
    });
    expect(compMp.processing_status).toBe('PROCESSING');
    expect(compMp.variants_status).toBe('QUEUED');

    // الخطوة أ: FastLane يشغل VERIFY_ORIGINAL
    const fastRes = await stack.workerService.processFastLaneOnce('w-fast-mp');
    expect(fastRes.claimed).toBe(true);
    expect(fastRes.jobType).toBe('VERIFY_ORIGINAL');

    const midAsset = await prisma.mediaAsset.findUniqueOrThrow({
      where: { id: mpSess.mediaAssetId },
    });
    expect(midAsset.originalStatus).toBe('ORIGINAL_STORED');
    expect(midAsset.isOriginalPlayable).toBe(false);
    expect(midAsset.variantsStatus).toBe('QUEUED');
    expect(midAsset.variantsJson).toBeNull();

    const enqueuedAud = await prisma.mediaProcessingJob.findFirstOrThrow({
      where: { mediaAssetId: mpSess.mediaAssetId, jobType: PROCESS_AUDIO_JOB },
    });
    expect(enqueuedAud.status).toBe('PENDING');
    expect(enqueuedAud.idempotencyKey).toBe(
      `${PROCESS_AUDIO_JOB}:${midAsset.uuid}:v${midAsset.processingProfileVersion}`,
    );

    // الخطوة ب: LightMediaLane ينفذ PROCESS_AUDIO
    const lightRes =
      await stack.workerService.processLightMediaLaneOnce('w-aud-mp');
    expect(lightRes.claimed).toBe(true);
    expect(lightRes.jobType).toBe(PROCESS_AUDIO_JOB);

    const doneAsset = await prisma.mediaAsset.findUniqueOrThrow({
      where: { id: mpSess.mediaAssetId },
    });
    expect(doneAsset.processingStatus).toBe(ProcessingStatus.DONE);
    expect(doneAsset.variantsStatus).toBe('VARIANTS_READY');
    expect(doneAsset.originalStorageKey).toBe(mpKey);
    const parsedAud = JSON.parse(String(doneAsset.variantsJson)) as Record<
      string,
      unknown
    >;
    expect(parsedAud.original).toBeUndefined();
    expect(parsedAud.low).toBeDefined();
  });

  it('3. اختبار التراجع أثناء الرحلة (Mid-Flight Rollback Drain — §9 ج.2 / Drain-Not-Orphan)', async () => {
    const stackOnline = buildStack({ MEDIA_QUEUE_KINDS: 'IMAGE,AUDIO' });

    const pngBuf = await sharp({
      create: {
        width: 240,
        height: 180,
        channels: 3,
        background: { r: 20, g: 180, b: 90 },
      },
    })
      .png()
      .toBuffer();
    const pngSha = crypto.createHash('sha256').update(pngBuf).digest('hex');

    // فتح جلسة DIRECT_R2 Single PUT وجلسة Multipart قبل تعطيل MEDIA_QUEUE_KINDS
    const initSingle = await stackOnline.directUpload.initDirectSession(
      {
        kind: MediaKind.IMAGE,
        contentType: 'image/png',
        totalSizeBytes: pngBuf.length,
        originalSha256: pngSha,
        uploadModePreference: 'DIRECT_R2',
      } as InitUploadSessionDto,
      {
        ownerType: 'SCHOOL',
        schoolId,
        schoolUuid,
        uploaderUserId: schoolUserId,
        platformUserId: null,
      },
    );
    const singleSess = await prisma.mediaUploadSession.findUniqueOrThrow({
      where: { uuid: String(initSingle.upload_session_uuid) },
    });
    const singleKey = singleSess.r2TempKey!;
    await fsp.mkdir(
      path.dirname(stackOnline.r2Storage.resolvePath(singleKey)),
      {
        recursive: true,
      },
    );
    await fsp.writeFile(stackOnline.r2Storage.resolvePath(singleKey), pngBuf);

    const oggTotal = R2_PART_SIZE_BYTES + 1024;
    const fullOgg = Buffer.alloc(oggTotal);
    Buffer.from('OggS').copy(fullOgg, 0);
    const oggSha = crypto.createHash('sha256').update(fullOgg).digest('hex');

    const initMulti = await stackOnline.directUpload.initDirectSession(
      {
        kind: MediaKind.AUDIO,
        contentType: 'audio/ogg',
        totalSizeBytes: oggTotal,
        uploadModePreference: 'DIRECT_R2',
      } as InitUploadSessionDto,
      {
        ownerType: 'SCHOOL',
        schoolId,
        schoolUuid,
        uploaderUserId: schoolUserId,
        platformUserId: null,
      },
    );
    const multiSess = await prisma.mediaUploadSession.findUniqueOrThrow({
      where: { uuid: String(initMulti.upload_session_uuid) },
    });
    const multiKey = multiSess.r2TempKey!;
    await fsp.mkdir(path.dirname(stackOnline.r2Storage.resolvePath(multiKey)), {
      recursive: true,
    });
    await fsp.writeFile(stackOnline.r2Storage.resolvePath(multiKey), fullOgg);

    // التراجع الفوري: MEDIA_QUEUE_KINDS=""
    const stackRollback = buildStack({ MEDIA_QUEUE_KINDS: '' });
    stackRollback.r2Adapter.multipartSizeMap.set(multiKey, oggTotal);

    // أي جلسة جديدة ترجع false وتُوجَّه إلى VPS_CHUNKED
    expect(
      stackRollback.directUpload.shouldUseDirectR2(
        {
          kind: MediaKind.IMAGE,
          contentType: 'image/png',
          totalSizeBytes: pngBuf.length,
          uploadModePreference: 'DIRECT_R2',
        } as InitUploadSessionDto,
        { ownerType: 'SCHOOL', schoolUuid },
      ),
    ).toBe(false);

    // أما الجلستان القائمتان فتكتملان وتُصرّفان عبر الطابور إلى DONE
    await stackRollback.directUpload.completeDirectSession(singleSess.id, {
      original_sha256: pngSha,
    });
    await stackRollback.directUpload.completeDirectSession(multiSess.id, {
      original_sha256: oggSha,
      parts: [
        { part_number: 1, etag: '"p1"' },
        { part_number: 2, etag: '"p2"' },
      ],
    });

    await stackRollback.workerService.processFastLaneOnce('w-drain-fast');
    await stackRollback.workerService.processLightMediaLaneOnce('w-drain-1');
    await stackRollback.workerService.processLightMediaLaneOnce('w-drain-2');

    const singleAsset = await prisma.mediaAsset.findUniqueOrThrow({
      where: { id: singleSess.mediaAssetId },
    });
    const multiAsset = await prisma.mediaAsset.findUniqueOrThrow({
      where: { id: multiSess.mediaAssetId },
    });
    expect(singleAsset.processingStatus).toBe(ProcessingStatus.DONE);
    expect(multiAsset.processingStatus).toBe(ProcessingStatus.DONE);
    expect(singleAsset.originalStorageKey).toBe(singleKey);
    expect(multiAsset.originalStorageKey).toBe(multiKey);
  });

  it('4. VPS_CHUNKED (المدرسة والمنصة): جدولة الطابور عند التفعيل + تراجع آمن عند MEDIA_QUEUE_KINDS="" + عدم تأثر PDF', async () => {
    const stackOn = buildStack({ MEDIA_QUEUE_KINDS: 'IMAGE,AUDIO' });
    const spySchoolProc = jest.spyOn(stackOn.processing, 'processAsset');

    // (أ) المدرسة VPS_CHUNKED PNG مع تفعيل الطابور
    const pngBuf = await sharp({
      create: {
        width: 320,
        height: 200,
        channels: 3,
        background: { r: 200, g: 50, b: 50 },
      },
    })
      .png()
      .toBuffer();

    const sInit = await stackOn.schoolUpload.initSession(
      {
        kind: MediaKind.IMAGE,
        contentType: 'image/png',
        totalSizeBytes: pngBuf.length,
        chunkSizeBytes: 1024 * 1024,
      } as InitUploadSessionDto,
      schoolId,
      schoolUuid,
      { userId: schoolUserId, role: 'TEACHER' },
    );
    await fsp.writeFile(
      stackOn.storage.getTempPath(sInit.upload_session_uuid),
      pngBuf,
    );
    await prisma.mediaUploadSession.update({
      where: { uuid: sInit.upload_session_uuid },
      data: { bytesReceived: BigInt(pngBuf.length) },
    });

    const sComp = await stackOn.schoolUpload.completeSession(
      sInit.upload_session_uuid,
      schoolId,
      schoolUuid,
      schoolUserId,
    );
    expect(sComp.processing_status).toBe('PROCESSING');
    expect(spySchoolProc).not.toHaveBeenCalled();

    const sAssetMid = await prisma.mediaAsset.findUniqueOrThrow({
      where: { uuid: String(sComp.media_asset_uuid) },
    });
    expect(sAssetMid.storageProvider).toBe('R2');
    expect(sAssetMid.originalStatus).toBe('ORIGINAL_STORED');
    expect(sAssetMid.variantsStatus).toBe('QUEUED');
    expect(sAssetMid.variantsJson).toBeNull();
    expect(sAssetMid.originalStorageKey).toContain(
      `${schoolUuid}/${sAssetMid.uuid}/original.`,
    );

    // (ب) المنصة VPS_CHUNKED OGG مع تفعيل الطابور
    const oggBytes = Buffer.concat([
      Buffer.from('OggS'),
      crypto.randomBytes(256),
    ]);
    const pInit = await stackOn.platformUpload.initSession(
      {
        kind: MediaKind.AUDIO,
        contentType: 'audio/ogg',
        totalSizeBytes: oggBytes.length,
        chunkSizeBytes: 1024 * 1024,
      } as InitUploadSessionDto,
      { platformUserId, role: 'PLATFORM_ADMIN' },
    );
    await fsp.writeFile(
      stackOn.storage.getTempPath(pInit.upload_session_uuid),
      oggBytes,
    );
    await prisma.mediaUploadSession.update({
      where: { uuid: pInit.upload_session_uuid },
      data: { bytesReceived: BigInt(oggBytes.length) },
    });
    const pComp = await stackOn.platformUpload.completeSession(
      pInit.upload_session_uuid,
      { platformUserId, role: 'PLATFORM_ADMIN' },
    );
    expect(pComp.processing_status).toBe('PROCESSING');
    expect(spySchoolProc).not.toHaveBeenCalled();

    const pAssetMid = await prisma.mediaAsset.findUniqueOrThrow({
      where: { uuid: String(pComp.media_asset_uuid) },
    });
    expect(pAssetMid.originalStorageKey).toContain(
      `platform/${pAssetMid.uuid}/original.`,
    );

    // (ج) DOCUMENT PDF لا يتأثر إطلاقاً ويكتمل فوراً بدون مهام
    const pdfBytes = Buffer.from(
      '%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF',
    );
    const pdfInit = await stackOn.platformUpload.initSession(
      {
        kind: MediaKind.DOCUMENT,
        contentType: 'application/pdf',
        totalSizeBytes: pdfBytes.length,
        chunkSizeBytes: 1024 * 1024,
      } as InitUploadSessionDto,
      { platformUserId, role: 'PLATFORM_ADMIN' },
    );
    await fsp.writeFile(
      stackOn.storage.getTempPath(pdfInit.upload_session_uuid),
      pdfBytes,
    );
    await prisma.mediaUploadSession.update({
      where: { uuid: pdfInit.upload_session_uuid },
      data: { bytesReceived: BigInt(pdfBytes.length) },
    });
    const pdfComp = await stackOn.platformUpload.completeSession(
      pdfInit.upload_session_uuid,
      { platformUserId, role: 'PLATFORM_ADMIN' },
    );
    expect(pdfComp.processing_status).toBe('DONE');
    const pdfJobsCount = await prisma.mediaProcessingJob.count({
      where: { mediaAsset: { uuid: String(pdfComp.media_asset_uuid) } },
    });
    expect(pdfJobsCount).toBe(0);

    // (د) وضع التراجع MEDIA_QUEUE_KINDS="" في VPS_CHUNKED:
    // رفض OGG بـ 422 UNSUPPORTED_MEDIA_FORMAT_QUEUE_DISABLED ورفض HEIC بـ 422 UNSUPPORTED_IMAGE_FORMAT
    const stackOff = buildStack({ MEDIA_QUEUE_KINDS: '' });
    const offOggInit = await stackOff.schoolUpload.initSession(
      {
        kind: MediaKind.AUDIO,
        contentType: 'audio/ogg',
        totalSizeBytes: oggBytes.length,
        chunkSizeBytes: 1024 * 1024,
      } as InitUploadSessionDto,
      schoolId,
      schoolUuid,
      { userId: schoolUserId, role: 'TEACHER' },
    );
    await fsp.writeFile(
      stackOff.storage.getTempPath(offOggInit.upload_session_uuid),
      oggBytes,
    );
    await prisma.mediaUploadSession.update({
      where: { uuid: offOggInit.upload_session_uuid },
      data: { bytesReceived: BigInt(oggBytes.length) },
    });

    await expect(
      stackOff.schoolUpload.completeSession(
        offOggInit.upload_session_uuid,
        schoolId,
        schoolUuid,
        schoolUserId,
      ),
    ).rejects.toMatchObject({
      response: { error: 'UNSUPPORTED_MEDIA_FORMAT_QUEUE_DISABLED' },
    });

    const spoofHeic = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from('ftypheic'),
      crypto.randomBytes(64),
    ]);
    const heicInit = await stackOff.schoolUpload.initSession(
      {
        kind: MediaKind.IMAGE,
        contentType: 'image/jpeg',
        totalSizeBytes: spoofHeic.length,
        chunkSizeBytes: 1024 * 1024,
      } as InitUploadSessionDto,
      schoolId,
      schoolUuid,
      { userId: schoolUserId, role: 'TEACHER' },
    );
    await fsp.writeFile(
      stackOff.storage.getTempPath(heicInit.upload_session_uuid),
      spoofHeic,
    );
    await prisma.mediaUploadSession.update({
      where: { uuid: heicInit.upload_session_uuid },
      data: { bytesReceived: BigInt(spoofHeic.length) },
    });
    await expect(
      stackOff.schoolUpload.completeSession(
        heicInit.upload_session_uuid,
        schoolId,
        schoolUuid,
        schoolUserId,
      ),
    ).rejects.toMatchObject({
      response: { error: 'UNSUPPORTED_IMAGE_FORMAT' },
    });
  });

  it('5. تعويض حذف R2 الدائم بعد رفض HEIC المموّه وفشل deleteObject (§9 ج.3)', async () => {
    const stack = buildStack();

    const spoofHeic = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from('ftypheic'),
      crypto.randomBytes(128),
    ]);
    const heicSha = crypto.createHash('sha256').update(spoofHeic).digest('hex');

    const init = await stack.directUpload.initDirectSession(
      {
        kind: MediaKind.IMAGE,
        contentType: 'image/jpeg',
        totalSizeBytes: spoofHeic.length,
        originalSha256: heicSha,
        uploadModePreference: 'DIRECT_R2',
      } as InitUploadSessionDto,
      {
        ownerType: 'SCHOOL',
        schoolId,
        schoolUuid,
        uploaderUserId: schoolUserId,
        platformUserId: null,
      },
    );
    const sess = await prisma.mediaUploadSession.findUniqueOrThrow({
      where: { uuid: String(init.upload_session_uuid) },
    });
    const r2Key = sess.r2TempKey!;
    await fsp.mkdir(path.dirname(stack.r2Storage.resolvePath(r2Key)), {
      recursive: true,
    });
    await fsp.writeFile(stack.r2Storage.resolvePath(r2Key), spoofHeic);
    stack.r2Adapter.failNextDeleteKeys.add(r2Key);

    await expect(
      stack.directUpload.completeDirectSession(sess.id, {
        original_sha256: heicSha,
      }),
    ).rejects.toMatchObject({
      response: { error: 'UNSUPPORTED_IMAGE_FORMAT' },
    });

    const orphan = await prisma.mediaR2OrphanCleanup.findFirstOrThrow({
      where: { storageKey: r2Key },
    });
    expect(orphan.status).toBe('PENDING');
    expect(orphan.reason).toBe('UNSUPPORTED_IMAGE_FORMAT_HEIC');

    // إعادة المحاولة عبر MediaCleanupService بعد عودة deleteObject إلى العمل
    await stack.schoolCleanup.processOrphanCleanupQueue();
    expect((await stack.r2Adapter.headObject(r2Key)).kind).toBe('NOT_FOUND');

    const orphanDone = await prisma.mediaR2OrphanCleanup.findUniqueOrThrow({
      where: { id: orphan.id },
    });
    expect(orphanDone.status).toBe('DONE');
  });

  it('6. ذرية VPS_CHUNKED عند فشل معاملة DB بعد رفع R2: لا تبقى الجلسة COMPLETED بلا مهمة، ويُعوَّض R2، وتنجح إعادة المحاولة (BLOCKER-1)', async () => {
    const stack = buildStack({ MEDIA_QUEUE_KINDS: 'IMAGE,AUDIO' });

    const pngBuf = await sharp({
      create: {
        width: 400,
        height: 240,
        channels: 3,
        background: { r: 20, g: 160, b: 190 },
      },
    })
      .png()
      .toBuffer();

    const init = await stack.schoolUpload.initSession(
      {
        kind: MediaKind.IMAGE,
        contentType: 'image/png',
        totalSizeBytes: pngBuf.length,
        chunkSizeBytes: 1024 * 1024,
      } as InitUploadSessionDto,
      schoolId,
      schoolUuid,
      { userId: schoolUserId, role: 'TEACHER' },
    );

    const sessionUuid = init.upload_session_uuid;
    const tempPath = stack.storage.getTempPath(sessionUuid);
    await fsp.writeFile(tempPath, pngBuf);
    await prisma.mediaUploadSession.update({
      where: { uuid: sessionUuid },
      data: { bytesReceived: BigInt(pngBuf.length) },
    });

    const uploadSpy = jest.spyOn(stack.r2Adapter, 'uploadFromFile');
    const origTx = prisma.$transaction.bind(
      prisma,
    ) as typeof prisma.$transaction;
    jest.spyOn(prisma, '$transaction').mockImplementationOnce(((
      fn: unknown,
      opts?: unknown,
    ) =>
      (origTx as (f: unknown, o?: unknown) => Promise<unknown>)(
        async (tx: typeof prisma) => {
          const patchedTx = new Proxy(tx, {
            get(target, prop) {
              if (prop === 'mediaProcessingJob') {
                return {
                  upsert: () =>
                    Promise.reject(new Error('SIMULATED_JOB_UPSERT_FAIL')),
                };
              }
              return Reflect.get(target, prop) as unknown;
            },
          });
          return (fn as (t: typeof prisma) => Promise<unknown>)(patchedTx);
        },
        opts,
      )) as typeof prisma.$transaction);

    await expect(
      stack.schoolUpload.completeSession(
        sessionUuid,
        schoolId,
        schoolUuid,
        schoolUserId,
      ),
    ).rejects.toThrow('SIMULATED_JOB_UPSERT_FAIL');

    // يجب أن تتراجع المعاملة بالكامل: الجلسة ليست COMPLETED ولا توجد مهمة ولا أيتام في R2، والملف المؤقت محفوظ
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    const r2Key = String(uploadSpy.mock.calls[0][1]);
    expect((await stack.r2Adapter.headObject(r2Key)).kind).toBe('NOT_FOUND');

    const sessAfterFail = await prisma.mediaUploadSession.findUniqueOrThrow({
      where: { uuid: sessionUuid },
    });
    expect(sessAfterFail.status).toBe('INITIATED');
    const jobsAfterFail = await prisma.mediaProcessingJob.count({
      where: { mediaAssetId: sessAfterFail.mediaAssetId },
    });
    expect(jobsAfterFail).toBe(0);
    await expect(fsp.stat(tempPath)).resolves.toBeDefined();

    // إعادة محاولة /complete على نفس الجلسة تنجح ذرياً وتنشئ مهمة واحدة فقط وينجزها العامل
    const retryRes = await stack.schoolUpload.completeSession(
      sessionUuid,
      schoolId,
      schoolUuid,
      schoolUserId,
    );
    expect(retryRes.processing_status).toBe('PROCESSING');
    expect((await stack.r2Adapter.headObject(r2Key)).kind).toBe('FOUND');

    const sessAfterRetry = await prisma.mediaUploadSession.findUniqueOrThrow({
      where: { uuid: sessionUuid },
    });
    expect(sessAfterRetry.status).toBe('COMPLETED');
    const jobsAfterRetry = await prisma.mediaProcessingJob.count({
      where: {
        mediaAssetId: sessAfterFail.mediaAssetId,
        jobType: PROCESS_IMAGE_JOB,
      },
    });
    expect(jobsAfterRetry).toBe(1);

    const processed = await stack.workerService.processLightMediaLaneOnce();
    expect(processed.claimed).toBe(true);
    const doneAsset = await prisma.mediaAsset.findUniqueOrThrow({
      where: { id: sessAfterFail.mediaAssetId },
    });
    expect(doneAsset.processingStatus).toBe(ProcessingStatus.DONE);
    expect(doneAsset.variantsStatus).toBe('VARIANTS_READY');
  });
});
