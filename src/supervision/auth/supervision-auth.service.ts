// src/supervision/auth/supervision-auth.service.ts
import {
  BadRequestException,
  Injectable,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Prisma, SupervisionRole } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../../prisma/prisma.service';
import {
  randomToken,
  sha256,
} from '../../school/auth/utils/crypto.util';
import { LoginLockoutService } from '../../school/auth/login-lockout.service';
import { SupervisionLoginDto } from './dto/supervision-login.dto';
import { SupervisionChangePasswordDto } from './dto/supervision-change-password.dto';
import {
  getAbsoluteSessionTtlMs,
  getRefreshReuseGraceWindowMs,
  resolveSessionAbsoluteExpiresAt,
  SUPERVISION_AUTH_ERRORS,
  SUPERVISION_AUTH_JWT,
} from './constants';
import {
  EffectiveSupervisionRole,
  SupervisionAuthenticatedActor,
} from '../scope/supervision-scope.types';
import { SupervisionScopeResolverService } from '../scope/supervision-scope-resolver.service';
import {
  sanitizeAuditPayload,
  SupervisionAuditService,
} from '../audit/supervision-audit.service';

const SUPERVISION_TIMING_DUMMY_HASH = bcrypt.hashSync(
  'asas-supervision-timing-equalizer',
  10,
);

@Injectable()
export class SupervisionAuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly lockout: LoginLockoutService,
    private readonly scopeResolver: SupervisionScopeResolverService,
    @Optional() private readonly audit?: SupervisionAuditService,
  ) {}

  async login(dto: SupervisionLoginDto, context: { clientIp?: string } = {}) {
    const clientIp = context.clientIp ?? 'unknown';
    if (dto.accountKind === 'OFFICIAL') {
      return this.loginOfficial(dto, clientIp);
    }
    return this.loginSchoolPrincipal(dto, clientIp);
  }

  private async loginOfficial(dto: SupervisionLoginDto, clientIp: string) {
    const username = (dto.username ?? '').trim();
    if (!username) {
      throw new BadRequestException('اسم المستخدم مطلوب');
    }
    const lockoutKey = `sup:${username.toLowerCase()}`;
    await this.lockout.assertPlatformNotLocked(lockoutKey, clientIp);

    const user = await this.prisma.supervisionUser.findFirst({
      where: {
        isDeleted: false,
        username: { equals: username, mode: 'insensitive' },
      },
      include: {
        province: { select: { id: true, name: true } },
        district: { select: { id: true, name: true } },
      },
    });

    const isMatch = await bcrypt.compare(
      dto.password,
      user?.passwordHash ?? SUPERVISION_TIMING_DUMMY_HASH,
    );

    if (!user || !isMatch) {
      await this.lockout.recordPlatformFailedAttempt(lockoutKey, clientIp);
      throw new UnauthorizedException({
        errorCode: SUPERVISION_AUTH_ERRORS.INVALID_CREDENTIALS,
        message: 'اسم المستخدم أو كلمة المرور غير صحيحة',
      });
    }

    if (!user.isActive) {
      throw new UnauthorizedException({
        errorCode: SUPERVISION_AUTH_ERRORS.ACCOUNT_DISABLED,
        message: 'تم تعطيل هذا الحساب',
      });
    }

    await this.lockout.clearPlatformOnSuccess(lockoutKey, clientIp);

    const refreshPlain = randomToken(48);
    const csrfToken = randomToken(32);
    const now = new Date();
    const absoluteExpiresAt = new Date(now.getTime() + getAbsoluteSessionTtlMs());
    const expiresAt = new Date(
      Math.min(
        now.getTime() +
          SUPERVISION_AUTH_JWT.refreshTokenTtlDays * 24 * 60 * 60 * 1000,
        absoluteExpiresAt.getTime(),
      ),
    );

    const session = await this.prisma.$transaction(async (tx) => {
      await tx.supervisionUser.update({
        where: { id: user.id },
        data: { lastLoginAt: now },
      });
      return tx.supervisionAuthSession.create({
        data: {
          accountKind: 'OFFICIAL',
          supervisionUserId: user.id,
          refreshTokenHash: sha256(refreshPlain),
          lastSeenAt: now,
          expiresAt,
          absoluteExpiresAt,
        },
      });
    });

    const accessToken = this.buildAccessToken({
      sub: user.uuid,
      sid: session.uuid,
      kind: 'OFFICIAL',
      role: user.role,
      authVer: user.authorizationVersion,
    });

    return {
      accessToken,
      expiresInSeconds: SUPERVISION_AUTH_JWT.accessTokenTtlSec,
      sessionUuid: session.uuid,
      mustChangePassword: user.mustChangePassword,
      actor: {
        accountKind: 'OFFICIAL' as const,
        uuid: user.uuid,
        name: user.name,
        jobTitle: user.jobTitle,
        role: user.role,
        province: user.province,
        district: user.district,
        school: null,
        capabilities: this.buildCapabilities(user.role),
      },
      _cookies: {
        refreshToken: refreshPlain,
        csrfToken,
        expiresAt,
      },
    };
  }

  private async loginSchoolPrincipal(
    dto: SupervisionLoginDto,
    clientIp: string,
  ) {
    const code = dto.schoolCode;
    if (!code || !Number.isInteger(code) || code <= 0) {
      throw new BadRequestException('الرقم المدرسي مطلوب');
    }

    await this.lockout.assertNotLocked(code, clientIp);

    const user = await this.prisma.user.findUnique({
      where: { code },
      include: {
        school: {
          include: {
            districtRef: {
              include: { province: { select: { id: true, name: true } } },
            },
          },
        },
      },
    });

    const isMatch = await bcrypt.compare(
      dto.password,
      user?.passwordHash ?? SUPERVISION_TIMING_DUMMY_HASH,
    );

    if (
      !user ||
      user.isDeleted ||
      user.userType !== 'ADMIN' ||
      !isMatch
    ) {
      await this.lockout.recordFailedAttempt(code, clientIp);
      throw new UnauthorizedException({
        errorCode: SUPERVISION_AUTH_ERRORS.INVALID_CREDENTIALS,
        message: 'الرقم المدرسي أو كلمة المرور غير صحيحة',
      });
    }

    if (!user.isActive) {
      throw new UnauthorizedException({
        errorCode: SUPERVISION_AUTH_ERRORS.ACCOUNT_DISABLED,
        message: 'تم تعطيل حساب مدير المدرسة',
      });
    }

    if (
      !user.schoolId ||
      !user.school ||
      user.school.isDeleted ||
      !user.school.isActive ||
      user.school.isExcludedFromSupervision
    ) {
      throw new UnauthorizedException({
        errorCode: SUPERVISION_AUTH_ERRORS.SCHOOL_EXCLUDED_OR_INACTIVE,
        message: 'المدرسة غير نشطة أو مستبعدة من بوابة التقارير الإشرافية',
      });
    }

    await this.lockout.clearOnSuccess(code, clientIp);

    const refreshPlain = randomToken(48);
    const csrfToken = randomToken(32);
    const now = new Date();
    const absoluteExpiresAt = new Date(now.getTime() + getAbsoluteSessionTtlMs());
    const expiresAt = new Date(
      Math.min(
        now.getTime() +
          SUPERVISION_AUTH_JWT.refreshTokenTtlDays * 24 * 60 * 60 * 1000,
        absoluteExpiresAt.getTime(),
      ),
    );

    // التحقق المعاملاتي الصارم من ربط مدير المدرسة بمدرسته قبل إنشاء الجلسة (محمي أيضاً بـ FK مركّب)
    const session = await this.prisma.$transaction(async (tx) => {
      const freshUser = await tx.user.findFirst({
        where: {
          id: user.id,
          schoolId: user.schoolId,
          userType: 'ADMIN',
          isActive: true,
          isDeleted: false,
        },
        select: { id: true, schoolId: true },
      });
      if (!freshUser || !freshUser.schoolId) {
        throw new UnauthorizedException({
          errorCode: SUPERVISION_AUTH_ERRORS.ACCOUNT_DISABLED,
          message: 'حساب مدير المدرسة لم يعد مخولاً',
        });
      }
      const freshSchool = await tx.school.findFirst({
        where: {
          id: freshUser.schoolId,
          isActive: true,
          isDeleted: false,
          isExcludedFromSupervision: false,
        },
        select: { id: true },
      });
      if (!freshSchool) {
        throw new UnauthorizedException({
          errorCode: SUPERVISION_AUTH_ERRORS.SCHOOL_EXCLUDED_OR_INACTIVE,
          message: 'المدرسة غير نشطة أو مستبعدة من التقارير الإشرافية',
        });
      }
      await tx.user.update({
        where: { id: freshUser.id },
        data: { lastLoginAt: now },
      });
      return tx.supervisionAuthSession.create({
        data: {
          accountKind: 'SCHOOL_PRINCIPAL',
          schoolUserId: freshUser.id,
          schoolId: freshSchool.id,
          refreshTokenHash: sha256(refreshPlain),
          lastSeenAt: now,
          expiresAt,
          absoluteExpiresAt,
        },
      });
    });

    const accessToken = this.buildAccessToken({
      sub: user.uuid,
      sid: session.uuid,
      kind: 'SCHOOL_PRINCIPAL',
      role: 'SCHOOL_REPORT_VIEWER',
      authVer: 1,
    });

    return {
      accessToken,
      expiresInSeconds: SUPERVISION_AUTH_JWT.accessTokenTtlSec,
      sessionUuid: session.uuid,
      mustChangePassword: user.mustChangePassword,
      actor: {
        accountKind: 'SCHOOL_PRINCIPAL' as const,
        uuid: user.uuid,
        name: user.name,
        jobTitle: 'مدير المدرسة',
        role: 'SCHOOL_REPORT_VIEWER' as EffectiveSupervisionRole,
        province: user.school.districtRef?.province ?? null,
        district: user.school.districtRef
          ? { id: user.school.districtRef.id, name: user.school.districtRef.name }
          : null,
        school: {
          uuid: user.school.uuid,
          name: user.school.name,
          schoolCode: user.school.schoolCode,
        },
        capabilities: this.buildCapabilities('SCHOOL_REPORT_VIEWER'),
      },
      _cookies: {
        refreshToken: refreshPlain,
        csrfToken,
        expiresAt,
      },
    };
  }

  async refresh(refreshTokenPlain: string | undefined) {
    if (!refreshTokenPlain || !refreshTokenPlain.trim()) {
      throw new UnauthorizedException({
        errorCode: SUPERVISION_AUTH_ERRORS.REFRESH_TOKEN_MISSING,
        message: 'رمز التجديد مفقود',
      });
    }

    const tokenHash = sha256(refreshTokenPlain.trim());
    const now = new Date();
    const newRefreshPlain = randomToken(48);
    const newRefreshHash = sha256(newRefreshPlain);
    const newCsrfToken = randomToken(32);
    const newExpiresAt = new Date(
      now.getTime() +
        SUPERVISION_AUTH_JWT.refreshTokenTtlDays * 24 * 60 * 60 * 1000,
    );

    type RefreshTxResult =
      | {
          outcome: 'ROTATED';
          sessionUuid: string;
          accountKind: 'OFFICIAL' | 'SCHOOL_PRINCIPAL';
          sub: string;
          role: EffectiveSupervisionRole;
          authVer: number;
          mustChangePassword: boolean;
          expiresAt: Date;
        }
      | { outcome: 'REUSE_WITHIN_GRACE' }
      | { outcome: 'REUSE_REVOKED' }
      | { outcome: 'SESSION_REVOKED'; message: string }
      | { outcome: 'SESSION_EXPIRED'; message: string }
      | { outcome: 'ACCOUNT_DISABLED'; message: string }
      | { outcome: 'SCHOOL_EXCLUDED_OR_INACTIVE'; message: string };

    // مهم: نعيد نتيجة تمييزية بدلاً من رمي الاستثناء داخل $transaction حتى لا تتراجع قاعدة البيانات
    // عن إبطال الجلسة المخترقة أو عن كتابة حدث التدقيق عند كشف إعادة استخدام refreshToken.
    const txResult = await this.prisma.$transaction<RefreshTxResult>(
      async (tx) => {
        const session = await tx.supervisionAuthSession.findUnique({
          where: { refreshTokenHash: tokenHash },
          include: {
            supervisionUser: true,
            schoolUser: true,
            school: true,
          },
        });

        if (!session) {
          const prevSession = await tx.supervisionAuthSession.findFirst({
            where: { previousRefreshTokenHash: tokenHash },
            include: {
              supervisionUser: true,
              schoolUser: true,
              school: {
                include: {
                  districtRef: { select: { id: true, provinceId: true } },
                },
              },
            },
          });

          if (!prevSession || prevSession.revokedAt !== null) {
            return {
              outcome: 'SESSION_REVOKED',
              message: 'الجلسة مبطلة أو غير صالحة',
            };
          }

          const graceMs = getRefreshReuseGraceWindowMs();
          const elapsedMs = prevSession.rotatedAt
            ? now.getTime() - prevSession.rotatedAt.getTime()
            : Number.POSITIVE_INFINITY;

          if (
            prevSession.rotatedAt &&
            elapsedMs >= 0 &&
            elapsedMs <= graceMs
          ) {
            return { outcome: 'REUSE_WITHIN_GRACE' };
          }

          await tx.supervisionAuthSession.updateMany({
            where: { id: prevSession.id, revokedAt: null },
            data: {
              revokedAt: now,
              revokeReason: 'TOKEN_REUSE_DETECTED',
            },
          });

          await this.recordRefreshReuseAuditTx(
            tx,
            prevSession,
            elapsedMs,
            graceMs,
          );
          return { outcome: 'REUSE_REVOKED' };
        }

        if (session.revokedAt !== null) {
          return {
            outcome: 'SESSION_REVOKED',
            message: 'الجلسة مبطلة أو غير صالحة',
          };
        }
        if (session.expiresAt <= now) {
          return {
            outcome: 'SESSION_EXPIRED',
            message: 'انتهت صلاحية الجلسة',
          };
        }

        const effectiveAbsoluteExpiresAt =
          resolveSessionAbsoluteExpiresAt(session);
        if (effectiveAbsoluteExpiresAt <= now) {
          return {
            outcome: 'SESSION_EXPIRED',
            message: 'انتهت المدة القصوى للجلسة، يرجى تسجيل الدخول مجدداً',
          };
        }

        let sub: string;
        let role: EffectiveSupervisionRole;
        let authVer: number;
        let mustChangePassword: boolean;

        if (session.accountKind === 'OFFICIAL') {
          const user = session.supervisionUser;
          if (!user || user.isDeleted || !user.isActive) {
            return {
              outcome: 'ACCOUNT_DISABLED',
              message: 'الحساب غير نشط',
            };
          }
          sub = user.uuid;
          role = user.role;
          authVer = user.authorizationVersion;
          mustChangePassword = user.mustChangePassword;
        } else {
          const user = session.schoolUser;
          const school = session.school;
          if (
            !user ||
            !school ||
            user.isDeleted ||
            !user.isActive ||
            user.userType !== 'ADMIN' ||
            user.schoolId !== session.schoolId
          ) {
            return {
              outcome: 'ACCOUNT_DISABLED',
              message: 'حساب مدير المدرسة غير نشط',
            };
          }
          if (
            school.isDeleted ||
            !school.isActive ||
            school.isExcludedFromSupervision
          ) {
            return {
              outcome: 'SCHOOL_EXCLUDED_OR_INACTIVE',
              message: 'المدرسة غير نشطة أو مستبعدة',
            };
          }
          sub = user.uuid;
          role = 'SCHOOL_REPORT_VIEWER';
          authVer = 1;
          mustChangePassword = user.mustChangePassword;
        }

        const clampedExpiresAt = new Date(
          Math.min(newExpiresAt.getTime(), effectiveAbsoluteExpiresAt.getTime()),
        );

        // تدوير ذري يمنع إعادة استخدام نفس refreshToken بالتوازي مع حفظ السابق لكشف السرقة بعد نافذة السماح
        const updated = await tx.supervisionAuthSession.updateMany({
          where: {
            id: session.id,
            refreshTokenHash: tokenHash,
            revokedAt: null,
          },
          data: {
            previousRefreshTokenHash: tokenHash,
            rotatedAt: now,
            refreshTokenHash: newRefreshHash,
            lastSeenAt: now,
            expiresAt: clampedExpiresAt,
            ...(session.absoluteExpiresAt === null
              ? { absoluteExpiresAt: effectiveAbsoluteExpiresAt }
              : {}),
          },
        });
        if (updated.count !== 1) {
          return { outcome: 'REUSE_WITHIN_GRACE' };
        }

        return {
          outcome: 'ROTATED',
          sessionUuid: session.uuid,
          accountKind: session.accountKind,
          sub,
          role,
          authVer,
          mustChangePassword,
          expiresAt: clampedExpiresAt,
        };
      },
    );

    if (txResult.outcome === 'REUSE_REVOKED') {
      throw new UnauthorizedException({
        errorCode: SUPERVISION_AUTH_ERRORS.REFRESH_TOKEN_REUSE_DETECTED,
        message:
          'تم رصد محاولة إعادة استخدام رمز جلسة قديم وتم إبطال الجلسة فوراً لأسباب أمنية',
      });
    }
    if (txResult.outcome === 'REUSE_WITHIN_GRACE') {
      throw new UnauthorizedException({
        errorCode: SUPERVISION_AUTH_ERRORS.SESSION_REVOKED,
        message: 'تم تدوير الجلسة مسبقاً',
      });
    }
    if (txResult.outcome !== 'ROTATED') {
      throw new UnauthorizedException({
        errorCode: SUPERVISION_AUTH_ERRORS[txResult.outcome],
        message: txResult.message,
      });
    }

    const accessToken = this.buildAccessToken({
      sub: txResult.sub,
      sid: txResult.sessionUuid,
      kind: txResult.accountKind,
      role: txResult.role,
      authVer: txResult.authVer,
    });

    return {
      accessToken,
      expiresInSeconds: SUPERVISION_AUTH_JWT.accessTokenTtlSec,
      sessionUuid: txResult.sessionUuid,
      mustChangePassword: txResult.mustChangePassword,
      _cookies: {
        refreshToken: newRefreshPlain,
        csrfToken: newCsrfToken,
        expiresAt: txResult.expiresAt,
      },
    };
  }

  private async recordRefreshReuseAuditTx(
    tx: Prisma.TransactionClient,
    session: {
      uuid: string;
      accountKind: 'OFFICIAL' | 'SCHOOL_PRINCIPAL';
      supervisionUserId: number | null;
      schoolUserId: number | null;
      schoolId: number | null;
      supervisionUser: {
        role: SupervisionRole;
        provinceId: number;
        districtId: number | null;
      } | null;
      school: {
        districtRef: { id: number; provinceId: number } | null;
      } | null;
    },
    elapsedMs: number,
    graceMs: number,
  ) {
    const actorType =
      session.accountKind === 'OFFICIAL'
        ? ('SUPERVISION_USER' as const)
        : ('SCHOOL_PRINCIPAL' as const);
    const actorId = session.supervisionUserId ?? session.schoolUserId ?? 0;
    const provinceId =
      session.accountKind === 'OFFICIAL'
        ? (session.supervisionUser?.provinceId ?? null)
        : (session.school?.districtRef?.provinceId ?? null);
    const districtId =
      session.accountKind === 'OFFICIAL'
        ? (session.supervisionUser?.districtId ?? null)
        : (session.school?.districtRef?.id ?? null);
    const payload = {
      actorType,
      actorId,
      actorRoleAtEvent: session.supervisionUser?.role ?? null,
      action: 'REFRESH_TOKEN_REUSE_DETECTED',
      targetType: 'SUPERVISION_AUTH_SESSION',
      targetId: session.uuid,
      provinceId,
      districtId,
      schoolId: session.schoolId ?? null,
      result: 'DENIED' as const,
      reasonCode: 'REFRESH_TOKEN_REUSE_DETECTED',
      afterSafe: {
        accountKind: session.accountKind,
        elapsedSinceRotationMs: Number.isFinite(elapsedMs)
          ? Math.round(elapsedMs)
          : null,
        graceWindowMs: graceMs,
        sessionRevoked: true,
      },
    };

    if (this.audit) {
      await this.audit.recordTx(tx, payload);
      return;
    }

    await tx.supervisionAuditEvent.create({
      data: {
        actorType: payload.actorType,
        actorId: payload.actorId,
        actorRoleAtEvent: payload.actorRoleAtEvent,
        action: payload.action,
        targetType: payload.targetType,
        targetId: payload.targetId,
        provinceId: payload.provinceId,
        districtId: payload.districtId,
        schoolId: payload.schoolId,
        result: payload.result,
        reasonCode: payload.reasonCode,
        beforeSafe: Prisma.JsonNull,
        afterSafe: sanitizeAuditPayload(payload.afterSafe) ?? Prisma.JsonNull,
      },
    });
  }

  async logout(actor: SupervisionAuthenticatedActor) {
    await this.prisma.supervisionAuthSession.updateMany({
      where: {
        uuid: actor.sessionUuid,
        revokedAt: null,
      },
      data: {
        revokedAt: new Date(),
        revokeReason: 'LOGOUT',
      },
    });
    return { message: 'تم تسجيل الخروج بنجاح' };
  }

  /**
   * تغيير كلمة المرور الذاتي:
   *  - للمسؤول الإشرافي: يحدّث supervision_users ويبطل الجلسات الإشرافية الأخرى.
   *  - لمدير المدرسة (قرار C-02 أ المعتمد): يحدّث users ويبطل جلسات تطبيق المدرسة (auth_sessions)
   *    وجلسات بوابة الإشراف الأخرى (supervision_auth_sessions) معاً في معاملة ذرية واحدة.
   */
  async changePassword(
    actor: SupervisionAuthenticatedActor,
    dto: SupervisionChangePasswordDto,
  ) {
    if (dto.newPassword !== dto.newPassword.trim()) {
      throw new BadRequestException({
        errorCode: SUPERVISION_AUTH_ERRORS.PASSWORD_TOO_WEAK,
        message: 'لا يُسمح بمسافات في بداية أو نهاية كلمة المرور الجديدة',
      });
    }
    const newPassword = dto.newPassword;
    if (newPassword.length < 8) {
      throw new BadRequestException({
        errorCode: SUPERVISION_AUTH_ERRORS.PASSWORD_TOO_WEAK,
        message: 'يجب أن لا تقل كلمة المرور الجديدة عن 8 أحرف',
      });
    }
    if (newPassword === dto.currentPassword) {
      throw new BadRequestException({
        errorCode: SUPERVISION_AUTH_ERRORS.PASSWORD_SAME_AS_OLD,
        message: 'يجب أن تختلف كلمة المرور الجديدة عن الحالية',
      });
    }

    const now = new Date();
    const newHash = await bcrypt.hash(newPassword, 10);

    if (actor.accountKind === 'OFFICIAL') {
      const user = await this.prisma.supervisionUser.findUnique({
        where: { id: actor.userId },
      });
      if (!user || user.isDeleted || !user.isActive) {
        throw new UnauthorizedException({
          errorCode: SUPERVISION_AUTH_ERRORS.ACCOUNT_DISABLED,
          message: 'الحساب غير نشط',
        });
      }
      const match = await bcrypt.compare(dto.currentPassword, user.passwordHash);
      if (!match) {
        throw new UnauthorizedException({
          errorCode: SUPERVISION_AUTH_ERRORS.OLD_PASSWORD_WRONG,
          message: 'كلمة المرور الحالية غير صحيحة',
        });
      }

      const revokedCount = await this.prisma.$transaction(async (tx) => {
        await tx.supervisionUser.update({
          where: { id: user.id },
          data: {
            passwordHash: newHash,
            mustChangePassword: false,
            passwordChangedAt: now,
          },
        });
        const revoked = await tx.supervisionAuthSession.updateMany({
          where: {
            supervisionUserId: user.id,
            revokedAt: null,
            uuid: { not: actor.sessionUuid },
          },
          data: {
            revokedAt: now,
            revokeReason: 'PASSWORD_CHANGED',
          },
        });
        return revoked.count;
      });

      const accessToken = this.buildAccessToken({
        sub: user.uuid,
        sid: actor.sessionUuid,
        kind: 'OFFICIAL',
        role: user.role,
        authVer: user.authorizationVersion,
      });

      return {
        message: 'تم تغيير كلمة المرور بنجاح',
        accessToken,
        expiresInSeconds: SUPERVISION_AUTH_JWT.accessTokenTtlSec,
        mustChangePassword: false,
        revokedSupervisionSessionsCount: revokedCount,
      };
    }

    // SCHOOL_PRINCIPAL — قرار C-02 (أ)
    const schoolUser = await this.prisma.user.findUnique({
      where: { id: actor.userId },
    });
    if (
      !schoolUser ||
      schoolUser.isDeleted ||
      !schoolUser.isActive ||
      schoolUser.userType !== 'ADMIN'
    ) {
      throw new UnauthorizedException({
        errorCode: SUPERVISION_AUTH_ERRORS.ACCOUNT_DISABLED,
        message: 'حساب مدير المدرسة غير نشط',
      });
    }
    const match = await bcrypt.compare(
      dto.currentPassword,
      schoolUser.passwordHash,
    );
    if (!match) {
      throw new UnauthorizedException({
        errorCode: SUPERVISION_AUTH_ERRORS.OLD_PASSWORD_WRONG,
        message: 'كلمة المرور الحالية غير صحيحة',
      });
    }

    const { revokedSchoolSessions, revokedSupervisionSessions } =
      await this.prisma.$transaction(async (tx) => {
        await tx.user.update({
          where: { id: schoolUser.id },
          data: {
            passwordHash: newHash,
            mustChangePassword: false,
            passwordChangedAt: now,
          },
        });
        const schoolSessions = await tx.authSession.updateMany({
          where: { userId: schoolUser.id, revokedAt: null },
          data: { revokedAt: now, revokeReason: 'PASSWORD_CHANGED' },
        });
        const supervisionSessions = await tx.supervisionAuthSession.updateMany({
          where: {
            schoolUserId: schoolUser.id,
            revokedAt: null,
            uuid: { not: actor.sessionUuid },
          },
          data: { revokedAt: now, revokeReason: 'PASSWORD_CHANGED' },
        });
        await tx.userDevice.updateMany({
          where: { userId: schoolUser.id, pushToken: { not: null } },
          data: { pushToken: null },
        });
        return {
          revokedSchoolSessions: schoolSessions.count,
          revokedSupervisionSessions: supervisionSessions.count,
        };
      });

    const accessToken = this.buildAccessToken({
      sub: schoolUser.uuid,
      sid: actor.sessionUuid,
      kind: 'SCHOOL_PRINCIPAL',
      role: 'SCHOOL_REPORT_VIEWER',
      authVer: 1,
    });

    return {
      message:
        'تم تغيير كلمة المرور وإبطال جلسات تطبيق المدرسة وبوابة الإشراف الأخرى بنجاح',
      accessToken,
      expiresInSeconds: SUPERVISION_AUTH_JWT.accessTokenTtlSec,
      mustChangePassword: false,
      revokedSchoolSessionsCount: revokedSchoolSessions,
      revokedSupervisionSessionsCount: revokedSupervisionSessions,
    };
  }

  async getMe(actor: SupervisionAuthenticatedActor) {
    const scope = await this.scopeResolver.resolveScope(actor);

    const isSupervisorAllSubjects =
      actor.role !== 'SUPERVISOR' ||
      scope.supervisorAssignments.some(
        (a) => a.subjectScopeMode === 'ALL_SUBJECTS',
      );
    const supervisorUnionSubjectIds = Array.from(
      new Set(
        scope.supervisorAssignments.flatMap((a) => a.subjectDictionaryIds),
      ),
    );
    const isSupervisorSubjectRestricted =
      actor.role === 'SUPERVISOR' && !isSupervisorAllSubjects;
    const isSupervisorTeacherRestricted =
      actor.role === 'SUPERVISOR' &&
      !scope.supervisorAssignments.some(
        (a) => a.teacherScopeMode === 'ALL_TEACHERS',
      );

    const [province, district, school, districtsInScope, subjectDictionaries] =
      await Promise.all([
        scope.provinceId
          ? this.prisma.province.findUnique({
              where: { id: scope.provinceId },
              select: { id: true, name: true },
            })
          : null,
        scope.districtId
          ? this.prisma.district.findUnique({
              where: { id: scope.districtId },
              select: { id: true, name: true },
            })
          : null,
        actor.schoolId
          ? this.prisma.school.findUnique({
              where: { id: actor.schoolId },
              select: { id: true, uuid: true, name: true, schoolCode: true },
            })
          : null,
        scope.provinceId &&
        (actor.role === 'PROVINCE_EDUCATION_DIRECTOR' ||
          actor.role === 'PROVINCE_REPORT_VIEWER' ||
          actor.role === 'PROVINCE_GUIDANCE_DIRECTOR')
          ? this.prisma.district.findMany({
              where: { provinceId: scope.provinceId },
              select: { id: true, name: true },
              orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
            })
          : [],
        this.prisma.subjectDictionary.findMany({
          where: {
            isDeleted: false,
            isActive: true,
            ...(isSupervisorSubjectRestricted
              ? { id: { in: supervisorUnionSubjectIds } }
              : {}),
          },
          select: {
            id: true,
            defaultName: true,
            gradeDictionaryId: true,
            gradeDictionary: { select: { defaultName: true } },
          },
          orderBy: [
            { gradeDictionary: { sortOrder: 'asc' } },
            { sortOrder: 'asc' },
            { defaultName: 'asc' },
          ],
        }),
      ]);

    const formattedSubjectDictionaries = subjectDictionaries.map((s) => ({
      id: s.id,
      defaultName: s.defaultName,
      gradeDictionaryId: s.gradeDictionaryId,
      gradeName: s.gradeDictionary?.defaultName ?? null,
    }));

    return {
      actor: {
        accountKind: actor.accountKind,
        uuid: actor.userUuid,
        name: actor.name,
        jobTitle: actor.jobTitle,
        role: actor.role,
        mustChangePassword: actor.mustChangePassword,
        province,
        district,
        school,
        capabilities: this.buildCapabilities(actor.role),
      },
      scopeSummary: {
        allowedSchoolsCount: scope.allowedSchoolIds.length,
        isSubjectRestricted: isSupervisorSubjectRestricted,
        isTeacherRestricted: isSupervisorTeacherRestricted,
      },
      filterOptions: {
        districts: districtsInScope,
        subjectDictionaries: formattedSubjectDictionaries,
      },
    };
  }

  private buildAccessToken(payload: {
    sub: string;
    sid: string;
    kind: 'OFFICIAL' | 'SCHOOL_PRINCIPAL';
    role: string;
    authVer: number;
  }): string {
    return this.jwtService.sign(payload, {
      expiresIn: SUPERVISION_AUTH_JWT.accessTokenTtlSec,
      issuer: SUPERVISION_AUTH_JWT.issuer,
      audience: SUPERVISION_AUTH_JWT.audience,
    });
  }

  private buildCapabilities(role: EffectiveSupervisionRole) {
    return {
      canManageSupervisors: role === 'PROVINCE_GUIDANCE_DIRECTOR',
      canManageProvinceOfficials: role === 'PROVINCE_EDUCATION_DIRECTOR',
      canViewGuidanceAudit: role === 'PROVINCE_GUIDANCE_DIRECTOR',
      canCompareSchools: role !== 'SCHOOL_REPORT_VIEWER',
      canPreviewLessons: true,
      canExportPdf: true,
    };
  }
}
