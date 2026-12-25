// src/supervision/guidance/supervision-guidance.controller.ts
import {
  Body,
  Controller,
  Get,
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
  CreateSupervisorAssignmentDto,
  ListGuidanceAuditQueryDto,
  ListGuidanceSupervisorsQueryDto,
  UpdateSupervisorAssignmentDto,
  UpdateSupervisorNameDto,
} from './dto/guidance.dto';
import { SupervisionGuidanceService } from './supervision-guidance.service';

interface SupervisionRequest {
  supervisionActor: SupervisionAuthenticatedActor;
}

@Controller('supervision/guidance')
@UseGuards(
  SupervisionJwtAuthGuard,
  SupervisionRolesGuard,
  SupervisionUserThrottlerGuard,
)
@Throttle({
  short: { ttl: 60000, limit: 40 },
  long: { ttl: 3600000, limit: 800 },
})
@SupervisionRoles('PROVINCE_GUIDANCE_DIRECTOR')
export class SupervisionGuidanceController {
  constructor(private readonly guidanceService: SupervisionGuidanceService) {}

  @Get('supervisors')
  listSupervisors(
    @Req() req: SupervisionRequest,
    @Query() query: ListGuidanceSupervisorsQueryDto,
  ) {
    return this.guidanceService.listSupervisors(req.supervisionActor, query);
  }

  @Patch('supervisors/:supervisorUuid/name')
  updateSupervisorName(
    @Req() req: SupervisionRequest,
    @Param('supervisorUuid', new ParseUUIDPipe()) supervisorUuid: string,
    @Body() dto: UpdateSupervisorNameDto,
  ) {
    return this.guidanceService.updateSupervisorName(
      req.supervisionActor,
      supervisorUuid,
      dto,
    );
  }

  @Get('supervisors/:supervisorUuid/assignments')
  listSupervisorAssignments(
    @Req() req: SupervisionRequest,
    @Param('supervisorUuid', new ParseUUIDPipe()) supervisorUuid: string,
  ) {
    return this.guidanceService.listSupervisorAssignments(
      req.supervisionActor,
      supervisorUuid,
    );
  }

  @Post('supervisors/:supervisorUuid/assignments')
  @Throttle({
    short: { ttl: 60000, limit: 20 },
    long: { ttl: 3600000, limit: 200 },
  })
  createAssignment(
    @Req() req: SupervisionRequest,
    @Param('supervisorUuid', new ParseUUIDPipe()) supervisorUuid: string,
    @Body() dto: CreateSupervisorAssignmentDto,
  ) {
    return this.guidanceService.createAssignment(
      req.supervisionActor,
      supervisorUuid,
      dto,
    );
  }

  @Patch('assignments/:assignmentUuid')
  @Throttle({
    short: { ttl: 60000, limit: 20 },
    long: { ttl: 3600000, limit: 200 },
  })
  updateAssignment(
    @Req() req: SupervisionRequest,
    @Param('assignmentUuid', new ParseUUIDPipe()) assignmentUuid: string,
    @Body() dto: UpdateSupervisorAssignmentDto,
  ) {
    return this.guidanceService.updateAssignment(
      req.supervisionActor,
      assignmentUuid,
      dto,
    );
  }

  @Post('assignments/:assignmentUuid/end')
  @Throttle({
    short: { ttl: 60000, limit: 20 },
    long: { ttl: 3600000, limit: 200 },
  })
  endAssignment(
    @Req() req: SupervisionRequest,
    @Param('assignmentUuid', new ParseUUIDPipe()) assignmentUuid: string,
  ) {
    return this.guidanceService.endAssignment(
      req.supervisionActor,
      assignmentUuid,
    );
  }

  @Post('assignments/:assignmentUuid/revoke')
  @Throttle({
    short: { ttl: 60000, limit: 20 },
    long: { ttl: 3600000, limit: 200 },
  })
  revokeAssignment(
    @Req() req: SupervisionRequest,
    @Param('assignmentUuid', new ParseUUIDPipe()) assignmentUuid: string,
  ) {
    return this.guidanceService.revokeAssignment(
      req.supervisionActor,
      assignmentUuid,
    );
  }

  @Get('audit-events')
  listAuditEvents(
    @Req() req: SupervisionRequest,
    @Query() query: ListGuidanceAuditQueryDto,
  ) {
    return this.guidanceService.listGuidanceAuditEvents(
      req.supervisionActor,
      query,
    );
  }
}
