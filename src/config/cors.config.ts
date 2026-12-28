// src/config/cors.config.ts
import type { CorsOptions } from '@nestjs/common/interfaces/external/cors-options.interface';
import { getSupervisionAllowedOrigins } from '../supervision/auth/utils/cookie-csrf.util';
import { isReservedSchoolWebSlug } from '../common/school-web/school-web-slug.policy';

const DEFAULT_SCHOOL_WEB_ORIGINS = [
  'https://app.mafhooom.com',
  'http://localhost:5175',
  'http://127.0.0.1:5175',
];

const SCHOOL_SUBDOMAIN_ORIGIN_RE =
  /^https:\/\/([a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9]))\.mafhooom\.com$/;

export function getSchoolWebAllowedOrigins(): string[] {
  const raw = process.env.SCHOOL_WEB_ALLOWED_ORIGINS || '';
  const parsed = raw
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  return parsed.length > 0 ? parsed : DEFAULT_SCHOOL_WEB_ORIGINS;
}

export function isSchoolWebSubdomainsAllowed(): boolean {
  return process.env.SCHOOL_WEB_ALLOW_SUBDOMAINS !== 'false';
}

/**
 * دالة موحّدة تُستخدم في كلٍّ من CORS وفحص Origin الخاص بحماية CSRF لمصادقة الويب.
 * - تقبل النطاقات الصريحة في `SCHOOL_WEB_ALLOWED_ORIGINS`.
 * - تقبل `https://<slug>.mafhooom.com` مع استبعاد الأسماء النظامية المحجوزة (`admin`, `reports`, `api`, إلخ).
 */
export function isAllowedSchoolWebOrigin(origin: string | undefined): boolean {
  if (!origin || typeof origin !== 'string') return false;
  const normalized = origin.trim().replace(/\/+$/, '');
  if (!normalized) return false;

  const explicit = new Set(
    getSchoolWebAllowedOrigins().map((o) => o.replace(/\/+$/, '')),
  );
  if (explicit.has(normalized)) {
    return true;
  }

  if (isSchoolWebSubdomainsAllowed()) {
    const match = SCHOOL_SUBDOMAIN_ORIGIN_RE.exec(normalized);
    if (match) {
      const slug = match[1];
      return !isReservedSchoolWebSlug(slug);
    }
  }

  return false;
}

export const APP_CORS_ALLOWED_HEADERS = [
  'Content-Type',
  'Accept',
  'Authorization',
  'X-CSRF-Token',
  'X-Request-Id',
  'X-School-Code',
  'X-School-Uuid',
  'X-Student-Context',
  'X-Idempotency-Key',
];

export const APP_CORS_EXPOSED_HEADERS = [
  'Retry-After',
  'Content-Length',
  'Content-Range',
  'Accept-Ranges',
  'ETag',
];

export function buildAppCorsOptions(): CorsOptions {
  const extraCorsOrigins = (process.env.CORS_ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);

  const staticAllowedOrigins = new Set([
    ...getSupervisionAllowedOrigins(),
    ...extraCorsOrigins,
  ]);

  return {
    origin: (origin, callback) => {
      // السماح للطلبات بلا Origin (تطبيقات Flutter والأدوات الخادمية)
      if (!origin) {
        callback(null, true);
        return;
      }
      const normalized = origin.replace(/\/+$/, '');
      if (
        staticAllowedOrigins.has(normalized) ||
        isAllowedSchoolWebOrigin(normalized)
      ) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
    credentials: true,
    allowedHeaders: APP_CORS_ALLOWED_HEADERS,
    exposedHeaders: APP_CORS_EXPOSED_HEADERS,
  };
}
