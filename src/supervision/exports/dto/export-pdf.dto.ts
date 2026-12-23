// src/supervision/exports/dto/export-pdf.dto.ts
import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
} from 'class-validator';
import type { ReportingPeriodPreset } from '../../reporting/helpers/reporting-period.helper';

export type SupervisionPdfReportType =
  | 'DASHBOARD_OVERVIEW'
  | 'SCHOOLS_COMPARISON'
  | 'SCHOOL_DETAIL'
  | 'TEACHERS_REPORT'
  | 'TEACHER_LESSONS'
  | 'STUDENTS_REPORT'
  | 'STUDENT_DETAIL';

export class ExportSupervisionPdfDto {
  @IsIn([
    'DASHBOARD_OVERVIEW',
    'SCHOOLS_COMPARISON',
    'SCHOOL_DETAIL',
    'TEACHERS_REPORT',
    'TEACHER_LESSONS',
    'STUDENTS_REPORT',
    'STUDENT_DETAIL',
  ])
  reportType: SupervisionPdfReportType;

  @IsOptional()
  @IsIn(['SUMMARY', 'DETAILED'])
  mode?: 'SUMMARY' | 'DETAILED' = 'SUMMARY';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  yearId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @IsIn([1, 2])
  termOrder?: 1 | 2;

  @IsOptional()
  @IsIn(['TERM', 'TODAY', 'THIS_WEEK', 'THIS_MONTH', 'CUSTOM'])
  periodPreset?: ReportingPeriodPreset = 'TERM';

  @IsOptional()
  @IsString()
  @MaxLength(20)
  dateFrom?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  dateTo?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  districtId?: number;

  @IsOptional()
  @IsUUID()
  schoolUuid?: string;

  @IsOptional()
  @IsUUID()
  teacherUuid?: string;

  @IsOptional()
  @IsUUID()
  studentUuid?: string;

  @IsOptional()
  @IsIn(['GOVERNMENT', 'PRIVATE'])
  sector?: 'GOVERNMENT' | 'PRIVATE';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  subjectDictionaryId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  gradeDictionaryId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  gradeId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  sectionId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  subjectId?: number;
}
