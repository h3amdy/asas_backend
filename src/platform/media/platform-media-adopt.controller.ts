// src/platform/media/platform-media-adopt.controller.ts
import {
  Body,
  Controller,
  ForbiddenException,
  HttpCode,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { PrismaService } from '../../prisma/prisma.service';
import { PlatformAdminGuard } from '../auth/guards/platform-admin.guard';
import { PlatformJwtAuthGuard } from '../auth/guards/platform-jwt-auth.guard';
import { AdoptFromSchoolDto } from './dto/adopt-from-school.dto';
import { PlatformMediaAdoptService } from './platform-media-adopt.service';

interface PlatformAdoptRequest {
  user?: { sub?: string; role?: string };
}

/**
 * 🔄 Platform Media Adoption Controller
 *
 * POST /platform/media/adopt-from-school → ترحيل مراجع وسائط مدرسة إلى ملكية المنصة (PLATFORM_ADMIN فقط)
 */
@Controller('platform/media')
@UseGuards(PlatformJwtAuthGuard, PlatformAdminGuard)
export class PlatformMediaAdoptController {
  constructor(
    private readonly adoptService: PlatformMediaAdoptService,
    private readonly prisma: PrismaService,
  ) {}

  @Post('adopt-from-school')
  @HttpCode(200)
  @UseGuards(ThrottlerGuard)
  @Throttle({
    short: { ttl: 60_000, limit: 30 },
    long: { ttl: 3_600_000, limit: 300 },
  })
  async adoptFromSchool(
    @Body() dto: AdoptFromSchoolDto,
    @Req() req: PlatformAdoptRequest,
  ) {
    const actor = await this.resolveActivePlatformAdmin(req);
    return this.adoptService.adoptFromSchool(dto, actor.id);
  }

  private async resolveActivePlatformAdmin(
    req: PlatformAdoptRequest,
  ): Promise<{ id: number }> {
    const userUuid = req.user?.sub;
    if (!userUuid) {
      throw new UnauthorizedException('USER_UUID_NOT_IN_TOKEN');
    }

    const user = await this.prisma.platformUser.findUnique({
      where: { uuid: userUuid },
      select: { id: true, role: true, isActive: true, isDeleted: true },
    });

    if (!user || user.isDeleted || !user.isActive) {
      throw new UnauthorizedException('PLATFORM_USER_INACTIVE');
    }

    if (user.role !== 'PLATFORM_ADMIN') {
      throw new ForbiddenException('ADOPT_FROM_SCHOOL_ADMIN_ONLY');
    }

    return { id: user.id };
  }
}

