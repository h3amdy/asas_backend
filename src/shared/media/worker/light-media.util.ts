// src/shared/media/worker/light-media.util.ts
// ═══════════════════════════════════════════════════════════════
// 🖼️🎵 M3-AB-2 — ثوابت ومساعدات مسار المعالجة الخفيفة (PROCESS_IMAGE / PROCESS_AUDIO)
// مرجع: docs/Media/M3-IMAGE-AUDIO-FROM-URL-DESIGN.md (v1.3 §2–§5)
// ═══════════════════════════════════════════════════════════════

import { Logger } from '@nestjs/common';
import { MediaKind, Prisma, ProcessingStatus } from '@prisma/client';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { PrismaService } from '../../../prisma/prisma.service';
import { computeFileDigest, hashReadable } from '../file-digest.util';
import {
  LocalFileDigest,
  ObjectStorageProvider,
  StorageProviderName,
} from '../object-storage.interface';
import {
  JobLockContext,
  MediaJobQueueService,
} from '../queue/media-job-queue.service';
import {
  R2StorageProvider,
  evaluateWriteErrorSettlement,
} from '../r2-storage.provider';
import { StorageOperationError } from '../storage-errors';
import { StorageService } from '../storage.service';
import { VideoMediaConfig } from '../video-media.config';

export const PROCESS_IMAGE_JOB = 'PROCESS_IMAGE';
export const PROCESS_AUDIO_JOB = 'PROCESS_AUDIO';

export const LIGHT_MEDIA_LANE_JOB_TYPES: readonly string[] = [
  PROCESS_IMAGE_JOB,
  PROCESS_AUDIO_JOB,
];

export const LIGHT_MEDIA_JOB_PRIORITY = {
  IMAGE: 70,
  AUDIO: 65,
} as const;

export const LIGHT_MEDIA_WORKER_TYPE = 'LIGHT_MEDIA';

export const LIGHT_MEDIA_MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const LIGHT_MEDIA_MAX_AUDIO_BYTES = 50 * 1024 * 1024;
export const LIGHT_MEDIA_FFMPEG_MAX_RUNTIME_MS = 120_000;

export const AUDIO_SELECTIVE_SIZE_THRESHOLD_BYTES = 1_048_576; // 1 MiB
export const AUDIO_SELECTIVE_BITRATE_THRESHOLD_BPS = 128_000; // 128 kbps

export function isLightMediaKind(kind: MediaKind): boolean {
  return kind === MediaKind.IMAGE || kind === MediaKind.AUDIO;
}

export function buildLightMediaJobSpec(params: {
  kind: MediaKind;
  assetId: number;
  assetUuid: string;
  ownerPrefix: string;
  sourceProvider: StorageProviderName;
  originalStorageKey: string;
  originalContentType: string;
  originalSha256: string;
  originalSizeBytes: number;
  profileVersion?: number;
}): {
  jobType: string;
  priority: number;
  workerType: string;
  profileVersion: number;
  idempotencyKey: string;
  payloadJson: string;
} {
  const isImage = params.kind === MediaKind.IMAGE;
  const jobType = isImage ? PROCESS_IMAGE_JOB : PROCESS_AUDIO_JOB;
  const priority = isImage
    ? LIGHT_MEDIA_JOB_PRIORITY.IMAGE
    : LIGHT_MEDIA_JOB_PRIORITY.AUDIO;
  const profileVersion =
    typeof params.profileVersion === 'number' && params.profileVersion >= 1
      ? Math.floor(params.profileVersion)
      : 1;
  const idempotencyKey = `${jobType}:${params.assetUuid}:v${profileVersion}`;

  const payload: LightMediaJobPayload = {
    assetUuid: params.assetUuid,
    ownerPrefix: params.ownerPrefix,
    sourceProvider: params.sourceProvider,
    originalStorageKey: params.originalStorageKey,
    originalContentType: params.originalContentType,
    originalSha256: params.originalSha256.toLowerCase(),
    originalSizeBytes: params.originalSizeBytes,
    isOriginalPlayable: false,
    profileVersion,
  };

  return {
    jobType,
    priority,
    workerType: LIGHT_MEDIA_WORKER_TYPE,
    profileVersion,
    idempotencyKey,
    payloadJson: JSON.stringify(payload),
  };
}

/**
 * M3-AB: تجهيز ورفع الأصل الخام من VPS_CHUNKED إلى المزود المستهدف (R2 / LOCAL) خارج أي معاملة DB.
 */
export async function prepareVpsChunkedLightMediaUpload(params: {
  config: VideoMediaConfig;
  r2Storage?: R2StorageProvider;
  logger: Logger;
  assetUuid: string;
  ownerType: 'SCHOOL' | 'PLATFORM';
  originalStorageKey: string;
  kind: MediaKind;
  contentType: string;
  sourcePath: string;
}): Promise<{
  storageProvider: StorageProviderName;
  uploadedEtag: string | null;
  digest: LocalFileDigest;
}> {
  const {
    config,
    r2Storage,
    logger,
    assetUuid,
    ownerType,
    originalStorageKey,
    kind,
    contentType,
    sourcePath,
  } = params;

  const digest = await computeFileDigest(sourcePath);
  const targetProvider = config.resolveTargetProvider(kind, ownerType);

  let storageProvider: StorageProviderName = 'LOCAL';
  let uploadedEtag: string | null = null;

  if (targetProvider === 'R2' && r2Storage) {
    try {
      const uploadRes = await r2Storage.uploadFromFile(
        sourcePath,
        originalStorageKey,
        { contentType, digest },
      );
      storageProvider = 'R2';
      uploadedEtag = uploadRes.etag ?? null;
    } catch (r2Error: unknown) {
      const msg = r2Error instanceof Error ? r2Error.message : String(r2Error);
      logger.warn(
        `R2 upload failed for ${kind} ${assetUuid} in VPS_CHUNKED, keeping LOCAL: ${msg}`,
      );
    }
  }

  return { storageProvider, uploadedEtag, digest };
}

export interface PreparedVpsChunkedLightMedia {
  storageProvider: StorageProviderName;
  uploadedEtag: string | null;
  digest: LocalFileDigest;
  originalStorageKey: string;
  contentType: string;
}

/**
 * M3-AB: التحضير والرفع لـ R2 (خارج المعاملة) قبل فتح معاملة إكمال VPS_CHUNKED الذرية.
 */
export async function prepareVpsChunkedLightMediaForComplete(params: {
  session: {
    uuid: string;
    kind: MediaKind;
    status: string;
    expiresAt: Date;
    bytesReceived: bigint | number;
    totalSizeBytes: bigint | number | null;
    contentType: string;
    assetUuid: string;
  };
  ownerType: 'SCHOOL' | 'PLATFORM';
  ownerPrefix: string;
  config?: VideoMediaConfig;
  storage: StorageService;
  validation: {
    getExtFromContentType?: (ct: string) => string;
    sniffUploadedContentForKind?: (
      storage: StorageService,
      s: { uuid: string; kind: MediaKind },
    ) => Promise<
      | { ok: true; contentType?: string; ext?: string }
      | { ok: false; detected: string | null }
    >;
  };
  r2Storage?: R2StorageProvider;
  logger: Logger;
}): Promise<PreparedVpsChunkedLightMedia | null> {
  const {
    session,
    ownerType,
    ownerPrefix,
    config,
    storage,
    validation,
    r2Storage,
    logger,
  } = params;

  const lightQueueEnabled =
    isLightMediaKind(session.kind) &&
    typeof config?.isQueuedProcessingEnabled === 'function' &&
    config.isQueuedProcessingEnabled(session.kind);

  if (!lightQueueEnabled || !config) return null;
  if (session.status !== 'INITIATED' && session.status !== 'UPLOADING') {
    return null;
  }
  if (session.expiresAt < new Date()) return null;

  const expected = session.totalSizeBytes ? Number(session.totalSizeBytes) : 0;
  const received = Number(session.bytesReceived);
  if (expected > 0 && received < expected) return null;

  const declaredExt =
    typeof validation.getExtFromContentType === 'function'
      ? validation.getExtFromContentType(session.contentType)
      : 'bin';
  const originalStorageKey = storage.buildStorageKey(
    ownerPrefix,
    session.assetUuid,
    'original',
    declaredExt,
  );

  if (
    expected > 0 &&
    typeof storage.recoverOrphanFinalToTempIfNeeded === 'function'
  ) {
    await storage.recoverOrphanFinalToTempIfNeeded(
      session.uuid,
      originalStorageKey,
      expected,
    );
  }
  if (expected > 0 && typeof storage.reconcileTempFile === 'function') {
    await storage.reconcileTempFile(session.uuid, expected);
  }

  let effectiveContentType = session.contentType;
  if (typeof validation.sniffUploadedContentForKind === 'function') {
    const sniff = await validation.sniffUploadedContentForKind(storage, {
      uuid: session.uuid,
      kind: session.kind,
    });
    if (!sniff.ok) {
      return null;
    }
    if (sniff.contentType) {
      effectiveContentType = sniff.contentType;
    }
  }

  const prepared = await prepareVpsChunkedLightMediaUpload({
    config,
    r2Storage,
    logger,
    assetUuid: session.assetUuid,
    ownerType,
    originalStorageKey,
    kind: session.kind,
    contentType: effectiveContentType,
    sourcePath: storage.getTempPath(session.uuid),
  });

  return {
    ...prepared,
    originalStorageKey,
    contentType: effectiveContentType,
  };
}

/**
 * M3-AB: تثبيت ORIGINAL_STORED وجدولة PROCESS_IMAGE / PROCESS_AUDIO داخل نفس معاملة إكمال الجلسة الذرية.
 */
export async function commitVpsChunkedLightMediaInTx(params: {
  tx: Prisma.TransactionClient;
  assetId: number;
  assetUuid: string;
  ownerPrefix: string;
  storageProvider: StorageProviderName;
  uploadedEtag: string | null;
  originalStorageKey: string;
  kind: MediaKind;
  contentType: string;
  digest: LocalFileDigest;
  completedAt?: Date;
}): Promise<void> {
  const {
    tx,
    assetId,
    assetUuid,
    ownerPrefix,
    storageProvider,
    uploadedEtag,
    originalStorageKey,
    kind,
    contentType,
    digest,
    completedAt = new Date(),
  } = params;

  const updatedAsset = await tx.mediaAsset.update({
    where: { id: assetId },
    data: {
      storageProvider,
      storageKey: originalStorageKey,
      originalStorageKey,
      originalSha256: digest.sha256Hex,
      originalSizeBytes: BigInt(digest.sizeBytes),
      originalContentType: contentType,
      contentType,
      originalStatus: 'ORIGINAL_STORED',
      isOriginalPlayable: false,
      variantsStatus: 'QUEUED',
      processingStatus: ProcessingStatus.PROCESSING,
      variantsJson: null,
      sizeBytes: BigInt(digest.sizeBytes),
      sha256: digest.sha256Hex,
      etag: uploadedEtag,
      rowVersion: { increment: 1 },
      updatedAt: completedAt,
    },
    select: { processingProfileVersion: true },
  });

  const spec = buildLightMediaJobSpec({
    kind,
    assetId,
    assetUuid,
    ownerPrefix,
    sourceProvider: storageProvider,
    originalStorageKey,
    originalContentType: contentType,
    originalSha256: digest.sha256Hex,
    originalSizeBytes: digest.sizeBytes,
    profileVersion: updatedAsset?.processingProfileVersion ?? 1,
  });

  await tx.mediaProcessingJob.upsert({
    where: { idempotencyKey: spec.idempotencyKey },
    create: {
      mediaAssetId: assetId,
      jobType: spec.jobType,
      status: 'PENDING',
      priority: spec.priority,
      workerType: spec.workerType,
      profileVersion: spec.profileVersion,
      idempotencyKey: spec.idempotencyKey,
      payloadJson: spec.payloadJson,
    },
    update: {},
  });
}

/**
 * M3-AB: تعويض R2 وتسجيل كائن يتيم إن تعذّر الحذف عند فشل معاملة إكمال VPS_CHUNKED.
 */
export async function compensateVpsChunkedR2OnTxFailure(params: {
  prisma: PrismaService;
  r2Storage: R2StorageProvider;
  originalStorageKey: string;
  sessionId: number;
  assetId: number;
}): Promise<void> {
  const { prisma, r2Storage, originalStorageKey, sessionId, assetId } = params;
  let cleaned = false;
  try {
    await r2Storage.deleteObject(originalStorageKey);
    const h = await r2Storage.headObject(originalStorageKey);
    cleaned = h.kind === 'NOT_FOUND';
  } catch {
    cleaned = false;
  }
  if (!cleaned) {
    await prisma.mediaR2OrphanCleanup
      .create({
        data: {
          storageKey: originalStorageKey,
          sessionId,
          assetId,
          reason: 'VPS_CHUNKED_ENQUEUE_TX_FAILED',
          status: 'PENDING',
        },
      })
      .catch(() => undefined);
  }
}

/**
 * M3-AB-3: رفع الأصل الخام من VPS_CHUNKED إلى المزود المستهدف (R2 / LOCAL) خارج أي معاملة،
 * ثم تثبيت ORIGINAL_STORED وجدولة PROCESS_IMAGE / PROCESS_AUDIO ذرياً مع تعويض R2 عند فشل DB.
 */
export async function enqueueVpsChunkedLightMedia(params: {
  prisma: PrismaService;
  config: VideoMediaConfig;
  storage: StorageService;
  r2Storage?: R2StorageProvider;
  logger: Logger;
  assetId: number;
  assetUuid: string;
  sessionId: number;
  ownerType: 'SCHOOL' | 'PLATFORM';
  ownerPrefix: string;
  originalStorageKey: string;
  kind: MediaKind;
  contentType: string;
}): Promise<void> {
  const {
    prisma,
    config,
    storage,
    r2Storage,
    logger,
    assetId,
    assetUuid,
    sessionId,
    ownerType,
    ownerPrefix,
    originalStorageKey,
    kind,
    contentType,
  } = params;

  const prepared = await prepareVpsChunkedLightMediaUpload({
    config,
    r2Storage,
    logger,
    assetUuid,
    ownerType,
    originalStorageKey,
    kind,
    contentType,
    sourcePath: storage.resolvePath(originalStorageKey),
  });

  try {
    await prisma.$transaction(async (tx) => {
      await commitVpsChunkedLightMediaInTx({
        tx,
        assetId,
        assetUuid,
        ownerPrefix,
        storageProvider: prepared.storageProvider,
        uploadedEtag: prepared.uploadedEtag,
        originalStorageKey,
        kind,
        contentType,
        digest: prepared.digest,
      });
    });
  } catch (dbErr) {
    if (prepared.storageProvider === 'R2' && r2Storage) {
      await compensateVpsChunkedR2OnTxFailure({
        prisma,
        r2Storage,
        originalStorageKey,
        sessionId,
        assetId,
      });
    }
    throw dbErr;
  }

  if (prepared.storageProvider === 'R2') {
    await storage.deleteFile(originalStorageKey).catch(() => undefined);
  }
}

export const HEX_SHA256_RE = /^[a-f0-9]{64}$/i;

export interface LightMediaJobPayload {
  assetUuid: string;
  ownerPrefix?: string;
  sourceProvider?: StorageProviderName;
  originalStorageKey?: string;
  originalContentType?: string;
  originalSha256?: string;
  originalSizeBytes?: number;
  isOriginalPlayable?: boolean;
  profileVersion?: number;
}

export interface VerifiedFlatVariantRecord {
  status: 'VERIFIED';
  storage_key: string;
  size_bytes: number;
  sha256: string;
  etag: string | null;
  content_type: string;
  width?: number;
  height?: number;
  duration_sec?: number;
  bitrate_kbps?: number;
  verified_at: string;
}

/** خطأ حتمي غير قابل لإعادة المحاولة (ملف تالف، HEIC، قنبلة فك ضغط، غياب مسار صوتي) */
export class DeterministicLightMediaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeterministicLightMediaError';
  }
}

export function parseLightMediaPayload(
  raw: string | null,
  fallbackAssetUuid: string,
): LightMediaJobPayload {
  if (!raw) return { assetUuid: fallbackAssetUuid };
  try {
    const parsed = JSON.parse(raw) as Partial<LightMediaJobPayload>;
    return {
      ...parsed,
      assetUuid: parsed.assetUuid ?? fallbackAssetUuid,
    };
  } catch {
    return { assetUuid: fallbackAssetUuid };
  }
}

export function buildLightMediaAttemptDir(
  storageBasePath: string,
  assetUuid: string,
  fencingToken: bigint,
): { assetTmpDir: string; attemptDir: string } {
  const assetTmpDir = path.join(
    path.resolve(storageBasePath),
    'tmp',
    'light-media',
    assetUuid,
  );
  const attemptDir = path.join(
    assetTmpDir,
    `attempt-f${fencingToken.toString()}`,
  );
  return { assetTmpDir, attemptDir };
}

export async function cleanupLightMediaAttemptDir(
  assetTmpDir: string,
  attemptDir: string,
): Promise<void> {
  await fsp
    .rm(attemptDir, { recursive: true, force: true })
    .catch(() => undefined);
  await fsp.rmdir(assetTmpDir).catch(() => undefined);
}

/**
 * تنزيل الأصل الخام بالتدفق إلى مجلد المحاولة المعزول مع إثبات تطابق الحجم و SHA-256.
 */
export async function downloadOriginalToAttempt(params: {
  provider: ObjectStorageProvider;
  key: string;
  destPath: string;
  expectedDigest: LocalFileDigest;
  abortSignal: AbortSignal;
  tracker: { lastProgressAt: number };
}): Promise<void> {
  const { provider, key, destPath, expectedDigest, abortSignal, tracker } =
    params;

  const transferOpts = {
    abortSignal,
    onProgress: () => {
      tracker.lastProgressAt = Date.now();
    },
  };

  if (typeof provider.downloadToFile === 'function') {
    await provider.downloadToFile(key, destPath, expectedDigest, transferOpts);
    tracker.lastProgressAt = Date.now();
    return;
  }

  await fsp.mkdir(path.dirname(destPath), { recursive: true });
  const stream = await provider.getObjectStream(key);
  const partPath = `${destPath}.part-${Date.now()}`;
  const writable = fs.createWriteStream(partPath, { flags: 'wx' });
  const hashPromise = hashReadable(
    stream,
    transferOpts.onProgress,
    abortSignal,
  );

  try {
    await new Promise<void>((resolve, reject) => {
      stream.pipe(writable);
      writable.on('finish', resolve);
      writable.on('error', reject);
      stream.on('error', reject);
    });
    const hashed = await hashPromise;
    if (
      hashed.bytes !== expectedDigest.sizeBytes ||
      hashed.sha256Hex.toLowerCase() !== expectedDigest.sha256Hex.toLowerCase()
    ) {
      throw new DeterministicLightMediaError(
        `ORIGINAL_DOWNLOAD_INTEGRITY_MISMATCH: ${key}`,
      );
    }
    await fsp.rename(partPath, destPath);
    tracker.lastProgressAt = Date.now();
  } catch (err) {
    await fsp.rm(partPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

/**
 * رفع نسخة مشتقة خفيفة إلى التخزين مع تسجيل Write-Ahead / Settlement في سجل الأجيال
 * والتحقق من SHA-256 لدى المزود قبل إعلان الاستقرار النهائي.
 */
export async function uploadLightMediaVariant(params: {
  ctx: JobLockContext;
  queue: MediaJobQueueService;
  provider: ObjectStorageProvider;
  localFilePath: string;
  targetKey: string;
  contentType: string;
  abortSignal: AbortSignal;
  uploadMaxDurationMs: number;
  tracker: { lastProgressAt: number };
}): Promise<{ digest: LocalFileDigest; etag: string | null }> {
  const {
    ctx,
    queue,
    provider,
    localFilePath,
    targetKey,
    contentType,
    abortSignal,
    uploadMaxDurationMs,
    tracker,
  } = params;

  const digest = await computeFileDigest(localFilePath, undefined, abortSignal);
  await queue.markGenerationWriteInitiated(ctx, targetKey);

  const combinedSignal = AbortSignal.any([
    abortSignal,
    AbortSignal.timeout(uploadMaxDurationMs),
  ]);
  const preWriteAborted = combinedSignal.aborted;

  try {
    const uploadRes = await provider.uploadFromFile(localFilePath, targetKey, {
      contentType,
      digest,
      abortSignal: combinedSignal,
      onProgress: () => {
        tracker.lastProgressAt = Date.now();
      },
    });
    tracker.lastProgressAt = Date.now();

    if (!uploadRes.verified) {
      const verifyRes = await provider.verifyStoredObjectSha256(
        targetKey,
        digest,
        {
          abortSignal: combinedSignal,
          onProgress: () => {
            tracker.lastProgressAt = Date.now();
          },
        },
      );
      if (!verifyRes.ok) {
        throw new Error(
          `STORAGE_SHA256_VERIFICATION_FAILED (${targetKey}): ${verifyRes.reason ?? 'SHA256_MISMATCH'}`,
        );
      }
      tracker.lastProgressAt = Date.now();
    }

    await queue.markGenerationWriteOutcome(ctx, targetKey, {
      settled: true,
      reason: 'DEFINITIVE_SUCCESS',
    });

    return { digest, etag: uploadRes.etag ?? null };
  } catch (err: unknown) {
    const settlement = evaluateWriteErrorSettlement(err, {
      failedBeforeNetworkSend: preWriteAborted,
    });
    await queue
      .markGenerationWriteOutcome(ctx, targetKey, settlement)
      .catch(() => undefined);
    throw err;
  }
}

export function isTerminalLightMediaError(err: unknown): boolean {
  if (err instanceof DeterministicLightMediaError) {
    return true;
  }
  if (err instanceof StorageOperationError && err.kind === 'NOT_FOUND') {
    return true;
  }
  return false;
}

/**
 * تنظيف مجلدات المحاولات اليتيمة under tmp/light-media/ الناتجة عن SIGKILL سابق
 * فقط إذا لم تعد هناك مهام PROCESS_IMAGE / PROCESS_AUDIO نشطة للأصل وتجاوز العمر مهلة الأمان.
 */
export async function sweepOrphanLightMediaAttemptDirs(params: {
  storageBasePath: string;
  prisma: PrismaService;
  graceMs: number;
  now?: Date;
}): Promise<{ removedAttempts: number; removedParents: number }> {
  const { storageBasePath, prisma, graceMs, now = new Date() } = params;
  const lightTmpRoot = path.join(
    path.resolve(storageBasePath),
    'tmp',
    'light-media',
  );
  const cutoffMs = now.getTime() - graceMs;

  let removedAttempts = 0;
  let removedParents = 0;

  let assetEntries: fs.Dirent[];
  try {
    assetEntries = await fsp.readdir(lightTmpRoot, { withFileTypes: true });
  } catch {
    return { removedAttempts: 0, removedParents: 0 };
  }

  for (const assetEntry of assetEntries) {
    if (!assetEntry.isDirectory()) continue;
    const assetUuid = assetEntry.name;
    const assetDir = path.join(lightTmpRoot, assetUuid);

    const activeJobsCount = await prisma.mediaProcessingJob.count({
      where: {
        mediaAsset: { uuid: assetUuid },
        jobType: { in: [PROCESS_IMAGE_JOB, PROCESS_AUDIO_JOB] },
        status: { in: ['PENDING', 'RETRYING', 'PROCESSING'] },
      },
    });
    if (activeJobsCount > 0) continue;

    let childEntries: fs.Dirent[] = [];
    try {
      childEntries = await fsp.readdir(assetDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const childEntry of childEntries) {
      if (
        !childEntry.isDirectory() ||
        !/^attempt-f\d+$/.test(childEntry.name)
      ) {
        continue;
      }
      const attemptPath = path.join(assetDir, childEntry.name);
      const st = await fsp.stat(attemptPath).catch(() => null);
      if (!st || st.mtimeMs > cutoffMs) {
        continue;
      }
      await fsp
        .rm(attemptPath, { recursive: true, force: true })
        .catch(() => undefined);
      removedAttempts += 1;
    }

    const rmdirOk = await fsp
      .rmdir(assetDir)
      .then(() => true)
      .catch(() => false);
    if (rmdirOk) {
      removedParents += 1;
    }
  }

  return { removedAttempts, removedParents };
}
