// src/owner/schools/schools.controller.ts
import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Delete,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { SchoolsService } from './schools.service';
import { CreateSchoolDto } from './dto/create-school.dto';
import { UpdateSchoolDto } from './dto/update-school.dto';
import { UpdateSchoolStatusDto } from './dto/update-school-status.dto';
import { UpdateSchoolWebSlugDto } from './dto/update-school-web-slug.dto';
import { CreateSchoolManagerDto } from './dto/create-school-manager.dto';
import { PlatformJwtAuthGuard } from '../../platform/auth/guards/platform-jwt-auth.guard';
import { PlatformAdminGuard } from '../../platform/auth/guards/platform-admin.guard';

@Controller('schools')
@UseGuards(PlatformJwtAuthGuard, PlatformAdminGuard)
export class SchoolsController {
  constructor(private readonly schoolsService: SchoolsService) {}

  @Get('stats')
  getStats() {
    return this.schoolsService.getStats();
  }

  @Get()
  findAll() {
    return this.schoolsService.findAll();
  }

  @Get(':uuid')
  findOne(@Param('uuid') uuid: string) {
    return this.schoolsService.findByUuid(uuid);
  }

  @Post()
  create(
    @Req() req: Request & { user: { sub: string } },
    @Body() dto: CreateSchoolDto,
  ) {
    const requestId = String(req.headers['x-request-id'] || '') || undefined;
    return this.schoolsService.create(dto, req.user.sub, requestId);
  }

  @Patch(':uuid')
  update(@Param('uuid') uuid: string, @Body() dto: UpdateSchoolDto) {
    return this.schoolsService.update(uuid, dto);
  }

  @Patch(':uuid/status')
  updateStatus(
    @Param('uuid') uuid: string,
    @Body() dto: UpdateSchoolStatusDto,
  ) {
    return this.schoolsService.updateStatus(uuid, dto.isActive);
  }

  @Patch(':uuid/web-slug')
  updateWebSlug(
    @Param('uuid') uuid: string,
    @Body() dto: UpdateSchoolWebSlugDto,
    @Req() req: Request & { user: { sub: string } },
  ) {
    const requestId = String(req.headers['x-request-id'] || '') || undefined;
    return this.schoolsService.updateWebSlug(
      uuid,
      dto.webSlug ?? null,
      req.user.sub,
      requestId,
    );
  }

  @Delete(':uuid')
  remove(@Param('uuid') uuid: string) {
    return this.schoolsService.delete(uuid);
  }

  @Post(':uuid/manager')
  createOrUpdateManager(
    @Param('uuid') uuid: string,
    @Body() dto: CreateSchoolManagerDto,
  ) {
    return this.schoolsService.createOrUpdateManagerForSchool(uuid, dto);
  }

  @Post(':uuid/manager/reset-password')
  resetManagerPassword(@Param('uuid') uuid: string) {
    return this.schoolsService.resetManagerPasswordForSchool(uuid);
  }

  @Get(':uuid/manager')
  getManager(@Param('uuid') uuid: string) {
    return this.schoolsService.getManagerForSchool(uuid);
  }
}