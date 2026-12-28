// src/school/auth/school-auth.module.ts

/**
 * 🔐 وحدة مصادقة المدرسة
 * تدير تسجيل الدخول/الخروج للأدوار: ADMIN, TEACHER, STUDENT, PARENT
 */

import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PrismaModule } from '../../prisma/prisma.module';
import { SessionsModule } from '../sessions/sessions.module';
import { SchoolAuthController } from './school-auth.controller';
import { SchoolAuthService } from './school-auth.service';
import { SchoolWebAuthController } from './school-web-auth.controller';
import { SchoolWebAuthService } from './school-web-auth.service';
import { SCHOOL_AUTH_JWT } from './constants';
import { SchoolJwtStrategy } from './strategies/school-jwt.strategy';
import { LoginLockoutModule } from '../../common/auth/login-lockout.module';

@Module({
    imports: [
        PrismaModule,
        SessionsModule,
        LoginLockoutModule,
        JwtModule.register({
            secret: process.env.JWT_SECRET,
            signOptions: {
                issuer: SCHOOL_AUTH_JWT.issuer,
                audience: SCHOOL_AUTH_JWT.audience,
            },
        }),
    ],
    controllers: [SchoolAuthController, SchoolWebAuthController],
    providers: [SchoolAuthService, SchoolWebAuthService, SchoolJwtStrategy],
    exports: [SchoolAuthService, SchoolWebAuthService, LoginLockoutModule],
})
export class SchoolAuthModule { }

