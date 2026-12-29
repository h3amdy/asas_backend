import { Controller, Get, UseGuards } from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { PublicAppConfigService } from './public-app-config.service';

/**
 * Public endpoint — بدون Authentication
 * يُرجع إعدادات الدعم الفني وسياسة الخصوصية لتطبيقات مفهوم
 */
@Controller('public/app')
export class PublicAppConfigController {
  constructor(private readonly publicAppConfigService: PublicAppConfigService) {}

  @Get('support-config')
  @UseGuards(ThrottlerGuard)
  @Throttle({
    short: { ttl: 60_000, limit: 60 },
    long: { ttl: 3_600_000, limit: 600 },
  })
  getSupportConfig() {
    return this.publicAppConfigService.getSupportConfig();
  }
}
