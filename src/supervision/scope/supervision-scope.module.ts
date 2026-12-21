// src/supervision/scope/supervision-scope.module.ts
import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { SupervisionScopeResolverService } from './supervision-scope-resolver.service';
import { SupervisionRolesGuard } from './guards/supervision-roles.guard';

@Module({
  imports: [PrismaModule],
  providers: [SupervisionScopeResolverService, SupervisionRolesGuard],
  exports: [SupervisionScopeResolverService, SupervisionRolesGuard],
})
export class SupervisionScopeModule {}
