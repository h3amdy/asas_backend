// src/supervision/auth/constants.ts

export const SUPERVISION_AUTH_JWT = {
  issuer: 'asas-backend',
  audience: 'asas-supervision',
  accessTokenTtlSec: 15 * 60, // 15 minutes
  refreshTokenTtlDays: 14,
  absoluteSessionTtlDays: 30,
  refreshReuseGraceWindowMs: 10_000,
} as const;

export function getAbsoluteSessionTtlMs(): number {
  const raw = process.env.SUPERVISION_SESSION_ABSOLUTE_TTL_DAYS;
  const parsed = raw !== undefined && raw.trim() !== '' ? Number(raw) : NaN;
  const days =
    Number.isFinite(parsed) && parsed > 0
      ? parsed
      : SUPERVISION_AUTH_JWT.absoluteSessionTtlDays;
  return days * 24 * 60 * 60 * 1000;
}

export function getRefreshReuseGraceWindowMs(): number {
  const raw = process.env.SUPERVISION_REFRESH_REUSE_GRACE_MS;
  const parsed = raw !== undefined && raw.trim() !== '' ? Number(raw) : NaN;
  if (Number.isFinite(parsed) && parsed >= 0) {
    return Math.trunc(parsed);
  }
  return SUPERVISION_AUTH_JWT.refreshReuseGraceWindowMs;
}

export function resolveSessionAbsoluteExpiresAt(session: {
  createdAt: Date;
  absoluteExpiresAt?: Date | null;
}): Date {
  return (
    session.absoluteExpiresAt ??
    new Date(session.createdAt.getTime() + getAbsoluteSessionTtlMs())
  );
}

export const SUPERVISION_COOKIES = {
  refreshName: 'sup_rt',
  refreshPath: '/api/v1/supervision/auth',
  csrfName: 'sup_csrf',
  csrfPath: '/',
  csrfHeader: 'x-csrf-token',
} as const;

export const SUPERVISION_AUTH_ERRORS = {
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  ACCOUNT_DISABLED: 'ACCOUNT_DISABLED',
  SCHOOL_EXCLUDED_OR_INACTIVE: 'SCHOOL_EXCLUDED_OR_INACTIVE',
  SESSION_REVOKED: 'SESSION_REVOKED',
  SESSION_EXPIRED: 'SESSION_EXPIRED',
  REFRESH_TOKEN_REUSE_DETECTED: 'REFRESH_TOKEN_REUSE_DETECTED',
  AUTH_VERSION_MISMATCH: 'AUTH_VERSION_MISMATCH',
  PASSWORD_CHANGE_REQUIRED: 'PASSWORD_CHANGE_REQUIRED',
  CSRF_ORIGIN_REJECTED: 'CSRF_ORIGIN_REJECTED',
  OLD_PASSWORD_WRONG: 'OLD_PASSWORD_WRONG',
  PASSWORD_TOO_WEAK: 'PASSWORD_TOO_WEAK',
  PASSWORD_SAME_AS_OLD: 'PASSWORD_SAME_AS_OLD',
  REFRESH_TOKEN_MISSING: 'REFRESH_TOKEN_MISSING',
} as const;
