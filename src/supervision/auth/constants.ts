// src/supervision/auth/constants.ts

export const SUPERVISION_AUTH_JWT = {
  issuer: 'asas-backend',
  audience: 'asas-supervision',
  accessTokenTtlSec: 15 * 60, // 15 minutes
  refreshTokenTtlDays: 14,
} as const;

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
  AUTH_VERSION_MISMATCH: 'AUTH_VERSION_MISMATCH',
  PASSWORD_CHANGE_REQUIRED: 'PASSWORD_CHANGE_REQUIRED',
  CSRF_ORIGIN_REJECTED: 'CSRF_ORIGIN_REJECTED',
  OLD_PASSWORD_WRONG: 'OLD_PASSWORD_WRONG',
  PASSWORD_TOO_WEAK: 'PASSWORD_TOO_WEAK',
  PASSWORD_SAME_AS_OLD: 'PASSWORD_SAME_AS_OLD',
  REFRESH_TOKEN_MISSING: 'REFRESH_TOKEN_MISSING',
} as const;
