// src/supervision/auth/supervision-auth.controller.ts
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { LoginLockoutException } from '../../school/auth/login-lockout.service';
import { SupervisionAuthService } from './supervision-auth.service';
import { SupervisionLoginDto } from './dto/supervision-login.dto';
import { SupervisionChangePasswordDto } from './dto/supervision-change-password.dto';
import {
  AllowWhenPasswordChangeRequired,
  SupervisionJwtAuthGuard,
} from './guards/supervision-jwt-auth.guard';
import { SupervisionCsrfGuard } from './guards/supervision-csrf.guard';
import { SUPERVISION_COOKIES } from './constants';
import {
  clearSupervisionAuthCookies,
  isSecureCookieEnv,
  parseCookieHeader,
  setSupervisionAuthCookies,
} from './utils/cookie-csrf.util';
import { SupervisionAuthenticatedActor } from '../scope/supervision-scope.types';

@Controller('supervision')
export class SupervisionAuthController {
  constructor(private readonly authService: SupervisionAuthService) {}

  /**
   * POST /api/v1/supervision/auth/login
   * يضع refreshToken في host-only Cookie (بلا Domain) مع csrf cookie ويعيد accessToken في الذاكرة فقط (C-04 أ).
   */
  @Post('auth/login')
  @HttpCode(HttpStatus.OK)
  @UseGuards(ThrottlerGuard)
  @Throttle({
    short: { ttl: 60000, limit: 10 },
    long: { ttl: 3600000, limit: 60 },
  })
  async login(
    @Body() dto: SupervisionLoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const clientIp = req?.ip ?? req?.socket?.remoteAddress ?? 'unknown';
    res.setHeader('Cache-Control', 'no-store');
    try {
      const result = await this.authService.login(dto, { clientIp });
      setSupervisionAuthCookies(
        res,
        result._cookies.refreshToken,
        result._cookies.csrfToken,
        result._cookies.expiresAt,
        isSecureCookieEnv(req),
      );
      const { _cookies, ...publicBody } = result;
      return publicBody;
    } catch (err) {
      if (err instanceof LoginLockoutException) {
        res.setHeader('Retry-After', String(err.retryAfterSeconds));
      }
      throw err;
    }
  }

  /**
   * POST /api/v1/supervision/auth/refresh
   * محمي بـ ThrottlerGuard + فحص CSRF/Origin/Sec-Fetch-Site (C-04 أ).
   */
  @Post('auth/refresh')
  @HttpCode(HttpStatus.OK)
  @UseGuards(ThrottlerGuard, SupervisionCsrfGuard)
  @Throttle({
    short: { ttl: 60000, limit: 20 },
    long: { ttl: 3600000, limit: 200 },
  })
  async refresh(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    res.setHeader('Cache-Control', 'no-store');
    const cookies = parseCookieHeader(req.headers.cookie);
    const refreshPlain = cookies[SUPERVISION_COOKIES.refreshName];
    const result = await this.authService.refresh(refreshPlain);
    setSupervisionAuthCookies(
      res,
      result._cookies.refreshToken,
      result._cookies.csrfToken,
      result._cookies.expiresAt,
      isSecureCookieEnv(req),
    );
    const { _cookies, ...publicBody } = result;
    return publicBody;
  }

  /**
   * POST /api/v1/supervision/auth/logout
   * محمي بـ JWT + CSRF/Origin/Sec-Fetch-Site (C-04 أ)، ومسموح حتى مع mustChangePassword=true.
   */
  @Post('auth/logout')
  @HttpCode(HttpStatus.OK)
  @UseGuards(SupervisionJwtAuthGuard, SupervisionCsrfGuard)
  @AllowWhenPasswordChangeRequired()
  async logout(
    @Req() req: Request & { supervisionActor: SupervisionAuthenticatedActor },
    @Res({ passthrough: true }) res: Response,
  ) {
    res.setHeader('Cache-Control', 'no-store');
    const result = await this.authService.logout(req.supervisionActor);
    clearSupervisionAuthCookies(res, isSecureCookieEnv(req));
    return result;
  }

  /**
   * POST /api/v1/supervision/auth/change-password
   * مسموح مع mustChangePassword=true؛ لمدير المدرسة يبطل جلسات التطبيق والبوابة معاً (C-02 أ).
   */
  @Post('auth/change-password')
  @HttpCode(HttpStatus.OK)
  @UseGuards(SupervisionJwtAuthGuard)
  @AllowWhenPasswordChangeRequired()
  async changePassword(
    @Req() req: Request & { supervisionActor: SupervisionAuthenticatedActor },
    @Body() dto: SupervisionChangePasswordDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    res.setHeader('Cache-Control', 'no-store');
    return this.authService.changePassword(req.supervisionActor, dto);
  }

  /**
   * GET /api/v1/supervision/me
   */
  @Get('me')
  @UseGuards(SupervisionJwtAuthGuard)
  @AllowWhenPasswordChangeRequired()
  async me(
    @Req() req: Request & { supervisionActor: SupervisionAuthenticatedActor },
  ) {
    return this.authService.getMe(req.supervisionActor);
  }
}
