// src/school/auth/school-web-auth.service.ts
import {
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { randomBytes } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { SessionsService } from '../sessions/sessions.service';
import {
  SCHOOL_AUTH_ERRORS,
  SCHOOL_AUTH_JWT,
  SCHOOL_WEB_AUTH,
  getSchoolWebAccessTokenTtlSec,
  getSchoolWebAllowedRoles,
  getSchoolWebMaxConcurrentSessions,
  getSchoolWebRefreshTokenTtlSec,
} from './constants';
import { SCHOOL_PAYLOAD_SELECT, toSchoolPayload } from './school-payload.util';
import { randomToken } from './utils/crypto.util';
import { resolveSchoolWebTenantFromHost } from './utils/school-web-cookie-csrf.util';
import {
  SCHOOL_LOGIN_ROLES,
  parseUserCode,
} from '../../common/user-code/user-code.policy';
import { LoginLockoutService } from './login-lockout.service';
import {
  normalizeArabicDigits,
  normalizePasswordInput,
} from '../../common/security/password-policy.util';
import { markDirtySchoolTermByStudentAfterCommit } from '../../supervision/reporting/helpers/dirty-snapshot.helper';

const TIMING_DUMMY_HASH = bcrypt.hashSync('asas-web-timing-equalizer', 10);

type SafeWebUserPayload = {
  sub: string;
  ut: 'ADMIN' | 'TEACHER' | 'STUDENT' | 'PARENT';
  sc: string;
  sid: string;
  uc: number;
};

@Injectable()
export class SchoolWebAuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly sessions: SessionsService,
    private readonly lockout: LoginLockoutService,
  ) {}

  private buildAccessToken(payload: SafeWebUserPayload): {
    accessToken: string;
    expiresIn: number;
  } {
    const expiresIn = getSchoolWebAccessTokenTtlSec();
    const accessToken = this.jwt.sign(payload, {
      expiresIn,
      issuer: SCHOOL_AUTH_JWT.issuer,
      audience: SCHOOL_AUTH_JWT.audience,
    });
    return { accessToken, expiresIn };
  }

  private generateCsrfToken(): string {
    return randomBytes(32).toString('hex');
  }

  /**
   * تسجيل دخول منصة المدارس على الويب (SRS-WEB-001 v1.2 §3.2 & §3.3 & §4.1)
   *
   * - يستخدم الجهاز الافتراضي الوحيد `web:portal` (`deviceType='WEB'`).
   * - يطبّق سقف الجلسات النشطة للويب فقط (`CONCURRENT_SESSION_LIMIT`).
   * - يرفض أدوار غير مفعّلة في المرحلة الأولى (`ADMIN`/`TEACHER`) بـ `403 WEB_ROLE_NOT_ENABLED`
   *   **بعد** نجاح كلمة المرور فقط ودون إنشاء جلسة.
   */
  async login(
    input: {
      schoolUuid?: string;
      identifier: string;
      password: string;
    },
    context?: { clientIp?: string; hostHeader?: string },
  ) {
    const hostTenant = resolveSchoolWebTenantFromHost(context?.hostHeader);
    if (hostTenant.mode === 'invalid') {
      throw new ForbiddenException(SCHOOL_AUTH_ERRORS.SCHOOL_NOT_FOUND);
    }

    let hostSchool: { uuid: string; isActive: boolean } | null = null;
    if (hostTenant.mode === 'school') {
      hostSchool = await this.prisma.school.findFirst({
        where: { webSlug: hostTenant.slug, isDeleted: false },
        select: { uuid: true, isActive: true },
      });
      if (!hostSchool) {
        throw new ForbiddenException(SCHOOL_AUTH_ERRORS.SCHOOL_NOT_FOUND);
      }
      if (!hostSchool.isActive) {
        throw new ForbiddenException(SCHOOL_AUTH_ERRORS.SCHOOL_INACTIVE);
      }
    }

    const code = parseUserCode(normalizeArabicDigits(input.identifier ?? ''));
    const clientIp = context?.clientIp ?? 'unknown';

    if (code !== null) {
      await this.lockout.assertNotLocked(code, clientIp);
    }

    const user =
      code === null
        ? null
        : await this.prisma.user.findFirst({
            where: {
              code,
              userType: { in: [...SCHOOL_LOGIN_ROLES] },
              isDeleted: false,
            },
            select: {
              id: true,
              uuid: true,
              userType: true,
              code: true,
              displayName: true,
              name: true,
              passwordHash: true,
              mustChangePassword: true,
              isActive: true,
              lastLoginAt: true,
              school: { select: SCHOOL_PAYLOAD_SELECT },
            },
          });

    const school = user?.school && !user.school.isDeleted ? user.school : null;
    const normalizedPassword = normalizePasswordInput(input.password ?? '');
    const passwordOk = await bcrypt.compare(
      normalizedPassword,
      user?.passwordHash ?? TIMING_DUMMY_HASH,
    );
    const schoolScopeOk = hostSchool
      ? (!input.schoolUuid || input.schoolUuid === hostSchool.uuid) &&
        school?.uuid === hostSchool.uuid
      : !input.schoolUuid || school?.uuid === input.schoolUuid;

    if (!user || !school || !passwordOk || !schoolScopeOk) {
      if (code !== null) {
        await this.lockout.recordFailedAttempt(code, clientIp);
      }
      throw new UnauthorizedException(SCHOOL_AUTH_ERRORS.INVALID_CREDENTIALS);
    }

    // حالات الحساب والمدرسة والدور لا تُكشف إلا بعد نجاح كلمة المرور
    if (!school.isActive) {
      throw new ForbiddenException(SCHOOL_AUTH_ERRORS.SCHOOL_INACTIVE);
    }
    if (!user.isActive) {
      throw new ForbiddenException(SCHOOL_AUTH_ERRORS.USER_INACTIVE);
    }

    const allowedRoles = getSchoolWebAllowedRoles();
    if (!allowedRoles.includes(user.userType)) {
      throw new ForbiddenException({
        errorCode: SCHOOL_AUTH_ERRORS.WEB_ROLE_NOT_ENABLED,
        message: 'بوابة الويب لهذا الدور ستتوفر في المرحلة القادمة',
      });
    }

    await this.lockout.clearOnSuccess(code!, clientIp);

    const refreshPlain = randomToken(48);
    const refreshTtlSec = getSchoolWebRefreshTokenTtlSec();
    const maxConcurrentSessions = getSchoolWebMaxConcurrentSessions();

    const { session } = await this.sessions.createWebSessionWithCap({
      userId: user.id,
      schoolId: school.id,
      canonicalDeviceFingerprint: SCHOOL_WEB_AUTH.canonicalDeviceFingerprint,
      refreshTokenPlain: refreshPlain,
      refreshTokenTtlSec: refreshTtlSec,
      maxConcurrentSessions,
      expectedPasswordHash: user.passwordHash,
    });

    await this.prisma.user.updateMany({
      where: { id: user.id, isDeleted: false },
      data: { lastLoginAt: new Date() },
    });
    if (user.userType === 'STUDENT' && user.lastLoginAt === null) {
      await markDirtySchoolTermByStudentAfterCommit(
        this.prisma,
        school.id,
        user.id,
        'STUDENT_FIRST_LOGIN',
      );
    }

    const { accessToken, expiresIn } = this.buildAccessToken({
      sub: user.uuid,
      ut: user.userType as SafeWebUserPayload['ut'],
      sc: school.uuid,
      sid: session.uuid,
      uc: user.code,
    });

    const csrfToken = this.generateCsrfToken();

    return {
      accessToken,
      expiresIn,
      refreshToken: refreshPlain,
      csrfToken,
      refreshExpiresAt: session.expiresAt,
      session: {
        uuid: session.uuid,
        maxConcurrentWebSessions: maxConcurrentSessions,
      },
      user: {
        uuid: user.uuid,
        userType: user.userType,
        code: user.code,
        name: user.name,
        displayName: user.displayName ?? user.name,
        mustChangePassword: user.mustChangePassword,
      },
      school: toSchoolPayload(school),
    };
  }

  /**
   * تدوير Refresh Token الصادر في كوكي `sch_rt` وإصدار Access Token و CSRF جديدين.
   */
  async refresh(
    input: { sessionUuid: string; refreshTokenPlain: string },
    context?: { hostHeader?: string },
  ) {
    const hostTenant = resolveSchoolWebTenantFromHost(context?.hostHeader);
    if (hostTenant.mode === 'invalid') {
      throw new ForbiddenException({
        errorCode: SCHOOL_AUTH_ERRORS.SCHOOL_SCOPE_MISMATCH,
        message: SCHOOL_AUTH_ERRORS.SCHOOL_SCOPE_MISMATCH,
      });
    }

    let expectedSchoolId: number | undefined;
    if (hostTenant.mode === 'school') {
      const hostSchool = await this.prisma.school.findFirst({
        where: { webSlug: hostTenant.slug, isDeleted: false },
        select: { id: true, isActive: true },
      });
      if (!hostSchool || !hostSchool.isActive) {
        throw new ForbiddenException({
          errorCode: SCHOOL_AUTH_ERRORS.SCHOOL_SCOPE_MISMATCH,
          message: SCHOOL_AUTH_ERRORS.SCHOOL_SCOPE_MISMATCH,
        });
      }
      expectedSchoolId = hostSchool.id;
    }

    const refreshTtlSec = getSchoolWebRefreshTokenTtlSec();

    const rotated = await this.sessions.validateAndRotateRefresh({
      sessionUuid: input.sessionUuid,
      refreshTokenPlain: input.refreshTokenPlain,
      deviceFingerprint: SCHOOL_WEB_AUTH.canonicalDeviceFingerprint,
      deviceType: 'WEB',
      refreshTokenTtlSec: refreshTtlSec,
      includeRevokeReason: true,
      expectedSchoolId,
    });

    const user = rotated.user;
    const school = rotated.school;
    if (!user || !school) {
      throw new ForbiddenException(SCHOOL_AUTH_ERRORS.INVALID_SESSION);
    }

    const allowedRoles = getSchoolWebAllowedRoles();
    if (!allowedRoles.includes(user.userType)) {
      throw new ForbiddenException({
        errorCode: SCHOOL_AUTH_ERRORS.WEB_ROLE_NOT_ENABLED,
        message: 'بوابة الويب لهذا الدور غير مفعّلة حالياً',
      });
    }

    const { accessToken, expiresIn } = this.buildAccessToken({
      sub: user.uuid,
      ut: user.userType as SafeWebUserPayload['ut'],
      sc: school.uuid,
      sid: rotated.sessionUuid,
      uc: user.code,
    });

    const csrfToken = this.generateCsrfToken();

    return {
      accessToken,
      expiresIn,
      refreshToken: rotated.refreshToken,
      csrfToken,
      refreshExpiresAt: rotated.refreshExpiresAt,
      sessionUuid: rotated.sessionUuid,
      user: {
        uuid: user.uuid,
        userType: user.userType,
        code: user.code,
        name: user.name,
        displayName: user.displayName ?? user.name,
        mustChangePassword: user.mustChangePassword,
      },
      school: toSchoolPayload(school),
      mustChangePassword: user.mustChangePassword,
    };
  }

  /**
   * تسجيل الخروج وإلغاء الجلسة ذرياً (لا يفشل إذا كانت الجلسة منتهية أو ملغاة بالفعل).
   */
  async logout(input: {
    sessionUuid?: string;
    refreshTokenPlain?: string;
    logoutAll?: boolean;
  }) {
    if (!input.sessionUuid || !input.refreshTokenPlain) {
      return { ok: true };
    }

    try {
      if (input.logoutAll) {
        const session = await this.prisma.authSession.findUnique({
          where: { uuid: input.sessionUuid },
          select: { userId: true, schoolId: true },
        });
        await this.sessions.revokeSessionByRefresh({
          sessionUuid: input.sessionUuid,
          refreshTokenPlain: input.refreshTokenPlain,
          deviceFingerprint: SCHOOL_WEB_AUTH.canonicalDeviceFingerprint,
        });
        if (session) {
          await this.sessions.revokeAllWebSessions(
            session.userId,
            session.schoolId,
            SCHOOL_WEB_AUTH.canonicalDeviceFingerprint,
            'LOGOUT',
          );
        }
      } else {
        await this.sessions.revokeSessionByRefresh({
          sessionUuid: input.sessionUuid,
          refreshTokenPlain: input.refreshTokenPlain,
          deviceFingerprint: SCHOOL_WEB_AUTH.canonicalDeviceFingerprint,
        });
      }
    } catch {
      // حتى لو كانت الجلسة ملغاة أو رمزها غير صالح، نُكمل لمسح الكوكيز بأمان
    }

    return { ok: true };
  }

  async listSessions(userUuid: string, currentSessionUuid: string) {
    const user = await this.prisma.user.findFirst({
      where: { uuid: userUuid, isDeleted: false },
      select: { id: true },
    });
    if (!user) {
      throw new UnauthorizedException(SCHOOL_AUTH_ERRORS.USER_NOT_FOUND);
    }

    const sessions = await this.sessions.listActiveWebSessions(
      user.id,
      SCHOOL_WEB_AUTH.canonicalDeviceFingerprint,
      currentSessionUuid,
    );

    return {
      maxConcurrent: getSchoolWebMaxConcurrentSessions(),
      sessions,
    };
  }

  async revokeSession(userUuid: string, targetSessionUuid: string) {
    const user = await this.prisma.user.findFirst({
      where: { uuid: userUuid, isDeleted: false },
      select: { id: true },
    });
    if (!user) {
      throw new UnauthorizedException(SCHOOL_AUTH_ERRORS.USER_NOT_FOUND);
    }

    return this.sessions.revokeWebSessionByUuid(
      user.id,
      SCHOOL_WEB_AUTH.canonicalDeviceFingerprint,
      targetSessionUuid,
    );
  }
}
