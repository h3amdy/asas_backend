// src/common/security/password-policy.util.ts
//
// سياسة موحدة لتوليد كلمات المرور المؤقتة (8 أرقام عشوائية بـ CSPRNG)
// ومنع كلمات المرور الضعيفة عند التغيير، مع السماح بأرقام أو حروف بحرية.

import { randomInt } from 'node:crypto';

export const TEMP_NUMERIC_PASSWORD_LENGTH = 8;
export const DEFAULT_MIN_PASSWORD_LENGTH = 6;
export const ADMIN_MIN_PASSWORD_LENGTH = 8;

export type WeakPasswordReason =
  | 'TOO_SHORT'
  | 'COMMON_PASSWORD'
  | 'REPEATED_OR_LOW_ENTROPY'
  | 'SEQUENTIAL_PATTERN'
  | 'CONTAINS_PERSONAL_INFO';

export interface PasswordValidationContext {
  role?: string | null;
  userCode?: number | null;
  phone?: string | null;
  minLength?: number;
}

export type PasswordValidationResult =
  | { valid: true }
  | { valid: false; reason: WeakPasswordReason; minLength: number };

const COMMON_WEAK_PASSWORDS = new Set<string>([
  '000000',
  '111111',
  '222222',
  '333333',
  '444444',
  '555555',
  '666666',
  '777777',
  '888888',
  '999999',
  '00000000',
  '11111111',
  '123456',
  '1234567',
  '12345678',
  '123456789',
  '1234567890',
  '654321',
  '7654321',
  '87654321',
  '987654321',
  '012345',
  '0123456',
  '01234567',
  '012345678',
  '112233',
  '11223344',
  '121212',
  '12121212',
  '123123',
  '123321',
  '12341234',
  '12344321',
  '102030',
  '10203040',
  '202020',
  '20242024',
  '20252025',
  '20262026',
  '20272027',
  '1q2w3e4r',
  'password',
  'password1',
  'password123',
  'pass123',
  'pass1234',
  'qwerty',
  'qwerty123',
  'qwertyuiop',
  'asdfgh',
  'asdfghjkl',
  'zxcvbn',
  'zxcvbnm',
  'abc123',
  'abcdef',
  'abcdefg',
  'abcdefgh',
  'admin',
  'admin123',
  'admin1234',
  'school',
  'school123',
  'student',
  'student123',
  'teacher',
  'teacher123',
  'mafhooom',
  'mafhoom',
  'asas123',
  'asas1234',
]);

const SEQUENTIAL_TRACKS = [
  '01234567890123456789',
  '98765432109876543210',
  'abcdefghijklmnopqrstuvwxyz',
  'zyxwvutsrqponmlkjihgfedcba',
  'qwertyuiop',
  'poiuytrewq',
  'asdfghjkl',
  'lkjhgfdsa',
  'zxcvbnm',
  'mnbvcxz',
];

const ARABIC_DIGIT_REGEX = /[\u0660-\u0669\u06F0-\u06F9]/;

/**
 * تحويل الأرقام العربية-الهندية (٠-٩) والفارسية (۰-۹) إلى أرقام لاتينية (0-9).
 */
export function normalizeArabicDigits(raw: string): string {
  if (!raw || !ARABIC_DIGIT_REGEX.test(raw)) return raw;
  return raw.replace(/[\u0660-\u0669\u06F0-\u06F9]/g, (ch) => {
    const code = ch.charCodeAt(0);
    if (code >= 0x0660 && code <= 0x0669) {
      return String(code - 0x0660);
    }
    return String(code - 0x06f0);
  });
}

/**
 * تطبيع حقل كلمة المرور في الإدخال:
 * - إزالة المسافات الطرفية.
 * - تحويل الأرقام العربية/الفارسية إلى لاتينية.
 * - إذا كان النص كله أرقامًا مع مسافات/شرطات فقط (مثل `4829-1753` أو `4829 1753`)،
 *   تُزال الفواصل ليطابق الرقم المؤقت الصافي `48291753` دون التأثير على كلمات المرور الحرفية.
 */
export function normalizePasswordInput(raw: string): string {
  const trimmed = raw.trim();
  const normalizedDigits = normalizeArabicDigits(trimmed);
  // إزالة الفاصل فقط لصيغة العرض المؤقتة (4829 1753 / 4829-1753) أو مسافات بين أرقام
  // لتفادي التأثير على أي كلمة مرور قديمة تحتوي شرطة متعمدة.
  if (
    /^\d{4}[\s-]\d{4}$/.test(normalizedDigits) ||
    /^\d+(?:\s+\d+)+$/.test(normalizedDigits)
  ) {
    return normalizedDigits.replace(/[\s-]+/g, '');
  }
  return normalizedDigits;
}

/**
 * الحد الأدنى لطول كلمة المرور حسب الدور:
 * - ADMIN (مدير المدرسة): 8 خانات على الأقل.
 * - باقي الأدوار (TEACHER / SUPERVISOR / STUDENT / PARENT): 6 خانات على الأقل.
 */
export function getMinPasswordLengthForRole(role?: string | null): number {
  if (role && role.toUpperCase() === 'ADMIN') {
    return ADMIN_MIN_PASSWORD_LENGTH;
  }
  return DEFAULT_MIN_PASSWORD_LENGTH;
}

function isRepeatedOrLowEntropy(value: string): boolean {
  const lower = value.toLowerCase();
  // أقل من 3 خانات فريدة (مثل 111111، 112211، 12121212، aabbab)
  if (new Set(lower).size < 3) {
    return true;
  }

  // تكرار وحدة قصيرة من 1..3 خانات (مثل 123123، 12312312، abcabc)
  for (let unitLen = 1; unitLen <= 3; unitLen++) {
    if (lower.length >= unitLen * 2) {
      const unit = lower.slice(0, unitLen);
      const repeated = unit
        .repeat(Math.ceil(lower.length / unitLen))
        .slice(0, lower.length);
      if (repeated === lower) {
        return true;
      }
    }
  }

  // تكرار أزواج متتالية مثل 112233 أو 998877 أو aabbcc
  if (lower.length % 2 === 0 && lower.length >= 6) {
    let allPairsSame = true;
    let compressed = '';
    for (let i = 0; i < lower.length; i += 2) {
      if (lower[i] !== lower[i + 1]) {
        allPairsSame = false;
        break;
      }
      compressed += lower[i];
    }
    if (allPairsSame && isSequentialPattern(compressed)) {
      return true;
    }
  }

  return false;
}

function isSequentialPattern(value: string): boolean {
  const lower = value.toLowerCase();
  if (lower.length < 3) return false;

  // فحص مباشر ضد المسارات المتسلسلة وصفوف لوحة المفاتيح
  if (SEQUENTIAL_TRACKS.some((track) => track.includes(lower))) {
    return true;
  }

  // فحص فرق ثابت (+1 أو -1) بين كل خانتين متجاورتين
  let isAsc = true;
  let isDesc = true;
  for (let i = 1; i < lower.length; i++) {
    const diff = lower.charCodeAt(i) - lower.charCodeAt(i - 1);
    if (diff !== 1) isAsc = false;
    if (diff !== -1) isDesc = false;
  }
  return isAsc || isDesc;
}

function containsPersonalInfo(
  value: string,
  context?: PasswordValidationContext,
): boolean {
  if (!context) return false;
  const normalized = normalizeArabicDigits(value).toLowerCase();
  const digitsOnly = normalized.replace(/\D/g, '');

  if (context.userCode !== undefined && context.userCode !== null) {
    const codeStr = String(context.userCode).trim();
    if (codeStr.length >= 4 && normalized.includes(codeStr)) {
      return true;
    }
  }

  if (context.phone) {
    const phoneDigits = normalizeArabicDigits(context.phone).replace(/\D/g, '');
    if (phoneDigits.length >= 6 && digitsOnly.length >= 6) {
      const phoneLast6 = phoneDigits.slice(-6);
      if (
        digitsOnly === phoneDigits ||
        phoneDigits.includes(digitsOnly) ||
        digitsOnly.includes(phoneDigits) ||
        digitsOnly.includes(phoneLast6)
      ) {
        return true;
      }
    }
  }

  return false;
}

/**
 * التحقق من قوة كلمة المرور الجديدة عند التغيير:
 * - يسمح بأرقام فقط أو حروف فقط أو خليط دون اشتراط أحرف خاصة.
 * - يمنع كلمات المرور الضعيفة (قصيرة، شائعة، متكررة، متسلسلة، أو مشتقة من الرقم المدرسي/الهاتف).
 */
export function validatePasswordStrength(
  rawPassword: string,
  context?: PasswordValidationContext,
): PasswordValidationResult {
  const minLength =
    context?.minLength ?? getMinPasswordLengthForRole(context?.role);
  const password = normalizePasswordInput(rawPassword ?? '');

  if (password.length < minLength) {
    return { valid: false, reason: 'TOO_SHORT', minLength };
  }

  if (COMMON_WEAK_PASSWORDS.has(password.toLowerCase())) {
    return { valid: false, reason: 'COMMON_PASSWORD', minLength };
  }

  if (containsPersonalInfo(password, context)) {
    return { valid: false, reason: 'CONTAINS_PERSONAL_INFO', minLength };
  }

  if (isRepeatedOrLowEntropy(password)) {
    return { valid: false, reason: 'REPEATED_OR_LOW_ENTROPY', minLength };
  }

  if (isSequentialPattern(password)) {
    return { valid: false, reason: 'SEQUENTIAL_PATTERN', minLength };
  }

  return { valid: true };
}

/**
 * توليد كلمة مرور مؤقتة رقمية عشوائية باستخدام CSPRNG (`node:crypto.randomInt`):
 * - 8 أرقام بدون صفر بادئ [10000000..99999999].
 * - مضمونة ضد الأنماط الضعيفة (لا تكرار ولا تسلسل).
 */
export function generateNumericTempPassword(
  length = TEMP_NUMERIC_PASSWORD_LENGTH,
): string {
  const safeLength = Math.max(6, Math.min(12, Math.trunc(length)));
  const min = 10 ** (safeLength - 1);
  const max = 10 ** safeLength;

  for (let attempt = 0; attempt < 50; attempt++) {
    const candidate = String(randomInt(min, max));
    if (validatePasswordStrength(candidate, { minLength: safeLength }).valid) {
      return candidate;
    }
  }

  return String(randomInt(min, max));
}
