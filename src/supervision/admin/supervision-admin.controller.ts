// src/supervision/admin/supervision-admin.controller.ts
import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { SupervisionJwtAuthGuard } from '../auth/guards/supervision-jwt-auth.guard';
import { SupervisionUserThrottlerGuard } from '../auth/guards/supervision-user-throttler.guard';
import {
  SupervisionRoles,
  SupervisionRolesGuard,
} from '../scope/guards/supervision-roles.guard';
import { SupervisionAuthenticatedActor } from '../scope/supervision-scope.types';
import {
  ListProvinceOfficialsQueryDto,
  UpdateProvinceOfficialProfileDto,
} from './dto/supervision-admin.dto';
import { SupervisionAdminService } from './supervision-admin.service';

interface SupervisionRequest {
  supervisionActor: SupervisionAuthenticatedActor;
}

@Controller('supervision/admin/officials')
@UseGuards(
  SupervisionJwtAuthGuard,
  SupervisionRolesGuard,
  SupervisionUserThrottlerGuard,
)
@Throttle({
  short: { ttl: 60000, limit: 30 },
  long: { ttl: 3600000, limit: 600 },
})
@SupervisionRoles('PROVINCE_EDUCATION_DIRECTOR')
export class SupervisionAdminController {
  constructor(private readonly adminService: SupervisionAdminService) {}

  @Get()
  listProvinceOfficials(
    @Req() req: SupervisionRequest,
    @Query() query: ListProvinceOfficialsQueryDto,
  ) {
    return this.adminService.listProvinceOfficials(req.supervisionActor, query);
  }

  @Patch(':officialUuid')
  updateOfficialProfile(
    @Req() req: SupervisionRequest,
    @Param('officialUuid', new ParseUUIDPipe()) officialUuid: string,
    @Body() dto: UpdateProvinceOfficialProfileDto,
  ) {
    return this.adminService.updateOfficialProfile(
      req.supervisionActor,
      officialUuid,
      dto,
    );
  }

  @Post(':officialUuid/reset-password')
  @Header('Cache-Control', 'no-store')
  @Throttle({
    short: { ttl: 60000, limit: 10 },
    long: { ttl: 3600000, limit: 60 },
  })
  resetOfficialPassword(
    @Req() req: SupervisionRequest,
    @Param('officialUuid', new ParseUUIDPipe()) officialUuid: string,
  ) {
    return this.adminService.resetOfficialPassword(
      req.supervisionActor,
      officialUuid,
    );
  }
}
