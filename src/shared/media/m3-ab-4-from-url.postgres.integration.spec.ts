// src/shared/media/m3-ab-4-from-url.postgres.integration.spec.ts
// ═══════════════════════════════════════════════════════════════
// 🐘 M3-AB-4 (M3-B) PostgreSQL Integration Tests — Unified from-url Queue Flow:
//   1. School & Platform from-url (MEDIA_QUEUE_KINDS="IMAGE,AUDIO"):
//      - SSRF-safe fetch → Magic Bytes → R2/LOCAL → ORIGINAL_STORED + QUEUED + variantsJson=null
//      - LightMediaLane processes PROCESS_IMAGE / PROCESS_AUDIO → DONE (original preserved)
//   2. R2 Upload Failure → 503 STORAGE_PROVIDER_UNAVAILABLE (NO silent LOCAL fallback)
//   3. DB TX Failure After R2 Upload → media_r2_orphan_cleanup (PENDING) → processOrphanCleanupQueue → DONE
//   4. SSRF Blocking + 422 HEIC + Rollback Mode (MEDIA_QUEUE_KINDS="")
// ═══════════════════════════════════════════════════════════════

import { Logger } from '@nestjs/common';
import { AppType, ProcessingStatus } from '@prisma/client';
import { execFile } from 'child_process';
import * as crypto from 'crypto';
import * as dns from 'dns';
import * as fsp from 'fs/promises';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import sharp from 'sharp';
import { promisify } from 'util';
import { PlatformMediaFromUrlService } from '../../platform/media/platform-media-from-url.service';
import { PrismaService } from '../../prisma/prisma.service';
import { MediaCleanupService } from '../../school/media/media-cleanup.service';
import { SchoolMediaFromUrlService } from '../../school/media/media-from-url.service';
import { B5BackupProtectionService } from './b5-backup-protection.service';
import { DirectUploadService } from './direct-upload.service';
import { FfprobeService } from './ffprobe.service';
import { computeFileDigest } from './file-digest.util';
import { LocalObjectStorageProvider } from './local-object-storage.provider';
import { MediaFromUrlImportService } from './media-from-url-import.service';
import { MediaProcessingService } from './media-processing.service';
import {
  CopyObjectOptions,
  LocalFileDigest,
  TransferOptions,
  UploadFromFileOptions,
} from './object-storage.interface';
import { ObjectStorageRegistry } from './object-storage.registry';
import { MediaJobQueueService } from './queue/media-job-queue.service';
import { R2StorageProvider } from './r2-storage.provider';
import { isForbiddenAddress } from './safe-url-fetcher';
import { StorageService } from './storage.service';
import { UploadValidationHelper } from './upload-validation.helper';
import { VideoMediaConfig } from './video-media.config';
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
  if (!/^asas_m3_ab4_pg_test_\d+_[a-f0-9]+$/.test(dbName)) {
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
  process.stdout.write('ffprobe version 6.1-m3-ab4-test\\n');
  process.exit(0);
}
const filePath = args[args.length - 1];
const fd = fs.openSync(filePath, 'r');
const head = Buffer.alloc(Math.min(4096, fs.fstatSync(fd).size));
fs.readSync(fd, head, 0, head.length, 0);
fs.closeSync(fd);
let meta = { audioCodec: 'vorbis', durationSec: 7.5, channels: 1, bitRate: 96000, sampleRate: 44100, formatName: 'ogg' };
const marker = 'ASAS_AUDIO_META:';
const idx = head.indexOf(Buffer.from(marker));
if (idx >= 0) {
  const endIdx = head.indexOf(0x0a, idx);
  const jsonStr = head.subarray(idx + marker.length, endIdx > idx ? endIdx : head.length).toString('utf8');
  try { meta = { ...meta, ...JSON.parse(jsonStr) }; } catch {}
} else if (filePath.endsWith('.m4a')) {
  meta = { audioCodec: 'aac', durationSec: 7.5, channels: 1, bitRate: 64000, sampleRate: 44100, formatName: 'mov,mp4,m4a' };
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
if (args.includes('-version')) { process.stdout.write('ffmpeg version 6.1-m3-ab4-test\\n'); process.exit(0); }
if (args.includes('-encoders')) { process.stdout.write(' V..... libx264\\n A..... aac\\n V..... libwebp\\n'); process.exit(0); }
if (args.includes('-decoders')) {
  process.stdout.write(' V..... h264\\n A..... aac\\n A..... vorbis\\n A..... opus\\n A..... flac\\n A..... amrnb\\n A..... amrwb\\n');
  process.exit(0);
}
if (args.includes('-muxers')) { process.stdout.write(' E mp4\\n E webp\\n'); process.exit(0); }
if (args.includes('-demuxers')) { process.stdout.write(' D  mov,mp4,m4a,3gp,3g2,mj2\\n'); process.exit(0); }
if (args.includes('-filters')) { process.stdout.write(' ... scale\\n ... format\\n'); process.exit(0); }

const outPath = args[args.length - 1];
const metaLine = 'ASAS_AUDIO_META:' + JSON.stringify({ audioCodec: 'aac', durationSec: 7.5, channels: 1, bitRate: 64000, sampleRate: 44100, formatName: 'mov,mp4,m4a' }) + '\\n';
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
  r2Storage: StorageService,
): R2StorageProvider & { failNextDeleteKeys: Set<string> } {
  const failNextDeleteKeys = new Set<string>();
  const adapter = {
    name: 'R2' as const,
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
      const abs = r2Storage.resolvePath(k);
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
      const d = await computeFileDigest(r2Storage.resolvePath(k));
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
  };
  return adapter as unknown as R2StorageProvider & {
    failNextDeleteKeys: Set<string>;
  };
}

describe('M3-AB-4 (M3-B) PostgreSQL Integration — Shared from-url Queue & Compensation', () => {
  jest.setTimeout(120_000);

  let prisma: PrismaService;
  let tempDbName = '';
  let tempDbUrl = '';
  let dbCreated = false;
  let tmpStorageDir = '';
  let schoolId = 0;
  let schoolUuid = '';
  let binDir = '';

  let httpServer: http.Server;
  let httpPort = 0;
  const fixtureBuffers = new Map<
    string,
    { buf?: Buffer; mime?: string; redirectTo?: string }
  >();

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

    const fromUrlImport = new MediaFromUrlImportService(
      prisma,
      storage,
      processing,
      config,
      r2Adapter,
    );
    const schoolFromUrl = new SchoolMediaFromUrlService(fromUrlImport);
    const platformFromUrl = new PlatformMediaFromUrlService(fromUrlImport);

    const b5 = new B5BackupProtectionService(prisma, config);
    const cleanup = new MediaCleanupService(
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
      r2Adapter,
      processing,
      fromUrlImport,
      schoolFromUrl,
      platformFromUrl,
      cleanup,
      workerService,
    };
  }

  function enableLocalHttpServerFetch(
    fromUrlImport: MediaFromUrlImportService,
  ) {
    const origImport = fromUrlImport.importFromUrl.bind(
      fromUrlImport,
    ) as typeof fromUrlImport.importFromUrl;
    jest.spyOn(fromUrlImport, 'importFromUrl').mockImplementation((p) =>
      origImport({
        ...p,
        fetchOptionsOverride: {
          testing: {
            allowedProtocols: ['http:'],
            allowedPorts: [String(httpPort)],
            lookup: ((
              _host: string,
              _opts: unknown,
              cb: (
                e: null,
                a: Array<{ address: string; family: number }>,
              ) => void,
            ) => {
              cb(null, [{ address: '127.0.0.1', family: 4 }]);
            }) as unknown as typeof dns.lookup,
            isForbidden: () => false,
          },
        },
      }),
    );
  }

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    tempDbName = `asas_m3_ab4_pg_test_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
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

    tmpStorageDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'm3-ab4-pg-'));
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
        name: 'مدرسة M3-AB-4',
        schoolCode: 99340,
        appType: AppType.PUBLIC,
      },
    });
    schoolId = school.id;
    schoolUuid = school.uuid;

    httpServer = http.createServer((req, res) => {
      const entry = fixtureBuffers.get(req.url ?? '');
      if (!entry) {
        res.writeHead(404);
        res.end();
        return;
      }
      if (entry.redirectTo) {
        res.writeHead(302, { Location: entry.redirectTo });
        res.end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': entry.mime ?? 'application/octet-stream',
      });
      res.end(entry.buf);
    });
    await new Promise<void>((resolve) => {
      httpServer.listen(0, '127.0.0.1', () => {
        const addr = httpServer.address();
        httpPort = typeof addr === 'object' && addr ? addr.port : 0;
        resolve();
      });
    });
  });

  beforeEach(async () => {
    fixtureBuffers.clear();
    await prisma.$executeRawUnsafe('DELETE FROM media_r2_orphan_cleanup');
    await prisma.$executeRawUnsafe('DELETE FROM media_processing_jobs');
    await prisma.$executeRawUnsafe('DELETE FROM media_upload_sessions');
    await prisma.$executeRawUnsafe('DELETE FROM media_assets');
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    if (httpServer) {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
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

  it('1. استيراد المدرسة والمنصة من URL عبر الطابور (TIFF + OGG): ينشئ الأصل والمهمة ذرياً ولا يشغّل processAsset وينجز عبر LightMediaLane', async () => {
    const stack = buildStack();
    enableLocalHttpServerFetch(stack.fromUrlImport);
    const procSpy = jest.spyOn(stack.processing, 'processAsset');

    const tiffBuf = await sharp({
      create: {
        width: 480,
        height: 300,
        channels: 3,
        background: { r: 30, g: 140, b: 220 },
      },
    })
      .tiff()
      .toBuffer();
    fixtureBuffers.set('/pic.bin', { buf: tiffBuf, mime: 'text/plain' });

    const oggBuf = Buffer.concat([
      Buffer.from('OggS'),
      Buffer.from(
        `ASAS_AUDIO_META:${JSON.stringify({
          audioCodec: 'vorbis',
          durationSec: 7.5,
          channels: 1,
          bitRate: 96_000,
          sampleRate: 48_000,
          formatName: 'ogg',
        })}\n`,
      ),
      crypto.randomBytes(256),
    ]);
    fixtureBuffers.set('/voice.ogg', {
      buf: oggBuf,
      mime: 'application/octet-stream',
    });

    const schoolRes = await stack.schoolFromUrl.createFromUrl(
      `http://cdn.external.test:${httpPort}/pic.bin`,
      'IMAGE',
      schoolId,
      schoolUuid,
      1,
    );
    expect(schoolRes.processing_status).toBe('PROCESSING');

    const platformRes = await stack.platformFromUrl.createFromUrl(
      `http://cdn.external.test:${httpPort}/voice.ogg`,
      'AUDIO',
      99,
    );
    expect(platformRes.processing_status).toBe('PROCESSING');
    expect(procSpy).not.toHaveBeenCalled();

    const sAssetMid = await prisma.mediaAsset.findUniqueOrThrow({
      where: { uuid: schoolRes.media_asset_uuid },
    });
    expect(sAssetMid.storageProvider).toBe('R2');
    expect(sAssetMid.originalStatus).toBe('ORIGINAL_STORED');
    expect(sAssetMid.isOriginalPlayable).toBe(false);
    expect(sAssetMid.variantsStatus).toBe('QUEUED');
    expect(sAssetMid.variantsJson).toBeNull();
    expect(sAssetMid.originalStorageKey).toBe(
      `${schoolUuid}/${sAssetMid.uuid}/original.tiff`,
    );

    const pAssetMid = await prisma.mediaAsset.findUniqueOrThrow({
      where: { uuid: platformRes.media_asset_uuid },
    });
    expect(pAssetMid.originalStorageKey).toBe(
      `platform/${pAssetMid.uuid}/original.ogg`,
    );

    const sJob = await prisma.mediaProcessingJob.findFirstOrThrow({
      where: { mediaAssetId: sAssetMid.id },
    });
    expect(sJob.jobType).toBe(PROCESS_IMAGE_JOB);
    expect(sJob.idempotencyKey).toBe(
      `${PROCESS_IMAGE_JOB}:${sAssetMid.uuid}:v${sAssetMid.processingProfileVersion}`,
    );

    const pJob = await prisma.mediaProcessingJob.findFirstOrThrow({
      where: { mediaAssetId: pAssetMid.id },
    });
    expect(pJob.jobType).toBe(PROCESS_AUDIO_JOB);
    expect(pJob.idempotencyKey).toBe(
      `${PROCESS_AUDIO_JOB}:${pAssetMid.uuid}:v${pAssetMid.processingProfileVersion}`,
    );

    // إنجاز المهمتين عبر LightMediaLane
    await stack.workerService.processLightMediaLaneOnce('w-url-1');
    await stack.workerService.processLightMediaLaneOnce('w-url-2');

    const sDone = await prisma.mediaAsset.findUniqueOrThrow({
      where: { id: sAssetMid.id },
    });
    expect(sDone.processingStatus).toBe(ProcessingStatus.DONE);
    expect(sDone.isOriginalPlayable).toBe(false);
    expect(sDone.originalStorageKey).toBe(
      `${schoolUuid}/${sAssetMid.uuid}/original.tiff`,
    );
    expect(
      (await stack.r2Adapter.headObject(sDone.originalStorageKey!)).kind,
    ).toBe('FOUND');
    const sVariants = JSON.parse(String(sDone.variantsJson)) as Record<
      string,
      unknown
    >;
    expect(sVariants.original).toBeUndefined();
    expect(Object.keys(sVariants).sort()).toEqual(['medium', 'small', 'thumb']);

    const pDone = await prisma.mediaAsset.findUniqueOrThrow({
      where: { id: pAssetMid.id },
    });
    expect(pDone.processingStatus).toBe(ProcessingStatus.DONE);
    expect(pDone.variantsStatus).toBe('VARIANTS_READY');
    expect(
      (await stack.r2Adapter.headObject(pDone.originalStorageKey!)).kind,
    ).toBe('FOUND');
    const pVariants = JSON.parse(String(pDone.variantsJson)) as Record<
      string,
      unknown
    >;
    expect(pVariants.original).toBeUndefined();
    expect(pVariants.low).toBeDefined();
  });

  it('2. تعطل رفع R2 في from-url يرمي 503 STORAGE_PROVIDER_UNAVAILABLE بلا سقوط صامت لـ LOCAL ولا سجلات يتيمة', async () => {
    const stack = buildStack();
    enableLocalHttpServerFetch(stack.fromUrlImport);

    const pngBuf = await sharp({
      create: {
        width: 120,
        height: 120,
        channels: 3,
        background: { r: 200, g: 100, b: 50 },
      },
    })
      .png()
      .toBuffer();
    fixtureBuffers.set('/r2fail.png', { buf: pngBuf, mime: 'image/png' });

    jest
      .spyOn(stack.r2Adapter, 'uploadFromFile')
      .mockRejectedValueOnce(new Error('R2_TIMEOUT'));

    await expect(
      stack.platformFromUrl.createFromUrl(
        `http://cdn.external.test:${httpPort}/r2fail.png`,
        'IMAGE',
        5,
      ),
    ).rejects.toMatchObject({
      status: 503,
      response: { error: 'STORAGE_PROVIDER_UNAVAILABLE' },
    });

    expect(await prisma.mediaAsset.count()).toBe(0);
    expect(await prisma.mediaProcessingJob.count()).toBe(0);
  });

  it('3. فشل معاملة DB بعد نجاح رفع R2 يدرج media_r2_orphan_cleanup ويُصفّى حتى NOT_FOUND (§9 ج.6)', async () => {
    const stack = buildStack();
    enableLocalHttpServerFetch(stack.fromUrlImport);

    const pngBuf = await sharp({
      create: {
        width: 160,
        height: 160,
        channels: 3,
        background: { r: 10, g: 180, b: 140 },
      },
    })
      .png()
      .toBuffer();
    fixtureBuffers.set('/txfail.png', { buf: pngBuf, mime: 'image/png' });

    let capturedKey = '';
    const origUpload = stack.r2Adapter.uploadFromFile.bind(
      stack.r2Adapter,
    ) as typeof stack.r2Adapter.uploadFromFile;
    jest
      .spyOn(stack.r2Adapter, 'uploadFromFile')
      .mockImplementationOnce((p, key, opts) => {
        capturedKey = key;
        stack.r2Adapter.failNextDeleteKeys.add(key);
        return origUpload(p, key, opts);
      });

    jest
      .spyOn(prisma, '$transaction')
      .mockRejectedValueOnce(new Error('PG_SERIALIZATION_FAILURE'));

    await expect(
      stack.schoolFromUrl.createFromUrl(
        `http://cdn.external.test:${httpPort}/txfail.png`,
        'IMAGE',
        schoolId,
        schoolUuid,
        1,
      ),
    ).rejects.toThrow('PG_SERIALIZATION_FAILURE');

    const orphan = await prisma.mediaR2OrphanCleanup.findFirstOrThrow({
      where: { storageKey: capturedKey },
    });
    expect(orphan.status).toBe('PENDING');
    expect(orphan.reason).toBe('FROM_URL_TX_FAILED_AFTER_R2_UPLOAD');
    expect((await stack.r2Adapter.headObject(capturedKey)).kind).toBe('FOUND');

    // تصريف طابور الأيتام بعد زوال العطل
    await stack.cleanup.processOrphanCleanupQueue();
    expect((await stack.r2Adapter.headObject(capturedKey)).kind).toBe(
      'NOT_FOUND',
    );
    const orphanDone = await prisma.mediaR2OrphanCleanup.findUniqueOrThrow({
      where: { id: orphan.id },
    });
    expect(orphanDone.status).toBe('DONE');
  });

  it('4. حماية SSRF ورفض HEIC بـ 422 ووضع التراجع MEDIA_QUEUE_KINDS="" (رفض OGG بـ 422 + fallback غير مدمّر لـ PNG)', async () => {
    const stackOn = buildStack({ MEDIA_QUEUE_KINDS: 'IMAGE,AUDIO' });

    // (أ) حظر SSRF الحقيقي بلا أي تجاوز اختباري
    await expect(
      stackOn.schoolFromUrl.createFromUrl(
        'https://127.0.0.1/secret.png',
        'IMAGE',
        schoolId,
        schoolUuid,
        1,
      ),
    ).rejects.toMatchObject({
      status: 400,
      response: { error: 'FROM_URL_FORBIDDEN_ADDRESS' },
    });
    await expect(
      stackOn.platformFromUrl.createFromUrl(
        'https://169.254.169.254/latest/meta-data',
        'IMAGE',
        1,
      ),
    ).rejects.toMatchObject({
      status: 400,
      response: { error: 'FROM_URL_FORBIDDEN_ADDRESS' },
    });

    // (ب) رفض HEIC من URL بـ 422 UNSUPPORTED_IMAGE_FORMAT
    enableLocalHttpServerFetch(stackOn.fromUrlImport);
    const heicBuf = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from('ftypheic'),
      crypto.randomBytes(64),
    ]);
    fixtureBuffers.set('/iphone.jpg', { buf: heicBuf, mime: 'image/jpeg' });
    await expect(
      stackOn.schoolFromUrl.createFromUrl(
        `http://cdn.external.test:${httpPort}/iphone.jpg`,
        'IMAGE',
        schoolId,
        schoolUuid,
        1,
      ),
    ).rejects.toMatchObject({
      status: 422,
      response: { error: 'UNSUPPORTED_IMAGE_FORMAT' },
    });

    // (ج) وضع التراجع MEDIA_QUEUE_KINDS=""
    const stackOff = buildStack({ MEDIA_QUEUE_KINDS: '' });
    enableLocalHttpServerFetch(stackOff.fromUrlImport);

    const oggBuf = Buffer.concat([Buffer.from('OggS'), crypto.randomBytes(64)]);
    fixtureBuffers.set('/voice-off.ogg', { buf: oggBuf, mime: 'audio/ogg' });
    await expect(
      stackOff.platformFromUrl.createFromUrl(
        `http://cdn.external.test:${httpPort}/voice-off.ogg`,
        'AUDIO',
        1,
      ),
    ).rejects.toMatchObject({
      status: 422,
      response: { error: 'UNSUPPORTED_MEDIA_FORMAT_QUEUE_DISABLED' },
    });

    const pngBuf = await sharp({
      create: {
        width: 300,
        height: 200,
        channels: 3,
        background: { r: 220, g: 180, b: 30 },
      },
    })
      .png()
      .toBuffer();
    fixtureBuffers.set('/fallback.png', { buf: pngBuf, mime: 'image/png' });

    const procSpy = jest.spyOn(stackOff.processing, 'processAsset');
    const fbRes = await stackOff.schoolFromUrl.createFromUrl(
      `http://cdn.external.test:${httpPort}/fallback.png`,
      'IMAGE',
      schoolId,
      schoolUuid,
      1,
    );
    expect(fbRes.processing_status).toBe('PROCESSING');
    expect(procSpy).toHaveBeenCalledTimes(1);
    await (procSpy.mock.results[0].value as Promise<void>);

    const fbDone = await prisma.mediaAsset.findUniqueOrThrow({
      where: { uuid: fbRes.media_asset_uuid },
    });
    expect(fbDone.processingStatus).toBe(ProcessingStatus.DONE);
    expect(fbDone.originalStorageKey).toBe(
      `${schoolUuid}/${fbRes.media_asset_uuid}/original.png`,
    );
    // الأصل الخام محفوظ على القرص ولم يُحذف في المسار الاحتياطي
    expect(await stackOff.storage.fileExists(fbDone.originalStorageKey!)).toBe(
      true,
    );
  });

  it('5. حالات الحافة لـ from-url: Redirect داخلي، MIME مخادع، تجاوز الحجم، Drain-Not-Orphan، وبقاء الأصل عند فشل المعالجة', async () => {
    const stackOn = buildStack({ MEDIA_QUEUE_KINDS: 'IMAGE,AUDIO' });

    const validPng = await sharp({
      create: {
        width: 240,
        height: 180,
        channels: 3,
        background: { r: 10, g: 120, b: 210 },
      },
    })
      .png()
      .toBuffer();
    fixtureBuffers.set('/ok.png', { buf: validPng, mime: 'image/png' });
    fixtureBuffers.set('/redir-local', {
      redirectTo: `http://169.254.169.254:${httpPort}/ok.png`,
    });
    fixtureBuffers.set('/fake-img.png', {
      buf: Buffer.from('%PDF-1.7 fake image'),
      mime: 'image/png',
    });
    fixtureBuffers.set('/oversized.png', {
      buf: validPng,
      mime: 'image/png',
    });
    // ملف يحمل ترويسة PNG صالحة لكن باقي البايتات تالفة -> يمر من Magic Bytes ويفشل عند sharp داخل العامل
    const corruptPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      crypto.randomBytes(256),
    ]);
    fixtureBuffers.set('/corrupt-body.png', {
      buf: corruptPng,
      mime: 'image/png',
    });

    // (أ) رفض Redirect إلى 169.254.169.254 بـ FROM_URL_FORBIDDEN_ADDRESS (عبر isForbiddenAddress الفعلي)
    const origImport = stackOn.fromUrlImport.importFromUrl.bind(
      stackOn.fromUrlImport,
    ) as typeof stackOn.fromUrlImport.importFromUrl;
    await expect(
      origImport({
        url: `http://cdn.external.test:${httpPort}/redir-local`,
        kind: 'IMAGE',
        ownerType: 'SCHOOL',
        schoolId,
        scopePrefix: schoolUuid,
        actorId: 1,
        fetchOptionsOverride: {
          testing: {
            allowedProtocols: ['http:'],
            allowedPorts: [String(httpPort)],
            lookup: ((
              _host: string,
              _opts: unknown,
              cb: (
                e: null,
                a: Array<{ address: string; family: number }>,
              ) => void,
            ) => {
              cb(null, [{ address: '127.0.0.1', family: 4 }]);
            }) as unknown as typeof dns.lookup,
            isForbidden: (ip: string) =>
              ip !== '127.0.0.1' && isForbiddenAddress(ip),
          },
        },
      }),
    ).rejects.toMatchObject({
      status: 400,
      response: { error: 'FROM_URL_FORBIDDEN_ADDRESS' },
    });

    // (ب) رفض PDF عند طلب IMAGE + رفض تجاوز الحجم (maxBytes=128)
    enableLocalHttpServerFetch(stackOn.fromUrlImport);
    await expect(
      stackOn.schoolFromUrl.createFromUrl(
        `http://cdn.external.test:${httpPort}/fake-img.png`,
        'IMAGE',
        schoolId,
        schoolUuid,
        1,
      ),
    ).rejects.toMatchObject({
      status: 400,
      response: { error: 'FROM_URL_CONTENT_MISMATCH' },
    });

    await expect(
      origImport({
        url: `http://cdn.external.test:${httpPort}/oversized.png`,
        kind: 'IMAGE',
        ownerType: 'PLATFORM',
        schoolId: null,
        scopePrefix: 'platform',
        actorId: 1,
        fetchOptionsOverride: {
          maxBytes: 128,
          testing: {
            allowedProtocols: ['http:'],
            allowedPorts: [String(httpPort)],
            lookup: ((
              _host: string,
              _opts: unknown,
              cb: (
                e: null,
                a: Array<{ address: string; family: number }>,
              ) => void,
            ) => {
              cb(null, [{ address: '127.0.0.1', family: 4 }]);
            }) as unknown as typeof dns.lookup,
            isForbidden: () => false,
          },
        },
      }),
    ).rejects.toMatchObject({
      status: 400,
      response: { error: 'FROM_URL_TOO_LARGE' },
    });

    expect(await prisma.mediaAsset.count()).toBe(0);

    // (ج) Drain-Not-Orphan: استيراد مع MEDIA_QUEUE_KINDS="IMAGE" ثم تصريفه بعامل بمكدس MEDIA_QUEUE_KINDS=""
    const drainImport = await stackOn.schoolFromUrl.createFromUrl(
      `http://cdn.external.test:${httpPort}/ok.png`,
      'IMAGE',
      schoolId,
      schoolUuid,
      1,
    );
    const stackOff = buildStack({ MEDIA_QUEUE_KINDS: '' });
    const drainWorkerRes =
      await stackOff.workerService.processLightMediaLaneOnce();
    expect(drainWorkerRes.claimed).toBe(true);
    const drainedAsset = await prisma.mediaAsset.findUniqueOrThrow({
      where: { uuid: drainImport.media_asset_uuid },
    });
    expect(drainedAsset.processingStatus).toBe(ProcessingStatus.DONE);
    expect(drainedAsset.variantsStatus).toBe('VARIANTS_READY');

    // (د) فشل المعالجة اللاحقة لملف تالف مستورد من URL: يتحول إلى ERROR + variantsJson=null ويبقى الأصل الخام في R2
    const corruptImport = await stackOn.platformFromUrl.createFromUrl(
      `http://cdn.external.test:${httpPort}/corrupt-body.png`,
      'IMAGE',
      1,
    );
    const corruptWorkerRes =
      await stackOn.workerService.processLightMediaLaneOnce();
    expect(corruptWorkerRes.claimed).toBe(true);
    const corruptAsset = await prisma.mediaAsset.findUniqueOrThrow({
      where: { uuid: corruptImport.media_asset_uuid },
    });
    expect(corruptAsset.processingStatus).toBe(ProcessingStatus.ERROR);
    expect(corruptAsset.variantsStatus).toBe('FAILED');
    expect(corruptAsset.isOriginalPlayable).toBe(false);
    expect(corruptAsset.variantsJson).toBeNull();
    expect(
      (await stackOn.r2Adapter.headObject(corruptAsset.originalStorageKey!))
        .kind,
    ).toBe('FOUND');
  });
});
