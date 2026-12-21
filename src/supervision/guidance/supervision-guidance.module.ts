// src/supervision/guidance/supervision-guidance.module.ts
import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { SupervisionAuditModule } from '../audit/supervision-audit.module';
import { SupervisionAuthModule } from '../auth/supervision-auth.module';
import { SupervisionScopeModule } from '../scope/supervision-scope.module';
import { SupervisionGuidanceController } from './supervision-guidance.controller';
import { SupervisionGuidanceService } from './supervision-guidance.service';

@Module({
  imports: [
    PrismaModule,
    SupervisionAuditModule,
    SupervisionScopeModule,
    SupervisionAuthModule,
  ],
  controllers: [SupervisionGuidanceController],
  providers: [SupervisionGuidanceService],
  exports: [SupervisionGuidanceService],
})
export class SupervisionGuidanceModule {}
