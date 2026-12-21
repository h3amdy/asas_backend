// src/supervision/reporting/supervision-reporting.module.ts
import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { SupervisionAuthModule } from '../auth/supervision-auth.module';
import { SupervisionScopeModule } from '../scope/supervision-scope.module';
import { SupervisionReportingContextService } from './supervision-reporting-context.service';
import { SupervisionReportingController } from './supervision-reporting.controller';
import { SupervisionReportingService } from './supervision-reporting.service';
import { SupervisionSnapshotsService } from './supervision-snapshots.service';

@Module({
  imports: [PrismaModule, SupervisionScopeModule, SupervisionAuthModule],
  controllers: [SupervisionReportingController],
  providers: [
    SupervisionSnapshotsService,
    SupervisionReportingContextService,
    SupervisionReportingService,
  ],
  exports: [
    SupervisionSnapshotsService,
    SupervisionReportingContextService,
    SupervisionReportingService,
  ],
})
export class SupervisionReportingModule {}
