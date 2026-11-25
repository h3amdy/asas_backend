// src/school/media/media-from-url.service.ts
// الموجة C + M3-AB-4 (M3-B): استيراد وسائط المدرسة من الروابط عبر المساعد الموحد
import { Injectable } from '@nestjs/common';
import {
  FromUrlKind,
  MediaFromUrlImportService,
} from '../../shared/media/media-from-url-import.service';

export type { FromUrlKind };

@Injectable()
export class SchoolMediaFromUrlService {
  constructor(private readonly fromUrlImport: MediaFromUrlImportService) {}

  async createFromUrl(
    url: string,
    kind: FromUrlKind,
    schoolId: number,
    schoolUuid: string,
    userId: number,
  ): Promise<{ media_asset_uuid: string; processing_status: string }> {
    return this.fromUrlImport.importFromUrl({
      url,
      kind,
      ownerType: 'SCHOOL',
      schoolId,
      scopePrefix: schoolUuid,
      actorId: userId,
    });
  }
}
