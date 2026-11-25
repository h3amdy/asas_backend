// src/platform/media/platform-media-from-url.service.ts
// M3-AB-4 (M3-B): استيراد وسائط المنصة من الروابط عبر المساعد الموحد
import { Injectable } from '@nestjs/common';
import {
  FromUrlKind,
  MediaFromUrlImportService,
} from '../../shared/media/media-from-url-import.service';

export type { FromUrlKind };

@Injectable()
export class PlatformMediaFromUrlService {
  constructor(private readonly fromUrlImport: MediaFromUrlImportService) {}

  async createFromUrl(
    url: string,
    kind: FromUrlKind,
    platformUserId: number,
  ): Promise<{ media_asset_uuid: string; processing_status: string }> {
    return this.fromUrlImport.importFromUrl({
      url,
      kind,
      ownerType: 'PLATFORM',
      schoolId: null,
      scopePrefix: 'platform',
      actorId: platformUserId,
    });
  }
}
