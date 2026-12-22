// src/owner/schools/dto/update-school.dto.ts
import { OmitType, PartialType } from '@nestjs/mapped-types';
import { CreateSchoolDto } from './create-school.dto';

/**
 * حقول ملف الإشراف (`districtId`, `sector`) تُدار بعد الإنشاء حصراً عبر المسار الذرّي المُدقَّق
 * `PATCH /platform/schools/:schoolUuid/supervision-profile` لمنع الحفظ المزدوج أو تفويت سجل التدقيق.
 */
export class UpdateSchoolDto extends OmitType(PartialType(CreateSchoolDto), [
  'districtId',
  'sector',
] as const) {}
