// src/supervision/auth/guards/supervision-csrf.guard.ts
import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import type { Request } from 'express';
import { assertSupervisionCsrfAndOrigin } from '../utils/cookie-csrf.util';

@Injectable()
export class SupervisionCsrfGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request>();
    assertSupervisionCsrfAndOrigin(req);
    return true;
  }
}
