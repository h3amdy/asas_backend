// src/supervision/scope/guards/supervision-roles.guard.ts
import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { EffectiveSupervisionRole } from '../supervision-scope.types';

export const SUPERVISION_ROLES_KEY = 'supervision_roles';

export const SupervisionRoles = (...roles: EffectiveSupervisionRole[]) =>
  SetMetadata(SUPERVISION_ROLES_KEY, roles);

@Injectable()
export class SupervisionRolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const requiredRoles = this.reflector.getAllAndOverride<
      EffectiveSupervisionRole[]
    >(SUPERVISION_ROLES_KEY, [context.getHandler(), context.getClass()]);
    if (!requiredRoles || requiredRoles.length === 0) {
      return true;
    }
    const req = context.switchToHttp().getRequest();
    const role: EffectiveSupervisionRole | undefined =
      req?.supervisionActor?.role;
    if (!role || !requiredRoles.includes(role)) {
      throw new ForbiddenException({
        errorCode: 'FORBIDDEN',
        message: 'لا تملك صلاحية تنفيذ هذه العملية',
      });
    }
    return true;
  }
}
