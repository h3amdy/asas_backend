// src/supervision/exports/supervision-pdf-export.module.ts
import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { SupervisionAuthModule } from '../auth/supervision-auth.module';
import { SupervisionReportingModule } from '../reporting/supervision-reporting.module';
import { SupervisionPdfExportController } from './supervision-pdf-export.controller';
import { SupervisionPdfExportService } from './supervision-pdf-export.service';

@Module({
  imports: [PrismaModule, SupervisionAuthModule, SupervisionReportingModule],
  controllers: [SupervisionPdfExportController],
  providers: [SupervisionPdfExportService],
  exports: [SupervisionPdfExportService],
})
export class SupervisionPdfExportModule {}
