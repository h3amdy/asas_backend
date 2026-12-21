// src/supervision/auth/utils/cookie-csrf.util.ts
import { ForbiddenException } from '@nestjs/common';
import type { Request, Response } from 'express';
import { safeTimingEqualHex } from '../../../school/auth/utils/crypto.util';
import { SUPERVISION_AUTH_ERRORS, SUPERVISION_COOKIES } from '../constants';

const DEFAULT_ALLOWED_ORIGINS = [
  'https://reports.mafhooom.com',
  'https://admin.mafhooom.com',
  'https://mafhooom.com',
  'http://localhost:3000',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:5174',
  'http://127.0.0.1:5174',
];

export function getSupervisionAllowedOrigins(): string[] {
  const raw =
    process.env.SUPERVISION_ALLOWED_ORIGINS ||
    process.env.CORS_ALLOWED_ORIGINS ||
    '';
  const parsed = raw
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  return parsed.length > 0 ? parsed : DEFAULT_ALLOWED_ORIGINS;
}

export function parseCookieHeader(
  cookieHeader: string | undefined,
): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') {
    return result;
  }
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  }
  return result;
}

export function isSecureCookieEnv(req?: Request): boolean {
  if (process.env.SUPERVISION_COOKIE_SECURE === 'false') {
    return false;
  }
  if (process.env.SUPERVISION_COOKIE_SECURE === 'true') {
    return true;
  }
  const appEnv = (process.env.APP_ENV || process.env.NODE_ENV || '').toLowerCase();
  if (appEnv === 'production' || appEnv === 'staging') {
    return true;
  }
  const proto = req?.headers?.['x-forwarded-proto'];
  if (typeof proto === 'string' && proto.split(',')[0].trim() === 'https') {
    return true;
  }
  return Boolean(req?.secure);
}

/**
 * C-04 (أ): إصدار Cookies بصيغة host-only (بلا سمة Domain نهائياً).
 */
export function setSupervisionAuthCookies(
  res: Response,
  refreshToken: string,
  csrfToken: string,
  expiresAt: Date,
  secure: boolean,
): void {
  const maxAgeSec = Math.max(
    1,
    Math.floor((expiresAt.getTime() - Date.now()) / 1000),
  );
  const secureFlag = secure ? '; Secure' : '';
  const cookies = [
    `${SUPERVISION_COOKIES.refreshName}=${encodeURIComponent(refreshToken)}; Path=${SUPERVISION_COOKIES.refreshPath}; Max-Age=${maxAgeSec}; HttpOnly; SameSite=Lax${secureFlag}`,
    `${SUPERVISION_COOKIES.csrfName}=${encodeURIComponent(csrfToken)}; Path=${SUPERVISION_COOKIES.csrfPath}; Max-Age=${maxAgeSec}; SameSite=Lax${secureFlag}`,
  ];
  res.setHeader('Set-Cookie', cookies);
}

export function clearSupervisionAuthCookies(
  res: Response,
  secure: boolean,
): void {
  const secureFlag = secure ? '; Secure' : '';
  const cookies = [
    `${SUPERVISION_COOKIES.refreshName}=; Path=${SUPERVISION_COOKIES.refreshPath}; Max-Age=0; HttpOnly; SameSite=Lax${secureFlag}`,
    `${SUPERVISION_COOKIES.csrfName}=; Path=${SUPERVISION_COOKIES.csrfPath}; Max-Age=0; SameSite=Lax${secureFlag}`,
  ];
  res.setHeader('Set-Cookie', cookies);
}

/**
 * C-04 (أ): حماية CSRF مزدوجة إلزامية على عمليات Cookie (POST /refresh و POST /logout):
 *  1. فحص Fetch Metadata (Sec-Fetch-Site): رفض cross-site دائماً.
 *  2. فحص ترويسة Origin ومطابقتها بدقة لقائمة SUPERVISION_ALLOWED_ORIGINS.
 *  3. مطابقة Double-Submit Cookie (X-CSRF-Token == sup_csrf) بمقارنة ثابتة الزمن.
 */
export function assertSupervisionCsrfAndOrigin(
  req: Request,
  allowedOrigins: string[] = getSupervisionAllowedOrigins(),
): void {
  const secFetchSite = String(req.headers['sec-fetch-site'] || '')
    .trim()
    .toLowerCase();
  if (
    secFetchSite &&
    secFetchSite !== 'same-origin' &&
    secFetchSite !== 'same-site'
  ) {
    throw new ForbiddenException({
      errorCode: SUPERVISION_AUTH_ERRORS.CSRF_ORIGIN_REJECTED,
      message: 'تم رفض الطلب لعدم تطابق سياسة المصدر (Sec-Fetch-Site)',
    });
  }

  const originHeader = String(req.headers.origin || '')
    .trim()
    .replace(/\/+$/, '');
  if (!originHeader || !allowedOrigins.includes(originHeader)) {
    throw new ForbiddenException({
      errorCode: SUPERVISION_AUTH_ERRORS.CSRF_ORIGIN_REJECTED,
      message: 'تم رفض الطلب لعدم تطابق ترويسة Origin مع النطاقات المصرح بها',
    });
  }

  const cookies = parseCookieHeader(req.headers.cookie);
  const csrfCookie = cookies[SUPERVISION_COOKIES.csrfName] || '';
  const csrfHeader = String(
    req.headers[SUPERVISION_COOKIES.csrfHeader] || '',
  ).trim();

  if (
    !csrfCookie ||
    !csrfHeader ||
    !safeTimingEqualHex(csrfCookie, csrfHeader)
  ) {
    throw new ForbiddenException({
      errorCode: SUPERVISION_AUTH_ERRORS.CSRF_ORIGIN_REJECTED,
      message: 'تم رفض الطلب لعدم صحة رمز حماية CSRF',
    });
  }
}
