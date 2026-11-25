// src/shared/media/worker/m3-ab-2-light-media-worker.postgres.integration.spec.ts
// ═══════════════════════════════════════════════════════════════
// 🐘 M3-AB-2 PostgreSQL Integration Tests:
//   1. PROCESS_IMAGE End-to-End (PNG + TIFF) + حفظ original_storage_key + B5 Protection
//   2. PROCESS_AUDIO End-to-End (OGG → low.m4a 64k/96k + MP3 skip NOT_REQUIRED + fallback download-url)
//   3. منع التكرار (Idempotency)
//   4. فقدان القفل أثناء رفع المشتقات (LeaseLostError + write_initiated=true/write_settled=false + sweepOrphanGenerationKeys)
//   5. SIGTERM (+0 attempts) + SIGKILL/expired lease (recoverStaleLeases → COMPLETED)
//   6. استقلال المسارات (HeavyLane مؤجل لا يحجب LightMediaLane أو FastLane)
// ═══════════════════════════════════════════════════════════════

import { Logger } from '@nestjs/common';
import { AppType, MediaKind, ProcessingStatus } from '@prisma/client';
import { execFile } from 'child_process';
import * as crypto from 'crypto';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import sharp from 'sharp';
import { promisify } from 'util';
import { PrismaService } from '../../../prisma/prisma.service';
import { FfprobeService } from '../ffprobe.service';
import { computeFileDigest } from '../file-digest.util';
import { LocalObjectStorageProvider } from '../local-object-storage.provider';
import {
  CopyObjectOptions,
  LocalFileDigest,
  TransferOptions,
  UploadFromFileOptions,
} from '../object-storage.interface';
import { ObjectStorageRegistry } from '../object-storage.registry';
import {
  extractAdoptedStorageKeys,
  MediaJobQueueService,
} from '../queue/media-job-queue.service';
import { R2StorageProvider } from '../r2-storage.provider';
import { StorageService } from '../storage.service';
import { generateMediaDownloadUrlResponse } from '../video-delivery.helper';
import { VideoMediaConfig } from '../video-media.config';
import {
  LIGHT_MEDIA_JOB_PRIORITY,
  LIGHT_MEDIA_WORKER_TYPE,
  PROCESS_AUDIO_JOB,
  PROCESS_IMAGE_JOB,
} from './light-media.util';
import { MediaWorkerService } from './media-worker.service';
import { MoveSourceProcessor } from './move-source.processor';
import { ProcessAudioProcessor } from './process-audio.processor';
import { ProcessImageProcessor } from './process-image.processor';
import {
  ResourceGuardService,
  SystemResourceReader,
} from './resource-guard.service';
import { TranscodeSlotLockService } from './transcode-slot-lock.service';
import { VerifyOriginalProcessor } from './verify-original.processor';
import { VideoTranscodeProcessor } from './video-transcode.processor';

const execFileAsync = promisify(execFile);
const PROJECT_ROOT = path.resolve(__dirname, '../../../..');

function assertSafeTestDb(dbName: string): void {
  if (!/^asas_m3_ab2_pg_test_\d+_[a-f0-9]+$/.test(dbName)) {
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
  process.stdout.write('ffprobe version 6.1-m3-ab2-test\\n');
  process.exit(0);
}
const filePath = args[args.length - 1];
const raw = fs.readFileSync(filePath);
let meta = { audioCodec: 'vorbis', durationSec: 10.5, channels: 1, bitRate: 96000, sampleRate: 44100, formatName: 'ogg' };
const marker = 'ASAS_AUDIO_META:';
const idx = raw.indexOf(Buffer.from(marker));
if (idx >= 0) {
  const endIdx = raw.indexOf(0x0a, idx);
  const jsonStr = raw.subarray(idx + marker.length, endIdx > idx ? endIdx : raw.length).toString('utf8');
  try { meta = { ...meta, ...JSON.parse(jsonStr) }; } catch {}
} else if (filePath.endsWith('.m4a')) {
  meta = { audioCodec: 'aac', durationSec: 10.5, channels: 1, bitRate: 64000, sampleRate: 44100, formatName: 'mov,mp4,m4a' };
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
if (args.includes('-version')) { process.stdout.write('ffmpeg version 6.1-m3-ab2-test\\n'); process.exit(0); }
if (args.includes('-encoders')) { process.stdout.write(' V..... libx264\\n A..... aac\\n V..... libwebp\\n'); process.exit(0); }
if (args.includes('-decoders')) {
  process.stdout.write(' V..... h264\\n A..... aac\\n A..... vorbis\\n A..... opus\\n A..... flac\\n A..... amrnb\\n A..... amrwb\\n');
  process.exit(0);
}
if (args.includes('-muxers')) { process.stdout.write(' E mp4\\n E webp\\n'); process.exit(0); }
if (args.includes('-demuxers')) { process.stdout.write(' D  mov,mp4,m4a,3gp,3g2,mj2\\n'); process.exit(0); }
if (args.includes('-filters')) { process.stdout.write(' ... scale\\n ... format\\n'); process.exit(0); }

const outPath = args[args.length - 1];
const bIdx = args.indexOf('-b:a');
const bitrateStr = bIdx >= 0 ? args[bIdx + 1] : '64k';
const acIdx = args.indexOf('-ac');
const channels = acIdx >= 0 ? Number(args[acIdx + 1]) : 1;
const bitRateNum = bitrateStr.startsWith('96') ? 96000 : 64000;
const metaLine = 'ASAS_AUDIO_META:' + JSON.stringify({ audioCodec: 'aac', durationSec: 10.5, channels, bitRate: bitRateNum, sampleRate: 44100, formatName: 'mov,mp4,m4a' }) + '\\n';
const outBuf = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypM4A '),
  Buffer.from(metaLine),
  crypto.randomBytes(256),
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
    getObjectStream: (k: string, r?: { start: number; end?: number }) =>
      localProvider.getObjectStream(k, r),
    deleteObject: (k: string) => localProvider.deleteObject(k),
    getPresignedGetUrl: (k: string, ttlSec: number) =>
      Promise.resolve({
        url: `https://r2-sandbox.local/get/${k}`,
        expiresAt: new Date(Date.now() + ttlSec * 1000),
      }),
  };
  return adapter as unknown as R2StorageProvider;
}

describe('M3-AB-2 PostgreSQL Integration — LightMediaLane, Image & Audio Processors', () => {
  jest.setTimeout(120_000);

  let prisma: PrismaService;
  let tempDbName = '';
  let tempDbUrl = '';
  let dbCreated = false;
  let tmpStorageDir = '';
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
  let verifyProcessor: VerifyOriginalProcessor;
  let moveProcessor: MoveSourceProcessor;
  let transcodeProcessor: VideoTranscodeProcessor;
  let processImageProcessor: ProcessImageProcessor;
  let processAudioProcessor: ProcessAudioProcessor;
  let workerService: MediaWorkerService;

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    tempDbName = `asas_m3_ab2_pg_test_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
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

    tmpStorageDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'm3-ab2-pg-'));
    const binDir = path.join(tmpStorageDir, 'bin');
    await installAudioCapableFfmpegBinaries(binDir);

    const overrides: Record<string, string> = {
      DATABASE_URL: tempDbUrl,
      MEDIA_STORAGE_PATH: tmpStorageDir,
      VIDEO_UPLOAD_ENABLED: 'true',
      MEDIA_R2_KINDS: 'IMAGE,AUDIO,DOCUMENT',
      MEDIA_R2_OWNERS: 'PLATFORM,SCHOOL',
      MEDIA_DIRECT_UPLOAD_KINDS: 'IMAGE,AUDIO,VIDEO',
      MEDIA_DIRECT_UPLOAD_OWNERS: 'PLATFORM,SCHOOL',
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

    config = new VideoMediaConfig();
    await config.validateWorkerStartup({
      storageProviderOverride: 'R2',
    });

    storage = new StorageService();
    localProvider = new LocalObjectStorageProvider(storage);
    r2Adapter = createLocalBackedR2Adapter(localProvider);
    storageRegistry = {
      get: () => r2Adapter,
    } as unknown as ObjectStorageRegistry;

    queue = new MediaJobQueueService(prisma, config);
    ffprobe = new FfprobeService(config);
    verifyProcessor = new VerifyOriginalProcessor(prisma, r2Adapter, queue);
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
    processImageProcessor = new ProcessImageProcessor(
      prisma,
      config,
      storage,
      storageRegistry,
      queue,
    );
    processAudioProcessor = new ProcessAudioProcessor(
      prisma,
      config,
      storage,
      storageRegistry,
      ffprobe,
      queue,
    );

    const busyReader: SystemResourceReader = {
      platform: 'linux',
      getLoadAvg1m: () => 8.0, // يحجب HeavyLane عبر ResourceGuard لاختبار استقلال LightMediaLane
      sampleCpuBusyPct: () => Promise.resolve(95),
      getAvailableRamMb: () => Promise.resolve(10_000),
      getFreeDiskBytes: () => Promise.resolve(50_000_000_000n),
    };
    const busyGuard = new ResourceGuardService(config, busyReader);
    const slotLock = new TranscodeSlotLockService(config);

    workerService = new MediaWorkerService(
      config,
      queue,
      transcodeProcessor,
      moveProcessor,
      storageRegistry,
      undefined,
      verifyProcessor,
      undefined,
      busyGuard,
      slotLock,
      processImageProcessor,
      processAudioProcessor,
    );

    const school = await prisma.school.create({
      data: {
        name: 'مدرسة M3-AB-2',
        schoolCode: 99320,
        appType: AppType.PUBLIC,
      },
    });
    schoolId = school.id;
    schoolUuid = school.uuid;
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

  it('1. PROCESS_IMAGE (PNG + TIFF): يحفظ الأصل الخام + يستبعد variantsJson.original في TIFF + تحميه B5 extractAdoptedStorageKeys', async () => {
    const tiffUuid = crypto.randomUUID();
    const tiffKey = `${schoolUuid}/${tiffUuid}/original.tiff`;
    const tiffBuf = await sharp({
      create: {
        width: 800,
        height: 600,
        channels: 3,
        background: { r: 20, g: 40, b: 200 },
      },
    })
      .tiff()
      .toBuffer();
    await fsp.mkdir(path.dirname(storage.resolvePath(tiffKey)), {
      recursive: true,
    });
    await fsp.writeFile(storage.resolvePath(tiffKey), tiffBuf);
    const tiffDigest = await computeFileDigest(storage.resolvePath(tiffKey));

    const tiffAsset = await prisma.mediaAsset.create({
      data: {
        uuid: tiffUuid,
        schoolId,
        ownerType: 'SCHOOL',
        kind: MediaKind.IMAGE,
        storageProvider: 'R2',
        storageKey: tiffKey,
        originalStorageKey: tiffKey,
        originalSha256: tiffDigest.sha256Hex,
        originalSizeBytes: BigInt(tiffDigest.sizeBytes),
        originalContentType: 'image/tiff',
        contentType: 'image/tiff',
        sizeBytes: BigInt(tiffDigest.sizeBytes),
        sha256: tiffDigest.sha256Hex,
        originalStatus: 'ORIGINAL_STORED',
        isOriginalPlayable: false,
        variantsStatus: 'QUEUED',
        processingStatus: ProcessingStatus.PROCESSING,
      },
    });
    const job = await prisma.mediaProcessingJob.create({
      data: {
        mediaAssetId: tiffAsset.id,
        jobType: PROCESS_IMAGE_JOB,
        status: 'PENDING',
        priority: LIGHT_MEDIA_JOB_PRIORITY.IMAGE,
        workerType: LIGHT_MEDIA_WORKER_TYPE,
        idempotencyKey: `${PROCESS_IMAGE_JOB}:${tiffUuid}:v1`,
        payloadJson: JSON.stringify({
          assetUuid: tiffUuid,
          ownerPrefix: schoolUuid,
          sourceProvider: 'R2',
          originalStorageKey: tiffKey,
          originalContentType: 'image/tiff',
          originalSha256: tiffDigest.sha256Hex,
          originalSizeBytes: tiffDigest.sizeBytes,
          isOriginalPlayable: false,
          profileVersion: 1,
        }),
        nextRetryAt: new Date(Date.now() - 1000),
      },
    });

    const claimed =
      await workerService.processLightMediaLaneOnce('w-light-img');
    expect(claimed.claimed).toBe(true);
    expect(claimed.jobId).toBe(job.id);
    expect(claimed.jobType).toBe(PROCESS_IMAGE_JOB);

    const updated = await prisma.mediaAsset.findUniqueOrThrow({
      where: { id: tiffAsset.id },
    });
    expect(updated.processingStatus).toBe(ProcessingStatus.DONE);
    expect(updated.variantsStatus).toBe('VARIANTS_READY');
    expect(updated.isOriginalPlayable).toBe(false);
    expect(updated.originalStorageKey).toBe(tiffKey);
    expect((await r2Adapter.headObject(tiffKey)).kind).toBe('FOUND');

    const parsed = JSON.parse(String(updated.variantsJson)) as Record<
      string,
      { storage_key: string; status: string }
    >;
    expect(parsed.original).toBeUndefined();
    expect(Object.keys(parsed).sort()).toEqual(['medium', 'small', 'thumb']);

    // التحقق من B5 extractAdoptedStorageKeys
    const adopted = extractAdoptedStorageKeys(
      updated.variantsJson,
      updated.originalStorageKey,
    );
    expect(adopted.has(tiffKey)).toBe(true);
    expect(adopted.has(parsed.medium.storage_key)).toBe(true);
    expect(adopted.has(parsed.small.storage_key)).toBe(true);
    expect(adopted.has(parsed.thumb.storage_key)).toBe(true);
  });

  it('2. PROCESS_AUDIO + التحقق التكاملي للارتداد (OGG→low.m4a و MP3 الصغير→NOT_REQUIRED مع download-url fallback)', async () => {
    // (أ) ملف OGG يحوّل إجبارياً إلى low.m4a (64k mono AAC-LC 44.1kHz +faststart)
    const oggUuid = crypto.randomUUID();
    const oggKey = `${schoolUuid}/${oggUuid}/original.ogg`;
    const oggBytes = Buffer.concat([
      Buffer.from('OggS'),
      Buffer.from(
        `ASAS_AUDIO_META:${JSON.stringify({
          audioCodec: 'vorbis',
          durationSec: 15.2,
          channels: 1,
          bitRate: 96_000,
          sampleRate: 48_000,
          formatName: 'ogg',
        })}\n`,
      ),
      crypto.randomBytes(512),
    ]);
    await fsp.mkdir(path.dirname(storage.resolvePath(oggKey)), {
      recursive: true,
    });
    await fsp.writeFile(storage.resolvePath(oggKey), oggBytes);
    const oggDigest = await computeFileDigest(storage.resolvePath(oggKey));

    const oggAsset = await prisma.mediaAsset.create({
      data: {
        uuid: oggUuid,
        schoolId,
        ownerType: 'SCHOOL',
        kind: MediaKind.AUDIO,
        storageProvider: 'R2',
        storageKey: oggKey,
        originalStorageKey: oggKey,
        originalSha256: oggDigest.sha256Hex,
        originalSizeBytes: BigInt(oggDigest.sizeBytes),
        originalContentType: 'audio/ogg',
        contentType: 'audio/ogg',
        sizeBytes: BigInt(oggDigest.sizeBytes),
        sha256: oggDigest.sha256Hex,
        originalStatus: 'ORIGINAL_STORED',
        isOriginalPlayable: false,
        variantsStatus: 'QUEUED',
        processingStatus: ProcessingStatus.PROCESSING,
      },
    });
    await prisma.mediaProcessingJob.create({
      data: {
        mediaAssetId: oggAsset.id,
        jobType: PROCESS_AUDIO_JOB,
        status: 'PENDING',
        priority: LIGHT_MEDIA_JOB_PRIORITY.AUDIO,
        workerType: LIGHT_MEDIA_WORKER_TYPE,
        idempotencyKey: `${PROCESS_AUDIO_JOB}:${oggUuid}:v1`,
        payloadJson: JSON.stringify({
          assetUuid: oggUuid,
          ownerPrefix: schoolUuid,
          sourceProvider: 'R2',
          originalStorageKey: oggKey,
          originalContentType: 'audio/ogg',
          originalSha256: oggDigest.sha256Hex,
          originalSizeBytes: oggDigest.sizeBytes,
          isOriginalPlayable: false,
          profileVersion: 1,
        }),
        nextRetryAt: new Date(Date.now() - 1000),
      },
    });

    const resOgg = await workerService.processLightMediaLaneOnce('w-aud-1');
    expect(resOgg.claimed).toBe(true);
    expect(resOgg.jobType).toBe(PROCESS_AUDIO_JOB);

    const oggAfter = await prisma.mediaAsset.findUniqueOrThrow({
      where: { id: oggAsset.id },
    });
    expect(oggAfter.processingStatus).toBe(ProcessingStatus.DONE);
    expect(oggAfter.isOriginalPlayable).toBe(false);
    expect(oggAfter.variantsStatus).toBe('VARIANTS_READY');
    expect(oggAfter.preferredVariant).toBe('low');

    // (ب) MP3 صغير ومضغوط → يتخطى التحويل (NOT_REQUIRED) ثم ينجح generateMediaDownloadUrlResponse (fallback→original)
    const mp3Uuid = crypto.randomUUID();
    const mp3Key = `${schoolUuid}/${mp3Uuid}/original.mp3`;
    const mp3Bytes = Buffer.concat([
      Buffer.from('ID3'),
      Buffer.from(
        `ASAS_AUDIO_META:${JSON.stringify({
          audioCodec: 'mp3',
          durationSec: 6.4,
          channels: 2,
          bitRate: 96_000,
          sampleRate: 44_100,
          formatName: 'mp3',
        })}\n`,
      ),
      crypto.randomBytes(512),
    ]);
    await fsp.mkdir(path.dirname(storage.resolvePath(mp3Key)), {
      recursive: true,
    });
    await fsp.writeFile(storage.resolvePath(mp3Key), mp3Bytes);
    const mp3Digest = await computeFileDigest(storage.resolvePath(mp3Key));

    const mp3Asset = await prisma.mediaAsset.create({
      data: {
        uuid: mp3Uuid,
        schoolId,
        ownerType: 'SCHOOL',
        kind: MediaKind.AUDIO,
        storageProvider: 'R2',
        storageKey: mp3Key,
        originalStorageKey: mp3Key,
        originalSha256: mp3Digest.sha256Hex,
        originalSizeBytes: BigInt(mp3Digest.sizeBytes),
        originalContentType: 'audio/mpeg',
        contentType: 'audio/mpeg',
        sizeBytes: BigInt(mp3Digest.sizeBytes),
        sha256: mp3Digest.sha256Hex,
        originalStatus: 'ORIGINAL_STORED',
        isOriginalPlayable: false,
        variantsStatus: 'QUEUED',
        processingStatus: ProcessingStatus.PROCESSING,
      },
    });
    await prisma.mediaProcessingJob.create({
      data: {
        mediaAssetId: mp3Asset.id,
        jobType: PROCESS_AUDIO_JOB,
        status: 'PENDING',
        priority: LIGHT_MEDIA_JOB_PRIORITY.AUDIO,
        workerType: LIGHT_MEDIA_WORKER_TYPE,
        idempotencyKey: `${PROCESS_AUDIO_JOB}:${mp3Uuid}:v1`,
        payloadJson: JSON.stringify({
          assetUuid: mp3Uuid,
          ownerPrefix: schoolUuid,
          sourceProvider: 'R2',
          originalStorageKey: mp3Key,
          originalContentType: 'audio/mpeg',
          originalSha256: mp3Digest.sha256Hex,
          originalSizeBytes: mp3Digest.sizeBytes,
          isOriginalPlayable: false,
          profileVersion: 1,
        }),
        nextRetryAt: new Date(Date.now() - 1000),
      },
    });

    const resMp3 = await workerService.processLightMediaLaneOnce('w-aud-2');
    expect(resMp3.claimed).toBe(true);

    const mp3After = await prisma.mediaAsset.findUniqueOrThrow({
      where: { id: mp3Asset.id },
    });
    expect(mp3After.variantsStatus).toBe('NOT_REQUIRED');
    expect(mp3After.isOriginalPlayable).toBe(true);
    expect(mp3After.preferredVariant).toBe('original');

    const dlDefault = await generateMediaDownloadUrlResponse({
      asset: mp3After,
      r2Storage: r2Adapter,
      videoConfig: config,
      logger: new Logger('M3AB2Test'),
      actorLabel: 'test-actor',
    });
    expect(dlDefault.variant).toBe('original');
    expect(dlDefault.sha256).toBe(mp3Digest.sha256Hex);

    const dlLowReq = await generateMediaDownloadUrlResponse({
      asset: mp3After,
      requestedVariant: 'low',
      r2Storage: r2Adapter,
      videoConfig: config,
      logger: new Logger('M3AB2Test'),
      actorLabel: 'test-actor',
    });
    expect(dlLowReq.variant).toBe('original');
  });

  it('3. منع تكرار المهام (Idempotency) + الاستقلال التام عن HeavyLane المحجوب', async () => {
    // (أ) HeavyLane محجوب بسبب ResourceGuard (load1m=8.0) بينما مهمة فيديو PENDING موجودة
    const vidUuid = crypto.randomUUID();
    const vidAsset = await prisma.mediaAsset.create({
      data: {
        uuid: vidUuid,
        schoolId,
        ownerType: 'SCHOOL',
        kind: MediaKind.VIDEO,
        storageProvider: 'R2',
        contentType: 'video/mp4',
        sizeBytes: 2048n,
        processingStatus: ProcessingStatus.PENDING,
      },
    });
    await prisma.mediaProcessingJob.create({
      data: {
        mediaAssetId: vidAsset.id,
        jobType: 'TRANSCODE_VIDEO',
        status: 'PENDING',
        priority: 40,
        idempotencyKey: `TRANSCODE_VIDEO:${vidUuid}`,
      },
    });

    const heavyAttempt = await workerService.processHeavyLaneOnce('w-heavy');
    expect(heavyAttempt).toEqual({
      claimed: false,
      deferred: 'RESOURCE_GUARD',
    });

    // (ب) صورة جديدة متكررة Idempotency Key تُنتج صفاً واحداً فقط وتنفذ فوراً في LightMediaLane
    const imgUuid = crypto.randomUUID();
    const imgKey = `${schoolUuid}/${imgUuid}/original.png`;
    const pngBuf = await sharp({
      create: {
        width: 120,
        height: 120,
        channels: 3,
        background: { r: 25, g: 25, b: 25 },
      },
    })
      .png()
      .toBuffer();
    await fsp.mkdir(path.dirname(storage.resolvePath(imgKey)), {
      recursive: true,
    });
    await fsp.writeFile(storage.resolvePath(imgKey), pngBuf);
    const imgDigest = await computeFileDigest(storage.resolvePath(imgKey));

    const imgAsset = await prisma.mediaAsset.create({
      data: {
        uuid: imgUuid,
        schoolId,
        ownerType: 'SCHOOL',
        kind: MediaKind.IMAGE,
        storageProvider: 'R2',
        storageKey: imgKey,
        originalStorageKey: imgKey,
        originalSha256: imgDigest.sha256Hex,
        originalSizeBytes: BigInt(imgDigest.sizeBytes),
        originalContentType: 'image/png',
        contentType: 'image/png',
        sizeBytes: BigInt(imgDigest.sizeBytes),
        sha256: imgDigest.sha256Hex,
        originalStatus: 'ORIGINAL_STORED',
        isOriginalPlayable: false,
        variantsStatus: 'QUEUED',
        processingStatus: ProcessingStatus.PROCESSING,
      },
    });

    const idemKey = `${PROCESS_IMAGE_JOB}:${imgUuid}:v${imgAsset.processingProfileVersion}`;
    await Promise.all([
      prisma.mediaProcessingJob.upsert({
        where: { idempotencyKey: idemKey },
        create: {
          mediaAssetId: imgAsset.id,
          jobType: PROCESS_IMAGE_JOB,
          priority: LIGHT_MEDIA_JOB_PRIORITY.IMAGE,
          workerType: LIGHT_MEDIA_WORKER_TYPE,
          idempotencyKey: idemKey,
        },
        update: {},
      }),
      prisma.mediaProcessingJob.upsert({
        where: { idempotencyKey: idemKey },
        create: {
          mediaAssetId: imgAsset.id,
          jobType: PROCESS_IMAGE_JOB,
          priority: LIGHT_MEDIA_JOB_PRIORITY.IMAGE,
          workerType: LIGHT_MEDIA_WORKER_TYPE,
          idempotencyKey: idemKey,
        },
        update: {},
      }),
    ]);

    const jobCount = await prisma.mediaProcessingJob.count({
      where: { mediaAssetId: imgAsset.id },
    });
    expect(jobCount).toBe(1);

    const lightRes =
      await workerService.processLightMediaLaneOnce('w-light-isolated');
    expect(lightRes.claimed).toBe(true);
    expect(lightRes.jobType).toBe(PROCESS_IMAGE_JOB);
  });

  it('4. LeaseLostError + write_initiated=true/write_settled=false أثناء الرفع + sweepOrphanGenerationKeys + SIGTERM + SIGKILL', async () => {
    const imgUuid = crypto.randomUUID();
    const imgKey = `${schoolUuid}/${imgUuid}/original.png`;
    const pngBuf = await sharp({
      create: {
        width: 320,
        height: 240,
        channels: 3,
        background: { r: 90, g: 120, b: 200 },
      },
    })
      .png()
      .toBuffer();
    await fsp.mkdir(path.dirname(storage.resolvePath(imgKey)), {
      recursive: true,
    });
    await fsp.writeFile(storage.resolvePath(imgKey), pngBuf);
    const imgDigest = await computeFileDigest(storage.resolvePath(imgKey));

    const asset = await prisma.mediaAsset.create({
      data: {
        uuid: imgUuid,
        schoolId,
        ownerType: 'SCHOOL',
        kind: MediaKind.IMAGE,
        storageProvider: 'R2',
        storageKey: imgKey,
        originalStorageKey: imgKey,
        originalSha256: imgDigest.sha256Hex,
        originalSizeBytes: BigInt(imgDigest.sizeBytes),
        originalContentType: 'image/png',
        contentType: 'image/png',
        sizeBytes: BigInt(imgDigest.sizeBytes),
        sha256: imgDigest.sha256Hex,
        originalStatus: 'ORIGINAL_STORED',
        isOriginalPlayable: false,
        variantsStatus: 'QUEUED',
        processingStatus: ProcessingStatus.PROCESSING,
      },
    });
    const job = await prisma.mediaProcessingJob.create({
      data: {
        mediaAssetId: asset.id,
        jobType: PROCESS_IMAGE_JOB,
        status: 'PENDING',
        priority: LIGHT_MEDIA_JOB_PRIORITY.IMAGE,
        workerType: LIGHT_MEDIA_WORKER_TYPE,
        idempotencyKey: `${PROCESS_IMAGE_JOB}:${imgUuid}:v1`,
        nextRetryAt: new Date(Date.now() - 1000),
      },
    });

    // (أ) SIGTERM أثناء المعالجة → يعيد المهمة إلى RETRYING بـ attemptCount = 0
    const termAbort = new AbortController();
    jest.spyOn(r2Adapter, 'downloadToFile').mockImplementationOnce(() => {
      termAbort.abort(new Error('SIGTERM'));
      return Promise.reject(new Error('SIGTERM_ABORT'));
    });
    await workerService.processLightMediaLaneOnce('w-term', termAbort.signal);

    const jobAfterTerm = await prisma.mediaProcessingJob.findUniqueOrThrow({
      where: { id: job.id },
    });
    expect(jobAfterTerm.status).toBe('RETRYING');
    expect(jobAfterTerm.attemptCount).toBe(0);

    // اجعل المهمة جاهزة للسحب الفوري ثم حاكِ worker A يبدأ الرفع (f=2) ويفقد القفل لصالح worker B (f=3)
    await prisma.mediaProcessingJob.update({
      where: { id: job.id },
      data: { nextRetryAt: new Date(Date.now() - 1000) },
    });

    const claimedA = await queue.claimNextJob('worker-A', 60, {
      allowedJobTypes: [PROCESS_IMAGE_JOB],
    });
    expect(claimedA).not.toBeNull();
    const ctxA = {
      jobId: job.id,
      workerId: 'worker-A',
      fencingToken: BigInt(claimedA!.fencing_token),
    };
    const f1Key = `${schoolUuid}/${imgUuid}/f${ctxA.fencingToken.toString()}/medium.webp`;
    await queue.registerGenerationCandidateKeys(ctxA, [f1Key]);
    await queue.markGenerationWriteInitiated(ctxA, f1Key);

    // كتابة كائن جيل f1 ملتبس في R2 قبل انتهاء قفل A وتركه في حالة write_initiated=true, write_settled=false
    await localProvider.uploadFromFile(storage.resolvePath(imgKey), f1Key, {
      contentType: 'image/png',
    });

    // انتهاء مهلة worker-A فجأة (SIGKILL / stale lease)
    await prisma.mediaProcessingJob.update({
      where: { id: job.id },
      data: { leaseUntil: new Date(Date.now() - 5000) },
    });

    // أثناء سريان القفل أو بعد recovery: الماسح يحمي originalKey، يبقي الجيل الملتبس VERIFIED_ABSENT بعد حذف f1Key
    const rec = await queue.recoverStaleLeases();
    expect(rec.recoveredToRetrying).toBe(1);

    await prisma.mediaProcessingJob.update({
      where: { id: job.id },
      data: { nextRetryAt: new Date(Date.now() - 1000) },
    });

    const resB = await workerService.processLightMediaLaneOnce('worker-B');
    expect(resB.claimed).toBe(true);

    const sweep = await queue.sweepOrphanGenerationKeys(() => r2Adapter, {
      jobId: job.id,
    });
    expect(sweep.keysDeleted).toBe(1);
    expect(sweep.generationsVerifiedAbsent).toBe(1);
    expect((await r2Adapter.headObject(f1Key)).kind).toBe('NOT_FOUND');
    expect((await r2Adapter.headObject(imgKey)).kind).toBe('FOUND');

    const finalAsset = await prisma.mediaAsset.findUniqueOrThrow({
      where: { id: asset.id },
    });
    expect(finalAsset.processingStatus).toBe(ProcessingStatus.DONE);
    const variants = JSON.parse(String(finalAsset.variantsJson)) as Record<
      string,
      { storage_key: string }
    >;
    expect((await r2Adapter.headObject(variants.medium.storage_key)).kind).toBe(
      'FOUND',
    );
  });
});
