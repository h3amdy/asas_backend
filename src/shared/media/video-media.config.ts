// src/shared/media/video-media.config.ts
// ═══════════════════════════════════════════════════════════════
// 🎬 VIDEO P4-1 & P4-4 — الإعدادات المركزية لميزة الفيديو + عزل R2 + إعدادات العامل
// مرجع: docs/features/video/10-VIDEO-BACKEND-IMPLEMENTATION-PLAN.md (v1.2 §2.4)
//        p4-4-design-and-audit.md (v1.7)
// ═══════════════════════════════════════════════════════════════

import {
  Injectable,
  Logger,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import sharp from 'sharp';
import { StorageProviderName } from './object-storage.interface';

/** الحد الأقصى الافتراضي لحجم الفيديو الأصلي: 150MB عشري (D-P2-007) */
export const DEFAULT_VIDEO_MAX_SIZE_BYTES = 150_000_000;
/** الحد الأقصى الافتراضي لمجموع أحجام الفيديوهات في درس المدرسة الواحد: 70 MiB */
export const DEFAULT_SCHOOL_LESSON_MAX_VIDEO_BYTES = 70 * 1024 * 1024;
/** أدنى سقف مسموح لحصة فيديو الدرس (1 MiB) */
export const MIN_SCHOOL_LESSON_MAX_VIDEO_BYTES = 1 * 1024 * 1024;
/** حجم الجزء الافتراضي في الرفع المجزأ: 1MiB (D-P1-002) */
export const DEFAULT_VIDEO_CHUNK_SIZE_BYTES = 1_048_576;
/** أدنى حجم جزء — يطابق @Min(65536) في InitUploadSessionDto */
export const MIN_VIDEO_CHUNK_SIZE_BYTES = 65_536;
/** أقصى حجم جزء — حد Nginx client_max_body_size 50m */
export const MAX_VIDEO_CHUNK_SIZE_BYTES = 52_428_800;
/** سقف منطقي لحد الفيديو (Int32) لأن حقول الحجم في DTO أعداد صحيحة */
export const MAX_VIDEO_MAX_SIZE_BYTES = 2_147_483_647;
/** مهلة فحص ffprobe/ffmpeg عند الإقلاع */
const FFPROBE_CHECK_TIMEOUT_MS = 5_000;
const FFMPEG_CHECK_TIMEOUT_MS = 10_000;

// ── ثوابت العامل وحساب المساحة وسقوف المخرجات (P4-4 v1.7) ──

export const DEFAULT_WORKER_MIN_FREE_BYTES = 2_000_000_000; // 2 GB
export const DEFAULT_WORKER_LIVE_MIN_FREE_BYTES = 1_000_000_000; // 1 GB
export const DEFAULT_WORKER_MAX_VARIANT_BYTES = 600_000_000; // 600 MB
export const DEFAULT_VARIANT_CONTAINER_MARGIN_BYTES = 16_000_000; // 16 MB
export const DEFAULT_WORKER_LEASE_SEC = 900; // 15 minutes
export const DEFAULT_WORKER_HEARTBEAT_MS = 60_000; // 60 seconds
export const DEFAULT_WORKER_SWEEP_MS = 120_000; // 2 minutes
export const DEFAULT_WORKER_POLL_MS = 3_000; // 3 seconds
export const DEFAULT_WORKER_STALL_TIMEOUT_MS = 180_000; // 3 minutes
export const DEFAULT_FFMPEG_MAX_RUNTIME_MS = 2_700_000; // 45 minutes
export const DEFAULT_UPLOAD_MAX_DURATION_MS = 600_000; // 10 minutes
export const DEFAULT_R2_PRESIGNED_GET_TTL_SECONDS = 3_600; // 1 hour (D-R2-02)
/** VIDEO P4-6 (§9.2 الخطوة 4): مهلة الأمان بين الحذف الناعم وجدولة الحذف الفعلي */
export const DEFAULT_MEDIA_DELETE_GRACE_DAYS = 30;
/** VIDEO P4-6 (§9.3): مهلة الاحتفاظ بالأصل المرفوع غير المرتبط قبل وسمه للحذف */
export const DEFAULT_MEDIA_UNLINKED_ASSET_TTL_HOURS = 24;
/** VIDEO P4-6: الحد الأقصى لمحاولات مهمة DELETE_OBJECTS قبل FAILED (يبقى صف الأصل محفوظاً) */
export const DEFAULT_MEDIA_DELETE_MAX_ATTEMPTS = 10;

// ── إعدادات الرفع المباشر إلى R2 (M2 — v1.8 §7.1.2, §10.2 P9/P10) ──
export const DEFAULT_DIRECT_MULTIPART_THRESHOLD_BYTES = 8 * 1024 * 1024; // 8 MiB
export const DEFAULT_DIRECT_PART_SIZE_BYTES = 8 * 1024 * 1024; // 8 MiB
export const MIN_DIRECT_PART_SIZE_BYTES = 5 * 1024 * 1024; // 5 MiB (S3/R2 min)
export const MAX_DIRECT_PART_SIZE_BYTES = 50 * 1024 * 1024; // 50 MiB
export const DEFAULT_DIRECT_PART_URL_TTL_SEC = 900; // 15 min (D2)
export const DEFAULT_DIRECT_SESSION_TTL_SEC = 43_200; // 12 hours (< 24h R2 Lifecycle)
export const DEFAULT_COMPLETE_LEASE_SEC = 120; // 120s
export const DEFAULT_R2_REQUEST_TIMEOUT_SEC = 60; // 60s (< 120s lease)
export const DEFAULT_COMPLETE_UNKNOWN_WINDOW_SEC = 86_400; // 24 hours
export const DEFAULT_COMPLETE_QUIET_PERIOD_SEC = 900; // 15 min (E1)
export const DEFAULT_COMPLETE_MAX_ATTEMPTS = 3; // E1 cap
export const DEFAULT_DIRECT_SYNC_VERIFY_MAX_BYTES = 20 * 1024 * 1024; // >= 20 MiB -> VERIFY_ORIGINAL worker

// ── إعدادات طابور المعالجة الخفيفة وعزل المهام (M3-AB-1 — v1.3 §10, §11) ──
export const MEDIA_QUEUE_ALLOWED_KINDS = ['IMAGE', 'AUDIO'] as const;
export type MediaQueueKind = (typeof MEDIA_QUEUE_ALLOWED_KINDS)[number];

export const MEDIA_BACKGROUND_PROCESSING_ALLOWED_KINDS = [
  'VIDEO',
  'IMAGE',
  'AUDIO',
] as const;
export type MediaBackgroundProcessingKind =
  (typeof MEDIA_BACKGROUND_PROCESSING_ALLOWED_KINDS)[number];

export const ALL_WORKER_JOB_TYPES = [
  'VERIFY_ORIGINAL',
  'MOVE_SOURCE',
  'DELETE_OBJECTS',
  'TRANSCODE_VIDEO',
  'PROCESS_IMAGE',
  'PROCESS_AUDIO',
] as const;
export type WorkerJobType = (typeof ALL_WORKER_JOB_TYPES)[number];

export const AUDIO_EXTRA_DECODERS = [
  'vorbis',
  'opus',
  'flac',
  'amrnb',
  'amrwb',
] as const;

export const DEFAULT_WORKER_LIGHT_MEDIA_CONCURRENCY = 1;
export const MAX_WORKER_LIGHT_MEDIA_CONCURRENCY = 2;

export interface DirectUploadSettings {
  kinds: MediaDirectUploadKind[];
  owners: MediaR2RolloutOwner[];
  schoolUuids: string[];
  multipartThresholdBytes: number;
  partSizeBytes: number;
  partUrlTtlSec: number;
  sessionTtlSec: number;
  completeLeaseSec: number;
  r2RequestTimeoutSec: number;
  completeUnknownWindowSec: number;
  completeQuietPeriodSec: number;
  completeMaxAttempts: number;
  syncVerifyMaxBytes: number;
  problems: string[];
  notes: string[];
}

// ── إعدادات ضبط FFmpeg القابلة للتهيئة (VIDEO PERFORMANCE — chat339) ──
// القيم الافتراضية تطابق السلوك السابق تماماً (veryfast + خيط مشفّر واحد + خيط فلتر واحد
// + خيوط فك ترميز تلقائية) حتى لا يتغير شيء ما لم تُضبط المتغيرات صراحةً.

/** مسبقات libx264 المسموحة (قائمة بيضاء) */
export const ALLOWED_FFMPEG_PRESETS = [
  'veryfast',
  'faster',
  'fast',
  'medium',
] as const;
export type FfmpegPreset = (typeof ALLOWED_FFMPEG_PRESETS)[number];
export const DEFAULT_FFMPEG_PRESET: FfmpegPreset = 'veryfast';
/** خيوط مشفّر libx264 (-threads بعد -i) */
export const DEFAULT_FFMPEG_ENCODER_THREADS = 1;
/** خيوط الفلاتر scale/fps (-filter_threads) */
export const DEFAULT_FFMPEG_FILTER_THREADS = 1;
/** خيوط مفكّك الإدخال (-threads قبل -i)؛ 0 = تلقائي من ffmpeg (السلوك السابق) */
export const DEFAULT_FFMPEG_DECODE_THREADS = 0;
export const MAX_FFMPEG_THREADS = 8;
/** عدد مهام التحويل المتزامنة — مثبّت على 1 حالياً (التوازي غير معتمد بعد) */
export const DEFAULT_TRANSCODE_CONCURRENCY = 1;
export const MAX_TRANSCODE_CONCURRENCY = 1;

export interface FfmpegTuning {
  preset: FfmpegPreset;
  encoderThreads: number;
  filterThreads: number;
  /** 0 = تلقائي (لا يُمرَّر -threads قبل -i) */
  decodeThreads: number;
  transcodeConcurrency: number;
}

export type VideoQualityTier = '360p' | '480p' | '720p';

export interface VariantEncodingProfile {
  quality: VideoQualityTier;
  crf: number;
  maxrateKbps: number;
  bufsizeKbps: number;
  audioBitrateKbps: number;
  /** المعدل التقديري المحافظ بالبايت/ثانية شاملاً +15% هامش التذبذب والحاوية (v1.7) */
  estimatedBytesPerSec: number;
  isFallback: boolean;
}

const STANDARD_PROFILES: Record<VideoQualityTier, VariantEncodingProfile> = {
  '360p': {
    quality: '360p',
    crf: 23,
    maxrateKbps: 800,
    bufsizeKbps: 1600,
    audioBitrateKbps: 128,
    estimatedBytesPerSec: 133_400, // ((800 + 128) * 1000 / 8) * 1.15
    isFallback: false,
  },
  '480p': {
    quality: '480p',
    crf: 23,
    maxrateKbps: 1400,
    bufsizeKbps: 2800,
    audioBitrateKbps: 128,
    estimatedBytesPerSec: 219_650, // ((1400 + 128) * 1000 / 8) * 1.15
    isFallback: false,
  },
  '720p': {
    quality: '720p',
    crf: 23,
    maxrateKbps: 2500,
    bufsizeKbps: 5000,
    audioBitrateKbps: 128,
    estimatedBytesPerSec: 377_775, // ((2500 + 128) * 1000 / 8) * 1.15
    isFallback: false,
  },
};

const FALLBACK_PROFILES: Record<VideoQualityTier, VariantEncodingProfile> = {
  '360p': {
    quality: '360p',
    crf: 28,
    maxrateKbps: 520,
    bufsizeKbps: 1040,
    audioBitrateKbps: 128,
    estimatedBytesPerSec: 93_150, // ((520 + 128) * 1000 / 8) * 1.15
    isFallback: true,
  },
  '480p': {
    quality: '480p',
    crf: 28,
    maxrateKbps: 900,
    bufsizeKbps: 1800,
    audioBitrateKbps: 128,
    estimatedBytesPerSec: 147_775, // ((900 + 128) * 1000 / 8) * 1.15
    isFallback: true,
  },
  '720p': {
    quality: '720p',
    crf: 28,
    maxrateKbps: 1600,
    bufsizeKbps: 3200,
    audioBitrateKbps: 128,
    estimatedBytesPerSec: 248_400, // ((1600 + 128) * 1000 / 8) * 1.15
    isFallback: true,
  },
};

export function getVariantEncodingProfile(
  quality: VideoQualityTier,
  isFallback = false,
): VariantEncodingProfile {
  const table = isFallback ? FALLBACK_PROFILES : STANDARD_PROFILES;
  return { ...table[quality] };
}

/**
 * الحجم التقديري المحافظ لمخرج الجودة (V_est) بالبايت — تقدير للفحص المسبق وليس ضماناً رياضياً مطلقاً.
 */
export function computeEstimatedVariantBytes(
  quality: VideoQualityTier,
  durationSec: number,
  isFallback = false,
): number {
  const dur = Math.max(1, Math.ceil(durationSec));
  const profile = getVariantEncodingProfile(quality, isFallback);
  return (
    Math.ceil(dur * profile.estimatedBytesPerSec) +
    DEFAULT_VARIANT_CONTAINER_MARGIN_BYTES
  );
}

/**
 * السقف التنفيذي الأقصى المسموح به فعلياً لحجم ملف الجودة (V_hard_cap):
 * min(maxVariantBytes, ceil(1.25 * V_est_standard))
 * يبقى هذا السقف ثابتاً حتى عند تفعيل المحاولة البديلة (fallback_profile[q] = true) وفق v1.7.
 */
export function computeHardVariantCapBytes(
  quality: VideoQualityTier,
  durationSec: number,
  maxVariantBytes: number = DEFAULT_WORKER_MAX_VARIANT_BYTES,
): number {
  const standardEst = computeEstimatedVariantBytes(quality, durationSec, false);
  return Math.min(maxVariantBytes, Math.ceil(1.25 * standardEst));
}

/**
 * المساحة الحرة المطلوبة على القرص قبل بدء ترميز الجودة (currentPartFileBytes = 0)
 * محسوبة على أساس أسوأ حجم مسموح (V_hard_cap):
 * max(minFreeFloorBytes, liveFloorBytes + 2 * V_hard_cap)
 */
export function computePreStepRequiredFreeBytes(
  quality: VideoQualityTier,
  durationSec: number,
  minFreeFloorBytes: number = DEFAULT_WORKER_MIN_FREE_BYTES,
  liveFloorBytes: number = DEFAULT_WORKER_LIVE_MIN_FREE_BYTES,
  maxVariantBytes: number = DEFAULT_WORKER_MAX_VARIANT_BYTES,
): number {
  const hardCap = computeHardVariantCapBytes(
    quality,
    durationSec,
    maxVariantBytes,
  );
  return Math.max(minFreeFloorBytes, liveFloorBytes + 2 * hardCap);
}

/**
 * المساحة الحرة المطلوبة أثناء عمل FFmpeg (حيث currentPartFileBytes مكتوبة ومخصومة مسبقاً من statfs):
 * liveFloorBytes + 2 * V_hard_cap - currentPartFileBytes
 * بدون احتساب مزدوج لـ currentPartFileBytes (v1.7).
 */
export function computeLiveRequiredFreeBytes(
  quality: VideoQualityTier,
  durationSec: number,
  currentPartFileBytes: number,
  liveFloorBytes: number = DEFAULT_WORKER_LIVE_MIN_FREE_BYTES,
  maxVariantBytes: number = DEFAULT_WORKER_MAX_VARIANT_BYTES,
): number {
  const hardCap = computeHardVariantCapBytes(
    quality,
    durationSec,
    maxVariantBytes,
  );
  const clampedWritten = Math.max(0, Math.min(hardCap, currentPartFileBytes));
  return liveFloorBytes + 2 * hardCap - clampedWritten;
}

/** متغيرات R2 الإلزامية عند تفعيل الفيديو */
export const REQUIRED_R2_ENV_VARS = [
  'R2_ACCOUNT_ID',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'R2_BUCKET_NAME',
] as const;

export const AMBIENT_PROD_R2_ENV_VARS = [
  'R2_ACCOUNT_ID',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'R2_BUCKET_NAME',
  'R2_ENDPOINT',
] as const;

export const REQUIRED_R2_SANDBOX_ENV_VARS = [
  'R2_SANDBOX_ACCOUNT_ID',
  'R2_SANDBOX_ALLOWED_ACCOUNT_ID',
  'R2_SANDBOX_BUCKET_NAME',
  'R2_SANDBOX_ENDPOINT',
  'R2_SANDBOX_ACCESS_KEY_ID',
  'R2_SANDBOX_SECRET_ACCESS_KEY',
] as const;

export interface R2Credentials {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucketName: string;
}

export interface VideoMediaSettings {
  uploadEnabled: boolean;
  maxSizeBytes: number;
  chunkSizeBytes: number;
  ffprobeBin: string;
}

// ── B4: أعلام التفعيل التدريجي لنقل الوسائط غير الفيديو إلى R2 ──

/** الأنواع غير الفيديو التي يمكن توجيهها إلى R2 عبر MEDIA_R2_KINDS */
export const MEDIA_R2_ROLLOUT_KINDS = ['IMAGE', 'AUDIO', 'DOCUMENT'] as const;
export type MediaR2RolloutKind = (typeof MEDIA_R2_ROLLOUT_KINDS)[number];

/** M3: الأنواع المسموحة في MEDIA_DIRECT_UPLOAD_KINDS (تضيف VIDEO مع الإبقاء على B4 لغير الفيديو) */
export const MEDIA_DIRECT_UPLOAD_ALLOWED_KINDS = [
  'IMAGE',
  'AUDIO',
  'DOCUMENT',
  'VIDEO',
] as const;
export type MediaDirectUploadKind =
  (typeof MEDIA_DIRECT_UPLOAD_ALLOWED_KINDS)[number];

/** المالكون المسموحون في MEDIA_R2_OWNERS */
export const MEDIA_R2_ROLLOUT_OWNERS = ['PLATFORM', 'SCHOOL'] as const;
export type MediaR2RolloutOwner = (typeof MEDIA_R2_ROLLOUT_OWNERS)[number];

export interface ParsedMediaR2Rollout {
  /** الأنواع المفعّلة (فارغة افتراضياً = كل غير الفيديو يبقى محلياً) */
  kinds: MediaR2RolloutKind[];
  /** المالكون المفعّلون (افتراضياً PLATFORM و SCHOOL) */
  owners: MediaR2RolloutOwner[];
  /** مشاكل في قيم الأعلام (قيم غير معروفة…) */
  problems: string[];
  /** ملاحظات غير مانعة (مثل VIDEO في القائمة) */
  notes: string[];
}

/**
 * B4 — دالة نقية لتحليل MEDIA_R2_KINDS و MEDIA_R2_OWNERS.
 * - القيم مفصولة بفواصل، غير حساسة لحالة الأحرف، والمكررات تُحذف.
 * - VIDEO يُتجاهل (يحكمه VIDEO_UPLOAD_ENABLED بشكل مستقل).
 * - أي قيمة غير معروفة تُسجَّل مشكلةً (تُفشل الإقلاع إذا كان R2 مطلوباً).
 */
export function parseMediaR2Rollout(env: Env): ParsedMediaR2Rollout {
  const problems: string[] = [];
  const notes: string[] = [];

  const splitList = (raw: string | undefined): string[] =>
    (raw ?? '')
      .split(',')
      .map((v) => v.trim().toUpperCase())
      .filter((v) => v.length > 0);

  const kinds: MediaR2RolloutKind[] = [];
  for (const value of splitList(env.MEDIA_R2_KINDS)) {
    if (value === 'VIDEO') {
      notes.push(
        'MEDIA_R2_KINDS: القيمة VIDEO تُتجاهل — الفيديو يُحكم بـ VIDEO_UPLOAD_ENABLED.',
      );
      continue;
    }
    if (!(MEDIA_R2_ROLLOUT_KINDS as readonly string[]).includes(value)) {
      problems.push(
        `MEDIA_R2_KINDS: قيمة غير معروفة "${value}" (المسموح: ${MEDIA_R2_ROLLOUT_KINDS.join(', ')}).`,
      );
      continue;
    }
    if (!kinds.includes(value as MediaR2RolloutKind)) {
      kinds.push(value as MediaR2RolloutKind);
    }
  }

  const rawOwners = splitList(env.MEDIA_R2_OWNERS);
  let owners: MediaR2RolloutOwner[] = [];
  if (rawOwners.length === 0) {
    owners = [...MEDIA_R2_ROLLOUT_OWNERS];
  } else {
    for (const value of rawOwners) {
      if (!(MEDIA_R2_ROLLOUT_OWNERS as readonly string[]).includes(value)) {
        problems.push(
          `MEDIA_R2_OWNERS: قيمة غير معروفة "${value}" (المسموح: ${MEDIA_R2_ROLLOUT_OWNERS.join(', ')}).`,
        );
        continue;
      }
      if (!owners.includes(value as MediaR2RolloutOwner)) {
        owners.push(value as MediaR2RolloutOwner);
      }
    }
  }

  return { kinds, owners, problems, notes };
}

export interface ParsedVideoMediaEnv {
  settings: VideoMediaSettings;
  /** B4: أعلام التفعيل التدريجي للوسائط غير الفيديو */
  rollout: ParsedMediaR2Rollout;
  /** M2: إعدادات الرفع المباشر إلى R2 لغير الفيديو */
  directUpload: DirectUploadSettings;
  /** M3-AB-1: الأنواع المفعّلة لطابور المعالجة الخفيفة (MEDIA_QUEUE_KINDS) */
  queueKinds: MediaQueueKind[];
  /** URS-6: الأنواع المفعّلة للمعالجة الخلفية (MEDIA_BACKGROUND_PROCESSING_KINDS — الافتراضي الكل) */
  backgroundProcessingKinds: MediaBackgroundProcessingKind[];
  /** M3-AB-1: تصفية أنواع المهام المدعومة في العامل (WORKER_SUPPORTED_JOB_TYPES — null = الكل) */
  workerSupportedJobTypes: WorkerJobType[] | null;
  queueProblems: string[];
  /** B4/M2: هل R2 مطلوب؟ (الفيديو مفعّل أو MEDIA_R2_KINDS أو MEDIA_DIRECT_UPLOAD_KINDS غير فارغ) */
  r2Required: boolean;
  /** null عند التعطيل أو عند نقص أي متغير */
  r2: R2Credentials | null;
  /** أسماء متغيرات R2 الناقصة (الأسماء فقط — لا قيم) */
  missingR2Vars: string[];
  warnings: string[];
  errors: string[];
}

/** خطأ إعدادات صريح يُفشل الإقلاع عند تفعيل الفيديو */
export class VideoMediaConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(
      '[VideoMediaConfig] VIDEO_UPLOAD_ENABLED=true أو MEDIA_R2_KINDS غير فارغ لكن الإعدادات غير مكتملة — تم إيقاف الإقلاع:\n' +
        problems.map((p) => `  - ${p}`).join('\n'),
    );
    this.name = 'VideoMediaConfigError';
  }
}

type Env = Record<string, string | undefined>;

function isEnabled(raw: string | undefined): boolean {
  return (raw ?? '').trim().toLowerCase() === 'true';
}

/**
 * قراءة عدد صحيح موجب من متغير بيئة مع حدود دنيا/عليا.
 * - غير موجود/فارغ → القيمة الافتراضية دون أي رسالة.
 * - غير صالح → رسالة (تحذير عند التعطيل، خطأ عند التفعيل) + القيمة الافتراضية.
 */
function readBoundedInt(
  env: Env,
  name: string,
  fallback: number,
  min: number,
  max: number,
  problems: string[],
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;

  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    problems.push(
      `${name}="${trimmed}" ليس عدداً صحيحاً موجباً (سيُستخدم ${fallback}).`,
    );
    return fallback;
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    problems.push(
      `${name}=${trimmed} خارج النطاق المسموح [${min}..${max}] (سيُستخدم ${fallback}).`,
    );
    return fallback;
  }
  return value;
}

/**
 * تحليل إعدادات ضبط FFmpeg من البيئة (دالة نقية قابلة للاختبار).
 * أي قيمة غير صالحة تُسجَّل في problems وتُستبدل بالقيمة الافتراضية الآمنة؛
 * ويُفشل validateWorkerStartup إقلاع العامل عند وجود أي مشكلة (Fail-Closed).
 */
export function parseFfmpegTuning(
  env: Env,
  problems: string[] = [],
): FfmpegTuning {
  const rawPreset = (env.VIDEO_FFMPEG_PRESET ?? '').trim().toLowerCase();
  let preset: FfmpegPreset = DEFAULT_FFMPEG_PRESET;
  if (rawPreset !== '') {
    if ((ALLOWED_FFMPEG_PRESETS as readonly string[]).includes(rawPreset)) {
      preset = rawPreset as FfmpegPreset;
    } else {
      problems.push(
        `VIDEO_FFMPEG_PRESET="${rawPreset}" غير مسموح (المسموح: ${ALLOWED_FFMPEG_PRESETS.join(', ')}؛ سيُستخدم ${DEFAULT_FFMPEG_PRESET}).`,
      );
    }
  }

  const encoderThreads = readBoundedInt(
    env,
    'VIDEO_FFMPEG_THREADS',
    DEFAULT_FFMPEG_ENCODER_THREADS,
    1,
    MAX_FFMPEG_THREADS,
    problems,
  );
  const filterThreads = readBoundedInt(
    env,
    'VIDEO_FFMPEG_FILTER_THREADS',
    DEFAULT_FFMPEG_FILTER_THREADS,
    1,
    MAX_FFMPEG_THREADS,
    problems,
  );
  const decodeThreads = readBoundedInt(
    env,
    'VIDEO_FFMPEG_DECODE_THREADS',
    DEFAULT_FFMPEG_DECODE_THREADS,
    0,
    MAX_FFMPEG_THREADS,
    problems,
  );
  const transcodeConcurrency = readBoundedInt(
    env,
    'VIDEO_TRANSCODE_CONCURRENCY',
    DEFAULT_TRANSCODE_CONCURRENCY,
    1,
    MAX_TRANSCODE_CONCURRENCY,
    problems,
  );

  return {
    preset,
    encoderThreads,
    filterThreads,
    decodeThreads,
    transcodeConcurrency,
  };
}

/**
 * حارس عزل بيئة اختبار R2 غير الإنتاجية (Fail-Closed Multi-Attribute Sandbox Guard — v1.7).
 * يرمي VideoMediaConfigError فوراً عند أي نقص أو غموض أو وجود متغيرات إنتاجية في البيئة.
 */
export function assertSafeR2SandboxEnvironment(
  env: Env = process.env,
): R2Credentials & { endpoint: string } {
  const problems: string[] = [];

  // 1. حظر وجود أي متغير إنتاجي R2_* في بيئة عملية الاختبار
  const presentProdVars = AMBIENT_PROD_R2_ENV_VARS.filter(
    (k) => (env[k] ?? '').trim() !== '',
  );
  if (presentProdVars.length > 0) {
    problems.push(
      `حارس العزل (Fail-Closed): وُجدت متغيرات R2 إنتاجية في بيئة الاختبار (${presentProdVars.join(', ')}). يجب تشغيل اختبار R2 Sandbox في بيئة معزولة تماماً عن متغيرات الإنتاج.`,
    );
  }

  // 2. التحقق من وجود جميع متغيرات R2_SANDBOX_* الستة وعدم كونها فارغة أو غامضة
  const placeholderValues = new Set([
    'undefined',
    'null',
    'changeme',
    'test',
    'placeholder',
    'your-account-id',
  ]);
  for (const key of REQUIRED_R2_SANDBOX_ENV_VARS) {
    const val = (env[key] ?? '').trim();
    if (!val || placeholderValues.has(val.toLowerCase())) {
      problems.push(`متغير البيئة الاختبارية ${key} مفقود أو غير صالح.`);
    }
  }

  if (problems.length > 0) {
    throw new VideoMediaConfigError(problems);
  }

  const accountId = env.R2_SANDBOX_ACCOUNT_ID!.trim();
  const allowedAccountId = env.R2_SANDBOX_ALLOWED_ACCOUNT_ID!.trim();
  const bucketName = env.R2_SANDBOX_BUCKET_NAME!.trim();
  const endpoint = env.R2_SANDBOX_ENDPOINT!.trim();
  const accessKeyId = env.R2_SANDBOX_ACCESS_KEY_ID!.trim();
  const secretAccessKey = env.R2_SANDBOX_SECRET_ACCESS_KEY!.trim();

  // 3. مطابقة معرف الحساب المسموح
  if (!/^[a-f0-9]{32}$/i.test(accountId)) {
    problems.push(
      'R2_SANDBOX_ACCOUNT_ID يجب أن يكون معرف حساب سداسياً عشرياً من 32 محرفاً.',
    );
  }
  if (accountId !== allowedAccountId) {
    problems.push(
      'R2_SANDBOX_ACCOUNT_ID لا يطابق R2_SANDBOX_ALLOWED_ACCOUNT_ID المعتمد للاختبار.',
    );
  }

  // 4. التحقق من مضيف الـ Endpoint
  try {
    const parsedUrl = new URL(endpoint);
    const expectedR2Host = `${accountId.toLowerCase()}.r2.cloudflarestorage.com`;
    const host = parsedUrl.hostname.toLowerCase();
    const isLocalLoopback = host === '127.0.0.1' || host === 'localhost';
    if (
      (parsedUrl.protocol !== 'https:' && !isLocalLoopback) ||
      (host !== expectedR2Host && !isLocalLoopback)
    ) {
      problems.push(
        `R2_SANDBOX_ENDPOINT ("${parsedUrl.origin}") لا يطابق مضيف الحساب الاختباري المتوقع (${expectedR2Host}).`,
      );
    }
  } catch {
    problems.push('R2_SANDBOX_ENDPOINT ليس رابط URL صالحاً.');
  }

  // 5. التحقق من بادئة اسم الـ Bucket الاختبارية وحظر مفردات الإنتاج
  const isAllowedTestBucket =
    bucketName === 'asas-media-poc' ||
    /^asas-(media-)?(test|sandbox)-[a-z0-9-]+$/.test(bucketName);
  if (
    !isAllowedTestBucket ||
    /(prod|production|live|main)/i.test(bucketName) ||
    bucketName === 'asas-media-prod'
  ) {
    problems.push(
      `R2_SANDBOX_BUCKET_NAME ("${bucketName}") مرفوض: يجب أن يكون asas-media-poc أو يبدأ بـ asas-test- أو asas-sandbox- أو asas-media-test- وألا يحوي أي مفردة إنتاجية.`,
    );
  }

  if (problems.length > 0) {
    throw new VideoMediaConfigError(problems);
  }

  return {
    accountId,
    accessKeyId,
    secretAccessKey,
    bucketName,
    endpoint,
  };
}

/**
 * M2/M3 — دالة نقية لتحليل إعدادات الرفع المباشر إلى R2 وبروتوكول E1.
 * - القيمة الافتراضية لـ MEDIA_DIRECT_UPLOAD_KINDS فارغة (معطّل افتراضياً).
 * - في M3: يُسمح بـ VIDEO في MEDIA_DIRECT_UPLOAD_KINDS لكن تفعيله يظل محكوماً بـ VIDEO_UPLOAD_ENABLED=true.
 */
export function parseDirectUploadConfig(env: Env): DirectUploadSettings {
  const problems: string[] = [];
  const notes: string[] = [];
  const splitList = (raw: string | undefined, upper = true): string[] =>
    (raw ?? '')
      .split(',')
      .map((v) => (upper ? v.trim().toUpperCase() : v.trim()))
      .filter((v) => v.length > 0);

  const kinds: MediaDirectUploadKind[] = [];
  for (const value of splitList(env.MEDIA_DIRECT_UPLOAD_KINDS)) {
    if (
      !(MEDIA_DIRECT_UPLOAD_ALLOWED_KINDS as readonly string[]).includes(value)
    ) {
      problems.push(
        `MEDIA_DIRECT_UPLOAD_KINDS: قيمة غير معروفة "${value}" (المسموح: ${MEDIA_DIRECT_UPLOAD_ALLOWED_KINDS.join(', ')}).`,
      );
      continue;
    }
    if (!kinds.includes(value as MediaDirectUploadKind)) {
      kinds.push(value as MediaDirectUploadKind);
    }
  }

  const rawOwners = splitList(env.MEDIA_DIRECT_UPLOAD_OWNERS);
  let owners: MediaR2RolloutOwner[] = [];
  if (rawOwners.length === 0) {
    // الأمان المحافظ (§7.1.2): البدء بالمنصة عند التفعيل بلا تحديد صريح
    owners = ['PLATFORM'];
  } else {
    for (const value of rawOwners) {
      if (!(MEDIA_R2_ROLLOUT_OWNERS as readonly string[]).includes(value)) {
        problems.push(
          `MEDIA_DIRECT_UPLOAD_OWNERS: قيمة غير معروفة "${value}" (المسموح: ${MEDIA_R2_ROLLOUT_OWNERS.join(', ')}).`,
        );
        continue;
      }
      if (!owners.includes(value as MediaR2RolloutOwner)) {
        owners.push(value as MediaR2RolloutOwner);
      }
    }
  }

  const schoolUuids = Array.from(
    new Set(splitList(env.MEDIA_DIRECT_UPLOAD_SCHOOL_UUIDS, false)),
  );

  const multipartThresholdBytes = readBoundedInt(
    env,
    'MEDIA_DIRECT_MULTIPART_THRESHOLD_BYTES',
    DEFAULT_DIRECT_MULTIPART_THRESHOLD_BYTES,
    MIN_DIRECT_PART_SIZE_BYTES,
    MAX_VIDEO_MAX_SIZE_BYTES,
    problems,
  );
  const partSizeBytes = readBoundedInt(
    env,
    'MEDIA_DIRECT_PART_SIZE_BYTES',
    DEFAULT_DIRECT_PART_SIZE_BYTES,
    MIN_DIRECT_PART_SIZE_BYTES,
    MAX_DIRECT_PART_SIZE_BYTES,
    problems,
  );
  const partUrlTtlSec = readBoundedInt(
    env,
    'MEDIA_DIRECT_PART_URL_TTL_SEC',
    DEFAULT_DIRECT_PART_URL_TTL_SEC,
    30,
    1_800,
    problems,
  );
  const sessionTtlSec = readBoundedInt(
    env,
    'MEDIA_DIRECT_SESSION_TTL_SEC',
    DEFAULT_DIRECT_SESSION_TTL_SEC,
    300,
    82_800, // أقل من 24h Lifecycle دائماً
    problems,
  );
  const completeLeaseSec = readBoundedInt(
    env,
    'MEDIA_COMPLETE_LEASE_SEC',
    DEFAULT_COMPLETE_LEASE_SEC,
    15,
    3_600,
    problems,
  );
  const r2RequestTimeoutSec = readBoundedInt(
    env,
    'MEDIA_R2_REQUEST_TIMEOUT_SEC',
    DEFAULT_R2_REQUEST_TIMEOUT_SEC,
    5,
    1_800,
    problems,
  );
  if (r2RequestTimeoutSec >= completeLeaseSec) {
    problems.push(
      `MEDIA_R2_REQUEST_TIMEOUT_SEC (${r2RequestTimeoutSec}s) يجب أن تكون أقل صراحةً من MEDIA_COMPLETE_LEASE_SEC (${completeLeaseSec}s).`,
    );
  }
  const completeUnknownWindowSec = readBoundedInt(
    env,
    'MEDIA_COMPLETE_UNKNOWN_WINDOW_SEC',
    DEFAULT_COMPLETE_UNKNOWN_WINDOW_SEC,
    60,
    604_800,
    problems,
  );
  const completeQuietPeriodSec = readBoundedInt(
    env,
    'MEDIA_COMPLETE_QUIET_PERIOD_SEC',
    DEFAULT_COMPLETE_QUIET_PERIOD_SEC,
    5,
    86_400,
    problems,
  );
  const completeMaxAttempts = readBoundedInt(
    env,
    'MEDIA_COMPLETE_MAX_ATTEMPTS',
    DEFAULT_COMPLETE_MAX_ATTEMPTS,
    1,
    20,
    problems,
  );
  const syncVerifyMaxBytes = readBoundedInt(
    env,
    'MEDIA_DIRECT_SYNC_VERIFY_MAX_BYTES',
    DEFAULT_DIRECT_SYNC_VERIFY_MAX_BYTES,
    1_048_576,
    MAX_VIDEO_MAX_SIZE_BYTES,
    problems,
  );

  return {
    kinds,
    owners,
    schoolUuids,
    multipartThresholdBytes,
    partSizeBytes,
    partUrlTtlSec,
    sessionTtlSec,
    completeLeaseSec,
    r2RequestTimeoutSec,
    completeUnknownWindowSec,
    completeQuietPeriodSec,
    completeMaxAttempts,
    syncVerifyMaxBytes,
    problems,
    notes,
  };
}

/**
 * M3-AB-1: تحليل MEDIA_QUEUE_KINDS (الافتراضي "" = المسار الاحتياطي الآمن).
 */
export function parseQueuedMediaKinds(env: Env): {
  kinds: MediaQueueKind[];
  problems: string[];
} {
  const kinds: MediaQueueKind[] = [];
  const problems: string[] = [];
  const tokens = (env.MEDIA_QUEUE_KINDS ?? '')
    .split(',')
    .map((v) => v.trim().toUpperCase())
    .filter((v) => v.length > 0);

  for (const token of tokens) {
    if (!(MEDIA_QUEUE_ALLOWED_KINDS as readonly string[]).includes(token)) {
      problems.push(
        `MEDIA_QUEUE_KINDS: قيمة غير معروفة "${token}" (المسموح: ${MEDIA_QUEUE_ALLOWED_KINDS.join(', ')}).`,
      );
      continue;
    }
    if (!kinds.includes(token as MediaQueueKind)) {
      kinds.push(token as MediaQueueKind);
    }
  }
  return { kinds, problems };
}

/**
 * URS-6: تحليل MEDIA_BACKGROUND_PROCESSING_KINDS
 * - فارغ/غير مضبوط → تفعيل المعالجة الخلفية للكل (VIDEO, IMAGE, AUDIO).
 * - NONE / OFF / FALSE → تعطيل جدولة المعالجة الخلفية بالكامل.
 */
export function parseBackgroundProcessingKinds(env: Env): {
  kinds: MediaBackgroundProcessingKind[];
  problems: string[];
} {
  const raw = (env.MEDIA_BACKGROUND_PROCESSING_KINDS ?? '').trim();
  if (raw === '') {
    return {
      kinds: [...MEDIA_BACKGROUND_PROCESSING_ALLOWED_KINDS],
      problems: [],
    };
  }
  const upper = raw.toUpperCase();
  if (upper === 'NONE' || upper === 'OFF' || upper === 'FALSE') {
    return { kinds: [], problems: [] };
  }
  const kinds: MediaBackgroundProcessingKind[] = [];
  const problems: string[] = [];
  const tokens = upper
    .split(',')
    .map((v) => v.trim())
    .filter((v) => v.length > 0);

  for (const token of tokens) {
    if (
      !(MEDIA_BACKGROUND_PROCESSING_ALLOWED_KINDS as readonly string[]).includes(
        token,
      )
    ) {
      problems.push(
        `MEDIA_BACKGROUND_PROCESSING_KINDS: قيمة غير معروفة "${token}" (المسموح: ${MEDIA_BACKGROUND_PROCESSING_ALLOWED_KINDS.join(', ')}, NONE).`,
      );
      continue;
    }
    if (!kinds.includes(token as MediaBackgroundProcessingKind)) {
      kinds.push(token as MediaBackgroundProcessingKind);
    }
  }
  return { kinds, problems };
}

/**
 * M3-AB-1: تحليل WORKER_SUPPORTED_JOB_TYPES (الافتراضي "" = null أي قبول جميع المهام المدعومة).
 */
export function parseWorkerSupportedJobTypes(env: Env): {
  jobTypes: WorkerJobType[] | null;
  problems: string[];
} {
  const raw = (env.WORKER_SUPPORTED_JOB_TYPES ?? '').trim();
  if (raw === '') {
    return { jobTypes: null, problems: [] };
  }
  const tokens = raw
    .split(',')
    .map((v) => v.trim().toUpperCase())
    .filter((v) => v.length > 0);
  const jobTypes: WorkerJobType[] = [];
  const problems: string[] = [];
  for (const token of tokens) {
    if (!(ALL_WORKER_JOB_TYPES as readonly string[]).includes(token)) {
      problems.push(
        `WORKER_SUPPORTED_JOB_TYPES: قيمة غير معروفة "${token}" (المسموح: ${ALL_WORKER_JOB_TYPES.join(', ')}).`,
      );
      continue;
    }
    if (!jobTypes.includes(token as WorkerJobType)) {
      jobTypes.push(token as WorkerJobType);
    }
  }
  return { jobTypes, problems };
}

/**
 * دالة نقية (بدون آثار جانبية) لتحليل متغيرات البيئة — قابلة للاختبار مباشرة.
 * لا تفحص ffprobe (ذلك في onModuleInit لأنه يتطلب تشغيل عملية).
 */
export function parseVideoMediaEnv(env: Env): ParsedVideoMediaEnv {
  const uploadEnabled = isEnabled(env.VIDEO_UPLOAD_ENABLED);
  const numericProblems: string[] = [];

  const maxSizeBytes = readBoundedInt(
    env,
    'MEDIA_VIDEO_MAX_SIZE_BYTES',
    DEFAULT_VIDEO_MAX_SIZE_BYTES,
    1,
    MAX_VIDEO_MAX_SIZE_BYTES,
    numericProblems,
  );
  let chunkSizeBytes = readBoundedInt(
    env,
    'MEDIA_VIDEO_CHUNK_SIZE_BYTES',
    DEFAULT_VIDEO_CHUNK_SIZE_BYTES,
    MIN_VIDEO_CHUNK_SIZE_BYTES,
    MAX_VIDEO_CHUNK_SIZE_BYTES,
    numericProblems,
  );
  if (chunkSizeBytes > maxSizeBytes) {
    numericProblems.push(
      `MEDIA_VIDEO_CHUNK_SIZE_BYTES=${chunkSizeBytes} أكبر من MEDIA_VIDEO_MAX_SIZE_BYTES=${maxSizeBytes} ` +
        `(سيُستخدم ${DEFAULT_VIDEO_CHUNK_SIZE_BYTES}).`,
    );
    chunkSizeBytes = Math.min(DEFAULT_VIDEO_CHUNK_SIZE_BYTES, maxSizeBytes);
  }

  const ffprobeBin = (env.MEDIA_FFPROBE_BIN ?? '').trim() || 'ffprobe';

  const missingR2Vars = REQUIRED_R2_ENV_VARS.filter(
    (name) => (env[name] ?? '').trim() === '',
  );

  const warnings: string[] = [];
  const errors: string[] = [];

  // B4/M2: R2 مطلوب إذا كان الفيديو مفعّلاً أو MEDIA_R2_KINDS أو MEDIA_DIRECT_UPLOAD_KINDS غير فارغ
  const rollout = parseMediaR2Rollout(env);
  const directUpload = parseDirectUploadConfig(env);
  const queueParsed = parseQueuedMediaKinds(env);
  const bgParsed = parseBackgroundProcessingKinds(env);
  const workerJobParsed = parseWorkerSupportedJobTypes(env);
  const queueProblems = [
    ...queueParsed.problems,
    ...bgParsed.problems,
    ...workerJobParsed.problems,
  ];
  const directEnabled = directUpload.kinds.length > 0;
  const r2Required = uploadEnabled || rollout.kinds.length > 0 || directEnabled;
  warnings.push(...rollout.notes, ...directUpload.notes);
  errors.push(...queueProblems);

  if (uploadEnabled) {
    errors.push(...numericProblems);
  } else {
    warnings.push(...numericProblems);
  }

  if (directEnabled) {
    errors.push(...directUpload.problems);
  } else {
    warnings.push(...directUpload.problems);
  }

  if (r2Required) {
    errors.push(...rollout.problems);
    if (missingR2Vars.length > 0) {
      errors.push(`متغيرات R2 ناقصة: ${missingR2Vars.join(', ')}`);
    }
  } else {
    warnings.push(...rollout.problems);
  }

  // بيانات R2 لا تُحمَّل إلا عند الحاجة واكتمال المتغيرات (عزل كامل عند التعطيل)
  const r2: R2Credentials | null =
    r2Required && missingR2Vars.length === 0
      ? {
          accountId: env.R2_ACCOUNT_ID!.trim(),
          accessKeyId: env.R2_ACCESS_KEY_ID!.trim(),
          secretAccessKey: env.R2_SECRET_ACCESS_KEY!.trim(),
          bucketName: env.R2_BUCKET_NAME!.trim(),
        }
      : null;

  return {
    settings: { uploadEnabled, maxSizeBytes, chunkSizeBytes, ffprobeBin },
    rollout,
    directUpload,
    queueKinds: queueParsed.kinds,
    backgroundProcessingKinds: bgParsed.kinds,
    workerSupportedJobTypes: workerJobParsed.jobTypes,
    queueProblems,
    r2Required,
    r2,
    missingR2Vars: [...missingR2Vars],
    warnings,
    errors,
  };
}

@Injectable()
export class VideoMediaConfig implements OnModuleInit {
  private readonly logger = new Logger('VideoMediaConfig');
  private readonly parsed: ParsedVideoMediaEnv;
  private readonly envRef: Env;

  constructor() {
    this.envRef = { ...process.env };
    this.parsed = parseVideoMediaEnv(this.envRef);
  }

  async onModuleInit(): Promise<void> {
    for (const warning of this.parsed.warnings) {
      this.logger.warn(warning);
    }

    if (this.parsed.queueProblems.length > 0) {
      const error = new VideoMediaConfigError(this.parsed.queueProblems);
      this.logger.error(error.message);
      throw error;
    }

    if (!this.parsed.settings.uploadEnabled) {
      if (this.parsed.r2Required) {
        // B4/M2: الفيديو معطّل لكن MEDIA_R2_KINDS أو MEDIA_DIRECT_UPLOAD_KINDS غير فارغ ← R2 مطلوب (بلا ffprobe)
        if (this.parsed.errors.length > 0) {
          const error = new VideoMediaConfigError(this.parsed.errors);
          this.logger.error(error.message);
          throw error;
        }
        this.logger.log(
          `☁️ رفع الفيديو معطّل، لكن R2 مفعّل (rollout=${this.parsed.rollout.kinds.join(',') || 'none'}, ` +
            `direct=${this.parsed.directUpload.kinds.join(',') || 'none'}), bucket=${this.parsed.r2!.bucketName}`,
        );
        return;
      }
      this.logger.log(
        '🎬 رفع الفيديو معطّل (VIDEO_UPLOAD_ENABLED≠true) — لم يُهيَّأ R2 ولا ffprobe؛ ' +
          'الصور والصوت والمستندات تعمل كالمعتاد.',
      );
      return;
    }

    const problems = [...this.parsed.errors];
    const ffprobeProblem = await this.checkFfprobe(
      this.parsed.settings.ffprobeBin,
    );
    if (ffprobeProblem) problems.push(ffprobeProblem);

    if (problems.length > 0) {
      const error = new VideoMediaConfigError(problems);
      this.logger.error(error.message);
      throw error;
    }

    this.logger.log(
      `🎬 رفع الفيديو مفعّل — max=${this.parsed.settings.maxSizeBytes}B, ` +
        `chunk=${this.parsed.settings.chunkSizeBytes}B, bucket=${this.parsed.r2!.bucketName}`,
    );
  }

  /** هل ميزة رفع الفيديو مفعّلة ومكتملة الإعدادات؟ */
  get isUploadEnabled(): boolean {
    return this.parsed.settings.uploadEnabled && this.parsed.r2 !== null;
  }

  get maxSizeBytes(): number {
    return this.parsed.settings.maxSizeBytes;
  }

  /** السقف الأقصى لمجموع أحجام فيديوهات الدرس الواحد في تطبيق المدارس (بالبايت) */
  get schoolLessonMaxVideoBytes(): number {
    return readBoundedInt(
      this.envRef,
      'MEDIA_SCHOOL_LESSON_MAX_VIDEO_BYTES',
      DEFAULT_SCHOOL_LESSON_MAX_VIDEO_BYTES,
      MIN_SCHOOL_LESSON_MAX_VIDEO_BYTES,
      MAX_VIDEO_MAX_SIZE_BYTES,
      [],
    );
  }

  get chunkSizeBytes(): number {
    return this.parsed.settings.chunkSizeBytes;
  }

  get ffprobeBin(): string {
    return this.parsed.settings.ffprobeBin;
  }

  get ffmpegBin(): string {
    return (this.envRef.MEDIA_FFMPEG_BIN ?? '').trim() || 'ffmpeg';
  }

  /** إعدادات ضبط FFmpeg (preset + خيوط المشفّر/الفلتر/المفكّك + التزامن) */
  get ffmpegTuning(): FfmpegTuning {
    return parseFfmpegTuning(this.envRef);
  }

  get videoStorageProvider(): StorageProviderName {
    const raw = (this.envRef.MEDIA_VIDEO_STORAGE_PROVIDER ?? '')
      .trim()
      .toUpperCase();
    return raw === 'LOCAL' ? 'LOCAL' : 'R2';
  }

  /** M3-C (13-VIDEO §6): علم تراجع المسار الذكي للفيديو (USE_AS_IS / REMUX) — الافتراضي true */
  get videoFastpathEnabled(): boolean {
    const raw = (this.envRef.VIDEO_FASTPATH_ENABLED ?? '').trim().toLowerCase();
    return raw !== 'false' && raw !== '0' && raw !== 'no' && raw !== 'off';
  }

  /** M4 (v1.8 §7.2): علم تراجع السماح بالارتداد للأصل الخام للفيديو في download-url — الافتراضي true */
  get allowVideoOriginalFallback(): boolean {
    const raw = (this.envRef.MEDIA_ALLOW_VIDEO_ORIGINAL_FALLBACK ?? '')
      .trim()
      .toLowerCase();
    return raw !== 'false' && raw !== '0' && raw !== 'no' && raw !== 'off';
  }

  /** B4: الأنواع غير الفيديو المفعّلة لـ R2 (MEDIA_R2_KINDS) */
  get mediaR2Kinds(): ReadonlySet<MediaR2RolloutKind> {
    return new Set(this.parsed.rollout.kinds);
  }

  /** B4: المالكون المفعّلون لـ R2 (MEDIA_R2_OWNERS) */
  get mediaR2Owners(): ReadonlySet<MediaR2RolloutOwner> {
    return new Set(this.parsed.rollout.owners);
  }

  /** M2: إعدادات الرفع المباشر إلى R2 لغير الفيديو */
  get directUpload(): DirectUploadSettings {
    return this.parsed.directUpload;
  }

  /**
   * M2/M3 — التحقق من أهلية الرفع المباشر إلى R2 وفق أعلام الخادم وقواعد التدرج:
   * - VIDEO يتطلب أيضاً VIDEO_UPLOAD_ENABLED=true (Kill-Switch العام) + VIDEO ضمن MEDIA_DIRECT_UPLOAD_KINDS.
   * - DOCUMENT مرفوض للمدارس (PLATFORM فقط).
   * - إذا MEDIA_DIRECT_UPLOAD_SCHOOL_UUIDS غير فارغة عند owner=SCHOOL، يجب أن ينتمي schoolUuid للقائمة.
   */
  isDirectUploadAllowed(params: {
    kind: string;
    ownerType: string;
    schoolUuid?: string | null;
  }): boolean {
    if (this.parsed.r2 === null) return false;
    const k = String(params.kind).toUpperCase();
    const o = String(params.ownerType).toUpperCase();
    if (k === 'VIDEO' && !this.isUploadEnabled) return false;
    if (k === 'DOCUMENT' && o !== 'PLATFORM') return false;
    const d = this.parsed.directUpload;
    if (!d.kinds.includes(k as MediaDirectUploadKind)) return false;
    if (!d.owners.includes(o as MediaR2RolloutOwner)) return false;
    if (o === 'SCHOOL' && d.schoolUuids.length > 0) {
      if (!params.schoolUuid || !d.schoolUuids.includes(params.schoolUuid)) {
        return false;
      }
    }
    return true;
  }

  /** M3-AB-1: الأنواع المفعّلة لطابور المعالجة الخفيفة (IMAGE, AUDIO) */
  get queuedMediaKinds(): readonly MediaQueueKind[] {
    return this.parsed.queueKinds;
  }

  isQueuedProcessingEnabled(kind: string): boolean {
    const k = String(kind).trim().toUpperCase();
    return this.parsed.queueKinds.includes(k as MediaQueueKind);
  }

  /** URS-6: الأنواع المفعّلة للمعالجة الخلفية */
  get backgroundProcessingKinds(): readonly MediaBackgroundProcessingKind[] {
    return this.parsed.backgroundProcessingKinds;
  }

  isBackgroundProcessingEnabled(kind: string): boolean {
    const k = String(kind).trim().toUpperCase();
    return this.parsed.backgroundProcessingKinds.includes(
      k as MediaBackgroundProcessingKind,
    );
  }

  /** M3-AB-1: قائمة أنواع المهام المدعومة للعامل (null = كل المهام) */
  get workerSupportedJobTypes(): readonly WorkerJobType[] | null {
    return this.parsed.workerSupportedJobTypes
      ? [...this.parsed.workerSupportedJobTypes]
      : null;
  }

  isWorkerJobTypeEnabled(jobType: string): boolean {
    const allowed = this.parsed.workerSupportedJobTypes;
    if (!allowed) return true;
    return allowed.includes(
      String(jobType).trim().toUpperCase() as WorkerJobType,
    );
  }

  get workerLightMediaConcurrency(): number {
    return readBoundedInt(
      this.envRef,
      'WORKER_LIGHT_MEDIA_CONCURRENCY',
      DEFAULT_WORKER_LIGHT_MEDIA_CONCURRENCY,
      1,
      MAX_WORKER_LIGHT_MEDIA_CONCURRENCY,
      [],
    );
  }

  get workerLightConcurrency(): number {
    return readBoundedInt(
      this.envRef,
      'MEDIA_WORKER_LIGHT_CONCURRENCY',
      2,
      1,
      8,
      [],
    );
  }

  get transcodeGlobalConcurrency(): number {
    return readBoundedInt(
      this.envRef,
      'MEDIA_TRANSCODE_GLOBAL_CONCURRENCY',
      1,
      1,
      1,
      [],
    );
  }

  get transcodeLockWatchdogMs(): number {
    return readBoundedInt(
      this.envRef,
      'MEDIA_TRANSCODE_LOCK_WATCHDOG_MS',
      10_000,
      1_000,
      120_000,
      [],
    );
  }

  get transcodeLockProbeTimeoutMs(): number {
    return readBoundedInt(
      this.envRef,
      'MEDIA_TRANSCODE_LOCK_PROBE_TIMEOUT_MS',
      5_000,
      500,
      60_000,
      [],
    );
  }

  get ffmpegNice(): number {
    return readBoundedInt(this.envRef, 'MEDIA_FFMPEG_NICE', 15, 0, 19, []);
  }

  get ffmpegIoniceClass(): number {
    return readBoundedInt(
      this.envRef,
      'MEDIA_FFMPEG_IONICE_CLASS',
      2,
      1,
      3,
      [],
    );
  }

  get ffmpegIoniceLevel(): number {
    return readBoundedInt(
      this.envRef,
      'MEDIA_FFMPEG_IONICE_LEVEL',
      7,
      0,
      7,
      [],
    );
  }

  /**
   * B4 — الدالة الوحيدة لتحديد مزود التخزين المستهدف لأي أصل جديد.
   * - VIDEO ← R2 دائماً (السلوك الحالي، يحكمه VIDEO_UPLOAD_ENABLED).
   * - غير الفيديو ← R2 فقط إذا كان النوع في MEDIA_R2_KINDS والمالك في
   *   MEDIA_R2_OWNERS وبيانات R2 مكتملة؛ وإلا LOCAL (fail-safe).
   * التراجع: إزالة النوع من MEDIA_R2_KINDS يعيد الرفع الجديد إلى المحلي فوراً.
   */
  resolveTargetProvider(kind: string, ownerType: string): StorageProviderName {
    const k = String(kind).toUpperCase();
    if (k === 'VIDEO') return 'R2';
    if (this.parsed.r2 === null) return 'LOCAL';
    const o = String(ownerType).toUpperCase();
    return this.parsed.rollout.kinds.includes(k as MediaR2RolloutKind) &&
      this.parsed.rollout.owners.includes(o as MediaR2RolloutOwner)
      ? 'R2'
      : 'LOCAL';
  }

  get workerMinFreeBytes(): number {
    return readBoundedInt(
      this.envRef,
      'MEDIA_WORKER_MIN_FREE_BYTES',
      DEFAULT_WORKER_MIN_FREE_BYTES,
      1024,
      100_000_000_000,
      [],
    );
  }

  get workerLiveMinFreeBytes(): number {
    return readBoundedInt(
      this.envRef,
      'MEDIA_WORKER_LIVE_MIN_FREE_BYTES',
      DEFAULT_WORKER_LIVE_MIN_FREE_BYTES,
      1024,
      100_000_000_000,
      [],
    );
  }

  get workerMaxVariantBytes(): number {
    return readBoundedInt(
      this.envRef,
      'MEDIA_WORKER_MAX_VARIANT_BYTES',
      DEFAULT_WORKER_MAX_VARIANT_BYTES,
      1024,
      MAX_VIDEO_MAX_SIZE_BYTES,
      [],
    );
  }

  get workerLeaseSec(): number {
    return readBoundedInt(
      this.envRef,
      'MEDIA_WORKER_LEASE_SEC',
      DEFAULT_WORKER_LEASE_SEC,
      10,
      7_200,
      [],
    );
  }

  get workerHeartbeatMs(): number {
    return readBoundedInt(
      this.envRef,
      'MEDIA_WORKER_HEARTBEAT_MS',
      DEFAULT_WORKER_HEARTBEAT_MS,
      1_000,
      600_000,
      [],
    );
  }

  get workerSweepMs(): number {
    return readBoundedInt(
      this.envRef,
      'MEDIA_WORKER_SWEEP_MS',
      DEFAULT_WORKER_SWEEP_MS,
      1_000,
      3_600_000,
      [],
    );
  }

  get workerPollMs(): number {
    return readBoundedInt(
      this.envRef,
      'MEDIA_WORKER_POLL_MS',
      DEFAULT_WORKER_POLL_MS,
      100,
      60_000,
      [],
    );
  }

  get workerStallTimeoutMs(): number {
    return readBoundedInt(
      this.envRef,
      'MEDIA_WORKER_STALL_TIMEOUT_MS',
      DEFAULT_WORKER_STALL_TIMEOUT_MS,
      5_000,
      3_600_000,
      [],
    );
  }

  get ffmpegMaxRuntimeMs(): number {
    return readBoundedInt(
      this.envRef,
      'MEDIA_FFMPEG_MAX_RUNTIME_MS',
      DEFAULT_FFMPEG_MAX_RUNTIME_MS,
      10_000,
      14_400_000,
      [],
    );
  }

  get uploadMaxDurationMs(): number {
    return readBoundedInt(
      this.envRef,
      'MEDIA_UPLOAD_MAX_DURATION_MS',
      DEFAULT_UPLOAD_MAX_DURATION_MS,
      5_000,
      7_200_000,
      [],
    );
  }

  /**
   * مدة صلاحية الرابط الموقّع لـ GET من R2 بالثواني (R2_PRESIGNED_GET_TTL_SECONDS، افتراضياً 3600s = ساعة).
   */
  get r2PresignedGetTtlSeconds(): number {
    return readBoundedInt(
      this.envRef,
      'R2_PRESIGNED_GET_TTL_SECONDS',
      DEFAULT_R2_PRESIGNED_GET_TTL_SECONDS,
      60,
      604_800,
      [],
    );
  }

  /** VIDEO P4-6: MEDIA_DELETE_GRACE_DAYS (افتراضياً 30، النطاق [1..365]) */
  get mediaDeleteGraceDays(): number {
    return readBoundedInt(
      this.envRef,
      'MEDIA_DELETE_GRACE_DAYS',
      DEFAULT_MEDIA_DELETE_GRACE_DAYS,
      1,
      365,
      [],
    );
  }

  /** VIDEO P4-6: MEDIA_UNLINKED_ASSET_TTL_HOURS (افتراضياً 24، النطاق [1..720]) */
  get unlinkedAssetTtlHours(): number {
    return readBoundedInt(
      this.envRef,
      'MEDIA_UNLINKED_ASSET_TTL_HOURS',
      DEFAULT_MEDIA_UNLINKED_ASSET_TTL_HOURS,
      1,
      720,
      [],
    );
  }

  /** VIDEO P4-6: MEDIA_DELETE_MAX_ATTEMPTS (افتراضياً 10، النطاق [1..50]) */
  get mediaDeleteMaxAttempts(): number {
    return readBoundedInt(
      this.envRef,
      'MEDIA_DELETE_MAX_ATTEMPTS',
      DEFAULT_MEDIA_DELETE_MAX_ATTEMPTS,
      1,
      50,
      [],
    );
  }

  /**
   * يرمي 503 VIDEO_FEATURE_DISABLED عند تعطيل الميزة (§2.4).
   */
  assertUploadEnabled(): void {
    if (!this.isUploadEnabled) {
      throw new ServiceUnavailableException({
        error: 'VIDEO_FEATURE_DISABLED',
        message: 'رفع الفيديو غير مفعّل حالياً',
      });
    }
  }

  /**
   * بيانات اعتماد R2 — متاحة فقط عند التفعيل. يرمي 503 بدلاً من إسقاط العملية.
   */
  getR2Credentials(): R2Credentials {
    if (!this.parsed.r2) {
      throw new ServiceUnavailableException({
        error: 'STORAGE_PROVIDER_UNAVAILABLE',
        message: 'إعدادات R2 غير متاحة',
      });
    }
    return { ...this.parsed.r2 };
  }

  /** وصف آمن للسجلات — بلا أي أسرار */
  describe(): Record<string, unknown> {
    return {
      uploadEnabled: this.parsed.settings.uploadEnabled,
      maxSizeBytes: this.parsed.settings.maxSizeBytes,
      chunkSizeBytes: this.parsed.settings.chunkSizeBytes,
      ffprobeBin: this.parsed.settings.ffprobeBin,
      r2Configured: this.parsed.r2 !== null,
      missingR2Vars: this.parsed.missingR2Vars,
      mediaR2Kinds: [...this.parsed.rollout.kinds],
      mediaR2Owners: [...this.parsed.rollout.owners],
      directUploadKinds: [...this.parsed.directUpload.kinds],
      directUploadOwners: [...this.parsed.directUpload.owners],
    };
  }

  /**
   * فحص إقلاع العامل المستقل (validateWorkerStartup — P4-4 v1.7):
   * 1. يرفض تشغيل العامل عندما تكون ميزة الفيديو معطلة (VIDEO_UPLOAD_ENABLED != true).
   * 2. يربط فحص إعدادات التخزين بالمزود المختار (R2 يتطلب متغيرات R2_*، بينما LOCAL لا يطلبها).
   * 3. يتحقق من عمل ffprobe ومن توفر مشفرات وحاويات وفلاتر ffmpeg المطلوبة فعلياً
   *    (libx264, libwebp, aac, mp4, webp, mov, scale, format) + اختبار ترميز مصغر.
   */
  async validateWorkerStartup(options?: {
    storageProviderOverride?: StorageProviderName;
    localStoragePath?: string;
  }): Promise<void> {
    const problems: string[] = [...this.parsed.queueProblems];
    const imageQueueOn = this.isQueuedProcessingEnabled('IMAGE');
    const audioQueueOn = this.isQueuedProcessingEnabled('AUDIO');

    if (problems.length > 0) {
      throw new VideoMediaConfigError(problems);
    }

    if (!this.parsed.settings.uploadEnabled) {
      const lightQueueOn = imageQueueOn || audioQueueOn;
      if (this.parsed.directUpload.kinds.length === 0 && !lightQueueOn) {
        problems.push(
          'VIDEO_UPLOAD_ENABLED=false — لا يُسمح بتشغيل عامل معالجة الفيديو عندما تكون الميزة معطلة.',
        );
        throw new VideoMediaConfigError(problems);
      }
      if (
        this.parsed.directUpload.kinds.length > 0 &&
        this.parsed.missingR2Vars.length > 0
      ) {
        problems.push(
          `تفعيل الرفع المباشر يتطلب متغيرات R2 كاملة، الناقص: ${this.parsed.missingR2Vars.join(', ')}`,
        );
      }
      if (audioQueueOn) {
        const ffprobeProblem = await this.checkFfprobe(this.ffprobeBin);
        if (ffprobeProblem) problems.push(ffprobeProblem);
        const ffmpegProblems = await this.checkFfmpegCapabilities(
          this.ffmpegBin,
          { requireAudioDecoders: true },
        );
        problems.push(...ffmpegProblems);
      }
      if (imageQueueOn) {
        const sharpProblems = await this.checkSharpCapabilities();
        problems.push(...sharpProblems);
      }
      if (problems.length > 0) {
        throw new VideoMediaConfigError(problems);
      }
      return;
    }

    const activeProvider =
      options?.storageProviderOverride ?? this.videoStorageProvider;

    if (activeProvider === 'R2') {
      if (this.parsed.missingR2Vars.length > 0) {
        problems.push(
          `مزود التخزين المختار هو R2 لكن متغيرات R2 ناقصة: ${this.parsed.missingR2Vars.join(', ')}`,
        );
      }
    } else {
      const localPath = path.resolve(
        options?.localStoragePath ??
          this.envRef.MEDIA_STORAGE_PATH ??
          './storage',
      );
      try {
        await fs.promises.mkdir(path.join(localPath, 'tmp', 'video-staging'), {
          recursive: true,
        });
        await fs.promises.access(localPath, fs.constants.W_OK);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        problems.push(
          `مزود التخزين المحلي LOCAL غير قابل للكتابة في "${localPath}": ${msg}`,
        );
      }
    }

    const ffprobeProblem = await this.checkFfprobe(this.ffprobeBin);
    if (ffprobeProblem) problems.push(ffprobeProblem);

    // إعدادات ضبط FFmpeg: أي قيمة غير صالحة تُفشل إقلاع العامل (لا تشغيل بإعداد غير مقصود)
    parseFfmpegTuning(this.envRef, problems);

    const ffmpegProblems = await this.checkFfmpegCapabilities(
      this.ffmpegBin,
      audioQueueOn ? { requireAudioDecoders: true } : undefined,
    );
    problems.push(...ffmpegProblems);

    if (imageQueueOn) {
      const sharpProblems = await this.checkSharpCapabilities();
      problems.push(...sharpProblems);
    }

    if (problems.length > 0) {
      throw new VideoMediaConfigError(problems);
    }
  }

  /**
   * يتحقق من إمكانية تشغيل ffprobe (`ffprobe -version`) دون shell.
   * يعيد رسالة المشكلة أو null عند النجاح. (protected لتسهيل الاختبار)
   */
  protected checkFfprobe(bin: string): Promise<string | null> {
    return new Promise((resolve) => {
      execFile(
        bin,
        ['-version'],
        { timeout: FFPROBE_CHECK_TIMEOUT_MS, shell: false },
        (error) => {
          if (error) {
            const code = (error as NodeJS.ErrnoException).code;
            resolve(
              `تعذّر تشغيل ffprobe ("${bin} -version"${code ? `, code=${code}` : ''}). ` +
                'ثبّت ffmpeg/ffprobe أو اضبط MEDIA_FFPROBE_BIN على المسار الصحيح.',
            );
            return;
          }
          resolve(null);
        },
      );
    });
  }

  /**
   * يتحقق من توفر المشفرات والمفككات والحاويات والفلاتر المطلوبة فعلياً في ffmpeg،
   * بالإضافة إلى اختبار ترميز دخاني مصغر (protected لتسهيل الاختبار).
   */
  protected async checkFfmpegCapabilities(
    bin: string,
    options?: { requireAudioDecoders?: boolean },
  ): Promise<string[]> {
    const problems: string[] = [];

    const runCmd = (args: string[]): Promise<{ ok: boolean; stdout: string }> =>
      new Promise((resolve) => {
        execFile(
          bin,
          args,
          {
            timeout: FFMPEG_CHECK_TIMEOUT_MS,
            shell: false,
            maxBuffer: 4 * 1024 * 1024,
          },
          (error, stdout) => {
            if (error) {
              resolve({ ok: false, stdout: '' });
              return;
            }
            resolve({ ok: true, stdout: stdout ?? '' });
          },
        );
      });

    const versionRes = await runCmd(['-version']);
    if (!versionRes.ok) {
      return [
        `تعذّر تشغيل ffmpeg ("${bin} -version"). ثبّت ffmpeg أو اضبط MEDIA_FFMPEG_BIN.`,
      ];
    }

    const [encodersRes, decodersRes, muxersRes, demuxersRes, filtersRes] =
      await Promise.all([
        runCmd(['-hide_banner', '-encoders']),
        runCmd(['-hide_banner', '-decoders']),
        runCmd(['-hide_banner', '-muxers']),
        runCmd(['-hide_banner', '-demuxers']),
        runCmd(['-hide_banner', '-filters']),
      ]);

    const requiredEncoders = ['libx264', 'libwebp', 'aac'];
    for (const enc of requiredEncoders) {
      const re = new RegExp(`\\b${enc}\\b`);
      if (!encodersRes.ok || !re.test(encodersRes.stdout)) {
        problems.push(`مشفر ffmpeg المطلوب "${enc}" غير متوفر في "${bin}".`);
      }
    }

    const requiredDecoders = options?.requireAudioDecoders
      ? ['h264', 'aac', ...AUDIO_EXTRA_DECODERS]
      : ['h264', 'aac'];
    for (const dec of requiredDecoders) {
      const re = new RegExp(`\\b${dec}\\b`);
      if (!decodersRes.ok || !re.test(decodersRes.stdout)) {
        problems.push(`مفكك ffmpeg المطلوب "${dec}" غير متوفر في "${bin}".`);
      }
    }

    const requiredMuxers = ['mp4', 'webp'];
    for (const mux of requiredMuxers) {
      const re = new RegExp(`\\b${mux}\\b`);
      if (!muxersRes.ok || !re.test(muxersRes.stdout)) {
        problems.push(
          `حاوية إخراج ffmpeg المطلوبة "${mux}" غير متوفرة في "${bin}".`,
        );
      }
    }

    if (!demuxersRes.ok || !/\bmov\b/.test(demuxersRes.stdout)) {
      problems.push(`قارئ حاويات mov/mp4 غير متوفر في "${bin}".`);
    }

    const requiredFilters = ['scale', 'format'];
    for (const flt of requiredFilters) {
      const re = new RegExp(`\\b${flt}\\b`);
      if (!filtersRes.ok || !re.test(filtersRes.stdout)) {
        problems.push(`فلتر ffmpeg المطلوب "${flt}" غير متوفر في "${bin}".`);
      }
    }

    if (problems.length > 0) return problems;

    // اختبار ترميز دخاني مصغر (1-frame synthetic smoke test) إذا كان lavfi متاحاً
    if (/\blavfi\b/.test(demuxersRes.stdout)) {
      const tmpDir = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), 'asas-ffmpeg-selftest-'),
      );
      const mp4Out = path.join(tmpDir, 'test.mp4');
      const webpOut = path.join(tmpDir, 'test.webp');
      try {
        const mp4Smoke = await runCmd([
          '-y',
          '-nostdin',
          '-hide_banner',
          '-loglevel',
          'error',
          '-f',
          'lavfi',
          '-i',
          'color=c=black:s=64x64:d=0.1:r=10',
          '-frames:v',
          '1',
          '-vf',
          'scale=64:64:flags=bicubic,format=yuv420p',
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-crf',
          '23',
          '-maxrate',
          '800k',
          '-bufsize',
          '1600k',
          '-profile:v',
          'high',
          '-level',
          '4.0',
          '-pix_fmt',
          'yuv420p',
          '-an',
          '-movflags',
          '+faststart',
          mp4Out,
        ]);
        if (!mp4Smoke.ok) {
          problems.push(
            'فشل اختبار الترميز الدخاني لـ libx264/mp4 (+faststart).',
          );
        }

        const webpSmoke = await runCmd([
          '-y',
          '-nostdin',
          '-hide_banner',
          '-loglevel',
          'error',
          '-f',
          'lavfi',
          '-i',
          'color=c=black:s=64x64:d=0.1',
          '-frames:v',
          '1',
          '-vf',
          'scale=64:64:flags=bicubic',
          '-c:v',
          'libwebp',
          '-lossless',
          '0',
          '-compression_level',
          '4',
          '-q:v',
          '75',
          webpOut,
        ]);
        if (!webpSmoke.ok) {
          problems.push('فشل اختبار الترميز الدخاني لـ libwebp.');
        }
      } finally {
        await fs.promises
          .rm(tmpDir, { recursive: true, force: true })
          .catch(() => undefined);
      }
    }

    return problems;
  }

  /**
   * M3-AB-1: يتحقق من جاهزية sharp ودعم WebP وTIFF وAVIF (heif.input) عند تفعيل طابور الصور.
   */
  protected checkSharpCapabilities(): Promise<string[]> {
    const problems: string[] = [];
    try {
      const fmt = sharp?.format;
      if (!fmt?.webp?.input?.file || !fmt?.webp?.output?.file) {
        problems.push('مكتبة sharp لا تدعم قراءة/كتابة WebP.');
      }
      if (!fmt?.tiff?.input?.file) {
        problems.push('مكتبة sharp لا تدعم فك TIFF.');
      }
      if (!fmt?.heif?.input?.file) {
        problems.push('مكتبة sharp لا تدعم فك AVIF/HEIF.');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      problems.push(`تعذّر تحميل مكتبة sharp عند إقلاع العامل: ${msg}`);
    }
    return Promise.resolve(problems);
  }
}
