// src/supervision/auth/guards/supervision-jwt-auth.guard.ts
import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  resolveSessionAbsoluteExpiresAt,
  SUPERVISION_AUTH_ERRORS,
  SUPERVISION_AUTH_JWT,
} from '../constants';
import { SupervisionAuthenticatedActor } from '../../scope/supervision-scope.types';

export const ALLOW_WHEN_PASSWORD_CHANGE_REQUIRED_KEY =
  'supervision_allow_when_password_change_required';

export const AllowWhenPasswordChangeRequired = () =>
  SetMetadata(ALLOW_WHEN_PASSWORD_CHANGE_REQUIRED_KEY, true);

export interface SupervisionJwtPayload {
  sub: string;
  sid: string;
  kind: 'OFFICIAL' | 'SCHOOL_PRINCIPAL';
  role: string;
  authVer: number;
  iat?: number;
}

@Injectable()
export class SupervisionJwtAuthGuard implements CanActivate {
  constructor(
    private readonly jwtService: JwtService,
    private readonly prisma: PrismaService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const authHeader = String(req.headers?.authorization || '');
    if (!authHeader.startsWith('Bearer ')) {
      throw new UnauthorizedException({
        errorCode: SUPERVISION_AUTH_ERRORS.INVALID_CREDENTIALS,
        message: 'رمز المصادقة مفقود',
      });
    }

    const token = authHeader.slice(7).trim();
    let payload: SupervisionJwtPayload;
    try {
      payload = await this.jwtService.verifyAsync<SupervisionJwtPayload>(
        token,
        {
          issuer: SUPERVISION_AUTH_JWT.issuer,
          audience: SUPERVISION_AUTH_JWT.audience,
        },
      );
    } catch {
      throw new UnauthorizedException({
        errorCode: SUPERVISION_AUTH_ERRORS.INVALID_CREDENTIALS,
        message: 'رمز المصادقة غير صالح أو منتهي الصلاحية',
      });
    }

    if (!payload?.sub || !payload?.sid || !payload?.kind) {
      throw new UnauthorizedException({
        errorCode: SUPERVISION_AUTH_ERRORS.INVALID_CREDENTIALS,
        message: 'حمولة التوكن غير صالحة',
      });
    }

    const session = await this.prisma.supervisionAuthSession.findUnique({
      where: { uuid: payload.sid },
      include: {
        supervisionUser: true,
        schoolUser: true,
        school: true,
      },
    });

    const now = new Date();
    if (!session || session.revokedAt !== null) {
      throw new UnauthorizedException({
        errorCode: SUPERVISION_AUTH_ERRORS.SESSION_REVOKED,
        message: 'تم إبطال الجلسة، يرجى تسجيل الدخول مجدداً',
      });
    }
    if (session.expiresAt <= now) {
      throw new UnauthorizedException({
        errorCode: SUPERVISION_AUTH_ERRORS.SESSION_EXPIRED,
        message: 'انتهت صلاحية الجلسة',
      });
    }
    if (resolveSessionAbsoluteExpiresAt(session) <= now) {
      throw new UnauthorizedException({
        errorCode: SUPERVISION_AUTH_ERRORS.SESSION_EXPIRED,
        message: 'انتهت المدة القصوى للجلسة، يرجى تسجيل الدخول مجدداً',
      });
    }
    if (session.accountKind !== payload.kind) {
      throw new UnauthorizedException({
        errorCode: SUPERVISION_AUTH_ERRORS.SESSION_REVOKED,
        message: 'تعارض نوع الجلسة',
      });
    }

    const tokenIssuedAtMs = (payload.iat ?? 0) * 1000;
    let actor: SupervisionAuthenticatedActor;

    if (session.accountKind === 'OFFICIAL') {
      const user = session.supervisionUser;
      if (
        !user ||
        user.uuid !== payload.sub ||
        user.isDeleted ||
        !user.isActive
      ) {
        throw new UnauthorizedException({
          errorCode: SUPERVISION_AUTH_ERRORS.ACCOUNT_DISABLED,
          message: 'الحساب غير نشط أو محذوف',
        });
      }
      if (user.authorizationVersion !== payload.authVer) {
        throw new UnauthorizedException({
          errorCode: SUPERVISION_AUTH_ERRORS.AUTH_VERSION_MISMATCH,
          message: 'تم تحديث صلاحيات الحساب، يرجى تسجيل الدخول مجدداً',
        });
      }
      if (
        user.passwordChangedAt &&
        tokenIssuedAtMs > 0 &&
        user.passwordChangedAt.getTime() > tokenIssuedAtMs + 1000
      ) {
        throw new UnauthorizedException({
          errorCode: SUPERVISION_AUTH_ERRORS.SESSION_REVOKED,
          message: 'تم تغيير كلمة المرور، يرجى تسجيل الدخول مجدداً',
        });
      }

      actor = {
        accountKind: 'OFFICIAL',
        sessionUuid: session.uuid,
        userId: user.id,
        userUuid: user.uuid,
        role: user.role,
        name: user.name,
        jobTitle: user.jobTitle,
        mustChangePassword: user.mustChangePassword,
        provinceId: user.provinceId,
        districtId: user.districtId,
        schoolId: null,
        schoolUuid: null,
        authorizationVersion: user.authorizationVersion,
      };
    } else {
      const user = session.schoolUser;
      const school = session.school;
      if (
        !user ||
        !school ||
        user.uuid !== payload.sub ||
        user.isDeleted ||
        !user.isActive ||
        user.userType !== 'ADMIN' ||
        user.schoolId !== session.schoolId
      ) {
        throw new UnauthorizedException({
          errorCode: SUPERVISION_AUTH_ERRORS.ACCOUNT_DISABLED,
          message: 'حساب مدير المدرسة غير نشط أو لم يعد مخولاً',
        });
      }
      if (
        school.isDeleted ||
        !school.isActive ||
        school.isExcludedFromSupervision
      ) {
        throw new UnauthorizedException({
          errorCode: SUPERVISION_AUTH_ERRORS.SCHOOL_EXCLUDED_OR_INACTIVE,
          message: 'المدرسة غير نشطة أو مستبعدة من التقارير الإشرافية',
        });
      }
      if (
        user.passwordChangedAt &&
        tokenIssuedAtMs > 0 &&
        user.passwordChangedAt.getTime() > tokenIssuedAtMs + 1000
      ) {
        throw new UnauthorizedException({
          errorCode: SUPERVISION_AUTH_ERRORS.SESSION_REVOKED,
          message: 'تم تغيير كلمة المرور، يرجى تسجيل الدخول مجدداً',
        });
      }

      actor = {
        accountKind: 'SCHOOL_PRINCIPAL',
        sessionUuid: session.uuid,
        userId: user.id,
        userUuid: user.uuid,
        role: 'SCHOOL_REPORT_VIEWER',
        name: user.name,
        jobTitle: 'مدير المدرسة',
        mustChangePassword: user.mustChangePassword,
        provinceId: null,
        districtId: school.districtId,
        schoolId: school.id,
        schoolUuid: school.uuid,
        authorizationVersion: 1,
      };
    }

    const allowWithMustChange = this.reflector.getAllAndOverride<boolean>(
      ALLOW_WHEN_PASSWORD_CHANGE_REQUIRED_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (actor.mustChangePassword && !allowWithMustChange) {
      throw new ForbiddenException({
        errorCode: SUPERVISION_AUTH_ERRORS.PASSWORD_CHANGE_REQUIRED,
        message: 'يجب تغيير كلمة المرور المؤقتة قبل متابعة استخدام النظام',
      });
    }

    req.supervisionActor = actor;
    return true;
  }
}
