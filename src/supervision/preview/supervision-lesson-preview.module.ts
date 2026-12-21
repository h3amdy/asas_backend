// src/supervision/preview/supervision-lesson-preview.module.ts
import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { MediaModule } from '../../school/media/media.module';
import { SharedMediaModule } from '../../shared/media/shared-media.module';
import { SupervisionAuthModule } from '../auth/supervision-auth.module';
import { SupervisionScopeModule } from '../scope/supervision-scope.module';
import { SupervisionLessonPreviewController } from './supervision-lesson-preview.controller';
import { SupervisionLessonPreviewService } from './supervision-lesson-preview.service';

@Module({
  imports: [
    PrismaModule,
    MediaModule,
    SharedMediaModule,
    SupervisionScopeModule,
    SupervisionAuthModule,
  ],
  controllers: [SupervisionLessonPreviewController],
  providers: [SupervisionLessonPreviewService],
  exports: [SupervisionLessonPreviewService],
})
export class SupervisionLessonPreviewModule {}
