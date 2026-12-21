// src/supervision/auth/supervision-auth.module.ts
import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PrismaModule } from '../../prisma/prisma.module';
import { LoginLockoutModule } from '../../common/auth/login-lockout.module';
import { SupervisionScopeModule } from '../scope/supervision-scope.module';
import { SupervisionAuthService } from './supervision-auth.service';
import { SupervisionAuthController } from './supervision-auth.controller';
import { SupervisionJwtAuthGuard } from './guards/supervision-jwt-auth.guard';
import { SupervisionCsrfGuard } from './guards/supervision-csrf.guard';
import { SUPERVISION_AUTH_JWT } from './constants';

@Module({
  imports: [
    PrismaModule,
    LoginLockoutModule,
    SupervisionScopeModule,
    JwtModule.register({
      secret:
        process.env.SUPERVISION_JWT_SECRET ||
        process.env.JWT_SECRET ||
        'SUPER_SECRET_ASAS',
      signOptions: {
        expiresIn: SUPERVISION_AUTH_JWT.accessTokenTtlSec,
        issuer: SUPERVISION_AUTH_JWT.issuer,
        audience: SUPERVISION_AUTH_JWT.audience,
      },
    }),
  ],
  controllers: [SupervisionAuthController],
  providers: [
    SupervisionAuthService,
    SupervisionJwtAuthGuard,
    SupervisionCsrfGuard,
  ],
  exports: [
    JwtModule,
    SupervisionAuthService,
    SupervisionJwtAuthGuard,
    SupervisionCsrfGuard,
  ],
})
export class SupervisionAuthModule {}
