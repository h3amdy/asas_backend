// src/platform/supervision/platform-supervision.module.ts
import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { SupervisionAuditModule } from '../../supervision/audit/supervision-audit.module';
import { PlatformSupervisionService } from './platform-supervision.service';
import { PlatformSupervisionController } from './platform-supervision.controller';

@Module({
  imports: [PrismaModule, SupervisionAuditModule],
  controllers: [PlatformSupervisionController],
  providers: [PlatformSupervisionService],
  exports: [PlatformSupervisionService],
})
export class PlatformSupervisionModule {}
