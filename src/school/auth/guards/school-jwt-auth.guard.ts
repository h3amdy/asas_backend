// src/school/auth/guards/school-jwt-auth.guard.ts
import {
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Optional,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';
import { SCHOOL_AUTH_ERRORS } from '../constants';
import { ALLOW_WHEN_PASSWORD_CHANGE_REQUIRED_KEY } from '../decorators/allow-when-password-change-required.decorator';

@Injectable()
export class SchoolJwtAuthGuard extends AuthGuard('school-jwt') {
  constructor(@Optional() private readonly reflector?: Reflector) {
    super();
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const ok = (await super.canActivate(context)) as boolean;
    if (!ok) return false;

    const req = context.switchToHttp().getRequest();
    const user = req?.user;

    // فرض mustChangePassword على جلسات الويب فقط لحين إضافة شاشة التغيير الإلزامي في Flutter
    if (user?.mustChangePassword === true && user?.deviceType === 'WEB') {
      const allowWithMustChange =
        this.reflector?.getAllAndOverride<boolean>(
          ALLOW_WHEN_PASSWORD_CHANGE_REQUIRED_KEY,
          [context.getHandler(), context.getClass()],
        ) ?? false;
      if (!allowWithMustChange) {
        throw new ForbiddenException({
          errorCode: SCHOOL_AUTH_ERRORS.PASSWORD_CHANGE_REQUIRED,
          message: SCHOOL_AUTH_ERRORS.PASSWORD_CHANGE_REQUIRED,
        });
      }
    }

    return true;
  }
}
