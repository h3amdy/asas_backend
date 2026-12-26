/**
 * النطاق التاريخي المثبت لأرقام البناء الناتجة عن `flutter build apk --split-per-abi`:
 * - `armeabi-v7a`: `1000 + versionCode` (`1001..1999`)
 * - `arm64-v8a`:   `2000 + versionCode` (`2001..2999`، مثل `2013`, `2015`, `2016`)
 *
 * بدءاً من السُلّم الموحّد (`10017+`) تُبنى جميع القنوات بدون `--split-per-abi`
 * فتصبح المقارنة عددية خالصة بدون أي تطبيع.
 */
export const LEGACY_SPLIT_ABI_MIN_BUILD = 1001;
export const LEGACY_SPLIT_ABI_MAX_BUILD = 2999;
export const LEGACY_THRESHOLD_CEILING = 1000;

/**
 * يطبّع أرقام البناء التاريخية الناتجة عن `--split-per-abi` (`1001..2999`)
 * إلى رقم البناء الأساسي (`build % 1000`) فقط عند المقارنة مع حدّ من المسار القديم (`threshold < 1000`).
 *
 * - لا يُعدّل أي رقم خارج النطاق التاريخي (`<= 1000` أو `>= 3000`، بما في ذلك `10017+`).
 * - لا يُعدّل مضاعفات 1000 الصافية (`1000`, `2000`).
 * - عند المقارنة مع حدّ من السُلّم الموحّد (`threshold >= 1000` مثل `10017`) يُعيد الرقم كما هو.
 */
export function normalizeLegacySplitBuildForThreshold(
  build: number,
  threshold: number,
): number {
  if (
    threshold < LEGACY_THRESHOLD_CEILING &&
    build >= LEGACY_SPLIT_ABI_MIN_BUILD &&
    build <= LEGACY_SPLIT_ABI_MAX_BUILD
  ) {
    const baseBuild = build % 1000;
    if (baseBuild > 0) {
      return baseBuild;
    }
  }
  return build;
}

/**
 * يُرجع أرقام البناء المرشحة لمطابقة صف `Release.versionCode`:
 * - يبدأ دائماً بالمطابقة التامة (`build`) لأنها الأعلى أولوية.
 * - إذا كان الرقم ضمن النطاق التاريخي لـ `--split-per-abi` (`1001..2999`)
 *   وليس مضاعفاً صافياً للألف، يُضيف رقم البناء الأساسي (`build % 1000`).
 */
export function getCandidateReleaseVersionCodes(build: number): number[] {
  const candidates = [build];
  if (
    build >= LEGACY_SPLIT_ABI_MIN_BUILD &&
    build <= LEGACY_SPLIT_ABI_MAX_BUILD
  ) {
    const baseBuild = build % 1000;
    if (baseBuild > 0) {
      candidates.push(baseBuild);
    }
  }
  return candidates;
}

/**
 * يطابق رقم البناء الفعلي للجهاز مع معرّف الإصدار (`Release.id`)
 * مع إعطاء الأولوية للمطابقة التامة ثم رقم البناء الأساسي التاريخي.
 */
export function resolveReleaseIdForBuild(
  build: number,
  versionCodeToReleaseId: ReadonlyMap<number, number>,
): number | null {
  for (const candidate of getCandidateReleaseVersionCodes(build)) {
    const releaseId = versionCodeToReleaseId.get(candidate);
    if (releaseId !== undefined) {
      return releaseId;
    }
  }
  return null;
}

/**
 * يحسب عدد الأجهزة الفعلي لكل إصدار من نتائج التجميع حسب `currentBuild`،
 * بغض النظر عن حالة الإصدار (`DRAFT`/`TESTING`/`PUBLISHED`/`DEPRECATED`/`REVOKED`).
 */
export function countDevicesByReleaseId(
  releases: ReadonlyArray<{ id: number; versionCode: number }>,
  buildCounts: ReadonlyArray<{ currentBuild: number; _count: { id: number } }>,
): Map<number, number> {
  const versionCodeToReleaseId = new Map<number, number>(
    releases.map((r) => [r.versionCode, r.id]),
  );
  const counts = new Map<number, number>();

  for (const entry of buildCounts) {
    const releaseId = resolveReleaseIdForBuild(
      entry.currentBuild,
      versionCodeToReleaseId,
    );
    if (releaseId !== null) {
      counts.set(releaseId, (counts.get(releaseId) ?? 0) + entry._count.id);
    }
  }

  return counts;
}
