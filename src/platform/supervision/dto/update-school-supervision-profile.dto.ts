// src/platform/supervision/dto/update-school-supervision-profile.dto.ts
import {
  IsBoolean,
  IsDateString,
  IsEnum,
  IsInt,
  IsOptional,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import { SchoolSector } from '@prisma/client';

export class UpdateSchoolSupervisionProfileDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  districtId?: number | null;

  @IsOptional()
  @IsEnum(SchoolSector)
  sector?: SchoolSector | null;

  @IsOptional()
  @IsBoolean()
  isExcludedFromSupervision?: boolean;

  @IsOptional()
  @IsDateString()
  studentAccountsReadyAt?: string | null;

  /**
   * إقرار صريح من المالك بتسليم بيانات الدخول والتحقق من جاهزية المدرسة عند تعيين studentAccountsReadyAt.
   */
  @IsOptional()
  @IsBoolean()
  confirmCredentialsDelivered?: boolean;
}
