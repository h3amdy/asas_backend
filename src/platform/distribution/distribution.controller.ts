// src/platform/distribution/distribution.controller.ts
import {
    Body,
    Controller,
    Get,
    Post,
    Query,
    Req,
    UseGuards,
} from '@nestjs/common';
import { DistributionService } from './distribution.service';
import { CreateDistributionDto } from './dto/create-distribution.dto';
import { DistributionQueryDto } from './dto/distribution-query.dto';
import { PreviewUpdateDto } from './dto/preview-update.dto';
import { PushUpdateDto } from './dto/push-update.dto';
import { PlatformJwtAuthGuard } from '../auth/guards/platform-jwt-auth.guard';

/**
 * 📤 Platform Distribution Controller
 * توزيع المحتوى على المدارس — منصة المحتوى
 */
@Controller('platform')
@UseGuards(PlatformJwtAuthGuard)
export class DistributionController {
    constructor(private readonly service: DistributionService) {}

    /** POST — توزيع دروس على مدارس */
    @Post('distribute')
    distribute(@Req() req: any, @Body() dto: CreateDistributionDto) {
        return this.service.distribute(req.user.sub, dto);
    }

    /** GET — سجل التوزيعات (مع فلاتر) */
    @Get('distributions')
    getDistributions(@Req() req: any, @Query() query: DistributionQueryDto) {
        return this.service.getDistributions(req.user.sub, query);
    }

    /** GET — ملخص التوزيعات لكل مدرسة */
    @Get('distributions/summary')
    getSummary(@Req() req: any) {
        return this.service.getSummary(req.user.sub);
    }

    /** GET — أرشيف عمليات التوزيع */
    @Get('distributions/batches')
    getBatches(@Req() req: any) {
        return this.service.getBatches(req.user.sub);
    }

    /** GET — قائمة الدروس الموزعة التي تملك تحديثات غير مُرسلة (PLATFORM_ADMIN فقط) */
    @Get('distributions/pending-updates')
    getPendingUpdates(@Req() req: any) {
        return this.service.getPendingUpdates(req.user.sub);
    }

    /** POST — معاينة أثر إرسال التحديث قبل التنفيذ (PLATFORM_ADMIN فقط) */
    @Post('distributions/preview-update')
    previewUpdate(@Req() req: any, @Body() dto: PreviewUpdateDto) {
        return this.service.previewUpdate(req.user.sub, dto);
    }

    /** POST — إرسال التحديث للمدارس (Smart Hybrid — PLATFORM_ADMIN فقط) */
    @Post('distributions/push-update')
    pushUpdate(@Req() req: any, @Body() dto: PushUpdateDto) {
        return this.service.pushUpdate(req.user.sub, dto);
    }
}
