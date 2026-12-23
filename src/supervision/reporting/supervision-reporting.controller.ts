// src/supervision/reporting/supervision-reporting.controller.ts
import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { SupervisionJwtAuthGuard } from '../auth/guards/supervision-jwt-auth.guard';
import { SupervisionAuthenticatedActor } from '../scope/supervision-scope.types';
import {
  DashboardOverviewQueryDto,
  FilterOptionsQueryDto,
  SchoolDetailQueryDto,
  SchoolsReportQueryDto,
  StudentReportDetailQueryDto,
  StudentsReportQueryDto,
  TeacherLessonsQueryDto,
  TeachersReportQueryDto,
} from './dto/reporting-query.dto';
import { SupervisionReportingService } from './supervision-reporting.service';

interface SupervisionRequest {
  supervisionActor: SupervisionAuthenticatedActor;
}

@Controller('supervision')
@UseGuards(SupervisionJwtAuthGuard)
export class SupervisionReportingController {
  constructor(private readonly reportingService: SupervisionReportingService) {}

  /** خيارات الفلترة الهرمية المترابطة لتقارير الطلاب والمعلمين */
  @Get('filter-options')
  getFilterOptions(
    @Req() req: SupervisionRequest,
    @Query() query: FilterOptionsQueryDto,
  ) {
    return this.reportingService.getFilterOptions(req.supervisionActor, query);
  }

  /** الشاشة 1: اللوحة الرئيسية */
  @Get('dashboard/overview')
  getDashboardOverview(
    @Req() req: SupervisionRequest,
    @Query() query: DashboardOverviewQueryDto,
  ) {
    return this.reportingService.getDashboardOverview(req.supervisionActor, query);
  }

  /** الشاشة 2: قائمة ومقارنة المدارس */
  @Get('schools')
  listSchools(
    @Req() req: SupervisionRequest,
    @Query() query: SchoolsReportQueryDto,
  ) {
    return this.reportingService.listSchools(req.supervisionActor, query);
  }

  /** الشاشة 3: صفحة تفاصيل المدرسة ومقارنة الشعب */
  @Get('schools/:schoolUuid')
  getSchoolDetail(
    @Req() req: SupervisionRequest,
    @Param('schoolUuid', new ParseUUIDPipe()) schoolUuid: string,
    @Query() query: SchoolDetailQueryDto,
  ) {
    return this.reportingService.getSchoolDetail(
      req.supervisionActor,
      schoolUuid,
      query,
    );
  }

  /** الشاشة 4أ و4ج: قائمة ومقارنة المعلمين */
  @Get('teachers')
  listTeachers(
    @Req() req: SupervisionRequest,
    @Query() query: TeachersReportQueryDto,
  ) {
    return this.reportingService.listTeachers(req.supervisionActor, query);
  }

  /** الشاشة 4ب: تفاصيل دروس معلم محدد خلال فترة (سطر لكل lesson × section) */
  @Get('teachers/:teacherUuid/lessons')
  getTeacherLessons(
    @Req() req: SupervisionRequest,
    @Param('teacherUuid', new ParseUUIDPipe()) teacherUuid: string,
    @Query() query: TeacherLessonsQueryDto,
  ) {
    return this.reportingService.getTeacherLessons(
      req.supervisionActor,
      teacherUuid,
      query,
    );
  }

  /** الشاشة 6أ: جدول تقارير الطلاب */
  @Get('students')
  listStudents(
    @Req() req: SupervisionRequest,
    @Query() query: StudentsReportQueryDto,
  ) {
    return this.reportingService.listStudents(req.supervisionActor, query);
  }

  /** الشاشة 6ب: بطاقة تفاصيل الطالب */
  @Get('students/:studentUuid/report')
  getStudentReport(
    @Req() req: SupervisionRequest,
    @Param('studentUuid', new ParseUUIDPipe()) studentUuid: string,
    @Query() query: StudentReportDetailQueryDto,
  ) {
    return this.reportingService.getStudentReport(
      req.supervisionActor,
      studentUuid,
      query,
    );
  }
}
