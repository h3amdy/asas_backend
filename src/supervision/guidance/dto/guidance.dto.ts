// src/supervision/guidance/dto/guidance.dto.ts
import { Type } from 'class-transformer';
import {
  ArrayUnique,
  IsArray,
  IsDateString,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class ListGuidanceSupervisorsQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 25;
}

export class UpdateSupervisorNameDto {
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name: string;
}

export class CreateSupervisorAssignmentDto {
  @IsIn(['SELECTED_DISTRICTS', 'SELECTED_SCHOOLS'])
  geoScopeMode: 'SELECTED_DISTRICTS' | 'SELECTED_SCHOOLS';

  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @Type(() => Number)
  @IsInt({ each: true })
  @Min(1, { each: true })
  districtIds?: number[] = [];

  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsUUID('4', { each: true })
  schoolUuids?: string[] = [];

  @IsIn(['ALL_SUBJECTS', 'SELECTED_SUBJECTS'])
  subjectScopeMode: 'ALL_SUBJECTS' | 'SELECTED_SUBJECTS';

  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @Type(() => Number)
  @IsInt({ each: true })
  @Min(1, { each: true })
  subjectDictionaryIds?: number[] = [];

  @IsIn(['ALL_TEACHERS', 'SELECTED_TEACHERS'])
  teacherScopeMode: 'ALL_TEACHERS' | 'SELECTED_TEACHERS';

  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsUUID('4', { each: true })
  teacherUuids?: string[] = [];

  @IsDateString()
  effectiveFrom: string;

  @IsOptional()
  @IsDateString()
  effectiveTo?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string | null;
}

export class UpdateSupervisorAssignmentDto {
  @IsOptional()
  @IsIn(['SELECTED_DISTRICTS', 'SELECTED_SCHOOLS'])
  geoScopeMode?: 'SELECTED_DISTRICTS' | 'SELECTED_SCHOOLS';

  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @Type(() => Number)
  @IsInt({ each: true })
  @Min(1, { each: true })
  districtIds?: number[];

  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsUUID('4', { each: true })
  schoolUuids?: string[];

  @IsOptional()
  @IsIn(['ALL_SUBJECTS', 'SELECTED_SUBJECTS'])
  subjectScopeMode?: 'ALL_SUBJECTS' | 'SELECTED_SUBJECTS';

  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @Type(() => Number)
  @IsInt({ each: true })
  @Min(1, { each: true })
  subjectDictionaryIds?: number[];

  @IsOptional()
  @IsIn(['ALL_TEACHERS', 'SELECTED_TEACHERS'])
  teacherScopeMode?: 'ALL_TEACHERS' | 'SELECTED_TEACHERS';

  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsUUID('4', { each: true })
  teacherUuids?: string[];

  @IsOptional()
  @IsDateString()
  effectiveFrom?: string;

  @IsOptional()
  @IsDateString()
  effectiveTo?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string | null;
}

export class ListGuidanceAuditQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(60)
  action?: string;

  @IsOptional()
  @IsUUID('4')
  supervisorUuid?: string;

  @IsOptional()
  @IsDateString()
  dateFrom?: string;

  @IsOptional()
  @IsDateString()
  dateTo?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 25;
}
