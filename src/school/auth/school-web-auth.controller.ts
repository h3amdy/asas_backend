// src/school/auth/school-web-auth.controller.ts
import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  Param,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { SchoolContextGuard } from '../common/guards/school-context.guard';
import { SCHOOL_AUTH_ERRORS, SCHOOL_WEB_AUTH } from './constants';
import { SchoolWebLoginDto } from './dto/school-web-login.dto';
import { SchoolWebLogoutDto } from './dto/school-web-logout.dto';
import { SchoolJwtAuthGuard } from './guards/school-jwt-auth.guard';
import { LoginLockoutException } from './login-lockout.service';
import { SchoolWebAuthService } from './school-web-auth.service';
import {
  assertSchoolWebCsrfAndOrigin,
  clearSchoolWebAuthCookies,
  isSchoolWebSecureCookieEnv,
  parseCookieHeader,
  parseRefreshCookieValue,
  setSchoolWebAuthCookies,
} from './utils/school-web-cookie-csrf.util';

/**
 * متحكم مصادقة الويب لمنصة المدارس (SRS-WEB-001 v1.2 §3.2 & §4.1)
 * - منفصل تماماً عن مسارات Flutter (`/school/auth/*`).
 * - يعتمد `sch_rt` (HttpOnly Host-Only) + `__Host-sch_csrf` (في HTTPS) + In-Memory Bearer Access Token.
 */
@Controller('school/auth/web')
export class SchoolWebAuthController {
  constructor(private readonly webAuth: SchoolWebAuthService) {}

  @Post('login')
  @HttpCode(200)
  @UseGuards(ThrottlerGuard)
  @Throttle({
    short: { ttl: 60000, limit: 10 },
    long: { ttl: 3600000, limit: 100 },
  })
  async login(
    @Body() dto: SchoolWebLoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const clientIp = req?.ip ?? req?.socket?.remoteAddress ?? 'unknown';
    try {
      const result = await this.webAuth.login(dto, {
        clientIp,
        hostHeader: req?.headers?.host,
      });
      const secure = isSchoolWebSecureCookieEnv(req);
      setSchoolWebAuthCookies(
        res,
        result.session.uuid,
        result.refreshToken,
        result.csrfToken,
        result.refreshExpiresAt,
        secure,
      );

      // لا نعيد refreshToken أو csrfToken في جسم الاستجابة (الأول HttpOnly والثاني يُقرأ من كوكي CSRF)
      return {
        accessToken: result.accessToken,
        expiresIn: result.expiresIn,
        session: result.session,
        user: result.user,
        school: result.school,
        mustChangePassword: result.user.mustChangePassword,
      };
    } catch (err) {
      if (err instanceof LoginLockoutException) {
        res.setHeader('Retry-After', String(err.retryAfterSeconds));
      }
      throw err;
    }
  }

  @Post('refresh')
  @HttpCode(200)
  @UseGuards(ThrottlerGuard)
  @Throttle({
    short: { ttl: 60000, limit: 20 },
    long: { ttl: 3600000, limit: 200 },
  })
  async refresh(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const secure = isSchoolWebSecureCookieEnv(req);
    assertSchoolWebCsrfAndOrigin(req, secure);

    const cookies = parseCookieHeader(req.headers.cookie);
    const parsed = parseRefreshCookieValue(
      cookies[SCHOOL_WEB_AUTH.cookies.refreshName],
    );

    if (!parsed) {
      clearSchoolWebAuthCookies(res, secure);
      throw new ForbiddenException({
        errorCode: SCHOOL_AUTH_ERRORS.REFRESH_TOKEN_INVALID,
        message: 'جلسة التحديث غير موجودة أو غير صالحة',
      });
    }

    try {
      const result = await this.webAuth.refresh(parsed, {
        hostHeader: req?.headers?.host,
      });
      setSchoolWebAuthCookies(
        res,
        result.sessionUuid,
        result.refreshToken,
        result.csrfToken,
        result.refreshExpiresAt,
        secure,
      );

      return {
        accessToken: result.accessToken,
        expiresIn: result.expiresIn,
        user: result.user,
        school: result.school,
        mustChangePassword: result.mustChangePassword,
      };
    } catch (err) {
      // نمسح الكوكيز فقط عند أخطاء المصادقة النهائية (401/403) ونحافظ عليها عند الأعطال العابرة (5xx/DB/429)
      if (err instanceof ForbiddenException || err instanceof UnauthorizedException) {
        clearSchoolWebAuthCookies(res, secure);
      }
      throw err;
    }
  }

  @Post('logout')
  @HttpCode(200)
  async logout(
    @Body() dto: SchoolWebLogoutDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const secure = isSchoolWebSecureCookieEnv(req);
    assertSchoolWebCsrfAndOrigin(req, secure);

    const cookies = parseCookieHeader(req.headers.cookie);
    const parsed = parseRefreshCookieValue(
      cookies[SCHOOL_WEB_AUTH.cookies.refreshName],
    );

    try {
      return await this.webAuth.logout({
        sessionUuid: parsed?.sessionUuid,
        refreshTokenPlain: parsed?.refreshTokenPlain,
        logoutAll: Boolean(dto?.logoutAll),
      });
    } finally {
      clearSchoolWebAuthCookies(res, secure);
    }
  }

  @Get('sessions')
  @UseGuards(SchoolJwtAuthGuard, SchoolContextGuard)
  listSessions(@Req() req: any) {
    return this.webAuth.listSessions(req.user.sub, req.user.sid);
  }

  @Delete('sessions/:sessionUuid')
  @UseGuards(SchoolJwtAuthGuard, SchoolContextGuard)
  revokeSession(@Req() req: any, @Param('sessionUuid') sessionUuid: string) {
    return this.webAuth.revokeSession(req.user.sub, sessionUuid);
  }
}
