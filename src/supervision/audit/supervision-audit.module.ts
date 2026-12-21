// src/supervision/audit/supervision-audit.module.ts
import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { SupervisionAuditService } from './supervision-audit.service';

@Module({
  imports: [PrismaModule],
  providers: [SupervisionAuditService],
  exports: [SupervisionAuditService],
})
export class SupervisionAuditModule {}
