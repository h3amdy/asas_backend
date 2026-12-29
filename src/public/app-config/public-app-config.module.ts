import { Module } from '@nestjs/common';
import { PublicAppConfigController } from './public-app-config.controller';
import { PublicAppConfigService } from './public-app-config.service';

@Module({
  controllers: [PublicAppConfigController],
  providers: [PublicAppConfigService],
})
export class PublicAppConfigModule {}
