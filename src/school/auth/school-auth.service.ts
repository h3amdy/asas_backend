// src/school/auth/school-auth.service.ts

import { BadRequestException, ForbiddenException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../../prisma/prisma.service';
import { SessionsService } from '../sessions/sessions.service';
import { SCHOOL_AUTH_JWT, SCHOOL_AUTH_ERRORS, SCHOOL_WEB_AUTH } from './constants';
import { SCHOOL_PAYLOAD_SELECT, toSchoolPayload } from './school-payload.util';
import { randomToken } from './utils/crypto.util';
import { SCHOOL_LOGIN_ROLES, parseUserCode } from '../../common/user-code/user-code.policy';
import { LoginLockoutService } from './login-lockout.service';
import {
  normalizeArabicDigits,
  normalizePasswordInput,
} from '../../common/security/password-policy.util';
import { markDirtySchoolTermByStudentAfterCommit } from '../../supervision/reporting/helpers/dirty-snapshot.helper';

/**
 * hash ثابت يُقارن به عند عدم وجود المستخدم، حتى يستغرق الرد نفس زمن bcrypt تقريباً
 * (SR-NUM-002 — تقليل كشف وجود الرقم عبر التوقيت). نفس cost المستخدم في إنشاء الحسابات (10).
 */
const TIMING_DUMMY_HASH = bcrypt.hashSync('asas-timing-equalizer', 10);

type SafeUserPayload = {
  sub: string; // user uuid
  ut: 'ADMIN' | 'TEACHER' | 'STUDENT' | 'PARENT';
  sc: string; // school uuid
  sid: string; // session uuid
  uc: number; // الرقم المدرسي الموحد (إلزامي بعد SRS-SCH-NUM-001)
};

@Injectable()
export class SchoolAuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly sessions: SessionsService,
    private readonly lockout: LoginLockoutService,
  ) { }

  private buildAccessToken(payload: SafeUserPayload): string {
    return this.jwt.sign(payload, {
      expiresIn: SCHOOL_AUTH_JWT.accessTokenTtlSec,
      issuer: SCHOOL_AUTH_JWT.issuer,
      audience: SCHOOL_AUTH_JWT.audience,
    });
  }

  /**
   * تسجيل الدخول بالرقم المدرسي الموحد (SRS-SCH-NUM-001 §4.3)
   *
   * - الهوية تُحدَّد من `code` وحده (فريد على مستوى المنصة)، والمدرسة تُستنتج من حساب المستخدم.
   * - `schoolUuid` (التطبيق الخاص) قيد إضافي فقط: مستخدم مدرسة أخرى ← INVALID_CREDENTIALS.
   * - OWNER مستبعد بالدور (SCHOOL_LOGIN_ROLES).
   * - SR-NUM-002: رسالة واحدة لكل حالات «الرقم غير موجود / كلمة مرور خاطئة / مدرسة غير مطابقة»،
   *   و bcrypt يُنفَّذ دائماً (حتى عند عدم وجود المستخدم) لتقليل فرق التوقيت الكاشف.
   *   حالات الحساب/المدرسة (موقوف) لا تُكشف إلا بعد نجاح كلمة المرور.
   */
  private assertNotReservedWebFingerprint(deviceFingerprint: string) {
    if (
      typeof deviceFingerprint === 'string' &&
      SCHOOL_WEB_AUTH.reservedFingerprintPattern.test(deviceFingerprint.trim())
    ) {
      throw new BadRequestException(SCHOOL_AUTH_ERRORS.RESERVED_DEVICE_FINGERPRINT);
    }
  }

  async login(
    input: {
      schoolUuid?: string;
      identifier: string;
      password: string;
      deviceFingerprint: string;
      deviceType: 'ANDROID' | 'IOS' | 'WEB';
      pushToken?: string;
    },
    context?: { clientIp?: string },
  ) {
    // SRS-WEB-001 v1.2 §3.3 (T-BE-06b): بادئة `web:` محجوزة حصرياً لمسار مصادقة الويب
    this.assertNotReservedWebFingerprint(input.deviceFingerprint);

    const code = parseUserCode(normalizeArabicDigits(input.identifier ?? ''));
    const clientIp = context?.clientIp ?? 'unknown';

    // 🛡️ SEC-NUM-01: فحص القفل المؤقت قبل استعلام user أو bcrypt (مطبّق بالتساوي للموجود وغير الموجود)
    if (code !== null) {
      await this.lockout.assertNotLocked(code, clientIp);
    }

    const user = code === null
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
    const schoolScopeOk = !input.schoolUuid || school?.uuid === input.schoolUuid;

    if (!user || !school || !passwordOk || !schoolScopeOk) {
      // تسجيل الفشل الذري حتى لغير الموجود أو عند عدم تطابق مدرسة التطبيق الخاص (SR-NUM-002)
      if (code !== null) {
        await this.lockout.recordFailedAttempt(code, clientIp);
      }
      throw new UnauthorizedException(SCHOOL_AUTH_ERRORS.INVALID_CREDENTIALS);
    }

    // بعد نجاح كلمة المرور فقط — رسائل حالة واضحة (UX)
    if (!school.isActive) throw new ForbiddenException(SCHOOL_AUTH_ERRORS.SCHOOL_INACTIVE);
    if (!user.isActive) throw new ForbiddenException(SCHOOL_AUTH_ERRORS.USER_INACTIVE);

    // تصفير عداد المحاولات الفاشلة للـ IP الحالي والنطاق العالمي (مع إبقاء حظر IPs مهاجمة أخرى)
    await this.lockout.clearOnSuccess(code!, clientIp);

    // device upsert + session creation بشكل ذري لمنع سباق تعطيل الجهاز أثناء الدخول (SEC-AUTH-06)
    const refreshPlain = randomToken(48);
    const { session } = await this.sessions.upsertDeviceAndCreateSession({
      userId: user.id,
      schoolId: school.id,
      deviceFingerprint: input.deviceFingerprint,
      deviceType: input.deviceType,
      pushToken: input.pushToken,
      refreshTokenPlain: refreshPlain,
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

    const accessToken = this.buildAccessToken({
      sub: user.uuid,
      ut: user.userType as SafeUserPayload['ut'],
      sc: school.uuid,
      sid: session.uuid,
      uc: user.code,
    });

    return {
      accessToken,
      refreshToken: refreshPlain,
      sessionId: session.uuid,
      refreshExpiresAt: session.expiresAt,

      user: {
        uuid: user.uuid,
        userType: user.userType,
        code: user.code,
        displayName: user.displayName ?? user.name, // ✅ لا نرجّع الاسم الرسمي كحقل مستقل
        mustChangePassword: user.mustChangePassword,
      },

      school: toSchoolPayload(school),
    };
  }

  async refresh(input: {
    sessionId: string;
    refreshToken: string;
    deviceFingerprint: string;
    deviceType: 'ANDROID' | 'IOS' | 'WEB';
    pushToken?: string;
  }) {
    // SRS-WEB-001 v1.2 §3.3 (T-BE-06b): بادئة `web:` محجوزة حصرياً لمسار مصادقة الويب
    this.assertNotReservedWebFingerprint(input.deviceFingerprint);

    const rotated = await this.sessions.validateAndRotateRefresh({
      sessionUuid: input.sessionId,
      refreshTokenPlain: input.refreshToken,
      deviceFingerprint: input.deviceFingerprint,
      deviceType: input.deviceType,
      pushToken: input.pushToken,
    });

    // MULTI-ACCOUNT-ARCH-001 (P1-4): استخدام user و school الموثّقَين داخل معاملة التدوير مباشرة
    // لإزالة الاستعلام المزدوج ونافذة TOCTOU بعد التزام المعاملة.
    let user = rotated.user ?? null;
    let school = rotated.school ?? null;

    if (!user || !school) {
      const [fetchedUser, fetchedSchool] = await Promise.all([
        this.prisma.user.findFirst({
          where: { id: rotated.userId, isDeleted: false, isActive: true },
          select: { uuid: true, userType: true, code: true, displayName: true, name: true, schoolId: true, mustChangePassword: true },
        }),
        rotated.schoolId
          ? this.prisma.school.findFirst({
              where: { id: rotated.schoolId },
              select: SCHOOL_PAYLOAD_SELECT,
            })
          : null,
      ]);

      if (!fetchedUser) throw new ForbiddenException(SCHOOL_AUTH_ERRORS.USER_INACTIVE);
      if (!fetchedSchool || fetchedSchool.isDeleted) throw new ForbiddenException(SCHOOL_AUTH_ERRORS.SCHOOL_NOT_FOUND);
      if (!fetchedSchool.isActive) throw new ForbiddenException(SCHOOL_AUTH_ERRORS.SCHOOL_INACTIVE);
      if (fetchedUser.schoolId !== rotated.schoolId) {
        throw new ForbiddenException(SCHOOL_AUTH_ERRORS.INVALID_SESSION);
      }

      user = fetchedUser;
      school = fetchedSchool;
    }

    const accessToken = this.buildAccessToken({
      sub: user.uuid,
      ut: user.userType as any,
      sc: school.uuid,
      sid: rotated.sessionUuid,
      uc: user.code,
    });

    return {
      accessToken,
      refreshToken: rotated.refreshToken,
      sessionId: rotated.sessionUuid,
      refreshExpiresAt: rotated.refreshExpiresAt,
      user: {
        uuid: user.uuid,
        userType: user.userType,
        code: user.code,
        displayName: user.displayName ?? user.name,
        mustChangePassword: user.mustChangePassword,
      },
      school: toSchoolPayload(school),
    };
  }

  async logout(input: { sessionId: string; logoutAll?: boolean; currentUserUuid: string }) {
    // نحتاج userId/schoolId لو logoutAll
    const session = await this.prisma.authSession.findUnique({
      where: { uuid: input.sessionId },
      select: { uuid: true, userId: true, schoolId: true, revokedAt: true, user: { select: { uuid: true } } },
    });

    if (!session) throw new NotFoundException(SCHOOL_AUTH_ERRORS.SESSION_NOT_FOUND);

    // ✅ التحقق من أن الجلسة تخص المستخدم الحالي
    if (session.user.uuid !== input.currentUserUuid) {
      throw new ForbiddenException(SCHOOL_AUTH_ERRORS.NOT_YOUR_SESSION);
    }

    if (input.logoutAll) {
      await this.sessions.revokeAllUserSessions({
        userId: session.userId,
        schoolId: session.schoolId,
        reason: 'LOGOUT',
      });
      return { success: true, logoutAll: true };
    }

    await this.sessions.revokeSession({ sessionUuid: session.uuid, reason: 'LOGOUT' });
    return { success: true, logoutAll: false };
  }

  /**
   * MULTI-ACCOUNT-ARCH-001 (BE-2 / BE-REV-001):
   * إلغاء جلسة عبر Refresh Token (دون الحاجة لـ Access JWT سارٍ)
   */
  async logoutByRefresh(input: {
    sessionId: string;
    refreshToken: string;
    deviceFingerprint: string;
  }) {
    // SRS-WEB-001 v1.2 §3.3 (T-BE-06b): بادئة `web:` محجوزة حصرياً لمسار مصادقة الويب
    this.assertNotReservedWebFingerprint(input.deviceFingerprint);

    return this.sessions.revokeSessionByRefresh({
      sessionUuid: input.sessionId,
      refreshTokenPlain: input.refreshToken,
      deviceFingerprint: input.deviceFingerprint,
    });
  }
}
