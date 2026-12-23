// src/supervision/reporting/supervision-reporting.service.ts
import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { SUPERVISION_NOT_FOUND_MESSAGE } from '../scope/supervision-scope-resolver.service';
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
import {
  normalizeWhatsappPhone,
  round1,
  toAdenIsoString,
} from './helpers/reporting-period.helper';
import {
  buildCorrelatedLessonSql,
  buildCorrelatedSnapshotSubjectSql,
  buildCorrelatedTeacherAssignmentSql,
  hasTeacherScopedAssignment,
} from './helpers/supervision-scope-sql.helper';
import {
  ReportingRequestContext,
  SupervisionReportingContextService,
} from './supervision-reporting-context.service';

interface StudentMetricRow {
  school_id: number;
  grade_id: number;
  section_id: number;
  student_id: number;
  has_logged_in: boolean;
  due_lessons_count: number;
  completed_due_count: number;
  completion_percent: number | null;
  evaluated_lessons_count: number;
  understanding_percent: number | null;
}

@Injectable()
export class SupervisionReportingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ctxService: SupervisionReportingContextService,
  ) {}

  // ═══════════════════════════════════════════════════════════════════════════
  // خيارات الفلترة الهرمية المترابطة — GET /api/v1/supervision/filter-options
  // ═══════════════════════════════════════════════════════════════════════════
  async getFilterOptions(
    actor: SupervisionAuthenticatedActor,
    query: FilterOptionsQueryDto,
  ) {
    const scope = await this.ctxService.resolveActorScope(actor, new Date());
    const isSchoolViewer = actor.role === 'SCHOOL_REPORT_VIEWER';

    // 1) التحقق من المديرية إن مُرّرت (404 Anti-Enumeration)
    let targetDistrictId: number | null = null;
    if (!isSchoolViewer && query.districtId !== undefined) {
      await this.ctxService.assertDistrictInScope(scope, query.districtId);
      targetDistrictId = query.districtId;
    }

    // 2) التحقق من المدرسة إن مُرّرت (404 Anti-Enumeration)
    let requestedSchoolId: number | null = null;
    if (!isSchoolViewer && query.schoolUuid) {
      const checked = await this.ctxService.assertSchoolInScope(
        scope,
        query.schoolUuid,
      );
      requestedSchoolId = checked.id;
    }

    // 3) قائمة المديريات ضمن نطاق المستخدم
    const districtsRaw =
      isSchoolViewer || scope.allowedSchoolIds.length === 0
        ? []
        : await this.prisma.district.findMany({
            where: {
              schools: {
                some: {
                  id: { in: scope.allowedSchoolIds },
                  isDeleted: false,
                  isActive: true,
                  isExcludedFromSupervision: false,
                },
              },
            },
            select: { id: true, name: true },
            orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
          });

    // 4) قائمة المدارس ضمن (allowedSchoolIds ∩ districtId ∩ sector) دون تقييدها بـ schoolUuid كي تبقى القائمة كاملة للتبديل
    const schoolsRaw =
      scope.allowedSchoolIds.length === 0
        ? []
        : await this.prisma.school.findMany({
            where: {
              id: { in: scope.allowedSchoolIds },
              isDeleted: false,
              isActive: true,
              isExcludedFromSupervision: false,
              ...(targetDistrictId !== null ? { districtId: targetDistrictId } : {}),
              ...(!isSchoolViewer && query.sector ? { sector: query.sector } : {}),
            },
            select: {
              id: true,
              uuid: true,
              name: true,
              displayName: true,
              sector: true,
              districtId: true,
              districtRef: { select: { name: true } },
            },
          });

    const schools = schoolsRaw
      .map((s) => ({
        id: s.id,
        schoolUuid: s.uuid,
        name: s.displayName?.trim() || s.name,
        sector: s.sector,
        districtId: s.districtId,
        districtName: s.districtRef?.name ?? null,
      }))
      .sort((a, b) => a.name.localeCompare(b.name, 'ar'));

    // 5) تحديد الوضع: SCHOOL (عند اختيار مدرسة أو لمدير المدرسة) مقابل MULTI_SCHOOL
    let selectedSchool: (typeof schools)[number] | null = null;
    if (isSchoolViewer) {
      selectedSchool = schools[0] ?? null;
    } else if (requestedSchoolId !== null) {
      selectedSchool = schools.find((s) => s.id === requestedSchoolId) ?? null;
    }

    const mode: 'SCHOOL' | 'MULTI_SCHOOL' = selectedSchool ? 'SCHOOL' : 'MULTI_SCHOOL';
    const fixedSchool = isSchoolViewer && selectedSchool
      ? {
          schoolUuid: selectedSchool.schoolUuid,
          name: selectedSchool.name,
          sector: selectedSchool.sector,
          districtId: selectedSchool.districtId,
          districtName: selectedSchool.districtName,
        }
      : null;

    // 6) خيارات الصفوف والشعب والمواد حسب الوضع والقيود المترابطة للموجه
    const effectiveSchoolIds = selectedSchool
      ? [selectedSchool.id]
      : schools.map((s) => s.id);

    const hasRelevantTeacherRestriction =
      scope.role === 'SUPERVISOR' &&
      scope.supervisorAssignments.some(
        (a) =>
          a.teacherScopeMode === 'SELECTED_TEACHERS' &&
          a.resolvedSchoolIds.some((id) => effectiveSchoolIds.includes(id)),
      );
    const hasRelevantSubjectRestriction =
      scope.role === 'SUPERVISOR' &&
      scope.supervisorAssignments.some(
        (a) =>
          a.subjectScopeMode === 'SELECTED_SUBJECTS' &&
          a.resolvedSchoolIds.some((id) => effectiveSchoolIds.includes(id)),
      );

    // بناء شرط SQL مترابط لتكليفات الموجه على مستوى (sub.school_id, sub.dictionary_id)
    const buildCorrelatedSubjectSql = (schoolIds: number[]) =>
      buildCorrelatedLessonSql(scope, 'sub', 'sub', schoolIds);

    let grades: Array<{
      id: number;
      name: string;
      gradeDictionaryId: number | null;
      sortOrder: number;
    }> = [];
    let sections: Array<{
      id: number;
      name: string;
      gradeId: number;
      orderIndex: number;
    }> = [];
    let subjects: Array<{
      id: number;
      name: string;
      gradeId: number;
      gradeName: string;
      subjectDictionaryId: number | null;
    }> = [];
    let gradeDictionaries: Array<{
      id: number;
      name: string;
      sortOrder: number;
    }> = [];
    let subjectDictionaries: Array<{
      id: number;
      defaultName: string;
      gradeDictionaryId: number;
      gradeName: string | null;
    }> = [];

    if (mode === 'SCHOOL' && selectedSchool) {
      // التحقق من صلاحية gradeId/sectionId إن مُرّرت ضمن هذه المدرسة (404 Anti-Enumeration)
      if (query.gradeId !== undefined || query.sectionId !== undefined) {
        await this.ctxService.assertGradeAndSectionInScope(
          [selectedSchool.id],
          query.gradeId,
          query.sectionId,
        );
      }

      if (hasRelevantTeacherRestriction) {
        const correlatedTeacherSql = buildCorrelatedTeacherAssignmentSql(
          scope,
          'sub.school_id',
          'sub.dictionary_id',
          'sst.teacher_id',
          [selectedSchool.id],
        );

        const eligibleRows = await this.prisma.$queryRaw<
          Array<{
            grade_id: number;
            grade_name: string;
            grade_dict_id: number | null;
            grade_sort: number;
            section_id: number;
            section_name: string;
            section_order: number;
            subject_id: number;
            subject_name: string;
            subject_dict_id: number | null;
          }>
        >(Prisma.sql`
          SELECT DISTINCT
            sg.id AS grade_id,
            sg.display_name AS grade_name,
            sg.dictionary_id AS grade_dict_id,
            sg.sort_order AS grade_sort,
            sec.id AS section_id,
            sec.name AS section_name,
            sec.order_index AS section_order,
            sub.id AS subject_id,
            sub.display_name AS subject_name,
            sub.dictionary_id AS subject_dict_id
          FROM subject_section_teachers sst
          JOIN subject_sections ss ON ss.id = sst.subject_section_id AND ss.is_deleted = false
          JOIN subjects sub ON sub.id = ss.subject_id AND sub.is_deleted = false AND sub.is_active = true
          JOIN school_grades sg ON sg.id = sub.grade_id AND sg.is_deleted = false AND sg.is_active = true
          JOIN sections sec ON sec.id = ss.section_id AND sec.is_deleted = false AND sec.is_active = true
          JOIN teachers t ON t.user_id = sst.teacher_id
          JOIN users u ON u.id = t.user_id AND u.is_deleted = false AND u.is_active = true
          WHERE sst.is_active = true
            AND sst.is_deleted = false
            AND ${correlatedTeacherSql}
        `);

        const gradeMap = new Map<number, (typeof grades)[number]>();
        const sectionMap = new Map<number, (typeof sections)[number]>();
        const subjectMap = new Map<number, (typeof subjects)[number]>();

        for (const r of eligibleRows) {
          if (!gradeMap.has(r.grade_id)) {
            gradeMap.set(r.grade_id, {
              id: r.grade_id,
              name: r.grade_name,
              gradeDictionaryId: r.grade_dict_id,
              sortOrder: r.grade_sort,
            });
          }
          if (query.gradeId !== undefined && r.grade_id === query.gradeId) {
            if (!sectionMap.has(r.section_id)) {
              sectionMap.set(r.section_id, {
                id: r.section_id,
                name: r.section_name,
                gradeId: r.grade_id,
                orderIndex: r.section_order,
              });
            }
          }
          const matchesGrade =
            query.gradeId === undefined || r.grade_id === query.gradeId;
          const matchesSection =
            query.sectionId === undefined || r.section_id === query.sectionId;
          if (matchesGrade && matchesSection && !subjectMap.has(r.subject_id)) {
            subjectMap.set(r.subject_id, {
              id: r.subject_id,
              name: r.subject_name,
              gradeId: r.grade_id,
              gradeName: r.grade_name,
              subjectDictionaryId: r.subject_dict_id,
            });
          }
        }

        grades = Array.from(gradeMap.values()).sort(
          (a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name, 'ar'),
        );
        sections = Array.from(sectionMap.values()).sort(
          (a, b) => a.orderIndex - b.orderIndex || a.name.localeCompare(b.name, 'ar'),
        );
        subjects = Array.from(subjectMap.values()).sort((a, b) => {
          const ga = gradeMap.get(a.gradeId)?.sortOrder ?? 0;
          const gb = gradeMap.get(b.gradeId)?.sortOrder ?? 0;
          return ga - gb || a.name.localeCompare(b.name, 'ar');
        });
      } else {
        const subjectScopeSql = hasRelevantSubjectRestriction
          ? buildCorrelatedSubjectSql([selectedSchool.id])
          : Prisma.sql`TRUE`;

        if (hasRelevantSubjectRestriction) {
          const gradeRows = await this.prisma.$queryRaw<
            Array<{
              id: number;
              name: string;
              grade_dict_id: number | null;
              sort_order: number;
            }>
          >(Prisma.sql`
            SELECT DISTINCT
              sg.id,
              sg.display_name AS name,
              sg.dictionary_id AS grade_dict_id,
              sg.sort_order
            FROM subjects sub
            JOIN school_grades sg ON sg.id = sub.grade_id AND sg.is_deleted = false AND sg.is_active = true
            WHERE sub.school_id = ${selectedSchool.id}
              AND sub.is_deleted = false
              AND sub.is_active = true
              AND ${subjectScopeSql}
            ORDER BY sg.sort_order ASC, sg.display_name ASC
          `);
          grades = gradeRows.map((g) => ({
            id: g.id,
            name: g.name,
            gradeDictionaryId: g.grade_dict_id,
            sortOrder: g.sort_order,
          }));
        } else {
          const gradeRows = await this.prisma.schoolGrade.findMany({
            where: {
              schoolId: selectedSchool.id,
              isDeleted: false,
              isActive: true,
            },
            select: {
              id: true,
              displayName: true,
              dictionaryId: true,
              sortOrder: true,
            },
            orderBy: [{ sortOrder: 'asc' }, { displayName: 'asc' }],
          });
          grades = gradeRows.map((g) => ({
            id: g.id,
            name: g.displayName,
            gradeDictionaryId: g.dictionaryId,
            sortOrder: g.sortOrder,
          }));
        }

        if (query.gradeId !== undefined) {
          const secRows = await this.prisma.section.findMany({
            where: {
              gradeId: query.gradeId,
              isDeleted: false,
              isActive: true,
            },
            select: { id: true, name: true, gradeId: true, orderIndex: true },
            orderBy: [{ orderIndex: 'asc' }, { name: 'asc' }],
          });
          sections = secRows;
        }

        const gradeCond =
          query.gradeId !== undefined
            ? Prisma.sql`AND sub.grade_id = ${query.gradeId}`
            : Prisma.empty;
        const sectionJoin =
          query.sectionId !== undefined
            ? Prisma.sql`JOIN subject_sections ss ON ss.subject_id = sub.id AND ss.section_id = ${query.sectionId} AND ss.is_deleted = false`
            : Prisma.empty;

        const subjRows = await this.prisma.$queryRaw<
          Array<{
            id: number;
            name: string;
            grade_id: number;
            grade_name: string;
            subject_dict_id: number | null;
          }>
        >(Prisma.sql`
          SELECT DISTINCT
            sub.id,
            sub.display_name AS name,
            sub.grade_id,
            sg.display_name AS grade_name,
            sub.dictionary_id AS subject_dict_id,
            sg.sort_order AS grade_sort
          FROM subjects sub
          JOIN school_grades sg ON sg.id = sub.grade_id AND sg.is_deleted = false AND sg.is_active = true
          ${sectionJoin}
          WHERE sub.school_id = ${selectedSchool.id}
            AND sub.is_deleted = false
            AND sub.is_active = true
            ${gradeCond}
            AND ${subjectScopeSql}
          ORDER BY sg.sort_order ASC, sub.display_name ASC
        `);

        subjects = subjRows.map((s) => ({
          id: s.id,
          name: s.name,
          gradeId: s.grade_id,
          gradeName: s.grade_name,
          subjectDictionaryId: s.subject_dict_id,
        }));
      }
    } else if (effectiveSchoolIds.length > 0) {
      // وضع MULTI_SCHOOL: صفوف القاموس الموحد + مواد القاموس الموحد المتاحة فعلاً في المدارس المختارة
      const gradeDictFilter =
        query.gradeDictionaryId !== undefined
          ? Prisma.sql`AND sd.grade_dictionary_id = ${query.gradeDictionaryId}`
          : Prisma.empty;

      if (hasRelevantTeacherRestriction) {
        const correlatedTeacherSql = buildCorrelatedTeacherAssignmentSql(
          scope,
          'sub.school_id',
          'sub.dictionary_id',
          'sst.teacher_id',
          effectiveSchoolIds,
        );

        const gdRows = await this.prisma.$queryRaw<
          Array<{ id: number; name: string; sort_order: number }>
        >(Prisma.sql`
          SELECT DISTINCT gd.id, gd."defaultName" AS name, gd."sortOrder" AS sort_order
          FROM (
            SELECT COALESCE(sg.dictionary_id, sd.grade_dictionary_id) AS gd_id
            FROM subject_section_teachers sst
            JOIN subject_sections ss ON ss.id = sst.subject_section_id AND ss.is_deleted = false
            JOIN subjects sub ON sub.id = ss.subject_id AND sub.is_deleted = false AND sub.is_active = true
            JOIN school_grades sg ON sg.id = sub.grade_id AND sg.is_deleted = false AND sg.is_active = true
            LEFT JOIN subject_dictionary sd ON sd.id = sub.dictionary_id AND sd.is_deleted = false AND sd.is_active = true
            JOIN teachers t ON t.user_id = sst.teacher_id
            JOIN users u ON u.id = t.user_id AND u.is_deleted = false AND u.is_active = true
            WHERE sst.is_active = true
              AND sst.is_deleted = false
              AND ${correlatedTeacherSql}
              AND COALESCE(sg.dictionary_id, sd.grade_dictionary_id) IS NOT NULL
          ) resolved_gd
          JOIN "GradeDictionary" gd ON gd.id = resolved_gd.gd_id AND gd."isDeleted" = false AND gd."isActive" = true
          ORDER BY gd."sortOrder" ASC, gd."defaultName" ASC
        `);
        gradeDictionaries = gdRows.map((g) => ({
          id: g.id,
          name: g.name,
          sortOrder: g.sort_order,
        }));

        const sdRows = await this.prisma.$queryRaw<
          Array<{
            id: number;
            default_name: string;
            grade_dict_id: number;
            grade_name: string | null;
            grade_sort: number;
            sort_order: number;
          }>
        >(Prisma.sql`
          SELECT DISTINCT
            sd.id,
            sd.default_name,
            sd.grade_dictionary_id AS grade_dict_id,
            gd."defaultName" AS grade_name,
            gd."sortOrder" AS grade_sort,
            sd.sort_order
          FROM subject_section_teachers sst
          JOIN subject_sections ss ON ss.id = sst.subject_section_id AND ss.is_deleted = false
          JOIN subjects sub ON sub.id = ss.subject_id AND sub.is_deleted = false AND sub.is_active = true
          JOIN subject_dictionary sd ON sd.id = sub.dictionary_id AND sd.is_deleted = false AND sd.is_active = true
          JOIN "GradeDictionary" gd ON gd.id = sd.grade_dictionary_id AND gd."isDeleted" = false AND gd."isActive" = true
          JOIN teachers t ON t.user_id = sst.teacher_id
          JOIN users u ON u.id = t.user_id AND u.is_deleted = false AND u.is_active = true
          WHERE sst.is_active = true
            AND sst.is_deleted = false
            AND ${correlatedTeacherSql}
            ${gradeDictFilter}
          ORDER BY gd."sortOrder" ASC, sd.sort_order ASC, sd.default_name ASC
        `);
        subjectDictionaries = sdRows.map((s) => ({
          id: s.id,
          defaultName: s.default_name,
          gradeDictionaryId: s.grade_dict_id,
          gradeName: s.grade_name,
        }));
      } else {
        const subjectScopeSql = hasRelevantSubjectRestriction
          ? buildCorrelatedSubjectSql(effectiveSchoolIds)
          : Prisma.sql`TRUE`;

        const gdRows = await this.prisma.$queryRaw<
          Array<{ id: number; name: string; sort_order: number }>
        >(Prisma.sql`
          SELECT DISTINCT gd.id, gd."defaultName" AS name, gd."sortOrder" AS sort_order
          FROM (
            SELECT sg.dictionary_id AS gd_id
            FROM school_grades sg
            ${
              hasRelevantSubjectRestriction
                ? Prisma.sql`JOIN subjects sub ON sub.grade_id = sg.id AND sub.is_deleted = false AND sub.is_active = true AND ${subjectScopeSql}`
                : Prisma.empty
            }
            WHERE sg.school_id = ANY(${effectiveSchoolIds}::int[])
              AND sg.is_deleted = false
              AND sg.is_active = true
              AND sg.dictionary_id IS NOT NULL
            UNION
            SELECT sd.grade_dictionary_id AS gd_id
            FROM subjects sub
            JOIN school_grades sg ON sg.id = sub.grade_id AND sg.is_deleted = false AND sg.is_active = true
            JOIN subject_dictionary sd ON sd.id = sub.dictionary_id AND sd.is_deleted = false AND sd.is_active = true
            WHERE sub.school_id = ANY(${effectiveSchoolIds}::int[])
              AND sub.is_deleted = false
              AND sub.is_active = true
              AND ${subjectScopeSql}
          ) resolved_gd
          JOIN "GradeDictionary" gd ON gd.id = resolved_gd.gd_id AND gd."isDeleted" = false AND gd."isActive" = true
          ORDER BY gd."sortOrder" ASC, gd."defaultName" ASC
        `);
        gradeDictionaries = gdRows.map((g) => ({
          id: g.id,
          name: g.name,
          sortOrder: g.sort_order,
        }));

        const sdRows = await this.prisma.$queryRaw<
          Array<{
            id: number;
            default_name: string;
            grade_dict_id: number;
            grade_name: string | null;
            grade_sort: number;
            sort_order: number;
          }>
        >(Prisma.sql`
          SELECT DISTINCT
            sd.id,
            sd.default_name,
            sd.grade_dictionary_id AS grade_dict_id,
            gd."defaultName" AS grade_name,
            gd."sortOrder" AS grade_sort,
            sd.sort_order
          FROM subjects sub
          JOIN subject_dictionary sd ON sd.id = sub.dictionary_id AND sd.is_deleted = false AND sd.is_active = true
          JOIN "GradeDictionary" gd ON gd.id = sd.grade_dictionary_id AND gd."isDeleted" = false AND gd."isActive" = true
          WHERE sub.school_id = ANY(${effectiveSchoolIds}::int[])
            AND sub.is_deleted = false
            AND sub.is_active = true
            AND ${subjectScopeSql}
            ${gradeDictFilter}
          ORDER BY gd."sortOrder" ASC, sd.sort_order ASC, sd.default_name ASC
        `);
        subjectDictionaries = sdRows.map((s) => ({
          id: s.id,
          defaultName: s.default_name,
          gradeDictionaryId: s.grade_dict_id,
          gradeName: s.grade_name,
        }));
      }
    }

    return {
      mode,
      fixedSchool,
      districts: districtsRaw,
      schools: isSchoolViewer
        ? []
        : schools.map(({ id: _id, ...rest }) => rest),
      gradeDictionaries,
      subjectDictionaries,
      grades,
      sections,
      subjects,
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // الشاشة 1: اللوحة الرئيسية — GET /api/v1/supervision/dashboard/overview
  // ═══════════════════════════════════════════════════════════════════════════
  async getDashboardOverview(
    actor: SupervisionAuthenticatedActor,
    query: DashboardOverviewQueryDto,
  ) {
    const ctx = await this.ctxService.resolveContext(actor, query);
    const isProvinceLevel =
      ctx.scope.role === 'PROVINCE_EDUCATION_DIRECTOR' ||
      ctx.scope.role === 'PROVINCE_REPORT_VIEWER' ||
      ctx.scope.role === 'PROVINCE_GUIDANCE_DIRECTOR';
    const breakdownLevel = isProvinceLevel ? 'DISTRICT' : 'SCHOOL';

    if (ctx.effectiveSchoolIds.length === 0) {
      const meta = await this.ctxService.buildMeta(ctx, {
        dataFreshnessMode: 'LIVE',
      });
      return {
        data: {
          kpis: this.emptyKpis(),
          breakdownLevel,
          breakdownRows: [],
          activityTrend: [],
        },
        meta,
      };
    }

    const [
      schoolsMeta,
      studentMetricsResult,
      schoolLessonActivity,
      activeTeachersCount,
      activityTrend,
    ] = await Promise.all([
      this.loadSchoolsBaseMetadata(ctx.effectiveSchoolIds),
      this.loadStudentMetrics(ctx),
      this.loadLessonActivityBySchool(ctx),
      this.countActiveTeachers(ctx),
      this.loadActivityTrend(ctx),
    ]);

    const { rows: studentRows, freshnessMode, oldestAggregatedAt } =
      studentMetricsResult;

    const kpis = this.aggregateKpis(
      schoolsMeta,
      studentRows,
      schoolLessonActivity,
      activeTeachersCount,
    );

    const breakdownRows = isProvinceLevel
      ? this.buildDistrictBreakdown(schoolsMeta, studentRows, schoolLessonActivity)
      : this.buildSchoolBreakdown(schoolsMeta, studentRows, schoolLessonActivity);

    const meta = await this.ctxService.buildMeta(ctx, {
      dataFreshnessMode: freshnessMode,
      asOfDate: freshnessMode === 'SNAPSHOT' ? oldestAggregatedAt : ctx.now,
    });

    return {
      data: {
        kpis,
        breakdownLevel,
        breakdownRows,
        activityTrend,
      },
      meta,
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // الشاشة 2: قائمة ومقارنة المدارس — GET /api/v1/supervision/schools
  // ═══════════════════════════════════════════════════════════════════════════
  async listSchools(
    actor: SupervisionAuthenticatedActor,
    query: SchoolsReportQueryDto,
  ) {
    const ctx = await this.ctxService.resolveContext(actor, query);
    const page = query.page ?? 1;
    const limit = query.limit ?? 25;

    if (ctx.effectiveSchoolIds.length === 0) {
      const meta = await this.ctxService.buildMeta(ctx, {
        dataFreshnessMode: 'LIVE',
        pagination: { page, limit, total: 0 },
      });
      return { data: { items: [] }, meta };
    }

    const [schoolsMeta, studentMetricsResult, schoolLessonActivity, teachersBySchool] =
      await Promise.all([
        this.loadSchoolsBaseMetadata(ctx.effectiveSchoolIds),
        this.loadStudentMetrics(ctx),
        this.loadLessonActivityBySchool(ctx),
        this.countActiveTeachersBySchool(ctx),
      ]);

    const { rows: studentRows, freshnessMode, oldestAggregatedAt } =
      studentMetricsResult;

    // تجميع مؤشرات الطلاب حسب المدرسة (وفق R-01: متوسط نسب الطلاب مباشرة داخل المدرسة)
    const studentsBySchool = new Map<number, StudentMetricRow[]>();
    for (const r of studentRows) {
      const list = studentsBySchool.get(r.school_id) ?? [];
      list.push(r);
      studentsBySchool.set(r.school_id, list);
    }

    let items = schoolsMeta.map((s) => {
      const sStudents = studentsBySchool.get(s.id) ?? [];
      const activity = schoolLessonActivity.get(s.id);
      const studentAgg = this.summarizeStudents(sStudents);
      const schoolStatus = s.studentAccountsReadyAt
        ? 'ACCOUNTS_CREATED'
        : 'NOT_SUBMITTED';
      const teachingStarted = (activity?.totalTermPublished ?? 0) > 0;

      return {
        schoolUuid: s.uuid,
        name: s.displayName || s.name,
        district: s.districtId
          ? { id: s.districtId, name: s.districtName ?? '' }
          : null,
        sector: s.sector,
        schoolStatus,
        studentAccountsReadyAt: toAdenIsoString(s.studentAccountsReadyAt),
        teachingStarted,
        firstLessonPublishedAt: toAdenIsoString(
          activity?.firstLessonPublishedAt ?? null,
        ),
        studentAccountsCreatedCount: studentAgg.created,
        studentsLoggedInCount: studentAgg.loggedIn,
        activeTeachersCount: teachersBySchool.get(s.id) ?? 0,
        publishedLessonsCount: activity?.publishedInPeriod ?? 0,
        completedLessonsInPeriodCount: activity?.completedInPeriod ?? 0,
        avgCompletionPercent: studentAgg.avgCompletionPercent,
        studentsWithDueLessonsCount: studentAgg.studentsWithDue,
        avgUnderstandingPercent: studentAgg.avgUnderstandingPercent,
        studentsWithResultsCount: studentAgg.studentsWithResults,
      };
    });

    // فلاتر إضافية (schoolStatus, teachingStarted, search)
    if (query.schoolStatus) {
      items = items.filter((i) => i.schoolStatus === query.schoolStatus);
    }
    if (query.teachingStarted !== undefined) {
      items = items.filter((i) => i.teachingStarted === query.teachingStarted);
    }
    if (query.search && query.search.trim().length > 0) {
      const needle = query.search.trim().toLowerCase();
      items = items.filter((i) => i.name.toLowerCase().includes(needle));
    }

    // ترتيب مع ضمان NULLS LAST للنسب (URS §4)
    const sortBy = query.sortBy ?? 'avgCompletionPercent';
    const dir = query.sortDir === 'asc' ? 1 : -1;
    items.sort((a, b) => {
      if (sortBy === 'name') {
        return a.name.localeCompare(b.name, 'ar') * dir;
      }
      const va = a[sortBy];
      const vb = b[sortBy];
      if (va === null && vb === null) return a.name.localeCompare(b.name, 'ar');
      if (va === null) return 1; // NULLS LAST
      if (vb === null) return -1; // NULLS LAST
      if (va !== vb) return (va - vb) * dir;
      return a.name.localeCompare(b.name, 'ar');
    });

    const total = items.length;
    const paged = items.slice((page - 1) * limit, page * limit);

    const meta = await this.ctxService.buildMeta(ctx, {
      dataFreshnessMode: freshnessMode,
      asOfDate: freshnessMode === 'SNAPSHOT' ? oldestAggregatedAt : ctx.now,
      pagination: { page, limit, total },
    });

    return {
      data: { items: paged },
      meta,
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // الشاشة 3: صفحة المدرسة — GET /api/v1/supervision/schools/:schoolUuid
  // ═══════════════════════════════════════════════════════════════════════════
  async getSchoolDetail(
    actor: SupervisionAuthenticatedActor,
    schoolUuid: string,
    query: SchoolDetailQueryDto,
  ) {
    const ctx = await this.ctxService.resolveContext(actor, query, {
      forceSchoolUuid: schoolUuid,
    });
    if (ctx.effectiveSchoolIds.length === 0) {
      throw new NotFoundException({
        errorCode: 'RESOURCE_NOT_FOUND',
        message: SUPERVISION_NOT_FOUND_MESSAGE,
      });
    }
    const schoolId = ctx.effectiveSchoolIds[0];

    const [
      schoolsMeta,
      principalUser,
      studentMetricsResult,
      schoolLessonActivity,
      activeTeachersCount,
      sectionsMeta,
      sectionLessonActivity,
    ] = await Promise.all([
      this.loadSchoolsBaseMetadata([schoolId]),
      this.prisma.user.findFirst({
        where: {
          schoolId,
          userType: 'ADMIN',
          isActive: true,
          isDeleted: false,
        },
        select: { name: true, phone: true },
        orderBy: { id: 'asc' },
      }),
      this.loadStudentMetrics(ctx),
      this.loadLessonActivityBySchool(ctx),
      this.countActiveTeachers(ctx),
      this.prisma.section.findMany({
        where: {
          isDeleted: false,
          isActive: true,
          grade: { schoolId, isDeleted: false, isActive: true },
        },
        select: {
          id: true,
          name: true,
          orderIndex: true,
          grade: { select: { id: true, displayName: true, sortOrder: true } },
        },
        orderBy: [
          { grade: { sortOrder: 'asc' } },
          { orderIndex: 'asc' },
          { id: 'asc' },
        ],
      }),
      this.loadLessonActivityBySection(ctx, schoolId),
    ]);

    const s = schoolsMeta[0];
    if (!s) {
      throw new NotFoundException({
        errorCode: 'RESOURCE_NOT_FOUND',
        message: SUPERVISION_NOT_FOUND_MESSAGE,
      });
    }

    const { rows: studentRows, freshnessMode, oldestAggregatedAt } =
      studentMetricsResult;

    const kpis = this.aggregateKpis(
      schoolsMeta,
      studentRows,
      schoolLessonActivity,
      activeTeachersCount,
    );

    const studentsBySection = new Map<number, StudentMetricRow[]>();
    for (const r of studentRows) {
      const list = studentsBySection.get(r.section_id) ?? [];
      list.push(r);
      studentsBySection.set(r.section_id, list);
    }

    const sectionsComparison = sectionsMeta.map((sec) => {
      const secStudents = studentsBySection.get(sec.id) ?? [];
      const agg = this.summarizeStudents(secStudents);
      const secAct = sectionLessonActivity.get(sec.id);
      return {
        gradeId: sec.grade.id,
        gradeName: sec.grade.displayName,
        sectionId: sec.id,
        sectionName: sec.name,
        studentAccountsCreatedCount: agg.created,
        studentsLoggedInCount: agg.loggedIn,
        publishedLessonsCount: secAct?.publishedInPeriod ?? 0,
        completedLessonsInPeriodCount: secAct?.completedInPeriod ?? 0,
        avgCompletionPercent: agg.avgCompletionPercent,
        studentsWithDueLessonsCount: agg.studentsWithDue,
        avgUnderstandingPercent: agg.avgUnderstandingPercent,
        studentsWithResultsCount: agg.studentsWithResults,
      };
    });

    const activity = schoolLessonActivity.get(schoolId);
    const contactPhone = normalizeWhatsappPhone(
      principalUser?.phone ?? s.phone ?? null,
    );

    const meta = await this.ctxService.buildMeta(ctx, {
      dataFreshnessMode: freshnessMode,
      asOfDate: freshnessMode === 'SNAPSHOT' ? oldestAggregatedAt : ctx.now,
      schoolUuid: s.uuid,
    });

    return {
      data: {
        school: {
          schoolUuid: s.uuid,
          name: s.displayName || s.name,
          district: s.districtId
            ? { id: s.districtId, name: s.districtName ?? '' }
            : null,
          province: s.provinceId
            ? { id: s.provinceId, name: s.provinceName ?? '' }
            : null,
          sector: s.sector,
          schoolStatus: s.studentAccountsReadyAt
            ? 'ACCOUNTS_CREATED'
            : 'NOT_SUBMITTED',
          studentAccountsReadyAt: toAdenIsoString(s.studentAccountsReadyAt),
          teachingStarted: (activity?.totalTermPublished ?? 0) > 0,
          firstLessonPublishedAt: toAdenIsoString(
            activity?.firstLessonPublishedAt ?? null,
          ),
        },
        principalContact: {
          name: principalUser?.name ?? null,
          phone: contactPhone.phone,
          whatsappAvailable: contactPhone.whatsappAvailable,
          whatsappPhoneE164: contactPhone.whatsappPhoneE164,
        },
        kpis,
        sectionsComparison,
      },
      meta,
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // الشاشة 4أ و4ج: قائمة ومقارنة المعلمين — GET /api/v1/supervision/teachers
  // ═══════════════════════════════════════════════════════════════════════════
  async listTeachers(
    actor: SupervisionAuthenticatedActor,
    query: TeachersReportQueryDto,
  ) {
    const ctx = await this.ctxService.resolveContext(actor, query);
    const page = query.page ?? 1;
    const limit = query.limit ?? 25;

    if (ctx.effectiveSchoolIds.length === 0) {
      const meta = await this.ctxService.buildMeta(ctx, {
        dataFreshnessMode: 'LIVE',
        gradeId: query.gradeId,
        pagination: { page, limit, total: 0 },
      });
      return { data: { items: [] }, meta };
    }

    if (query.gradeId !== undefined || query.sectionId !== undefined) {
      await this.ctxService.assertGradeAndSectionInScope(
        ctx.effectiveSchoolIds,
        query.gradeId,
        query.sectionId,
      );
    }
    if (query.subjectId !== undefined) {
      await this.ctxService.assertSubjectInScope(
        ctx.effectiveSchoolIds,
        query.subjectId,
        query.gradeId,
      );
    }

    const correlatedTeacherSql = buildCorrelatedTeacherAssignmentSql(
      ctx.scope,
      'sub.school_id',
      'sub.dictionary_id',
      'sst.teacher_id',
      ctx.effectiveSchoolIds,
    );
    const correlatedLessonSql = buildCorrelatedLessonSql(
      ctx.scope,
      'l',
      'sub',
      ctx.effectiveSchoolIds,
    );
    const dictFilterSub = ctx.subjectDictionaryId
      ? Prisma.sql`AND sub.dictionary_id = ${ctx.subjectDictionaryId}`
      : Prisma.empty;
    const subjectIdCond =
      query.subjectId !== undefined
        ? Prisma.sql`AND sub.id = ${query.subjectId}`
        : Prisma.empty;
    const gradeDictCond =
      query.gradeDictionaryId !== undefined
        ? Prisma.sql`AND (sg.dictionary_id = ${query.gradeDictionaryId} OR EXISTS (SELECT 1 FROM subject_dictionary sd_gd WHERE sd_gd.id = sub.dictionary_id AND sd_gd.is_deleted = false AND sd_gd.grade_dictionary_id = ${query.gradeDictionaryId}))`
        : Prisma.empty;
    const gradeIdCond =
      query.gradeId !== undefined
        ? Prisma.sql`AND sub.grade_id = ${query.gradeId}`
        : Prisma.empty;
    const sectionAssignCond =
      query.sectionId !== undefined
        ? Prisma.sql`AND ss.section_id = ${query.sectionId}`
        : Prisma.empty;
    const sectionLessonCond =
      query.sectionId !== undefined
        ? Prisma.sql`AND lt.section_id = ${query.sectionId}`
        : Prisma.empty;
    const searchFilter =
      query.search && query.search.trim().length > 0
        ? Prisma.sql`AND u.name ILIKE ${`%${query.search.trim()}%`}`
        : Prisma.empty;

    // 1) جميع المعلمين النشطين المسندين داخل النطاق المترابط (يشمل غير الناشرين خلال الفترة!)
    const assignmentRows = await this.prisma.$queryRaw<
      Array<{
        teacher_id: number;
        teacher_uuid: string;
        teacher_name: string;
        school_id: number;
        school_uuid: string;
        school_name: string;
        subject_id: number;
        subject_dictionary_id: number | null;
        subject_name: string;
        grade_name: string;
        grade_sort: number;
        section_id: number;
      }>
    >(Prisma.sql`
      SELECT DISTINCT
        u.id AS teacher_id,
        u.uuid AS teacher_uuid,
        u.name AS teacher_name,
        s.id AS school_id,
        s.uuid AS school_uuid,
        COALESCE(NULLIF(BTRIM(s."displayName"), ''), s.name) AS school_name,
        sub.id AS subject_id,
        sub.dictionary_id AS subject_dictionary_id,
        sub.display_name AS subject_name,
        sg.display_name AS grade_name,
        sg.sort_order AS grade_sort,
        ss.section_id
      FROM subject_section_teachers sst
      JOIN subject_sections ss ON ss.id = sst.subject_section_id AND ss.is_deleted = false
      JOIN subjects sub ON sub.id = ss.subject_id AND sub.is_deleted = false AND sub.is_active = true
      JOIN school_grades sg ON sg.id = sub.grade_id AND sg.is_deleted = false
      JOIN sections sec ON sec.id = ss.section_id AND sec.is_deleted = false AND sec.is_active = true
      JOIN teachers t ON t.user_id = sst.teacher_id
      JOIN users u ON u.id = t.user_id AND u.is_deleted = false AND u.is_active = true
      JOIN "School" s ON s.id = sub.school_id AND s."isDeleted" = false AND s."isActive" = true AND s.is_excluded_from_supervision = false
      WHERE sst.is_active = true
        AND sst.is_deleted = false
        AND ${correlatedTeacherSql}
        ${dictFilterSub}
        ${subjectIdCond}
        ${gradeDictCond}
        ${gradeIdCond}
        ${sectionAssignCond}
        ${searchFilter}
    `);

    if (assignmentRows.length === 0) {
      const meta = await this.ctxService.buildMeta(ctx, {
        dataFreshnessMode: 'LIVE',
        gradeId: query.gradeId,
        pagination: { page, limit, total: 0 },
      });
      return { data: { items: [] }, meta };
    }

    // تجميع المواد والصفوف والشعب المسندة لكل معلم
    const teacherMap = new Map<
      number,
      {
        teacherId: number;
        teacherUuid: string;
        name: string;
        schoolId: number;
        schoolUuid: string;
        schoolName: string;
        subjects: Map<
          number,
          {
            subjectId: number;
            subjectDictionaryId: number | null;
            name: string;
            gradeName: string;
            gradeSort: number;
            sectionIds: Set<number>;
          }
        >;
        grades: Set<string>;
        sectionIds: Set<number>;
      }
    >();

    for (const r of assignmentRows) {
      let entry = teacherMap.get(r.teacher_id);
      if (!entry) {
        entry = {
          teacherId: r.teacher_id,
          teacherUuid: r.teacher_uuid,
          name: r.teacher_name,
          schoolId: r.school_id,
          schoolUuid: r.school_uuid,
          schoolName: r.school_name,
          subjects: new Map(),
          grades: new Set(),
          sectionIds: new Set(),
        };
        teacherMap.set(r.teacher_id, entry);
      }
      let subj = entry.subjects.get(r.subject_id);
      if (!subj) {
        subj = {
          subjectId: r.subject_id,
          subjectDictionaryId: r.subject_dictionary_id,
          name: r.subject_name,
          gradeName: r.grade_name,
          gradeSort: r.grade_sort,
          sectionIds: new Set(),
        };
        entry.subjects.set(r.subject_id, subj);
      }
      subj.sectionIds.add(r.section_id);
      entry.grades.add(r.grade_name);
      entry.sectionIds.add(r.section_id);
    }

    const teacherIds = Array.from(teacherMap.keys());
    const periodStartCond = ctx.period.startAt
      ? Prisma.sql`AND lt.published_at >= ${ctx.period.startAt}`
      : Prisma.empty;
    const periodStartCompCond = ctx.period.startAt
      ? Prisma.sql`AND p.effective_completed_at >= ${ctx.period.startAt}`
      : Prisma.empty;
    const periodStartResCond = ctx.period.startAt
      ? Prisma.sql`AND r.effective_event_at >= ${ctx.period.startAt}`
      : Prisma.empty;

    // 2) إحصاءات النشر والإكمال والفهم لكل معلم (داخل نطاق الموجه المترابط نفسه!)
    const teacherStatsMap = new Map<
      number,
      {
        publishedLessonsCount: number;
        lastPublishedAt: Date | null;
        targetStudentsCount: number;
        completedLessonsInPeriodCount: number;
        avgCompletionPercent: number | null;
        studentsWithDueLessonsCount: number;
        avgUnderstandingPercent: number | null;
        studentsWithResultsCount: number;
      }
    >();

    if (ctx.termIds.length > 0 && teacherIds.length > 0) {
      const statRows = await this.prisma.$queryRaw<
        Array<{
          teacher_id: number;
          published_lessons_count: number;
          last_published_at: Date | null;
          target_students_count: number;
          completed_in_period_count: number;
          avg_completion_percent: string | null;
          students_with_due_count: number;
          avg_understanding_percent: string | null;
          students_with_results_count: number;
        }>
      >(Prisma.sql`
        WITH scoped_lessons AS (
          SELECT
            l.id AS lesson_id,
            l.school_id,
            l.year_id,
            l.term_id,
            l.teacher_id,
            lt.section_id,
            lt.published_at
          FROM lesson_targets lt
          JOIN lessons l ON l.id = lt.lesson_id
          JOIN lesson_templates tpl ON tpl.id = l.template_id
          JOIN subjects sub ON sub.id = l.subject_id
          JOIN school_grades sg ON sg.id = sub.grade_id AND sg.is_deleted = false
          WHERE l.teacher_id = ANY(${teacherIds}::int[])
            AND l.term_id = ANY(${ctx.termIds}::int[])
            AND l.is_deleted = false
            AND l.is_active = true
            AND tpl.is_deleted = false
            AND lt.published_at IS NOT NULL
            AND lt.published_at < ${ctx.period.cutoffAt}
            AND ${correlatedLessonSql}
            ${dictFilterSub}
            ${subjectIdCond}
            ${gradeDictCond}
            ${gradeIdCond}
            ${sectionLessonCond}
        ),
        pub_stats AS (
          SELECT
            teacher_id,
            COUNT(*) FILTER (WHERE TRUE ${periodStartCond})::int AS published_lessons_count,
            MAX(published_at) FILTER (WHERE TRUE ${periodStartCond}) AS last_published_at
          FROM scoped_lessons
          GROUP BY teacher_id
        ),
        teacher_active_students AS (
          SELECT DISTINCT
            sl.teacher_id,
            e.student_id,
            e.section_id
          FROM scoped_lessons sl
          JOIN student_enrollments e
            ON e.section_id = sl.section_id
           AND e.year_id = sl.year_id
           AND e.status = 'ACTIVE'
           AND e.is_deleted = false
          JOIN users u
            ON u.id = e.student_id
           AND u.school_id = sl.school_id
           AND u.user_type = 'STUDENT'
           AND u.is_active = true
           AND u.is_deleted = false
        ),
        due_per_student AS (
          SELECT
            sl.teacher_id,
            tas.student_id,
            COUNT(DISTINCT sl.lesson_id)::int AS due_count,
            COUNT(DISTINCT sl.lesson_id) FILTER (WHERE p.id IS NOT NULL)::int AS completed_due_count,
            COUNT(DISTINCT sl.lesson_id) FILTER (
              WHERE p.id IS NOT NULL ${periodStartCompCond}
            )::int AS completed_in_period_count
          FROM scoped_lessons sl
          JOIN teacher_active_students tas
            ON tas.teacher_id = sl.teacher_id
           AND tas.section_id = sl.section_id
          LEFT JOIN student_lesson_progress p
            ON p.student_id = tas.student_id
           AND p.lesson_id = sl.lesson_id
           AND p.is_deleted = false
           AND p.status = 'COMPLETED'
           AND p.effective_completed_at >= sl.published_at
           AND p.effective_completed_at < ${ctx.period.cutoffAt}
          GROUP BY sl.teacher_id, tas.student_id
        ),
        latest_attempts AS (
          SELECT DISTINCT ON (sl.teacher_id, r.student_id, r.lesson_id)
            sl.teacher_id,
            r.student_id,
            r.lesson_id,
            r.earned_points,
            r.total_points
          FROM scoped_lessons sl
          JOIN teacher_active_students tas
            ON tas.teacher_id = sl.teacher_id
           AND tas.section_id = sl.section_id
          JOIN student_lesson_results r
            ON r.student_id = tas.student_id
           AND r.lesson_id = sl.lesson_id
          WHERE r.is_deleted = false
            AND r.total_points > 0
            AND r.effective_event_at >= sl.published_at
            AND r.effective_event_at < ${ctx.period.cutoffAt}
            ${periodStartResCond}
          ORDER BY
            sl.teacher_id,
            r.student_id,
            r.lesson_id,
            r.effective_event_at DESC,
            r.accepted_at DESC,
            r.version DESC,
            r.id DESC
        ),
        und_per_student AS (
          SELECT
            teacher_id,
            student_id,
            (SUM(earned_points)::numeric / NULLIF(SUM(total_points)::numeric, 0)) * 100.0 AS und_pct
          FROM latest_attempts
          GROUP BY teacher_id, student_id
        ),
        completion_agg AS (
          SELECT
            teacher_id,
            COUNT(DISTINCT student_id)::int AS target_students_count,
            COALESCE(SUM(completed_in_period_count), 0)::int AS completed_in_period_count,
            COUNT(*) FILTER (WHERE due_count > 0)::int AS students_with_due_count,
            AVG(
              CASE WHEN due_count > 0 THEN (completed_due_count::numeric / due_count::numeric) * 100.0 ELSE NULL END
            ) AS avg_completion_percent
          FROM due_per_student
          GROUP BY teacher_id
        ),
        und_agg AS (
          SELECT
            teacher_id,
            COUNT(*) FILTER (WHERE und_pct IS NOT NULL)::int AS students_with_results_count,
            AVG(und_pct) AS avg_understanding_percent
          FROM und_per_student
          GROUP BY teacher_id
        )
        SELECT
          ps.teacher_id,
          ps.published_lessons_count,
          ps.last_published_at,
          COALESCE(ca.target_students_count, 0)::int AS target_students_count,
          COALESCE(ca.completed_in_period_count, 0)::int AS completed_in_period_count,
          ca.avg_completion_percent::text AS avg_completion_percent,
          COALESCE(ca.students_with_due_count, 0)::int AS students_with_due_count,
          ua.avg_understanding_percent::text AS avg_understanding_percent,
          COALESCE(ua.students_with_results_count, 0)::int AS students_with_results_count
        FROM pub_stats ps
        LEFT JOIN completion_agg ca ON ca.teacher_id = ps.teacher_id
        LEFT JOIN und_agg ua ON ua.teacher_id = ps.teacher_id
      `);

      for (const row of statRows) {
        teacherStatsMap.set(row.teacher_id, {
          publishedLessonsCount: row.published_lessons_count,
          lastPublishedAt: row.last_published_at,
          targetStudentsCount: row.target_students_count,
          completedLessonsInPeriodCount: row.completed_in_period_count,
          avgCompletionPercent: round1(row.avg_completion_percent),
          studentsWithDueLessonsCount: row.students_with_due_count,
          avgUnderstandingPercent: round1(row.avg_understanding_percent),
          studentsWithResultsCount: row.students_with_results_count,
        });
      }
    }

    let items = Array.from(teacherMap.values()).map((t) => {
      const st = teacherStatsMap.get(t.teacherId);
      const publishedCount = st?.publishedLessonsCount ?? 0;
      return {
        teacherUuid: t.teacherUuid,
        name: t.name,
        school: { schoolUuid: t.schoolUuid, name: t.schoolName },
        subjects: Array.from(t.subjects.values())
          .sort(
            (a, b) =>
              a.gradeSort - b.gradeSort ||
              a.name.localeCompare(b.name, 'ar'),
          )
          .map((s) => ({
            subjectId: s.subjectId,
            subjectDictionaryId: s.subjectDictionaryId,
            name: s.name,
            gradeName: s.gradeName,
            sectionsCount: s.sectionIds.size,
          })),
        assignedGrades: Array.from(t.grades),
        assignedSectionsCount: t.sectionIds.size,
        publishingStatus:
          publishedCount > 0 ? 'PUBLISHED' : 'NO_LESSONS_IN_PERIOD',
        publishedLessonsCount: publishedCount,
        lastPublishedAt: toAdenIsoString(st?.lastPublishedAt ?? null),
        targetStudentsCount: st?.targetStudentsCount ?? 0,
        completedLessonsInPeriodCount: st?.completedLessonsInPeriodCount ?? 0,
        avgCompletionPercent: st?.avgCompletionPercent ?? null,
        studentsWithDueLessonsCount: st?.studentsWithDueLessonsCount ?? 0,
        avgUnderstandingPercent: st?.avgUnderstandingPercent ?? null,
        studentsWithResultsCount: st?.studentsWithResultsCount ?? 0,
      };
    });

    if (query.publishingStatus) {
      items = items.filter((i) => i.publishingStatus === query.publishingStatus);
    }

    const sortBy = query.sortBy ?? 'publishedLessonsCount';
    const dir = query.sortDir === 'asc' ? 1 : -1;
    items.sort((a, b) => {
      if (sortBy === 'name') return a.name.localeCompare(b.name, 'ar') * dir;
      if (sortBy === 'lastPublishedAt') {
        const ta = a.lastPublishedAt ? Date.parse(a.lastPublishedAt) : null;
        const tb = b.lastPublishedAt ? Date.parse(b.lastPublishedAt) : null;
        if (ta === null && tb === null) return a.name.localeCompare(b.name, 'ar');
        if (ta === null) return 1;
        if (tb === null) return -1;
        return (ta - tb) * dir;
      }
      const va = a[sortBy];
      const vb = b[sortBy];
      if (va === null && vb === null) return a.name.localeCompare(b.name, 'ar');
      if (va === null) return 1;
      if (vb === null) return -1;
      if (va !== vb) return (va - vb) * dir;
      return a.name.localeCompare(b.name, 'ar');
    });

    const total = items.length;
    const paged = items.slice((page - 1) * limit, page * limit);
    const meta = await this.ctxService.buildMeta(ctx, {
      dataFreshnessMode: 'LIVE',
      gradeId: query.gradeId,
      pagination: { page, limit, total },
    });

    return {
      data: { items: paged },
      meta,
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // الشاشة 4ب: تفاصيل دروس معلم محدد — GET /api/v1/supervision/teachers/:teacherUuid/lessons
  // ═══════════════════════════════════════════════════════════════════════════
  async getTeacherLessons(
    actor: SupervisionAuthenticatedActor,
    teacherUuid: string,
    query: TeacherLessonsQueryDto,
  ) {
    const ctx = await this.ctxService.resolveContext(actor, query);
    const page = query.page ?? 1;
    const limit = query.limit ?? 25;

    const teacherUser = await this.prisma.user.findUnique({
      where: { uuid: teacherUuid },
      select: {
        id: true,
        uuid: true,
        name: true,
        schoolId: true,
        isDeleted: true,
        isActive: true,
        userType: true,
        school: {
          select: {
            id: true,
            uuid: true,
            name: true,
            displayName: true,
            isDeleted: true,
            isActive: true,
            isExcludedFromSupervision: true,
          },
        },
        teacher: { select: { userId: true } },
      },
    });

    if (
      !teacherUser ||
      teacherUser.isDeleted ||
      !teacherUser.isActive ||
      !teacherUser.teacher ||
      !teacherUser.school ||
      teacherUser.school.isDeleted ||
      !teacherUser.school.isActive ||
      teacherUser.school.isExcludedFromSupervision ||
      !ctx.effectiveSchoolIds.includes(teacherUser.school.id)
    ) {
      throw new NotFoundException({
        errorCode: 'RESOURCE_NOT_FOUND',
        message: SUPERVISION_NOT_FOUND_MESSAGE,
      });
    }

    const schoolId = teacherUser.school.id;
    const correlatedTeacherSql = buildCorrelatedTeacherAssignmentSql(
      ctx.scope,
      'sub.school_id',
      'sub.dictionary_id',
      'sst.teacher_id',
      [schoolId],
    );
    const correlatedLessonSql = buildCorrelatedLessonSql(
      ctx.scope,
      'l',
      'sub',
      [schoolId],
    );

    // التحقق الصارم للموجه: هل للمعلم إسناد أو درس واحد على الأقل داخل نطاق الموجه المترابط؟ وإلا 404!
    if (ctx.scope.role === 'SUPERVISOR') {
      const accessCheck = await this.prisma.$queryRaw<Array<{ allowed: boolean }>>(
        Prisma.sql`
          SELECT (
            EXISTS (
              SELECT 1
              FROM subject_section_teachers sst
              JOIN subject_sections ss ON ss.id = sst.subject_section_id AND ss.is_deleted = false
              JOIN subjects sub ON sub.id = ss.subject_id AND sub.is_deleted = false
              WHERE sst.teacher_id = ${teacherUser.id}
                AND sst.is_active = true
                AND sst.is_deleted = false
                AND ${correlatedTeacherSql}
            )
            OR EXISTS (
              SELECT 1
              FROM lessons l
              JOIN subjects sub ON sub.id = l.subject_id
              WHERE l.teacher_id = ${teacherUser.id}
                AND l.school_id = ${schoolId}
                AND l.is_deleted = false
                AND ${correlatedLessonSql}
            )
          ) AS allowed
        `,
      );
      if (!accessCheck[0]?.allowed) {
        throw new NotFoundException({
          errorCode: 'RESOURCE_NOT_FOUND',
          message: SUPERVISION_NOT_FOUND_MESSAGE,
        });
      }
    }

    if (query.subjectId !== undefined) {
      await this.ctxService.assertSubjectInScope([schoolId], query.subjectId);
    }
    if (query.sectionId !== undefined) {
      await this.ctxService.assertGradeAndSectionInScope(
        [schoolId],
        undefined,
        query.sectionId,
      );
    }

    const dictFilterSub = ctx.subjectDictionaryId
      ? Prisma.sql`AND sub.dictionary_id = ${ctx.subjectDictionaryId}`
      : Prisma.empty;
    const subjectFilter =
      query.subjectId !== undefined
        ? Prisma.sql`AND sub.id = ${query.subjectId}`
        : Prisma.empty;
    const sectionFilter =
      query.sectionId !== undefined
        ? Prisma.sql`AND lt.section_id = ${query.sectionId}`
        : Prisma.empty;
    const periodStartCond = ctx.period.startAt
      ? Prisma.sql`AND lt.published_at >= ${ctx.period.startAt}`
      : Prisma.empty;
    const periodStartResCond = ctx.period.startAt
      ? Prisma.sql`AND r.effective_event_at >= ${ctx.period.startAt}`
      : Prisma.empty;

    // جميع المواد المسندة فعلياً للمعلم ضمن نطاق الصلاحيات (غير مقيدة بـ subjectId / sectionId / subjectDictionaryId)
    const assignedSubjectRows = await this.prisma.$queryRaw<
      Array<{
        subject_id: number;
        subject_dictionary_id: number | null;
        subject_name: string;
        grade_id: number;
        grade_name: string;
        grade_sort: number;
        section_id: number;
        section_name: string;
        section_order: number;
      }>
    >(Prisma.sql`
      SELECT DISTINCT
        sub.id AS subject_id,
        sub.dictionary_id AS subject_dictionary_id,
        COALESCE(NULLIF(BTRIM(sub.display_name), ''), sd.default_name) AS subject_name,
        sg.id AS grade_id,
        sg.display_name AS grade_name,
        sg.sort_order AS grade_sort,
        sec.id AS section_id,
        sec.name AS section_name,
        sec.order_index AS section_order
      FROM subject_section_teachers sst
      JOIN subject_sections ss ON ss.id = sst.subject_section_id AND ss.is_deleted = false
      JOIN subjects sub ON sub.id = ss.subject_id AND sub.is_deleted = false AND sub.is_active = true
      JOIN school_grades sg ON sg.id = sub.grade_id AND sg.is_deleted = false AND sg.is_active = true
      JOIN sections sec ON sec.id = ss.section_id AND sec.is_deleted = false AND sec.is_active = true
      LEFT JOIN subject_dictionary sd ON sd.id = sub.dictionary_id
      WHERE sst.teacher_id = ${teacherUser.id}
        AND sst.is_active = true
        AND sst.is_deleted = false
        AND ${correlatedTeacherSql}
      ORDER BY sg.sort_order ASC, sg.display_name ASC, subject_name ASC, sec.order_index ASC, sec.name ASC
    `);

    const assignedSubjectMap = new Map<
      number,
      {
        subjectId: number;
        subjectDictionaryId: number | null;
        name: string;
        gradeId: number;
        gradeName: string;
        sections: Array<{ id: number; name: string }>;
        sectionIds: Set<number>;
        publishedLessonsCount: number;
      }
    >();
    for (const r of assignedSubjectRows) {
      let entry = assignedSubjectMap.get(r.subject_id);
      if (!entry) {
        entry = {
          subjectId: r.subject_id,
          subjectDictionaryId: r.subject_dictionary_id,
          name: r.subject_name,
          gradeId: r.grade_id,
          gradeName: r.grade_name,
          sections: [],
          sectionIds: new Set<number>(),
          publishedLessonsCount: 0,
        };
        assignedSubjectMap.set(r.subject_id, entry);
      }
      if (!entry.sectionIds.has(r.section_id)) {
        entry.sectionIds.add(r.section_id);
        entry.sections.push({ id: r.section_id, name: r.section_name });
      }
    }

    if (query.subjectId !== undefined && ctx.scope.role === 'SUPERVISOR' && !assignedSubjectMap.has(query.subjectId)) {
      const lessonSubjectAllowed = await this.prisma.$queryRaw<Array<{ allowed: boolean }>>(
        Prisma.sql`
          SELECT EXISTS (
            SELECT 1
            FROM lessons l
            JOIN subjects sub ON sub.id = l.subject_id
            WHERE l.teacher_id = ${teacherUser.id}
              AND l.school_id = ${schoolId}
              AND l.subject_id = ${query.subjectId}
              AND l.is_deleted = false
              AND ${correlatedLessonSql}
          ) AS allowed
        `,
      );
      if (!lessonSubjectAllowed[0]?.allowed) {
        throw new NotFoundException({
          errorCode: 'RESOURCE_NOT_FOUND',
          message: SUPERVISION_NOT_FOUND_MESSAGE,
        });
      }
    }

    const assignedSecRows = await this.prisma.$queryRaw<Array<{ cnt: number }>>(
      Prisma.sql`
        SELECT COUNT(DISTINCT ss.section_id)::int AS cnt
        FROM subject_section_teachers sst
        JOIN subject_sections ss ON ss.id = sst.subject_section_id AND ss.is_deleted = false
        JOIN subjects sub ON sub.id = ss.subject_id AND sub.is_deleted = false AND sub.is_active = true
        WHERE sst.teacher_id = ${teacherUser.id}
          AND sst.is_active = true
          AND sst.is_deleted = false
          AND ${correlatedTeacherSql}
          ${dictFilterSub}
          ${subjectFilter}
      `,
    );
    const assignedSectionsCount = assignedSecRows[0]?.cnt ?? 0;

    const schoolTerm = ctx.schoolTerms.get(schoolId);
    const serializeAssignedSubjects = () =>
      Array.from(assignedSubjectMap.values()).map((s) => ({
        subjectId: s.subjectId,
        subjectDictionaryId: s.subjectDictionaryId,
        name: s.name,
        gradeId: s.gradeId,
        gradeName: s.gradeName,
        sections: s.sections,
        publishedLessonsCount: s.publishedLessonsCount,
      }));

    if (!schoolTerm) {
      const meta = await this.ctxService.buildMeta(ctx, {
        dataFreshnessMode: 'LIVE',
        schoolUuid: teacherUser.school.uuid,
        pagination: { page, limit, total: 0 },
      });
      return {
        data: {
          teacherSummary: {
            teacherUuid: teacherUser.uuid,
            name: teacherUser.name,
            school: {
              schoolUuid: teacherUser.school.uuid,
              name: teacherUser.school.displayName || teacherUser.school.name,
            },
            assignedSectionsCount,
            publishedLessonsCount: 0,
            completedDeliveriesCount: 0,
            avgCompletionPercent: null,
            avgUnderstandingPercent: null,
            studentsWithResultsCount: 0,
          },
          assignedSubjects: serializeAssignedSubjects(),
          items: [],
        },
        meta,
      };
    }

    // عدد الدروس المنشورة خلال الفترة المختارة لكل مادة مسندة (غير مقيد بـ subjectId / sectionId)
    const subjectLessonCountRows = await this.prisma.$queryRaw<
      Array<{ subject_id: number; cnt: number }>
    >(Prisma.sql`
      SELECT
        l.subject_id,
        COUNT(*)::int AS cnt
      FROM lesson_targets lt
      JOIN lessons l ON l.id = lt.lesson_id
      JOIN lesson_templates tpl ON tpl.id = l.template_id
      JOIN subjects sub ON sub.id = l.subject_id
      WHERE l.teacher_id = ${teacherUser.id}
        AND l.school_id = ${schoolId}
        AND l.year_id = ${schoolTerm.yearId}
        AND l.term_id = ${schoolTerm.termId}
        AND l.is_deleted = false
        AND l.is_active = true
        AND tpl.is_deleted = false
        AND lt.published_at IS NOT NULL
        AND lt.published_at < ${ctx.period.cutoffAt}
        ${periodStartCond}
        AND ${correlatedLessonSql}
      GROUP BY l.subject_id
    `);
    for (const row of subjectLessonCountRows) {
      const entry = assignedSubjectMap.get(row.subject_id);
      if (entry) {
        entry.publishedLessonsCount = row.cnt;
      }
    }

    const deliveryRows = await this.prisma.$queryRaw<
      Array<{
        lesson_uuid: string;
        title: string;
        subject_id: number;
        subject_dictionary_id: number | null;
        subject_name: string;
        grade_name: string;
        section_id: number;
        section_name: string;
        published_at: Date;
        question_count: number;
        target_students_count: number;
        completed_students_count: number;
        avg_understanding_percent: string | null;
        students_with_results_count: number;
      }>
    >(Prisma.sql`
      WITH deliveries AS (
        SELECT
          l.id AS lesson_id,
          l.uuid AS lesson_uuid,
          l.year_id,
          tpl.title,
          sub.id AS subject_id,
          sub.dictionary_id AS subject_dictionary_id,
          sub.display_name AS subject_name,
          sg.display_name AS grade_name,
          sec.id AS section_id,
          sec.name AS section_name,
          lt.published_at,
          (SELECT COUNT(*)::int FROM questions q WHERE q.template_id = tpl.id AND q.is_deleted = false) AS question_count
        FROM lesson_targets lt
        JOIN lessons l ON l.id = lt.lesson_id
        JOIN lesson_templates tpl ON tpl.id = l.template_id
        JOIN subjects sub ON sub.id = l.subject_id
        JOIN sections sec ON sec.id = lt.section_id
        JOIN school_grades sg ON sg.id = sec.grade_id
        WHERE l.teacher_id = ${teacherUser.id}
          AND l.school_id = ${schoolId}
          AND l.year_id = ${schoolTerm.yearId}
          AND l.term_id = ${schoolTerm.termId}
          AND l.is_deleted = false
          AND l.is_active = true
          AND tpl.is_deleted = false
          AND lt.published_at IS NOT NULL
          AND lt.published_at < ${ctx.period.cutoffAt}
          ${periodStartCond}
          AND ${correlatedLessonSql}
          ${dictFilterSub}
          ${subjectFilter}
          ${sectionFilter}
      ),
      delivery_students AS (
        SELECT
          d.lesson_id,
          d.section_id,
          d.published_at,
          e.student_id
        FROM deliveries d
        JOIN student_enrollments e
          ON e.section_id = d.section_id
         AND e.year_id = d.year_id
         AND e.status = 'ACTIVE'
         AND e.is_deleted = false
        JOIN users u
          ON u.id = e.student_id
         AND u.school_id = ${schoolId}
         AND u.user_type = 'STUDENT'
         AND u.is_active = true
         AND u.is_deleted = false
      ),
      comp_agg AS (
        SELECT
          ds.lesson_id,
          ds.section_id,
          COUNT(DISTINCT ds.student_id)::int AS target_students_count,
          COUNT(DISTINCT ds.student_id) FILTER (WHERE p.id IS NOT NULL)::int AS completed_students_count
        FROM delivery_students ds
        LEFT JOIN student_lesson_progress p
          ON p.student_id = ds.student_id
         AND p.lesson_id = ds.lesson_id
         AND p.is_deleted = false
         AND p.status = 'COMPLETED'
         AND p.effective_completed_at >= ds.published_at
         AND p.effective_completed_at < ${ctx.period.cutoffAt}
        GROUP BY ds.lesson_id, ds.section_id
      ),
      latest_res AS (
        SELECT DISTINCT ON (ds.lesson_id, ds.section_id, r.student_id)
          ds.lesson_id,
          ds.section_id,
          r.student_id,
          (r.earned_points::numeric / NULLIF(r.total_points::numeric, 0)) * 100.0 AS pct
        FROM delivery_students ds
        JOIN student_lesson_results r
          ON r.student_id = ds.student_id
         AND r.lesson_id = ds.lesson_id
        WHERE r.is_deleted = false
          AND r.total_points > 0
          AND r.effective_event_at >= ds.published_at
          AND r.effective_event_at < ${ctx.period.cutoffAt}
          ${periodStartResCond}
        ORDER BY
          ds.lesson_id,
          ds.section_id,
          r.student_id,
          r.effective_event_at DESC,
          r.accepted_at DESC,
          r.version DESC,
          r.id DESC
      ),
      und_agg AS (
        SELECT
          lesson_id,
          section_id,
          COUNT(*)::int AS students_with_results_count,
          AVG(pct) AS avg_understanding_percent
        FROM latest_res
        GROUP BY lesson_id, section_id
      )
      SELECT
        d.lesson_uuid,
        d.title,
        d.subject_id,
        d.subject_dictionary_id,
        d.subject_name,
        d.grade_name,
        d.section_id,
        d.section_name,
        d.published_at,
        d.question_count,
        COALESCE(c.target_students_count, 0)::int AS target_students_count,
        COALESCE(c.completed_students_count, 0)::int AS completed_students_count,
        u.avg_understanding_percent::text AS avg_understanding_percent,
        COALESCE(u.students_with_results_count, 0)::int AS students_with_results_count
      FROM deliveries d
      LEFT JOIN comp_agg c ON c.lesson_id = d.lesson_id AND c.section_id = d.section_id
      LEFT JOIN und_agg u ON u.lesson_id = d.lesson_id AND u.section_id = d.section_id
      ORDER BY d.published_at DESC, d.lesson_uuid ASC, d.section_id ASC
    `);

    const allItems = deliveryRows.map((r) => ({
      lessonUuid: r.lesson_uuid,
      title: r.title,
      subject: {
        subjectId: r.subject_id,
        subjectDictionaryId: r.subject_dictionary_id,
        name: r.subject_name,
      },
      gradeName: r.grade_name,
      sectionId: r.section_id,
      sectionName: r.section_name,
      publishedAt: toAdenIsoString(r.published_at),
      isReadingOnly: r.question_count === 0,
      targetStudentsCount: r.target_students_count,
      completedStudentsCount: r.completed_students_count,
      completionPercent:
        r.target_students_count === 0
          ? null
          : round1((r.completed_students_count / r.target_students_count) * 100),
      avgUnderstandingPercent: round1(r.avg_understanding_percent),
      studentsWithResultsCount: r.students_with_results_count,
    }));

    const completedDeliveriesCount = allItems.reduce(
      (sum, item) => sum + item.completedStudentsCount,
      0,
    );

    // ملخص المعلم على مستوى الطلاب مباشرةً (R-01: متوسط نسب الطلاب + عدّاد DISTINCT للطلاب ذوي النتائج)
    const summaryRows = await this.prisma.$queryRaw<
      Array<{
        avg_completion_percent: string | null;
        avg_understanding_percent: string | null;
        students_with_results_count: number;
      }>
    >(Prisma.sql`
      WITH deliveries AS (
        SELECT
          l.id AS lesson_id,
          l.year_id,
          lt.section_id,
          lt.published_at
        FROM lesson_targets lt
        JOIN lessons l ON l.id = lt.lesson_id
        JOIN lesson_templates tpl ON tpl.id = l.template_id
        JOIN subjects sub ON sub.id = l.subject_id
        WHERE l.teacher_id = ${teacherUser.id}
          AND l.school_id = ${schoolId}
          AND l.year_id = ${schoolTerm.yearId}
          AND l.term_id = ${schoolTerm.termId}
          AND l.is_deleted = false
          AND l.is_active = true
          AND tpl.is_deleted = false
          AND lt.published_at IS NOT NULL
          AND lt.published_at < ${ctx.period.cutoffAt}
          ${periodStartCond}
          AND ${correlatedLessonSql}
          ${dictFilterSub}
          ${subjectFilter}
          ${sectionFilter}
      ),
      delivery_students AS (
        SELECT
          d.lesson_id,
          d.published_at,
          e.student_id
        FROM deliveries d
        JOIN student_enrollments e
          ON e.section_id = d.section_id
         AND e.year_id = d.year_id
         AND e.status = 'ACTIVE'
         AND e.is_deleted = false
        JOIN users u
          ON u.id = e.student_id
         AND u.school_id = ${schoolId}
         AND u.user_type = 'STUDENT'
         AND u.is_active = true
         AND u.is_deleted = false
      ),
      comp_per_student AS (
        SELECT
          ds.student_id,
          COUNT(DISTINCT ds.lesson_id)::int AS due_count,
          COUNT(DISTINCT ds.lesson_id) FILTER (WHERE p.id IS NOT NULL)::int AS completed_count
        FROM delivery_students ds
        LEFT JOIN student_lesson_progress p
          ON p.student_id = ds.student_id
         AND p.lesson_id = ds.lesson_id
         AND p.is_deleted = false
         AND p.status = 'COMPLETED'
         AND p.effective_completed_at >= ds.published_at
         AND p.effective_completed_at < ${ctx.period.cutoffAt}
        GROUP BY ds.student_id
      ),
      latest_res AS (
        SELECT DISTINCT ON (r.student_id, r.lesson_id)
          r.student_id,
          r.lesson_id,
          r.earned_points,
          r.total_points
        FROM delivery_students ds
        JOIN student_lesson_results r
          ON r.student_id = ds.student_id
         AND r.lesson_id = ds.lesson_id
        WHERE r.is_deleted = false
          AND r.total_points > 0
          AND r.effective_event_at >= ds.published_at
          AND r.effective_event_at < ${ctx.period.cutoffAt}
          ${periodStartResCond}
        ORDER BY
          r.student_id,
          r.lesson_id,
          r.effective_event_at DESC,
          r.accepted_at DESC,
          r.version DESC,
          r.id DESC
      ),
      und_per_student AS (
        SELECT
          student_id,
          (SUM(earned_points)::numeric / NULLIF(SUM(total_points)::numeric, 0)) * 100.0 AS und_pct
        FROM latest_res
        GROUP BY student_id
      )
      SELECT
        (SELECT AVG((completed_count::numeric / due_count::numeric) * 100.0) FROM comp_per_student WHERE due_count > 0)::text AS avg_completion_percent,
        (SELECT AVG(und_pct) FROM und_per_student WHERE und_pct IS NOT NULL)::text AS avg_understanding_percent,
        (SELECT COUNT(*)::int FROM und_per_student WHERE und_pct IS NOT NULL) AS students_with_results_count
    `);
    const summaryAgg = summaryRows[0];

    const total = allItems.length;
    const paged = allItems.slice((page - 1) * limit, page * limit);
    const meta = await this.ctxService.buildMeta(ctx, {
      dataFreshnessMode: 'LIVE',
      schoolUuid: teacherUser.school.uuid,
      pagination: { page, limit, total },
    });

    return {
      data: {
        teacherSummary: {
          teacherUuid: teacherUser.uuid,
          name: teacherUser.name,
          school: {
            schoolUuid: teacherUser.school.uuid,
            name: teacherUser.school.displayName || teacherUser.school.name,
          },
          assignedSectionsCount,
          publishedLessonsCount: total,
          completedDeliveriesCount,
          avgCompletionPercent: round1(summaryAgg?.avg_completion_percent),
          avgUnderstandingPercent: round1(summaryAgg?.avg_understanding_percent),
          studentsWithResultsCount: summaryAgg?.students_with_results_count ?? 0,
        },
        assignedSubjects: serializeAssignedSubjects(),
        items: paged,
      },
      meta,
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // الشاشة 6أ: جدول الطلاب — GET /api/v1/supervision/students
  // ═══════════════════════════════════════════════════════════════════════════
  async listStudents(
    actor: SupervisionAuthenticatedActor,
    query: StudentsReportQueryDto,
  ) {
    const ctx = await this.ctxService.resolveContext(actor, query);
    const page = query.page ?? 1;
    const limit = query.limit ?? 25;

    if (ctx.effectiveSchoolIds.length === 0) {
      const meta = await this.ctxService.buildMeta(ctx, {
        dataFreshnessMode: 'LIVE',
        gradeId: query.gradeId,
        pagination: { page, limit, total: 0 },
      });
      return { data: { items: [] }, meta };
    }

    if (query.gradeId !== undefined || query.sectionId !== undefined) {
      await this.ctxService.assertGradeAndSectionInScope(
        ctx.effectiveSchoolIds,
        query.gradeId,
        query.sectionId,
      );
    }
    if (query.subjectId !== undefined) {
      await this.ctxService.assertSubjectInScope(
        ctx.effectiveSchoolIds,
        query.subjectId,
        query.gradeId,
      );
    }

    const { rows: metricRows, freshnessMode, oldestAggregatedAt } =
      await this.loadStudentMetrics(ctx, {
        gradeDictionaryId: query.gradeDictionaryId,
        gradeId: query.gradeId,
        sectionId: query.sectionId,
        subjectId: query.subjectId,
      });

    if (metricRows.length === 0) {
      const meta = await this.ctxService.buildMeta(ctx, {
        dataFreshnessMode: freshnessMode,
        asOfDate: freshnessMode === 'SNAPSHOT' ? oldestAggregatedAt : ctx.now,
        gradeId: query.gradeId,
        pagination: { page, limit, total: 0 },
      });
      return { data: { items: [] }, meta };
    }

    const studentIds = metricRows.map((r) => r.student_id);
    const profiles = await this.prisma.$queryRaw<
      Array<{
        student_id: number;
        student_uuid: string;
        student_code: number;
        name: string;
        last_login_at: Date | null;
        school_uuid: string;
        school_name: string;
        grade_id: number;
        grade_name: string;
        section_id: number;
        section_name: string;
      }>
    >(Prisma.sql`
      SELECT
        u.id AS student_id,
        u.uuid AS student_uuid,
        u.code AS student_code,
        u.name,
        u.last_login_at,
        s.uuid AS school_uuid,
        COALESCE(NULLIF(BTRIM(s."displayName"), ''), s.name) AS school_name,
        sg.id AS grade_id,
        sg.display_name AS grade_name,
        sec.id AS section_id,
        sec.name AS section_name
      FROM users u
      JOIN "School" s ON s.id = u.school_id
      JOIN student_enrollments e
        ON e.student_id = u.id
       AND e.year_id = ANY(${ctx.yearIds}::int[])
       AND e.status = 'ACTIVE'
       AND e.is_deleted = false
      JOIN school_grades sg ON sg.id = e.grade_id
      JOIN sections sec ON sec.id = e.section_id
      WHERE u.id = ANY(${studentIds}::int[])
    `);

    const profileById = new Map(profiles.map((p) => [p.student_id, p]));

    let items = metricRows
      .map((m) => {
        const p = profileById.get(m.student_id);
        if (!p) return null;
        const loginStatus = m.has_logged_in ? 'LOGGED_IN' : 'NEVER_LOGGED_IN';
        return {
          studentUuid: p.student_uuid,
          studentCode: p.student_code,
          name: p.name,
          loginStatus,
          lastLoginAt: toAdenIsoString(p.last_login_at),
          school: { schoolUuid: p.school_uuid, name: p.school_name },
          grade: { id: p.grade_id, name: p.grade_name },
          section: { id: p.section_id, name: p.section_name },
          dueLessonsCount: m.due_lessons_count,
          completedDueCount: m.completed_due_count,
          completionStatus:
            m.due_lessons_count === 0 ? 'NO_DUE_LESSONS' : 'HAS_DUE',
          completionPercent: round1(m.completion_percent),
          evaluatedLessonsCount: m.evaluated_lessons_count,
          understandingStatus:
            m.evaluated_lessons_count === 0 ? 'NO_RESULTS' : 'HAS_RESULTS',
          understandingPercent: round1(m.understanding_percent),
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    if (query.loginStatus) {
      items = items.filter((i) => i.loginStatus === query.loginStatus);
    }
    if (query.search && query.search.trim().length > 0) {
      const needle = query.search.trim().toLowerCase();
      items = items.filter(
        (i) =>
          i.name.toLowerCase().includes(needle) ||
          String(i.studentCode).includes(needle),
      );
    }

    const sortBy = query.sortBy ?? 'name';
    const dir = query.sortDir === 'asc' ? 1 : -1;
    items.sort((a, b) => {
      if (sortBy === 'name') return a.name.localeCompare(b.name, 'ar') * dir;
      if (sortBy === 'loginStatus') {
        return a.loginStatus.localeCompare(b.loginStatus) * dir;
      }
      const va = a[sortBy];
      const vb = b[sortBy];
      if (va === null && vb === null) return a.name.localeCompare(b.name, 'ar');
      if (va === null) return 1; // NULLS LAST
      if (vb === null) return -1; // NULLS LAST
      if (va !== vb) return (va - vb) * dir;
      return a.name.localeCompare(b.name, 'ar');
    });

    const total = items.length;
    const paged = items.slice((page - 1) * limit, page * limit);

    const meta = await this.ctxService.buildMeta(ctx, {
      dataFreshnessMode: freshnessMode,
      asOfDate: freshnessMode === 'SNAPSHOT' ? oldestAggregatedAt : ctx.now,
      gradeId: query.gradeId,
      pagination: { page, limit, total },
    });

    return {
      data: { items: paged },
      meta,
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // الشاشة 6ب: بطاقة تفاصيل الطالب — GET /api/v1/supervision/students/:studentUuid/report
  // ═══════════════════════════════════════════════════════════════════════════
  async getStudentReport(
    actor: SupervisionAuthenticatedActor,
    studentUuid: string,
    query: StudentReportDetailQueryDto,
  ) {
    const ctx = await this.ctxService.resolveContext(actor, query);

    const studentUser = await this.prisma.user.findUnique({
      where: { uuid: studentUuid },
      select: {
        id: true,
        uuid: true,
        code: true,
        name: true,
        lastLoginAt: true,
        schoolId: true,
        userType: true,
        isActive: true,
        isDeleted: true,
        school: {
          select: {
            id: true,
            uuid: true,
            name: true,
            displayName: true,
            isActive: true,
            isDeleted: true,
            isExcludedFromSupervision: true,
          },
        },
      },
    });

    if (
      !studentUser ||
      studentUser.isDeleted ||
      !studentUser.isActive ||
      studentUser.userType !== 'STUDENT' ||
      !studentUser.school ||
      studentUser.school.isDeleted ||
      !studentUser.school.isActive ||
      studentUser.school.isExcludedFromSupervision ||
      !ctx.effectiveSchoolIds.includes(studentUser.school.id)
    ) {
      throw new NotFoundException({
        errorCode: 'RESOURCE_NOT_FOUND',
        message: SUPERVISION_NOT_FOUND_MESSAGE,
      });
    }

    const schoolId = studentUser.school.id;
    const schoolTerm = ctx.schoolTerms.get(schoolId);

    const enrollment = schoolTerm
      ? await this.prisma.studentEnrollment.findFirst({
          where: {
            studentId: studentUser.id,
            yearId: schoolTerm.yearId,
            status: 'ACTIVE',
            isDeleted: false,
          },
          select: {
            gradeId: true,
            sectionId: true,
            grade: { select: { id: true, displayName: true } },
            section: { select: { id: true, name: true } },
          },
        })
      : null;

    if (!schoolTerm || !enrollment) {
      const meta = await this.ctxService.buildMeta(ctx, {
        dataFreshnessMode: 'LIVE',
        schoolUuid: studentUser.school.uuid,
      });
      return {
        data: {
          student: {
            studentUuid: studentUser.uuid,
            studentCode: studentUser.code,
            name: studentUser.name,
            loginStatus: studentUser.lastLoginAt ? 'LOGGED_IN' : 'NEVER_LOGGED_IN',
            lastLoginAt: toAdenIsoString(studentUser.lastLoginAt),
            school: {
              schoolUuid: studentUser.school.uuid,
              name: studentUser.school.displayName || studentUser.school.name,
            },
            grade: null,
            section: null,
          },
          summary: {
            dueLessonsCount: 0,
            completedDueCount: 0,
            completionStatus: 'NO_DUE_LESSONS',
            completionPercent: null,
            evaluatedLessonsCount: 0,
            understandingStatus: 'NO_RESULTS',
            understandingPercent: null,
          },
          bySubject: [],
          lessons: [],
        },
        meta,
      };
    }

    const correlatedLessonSql = buildCorrelatedLessonSql(
      ctx.scope,
      'l',
      'sub',
      [schoolId],
    );
    const dictFilterSub = ctx.subjectDictionaryId
      ? Prisma.sql`AND sub.dictionary_id = ${ctx.subjectDictionaryId}`
      : Prisma.empty;
    const periodStartResCond = ctx.period.startAt
      ? Prisma.sql`AND r.effective_event_at >= ${ctx.period.startAt}`
      : Prisma.empty;

    const lessonRows = await this.prisma.$queryRaw<
      Array<{
        lesson_uuid: string;
        title: string;
        subject_id: number;
        subject_dictionary_id: number | null;
        subject_name: string;
        published_at: Date;
        question_count: number;
        is_completed: boolean;
        completed_at: Date | null;
        clock_trust_status: string | null;
        attempt_uuid: string | null;
        earned_points: number | null;
        total_points: number | null;
        attempt_percent: number | null;
        effective_event_at: Date | null;
        is_legacy_backfill: boolean | null;
      }>
    >(Prisma.sql`
      WITH due_lessons AS (
        SELECT
          l.id AS lesson_id,
          l.uuid AS lesson_uuid,
          tpl.title,
          sub.id AS subject_id,
          sub.dictionary_id AS subject_dictionary_id,
          sub.display_name AS subject_name,
          lt.published_at,
          (SELECT COUNT(*)::int FROM questions q WHERE q.template_id = tpl.id AND q.is_deleted = false) AS question_count
        FROM lesson_targets lt
        JOIN lessons l ON l.id = lt.lesson_id
        JOIN lesson_templates tpl ON tpl.id = l.template_id
        JOIN subjects sub ON sub.id = l.subject_id
        WHERE lt.section_id = ${enrollment.sectionId}
          AND lt.published_at IS NOT NULL
          AND lt.published_at < ${ctx.period.cutoffAt}
          AND l.school_id = ${schoolId}
          AND l.year_id = ${schoolTerm.yearId}
          AND l.term_id = ${schoolTerm.termId}
          AND l.is_deleted = false
          AND l.is_active = true
          AND tpl.is_deleted = false
          AND ${correlatedLessonSql}
          ${dictFilterSub}
      ),
      latest_res AS (
        SELECT DISTINCT ON (r.lesson_id)
          r.lesson_id,
          r.attempt_uuid,
          r.earned_points,
          r.total_points,
          (r.earned_points::numeric / NULLIF(r.total_points::numeric, 0)) * 100.0 AS attempt_percent,
          r.effective_event_at,
          r.is_legacy_backfill
        FROM due_lessons d
        JOIN student_lesson_results r
          ON r.student_id = ${studentUser.id}
         AND r.lesson_id = d.lesson_id
        WHERE r.is_deleted = false
          AND r.total_points > 0
          AND r.effective_event_at >= d.published_at
          AND r.effective_event_at < ${ctx.period.cutoffAt}
          ${periodStartResCond}
        ORDER BY
          r.lesson_id,
          r.effective_event_at DESC,
          r.accepted_at DESC,
          r.version DESC,
          r.id DESC
      )
      SELECT
        d.lesson_uuid,
        d.title,
        d.subject_id,
        d.subject_dictionary_id,
        d.subject_name,
        d.published_at,
        d.question_count,
        (p.id IS NOT NULL) AS is_completed,
        p.effective_completed_at AS completed_at,
        p.clock_trust_status::text AS clock_trust_status,
        lr.attempt_uuid,
        lr.earned_points,
        lr.total_points,
        lr.attempt_percent::double precision AS attempt_percent,
        lr.effective_event_at,
        lr.is_legacy_backfill
      FROM due_lessons d
      LEFT JOIN student_lesson_progress p
        ON p.student_id = ${studentUser.id}
       AND p.lesson_id = d.lesson_id
       AND p.is_deleted = false
       AND p.status = 'COMPLETED'
       AND p.effective_completed_at >= d.published_at
       AND p.effective_completed_at < ${ctx.period.cutoffAt}
      LEFT JOIN latest_res lr ON lr.lesson_id = d.lesson_id
      ORDER BY d.published_at DESC, d.lesson_uuid ASC
    `);

    const bySubjectMap = new Map<
      number,
      {
        subjectId: number;
        subjectDictionaryId: number | null;
        subjectName: string;
        dueLessonsCount: number;
        completedDueCount: number;
        evaluatedLessonsCount: number;
        earnedPointsSum: number;
        totalPointsSum: number;
      }
    >();

    let totalDue = 0;
    let totalCompleted = 0;
    let totalEvaluated = 0;
    let totalEarned = 0;
    let totalPoints = 0;

    const lessons = lessonRows.map((r) => {
      totalDue++;
      if (r.is_completed) totalCompleted++;

      let subj = bySubjectMap.get(r.subject_id);
      if (!subj) {
        subj = {
          subjectId: r.subject_id,
          subjectDictionaryId: r.subject_dictionary_id,
          subjectName: r.subject_name,
          dueLessonsCount: 0,
          completedDueCount: 0,
          evaluatedLessonsCount: 0,
          earnedPointsSum: 0,
          totalPointsSum: 0,
        };
        bySubjectMap.set(r.subject_id, subj);
      }
      subj.dueLessonsCount++;
      if (r.is_completed) subj.completedDueCount++;

      let latestAttemptInPeriod: {
        attemptUuid: string | null;
        earnedPoints: number;
        totalPoints: number;
        percent: number;
        effectiveEventAt: string;
        isLegacyBackfill: boolean;
      } | null = null;

      if (r.total_points !== null && r.total_points > 0 && r.earned_points !== null) {
        totalEvaluated++;
        totalEarned += r.earned_points;
        totalPoints += r.total_points;
        subj.evaluatedLessonsCount++;
        subj.earnedPointsSum += r.earned_points;
        subj.totalPointsSum += r.total_points;

        latestAttemptInPeriod = {
          attemptUuid: r.attempt_uuid,
          earnedPoints: r.earned_points,
          totalPoints: r.total_points,
          percent: round1((r.earned_points / r.total_points) * 100) ?? 0,
          effectiveEventAt: toAdenIsoString(r.effective_event_at)!,
          isLegacyBackfill: Boolean(r.is_legacy_backfill),
        };
      }

      return {
        lessonUuid: r.lesson_uuid,
        title: r.title,
        subjectName: r.subject_name,
        publishedAt: toAdenIsoString(r.published_at),
        isReadingOnly: r.question_count === 0,
        isCompletedByPeriodEnd: r.is_completed,
        completedAt: toAdenIsoString(r.completed_at),
        clockTrustStatus: r.clock_trust_status,
        latestAttemptInPeriod,
      };
    });

    const bySubject = Array.from(bySubjectMap.values()).map((s) => ({
      subjectId: s.subjectId,
      subjectDictionaryId: s.subjectDictionaryId,
      subjectName: s.subjectName,
      dueLessonsCount: s.dueLessonsCount,
      completedDueCount: s.completedDueCount,
      completionStatus: s.dueLessonsCount === 0 ? 'NO_DUE_LESSONS' : 'HAS_DUE',
      completionPercent:
        s.dueLessonsCount === 0
          ? null
          : round1((s.completedDueCount / s.dueLessonsCount) * 100),
      evaluatedLessonsCount: s.evaluatedLessonsCount,
      understandingStatus:
        s.evaluatedLessonsCount === 0 ? 'NO_RESULTS' : 'HAS_RESULTS',
      understandingPercent:
        s.evaluatedLessonsCount === 0 || s.totalPointsSum <= 0
          ? null
          : round1((s.earnedPointsSum / s.totalPointsSum) * 100),
    }));

    const meta = await this.ctxService.buildMeta(ctx, {
      dataFreshnessMode: 'LIVE',
      gradeId: enrollment.gradeId,
      schoolUuid: studentUser.school.uuid,
    });

    return {
      data: {
        student: {
          studentUuid: studentUser.uuid,
          studentCode: studentUser.code,
          name: studentUser.name,
          loginStatus: studentUser.lastLoginAt ? 'LOGGED_IN' : 'NEVER_LOGGED_IN',
          lastLoginAt: toAdenIsoString(studentUser.lastLoginAt),
          school: {
            schoolUuid: studentUser.school.uuid,
            name: studentUser.school.displayName || studentUser.school.name,
          },
          grade: { id: enrollment.grade.id, name: enrollment.grade.displayName },
          section: { id: enrollment.section.id, name: enrollment.section.name },
        },
        summary: {
          dueLessonsCount: totalDue,
          completedDueCount: totalCompleted,
          completionStatus: totalDue === 0 ? 'NO_DUE_LESSONS' : 'HAS_DUE',
          completionPercent:
            totalDue === 0 ? null : round1((totalCompleted / totalDue) * 100),
          evaluatedLessonsCount: totalEvaluated,
          understandingStatus:
            totalEvaluated === 0 ? 'NO_RESULTS' : 'HAS_RESULTS',
          understandingPercent:
            totalEvaluated === 0 || totalPoints <= 0
              ? null
              : round1((totalEarned / totalPoints) * 100),
        },
        bySubject,
        lessons,
      },
      meta,
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // محرك مؤشرات الطلاب (الهجين: SNAPSHOT عند FULL TERM + LIVE عند الفترات/تكليفات المعلمين)
  // ═══════════════════════════════════════════════════════════════════════════
  private async loadStudentMetrics(
    ctx: ReportingRequestContext,
    filters?: {
      gradeDictionaryId?: number;
      gradeId?: number;
      sectionId?: number;
      subjectId?: number;
    },
  ): Promise<{
    rows: StudentMetricRow[];
    freshnessMode: 'SNAPSHOT' | 'LIVE';
    oldestAggregatedAt: Date | null;
  }> {
    if (ctx.effectiveSchoolIds.length === 0 || ctx.yearIds.length === 0) {
      return { rows: [], freshnessMode: 'LIVE', oldestAggregatedAt: null };
    }

    const canTrySnapshot =
      ctx.period.preset === 'TERM' &&
      ctx.termIds.length > 0 &&
      !hasTeacherScopedAssignment(ctx.scope);

    if (canTrySnapshot) {
      const snapCheck = await this.checkSnapshotCoverage(ctx);
      if (snapCheck.ready) {
        const rows = await this.queryStudentMetricsFromSnapshots(ctx, filters);
        return {
          rows,
          freshnessMode: 'SNAPSHOT',
          oldestAggregatedAt: snapCheck.oldestAggregatedAt,
        };
      }
    }

    const rows = await this.queryStudentMetricsLive(ctx, filters);
    return { rows, freshnessMode: 'LIVE', oldestAggregatedAt: null };
  }

  private async checkSnapshotCoverage(
    ctx: ReportingRequestContext,
  ): Promise<{ ready: boolean; oldestAggregatedAt: Date | null }> {
    const schoolTermPairs = Array.from(ctx.schoolTerms.values());
    if (schoolTermPairs.length === 0) {
      return { ready: false, oldestAggregatedAt: null };
    }

    // 1) إذا وُجد أي صف غير معالج في rpt_dirty_school_terms ضمن النطاق -> استخدم LIVE لضمان حداثة فورية
    const dirtyCount = await this.prisma.rptDirtySchoolTerm.count({
      where: {
        schoolId: { in: ctx.effectiveSchoolIds },
        termId: { in: ctx.termIds },
      },
    });
    if (dirtyCount > 0) {
      return { ready: false, oldestAggregatedAt: null };
    }

    // 2) التحقق أن كل مدرسة لديها طلاب نشطون في النطاق تملك صفوف لقطة فعلية
    const covRows = await this.prisma.$queryRaw<
      Array<{
        schools_with_students: number;
        schools_with_snapshots: number;
        oldest_agg: Date | null;
      }>
    >(Prisma.sql`
      WITH stu_schools AS (
        SELECT DISTINCT u.school_id
        FROM student_enrollments e
        JOIN users u ON u.id = e.student_id
        WHERE u.school_id = ANY(${ctx.effectiveSchoolIds}::int[])
          AND u.user_type = 'STUDENT'
          AND u.is_active = true
          AND u.is_deleted = false
          AND e.year_id = ANY(${ctx.yearIds}::int[])
          AND e.status = 'ACTIVE'
          AND e.is_deleted = false
      ),
      snap_schools AS (
        SELECT
          school_id,
          MIN(aggregated_at) AS min_agg
        FROM rpt_student_term_snapshots
        WHERE school_id = ANY(${ctx.effectiveSchoolIds}::int[])
          AND term_id = ANY(${ctx.termIds}::int[])
        GROUP BY school_id
      )
      SELECT
        (SELECT COUNT(*)::int FROM stu_schools) AS schools_with_students,
        (SELECT COUNT(*)::int FROM stu_schools s JOIN snap_schools sn ON sn.school_id = s.school_id) AS schools_with_snapshots,
        (SELECT MIN(min_agg) FROM snap_schools) AS oldest_agg
    `);

    const c = covRows[0];
    if (!c || c.schools_with_students === 0 || c.schools_with_snapshots !== c.schools_with_students || !c.oldest_agg) {
      return { ready: false, oldestAggregatedAt: null };
    }

    // 3) طبقة حماية ضد القِدم الصامت (Silent-Staleness Guard):
    //    حتى لو فشل تسجيل rpt_dirty_school_terms أو تم تحديث مباشر في DB، نفحص أحدث حدث نشر/إكمال/نتيجة
    //    مقارنةً بأقدم aggregated_at؛ فإن وُجد حدث أحدث، نتحول فوراً إلى LIVE ونُدرج المدرسة تلقائياً في dirty queue!
    const staleRows = await this.prisma.$queryRaw<
      Array<{ school_id: number; year_id: number; term_id: number }>
    >(Prisma.sql`
      WITH snap_min AS (
        SELECT school_id, year_id, term_id, MIN(aggregated_at) AS min_agg
        FROM rpt_student_term_snapshots
        WHERE school_id = ANY(${ctx.effectiveSchoolIds}::int[])
          AND term_id = ANY(${ctx.termIds}::int[])
        GROUP BY school_id, year_id, term_id
      ),
      latest_events AS (
        SELECT
          l.school_id,
          l.year_id,
          l.term_id,
          MAX(ev_ts) AS max_event_at
        FROM (
          SELECT l.id AS lesson_id, lt.published_at AS ev_ts
          FROM lesson_targets lt
          JOIN lessons l ON l.id = lt.lesson_id
          WHERE l.school_id = ANY(${ctx.effectiveSchoolIds}::int[])
            AND l.term_id = ANY(${ctx.termIds}::int[])
            AND lt.published_at IS NOT NULL
          UNION ALL
          SELECT l.id AS lesson_id, GREATEST(p.updated_at, COALESCE(p.accepted_at, p.updated_at)) AS ev_ts
          FROM student_lesson_progress p
          JOIN lessons l ON l.id = p.lesson_id
          WHERE l.school_id = ANY(${ctx.effectiveSchoolIds}::int[])
            AND l.term_id = ANY(${ctx.termIds}::int[])
          UNION ALL
          SELECT l.id AS lesson_id, GREATEST(r.updated_at, r.accepted_at) AS ev_ts
          FROM student_lesson_results r
          JOIN lessons l ON l.id = r.lesson_id
          WHERE l.school_id = ANY(${ctx.effectiveSchoolIds}::int[])
            AND l.term_id = ANY(${ctx.termIds}::int[])
        ) events
        JOIN lessons l ON l.id = events.lesson_id
        GROUP BY l.school_id, l.year_id, l.term_id
      )
      SELECT sm.school_id, sm.year_id, sm.term_id
      FROM snap_min sm
      JOIN latest_events le
        ON le.school_id = sm.school_id
       AND le.year_id = sm.year_id
       AND le.term_id = sm.term_id
      WHERE le.max_event_at > sm.min_agg
    `);

    if (staleRows.length > 0) {
      // إصلاح ذاتي: إدراج المدارس التي اكتُشف قِدم لقطتها في rpt_dirty_school_terms فوراً والتحويل لـ LIVE
      for (const st of staleRows) {
        await this.prisma.$executeRaw(Prisma.sql`
          INSERT INTO rpt_dirty_school_terms (school_id, year_id, term_id, first_marked_at, last_marked_at, reason)
          VALUES (${st.school_id}, ${st.year_id}, ${st.term_id}, clock_timestamp(), clock_timestamp(), 'AUTO_STALE_DETECTED')
          ON CONFLICT (school_id, year_id, term_id)
          DO UPDATE SET
            last_marked_at = GREATEST(
              rpt_dirty_school_terms.last_marked_at + INTERVAL '1 microsecond',
              clock_timestamp()
            ),
            reason = 'AUTO_STALE_DETECTED'
        `).catch(() => undefined);
      }
      return { ready: false, oldestAggregatedAt: null };
    }

    return {
      ready: true,
      oldestAggregatedAt: c.oldest_agg,
    };
  }

  private async queryStudentMetricsFromSnapshots(
    ctx: ReportingRequestContext,
    filters?: {
      gradeDictionaryId?: number;
      gradeId?: number;
      sectionId?: number;
      subjectId?: number;
    },
  ): Promise<StudentMetricRow[]> {
    const gradeDictJoin =
      filters?.gradeDictionaryId !== undefined
        ? Prisma.sql`JOIN school_grades sg ON sg.id = base.grade_id AND sg.is_deleted = false`
        : Prisma.empty;
    const gradeDictCond =
      filters?.gradeDictionaryId !== undefined
        ? Prisma.sql`AND (sg.dictionary_id = ${filters.gradeDictionaryId} OR EXISTS (SELECT 1 FROM subjects sub_gd JOIN subject_dictionary sd_gd ON sd_gd.id = sub_gd.dictionary_id AND sd_gd.is_deleted = false WHERE sub_gd.grade_id = base.grade_id AND sub_gd.is_deleted = false AND sub_gd.is_active = true AND sd_gd.grade_dictionary_id = ${filters.gradeDictionaryId}))`
        : Prisma.empty;
    const gradeCond =
      filters?.gradeId !== undefined
        ? Prisma.sql`AND base.grade_id = ${filters.gradeId}`
        : Prisma.empty;
    const sectionCond =
      filters?.sectionId !== undefined
        ? Prisma.sql`AND base.section_id = ${filters.sectionId}`
        : Prisma.empty;
    const subjectIdCond =
      filters?.subjectId !== undefined
        ? Prisma.sql`AND ssnap.subject_id = ${filters.subjectId}`
        : Prisma.empty;

    const needsSubjectLevel =
      ctx.subjectDictionaryId !== null ||
      filters?.subjectId !== undefined ||
      (ctx.scope.role === 'SUPERVISOR' &&
        ctx.scope.supervisorAssignments.some(
          (a) => a.subjectScopeMode === 'SELECTED_SUBJECTS',
        ));

    if (!needsSubjectLevel) {
      const rows = await this.prisma.$queryRaw<
        Array<{
          school_id: number;
          grade_id: number;
          section_id: number;
          student_id: number;
          has_logged_in: boolean;
          due_lessons_count: number;
          completed_due_count: number;
          completion_percent: string | null;
          evaluated_lessons_count: number;
          understanding_percent: string | null;
        }>
      >(Prisma.sql`
        SELECT
          base.school_id,
          base.grade_id,
          base.section_id,
          base.student_id,
          base.has_logged_in,
          base.due_lessons_count,
          base.completed_due_count,
          base.completion_percent::text AS completion_percent,
          base.evaluated_lessons_count,
          base.understanding_percent::text AS understanding_percent
        FROM rpt_student_term_snapshots base
        ${gradeDictJoin}
        WHERE base.school_id = ANY(${ctx.effectiveSchoolIds}::int[])
          AND base.term_id = ANY(${ctx.termIds}::int[])
          ${gradeDictCond}
          ${gradeCond}
          ${sectionCond}
      `);

      return rows.map((r) => ({
        school_id: r.school_id,
        grade_id: r.grade_id,
        section_id: r.section_id,
        student_id: r.student_id,
        has_logged_in: r.has_logged_in,
        due_lessons_count: r.due_lessons_count,
        completed_due_count: r.completed_due_count,
        completion_percent:
          r.completion_percent === null ? null : Number(r.completion_percent),
        evaluated_lessons_count: r.evaluated_lessons_count,
        understanding_percent:
          r.understanding_percent === null
            ? null
            : Number(r.understanding_percent),
      }));
    }

    // إعادة تجميع دقيقة للبسط والمقام على مستوى الطالب من rpt_student_subject_term_snapshots
    // مع فرض قيود الموجه المترابطة buildCorrelatedSnapshotSubjectSql
    const correlatedSnapSql = buildCorrelatedSnapshotSubjectSql(
      ctx.scope,
      'ssnap',
      ctx.effectiveSchoolIds,
    );
    const dictCond = ctx.subjectDictionaryId
      ? Prisma.sql`AND ssnap.subject_dictionary_id = ${ctx.subjectDictionaryId}`
      : Prisma.empty;

    const rows = await this.prisma.$queryRaw<
      Array<{
        school_id: number;
        grade_id: number;
        section_id: number;
        student_id: number;
        has_logged_in: boolean;
        due_lessons_count: number;
        completed_due_count: number;
        completion_percent: string | null;
        evaluated_lessons_count: number;
        understanding_percent: string | null;
      }>
    >(Prisma.sql`
      WITH subj_agg AS (
        SELECT
          ssnap.school_id,
          ssnap.year_id,
          ssnap.term_id,
          ssnap.student_id,
          SUM(ssnap.due_lessons_count)::int AS due_lessons_count,
          SUM(ssnap.completed_due_count)::int AS completed_due_count,
          SUM(ssnap.evaluated_lessons_count)::int AS evaluated_lessons_count,
          COALESCE(SUM(ssnap.earned_points_sum), 0)::double precision AS earned_points_sum,
          COALESCE(SUM(ssnap.total_points_sum), 0)::double precision AS total_points_sum
        FROM rpt_student_subject_term_snapshots ssnap
        WHERE ssnap.school_id = ANY(${ctx.effectiveSchoolIds}::int[])
          AND ssnap.term_id = ANY(${ctx.termIds}::int[])
          AND ${correlatedSnapSql}
          ${dictCond}
          ${subjectIdCond}
        GROUP BY ssnap.school_id, ssnap.year_id, ssnap.term_id, ssnap.student_id
      )
      SELECT
        base.school_id,
        base.grade_id,
        base.section_id,
        base.student_id,
        base.has_logged_in,
        COALESCE(sa.due_lessons_count, 0)::int AS due_lessons_count,
        COALESCE(sa.completed_due_count, 0)::int AS completed_due_count,
        CASE
          WHEN COALESCE(sa.due_lessons_count, 0) = 0 THEN NULL
          ELSE ROUND((sa.completed_due_count::numeric / sa.due_lessons_count::numeric) * 100.0, 3)::text
        END AS completion_percent,
        COALESCE(sa.evaluated_lessons_count, 0)::int AS evaluated_lessons_count,
        CASE
          WHEN COALESCE(sa.evaluated_lessons_count, 0) = 0 OR COALESCE(sa.total_points_sum, 0) <= 0 THEN NULL
          ELSE ROUND((sa.earned_points_sum::numeric / sa.total_points_sum::numeric) * 100.0, 3)::text
        END AS understanding_percent
      FROM rpt_student_term_snapshots base
      ${gradeDictJoin}
      LEFT JOIN subj_agg sa
        ON sa.school_id = base.school_id
       AND sa.year_id = base.year_id
       AND sa.term_id = base.term_id
       AND sa.student_id = base.student_id
      WHERE base.school_id = ANY(${ctx.effectiveSchoolIds}::int[])
        AND base.term_id = ANY(${ctx.termIds}::int[])
        ${gradeDictCond}
        ${gradeCond}
        ${sectionCond}
    `);

    return rows.map((r) => ({
      school_id: r.school_id,
      grade_id: r.grade_id,
      section_id: r.section_id,
      student_id: r.student_id,
      has_logged_in: r.has_logged_in,
      due_lessons_count: r.due_lessons_count,
      completed_due_count: r.completed_due_count,
      completion_percent:
        r.completion_percent === null ? null : Number(r.completion_percent),
      evaluated_lessons_count: r.evaluated_lessons_count,
      understanding_percent:
        r.understanding_percent === null
          ? null
          : Number(r.understanding_percent),
    }));
  }

  private async queryStudentMetricsLive(
    ctx: ReportingRequestContext,
    filters?: {
      gradeDictionaryId?: number;
      gradeId?: number;
      sectionId?: number;
      subjectId?: number;
    },
  ): Promise<StudentMetricRow[]> {
    const correlatedLessonSql = buildCorrelatedLessonSql(
      ctx.scope,
      'l',
      'sub',
      ctx.effectiveSchoolIds,
    );
    const dictFilterSub = ctx.subjectDictionaryId
      ? Prisma.sql`AND sub.dictionary_id = ${ctx.subjectDictionaryId}`
      : Prisma.empty;
    const subjectIdCond =
      filters?.subjectId !== undefined
        ? Prisma.sql`AND sub.id = ${filters.subjectId}`
        : Prisma.empty;
    const gradeDictJoin =
      filters?.gradeDictionaryId !== undefined
        ? Prisma.sql`JOIN school_grades sg ON sg.id = e.grade_id AND sg.is_deleted = false`
        : Prisma.empty;
    const gradeDictCond =
      filters?.gradeDictionaryId !== undefined
        ? Prisma.sql`AND (sg.dictionary_id = ${filters.gradeDictionaryId} OR EXISTS (SELECT 1 FROM subjects sub_gd JOIN subject_dictionary sd_gd ON sd_gd.id = sub_gd.dictionary_id AND sd_gd.is_deleted = false WHERE sub_gd.grade_id = e.grade_id AND sub_gd.is_deleted = false AND sub_gd.is_active = true AND sd_gd.grade_dictionary_id = ${filters.gradeDictionaryId}))`
        : Prisma.empty;
    const gradeCond =
      filters?.gradeId !== undefined
        ? Prisma.sql`AND e.grade_id = ${filters.gradeId}`
        : Prisma.empty;
    const sectionCond =
      filters?.sectionId !== undefined
        ? Prisma.sql`AND e.section_id = ${filters.sectionId}`
        : Prisma.empty;
    const periodStartResCond = ctx.period.startAt
      ? Prisma.sql`AND r.effective_event_at >= ${ctx.period.startAt}`
      : Prisma.empty;

    const rows = await this.prisma.$queryRaw<
      Array<{
        school_id: number;
        grade_id: number;
        section_id: number;
        student_id: number;
        has_logged_in: boolean;
        due_lessons_count: number;
        completed_due_count: number;
        completion_percent: string | null;
        evaluated_lessons_count: number;
        understanding_percent: string | null;
      }>
    >(Prisma.sql`
      WITH active_students AS (
        SELECT
          u.school_id,
          e.year_id,
          e.grade_id,
          e.section_id,
          e.student_id,
          (u.last_login_at IS NOT NULL) AS has_logged_in
        FROM student_enrollments e
        JOIN users u ON u.id = e.student_id
        ${gradeDictJoin}
        WHERE u.school_id = ANY(${ctx.effectiveSchoolIds}::int[])
          AND u.user_type = 'STUDENT'
          AND u.is_active = true
          AND u.is_deleted = false
          AND e.year_id = ANY(${ctx.yearIds}::int[])
          AND e.status = 'ACTIVE'
          AND e.is_deleted = false
          ${gradeDictCond}
          ${gradeCond}
          ${sectionCond}
      ),
      due_lessons AS (
        SELECT
          as_stu.student_id,
          lt.lesson_id,
          lt.published_at
        FROM active_students as_stu
        JOIN lesson_targets lt ON lt.section_id = as_stu.section_id
        JOIN lessons l ON l.id = lt.lesson_id
        JOIN lesson_templates tpl ON tpl.id = l.template_id
        JOIN subjects sub ON sub.id = l.subject_id
        WHERE lt.published_at IS NOT NULL
          AND lt.published_at < ${ctx.period.cutoffAt}
          AND l.school_id = as_stu.school_id
          AND l.year_id = as_stu.year_id
          AND l.term_id = ANY(${ctx.termIds}::int[])
          AND l.is_deleted = false
          AND l.is_active = true
          AND tpl.is_deleted = false
          AND ${correlatedLessonSql}
          ${dictFilterSub}
          ${subjectIdCond}
      ),
      comp_per_student AS (
        SELECT
          d.student_id,
          COUNT(*)::int AS due_lessons_count,
          COUNT(*) FILTER (WHERE p.id IS NOT NULL)::int AS completed_due_count
        FROM due_lessons d
        LEFT JOIN student_lesson_progress p
          ON p.student_id = d.student_id
         AND p.lesson_id = d.lesson_id
         AND p.is_deleted = false
         AND p.status = 'COMPLETED'
         AND p.effective_completed_at >= d.published_at
         AND p.effective_completed_at < ${ctx.period.cutoffAt}
        GROUP BY d.student_id
      ),
      latest_attempts AS (
        SELECT DISTINCT ON (r.student_id, r.lesson_id)
          r.student_id,
          r.lesson_id,
          r.earned_points,
          r.total_points
        FROM due_lessons d
        JOIN student_lesson_results r
          ON r.student_id = d.student_id
         AND r.lesson_id = d.lesson_id
        WHERE r.is_deleted = false
          AND r.total_points > 0
          AND r.effective_event_at >= d.published_at
          AND r.effective_event_at < ${ctx.period.cutoffAt}
          ${periodStartResCond}
        ORDER BY
          r.student_id,
          r.lesson_id,
          r.effective_event_at DESC,
          r.accepted_at DESC,
          r.version DESC,
          r.id DESC
      ),
      und_per_student AS (
        SELECT
          student_id,
          COUNT(*)::int AS evaluated_lessons_count,
          COALESCE(SUM(earned_points), 0)::double precision AS earned_points_sum,
          COALESCE(SUM(total_points), 0)::double precision AS total_points_sum
        FROM latest_attempts
        GROUP BY student_id
      )
      SELECT
        as_stu.school_id,
        as_stu.grade_id,
        as_stu.section_id,
        as_stu.student_id,
        as_stu.has_logged_in,
        COALESCE(c.due_lessons_count, 0)::int AS due_lessons_count,
        COALESCE(c.completed_due_count, 0)::int AS completed_due_count,
        CASE
          WHEN COALESCE(c.due_lessons_count, 0) = 0 THEN NULL
          ELSE ROUND((c.completed_due_count::numeric / c.due_lessons_count::numeric) * 100.0, 3)::text
        END AS completion_percent,
        COALESCE(u.evaluated_lessons_count, 0)::int AS evaluated_lessons_count,
        CASE
          WHEN COALESCE(u.evaluated_lessons_count, 0) = 0 OR COALESCE(u.total_points_sum, 0) <= 0 THEN NULL
          ELSE ROUND((u.earned_points_sum::numeric / u.total_points_sum::numeric) * 100.0, 3)::text
        END AS understanding_percent
      FROM active_students as_stu
      LEFT JOIN comp_per_student c ON c.student_id = as_stu.student_id
      LEFT JOIN und_per_student u ON u.student_id = as_stu.student_id
    `);

    return rows.map((r) => ({
      school_id: r.school_id,
      grade_id: r.grade_id,
      section_id: r.section_id,
      student_id: r.student_id,
      has_logged_in: r.has_logged_in,
      due_lessons_count: r.due_lessons_count,
      completed_due_count: r.completed_due_count,
      completion_percent:
        r.completion_percent === null ? null : Number(r.completion_percent),
      evaluated_lessons_count: r.evaluated_lessons_count,
      understanding_percent:
        r.understanding_percent === null
          ? null
          : Number(r.understanding_percent),
    }));
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // مساعدات التجميع والنشاط (جميعها تحترم buildCorrelatedLessonSql / TeacherSql)
  // ═══════════════════════════════════════════════════════════════════════════
  private async loadSchoolsBaseMetadata(schoolIds: number[]) {
    if (schoolIds.length === 0) return [];
    const rows = await this.prisma.school.findMany({
      where: {
        id: { in: schoolIds },
        isDeleted: false,
        isActive: true,
        isExcludedFromSupervision: false,
      },
      select: {
        id: true,
        uuid: true,
        name: true,
        displayName: true,
        phone: true,
        sector: true,
        districtId: true,
        studentAccountsReadyAt: true,
        districtRef: {
          select: {
            id: true,
            name: true,
            provinceId: true,
            province: { select: { id: true, name: true } },
          },
        },
      },
      orderBy: { id: 'asc' },
    });

    return rows.map((s) => ({
      id: s.id,
      uuid: s.uuid,
      name: s.name,
      displayName: s.displayName,
      phone: s.phone,
      sector: s.sector,
      districtId: s.districtId,
      districtName: s.districtRef?.name ?? null,
      provinceId: s.districtRef?.provinceId ?? null,
      provinceName: s.districtRef?.province?.name ?? null,
      studentAccountsReadyAt: s.studentAccountsReadyAt,
    }));
  }

  private async loadLessonActivityBySchool(ctx: ReportingRequestContext) {
    const map = new Map<
      number,
      {
        publishedInPeriod: number;
        totalTermPublished: number;
        firstLessonPublishedAt: Date | null;
        completedInPeriod: number;
      }
    >();
    if (ctx.effectiveSchoolIds.length === 0 || ctx.termIds.length === 0) {
      return map;
    }

    const correlatedLessonSql = buildCorrelatedLessonSql(
      ctx.scope,
      'l',
      'sub',
      ctx.effectiveSchoolIds,
    );
    const dictFilterSub = ctx.subjectDictionaryId
      ? Prisma.sql`AND sub.dictionary_id = ${ctx.subjectDictionaryId}`
      : Prisma.empty;
    const periodStartPub = ctx.period.startAt
      ? Prisma.sql`AND lt.published_at >= ${ctx.period.startAt}`
      : Prisma.empty;
    const periodStartComp = ctx.period.startAt
      ? Prisma.sql`AND p.effective_completed_at >= ${ctx.period.startAt}`
      : Prisma.empty;

    const [pubRows, compRows] = await Promise.all([
      this.prisma.$queryRaw<
        Array<{
          school_id: number;
          published_in_period: number;
          total_term_published: number;
          first_published_at: Date | null;
        }>
      >(Prisma.sql`
        SELECT
          l.school_id,
          COUNT(*) FILTER (WHERE lt.published_at < ${ctx.period.cutoffAt} ${periodStartPub})::int AS published_in_period,
          COUNT(*)::int AS total_term_published,
          MIN(lt.published_at) AS first_published_at
        FROM lesson_targets lt
        JOIN lessons l ON l.id = lt.lesson_id
        JOIN lesson_templates tpl ON tpl.id = l.template_id
        JOIN subjects sub ON sub.id = l.subject_id
        WHERE l.school_id = ANY(${ctx.effectiveSchoolIds}::int[])
          AND l.term_id = ANY(${ctx.termIds}::int[])
          AND l.is_deleted = false
          AND l.is_active = true
          AND tpl.is_deleted = false
          AND lt.published_at IS NOT NULL
          AND ${correlatedLessonSql}
          ${dictFilterSub}
        GROUP BY l.school_id
      `),
      this.prisma.$queryRaw<
        Array<{ school_id: number; completed_in_period: number }>
      >(Prisma.sql`
        SELECT
          l.school_id,
          COUNT(*)::int AS completed_in_period
        FROM student_lesson_progress p
        JOIN lessons l ON l.id = p.lesson_id
        JOIN lesson_templates tpl ON tpl.id = l.template_id
        JOIN subjects sub ON sub.id = l.subject_id
        JOIN student_enrollments e
          ON e.student_id = p.student_id
         AND e.year_id = l.year_id
         AND e.status = 'ACTIVE'
         AND e.is_deleted = false
        JOIN users u
          ON u.id = p.student_id
         AND u.school_id = l.school_id
         AND u.user_type = 'STUDENT'
         AND u.is_active = true
         AND u.is_deleted = false
        JOIN lesson_targets lt
          ON lt.lesson_id = l.id
         AND lt.section_id = e.section_id
        WHERE l.school_id = ANY(${ctx.effectiveSchoolIds}::int[])
          AND l.term_id = ANY(${ctx.termIds}::int[])
          AND l.is_deleted = false
          AND l.is_active = true
          AND tpl.is_deleted = false
          AND lt.published_at IS NOT NULL
          AND lt.published_at < ${ctx.period.cutoffAt}
          AND p.is_deleted = false
          AND p.status = 'COMPLETED'
          AND p.effective_completed_at >= lt.published_at
          AND p.effective_completed_at < ${ctx.period.cutoffAt}
          ${periodStartComp}
          AND ${correlatedLessonSql}
          ${dictFilterSub}
        GROUP BY l.school_id
      `),
    ]);

    for (const r of pubRows) {
      map.set(r.school_id, {
        publishedInPeriod: r.published_in_period,
        totalTermPublished: r.total_term_published,
        firstLessonPublishedAt: r.first_published_at,
        completedInPeriod: 0,
      });
    }
    for (const r of compRows) {
      const existing = map.get(r.school_id) ?? {
        publishedInPeriod: 0,
        totalTermPublished: 0,
        firstLessonPublishedAt: null,
        completedInPeriod: 0,
      };
      existing.completedInPeriod = r.completed_in_period;
      map.set(r.school_id, existing);
    }
    return map;
  }

  private async loadLessonActivityBySection(
    ctx: ReportingRequestContext,
    schoolId: number,
  ) {
    const map = new Map<
      number,
      { publishedInPeriod: number; completedInPeriod: number }
    >();
    const schoolTerm = ctx.schoolTerms.get(schoolId);
    if (!schoolTerm) return map;

    const correlatedLessonSql = buildCorrelatedLessonSql(
      ctx.scope,
      'l',
      'sub',
      [schoolId],
    );
    const dictFilterSub = ctx.subjectDictionaryId
      ? Prisma.sql`AND sub.dictionary_id = ${ctx.subjectDictionaryId}`
      : Prisma.empty;
    const periodStartPub = ctx.period.startAt
      ? Prisma.sql`AND lt.published_at >= ${ctx.period.startAt}`
      : Prisma.empty;
    const periodStartComp = ctx.period.startAt
      ? Prisma.sql`AND p.effective_completed_at >= ${ctx.period.startAt}`
      : Prisma.empty;

    const [pubRows, compRows] = await Promise.all([
      this.prisma.$queryRaw<
        Array<{ section_id: number; published_in_period: number }>
      >(Prisma.sql`
        SELECT
          lt.section_id,
          COUNT(*)::int AS published_in_period
        FROM lesson_targets lt
        JOIN lessons l ON l.id = lt.lesson_id
        JOIN lesson_templates tpl ON tpl.id = l.template_id
        JOIN subjects sub ON sub.id = l.subject_id
        WHERE l.school_id = ${schoolId}
          AND l.term_id = ${schoolTerm.termId}
          AND l.is_deleted = false
          AND l.is_active = true
          AND tpl.is_deleted = false
          AND lt.published_at IS NOT NULL
          AND lt.published_at < ${ctx.period.cutoffAt}
          ${periodStartPub}
          AND ${correlatedLessonSql}
          ${dictFilterSub}
        GROUP BY lt.section_id
      `),
      this.prisma.$queryRaw<
        Array<{ section_id: number; completed_in_period: number }>
      >(Prisma.sql`
        SELECT
          e.section_id,
          COUNT(*)::int AS completed_in_period
        FROM student_lesson_progress p
        JOIN lessons l ON l.id = p.lesson_id
        JOIN lesson_templates tpl ON tpl.id = l.template_id
        JOIN subjects sub ON sub.id = l.subject_id
        JOIN student_enrollments e
          ON e.student_id = p.student_id
         AND e.year_id = l.year_id
         AND e.status = 'ACTIVE'
         AND e.is_deleted = false
        JOIN users u
          ON u.id = p.student_id
         AND u.school_id = ${schoolId}
         AND u.user_type = 'STUDENT'
         AND u.is_active = true
         AND u.is_deleted = false
        JOIN lesson_targets lt
          ON lt.lesson_id = l.id
         AND lt.section_id = e.section_id
        WHERE l.school_id = ${schoolId}
          AND l.term_id = ${schoolTerm.termId}
          AND l.is_deleted = false
          AND l.is_active = true
          AND tpl.is_deleted = false
          AND lt.published_at IS NOT NULL
          AND lt.published_at < ${ctx.period.cutoffAt}
          AND p.is_deleted = false
          AND p.status = 'COMPLETED'
          AND p.effective_completed_at >= lt.published_at
          AND p.effective_completed_at < ${ctx.period.cutoffAt}
          ${periodStartComp}
          AND ${correlatedLessonSql}
          ${dictFilterSub}
        GROUP BY e.section_id
      `),
    ]);

    for (const r of pubRows) {
      map.set(r.section_id, {
        publishedInPeriod: r.published_in_period,
        completedInPeriod: 0,
      });
    }
    for (const r of compRows) {
      const existing = map.get(r.section_id) ?? {
        publishedInPeriod: 0,
        completedInPeriod: 0,
      };
      existing.completedInPeriod = r.completed_in_period;
      map.set(r.section_id, existing);
    }
    return map;
  }

  private async countActiveTeachers(ctx: ReportingRequestContext): Promise<number> {
    if (ctx.effectiveSchoolIds.length === 0) return 0;
    const correlatedTeacherSql = buildCorrelatedTeacherAssignmentSql(
      ctx.scope,
      'sub.school_id',
      'sub.dictionary_id',
      'sst.teacher_id',
      ctx.effectiveSchoolIds,
    );
    const dictFilterSub = ctx.subjectDictionaryId
      ? Prisma.sql`AND sub.dictionary_id = ${ctx.subjectDictionaryId}`
      : Prisma.empty;

    const rows = await this.prisma.$queryRaw<Array<{ cnt: number }>>(Prisma.sql`
      SELECT COUNT(DISTINCT sst.teacher_id)::int AS cnt
      FROM subject_section_teachers sst
      JOIN subject_sections ss ON ss.id = sst.subject_section_id AND ss.is_deleted = false
      JOIN subjects sub ON sub.id = ss.subject_id AND sub.is_deleted = false AND sub.is_active = true
      JOIN users u ON u.id = sst.teacher_id AND u.is_deleted = false AND u.is_active = true
      WHERE sst.is_active = true
        AND sst.is_deleted = false
        AND ${correlatedTeacherSql}
        ${dictFilterSub}
    `);
    return rows[0]?.cnt ?? 0;
  }

  private async countActiveTeachersBySchool(
    ctx: ReportingRequestContext,
  ): Promise<Map<number, number>> {
    const map = new Map<number, number>();
    if (ctx.effectiveSchoolIds.length === 0) return map;
    const correlatedTeacherSql = buildCorrelatedTeacherAssignmentSql(
      ctx.scope,
      'sub.school_id',
      'sub.dictionary_id',
      'sst.teacher_id',
      ctx.effectiveSchoolIds,
    );
    const dictFilterSub = ctx.subjectDictionaryId
      ? Prisma.sql`AND sub.dictionary_id = ${ctx.subjectDictionaryId}`
      : Prisma.empty;

    const rows = await this.prisma.$queryRaw<
      Array<{ school_id: number; cnt: number }>
    >(Prisma.sql`
      SELECT sub.school_id, COUNT(DISTINCT sst.teacher_id)::int AS cnt
      FROM subject_section_teachers sst
      JOIN subject_sections ss ON ss.id = sst.subject_section_id AND ss.is_deleted = false
      JOIN subjects sub ON sub.id = ss.subject_id AND sub.is_deleted = false AND sub.is_active = true
      JOIN users u ON u.id = sst.teacher_id AND u.is_deleted = false AND u.is_active = true
      WHERE sst.is_active = true
        AND sst.is_deleted = false
        AND ${correlatedTeacherSql}
        ${dictFilterSub}
      GROUP BY sub.school_id
    `);
    for (const r of rows) {
      map.set(r.school_id, r.cnt);
    }
    return map;
  }

  private async loadActivityTrend(ctx: ReportingRequestContext) {
    if (ctx.effectiveSchoolIds.length === 0 || ctx.termIds.length === 0) {
      return [];
    }
    const correlatedLessonSql = buildCorrelatedLessonSql(
      ctx.scope,
      'l',
      'sub',
      ctx.effectiveSchoolIds,
    );
    const dictFilterSub = ctx.subjectDictionaryId
      ? Prisma.sql`AND sub.dictionary_id = ${ctx.subjectDictionaryId}`
      : Prisma.empty;
    const periodStartPub = ctx.period.startAt
      ? Prisma.sql`AND lt.published_at >= ${ctx.period.startAt}`
      : Prisma.empty;
    const periodStartComp = ctx.period.startAt
      ? Prisma.sql`AND p.effective_completed_at >= ${ctx.period.startAt}`
      : Prisma.empty;

    const rows = await this.prisma.$queryRaw<
      Array<{
        bucket_date: string;
        published_lessons_count: number;
        completed_lessons_count: number;
      }>
    >(Prisma.sql`
      WITH pub_days AS (
        SELECT
          TO_CHAR((lt.published_at AT TIME ZONE 'Asia/Aden')::date, 'YYYY-MM-DD') AS bucket_date,
          COUNT(*)::int AS published_lessons_count
        FROM lesson_targets lt
        JOIN lessons l ON l.id = lt.lesson_id
        JOIN lesson_templates tpl ON tpl.id = l.template_id
        JOIN subjects sub ON sub.id = l.subject_id
        WHERE l.school_id = ANY(${ctx.effectiveSchoolIds}::int[])
          AND l.term_id = ANY(${ctx.termIds}::int[])
          AND l.is_deleted = false
          AND l.is_active = true
          AND tpl.is_deleted = false
          AND lt.published_at IS NOT NULL
          AND lt.published_at < ${ctx.period.cutoffAt}
          ${periodStartPub}
          AND ${correlatedLessonSql}
          ${dictFilterSub}
        GROUP BY 1
      ),
      comp_days AS (
        SELECT
          TO_CHAR((p.effective_completed_at AT TIME ZONE 'Asia/Aden')::date, 'YYYY-MM-DD') AS bucket_date,
          COUNT(*)::int AS completed_lessons_count
        FROM student_lesson_progress p
        JOIN lessons l ON l.id = p.lesson_id
        JOIN lesson_templates tpl ON tpl.id = l.template_id
        JOIN subjects sub ON sub.id = l.subject_id
        JOIN student_enrollments e
          ON e.student_id = p.student_id
         AND e.year_id = l.year_id
         AND e.status = 'ACTIVE'
         AND e.is_deleted = false
        JOIN users u
          ON u.id = p.student_id
         AND u.school_id = l.school_id
         AND u.user_type = 'STUDENT'
         AND u.is_active = true
         AND u.is_deleted = false
        JOIN lesson_targets lt
          ON lt.lesson_id = l.id
         AND lt.section_id = e.section_id
        WHERE l.school_id = ANY(${ctx.effectiveSchoolIds}::int[])
          AND l.term_id = ANY(${ctx.termIds}::int[])
          AND l.is_deleted = false
          AND l.is_active = true
          AND tpl.is_deleted = false
          AND lt.published_at IS NOT NULL
          AND lt.published_at < ${ctx.period.cutoffAt}
          AND p.is_deleted = false
          AND p.status = 'COMPLETED'
          AND p.effective_completed_at >= lt.published_at
          AND p.effective_completed_at < ${ctx.period.cutoffAt}
          ${periodStartComp}
          AND ${correlatedLessonSql}
          ${dictFilterSub}
        GROUP BY 1
      )
      SELECT
        COALESCE(pd.bucket_date, cd.bucket_date) AS bucket_date,
        COALESCE(pd.published_lessons_count, 0)::int AS published_lessons_count,
        COALESCE(cd.completed_lessons_count, 0)::int AS completed_lessons_count
      FROM pub_days pd
      FULL OUTER JOIN comp_days cd ON cd.bucket_date = pd.bucket_date
      ORDER BY 1 ASC
    `);

    return rows.map((r) => ({
      bucketDate: r.bucket_date,
      publishedLessonsCount: r.published_lessons_count,
      completedLessonsCount: r.completed_lessons_count,
    }));
  }

  private summarizeStudents(rows: StudentMetricRow[]) {
    let created = 0;
    let loggedIn = 0;
    let studentsWithDue = 0;
    let compSum = 0;
    let studentsWithResults = 0;
    let undSum = 0;

    for (const r of rows) {
      created++;
      if (r.has_logged_in) loggedIn++;
      if (r.completion_percent !== null) {
        studentsWithDue++;
        compSum += r.completion_percent;
      }
      if (r.understanding_percent !== null) {
        studentsWithResults++;
        undSum += r.understanding_percent;
      }
    }

    return {
      created,
      loggedIn,
      neverLoggedIn: created - loggedIn,
      studentsWithDue,
      avgCompletionPercent:
        studentsWithDue === 0 ? null : round1(compSum / studentsWithDue),
      studentsWithResults,
      avgUnderstandingPercent:
        studentsWithResults === 0 ? null : round1(undSum / studentsWithResults),
    };
  }

  private aggregateKpis(
    schoolsMeta: Array<{ id: number; studentAccountsReadyAt: Date | null }>,
    studentRows: StudentMetricRow[],
    schoolLessonActivity: Map<
      number,
      {
        publishedInPeriod: number;
        totalTermPublished: number;
        firstLessonPublishedAt: Date | null;
        completedInPeriod: number;
      }
    >,
    activeTeachersCount: number,
  ) {
    const stuAgg = this.summarizeStudents(studentRows);
    let schoolsAccountsCreatedCount = 0;
    let schoolsTeachingStartedCount = 0;
    let publishedLessonsCount = 0;
    let completedLessonsInPeriodCount = 0;

    for (const s of schoolsMeta) {
      if (s.studentAccountsReadyAt) schoolsAccountsCreatedCount++;
      const act = schoolLessonActivity.get(s.id);
      if ((act?.totalTermPublished ?? 0) > 0) schoolsTeachingStartedCount++;
      publishedLessonsCount += act?.publishedInPeriod ?? 0;
      completedLessonsInPeriodCount += act?.completedInPeriod ?? 0;
    }

    return {
      schoolsTotal: schoolsMeta.length,
      schoolsAccountsCreatedCount,
      schoolsNotSubmittedCount:
        schoolsMeta.length - schoolsAccountsCreatedCount,
      schoolsTeachingStartedCount,
      studentAccountsCreatedCount: stuAgg.created,
      studentsLoggedInCount: stuAgg.loggedIn,
      studentsNeverLoggedInCount: stuAgg.neverLoggedIn,
      activeTeachersCount,
      publishedLessonsCount,
      completedLessonsInPeriodCount,
      avgCompletionPercent: stuAgg.avgCompletionPercent,
      studentsWithDueLessonsCount: stuAgg.studentsWithDue,
      avgUnderstandingPercent: stuAgg.avgUnderstandingPercent,
      studentsWithResultsCount: stuAgg.studentsWithResults,
    };
  }

  private buildDistrictBreakdown(
    schoolsMeta: Array<{
      id: number;
      districtId: number | null;
      districtName: string | null;
    }>,
    studentRows: StudentMetricRow[],
    schoolLessonActivity: Map<
      number,
      { publishedInPeriod: number; totalTermPublished: number }
    >,
  ) {
    const schoolToDistrict = new Map<
      number,
      { id: number; name: string }
    >();
    const districtGroups = new Map<
      number,
      {
        id: number;
        name: string;
        schoolsCount: number;
        schoolsTeachingStartedCount: number;
        publishedLessonsCount: number;
        students: StudentMetricRow[];
      }
    >();

    for (const s of schoolsMeta) {
      const dId = s.districtId ?? 0;
      const dName = s.districtName ?? 'غير مصنّف';
      schoolToDistrict.set(s.id, { id: dId, name: dName });
      let g = districtGroups.get(dId);
      if (!g) {
        g = {
          id: dId,
          name: dName,
          schoolsCount: 0,
          schoolsTeachingStartedCount: 0,
          publishedLessonsCount: 0,
          students: [],
        };
        districtGroups.set(dId, g);
      }
      g.schoolsCount++;
      const act = schoolLessonActivity.get(s.id);
      if ((act?.totalTermPublished ?? 0) > 0) g.schoolsTeachingStartedCount++;
      g.publishedLessonsCount += act?.publishedInPeriod ?? 0;
    }

    for (const r of studentRows) {
      const d = schoolToDistrict.get(r.school_id);
      if (!d) continue;
      districtGroups.get(d.id)?.students.push(r);
    }

    return Array.from(districtGroups.values())
      .map((g) => {
        const agg = this.summarizeStudents(g.students);
        return {
          entityType: 'DISTRICT' as const,
          id: g.id,
          name: g.name,
          schoolsCount: g.schoolsCount,
          schoolsTeachingStartedCount: g.schoolsTeachingStartedCount,
          studentAccountsCreatedCount: agg.created,
          studentsLoggedInCount: agg.loggedIn,
          publishedLessonsCount: g.publishedLessonsCount,
          avgCompletionPercent: agg.avgCompletionPercent,
          studentsWithDueLessonsCount: agg.studentsWithDue,
          avgUnderstandingPercent: agg.avgUnderstandingPercent,
          studentsWithResultsCount: agg.studentsWithResults,
        };
      })
      .sort((a, b) => {
        if (a.avgCompletionPercent === null && b.avgCompletionPercent === null) {
          return a.name.localeCompare(b.name, 'ar');
        }
        if (a.avgCompletionPercent === null) return 1;
        if (b.avgCompletionPercent === null) return -1;
        return b.avgCompletionPercent - a.avgCompletionPercent;
      });
  }

  private buildSchoolBreakdown(
    schoolsMeta: Array<{
      id: number;
      uuid: string;
      name: string;
      displayName: string | null;
    }>,
    studentRows: StudentMetricRow[],
    schoolLessonActivity: Map<
      number,
      { publishedInPeriod: number; totalTermPublished: number }
    >,
  ) {
    const bySchool = new Map<number, StudentMetricRow[]>();
    for (const r of studentRows) {
      const list = bySchool.get(r.school_id) ?? [];
      list.push(r);
      bySchool.set(r.school_id, list);
    }

    return schoolsMeta
      .map((s) => {
        const agg = this.summarizeStudents(bySchool.get(s.id) ?? []);
        const act = schoolLessonActivity.get(s.id);
        return {
          entityType: 'SCHOOL' as const,
          uuid: s.uuid,
          name: s.displayName || s.name,
          schoolsCount: 1,
          schoolsTeachingStartedCount: (act?.totalTermPublished ?? 0) > 0 ? 1 : 0,
          studentAccountsCreatedCount: agg.created,
          studentsLoggedInCount: agg.loggedIn,
          publishedLessonsCount: act?.publishedInPeriod ?? 0,
          avgCompletionPercent: agg.avgCompletionPercent,
          studentsWithDueLessonsCount: agg.studentsWithDue,
          avgUnderstandingPercent: agg.avgUnderstandingPercent,
          studentsWithResultsCount: agg.studentsWithResults,
        };
      })
      .sort((a, b) => {
        if (a.avgCompletionPercent === null && b.avgCompletionPercent === null) {
          return a.name.localeCompare(b.name, 'ar');
        }
        if (a.avgCompletionPercent === null) return 1;
        if (b.avgCompletionPercent === null) return -1;
        return b.avgCompletionPercent - a.avgCompletionPercent;
      });
  }

  private emptyKpis() {
    return {
      schoolsTotal: 0,
      schoolsAccountsCreatedCount: 0,
      schoolsNotSubmittedCount: 0,
      schoolsTeachingStartedCount: 0,
      studentAccountsCreatedCount: 0,
      studentsLoggedInCount: 0,
      studentsNeverLoggedInCount: 0,
      activeTeachersCount: 0,
      publishedLessonsCount: 0,
      completedLessonsInPeriodCount: 0,
      avgCompletionPercent: null,
      studentsWithDueLessonsCount: 0,
      avgUnderstandingPercent: null,
      studentsWithResultsCount: 0,
    };
  }
}
