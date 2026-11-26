// src/tools/m35-vps-gate-runner.ts
// ═══════════════════════════════════════════════════════════════════════════
// 🛡️ بوابة التحقق الحية المعزولة على VPS — M3-AB + M3-C4 + M5-P2-1 + M4
//
// قيود الأمان المدمجة (Fail-Closed):
//   1. لا يعمل إلا إذا أشار DATABASE_URL إلى قاعدة asas_m35_bench* محلية.
//   2. لا يعمل مع وجود أي متغير R2_* إنتاجي في البيئة قبل فحص
//      assertSafeR2SandboxEnvironment(process.env) — يعمل حصراً ضد R2 Sandbox.
//   3. يدعم --cleanup-only --prefixes <p1,p2,...> كشبكة أمان مزدوجة مع trap EXIT.
// ═══════════════════════════════════════════════════════════════════════════

import 'dotenv/config';
import {
  AbortMultipartUploadCommand,
  DeleteObjectsCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';
import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { NestExpressApplication } from '@nestjs/platform-express';
import {
  AccessPeriodType,
  AppType,
  EnrollmentStatus,
  MediaKind,
  ProcessingStatus,
  UserType,
} from '@prisma/client';
import { execFile } from 'child_process';
import { createHash, randomUUID } from 'crypto';
import * as fsp from 'fs/promises';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import sharp from 'sharp';
import { promisify } from 'util';
import { AppModule } from '../app.module';
import { PrismaService } from '../prisma/prisma.service';
import { SCHOOL_AUTH_JWT } from '../school/auth/constants';
import { MediaUploadService } from '../school/media/media-upload.service';
import { FfprobeService } from '../shared/media/ffprobe.service';
import { MediaFromUrlImportService } from '../shared/media/media-from-url-import.service';
import { R2StorageProvider } from '../shared/media/r2-storage.provider';
import {
  assertSafeR2SandboxEnvironment,
  R2Credentials,
  VideoMediaConfig,
} from '../shared/media/video-media.config';
import { MediaWorkerService } from '../shared/media/worker/media-worker.service';
import { ResourceGuardService } from '../shared/media/worker/resource-guard.service';
import { applyWorkerLowPriority } from '../worker.main';

const execFileAsync = promisify(execFile);

interface InitPartInfo {
  part_number: number;
  upload_url: string;
}

interface InitSessionResponse {
  upload_session_uuid: string;
  media_asset_uuid: string;
  transport: string;
  upload_url?: string;
  required_headers?: Record<string, string>;
  part_size_bytes?: number;
  total_parts?: number;
  parts?: InitPartInfo[];
}

interface CompleteSessionResponse {
  original_status?: string;
  original_playable?: boolean;
  variants_status?: string;
  processing_status?: string;
  media_asset_uuid?: string;
}

interface DownloadUrlResponse {
  url: string;
  variant: string;
  is_original_fallback?: boolean;
}

interface ParsedVariantsManifestView {
  quality_ladder?: number[];
  preferred_variant?: string;
  thumb?: { storage_key?: string; sha256?: string; size_bytes?: number };
  variants?: Record<
    string,
    {
      storage_key?: string;
      sha256?: string;
      size_bytes?: number;
      status?: string;
    }
  >;
}

interface EndpointMetricSummary {
  endpoint: string;
  count: number;
  okCount: number;
  errorCount: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

interface GateReport {
  runId: string;
  startedAt: string;
  finishedAt?: string;
  passed: boolean;
  host: {
    hostname: string;
    platform: NodeJS.Platform;
    arch: string;
    cpus: number;
    nodeVersion: string;
    workerPid: number;
    workerNiceRequested: number;
    workerPriorityApplied: { applied: boolean; priority: number };
  };
  r2Sandbox: {
    bucketName: string;
    accountIdSuffix: string;
    prefixesUsed: string[];
  };
  phase1M3ab: Record<string, unknown>;
  phase2M3c4: Record<string, unknown>;
  phase3M5p21: Record<string, unknown>;
  cleanup: {
    deletedKeysCount: number;
    abortedMultipartCount: number;
    remainingObjectsCount: number;
    remainingMultipartCount: number;
  };
  error?: string;
}

function assertSafeIsolatedDatabaseUrl(databaseUrl: string | undefined): URL {
  if (!databaseUrl || !databaseUrl.trim()) {
    throw new Error('SAFETY: DATABASE_URL is required');
  }
  let parsed: URL;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new Error('SAFETY: DATABASE_URL is not a valid URL');
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost') {
    throw new Error(
      `SAFETY: DATABASE_URL host "${host}" must be localhost or 127.0.0.1`,
    );
  }
  const dbName = parsed.pathname.replace(/^\//, '').toLowerCase();
  if (!dbName.startsWith('asas_m35_bench') || dbName.includes('prod')) {
    throw new Error(
      `SAFETY: DATABASE_URL db "${dbName}" must start with asas_m35_bench and must not contain prod`,
    );
  }
  return parsed;
}

function hydrateSandboxR2Env(creds: R2Credentials): void {
  const endpoint = process.env.R2_SANDBOX_ENDPOINT;
  if (!endpoint) {
    throw new Error('SAFETY: R2_SANDBOX_ENDPOINT is missing');
  }
  process.env.R2_ACCOUNT_ID = creds.accountId;
  process.env.R2_ACCESS_KEY_ID = creds.accessKeyId;
  process.env.R2_SECRET_ACCESS_KEY = creds.secretAccessKey;
  process.env.R2_BUCKET_NAME = creds.bucketName;
  process.env.R2_ENDPOINT = endpoint;
}

function createSandboxS3Client(creds: R2Credentials): S3Client {
  const endpoint = process.env.R2_SANDBOX_ENDPOINT;
  if (!endpoint) {
    throw new Error('R2_SANDBOX_ENDPOINT is missing');
  }
  return new S3Client({
    region: 'auto',
    endpoint,
    forcePathStyle: true,
    credentials: {
      accessKeyId: creds.accessKeyId,
      secretAccessKey: creds.secretAccessKey,
    },
  });
}

async function purgeR2SandboxPrefixes(
  client: S3Client,
  bucket: string,
  prefixes: string[],
  explicitKeys: string[],
): Promise<{
  deletedKeysCount: number;
  abortedMultipartCount: number;
  remainingObjectsCount: number;
  remainingMultipartCount: number;
}> {
  const keySet = new Set<string>(explicitKeys.filter((k) => k.length > 0));
  let abortedMultipartCount = 0;

  for (const prefix of prefixes) {
    let continuationToken: string | undefined;
    do {
      const listed = await client.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }),
      );
      for (const obj of listed.Contents ?? []) {
        if (obj.Key) {
          keySet.add(obj.Key);
        }
      }
      continuationToken = listed.IsTruncated
        ? listed.NextContinuationToken
        : undefined;
    } while (continuationToken);

    const mpuList = await client.send(
      new ListMultipartUploadsCommand({
        Bucket: bucket,
        Prefix: prefix,
      }),
    );
    for (const upload of mpuList.Uploads ?? []) {
      if (upload.Key && upload.UploadId) {
        await client
          .send(
            new AbortMultipartUploadCommand({
              Bucket: bucket,
              Key: upload.Key,
              UploadId: upload.UploadId,
            }),
          )
          .catch(() => undefined);
        abortedMultipartCount++;
      }
    }
  }

  const allKeys = [...keySet];
  let deletedKeysCount = 0;
  for (let i = 0; i < allKeys.length; i += 1000) {
    const batch = allKeys.slice(i, i + 1000);
    if (batch.length === 0) continue;
    await client.send(
      new DeleteObjectsCommand({
        Bucket: bucket,
        Delete: {
          Objects: batch.map((Key) => ({ Key })),
          Quiet: true,
        },
      }),
    );
    deletedKeysCount += batch.length;
  }

  let remainingObjectsCount = 0;
  let remainingMultipartCount = 0;
  for (const prefix of prefixes) {
    const listedAfter = await client.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: prefix,
      }),
    );
    remainingObjectsCount += listedAfter.Contents?.length ?? 0;

    const mpuAfter = await client.send(
      new ListMultipartUploadsCommand({
        Bucket: bucket,
        Prefix: prefix,
      }),
    );
    remainingMultipartCount += mpuAfter.Uploads?.length ?? 0;
  }

  return {
    deletedKeysCount,
    abortedMultipartCount,
    remainingObjectsCount,
    remainingMultipartCount,
  };
}

function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

async function sha256File(filePath: string): Promise<{
  sha256Hex: string;
  sizeBytes: number;
}> {
  const buf = await fsp.readFile(filePath);
  return {
    sha256Hex: sha256Buffer(buf),
    sizeBytes: buf.length,
  };
}

function extractVariantsKeys(variantsJson: string | null): {
  parsed: ParsedVariantsManifestView;
  keys: string[];
} {
  if (!variantsJson) {
    return { parsed: {}, keys: [] };
  }
  const parsed = JSON.parse(variantsJson) as ParsedVariantsManifestView;
  const keys: string[] = [];
  if (parsed.thumb?.storage_key) {
    keys.push(parsed.thumb.storage_key);
  }
  for (const variant of Object.values(parsed.variants ?? {})) {
    if (variant?.storage_key) {
      keys.push(variant.storage_key);
    }
  }
  return { parsed, keys };
}

async function uploadBufferPresignedPut(
  url: string,
  body: Buffer,
  headers?: Record<string, string>,
): Promise<{ status: number; etag: string | null }> {
  const res = await fetch(url, {
    method: 'PUT',
    headers: { ...(headers ?? {}) },
    body: new Uint8Array(body),
  });
  return {
    status: res.status,
    etag: res.headers.get('etag'),
  };
}

async function directUploadFromBufferOrFile(params: {
  uploadService: MediaUploadService;
  prisma: PrismaService;
  schoolId: number;
  schoolUuid: string;
  teacherUserId: number;
  kind: MediaKind;
  contentType: string;
  filePath?: string;
  buffer?: Buffer;
}): Promise<{
  sessionUuid: string;
  assetUuid: string;
  sha256Hex: string;
  sizeBytes: number;
  completeResult: CompleteSessionResponse;
}> {
  const dataBuf =
    params.buffer ??
    (params.filePath ? await fsp.readFile(params.filePath) : Buffer.alloc(0));
  const sizeBytes = dataBuf.length;
  const sha256Hex = sha256Buffer(dataBuf);

  const initRes = (await params.uploadService.initSession(
    {
      kind: params.kind,
      contentType: params.contentType,
      totalSizeBytes: sizeBytes,
      uploadModePreference: 'DIRECT_R2',
      originalSha256: sha256Hex,
      clientRequestUuid: randomUUID(),
    },
    params.schoolId,
    params.schoolUuid,
    { userId: params.teacherUserId, role: 'TEACHER' },
  )) as InitSessionResponse;

  if (initRes.transport === 'DIRECT_R2_SINGLE_PUT') {
    if (!initRes.upload_url) {
      throw new Error('Expected upload_url for DIRECT_R2_SINGLE_PUT');
    }
    const putRes = await uploadBufferPresignedPut(
      initRes.upload_url,
      dataBuf,
      initRes.required_headers,
    );
    if (putRes.status !== 200) {
      throw new Error(`R2 SINGLE_PUT failed with HTTP ${putRes.status}`);
    }
    const completeResult = (await params.uploadService.completeSession(
      initRes.upload_session_uuid,
      params.schoolId,
      params.schoolUuid,
      params.teacherUserId,
      { original_sha256: sha256Hex },
    )) as CompleteSessionResponse;

    return {
      sessionUuid: initRes.upload_session_uuid,
      assetUuid: initRes.media_asset_uuid,
      sha256Hex,
      sizeBytes,
      completeResult,
    };
  }

  if (initRes.transport === 'DIRECT_R2_MULTIPART') {
    const partSize = initRes.part_size_bytes ?? 8 * 1024 * 1024;
    const parts = [...(initRes.parts ?? [])].sort(
      (a, b) => a.part_number - b.part_number,
    );
    const completedParts: Array<{ part_number: number; etag: string }> = [];

    for (const part of parts) {
      const start = (part.part_number - 1) * partSize;
      const end = Math.min(start + partSize, sizeBytes);
      const chunk = dataBuf.subarray(start, end);
      const putPart = await uploadBufferPresignedPut(part.upload_url, chunk);
      if (putPart.status !== 200 || !putPart.etag) {
        throw new Error(
          `R2 MULTIPART part #${part.part_number} failed (${putPart.status})`,
        );
      }
      completedParts.push({
        part_number: part.part_number,
        etag: putPart.etag,
      });
    }

    const completeResult = (await params.uploadService.completeSession(
      initRes.upload_session_uuid,
      params.schoolId,
      params.schoolUuid,
      params.teacherUserId,
      {
        parts: completedParts,
        original_sha256: sha256Hex,
      },
    )) as CompleteSessionResponse;

    return {
      sessionUuid: initRes.upload_session_uuid,
      assetUuid: initRes.media_asset_uuid,
      sha256Hex,
      sizeBytes,
      completeResult,
    };
  }

  throw new Error(`Unexpected transport "${initRes.transport}" for DIRECT_R2`);
}

async function generateTestVideo(
  ffmpegBin: string,
  outPath: string,
  args: string[],
): Promise<{ sha256Hex: string; sizeBytes: number }> {
  await execFileAsync(
    ffmpegBin,
    ['-y', '-hide_banner', '-loglevel', 'error', ...args, outPath],
    {
      timeout: 180_000,
      maxBuffer: 10 * 1024 * 1024,
    },
  );
  return sha256File(outPath);
}

async function readLinuxMemoryAndCgroup(): Promise<{
  load1m: number;
  memAvailableMb: number | null;
  cgroupMemoryPeakMb: number | null;
}> {
  const load1m = os.loadavg()[0] ?? 0;
  let memAvailableMb: number | null = null;
  let cgroupMemoryPeakMb: number | null = null;

  try {
    const meminfo = await fsp.readFile('/proc/meminfo', 'utf8');
    const match = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo);
    if (match) {
      memAvailableMb = Math.floor(Number(match[1]) / 1024);
    }
  } catch {
    // non-Linux fallback
  }

  try {
    const cgLine = await fsp.readFile('/proc/self/cgroup', 'utf8');
    const cgPath = cgLine.trim().split(':').pop() ?? '';
    if (cgPath) {
      const peakStr = await fsp.readFile(
        `/sys/fs/cgroup${cgPath}/memory.peak`,
        'utf8',
      );
      const peakBytes = Number(peakStr.trim());
      if (Number.isFinite(peakBytes)) {
        cgroupMemoryPeakMb = Math.round((peakBytes / (1024 * 1024)) * 10) / 10;
      }
    }
  } catch {
    // cgroup v2 memory.peak optional
  }

  return { load1m, memAvailableMb, cgroupMemoryPeakMb };
}

async function inspectFfmpegProcessPriority(): Promise<{
  activeCount: number;
  processes: Array<{ pid: number; ni: number; comm: string }>;
}> {
  try {
    const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,ni=,comm=']);
    const list: Array<{ pid: number; ni: number; comm: string }> = [];
    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 3) continue;
      const pid = Number(parts[0]);
      const ni = Number(parts[1]);
      const comm = parts.slice(2).join(' ');
      if (
        comm.includes('ffmpeg') &&
        Number.isFinite(pid) &&
        Number.isFinite(ni)
      ) {
        list.push({ pid, ni, comm });
      }
    }
    return { activeCount: list.length, processes: list };
  } catch {
    return { activeCount: 0, processes: [] };
  }
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return Math.round(sorted[idx] * 10) / 10;
}

function summarizeLatencies(
  endpoint: string,
  samples: Array<{ ok: boolean; ms: number }>,
): EndpointMetricSummary {
  const sorted = samples.map((s) => s.ms).sort((a, b) => a - b);
  const okCount = samples.filter((s) => s.ok).length;
  return {
    endpoint,
    count: samples.length,
    okCount,
    errorCount: samples.length - okCount,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    maxMs:
      sorted.length > 0 ? Math.round(sorted[sorted.length - 1] * 10) / 10 : 0,
  };
}

async function startLocalJpegFixtureServer(jpegBuf: Buffer): Promise<{
  url: string;
  port: number;
  close: () => Promise<void>;
}> {
  const server = http.createServer((req, res) => {
    if (req.url === '/sample.jpg') {
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Content-Length': String(jpegBuf.length),
      });
      res.end(jpegBuf);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind local fixture HTTP server');
  }

  return {
    url: `http://127.0.0.1:${address.port}/sample.jpg`,
    port: address.port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function runCleanupOnlyCli(argv: string[]): Promise<void> {
  const idx = argv.indexOf('--prefixes');
  const rawPrefixes = idx >= 0 ? (argv[idx + 1] ?? '') : '';
  const prefixes = rawPrefixes
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (prefixes.length === 0) {
    process.stdout.write(
      JSON.stringify({
        ok: true,
        note: 'No prefixes passed to --cleanup-only',
      }) + '\n',
    );
    return;
  }

  const creds = assertSafeR2SandboxEnvironment(process.env);
  const s3 = createSandboxS3Client(creds);
  const res = await purgeR2SandboxPrefixes(s3, creds.bucketName, prefixes, []);
  process.stdout.write(JSON.stringify({ ok: true, cleanup: res }) + '\n');
  if (res.remainingObjectsCount > 0 || res.remainingMultipartCount > 0) {
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes('--cleanup-only')) {
    await runCleanupOnlyCli(argv);
    return;
  }

  const logger = new Logger('M35VpsGateRunner');
  const runId = process.env.M35_RUN_ID || `m35_${Date.now()}`;
  const reportPath =
    process.env.M35_REPORT_PATH || '/tmp/m35-bench/m35-report.json';
  const fixturesDir = process.env.M35_FIXTURES_DIR || '/tmp/m35-bench/fixtures';

  // 1) حراس الأمان قبل أي إقلاع
  assertSafeIsolatedDatabaseUrl(process.env.DATABASE_URL);
  const sandboxCreds = assertSafeR2SandboxEnvironment(process.env);
  hydrateSandboxR2Env(sandboxCreds);

  await fsp.mkdir(fixturesDir, { recursive: true });
  await fsp.mkdir(path.dirname(reportPath), { recursive: true });

  const s3Client = createSandboxS3Client(sandboxCreds);
  const report: GateReport = {
    runId,
    startedAt: new Date().toISOString(),
    passed: false,
    host: {
      hostname: os.hostname(),
      platform: os.platform(),
      arch: os.arch(),
      cpus: os.cpus().length,
      nodeVersion: process.version,
      workerPid: process.pid,
      workerNiceRequested: Number(process.env.MEDIA_FFMPEG_NICE || '15'),
      workerPriorityApplied: { applied: false, priority: 15 },
    },
    r2Sandbox: {
      bucketName: sandboxCreds.bucketName,
      accountIdSuffix: sandboxCreds.accountId.slice(-6),
      prefixesUsed: [],
    },
    phase1M3ab: {},
    phase2M3c4: {},
    phase3M5p21: {},
    cleanup: {
      deletedKeysCount: 0,
      abortedMultipartCount: 0,
      remainingObjectsCount: 0,
      remainingMultipartCount: 0,
    },
  };

  let app: NestExpressApplication | null = null;
  let prismaCleanup: PrismaService | null = null;
  let r2Prefixes: string[] = [];
  const createdAssetUuids: string[] = [];

  try {
    app = await NestFactory.create<NestExpressApplication>(AppModule, {
      logger: ['error', 'warn'],
    });
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );

    const apiPort = Number(process.env.PORT || '3019');
    await app.listen(apiPort, '127.0.0.1');
    const baseUrl = `http://127.0.0.1:${apiPort}/api/v1`;

    const prisma = app.get(PrismaService);
    prismaCleanup = prisma;
    const config = app.get(VideoMediaConfig);
    const r2Provider = app.get(R2StorageProvider);
    const uploadService = app.get(MediaUploadService);
    const fromUrlService = app.get(MediaFromUrlImportService);
    const worker = app.get(MediaWorkerService);
    const resourceGuard = app.get(ResourceGuardService);
    const ffprobe = app.get(FfprobeService);
    const jwt = app.get(JwtService);

    await config.validateWorkerStartup();
    report.host.workerPriorityApplied = applyWorkerLowPriority(
      config.ffmpegNice,
      logger,
    );

    // 2) تهيئة مدرسة ومعلّم مسند وطالب داخل القاعدة المعزولة
    const schoolUuid = randomUUID();
    const school = await prisma.school.create({
      data: {
        uuid: schoolUuid,
        name: `M35 VPS Gate ${runId}`,
        schoolCode: 990000 + Math.floor(Math.random() * 9000),
        appType: AppType.PUBLIC,
        isActive: true,
      },
    });

    r2Prefixes = [
      `schools/${school.uuid}/`,
      `school/${school.uuid}/`,
      `media/${school.uuid}/`,
      `video-sources/ready/${school.uuid}/`,
      `video-sources/hold/${school.uuid}/`,
    ];
    report.r2Sandbox.prefixesUsed = r2Prefixes;
    if (process.env.M35_CLEANUP_PREFIXES_FILE) {
      await fsp.writeFile(
        process.env.M35_CLEANUP_PREFIXES_FILE,
        r2Prefixes.join(','),
        'utf8',
      );
    }

    const teacherUser = await prisma.user.create({
      data: {
        schoolId: school.id,
        userType: UserType.TEACHER,
        code: 2900000 + Math.floor(Math.random() * 90000),
        name: 'M35 Teacher',
        passwordHash: 'not-used-in-gate',
        isActive: true,
      },
    });
    await prisma.teacher.create({
      data: { userId: teacherUser.id },
    });

    const year = await prisma.year.create({
      data: { schoolId: school.id, name: '2026-M35', isCurrent: true },
    });
    const term = await prisma.term.create({
      data: { yearId: year.id, name: 'Term 1', orderIndex: 1, isCurrent: true },
    });
    const grade = await prisma.schoolGrade.create({
      data: {
        schoolId: school.id,
        displayName: 'Grade 1',
        sortOrder: 1,
        isActive: true,
      },
    });
    const section = await prisma.section.create({
      data: {
        gradeId: grade.id,
        name: 'A',
        orderIndex: 1,
        isActive: true,
      },
    });
    const subject = await prisma.subject.create({
      data: {
        schoolId: school.id,
        gradeId: grade.id,
        displayName: 'Math M35',
        isActive: true,
      },
    });
    const subjectSection = await prisma.subjectSection.create({
      data: { subjectId: subject.id, sectionId: section.id, isActive: true },
    });
    await prisma.subjectSectionTeacher.create({
      data: {
        subjectSectionId: subjectSection.id,
        teacherId: teacherUser.id,
        isActive: true,
      },
    });

    const teacherSession = await prisma.authSession.create({
      data: {
        userId: teacherUser.id,
        schoolId: school.id,
        refreshTokenHash: sha256Buffer(Buffer.from(randomUUID())),
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      },
    });
    const teacherJwt = jwt.sign(
      {
        sub: teacherUser.uuid,
        ut: 'TEACHER',
        sc: school.uuid,
        sid: teacherSession.uuid,
      },
      {
        issuer: SCHOOL_AUTH_JWT.issuer,
        audience: SCHOOL_AUTH_JWT.audience,
        expiresIn: '1h',
      },
    );

    const studentUser = await prisma.user.create({
      data: {
        schoolId: school.id,
        userType: UserType.STUDENT,
        code: 2950000 + Math.floor(Math.random() * 40000),
        name: 'M35 Student',
        passwordHash: 'not-used-in-gate',
        isActive: true,
      },
    });
    await prisma.student.create({
      data: { userId: studentUser.id },
    });
    await prisma.studentEnrollment.create({
      data: {
        studentId: studentUser.id,
        yearId: year.id,
        gradeId: grade.id,
        sectionId: section.id,
        status: EnrollmentStatus.ACTIVE,
        isCurrent: true,
      },
    });
    await prisma.studentAccessPeriod.create({
      data: {
        schoolId: school.id,
        studentUserId: studentUser.id,
        periodType: AccessPeriodType.TRIAL,
        startedAt: new Date(Date.now() - 60_000),
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      },
    });
    const studentSession = await prisma.authSession.create({
      data: {
        userId: studentUser.id,
        schoolId: school.id,
        refreshTokenHash: sha256Buffer(Buffer.from(randomUUID())),
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      },
    });
    const studentJwt = jwt.sign(
      {
        sub: studentUser.uuid,
        ut: 'STUDENT',
        sc: school.uuid,
        sid: studentSession.uuid,
      },
      {
        issuer: SCHOOL_AUTH_JWT.issuer,
        audience: SCHOOL_AUTH_JWT.audience,
        expiresIn: '1h',
      },
    );

    const teacherHeaders = {
      Authorization: `Bearer ${teacherJwt}`,
      'x-school-uuid': school.uuid,
    };
    const studentHeaders = {
      Authorization: `Bearer ${studentJwt}`,
      'x-school-uuid': school.uuid,
    };

    // ═════════════════════════════════════════════════════════════
    // المرحلة 1: بوابة M3-AB الحية (IMAGE + AUDIO + from-url + M4)
    // ═════════════════════════════════════════════════════════════
    const imgBuf = await sharp({
      create: {
        width: 1280,
        height: 720,
        channels: 3,
        background: { r: 30, g: 120, b: 200 },
      },
    })
      .jpeg({ quality: 88 })
      .toBuffer();

    const imgUpload = await directUploadFromBufferOrFile({
      uploadService,
      prisma,
      schoolId: school.id,
      schoolUuid: school.uuid,
      teacherUserId: teacherUser.id,
      kind: MediaKind.IMAGE,
      contentType: 'image/jpeg',
      buffer: imgBuf,
    });
    createdAssetUuids.push(imgUpload.assetUuid);

    if (imgUpload.completeResult.variants_status !== 'QUEUED') {
      throw new Error(
        `IMAGE expected variants_status=QUEUED, got ${imgUpload.completeResult.variants_status}`,
      );
    }

    const preDownloadRes = await fetch(
      `${baseUrl}/school/media/${imgUpload.assetUuid}/download-url`,
      { headers: teacherHeaders },
    );
    if (preDownloadRes.status !== 409) {
      throw new Error(
        `IMAGE pre-ready download-url expected 409, got ${preDownloadRes.status}`,
      );
    }

    const imgJob = await worker.processLightMediaLaneOnce();
    if (!imgJob.claimed || imgJob.jobType !== 'PROCESS_IMAGE') {
      throw new Error(
        `Expected PROCESS_IMAGE job claim, got ${JSON.stringify(imgJob)}`,
      );
    }
    const imgAfter = await prisma.mediaAsset.findUniqueOrThrow({
      where: { uuid: imgUpload.assetUuid },
    });
    if (
      imgAfter.processingStatus !== ProcessingStatus.DONE ||
      imgAfter.variantsStatus !== 'VARIANTS_READY' ||
      !imgAfter.isOriginalPlayable
    ) {
      throw new Error(
        `IMAGE post-worker unexpected state: status=${imgAfter.processingStatus}, variants=${imgAfter.variantsStatus}, playable=${String(imgAfter.isOriginalPlayable)}`,
      );
    }

    const postImgDownload = await fetch(
      `${baseUrl}/school/media/${imgUpload.assetUuid}/download-url`,
      { headers: teacherHeaders },
    );
    if (postImgDownload.status !== 200) {
      throw new Error(
        `IMAGE post-ready download-url expected 200, got ${postImgDownload.status}`,
      );
    }
    const imgDlJson = (await postImgDownload.json()) as DownloadUrlResponse;
    const fetchedImgBytes = Buffer.from(
      await (await fetch(imgDlJson.url)).arrayBuffer(),
    );
    if (fetchedImgBytes.length === 0) {
      throw new Error('IMAGE downloaded variant from R2 was empty');
    }

    // AUDIO (WAV -> FFmpeg AAC M4A)
    const wavPath = path.join(fixturesDir, 'sample.wav');
    await execFileAsync(config.ffmpegBin, [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=4',
      '-ar',
      '44100',
      '-ac',
      '2',
      '-c:a',
      'pcm_s16le',
      wavPath,
    ]);
    const audioUpload = await directUploadFromBufferOrFile({
      uploadService,
      prisma,
      schoolId: school.id,
      schoolUuid: school.uuid,
      teacherUserId: teacherUser.id,
      kind: MediaKind.AUDIO,
      contentType: 'audio/wav',
      filePath: wavPath,
    });
    createdAssetUuids.push(audioUpload.assetUuid);

    const audioJob = await worker.processLightMediaLaneOnce();
    if (!audioJob.claimed || audioJob.jobType !== 'PROCESS_AUDIO') {
      throw new Error(
        `Expected PROCESS_AUDIO job claim, got ${JSON.stringify(audioJob)}`,
      );
    }
    const audioAfter = await prisma.mediaAsset.findUniqueOrThrow({
      where: { uuid: audioUpload.assetUuid },
    });
    if (
      audioAfter.processingStatus !== ProcessingStatus.DONE ||
      audioAfter.variantsStatus !== 'VARIANTS_READY'
    ) {
      throw new Error(
        `AUDIO unexpected state: status=${audioAfter.processingStatus}, variants=${audioAfter.variantsStatus}`,
      );
    }
    const audioDlRes = await fetch(
      `${baseUrl}/school/media/${audioUpload.assetUuid}/download-url`,
      { headers: teacherHeaders },
    );
    if (audioDlRes.status !== 200) {
      throw new Error(
        `AUDIO download-url expected 200, got ${audioDlRes.status}`,
      );
    }

    // Unified from-url
    const fixtureServer = await startLocalJpegFixtureServer(imgBuf);
    let fromUrlAssetUuid = '';
    try {
      const fromUrlResult = await fromUrlService.importFromUrl({
        url: fixtureServer.url,
        kind: 'IMAGE',
        ownerType: 'SCHOOL',
        schoolId: school.id,
        scopePrefix: school.uuid,
        actorId: teacherUser.id,
        fetchOptionsOverride: {
          testing: {
            allowedProtocols: ['http:'],
            allowedPorts: [String(fixtureServer.port)],
            isForbidden: () => false,
          },
        },
      });
      fromUrlAssetUuid = fromUrlResult.media_asset_uuid;
      createdAssetUuids.push(fromUrlAssetUuid);

      const fromUrlJob = await worker.processLightMediaLaneOnce();
      if (!fromUrlJob.claimed || fromUrlJob.jobType !== 'PROCESS_IMAGE') {
        throw new Error(
          `Expected PROCESS_IMAGE for from-url, got ${JSON.stringify(fromUrlJob)}`,
        );
      }
      const fromUrlAfter = await prisma.mediaAsset.findUniqueOrThrow({
        where: { uuid: fromUrlAssetUuid },
      });
      if (
        fromUrlAfter.processingStatus !== ProcessingStatus.DONE ||
        fromUrlAfter.variantsStatus !== 'VARIANTS_READY'
      ) {
        throw new Error(
          `from-url unexpected state: status=${fromUrlAfter.processingStatus}, variants=${fromUrlAfter.variantsStatus}`,
        );
      }
    } finally {
      await fixtureServer.close();
    }

    report.phase1M3ab = {
      passed: true,
      image: {
        uuid: imgUpload.assetUuid,
        preReadyStatus: preDownloadRes.status,
        postReadyStatus: postImgDownload.status,
        downloadedVariantBytes: fetchedImgBytes.length,
      },
      audio: {
        uuid: audioUpload.assetUuid,
        downloadStatus: audioDlRes.status,
        variantsStatus: audioAfter.variantsStatus,
      },
      fromUrl: {
        uuid: fromUrlAssetUuid,
        done: true,
      },
    };

    // ═════════════════════════════════════════════════════════════
    // المرحلة 2: بوابة M3-C4 (Per-Tier Fast-Path — 4 فيديوهات حقيقية)
    // ═════════════════════════════════════════════════════════════
    const ffmpegBin = config.ffmpegBin;

    const case1Path = path.join(fixturesDir, 'case1-360p-faststart.mp4');
    const case1Info = await generateTestVideo(ffmpegBin, case1Path, [
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=640x360:rate=24:duration=6',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=6',
      '-c:v',
      'libx264',
      '-profile:v',
      'main',
      '-level:v',
      '3.1',
      '-pix_fmt',
      'yuv420p',
      '-b:v',
      '400k',
      '-maxrate',
      '450k',
      '-bufsize',
      '900k',
      '-c:a',
      'aac',
      '-b:a',
      '96k',
      '-movflags',
      '+faststart',
    ]);

    const case2Path = path.join(fixturesDir, 'case2-480p-nofaststart.mp4');
    await generateTestVideo(ffmpegBin, case2Path, [
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=854x480:rate=24:duration=6',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=520:duration=6',
      '-c:v',
      'libx264',
      '-profile:v',
      'main',
      '-level:v',
      '3.1',
      '-pix_fmt',
      'yuv420p',
      '-b:v',
      '700k',
      '-maxrate',
      '750k',
      '-bufsize',
      '1500k',
      '-c:a',
      'aac',
      '-b:a',
      '96k',
    ]);

    const case3RawPath = path.join(fixturesDir, 'case3-720p-raw.mp4');
    const case3Path = path.join(fixturesDir, 'case3-720p-rotated90.mp4');
    await generateTestVideo(ffmpegBin, case3RawPath, [
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=1280x720:rate=24:duration=6',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=600:duration=6',
      '-c:v',
      'libx264',
      '-profile:v',
      'main',
      '-level:v',
      '3.1',
      '-pix_fmt',
      'yuv420p',
      '-b:v',
      '1200k',
      '-c:a',
      'aac',
      '-b:a',
      '96k',
    ]);
    await generateTestVideo(ffmpegBin, case3Path, [
      '-display_rotation:v:0',
      '90',
      '-i',
      case3RawPath,
      '-c',
      'copy',
      '-movflags',
      '+faststart',
    ]);
    const case3ProbeIn = await ffprobe.probe(case3Path);
    const case3InRotation = case3ProbeIn.info?.rotation ?? 0;
    if (!case3ProbeIn.valid || case3InRotation === 0) {
      throw new Error(
        `Case 3 fixture expected valid non-zero rotation from -display_rotation:v:0 90, got valid=${String(case3ProbeIn.valid)} rotation=${case3InRotation}`,
      );
    }

    const heavyDurationSec = Number(process.env.M35_HEAVY_DURATION_SEC || '25');
    const case4Path = path.join(fixturesDir, 'case4-1080p-heavy.mp4');
    const case4Info = await generateTestVideo(ffmpegBin, case4Path, [
      '-f',
      'lavfi',
      '-i',
      `testsrc2=size=1920x1080:rate=24:duration=${heavyDurationSec}`,
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:duration=${heavyDurationSec}`,
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-profile:v',
      'high',
      '-level:v',
      '4.0',
      '-crf',
      '16',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-movflags',
      '+faststart',
    ]);

    async function uploadAndVerifyVideo(filePath: string): Promise<{
      uuid: string;
      sha256Hex: string;
      sizeBytes: number;
    }> {
      const up = await directUploadFromBufferOrFile({
        uploadService,
        prisma,
        schoolId: school.id,
        schoolUuid: school.uuid,
        teacherUserId: teacherUser.id,
        kind: MediaKind.VIDEO,
        contentType: 'video/mp4',
        filePath,
      });
      createdAssetUuids.push(up.assetUuid);
      const fastJob = await worker.processFastLaneOnce();
      if (!fastJob.claimed || fastJob.jobType !== 'VERIFY_ORIGINAL') {
        throw new Error(
          `Expected VERIFY_ORIGINAL job claim, got ${JSON.stringify(fastJob)}`,
        );
      }
      return {
        uuid: up.assetUuid,
        sha256Hex: up.sha256Hex,
        sizeBytes: up.sizeBytes,
      };
    }

    // Case 1: 360p USE_AS_IS
    const c1 = await uploadAndVerifyVideo(case1Path);
    const tC1Start = Date.now();
    await worker.processHeavyLaneOnce();
    const c1Ms = Date.now() - tC1Start;
    const c1Asset = await prisma.mediaAsset.findUniqueOrThrow({
      where: { uuid: c1.uuid },
    });
    const c1Parsed = extractVariantsKeys(c1Asset.variantsJson).parsed;
    if (
      c1Asset.processingStatus !== ProcessingStatus.DONE ||
      c1Asset.variantsStatus !== 'VARIANTS_READY' ||
      c1Parsed.variants?.['360p']?.sha256 !== case1Info.sha256Hex
    ) {
      throw new Error(
        `Case 1 (USE_AS_IS) mismatch: status=${c1Asset.processingStatus}, variantsStatus=${c1Asset.variantsStatus}, 360pSha=${c1Parsed.variants?.['360p']?.sha256} vs ${case1Info.sha256Hex}`,
      );
    }

    // Case 2: 480p REMUX + 360p TRANSCODE
    const c2 = await uploadAndVerifyVideo(case2Path);
    const tC2Start = Date.now();
    await worker.processHeavyLaneOnce();
    const c2Ms = Date.now() - tC2Start;
    const c2Asset = await prisma.mediaAsset.findUniqueOrThrow({
      where: { uuid: c2.uuid },
    });
    const c2Parsed = extractVariantsKeys(c2Asset.variantsJson).parsed;
    if (
      c2Asset.processingStatus !== ProcessingStatus.DONE ||
      c2Asset.variantsStatus !== 'VARIANTS_READY' ||
      !c2Parsed.variants?.['480p']?.storage_key ||
      !c2Parsed.variants?.['360p']?.storage_key
    ) {
      throw new Error(
        `Case 2 (REMUX) unexpected manifest: ${c2Asset.variantsJson ?? 'null'}`,
      );
    }

    // Case 3: 720p rotated90 -> forced TRANSCODE (rotation burned-in -> 0)
    const c3 = await uploadAndVerifyVideo(case3Path);
    const tC3Start = Date.now();
    await worker.processHeavyLaneOnce();
    const c3Ms = Date.now() - tC3Start;
    const c3Asset = await prisma.mediaAsset.findUniqueOrThrow({
      where: { uuid: c3.uuid },
    });
    const c3Parsed = extractVariantsKeys(c3Asset.variantsJson).parsed;
    if (
      c3Asset.processingStatus !== ProcessingStatus.DONE ||
      c3Asset.variantsStatus !== 'VARIANTS_READY' ||
      !c3Parsed.variants?.['720p']?.storage_key
    ) {
      throw new Error(
        `Case 3 (Rotated) unexpected manifest: ${c3Asset.variantsJson ?? 'null'}`,
      );
    }
    const c3OutPath = path.join(fixturesDir, 'case3-out-720p.mp4');
    await r2Provider.downloadToFile(
      c3Parsed.variants['720p'].storage_key,
      c3OutPath,
      {
        sizeBytes: c3Parsed.variants['720p'].size_bytes ?? 0,
        sha256Hex: c3Parsed.variants['720p'].sha256 ?? '',
        sha256Base64: Buffer.from(
          c3Parsed.variants['720p'].sha256 ?? '',
          'hex',
        ).toString('base64'),
      },
    );
    const c3OutProbe = await ffprobe.probe(c3OutPath);
    const c3OutRotation = c3OutProbe.info?.rotation ?? -1;
    if (!c3OutProbe.valid || c3OutRotation !== 0) {
      throw new Error(
        `Case 3 transcoded 720p expected valid & rotation=0, got valid=${String(c3OutProbe.valid)} rotation=${c3OutRotation}`,
      );
    }

    // Case 4: 1080p heavy + REAL live M4 fallback DURING active TRANSCODE_VIDEO
    const c4 = await uploadAndVerifyVideo(case4Path);
    const tC4Start = Date.now();
    const c4Promise = worker.processHeavyLaneOnce();

    let c4AssetMid = await prisma.mediaAsset.findUniqueOrThrow({
      where: { uuid: c4.uuid },
    });
    let psDuringCase4 = await inspectFfmpegProcessPriority();
    const pollDeadline = Date.now() + 60_000;
    while (Date.now() < pollDeadline) {
      c4AssetMid = await prisma.mediaAsset.findUniqueOrThrow({
        where: { uuid: c4.uuid },
      });
      if (psDuringCase4.activeCount === 0) {
        psDuringCase4 = await inspectFfmpegProcessPriority();
      }
      if (
        c4AssetMid.isOriginalPlayable ||
        c4AssetMid.processingStatus === ProcessingStatus.DONE ||
        c4AssetMid.processingStatus === ProcessingStatus.ERROR
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 400));
    }

    if (psDuringCase4.activeCount === 0) {
      for (let retry = 0; retry < 5; retry++) {
        await new Promise((r) => setTimeout(r, 300));
        psDuringCase4 = await inspectFfmpegProcessPriority();
        if (psDuringCase4.activeCount > 0) break;
      }
    }

    if (
      !c4AssetMid.isOriginalPlayable ||
      c4AssetMid.variantsStatus === 'VARIANTS_READY'
    ) {
      throw new Error(
        `Case 4 M4 live expected isOriginalPlayable=true while variantsStatus!=READY, got playable=${String(c4AssetMid.isOriginalPlayable)}, variants=${c4AssetMid.variantsStatus ?? 'null'}, status=${c4AssetMid.processingStatus}`,
      );
    }

    const m4LiveRes = await fetch(
      `${baseUrl}/school/media/${c4.uuid}/download-url`,
      { headers: teacherHeaders },
    );
    if (m4LiveRes.status !== 200) {
      throw new Error(
        `Case 4 M4 live early fallback expected 200 during transcode, got ${m4LiveRes.status}`,
      );
    }
    const m4LiveJson = (await m4LiveRes.json()) as DownloadUrlResponse;
    if (!m4LiveJson.is_original_fallback || m4LiveJson.variant !== 'original') {
      throw new Error(
        `Case 4 M4 live expected is_original_fallback=true & variant=original, got ${JSON.stringify(m4LiveJson)}`,
      );
    }
    const m4OrigBytes = Buffer.from(
      await (await fetch(m4LiveJson.url)).arrayBuffer(),
    );
    if (
      m4OrigBytes.length !== case4Info.sizeBytes ||
      sha256Buffer(m4OrigBytes) !== case4Info.sha256Hex
    ) {
      throw new Error(
        `Case 4 M4 downloaded original mismatch (${m4OrigBytes.length} vs ${case4Info.sizeBytes})`,
      );
    }

    await c4Promise;
    const c4Ms = Date.now() - tC4Start;
    const c4AssetAfter = await prisma.mediaAsset.findUniqueOrThrow({
      where: { uuid: c4.uuid },
    });
    const c4Parsed = extractVariantsKeys(c4AssetAfter.variantsJson).parsed;
    if (
      c4AssetAfter.processingStatus !== ProcessingStatus.DONE ||
      c4AssetAfter.variantsStatus !== 'VARIANTS_READY' ||
      !c4Parsed.variants?.['360p']?.storage_key ||
      !c4Parsed.variants?.['480p']?.storage_key ||
      !c4Parsed.variants?.['720p']?.storage_key ||
      !c4Parsed.thumb?.storage_key
    ) {
      throw new Error(
        `Case 4 incomplete variants: ${c4AssetAfter.variantsJson ?? 'null'}`,
      );
    }

    report.phase2M3c4 = {
      passed: true,
      case1UseAsIs: {
        uuid: c1.uuid,
        ms: c1Ms,
        sizeBytes: case1Info.sizeBytes,
        sha256ExactMatchWithOriginal: true,
      },
      case2Remux: {
        uuid: c2.uuid,
        ms: c2Ms,
        variants: Object.keys(c2Parsed.variants ?? {}),
      },
      case3Rotated90: {
        uuid: c3.uuid,
        ms: c3Ms,
        inputRotation: case3InRotation,
        outputRotation: c3OutRotation,
        isOriginalPlayableFinal: c3Asset.isOriginalPlayable,
      },
      case4Heavy1080pAndM4Live: {
        uuid: c4.uuid,
        sizeBytes: case4Info.sizeBytes,
        transcodeMs: c4Ms,
        assetVariantsStatusDuringM4: c4AssetMid.variantsStatus,
        m4FallbackUsedWhileTranscoding: m4LiveJson.is_original_fallback,
        m4DownloadedSha256Matched: true,
        ffmpegSampleDuringTranscode: psDuringCase4,
        finalVariants: Object.keys(c4Parsed.variants ?? {}),
      },
    };

    // ═════════════════════════════════════════════════════════════
    // المرحلة 3: بوابة M5-P2-1 (حمل متزامن API + /sync + FFmpeg + ResourceGuard)
    // ═════════════════════════════════════════════════════════════
    const loadVideo = await uploadAndVerifyVideo(case4Path);
    const loadTranscodeStart = Date.now();
    const loadTranscodePromise = worker.processHeavyLaneOnce();

    const samplesByEndpoint: Record<
      string,
      Array<{ ok: boolean; ms: number }>
    > = {
      health: [],
      syncManifest: [],
      syncPull: [],
      mediaStatus: [],
      mediaMeta: [],
    };
    const resourceTimeline: Array<{
      tMs: number;
      load1m: number;
      memAvailableMb: number | null;
      cgroupMemoryPeakMb: number | null;
      ffmpegCount: number;
      ffmpegNiceValues: number[];
    }> = [];

    let loadRunning = true;
    void loadTranscodePromise.finally(() => {
      loadRunning = false;
    });

    const samplerPromise = (async () => {
      while (loadRunning) {
        const [sys, psInfo] = await Promise.all([
          readLinuxMemoryAndCgroup(),
          inspectFfmpegProcessPriority(),
        ]);
        resourceTimeline.push({
          tMs: Date.now() - loadTranscodeStart,
          load1m: sys.load1m,
          memAvailableMb: sys.memAvailableMb,
          cgroupMemoryPeakMb: sys.cgroupMemoryPeakMb,
          ffmpegCount: psInfo.activeCount,
          ffmpegNiceValues: psInfo.processes.map((p) => p.ni),
        });
        await new Promise((r) => setTimeout(r, 1_500));
      }
    })();

    const loadWorkers = Array.from({ length: 6 }, async (_, workerIdx) => {
      let step = workerIdx;
      while (loadRunning) {
        const kindIdx = step % 5;
        step++;
        const t0 = performance.now();
        try {
          if (kindIdx === 0) {
            const res = await fetch(`${baseUrl}/health`);
            await res.arrayBuffer();
            samplesByEndpoint.health.push({
              ok: res.status === 200,
              ms: performance.now() - t0,
            });
          } else if (kindIdx === 1) {
            const res = await fetch(`${baseUrl}/school/student/sync/manifest`, {
              headers: studentHeaders,
            });
            await res.arrayBuffer();
            samplesByEndpoint.syncManifest.push({
              ok: res.status === 200,
              ms: performance.now() - t0,
            });
          } else if (kindIdx === 2) {
            const res = await fetch(`${baseUrl}/school/student/sync/pull`, {
              method: 'POST',
              headers: {
                ...studentHeaders,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                cursors: {
                  subjects: null,
                  lessons: null,
                  questions: null,
                  progress: null,
                  timetable: null,
                },
                limit: 50,
              }),
            });
            await res.arrayBuffer();
            samplesByEndpoint.syncPull.push({
              ok: res.status === 200 || res.status === 201,
              ms: performance.now() - t0,
            });
          } else if (kindIdx === 3) {
            const res = await fetch(
              `${baseUrl}/school/media/${c1.uuid}/status`,
              { headers: teacherHeaders },
            );
            await res.arrayBuffer();
            samplesByEndpoint.mediaStatus.push({
              ok: res.status === 200,
              ms: performance.now() - t0,
            });
          } else {
            const res = await fetch(`${baseUrl}/school/media/${c1.uuid}/meta`, {
              headers: teacherHeaders,
            });
            await res.arrayBuffer();
            samplesByEndpoint.mediaMeta.push({
              ok: res.status === 200,
              ms: performance.now() - t0,
            });
          }
        } catch {
          const key = Object.keys(samplesByEndpoint)[kindIdx] ?? 'health';
          samplesByEndpoint[key].push({
            ok: false,
            ms: performance.now() - t0,
          });
        }
      }
    });

    await Promise.all([loadTranscodePromise, samplerPromise, ...loadWorkers]);
    const loadTranscodeMs = Date.now() - loadTranscodeStart;

    const endpointSummaries = Object.entries(samplesByEndpoint).map(
      ([name, s]) => summarizeLatencies(name, s),
    );
    const totalErrors = endpointSummaries.reduce(
      (acc, item) => acc + item.errorCount,
      0,
    );
    if (totalErrors > 0) {
      throw new Error(
        `M5-P2-1 concurrent API load had ${totalErrors} failing requests: ${JSON.stringify(endpointSummaries)}`,
      );
    }

    // إثبات RESOURCE_GUARD_DEFERRED الحقيقي ثم الاستئناف
    const rgVideo = await uploadAndVerifyVideo(case1Path);
    const savedThresholds = { ...resourceGuard.thresholds };
    let deferredResult: {
      claimed: boolean;
      deferred?: string;
    } = { claimed: false };
    let resumedResult: {
      claimed: boolean;
      jobType?: string;
    } = { claimed: false };
    try {
      resourceGuard.thresholds.maxLoadAvg = 0.01;
      resourceGuard.thresholds.minFreeRamMb = 1_048_576;
      deferredResult = await worker.processHeavyLaneOnce();
      if (
        deferredResult.claimed ||
        deferredResult.deferred !== 'RESOURCE_GUARD'
      ) {
        throw new Error(
          `Expected RESOURCE_GUARD deferral, got ${JSON.stringify(deferredResult)}`,
        );
      }
    } finally {
      Object.assign(resourceGuard.thresholds, savedThresholds);
    }

    resumedResult = await worker.processHeavyLaneOnce();
    if (!resumedResult.claimed) {
      throw new Error(
        `Expected resumed heavy lane claim after restoring thresholds, got ${JSON.stringify(resumedResult)}`,
      );
    }
    const rgAssetDone = await prisma.mediaAsset.findUniqueOrThrow({
      where: { uuid: rgVideo.uuid },
    });
    if (rgAssetDone.processingStatus !== ProcessingStatus.DONE) {
      throw new Error(
        `Expected resumed asset DONE, got ${rgAssetDone.processingStatus}`,
      );
    }

    // التأكد من عدم تخطي term دون استخدام
    void term.id;
    void loadVideo.uuid;

    report.phase3M5p21 = {
      passed: true,
      loadTranscodeMs,
      endpointSummaries,
      maxObservedFfmpegCount: resourceTimeline.reduce(
        (m, r) => Math.max(m, r.ffmpegCount),
        0,
      ),
      observedFfmpegNiceValues: Array.from(
        new Set(resourceTimeline.flatMap((r) => r.ffmpegNiceValues)),
      ),
      minObservedMemAvailableMb: resourceTimeline.reduce<number | null>(
        (min, r) =>
          r.memAvailableMb === null
            ? min
            : min === null
              ? r.memAvailableMb
              : Math.min(min, r.memAvailableMb),
        null,
      ),
      maxObservedLoad1m: resourceTimeline.reduce(
        (m, r) => Math.max(m, r.load1m),
        0,
      ),
      maxCgroupMemoryPeakMb: resourceTimeline.reduce<number | null>(
        (max, r) =>
          r.cgroupMemoryPeakMb === null
            ? max
            : max === null
              ? r.cgroupMemoryPeakMb
              : Math.max(max, r.cgroupMemoryPeakMb),
        null,
      ),
      resourceGuardDeferAndResume: {
        deferredResult,
        resumedResult,
        resumedFinalStatus: rgAssetDone.processingStatus,
      },
    };

    report.passed = true;
  } catch (err: unknown) {
    report.passed = false;
    report.error =
      err instanceof Error ? err.stack || err.message : String(err);
    throw err;
  } finally {
    // جمع جميع مفاتيح R2 وتنظيفها بالكامل من R2 Sandbox
    const explicitKeys: string[] = [];
    if (prismaCleanup && createdAssetUuids.length > 0) {
      const assets = await prismaCleanup.mediaAsset
        .findMany({
          where: { uuid: { in: createdAssetUuids } },
          select: { originalStorageKey: true, variantsJson: true },
        })
        .catch(() => []);
      for (const a of assets) {
        if (a.originalStorageKey) explicitKeys.push(a.originalStorageKey);
        explicitKeys.push(...extractVariantsKeys(a.variantsJson).keys);
      }
      const sessions = await prismaCleanup.mediaUploadSession
        .findMany({
          where: { mediaAsset: { uuid: { in: createdAssetUuids } } },
          select: { r2TempKey: true },
        })
        .catch(() => []);
      for (const s of sessions) {
        if (s.r2TempKey) explicitKeys.push(s.r2TempKey);
      }
    }

    if (r2Prefixes.length > 0 || explicitKeys.length > 0) {
      report.cleanup = await purgeR2SandboxPrefixes(
        s3Client,
        sandboxCreds.bucketName,
        r2Prefixes,
        explicitKeys,
      ).catch(() => report.cleanup);
    }

    await fsp
      .rm(fixturesDir, { recursive: true, force: true })
      .catch(() => undefined);
    if (app) {
      await app.close().catch(() => undefined);
    }

    report.finishedAt = new Date().toISOString();
    await fsp
      .writeFile(reportPath, JSON.stringify(report, null, 2), 'utf8')
      .catch(() => undefined);
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  }
}

void main().catch((err: unknown) => {
  process.stderr.write(
    `[M35VpsGateRunner] FAILED: ${err instanceof Error ? err.stack || err.message : String(err)}\n`,
  );
  process.exit(1);
});
