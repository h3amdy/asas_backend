// src/supervision/reporting/helpers/arabic-search.helper.ts

const ARABIC_DIACRITICS_AND_TATWEEL_RE = /[\u064B-\u065F\u0670\u0640]/g;
const COLLAPSE_SPACES_RE = /\s+/g;

/**
 * تطبيع عربي مطابق 100% لدالة SQL `public.normalize_arabic_search`:
 * إزالة التشكيل والتطويل، توحيد الهمزات (أ/إ/آ/ٱ → ا)، (ة → ه)، (ى → ي)،
 * ضغط المسافات، قص الأطراف، وتحويل اللاتيني إلى حروف صغيرة.
 */
export function normalizeArabicSearch(input: string): string {
  return input
    .replace(ARABIC_DIACRITICS_AND_TATWEEL_RE, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(COLLAPSE_SPACES_RE, ' ')
    .trim()
    .toLowerCase();
}

/**
 * تهريب محارف LIKE الخاصة (`\` و`%` و`_`) لمنع حقن الأنماط البدل في SQL `LIKE ... ESCAPE '\'`.
 */
export function escapeLikePattern(input: string): string {
  return input.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * بناء نمط بحث عربي مطبّع جاهز لـ `public.normalize_arabic_search(col) LIKE pattern ESCAPE '\'`.
 * يعيد `null` إذا أصبح النص فارغاً بعد التطبيع والقص.
 */
export function buildNormalizedContainsPattern(rawSearch: string): string | null {
  const normalized = normalizeArabicSearch(rawSearch);
  if (!normalized) return null;
  return `%${escapeLikePattern(normalized)}%`;
}
