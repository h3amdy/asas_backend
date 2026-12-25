// src/config/environment-safety.ts
// ═══════════════════════════════════════════════════════════════
// 🛡️  STG-001 — Startup Environment Safety Validation
// ═══════════════════════════════════════════════════════════════
//
// يتم استدعاء هذا الملف عند بدء تشغيل التطبيق (قبل app.listen).
// الهدف: منع التشغيل إذا كان الـ configuration غير متسق أو خطير.
//
// هذا ليس NestJS Guard (CanActivate) — بل startup validation.
// ═══════════════════════════════════════════════════════════════

import { Logger } from '@nestjs/common';
import { isSupervisionPortalEnabled } from '../supervision/supervision-feature-flag';

const logger = new Logger('EnvironmentSafety');

/** القيم المسموح بها لـ APP_ENV */
const VALID_ENVIRONMENTS = ['local', 'staging', 'production'] as const;
type AppEnvironment = (typeof VALID_ENVIRONMENTS)[number];

/** أنماط hostnames الإنتاجية المعروفة — تُوسَّع حسب الحاجة */
const PRODUCTION_HOST_PATTERNS = [
  'mafhooom.com',
  'api.mafhooom.com',
  'mafhooom-vps',
];

/** أنماط مسارات Production المعروفة */
const PRODUCTION_PATH_PATTERNS = [
  '/www/',
  '/var/data/asas/',
  '/var/backups/mafhooom',
];

// ─────────────────────────────────────────────────

export interface EnvironmentValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

/**
 * يستخرج hostname من DATABASE_URL
 * مثال: postgresql://user@myhost:5432/dbname → myhost
 */
function extractDbHost(databaseUrl: string): string | null {
  try {
    // postgresql://user:pass@host:port/dbname
    const match = databaseUrl.match(/@([^:/?]+)/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

/**
 * يستخرج اسم قاعدة البيانات من DATABASE_URL
 * مثال: postgresql://user@localhost:5432/asasprod → asasprod
 */
function extractDbName(databaseUrl: string): string | null {
  try {
    // postgresql://user:pass@host:port/dbname?params
    const match = databaseUrl.match(/\/([^/?]+)(\?|$)/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

/**
 * يتحقق هل المسار يشبه مسار Production
 */
function looksLikeProductionPath(pathValue: string): boolean {
  const normalized = pathValue.toLowerCase();
  return PRODUCTION_PATH_PATTERNS.some((pattern) =>
    normalized.includes(pattern.toLowerCase()),
  );
}

/**
 * يتحقق هل الـ host يشبه Production host
 */
function looksLikeProductionHost(host: string): boolean {
  const normalized = host.toLowerCase();
  return PRODUCTION_HOST_PATTERNS.some((pattern) =>
    normalized.includes(pattern.toLowerCase()),
  );
}

// ─────────────────────────────────────────────────

/**
 * التحقق الرئيسي — يُستدعى من main.ts قبل app.listen()
 *
 * @throws Error إذا كان الـ configuration خطيرًا
 */
export function validateEnvironment(): void {
  const result = runEnvironmentValidation();

  // عرض التحذيرات
  for (const warning of result.warnings) {
    logger.warn(`⚠️  ${warning}`);
  }

  // عرض الأخطاء والتوقف
  if (!result.valid) {
    logger.error('');
    logger.error('════════════════════════════════════════════════');
    logger.error('🚫  ENVIRONMENT SAFETY VALIDATION FAILED');
    logger.error('════════════════════════════════════════════════');
    for (const error of result.errors) {
      logger.error(`   ❌  ${error}`);
    }
    logger.error('');
    logger.error('   التطبيق لن يبدأ حتى يتم إصلاح الإعدادات.');
    logger.error('   راجع .env.example للقيم المرجعية.');
    logger.error('════════════════════════════════════════════════');
    logger.error('');

    process.exit(1);
  }

  // نجاح
  const appEnv = process.env.APP_ENV || 'unknown';
  logger.log(`✅  Environment safety validated — APP_ENV=${appEnv}`);
}

// ─────────────────────────────────────────────────

export function runEnvironmentValidation(): EnvironmentValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const appEnv = process.env.APP_ENV as AppEnvironment | undefined;
  const databaseUrl = process.env.DATABASE_URL || '';
  const mediaPath = process.env.MEDIA_STORAGE_PATH || './storage';
  const backupPath = process.env.BACKUP_STORAGE_PATH || './backups';
  const jwtSecret = process.env.JWT_SECRET || '';

  // ── 1. APP_ENV يجب أن يكون موجودًا وصالحًا ──
  if (!appEnv) {
    errors.push(
      'APP_ENV غير محدد. يجب أن يكون: local | staging | production',
    );
    return { valid: false, errors, warnings };
  }

  if (!VALID_ENVIRONMENTS.includes(appEnv)) {
    errors.push(
      `APP_ENV="${appEnv}" غير صالح. القيم المسموح بها: ${VALID_ENVIRONMENTS.join(' | ')}`,
    );
    return { valid: false, errors, warnings };
  }

  // ── 2. DATABASE_URL يجب أن يكون موجودًا ──
  if (!databaseUrl) {
    errors.push('DATABASE_URL غير محدد.');
    return { valid: false, errors, warnings };
  }

  const dbHost = extractDbHost(databaseUrl);

  // ── 3. قواعد Staging ──
  if (appEnv === 'staging') {
    if (!jwtSecret.trim()) {
      errors.push('APP_ENV=staging لكن JWT_SECRET فارغ أو غير محدد.');
    }
    // DB يجب أن يكون localhost
    if (dbHost && dbHost !== 'localhost' && dbHost !== '127.0.0.1') {
      errors.push(
        `APP_ENV=staging لكن DATABASE_URL يشير إلى "${dbHost}" وليس localhost. ` +
          'هذا ممنوع — Staging يجب أن يستخدم قاعدة بيانات محلية فقط.',
      );
    }

    // Media لا يشبه Production
    if (looksLikeProductionPath(mediaPath)) {
      errors.push(
        `APP_ENV=staging لكن MEDIA_STORAGE_PATH="${mediaPath}" يشبه مسار Production. ` +
          'استخدم مسارًا محليًا مثل ./storage-staging',
      );
    }

    // Backup لا يشبه Production
    if (looksLikeProductionPath(backupPath)) {
      errors.push(
        `APP_ENV=staging لكن BACKUP_STORAGE_PATH="${backupPath}" يشبه مسار Production. ` +
          'استخدم مسارًا محليًا مثل ./backups-staging',
      );
    }
  }

  // ── 4. قواعد Production ──
  if (appEnv === 'production') {
    // استخراج اسم DB من DATABASE_URL
    const dbName = extractDbName(databaseUrl);

    // DB يجب ألا يكون قاعدة staging/development معروفة
    const FORBIDDEN_DB_NAMES = ['asas_dev', 'asas_staging', 'asas_test'];
    if (dbName && FORBIDDEN_DB_NAMES.includes(dbName.toLowerCase())) {
      errors.push(
        `APP_ENV=production لكن DATABASE_URL يشير إلى قاعدة "${dbName}". ` +
          'Production يجب أن يستخدم قاعدة Production (مثل asasprod). ' +
          `أسماء ممنوعة في Production: ${FORBIDDEN_DB_NAMES.join(', ')}`,
      );
    }

    // Media/Backup يجب ألا تكون مسارات staging
    const STAGING_PATH_PATTERNS = ['staging', '-staging', '_staging'];
    if (STAGING_PATH_PATTERNS.some((p) => mediaPath.toLowerCase().includes(p))) {
      errors.push(
        `APP_ENV=production لكن MEDIA_STORAGE_PATH="${mediaPath}" يحتوي كلمة staging. ` +
          'Production يجب أن يستخدم مسار Production وليس staging.',
      );
    }
    if (STAGING_PATH_PATTERNS.some((p) => backupPath.toLowerCase().includes(p))) {
      errors.push(
        `APP_ENV=production لكن BACKUP_STORAGE_PATH="${backupPath}" يحتوي كلمة staging. ` +
          'Production يجب أن يستخدم مسار Production وليس staging.',
      );
    }

    // JWT يجب ألا يكون فارغاً أو القيمة الافتراضية
    if (
      !jwtSecret.trim() ||
      jwtSecret === 'SUPER_SECRET_ASAS' ||
      jwtSecret === 'change-me-in-production' ||
      jwtSecret === 'staging-jwt-secret-not-for-production'
    ) {
      errors.push(
        'APP_ENV=production لكن JWT_SECRET يحتوي قيمة فارغة أو افتراضية/اختبارية. ' +
          'يجب استخدام مفتاح قوي وفريد في Production.',
      );
    }
  }

  // ── 5. قواعد Local ──
  if (appEnv === 'local') {
    // DB يجب أن يكون localhost
    if (dbHost && dbHost !== 'localhost' && dbHost !== '127.0.0.1') {
      errors.push(
        `APP_ENV=local لكن DATABASE_URL يشير إلى "${dbHost}" وليس localhost. ` +
          'بيئة التطوير المحلية يجب أن تستخدم قاعدة محلية فقط.',
      );
    }
  }

  // ── 6. حماية عامة: DB host لا يشبه Production في بيئات غير إنتاجية ──
  if (appEnv !== 'production' && dbHost && looksLikeProductionHost(dbHost)) {
    errors.push(
      `APP_ENV=${appEnv} لكن DATABASE_URL يشير إلى host يشبه Production: "${dbHost}". ` +
        'ممنوع الاتصال بقاعدة Production من بيئة غير إنتاجية.',
    );
  }

  // ── 7. تحذيرات (لا توقف التشغيل) ──
  if (appEnv === 'local' && !jwtSecret) {
    warnings.push(
      'JWT_SECRET غير محدد في بيئة التطوير. سيتم استخدام القيمة الافتراضية.',
    );
  }

  // مفاتيح رموز التفعيل (نظام الاشتراكات) — بدونها يفشل إنشاء الدفعات وتفعيل الرموز
  for (const name of ['ACTIVATION_CODE_ENC_KEY_V1', 'ACTIVATION_CODE_HMAC_KEY_V1']) {
    const raw = process.env[name];
    if (!raw) {
      warnings.push(`${name} غير محدد — إنشاء دفعات الرموز وتفعيلها سيفشل. أنشئه بـ: openssl rand -base64 32`);
    } else if (Buffer.from(raw, 'base64').length !== 32) {
      warnings.push(`${name} يجب أن يكون 32 بايت بترميز base64 (openssl rand -base64 32).`);
    }
  }

  // ── 8. مفتاح قفل محاولات الدخول (SEC-NUM-01 — LOGIN_LOCKOUT_HMAC_KEY) ──
  const lockoutKey = (process.env.LOGIN_LOCKOUT_HMAC_KEY || '').trim();
  if (lockoutKey) {
    const byteLen = Buffer.byteLength(lockoutKey, 'utf8');
    const distinctChars = new Set(lockoutKey).size;
    if (byteLen < 32 || distinctChars < 8) {
      const msg =
        'LOGIN_LOCKOUT_HMAC_KEY ضعيف — يجب أن يكون 32 بايت على الأقل (أنشئه بـ: openssl rand -base64 32).';
      if (appEnv === 'production' || appEnv === 'staging') {
        errors.push(msg);
      } else {
        warnings.push(msg);
      }
    }
  } else if (appEnv === 'production') {
    warnings.push(
      'LOGIN_LOCKOUT_HMAC_KEY غير محدد — يُشتق مفتاحا HMAC لقفل الدخول حالياً من JWT_SECRET عبر HKDF-SHA256. ' +
        'يُوصى بتعيين LOGIN_LOCKOUT_HMAC_KEY مستقلاً (openssl rand -base64 32) حتى لا يؤثر تدوير JWT_SECRET على الأقفال القائمة.',
    );
  }

  // ── 9. مفتاح ومهلة تشفير بيانات الاستيراد الجماعي (SEC-IMP-01) ──
  const importEncKey = (process.env.IMPORT_CREDENTIALS_ENC_KEY || '').trim();
  if (importEncKey) {
    const byteLen = Buffer.byteLength(importEncKey, 'utf8');
    const distinctChars = new Set(importEncKey).size;
    if (byteLen < 32 || distinctChars < 8) {
      const msg =
        'IMPORT_CREDENTIALS_ENC_KEY ضعيف — يجب أن يكون 32 بايت على الأقل (أنشئه بـ: openssl rand -base64 32).';
      if (appEnv === 'production' || appEnv === 'staging') {
        errors.push(msg);
      } else {
        warnings.push(msg);
      }
    }
  } else if (appEnv === 'production') {
    errors.push(
      'APP_ENV=production لكن IMPORT_CREDENTIALS_ENC_KEY غير محدد. ' +
        'يجب تعيين مفتاح مستقل وقوي (openssl rand -base64 32)؛ لا يُسمح بالاحتياط عبر JWT_SECRET في الإنتاج.',
    );
  }

  const importTtlRaw = (process.env.IMPORT_CREDENTIALS_TTL_HOURS || '').trim();
  if (importTtlRaw) {
    const ttlHours = Number(importTtlRaw);
    if (!Number.isInteger(ttlHours) || ttlHours < 1 || ttlHours > 72) {
      const msg =
        'IMPORT_CREDENTIALS_TTL_HOURS يجب أن يكون عدداً صحيحاً بين 1 و72 ساعة.';
      if (appEnv === 'production' || appEnv === 'staging') {
        errors.push(msg);
      } else {
        warnings.push(msg);
      }
    }
  }

  // ── 10. سر JWT مستقل لبوابة الإشراف والتقارير (H5 — SUPERVISION_JWT_SECRET) ──
  if (isSupervisionPortalEnabled()) {
    const supJwtSecret = (process.env.SUPERVISION_JWT_SECRET || '').trim();
    const weakSecrets = new Set([
      'SUPER_SECRET_ASAS',
      'change-me-in-production',
      'staging-jwt-secret-not-for-production',
    ]);

    if (appEnv === 'production') {
      if (!supJwtSecret) {
        errors.push(
          'APP_ENV=production مع تفعيل بوابة الإشراف لكن SUPERVISION_JWT_SECRET غير محدد. ' +
            'يجب تعيين سر مستقل وقوي (openssl rand -base64 48) ومختلف عن JWT_SECRET.',
        );
      } else {
        const byteLen = Buffer.byteLength(supJwtSecret, 'utf8');
        const distinctChars = new Set(supJwtSecret).size;
        if (weakSecrets.has(supJwtSecret) || byteLen < 32 || distinctChars < 8) {
          errors.push(
            'SUPERVISION_JWT_SECRET ضعيف أو قيمة افتراضية/اختبارية في Production. ' +
              'يجب تعيين مفتاح قوي (32 بايت على الأقل، مثال: openssl rand -base64 48).',
          );
        }
        if (jwtSecret.trim() && supJwtSecret === jwtSecret.trim()) {
          errors.push(
            'SUPERVISION_JWT_SECRET يجب أن يكون مستقلاً ومختلفاً عن JWT_SECRET في Production لعزل توكنات بوابة الإشراف.',
          );
        }
      }
    } else if (appEnv === 'staging') {
      if (!supJwtSecret) {
        warnings.push(
          'SUPERVISION_JWT_SECRET غير محدد في staging — سيتم الاحتياط بـ JWT_SECRET في غير الإنتاج فقط.',
        );
      } else if (weakSecrets.has(supJwtSecret)) {
        errors.push(
          'SUPERVISION_JWT_SECRET يحتوي قيمة افتراضية/اختبارية ضعيفة في staging.',
        );
      }
    } else if (appEnv === 'local' && !supJwtSecret) {
      warnings.push(
        'SUPERVISION_JWT_SECRET غير محدد في بيئة التطوير المحلية — يُنصح بتعيينه لعزل جلسات بوابة الإشراف.',
      );
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}
