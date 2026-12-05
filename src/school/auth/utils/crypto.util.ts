// src/school/auth/utils/crypto.util.ts
import { createHash, randomBytes, timingSafeEqual } from 'crypto';

/**
 * إنشاء توكن عشوائي
 */
export function randomToken(bytes = 48): string {
  return randomBytes(bytes).toString('base64url');
}

/**
 * حساب SHA256
 */
export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * MULTI-ACCOUNT-ARCH-001 (BE-REV-002):
 * مقارنة ثابتة الزمن لـ Hash بتمثيل Buffer ثابت مع فحص تساوي الطول قبل timingSafeEqual
 * لمنع رمي استثناء RangeError عند اختلاف الطول.
 */
export function safeTimingEqualHex(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length === 0 || b.length === 0) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}
