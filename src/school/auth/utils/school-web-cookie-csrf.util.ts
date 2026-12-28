// src/school/auth/utils/school-web-cookie-csrf.util.ts
import { ForbiddenException } from '@nestjs/common';
import type { Request, Response } from 'express';
import { isAllowedSchoolWebOrigin } from '../../../config/cors.config';
import { SCHOOL_AUTH_ERRORS, SCHOOL_WEB_AUTH } from '../constants';
import { safeTimingEqualHex } from './crypto.util';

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

export function isSchoolWebSecureCookieEnv(req?: Request): boolean {
  if (process.env.SCHOOL_WEB_COOKIE_SECURE === 'false') {
    return false;
  }
  if (process.env.SCHOOL_WEB_COOKIE_SECURE === 'true') {
    return true;
  }
  const appEnv = (process.env.APP_ENV || process.env.NODE_ENV || '').toLowerCase();
  if (appEnv === 'production' || appEnv === 'staging') {
    return true;
  }
  const proto = req?.headers?.['x-forwarded-proto'];
  if (typeof proto === 'string' && proto.split(',')[0].trim().toLowerCase() === 'https') {
    return true;
  }
  return Boolean(req?.secure);
}

/**
 * ترميز URI لقيمة كوكي التحديث `<sessionUuid>.<refreshTokenPlain>`.
 * ملاحظة أمنية (SRS-WEB-001 v1.2 §3.2): `encodeURIComponent` هو URI Encoding فقط وليس تشفيراً.
 * الحماية الفعلية تعتمد على `HttpOnly + Secure + SameSite=Lax`، إنتروبيا `randomToken(48)`،
 * تخزين `sha256` فقط، التدوير الذري، والإبطال الفوري.
 */
export function encodeRefreshCookieValue(
  sessionUuid: string,
  refreshTokenPlain: string,
): string {
  return encodeURIComponent(`${sessionUuid}.${refreshTokenPlain}`);
}

export function parseRefreshCookieValue(
  rawValue: string | undefined,
): { sessionUuid: string; refreshTokenPlain: string } | null {
  if (!rawValue || typeof rawValue !== 'string') return null;
  const dotIdx = rawValue.indexOf('.');
  if (dotIdx <= 0 || dotIdx >= rawValue.length - 1) return null;
  const sessionUuid = rawValue.slice(0, dotIdx).trim();
  const refreshTokenPlain = rawValue.slice(dotIdx + 1).trim();
  if (!sessionUuid || !refreshTokenPlain) return null;
  return { sessionUuid, refreshTokenPlain };
}

export function getActiveCsrfCookieName(secure: boolean): string {
  return secure
    ? SCHOOL_WEB_AUTH.cookies.csrfSecureName
    : SCHOOL_WEB_AUTH.cookies.csrfDevName;
}

/**
 * إصدار Host-Only Cookies (بلا سمة `Domain` نهائياً):
 * - `sch_rt`: `HttpOnly; SameSite=Lax; Path=/api/v1/school/auth/web` (+ `Secure` في HTTPS).
 * - `__Host-sch_csrf` (في HTTPS وفق RFC 6265bis): `Secure; Path=/; SameSite=Lax`.
 * - `sch_csrf` (تطوير HTTP المحلي فقط): `Path=/; SameSite=Lax`.
 */
export function setSchoolWebAuthCookies(
  res: Response,
  sessionUuid: string,
  refreshTokenPlain: string,
  csrfToken: string,
  expiresAt: Date,
  secure: boolean,
): void {
  const maxAgeSec = Math.max(
    1,
    Math.floor((expiresAt.getTime() - Date.now()) / 1000),
  );
  const secureFlag = secure ? '; Secure' : '';
  const csrfName = getActiveCsrfCookieName(secure);
  const encodedRt = encodeRefreshCookieValue(sessionUuid, refreshTokenPlain);

  const cookies = [
    `${SCHOOL_WEB_AUTH.cookies.refreshName}=${encodedRt}; Path=${SCHOOL_WEB_AUTH.cookies.refreshPath}; Max-Age=${maxAgeSec}; HttpOnly; SameSite=Lax${secureFlag}`,
    `${csrfName}=${encodeURIComponent(csrfToken)}; Path=${SCHOOL_WEB_AUTH.cookies.csrfPath}; Max-Age=${maxAgeSec}; SameSite=Lax${secureFlag}`,
  ];
  res.setHeader('Set-Cookie', cookies);
}

export function clearSchoolWebAuthCookies(
  res: Response,
  secure: boolean,
): void {
  const secureFlag = secure ? '; Secure' : '';
  const cookies = [
    `${SCHOOL_WEB_AUTH.cookies.refreshName}=; Path=${SCHOOL_WEB_AUTH.cookies.refreshPath}; Max-Age=0; HttpOnly; SameSite=Lax${secureFlag}`,
    `${SCHOOL_WEB_AUTH.cookies.csrfSecureName}=; Path=${SCHOOL_WEB_AUTH.cookies.csrfPath}; Max-Age=0; SameSite=Lax; Secure`,
    `${SCHOOL_WEB_AUTH.cookies.csrfDevName}=; Path=${SCHOOL_WEB_AUTH.cookies.csrfPath}; Max-Age=0; SameSite=Lax${secureFlag}`,
  ];
  res.setHeader('Set-Cookie', cookies);
}

/**
 * تحقق CSRF الثلاثي الإلزامي على `POST /refresh` و `POST /logout`:
 *  1. `Sec-Fetch-Site`: رفض أي قيمة غير `same-origin` / `same-site` (رفض `cross-site` دائماً).
 *  2. `Origin`: إلزامية ومطابقة لدالة `isAllowedSchoolWebOrigin`.
 *  3. Double-Submit Cookie بـ `safeTimingEqualHex`:
 *     - في HTTPS (`secure === true`): يقرأ **`__Host-sch_csrf` حصرياً** ويرفض `sch_csrf` العارية منعاً للـ Downgrade.
 *     - في HTTP المحلي فقط (`secure === false`): يقبل `sch_csrf` (أو `__Host-sch_csrf` إن وُجدت).
 */
export function assertSchoolWebCsrfAndOrigin(
  req: Request,
  secure: boolean,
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
      errorCode: SCHOOL_AUTH_ERRORS.CSRF_ORIGIN_REJECTED,
      message: 'تم رفض الطلب لعدم تطابق سياسة المصدر (Sec-Fetch-Site)',
    });
  }

  const originHeader = String(req.headers.origin || '')
    .trim()
    .replace(/\/+$/, '');
  if (!originHeader || !isAllowedSchoolWebOrigin(originHeader)) {
    throw new ForbiddenException({
      errorCode: SCHOOL_AUTH_ERRORS.CSRF_ORIGIN_REJECTED,
      message: 'تم رفض الطلب لعدم تطابق ترويسة Origin مع النطاقات المصرح بها',
    });
  }

  const cookies = parseCookieHeader(req.headers.cookie);
  const csrfHeader = String(
    req.headers[SCHOOL_WEB_AUTH.cookies.csrfHeader] || '',
  ).trim();

  // في بيئة HTTPS نرفض أي محاولة Downgrade تعتمد على `sch_csrf` العارية دون `__Host-sch_csrf`
  const csrfCookie = secure
    ? cookies[SCHOOL_WEB_AUTH.cookies.csrfSecureName] || ''
    : cookies[SCHOOL_WEB_AUTH.cookies.csrfSecureName] ||
      cookies[SCHOOL_WEB_AUTH.cookies.csrfDevName] ||
      '';

  if (
    !csrfCookie ||
    !csrfHeader ||
    !safeTimingEqualHex(csrfCookie, csrfHeader)
  ) {
    throw new ForbiddenException({
      errorCode: SCHOOL_AUTH_ERRORS.CSRF_ORIGIN_REJECTED,
      message: 'تم رفض الطلب لعدم صحة رمز حماية CSRF',
    });
  }
}
