// src/platform/media/platform-media.module.ts
import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { SharedMediaModule } from '../../shared/media/shared-media.module';
import { PlatformMediaService } from './platform-media.service';
import { PlatformMediaUploadService } from './platform-media-upload.service';
import { PlatformMediaFromUrlService } from './platform-media-from-url.service';
import { PlatformMediaController } from './platform-media.controller';
import { PlatformMediaUploadController } from './platform-media-upload.controller';
import { PlatformMediaFromUrlController } from './platform-media-from-url.controller';
import { PlatformMediaAdoptController } from './platform-media-adopt.controller';
import { PlatformMediaAdoptService } from './platform-media-adopt.service';

/**
 * 🎬 وحدة وسائط المنصة
 * - تنزيل (GET /platform/media/:uuid)
 * - رفع (POST /platform/media-upload/sessions)
 * - استيراد من URL (POST /platform/media/from-url)
 * - ترحيل وسائط من المدرسة (POST /platform/media/adopt-from-school)
 * 
 * StorageService و MediaProcessingService تأتي من SharedMediaModule
 */
@Module({
    imports: [PrismaModule, SharedMediaModule],
    controllers: [
        PlatformMediaController,
        PlatformMediaUploadController,
        PlatformMediaFromUrlController,
        PlatformMediaAdoptController,
    ],
    providers: [
        PlatformMediaService,
        PlatformMediaUploadService,
        PlatformMediaFromUrlService,
        PlatformMediaAdoptService,
    ],
    exports: [PlatformMediaService, PlatformMediaAdoptService],
})
export class PlatformMediaModule {}
