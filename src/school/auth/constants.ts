// src/school/auth/constants.ts

/**
 * أخطاء المصادقة الخاصة بالمدارس
 */
export const SCHOOL_AUTH_ERRORS = {
  SCHOOL_NOT_FOUND: 'SCHOOL_NOT_FOUND',
  SCHOOL_INACTIVE: 'SCHOOL_INACTIVE',
  SCHOOL_CODE_MISMATCH: 'SCHOOL_CODE_MISMATCH',
  SCHOOL_SCOPE_MISMATCH: 'SCHOOL_SCOPE_MISMATCH',

  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  USER_NOT_FOUND: 'USER_NOT_FOUND',
  USER_INACTIVE: 'USER_INACTIVE',
  USER_NOT_IN_SCHOOL: 'USER_NOT_IN_SCHOOL',
  USER_TYPE_NOT_ALLOWED: 'USER_TYPE_NOT_ALLOWED',

  DEVICE_FINGERPRINT_REQUIRED: 'DEVICE_FINGERPRINT_REQUIRED',
  DEVICE_NOT_FOUND: 'DEVICE_NOT_FOUND',
  DEVICE_INACTIVE: 'DEVICE_INACTIVE',
  DEVICE_MISMATCH: 'DEVICE_MISMATCH',
  RESERVED_DEVICE_FINGERPRINT: 'RESERVED_DEVICE_FINGERPRINT',

  WEB_ROLE_NOT_ENABLED: 'WEB_ROLE_NOT_ENABLED',
  CSRF_ORIGIN_REJECTED: 'CSRF_ORIGIN_REJECTED',

  WEB_SLUG_TAKEN: 'WEB_SLUG_TAKEN',
  INVALID_WEB_SLUG: 'INVALID_WEB_SLUG',
  RESERVED_WEB_SLUG: 'RESERVED_WEB_SLUG',

  SESSION_NOT_FOUND: 'SESSION_NOT_FOUND',
  SESSION_EXPIRED: 'SESSION_EXPIRED',
  SESSION_REVOKED: 'SESSION_REVOKED',
  INVALID_SESSION: 'INVALID_SESSION',
  NOT_YOUR_SESSION: 'NOT_YOUR_SESSION',

  REFRESH_TOKEN_INVALID: 'REFRESH_TOKEN_INVALID',
  REFRESH_TOKEN_EXPIRED: 'REFRESH_TOKEN_EXPIRED',
  REFRESH_TOKEN_REVOKED: 'REFRESH_TOKEN_REVOKED',

  OLD_PASSWORD_WRONG: 'OLD_PASSWORD_WRONG',
  NEW_PASSWORD_SAME_AS_OLD: 'NEW_PASSWORD_SAME_AS_OLD',
  WEAK_PASSWORD: 'WEAK_PASSWORD',
  PASSWORD_CHANGE_REQUIRED: 'PASSWORD_CHANGE_REQUIRED',

  RATE_LIMITED: 'RATE_LIMITED',
  UNKNOWN_ERROR: 'UNKNOWN_ERROR',
};

/**
 * إعدادات JWT للمدارس
 */
export const SCHOOL_AUTH_JWT = {
  accessTokenTtlSec: 60 * 60 * 24 * 7,    // 7d
  refreshTokenTtlSec: 60 * 60 * 24 * 90,  // 90d
  issuer: 'asas-backend',
  audience: 'asas-school-app',
};

/**
 * رؤوس HTTP المطلوبة
 */
export const SCHOOL_AUTH_HEADERS = {
  schoolUuid: 'x-school-uuid',
};

/**
 * إعدادات مصادقة منصة المدارس على الويب (SRS-WEB-001 v1.2)
 */
export const SCHOOL_WEB_AUTH = {
  canonicalDeviceFingerprint: 'web:portal',
  reservedFingerprintPattern: /^web:/i,
  defaultAccessTokenTtlSec: 60 * 15, // 15m
  defaultRefreshTokenTtlSec: 60 * 60 * 24 * 30, // 30d
  defaultMaxConcurrentSessions: 2,
  defaultAllowedRoles: ['STUDENT', 'PARENT'] as const,
  cookies: {
    refreshName: 'sch_rt',
    refreshPath: '/api/v1/school/auth/web',
    csrfSecureName: '__Host-sch_csrf',
    csrfDevName: 'sch_csrf',
    csrfPath: '/',
    csrfHeader: 'x-csrf-token',
  },
};

export function getSchoolWebAccessTokenTtlSec(): number {
  const n = Number(process.env.SCHOOL_WEB_ACCESS_TTL_SEC);
  return Number.isInteger(n) && n >= 60 ? n : SCHOOL_WEB_AUTH.defaultAccessTokenTtlSec;
}

export function getSchoolWebRefreshTokenTtlSec(): number {
  const n = Number(process.env.SCHOOL_WEB_REFRESH_TTL_SEC);
  return Number.isInteger(n) && n >= 300 ? n : SCHOOL_WEB_AUTH.defaultRefreshTokenTtlSec;
}

export function getSchoolWebMaxConcurrentSessions(): number {
  const n = Number(process.env.SCHOOL_WEB_MAX_CONCURRENT_SESSIONS);
  return Number.isInteger(n) && n >= 1 && n <= 10
    ? n
    : SCHOOL_WEB_AUTH.defaultMaxConcurrentSessions;
}

export function getSchoolWebAllowedRoles(): string[] {
  const raw = (process.env.SCHOOL_WEB_ALLOWED_ROLES || '').trim();
  if (!raw) return [...SCHOOL_WEB_AUTH.defaultAllowedRoles];
  const parsed = raw
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter((s) => ['ADMIN', 'TEACHER', 'STUDENT', 'PARENT'].includes(s));
  return parsed.length > 0 ? parsed : [...SCHOOL_WEB_AUTH.defaultAllowedRoles];
}
