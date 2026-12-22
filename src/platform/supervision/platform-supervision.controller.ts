// src/platform/supervision/platform-supervision.controller.ts
import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { SupervisionAuditActorType, SupervisionRole } from '@prisma/client';
import { PlatformJwtAuthGuard } from '../auth/guards/platform-jwt-auth.guard';
import { PlatformAdminGuard } from '../auth/guards/platform-admin.guard';
import { SupervisionAuditService } from '../../supervision/audit/supervision-audit.service';
import { PlatformSupervisionService } from './platform-supervision.service';
import { CreateSupervisionUserDto } from './dto/create-supervision-user.dto';
import { ResetSupervisionUserPasswordDto } from './dto/reset-supervision-user-password.dto';
import { UpdateSupervisionUserDto } from './dto/update-supervision-user.dto';
import { UpdateSchoolSupervisionProfileDto } from './dto/update-school-supervision-profile.dto';

@Controller('platform')
@UseGuards(PlatformJwtAuthGuard, PlatformAdminGuard)
export class PlatformSupervisionController {
  constructor(
    private readonly service: PlatformSupervisionService,
    private readonly audit: SupervisionAuditService,
  ) {}

  @Get('supervision/users')
  listUsers(
    @Query('provinceId') provinceId?: string,
    @Query('role') role?: SupervisionRole,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.service.listUsers({
      provinceId: provinceId ? Number(provinceId) : undefined,
      role,
      search,
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Post('supervision/users')
  async createUser(
    @Req() req: Request & { user: { sub: string } },
    @Body() dto: CreateSupervisionUserDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    res.setHeader('Cache-Control', 'no-store');
    const requestId = String(req.headers['x-request-id'] || '') || undefined;
    return this.service.createUser(req.user.sub, dto, requestId);
  }

  @Patch('supervision/users/:uuid')
  updateUser(
    @Req() req: Request & { user: { sub: string } },
    @Param('uuid') uuid: string,
    @Body() dto: UpdateSupervisionUserDto,
  ) {
    const requestId = String(req.headers['x-request-id'] || '') || undefined;
    return this.service.updateUser(req.user.sub, uuid, dto, requestId);
  }

  @Post('supervision/users/:uuid/reset-password')
  async resetUserPassword(
    @Req() req: Request & { user: { sub: string } },
    @Param('uuid') uuid: string,
    @Body() dto: ResetSupervisionUserPasswordDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    res.setHeader('Cache-Control', 'no-store');
    const requestId = String(req.headers['x-request-id'] || '') || undefined;
    return this.service.resetUserPassword(req.user.sub, uuid, dto, requestId);
  }

  @Get('supervision/geography')
  getGeography() {
    return this.service.getGeography();
  }

  @Get('schools/:schoolUuid/supervision-profile')
  getSchoolProfile(@Param('schoolUuid') schoolUuid: string) {
    return this.service.getSchoolSupervisionProfile(schoolUuid);
  }

  @Patch('schools/:schoolUuid/supervision-profile')
  updateSchoolProfile(
    @Req() req: Request & { user: { sub: string } },
    @Param('schoolUuid') schoolUuid: string,
    @Body() dto: UpdateSchoolSupervisionProfileDto,
  ) {
    const requestId = String(req.headers['x-request-id'] || '') || undefined;
    return this.service.updateSchoolSupervisionProfile(
      req.user.sub,
      schoolUuid,
      dto,
      requestId,
    );
  }

  @Get('supervision/audit-events')
  listAuditEvents(
    @Query('provinceId') provinceId?: string,
    @Query('actorType') actorType?: SupervisionAuditActorType,
    @Query('action') action?: string,
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.audit.listEvents({
      provinceId: provinceId ? Number(provinceId) : undefined,
      actorType,
      action,
      dateFrom: dateFrom ? new Date(dateFrom) : undefined,
      dateTo: dateTo ? new Date(dateTo) : undefined,
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }
}
