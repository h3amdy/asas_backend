// src/supervision/auth/supervision-auth.module.ts
import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { randomBytes } from 'crypto';
import { PrismaModule } from '../../prisma/prisma.module';
import { LoginLockoutModule } from '../../common/auth/login-lockout.module';
import { SupervisionScopeModule } from '../scope/supervision-scope.module';
import { SupervisionAuditModule } from '../audit/supervision-audit.module';
import { SupervisionAuthService } from './supervision-auth.service';
import { SupervisionAuthController } from './supervision-auth.controller';
import { SupervisionJwtAuthGuard } from './guards/supervision-jwt-auth.guard';
import { SupervisionCsrfGuard } from './guards/supervision-csrf.guard';
import { SupervisionUserThrottlerGuard } from './guards/supervision-user-throttler.guard';
import { isSupervisionPortalEnabled } from '../supervision-feature-flag';
import { SUPERVISION_AUTH_JWT } from './constants';

let ephemeralNonProdSecret: string | null = null;

/**
 * استخراج سر توقيع JWT الخاص ببوابة الإشراف دون أي قيمة ثابتة في الكود:
 * - في Production مع تفعيل البوابة: يُلزم وجود SUPERVISION_JWT_SECRET مستقل (ويرفض الإقلاع عند غيابه).
 * - في Production مع تعطيل البوابة (SUPERVISION_PORTAL_ENABLED=false): يولّد سراً عشوائياً مؤقتاً في الذاكرة
 *   لأن مسارات البوابة كلها ترد بـ 503، دون الاحتياط بـ JWT_SECRET وباتساق تام مع environment-safety.ts.
 * - في Staging/Local/Test: يستخدم SUPERVISION_JWT_SECRET، أو JWT_SECRET كاحتياط انتقالي،
 *   أو يولّد سراً عشوائياً مؤقتاً في الذاكرة لهذه العملية فقط.
 */
export function resolveSupervisionJwtSecret(): string {
  const dedicated = (process.env.SUPERVISION_JWT_SECRET || '').trim();
  if (dedicated) return dedicated;

  const appEnv = (process.env.APP_ENV || '').trim().toLowerCase();
  if (appEnv === 'production') {
    if (isSupervisionPortalEnabled()) {
      throw new Error(
        'SUPERVISION_JWT_SECRET must be configured in production when Supervision Portal is enabled.',
      );
    }
    if (!ephemeralNonProdSecret) {
      ephemeralNonProdSecret = randomBytes(32).toString('hex');
    }
    return ephemeralNonProdSecret;
  }

  const fallbackEnv = (process.env.JWT_SECRET || '').trim();
  if (fallbackEnv) return fallbackEnv;

  if (!ephemeralNonProdSecret) {
    ephemeralNonProdSecret = randomBytes(32).toString('hex');
  }
  return ephemeralNonProdSecret;
}

@Module({
  imports: [
    PrismaModule,
    LoginLockoutModule,
    SupervisionScopeModule,
    SupervisionAuditModule,
    JwtModule.registerAsync({
      useFactory: () => ({
        secret: resolveSupervisionJwtSecret(),
        signOptions: {
          expiresIn: SUPERVISION_AUTH_JWT.accessTokenTtlSec,
          issuer: SUPERVISION_AUTH_JWT.issuer,
          audience: SUPERVISION_AUTH_JWT.audience,
        },
      }),
    }),
  ],
  controllers: [SupervisionAuthController],
  providers: [
    SupervisionAuthService,
    SupervisionJwtAuthGuard,
    SupervisionCsrfGuard,
    SupervisionUserThrottlerGuard,
  ],
  exports: [
    JwtModule,
    SupervisionAuthService,
    SupervisionJwtAuthGuard,
    SupervisionCsrfGuard,
    SupervisionUserThrottlerGuard,
  ],
})
export class SupervisionAuthModule {}
