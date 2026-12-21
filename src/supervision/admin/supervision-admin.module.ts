// src/supervision/admin/supervision-admin.module.ts
import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { SupervisionAuditModule } from '../audit/supervision-audit.module';
import { SupervisionAuthModule } from '../auth/supervision-auth.module';
import { SupervisionScopeModule } from '../scope/supervision-scope.module';
import { SupervisionAdminController } from './supervision-admin.controller';
import { SupervisionAdminService } from './supervision-admin.service';

@Module({
  imports: [
    PrismaModule,
    SupervisionAuditModule,
    SupervisionScopeModule,
    SupervisionAuthModule,
  ],
  controllers: [SupervisionAdminController],
  providers: [SupervisionAdminService],
  exports: [SupervisionAdminService],
})
export class SupervisionAdminModule {}
