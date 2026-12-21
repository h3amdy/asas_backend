// src/supervision/supervision.module.ts
import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { SupervisionAdminController } from './admin/supervision-admin.controller';
import { SupervisionAdminModule } from './admin/supervision-admin.module';
import { SupervisionAuditModule } from './audit/supervision-audit.module';
import { SupervisionAuthController } from './auth/supervision-auth.controller';
import { SupervisionAuthModule } from './auth/supervision-auth.module';
import { SupervisionPdfExportController } from './exports/supervision-pdf-export.controller';
import { SupervisionPdfExportModule } from './exports/supervision-pdf-export.module';
import { SupervisionGuidanceController } from './guidance/supervision-guidance.controller';
import { SupervisionGuidanceModule } from './guidance/supervision-guidance.module';
import { SupervisionLessonPreviewController } from './preview/supervision-lesson-preview.controller';
import { SupervisionLessonPreviewModule } from './preview/supervision-lesson-preview.module';
import { SupervisionReportingController } from './reporting/supervision-reporting.controller';
import { SupervisionReportingModule } from './reporting/supervision-reporting.module';
import { SupervisionScopeModule } from './scope/supervision-scope.module';
import { SupervisionPortalEnabledMiddleware } from './supervision-feature-flag';

@Module({
  imports: [
    SupervisionAuditModule,
    SupervisionScopeModule,
    SupervisionAuthModule,
    SupervisionReportingModule,
    SupervisionLessonPreviewModule,
    SupervisionGuidanceModule,
    SupervisionAdminModule,
    SupervisionPdfExportModule,
  ],
  exports: [
    SupervisionAuditModule,
    SupervisionScopeModule,
    SupervisionAuthModule,
    SupervisionReportingModule,
    SupervisionLessonPreviewModule,
    SupervisionGuidanceModule,
    SupervisionAdminModule,
    SupervisionPdfExportModule,
  ],
})
export class SupervisionModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer
      .apply(SupervisionPortalEnabledMiddleware)
      .forRoutes(
        SupervisionAuthController,
        SupervisionReportingController,
        SupervisionLessonPreviewController,
        SupervisionGuidanceController,
        SupervisionAdminController,
        SupervisionPdfExportController,
      );
  }
}
