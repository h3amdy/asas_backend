// src/shared/media/worker/smart-video-decision.ts
// ═══════════════════════════════════════════════════════════════
// 🧠 M3-2 — محرك القرار الذكي لمعالجة الفيديو (USE_AS_IS / REMUX / TRANSCODE)
// مرجع: docs/Media/M3-DIRECT-VIDEO-UPLOAD-DESIGN.md (v1.3 §8, Decision #3, C)
//       docs/features/video/13-VIDEO-SMART-MEDIA-PROCESSING.md
// ═══════════════════════════════════════════════════════════════
// قواعد حاسمة:
//   - USE_AS_IS و REMUX مشروطان بـ rotation === 0 حصراً (أي دوران يدخل TRANSCODE).
//   - الفيديوهات الصغيرة (shortSide <= 400) تكتفي بسلم [360] منعاً للتضخيم.
//   - USE_AS_IS يتطلب CopyObject متبوعاً بـ verifyStoredObjectSha256 (لا يُعتمد ETag).
// ═══════════════════════════════════════════════════════════════

import { QualityVariantSpec, VideoInfo } from '../ffprobe.service';

export type SmartVideoRoute = 'USE_AS_IS' | 'REMUX' | 'TRANSCODE';

export interface SmartVideoPlan {
  route: SmartVideoRoute;
  tierRoutes: Record<string, SmartVideoRoute>;
  isOriginalPlayable: boolean;
  reason: string;
  ladder: number[];
  specs: QualityVariantSpec[];
}

export interface SmartVideoDecisionOptions {
  fastpathEnabled?: boolean;
  contentType?: string | null;
  ext?: string | null;
}

const ALLOWED_WEB_H264_PROFILES = new Set([
  'baseline',
  'constrained baseline',
  'main',
  'high',
]);

/** سقف معدل البت لكل جودة (+ هامش 15% لتجنب إعادة الترميز غير المفيدة) */
const TIER_MAX_BITRATE_BPS: Readonly<Record<360 | 480 | 720, number>> = {
  360: 1_050_000,
  480: 1_750_000,
  720: 3_000_000,
};

function isMp4FormatName(formatName: string | null | undefined): boolean {
  if (!formatName) return false;
  return formatName
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .includes('mp4');
}

function isQuickTimeSource(
  options?: Pick<SmartVideoDecisionOptions, 'contentType' | 'ext'>,
): boolean {
  const ct = (options?.contentType ?? '').trim().toLowerCase().split(';')[0];
  if (ct === 'video/quicktime') return true;
  const normalizedExt = (options?.ext ?? '')
    .trim()
    .toLowerCase()
    .replace(/^\./, '');
  return normalizedExt === 'mov';
}

/**
 * M3-C (§3.3.أ + 13-VIDEO): يحدد ما إذا كان ملف الفيديو الأصلي متوافقاً مباشرة عبر
 * Android + iOS + Web (H.264 + AAC/صامت + yuv420p + profile/level آمن + faststart + rotation=0 + حاوية mp4 غير mov).
 */
export function isVideoOriginalPlayable(
  info: VideoInfo,
  options?: Pick<SmartVideoDecisionOptions, 'contentType' | 'ext'>,
): boolean {
  if (info.rotation !== 0) return false;
  if (info.videoCodec.toLowerCase() !== 'h264') return false;
  if (!info.isSilent && (info.audioCodec ?? '').toLowerCase() !== 'aac') {
    return false;
  }
  if ((info.pixFmt ?? '').toLowerCase() !== 'yuv420p') return false;
  const profileStr = (info.profile ?? '').toLowerCase();
  if (profileStr && !ALLOWED_WEB_H264_PROFILES.has(profileStr)) return false;
  if (info.level != null && info.level > 41) return false;
  if (info.hasFaststart !== true) return false;
  return isMp4FormatName(info.formatName) && !isQuickTimeSource(options);
}

function toEven(n: number): number {
  return Math.max(2, 2 * Math.round(n / 2));
}

export function computeSmartLadder(shortSide: number): Array<360 | 480 | 720> {
  if (shortSide <= 400) return [360];
  if (shortSide <= 540) return [360, 480];
  return [360, 480, 720];
}

function buildSmartSpecs(
  info: Pick<VideoInfo, 'width' | 'height'>,
  ladder: Array<360 | 480 | 720>,
): QualityVariantSpec[] {
  const isPortrait = info.height > info.width;
  const longSrc = Math.max(info.width, info.height);
  const shortSrc = Math.min(info.width, info.height);

  const specs: QualityVariantSpec[] = [];
  const seenDims = new Set<string>();
  const boxes: Record<
    360 | 480 | 720,
    { shortSide: 360 | 480 | 720; longSide: number }
  > = {
    360: { shortSide: 360, longSide: 640 },
    480: { shortSide: 480, longSide: 854 },
    720: { shortSide: 720, longSide: 1280 },
  };

  for (const tierNum of ladder) {
    const tier = boxes[tierNum];
    const scale = Math.min(
      1,
      tier.longSide / longSrc,
      tier.shortSide / shortSrc,
    );
    const targetLong = toEven(longSrc * scale);
    const targetShort = toEven(shortSrc * scale);
    const targetWidth = isPortrait ? targetShort : targetLong;
    const targetHeight = isPortrait ? targetLong : targetShort;
    const dimKey = `${targetWidth}x${targetHeight}`;
    if (seenDims.has(dimKey)) continue;
    seenDims.add(dimKey);

    specs.push({
      quality: `${tier.shortSide}p`,
      tierHeight: tier.shortSide,
      targetWidth,
      targetHeight,
    });
  }
  return specs;
}

export function decideSmartVideoPlan(
  info: VideoInfo,
  sourceSizeBytes: number,
  options?: SmartVideoDecisionOptions,
): SmartVideoPlan {
  const shortSide = Math.min(info.width, info.height);
  const ladder = computeSmartLadder(shortSide);
  const specs = buildSmartSpecs(info, ladder);
  const originalPlayable = isVideoOriginalPlayable(info, options);
  const allTranscodeRoutes: Record<string, SmartVideoRoute> =
    Object.fromEntries(
      specs.map((s) => [s.quality, 'TRANSCODE' as SmartVideoRoute]),
    );

  if (options?.fastpathEnabled === false) {
    return {
      route: 'TRANSCODE',
      tierRoutes: allTranscodeRoutes,
      isOriginalPlayable: originalPlayable,
      reason: 'FASTPATH_DISABLED_BY_CONFIG',
      ladder,
      specs,
    };
  }

  // 1. بوابة الدوران الصارمة (Decision #3): أي دوران !== 0 يُلغى فيه المسار السريع
  if (info.rotation !== 0) {
    return {
      route: 'TRANSCODE',
      tierRoutes: allTranscodeRoutes,
      isOriginalPlayable: false,
      reason: `ROTATION_NON_ZERO (${info.rotation}deg)`,
      ladder,
      specs,
    };
  }

  // 2. شروط التوافق المباشر للحاوية والترميز والـ pix_fmt ومعدل البت
  const codecOk = info.videoCodec.toLowerCase() === 'h264';
  const audioOk =
    info.isSilent || (info.audioCodec ?? '').toLowerCase() === 'aac';
  const pixFmtOk = (info.pixFmt ?? '').toLowerCase() === 'yuv420p';
  const profileStr = (info.profile ?? '').toLowerCase();
  const profileOk = !profileStr || ALLOWED_WEB_H264_PROFILES.has(profileStr);
  const levelOk = info.level == null || info.level <= 41;
  const containerOk =
    isMp4FormatName(info.formatName) || isQuickTimeSource(options);

  if (
    !codecOk ||
    !audioOk ||
    !pixFmtOk ||
    !profileOk ||
    !levelOk ||
    !containerOk
  ) {
    return {
      route: 'TRANSCODE',
      tierRoutes: allTranscodeRoutes,
      isOriginalPlayable: false,
      reason: `CODEC_OR_PIXEL_FORMAT_INCOMPATIBLE (codec=${info.videoCodec}, audio=${info.audioCodec}, pixFmt=${info.pixFmt}, profile=${info.profile}, level=${info.level}, format=${info.formatName})`,
      ladder,
      specs,
    };
  }

  // 3. لا يُطبَّق Per-Tier Fast-Path لمن يتجاوز 780p (13-VIDEO §5.2 > 780 ← TRANSCODE للكل مع الحفاظ على isOriginalPlayable)
  if (shortSide > 780) {
    return {
      route: 'TRANSCODE',
      tierRoutes: allTranscodeRoutes,
      isOriginalPlayable: originalPlayable,
      reason: `SOURCE_ABOVE_780P_TRANSCODE_ALL (shortSide=${shortSide})`,
      ladder,
      specs,
    };
  }

  // 4. Per-Tier Fast-Path (§5.2): ≤400 [360] | 401–540 [360:TRANSCODE, 480:Fast-Path] | 541–780 [360/480:TRANSCODE, 720:Fast-Path]
  const topSpec = specs[specs.length - 1];
  const topTier = topSpec.tierHeight;
  const effectiveBitrate =
    info.bitRate && info.bitRate > 0
      ? info.bitRate
      : info.durationSec > 0
        ? Math.round((sourceSizeBytes * 8) / info.durationSec)
        : 0;
  const maxAllowedBitrate = TIER_MAX_BITRATE_BPS[topTier];

  if (effectiveBitrate <= 0 || effectiveBitrate > maxAllowedBitrate) {
    return {
      route: 'TRANSCODE',
      tierRoutes: allTranscodeRoutes,
      isOriginalPlayable: originalPlayable,
      reason: `BITRATE_EXCEEDS_TIER_CAP (${effectiveBitrate} > ${maxAllowedBitrate})`,
      ladder,
      specs,
    };
  }

  const topRoute: SmartVideoRoute = originalPlayable ? 'USE_AS_IS' : 'REMUX';
  const tierRoutes: Record<string, SmartVideoRoute> = {};
  for (let i = 0; i < specs.length; i++) {
    tierRoutes[specs[i].quality] =
      i === specs.length - 1 ? topRoute : 'TRANSCODE';
  }

  const route: SmartVideoRoute = specs.length === 1 ? topRoute : 'TRANSCODE';
  const singleReason =
    topRoute === 'USE_AS_IS'
      ? 'COMPLIANT_H264_YUV420P_FASTSTART_ROTATION_0'
      : isQuickTimeSource(options)
        ? 'COMPLIANT_H264_MOV_CONTAINER_REMUX'
        : 'COMPLIANT_H264_MISSING_FASTSTART_ROTATION_0';
  const reason =
    specs.length === 1
      ? singleReason
      : `PER_TIER_FASTPATH_${topRoute} (top=${topSpec.quality}, ladder=${ladder.join(',')})`;

  return {
    route,
    tierRoutes,
    isOriginalPlayable: originalPlayable,
    reason,
    ladder,
    specs,
  };
}
