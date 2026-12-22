// src/owner/schools/school-sector.util.ts
import { SchoolSector } from '@prisma/client';

/**
 * تحويل نص نوع التعليم القديم (`حكومي` / `أهلي`) إلى قيمة enum المعتمدة في `SchoolSector` (`GOVERNMENT` / `PRIVATE`).
 */
export function mapEducationTypeToSchoolSector(
  educationType?: string | null,
): SchoolSector | null {
  if (!educationType) return null;
  const normalized = educationType.trim();
  if (!normalized) return null;
  if (normalized === 'حكومي' || normalized.toUpperCase() === 'GOVERNMENT') {
    return SchoolSector.GOVERNMENT;
  }
  if (
    normalized === 'أهلي' ||
    normalized === 'اهلي' ||
    normalized === 'خاص' ||
    normalized.toUpperCase() === 'PRIVATE'
  ) {
    return SchoolSector.PRIVATE;
  }
  return null;
}

export function mapSchoolSectorToEducationType(
  sector?: SchoolSector | null,
): string | null {
  if (sector === SchoolSector.GOVERNMENT) return 'حكومي';
  if (sector === SchoolSector.PRIVATE) return 'أهلي';
  return null;
}
