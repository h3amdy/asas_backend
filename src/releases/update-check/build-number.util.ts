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
