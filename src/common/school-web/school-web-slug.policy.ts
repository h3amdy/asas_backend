// src/common/school-web/school-web-slug.policy.ts

/**
 * سياسة تسمية النطاقات الفرعية للمدارس الخاصة (`School.webSlug`)
 * وفق SRS-WEB-001 v1.2 §2.1 & §3.6
 */

export const SCHOOL_WEB_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])$/;

export const RESERVED_SCHOOL_WEB_SLUGS = new Set<string>([
  'www',
  'app',
  'admin',
  'api',
  'reports',
  'status',
  'static',
  'cdn',
  'assets',
  'mail',
  'smtp',
  'staging',
  'dev',
  'test',
  'beta',
  'docs',
  'help',
  'support',
  'm',
  'web',
  'school',
  'schools',
]);

export function normalizeSchoolWebSlug(raw: string): string {
  return String(raw ?? '').trim().toLowerCase();
}

export function isValidSchoolWebSlug(slug: string): boolean {
  return SCHOOL_WEB_SLUG_RE.test(normalizeSchoolWebSlug(slug));
}

export function isReservedSchoolWebSlug(slug: string): boolean {
  return RESERVED_SCHOOL_WEB_SLUGS.has(normalizeSchoolWebSlug(slug));
}
