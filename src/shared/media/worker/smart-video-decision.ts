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
  reason: string;
  ladder: number[];
  specs: QualityVariantSpec[];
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
): SmartVideoPlan {
  const shortSide = Math.min(info.width, info.height);
  const ladder = computeSmartLadder(shortSide);
  const specs = buildSmartSpecs(info, ladder);

  // 1. بوابة الدوران الصارمة (Decision #3): أي دوران !== 0 يُلغى فيه المسار السريع
  if (info.rotation !== 0) {
    return {
      route: 'TRANSCODE',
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

  if (!codecOk || !audioOk || !pixFmtOk || !profileOk || !levelOk) {
    return {
      route: 'TRANSCODE',
      reason: `CODEC_OR_PIXEL_FORMAT_INCOMPATIBLE (codec=${info.videoCodec}, audio=${info.audioCodec}, pixFmt=${info.pixFmt}, profile=${info.profile}, level=${info.level})`,
      ladder,
      specs,
    };
  }

  // 3. لا يُطبَّق USE_AS_IS أو REMUX إلا عندما يغطي الأصل درجة مفردة من السلم (أو ضمن تسامح 10% للحد)
  const topTier = ladder[ladder.length - 1];
  const singleTierOnly = specs.length === 1;
  const effectiveBitrate =
    info.bitRate && info.bitRate > 0
      ? info.bitRate
      : info.durationSec > 0
        ? Math.round((sourceSizeBytes * 8) / info.durationSec)
        : 0;
  const maxAllowedBitrate = TIER_MAX_BITRATE_BPS[topTier];

  if (!singleTierOnly) {
    return {
      route: 'TRANSCODE',
      reason: `MULTI_TIER_LADDER_REQUIRED (${ladder.join(',')})`,
      ladder,
      specs,
    };
  }

  if (effectiveBitrate <= 0 || effectiveBitrate > maxAllowedBitrate) {
    return {
      route: 'TRANSCODE',
      reason: `BITRATE_EXCEEDS_TIER_CAP (${effectiveBitrate} > ${maxAllowedBitrate})`,
      ladder,
      specs,
    };
  }

  if (info.hasFaststart === true) {
    return {
      route: 'USE_AS_IS',
      reason: 'COMPLIANT_H264_YUV420P_FASTSTART_ROTATION_0',
      ladder,
      specs,
    };
  }

  return {
    route: 'REMUX',
    reason: 'COMPLIANT_H264_MISSING_FASTSTART_ROTATION_0',
    ladder,
    specs,
  };
}
