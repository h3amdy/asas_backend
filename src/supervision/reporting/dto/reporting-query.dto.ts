// src/supervision/reporting/dto/reporting-query.dto.ts
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import type { ReportingPeriodPreset } from '../helpers/reporting-period.helper';

const toOptionalBoolean = ({ value }: { value: unknown }) => {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'boolean') return value;
  const s = String(value).toLowerCase().trim();
  if (s === 'true' || s === '1') return true;
  if (s === 'false' || s === '0') return false;
  return value;
};

export class BaseReportingQueryDto {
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
  @IsIn(['GOVERNMENT', 'PRIVATE'])
  sector?: 'GOVERNMENT' | 'PRIVATE';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  subjectDictionaryId?: number;
}

export class PaginatedReportingQueryDto extends BaseReportingQueryDto {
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

  @IsOptional()
  @IsIn(['asc', 'desc'])
  sortDir?: 'asc' | 'desc' = 'desc';
}

export class DashboardOverviewQueryDto extends BaseReportingQueryDto {}

export class SchoolsReportQueryDto extends PaginatedReportingQueryDto {
  @IsOptional()
  @IsIn(['NOT_SUBMITTED', 'ACCOUNTS_CREATED'])
  schoolStatus?: 'NOT_SUBMITTED' | 'ACCOUNTS_CREATED';

  @IsOptional()
  @Transform(toOptionalBoolean)
  @IsBoolean()
  teachingStarted?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  search?: string;

  @IsOptional()
  @IsIn([
    'name',
    'publishedLessonsCount',
    'avgCompletionPercent',
    'avgUnderstandingPercent',
    'studentAccountsCreatedCount',
    'studentsLoggedInCount',
  ])
  sortBy?:
    | 'name'
    | 'publishedLessonsCount'
    | 'avgCompletionPercent'
    | 'avgUnderstandingPercent'
    | 'studentAccountsCreatedCount'
    | 'studentsLoggedInCount' = 'avgCompletionPercent';
}

export class SchoolDetailQueryDto extends BaseReportingQueryDto {}

export class FilterOptionsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  districtId?: number;

  @IsOptional()
  @IsIn(['GOVERNMENT', 'PRIVATE'])
  sector?: 'GOVERNMENT' | 'PRIVATE';

  @IsOptional()
  @IsUUID()
  schoolUuid?: string;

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
  @IsIn(['STUDENTS', 'TEACHERS'])
  context?: 'STUDENTS' | 'TEACHERS';
}

export class TeachersReportQueryDto extends PaginatedReportingQueryDto {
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

  @IsOptional()
  @IsIn(['PUBLISHED', 'NO_LESSONS_IN_PERIOD'])
  publishingStatus?: 'PUBLISHED' | 'NO_LESSONS_IN_PERIOD';

  @IsOptional()
  @IsString()
  @MaxLength(120)
  search?: string;

  @IsOptional()
  @IsIn([
    'name',
    'publishedLessonsCount',
    'assignedSectionsCount',
    'avgCompletionPercent',
    'avgUnderstandingPercent',
    'lastPublishedAt',
  ])
  sortBy?:
    | 'name'
    | 'publishedLessonsCount'
    | 'assignedSectionsCount'
    | 'avgCompletionPercent'
    | 'avgUnderstandingPercent'
    | 'lastPublishedAt' = 'publishedLessonsCount';
}

export class TeacherLessonsQueryDto extends PaginatedReportingQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  subjectId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  sectionId?: number;
}

export class StudentsReportQueryDto extends PaginatedReportingQueryDto {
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

  @IsOptional()
  @IsIn(['LOGGED_IN', 'NEVER_LOGGED_IN'])
  loginStatus?: 'LOGGED_IN' | 'NEVER_LOGGED_IN';

  @IsOptional()
  @IsString()
  @MaxLength(120)
  search?: string;

  @IsOptional()
  @IsIn([
    'name',
    'studentCode',
    'loginStatus',
    'dueLessonsCount',
    'completedDueCount',
    'completionPercent',
    'understandingPercent',
  ])
  sortBy?:
    | 'name'
    | 'studentCode'
    | 'loginStatus'
    | 'dueLessonsCount'
    | 'completedDueCount'
    | 'completionPercent'
    | 'understandingPercent' = 'name';
}

export class StudentReportDetailQueryDto extends BaseReportingQueryDto {}
