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
  buildNormalizedContainsPattern,
  escapeLikePattern,
  normalizeArabicSearch,
} from './helpers/arabic-search.helper';
import { runBoundedReadQuery } from './helpers/reporting-query-timeout.helper';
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

const AR_COLLATOR = new Intl.Collator('ar');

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

type ReportingFreshnessMode = 'SNAPSHOT' | 'LIVE' | 'MIXED';

interface StudentMetricSourcePlan {
  snapshotSchoolIds: number[];
  liveSchoolIds: number[];
  freshnessMode: ReportingFreshnessMode;
  oldestAggregatedAt: Date | null;
}

interface StudentMetricListOptions {
  search?: string;
  loginStatus?: 'LOGGED_IN' | 'NEVER_LOGGED_IN';
  sortBy:
    | 'name'
    | 'studentCode'
    | 'loginStatus'
    | 'dueLessonsCount'
    | 'completedDueCount'
    | 'completionPercent'
    | 'understandingPercent';
  sortDir: 'asc' | 'desc';
  take: number;
  studentIds?: number[];
}

interface StudentMetricListCandidate extends StudentMetricRow {
  student_name: string;
  student_code: number;
  last_login_at: Date | null;
}

interface StudentListIdentityCandidate {
  school_id: number;
  grade_id: number;
  section_id: number;
  student_id: number;
  student_name: string;
  student_code: number;
  last_login_at: Date | null;
}

interface StudentMetricResult extends StudentMetricSourcePlan {
  rows: StudentMetricListCandidate[];
  totalCount: number;
}

type StudentMetricGroupBy = 'SCHOOL' | 'SECTION';

interface StudentMetricAggregateRow {
  school_id: number;
  section_id: number | null;
  student_accounts_created_count: number;
  students_logged_in_count: number;
  students_with_due_count: number;
  completed_due_count_sum: number;
  completion_percent_sum: number;
  students_with_results_count: number;
  understanding_percent_sum: number;
}

interface StudentMetricLiveRawRow {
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
}

interface StudentMetricListRawRow
  extends Omit<
    StudentMetricListCandidate,
    'completion_percent' | 'understanding_percent'
  > {
  completion_percent: string | null;
  understanding_percent: string | null;
}

function buildStudentMetricListFilterSql(
  options: StudentMetricListOptions,
): Prisma.Sql {
  const search = options.search?.trim();
  const normPattern = search ? buildNormalizedContainsPattern(search) : null;
  const codePattern = search ? `%${escapeLikePattern(search)}%` : null;
  const searchCond =
    normPattern && codePattern
      ? Prisma.sql`AND (public.normalize_arabic_search(u.name) LIKE ${normPattern} ESCAPE '\' OR u.code::text LIKE ${codePattern} ESCAPE '\')`
      : codePattern
        ? Prisma.sql`AND u.code::text LIKE ${codePattern} ESCAPE '\'`
        : Prisma.empty;
  const loginCond =
    options.loginStatus === 'LOGGED_IN'
      ? Prisma.sql`AND u.last_login_at IS NOT NULL`
      : options.loginStatus === 'NEVER_LOGGED_IN'
        ? Prisma.sql`AND u.last_login_at IS NULL`
        : Prisma.empty;
  const studentIdsCond = options.studentIds
    ? Prisma.sql`AND u.id = ANY(${options.studentIds}::int[])`
    : Prisma.empty;
  return Prisma.sql`${searchCond} ${loginCond} ${studentIdsCond}`;
}

function buildStudentMetricListOrderSql(
  options: StudentMetricListOptions,
  cols: { name: string; code: string; loginAt: string; id: string } = {
    name: 'u.name',
    code: 'u.code',
    loginAt: 'u.last_login_at',
    id: 'u.id',
  },
): Prisma.Sql {
  const sortExpression = {
    name: Prisma.sql`${Prisma.raw(cols.name)} COLLATE "ar-x-icu"`,
    studentCode: Prisma.raw(cols.code),
    loginStatus: Prisma.sql`CASE WHEN ${Prisma.raw(cols.loginAt)} IS NOT NULL THEN 0 ELSE 1 END`,
    dueLessonsCount: Prisma.sql`due_lessons_count`,
    completedDueCount: Prisma.sql`completed_due_count`,
    completionPercent: Prisma.sql`completion_percent`,
    understandingPercent: Prisma.sql`understanding_percent`,
  }[options.sortBy];
  const direction = Prisma.raw(options.sortDir === 'asc' ? 'ASC' : 'DESC');
  return Prisma.sql`ORDER BY ${sortExpression} ${direction} NULLS LAST, ${Prisma.raw(cols.name)} COLLATE "ar-x-icu" ASC, ${Prisma.raw(cols.id)} ASC`;
}

interface StudentMetricAggregateRawRow
  extends Omit<
    StudentMetricAggregateRow,
    'completion_percent_sum' | 'understanding_percent_sum'
  > {
  completion_percent_sum: string;
  understanding_percent_sum: string;
}

interface StudentMetricAggregateResult extends StudentMetricSourcePlan {
  rows: StudentMetricAggregateRow[];
}

export interface ActivityTrendRow {
  bucketDate: string;
  publishedLessonsCount: number;
  completedLessonsCount: number;
}

@Injectable()
export class SupervisionReportingService {
  private readonly activityTrendCache = new Map<
    string,
    { expiresAt: number; rows: ActivityTrendRow[] }
  >();
  private readonly activityTrendInFlight = new Map<
    string,
    Promise<ActivityTrendRow[]>
  >();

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
      .sort((a, b) => AR_COLLATOR.compare(a.name, b.name));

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
          (a, b) => a.sortOrder - b.sortOrder || AR_COLLATOR.compare(a.name, b.name),
        );
        sections = Array.from(sectionMap.values()).sort(
          (a, b) => a.orderIndex - b.orderIndex || AR_COLLATOR.compare(a.name, b.name),
        );
        subjects = Array.from(subjectMap.values()).sort((a, b) => {
          const ga = gradeMap.get(a.gradeId)?.sortOrder ?? 0;
          const gb = gradeMap.get(b.gradeId)?.sortOrder ?? 0;
          return ga - gb || AR_COLLATOR.compare(a.name, b.name);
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

    const sourcePlanPromise = this.resolveStudentMetricSources(ctx);
    const studentMetricsPromise = this.loadStudentMetricAggregates(
      ctx,
      'SCHOOL',
      sourcePlanPromise,
    );
    const [
      schoolsMeta,
      studentMetricsResult,
      schoolLessonActivity,
      activeTeachersCount,
      activityTrend,
    ] = await Promise.all([
      this.loadSchoolsBaseMetadata(ctx.effectiveSchoolIds),
      studentMetricsPromise,
      this.loadLessonActivityBySchool(ctx, sourcePlanPromise),
      this.countActiveTeachers(ctx),
      this.loadActivityTrend(ctx, sourcePlanPromise),
    ]);

    const {
      rows: studentRows,
      freshnessMode,
      oldestAggregatedAt,
      snapshotSchoolIds,
      liveSchoolIds,
    } = studentMetricsResult;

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
      snapshotSchoolIds,
      liveSchoolIds,
      asOfDate: freshnessMode !== 'LIVE' ? oldestAggregatedAt : ctx.now,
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

    // B3 / C1: فلترة المدارس مبكراً حسب الاسم والحالة قبل تشغيل استعلامات المؤشرات الثقيلة
    const allSchoolsMeta = await this.loadSchoolsBaseMetadata(ctx.effectiveSchoolIds);
    const normalizedSearch = query.search ? normalizeArabicSearch(query.search) : '';
    const schoolsMeta = allSchoolsMeta.filter((s) => {
      if (query.schoolStatus) {
        const schoolStatus = s.studentAccountsReadyAt
          ? 'ACCOUNTS_CREATED'
          : 'NOT_SUBMITTED';
        if (schoolStatus !== query.schoolStatus) return false;
      }
      if (normalizedSearch.length > 0) {
        const schoolName = normalizeArabicSearch(s.displayName || s.name);
        if (!schoolName.includes(normalizedSearch)) return false;
      }
      return true;
    });

    if (schoolsMeta.length === 0) {
      const sourcePlan = await this.resolveStudentMetricSources(ctx);
      const meta = await this.ctxService.buildMeta(ctx, {
        dataFreshnessMode: sourcePlan.freshnessMode,
        snapshotSchoolIds: sourcePlan.snapshotSchoolIds,
        liveSchoolIds: sourcePlan.liveSchoolIds,
        asOfDate:
          sourcePlan.freshnessMode !== 'LIVE'
            ? sourcePlan.oldestAggregatedAt
            : ctx.now,
        pagination: { page, limit, total: 0 },
      });
      return { data: { items: [] }, meta };
    }

    const metricsCtx =
      schoolsMeta.length === ctx.effectiveSchoolIds.length
        ? ctx
        : this.withEffectiveSchools(
            ctx,
            schoolsMeta.map((s) => s.id),
          );

    const sourcePlanPromise = this.resolveStudentMetricSources(metricsCtx);
    const studentMetricsPromise = this.loadStudentMetricAggregates(
      metricsCtx,
      'SCHOOL',
      sourcePlanPromise,
    );
    const [studentMetricsResult, schoolLessonActivity, teachersBySchool] =
      await Promise.all([
        studentMetricsPromise,
        this.loadLessonActivityBySchool(metricsCtx, sourcePlanPromise),
        this.countActiveTeachersBySchool(metricsCtx),
      ]);

    const {
      rows: studentRows,
      freshnessMode,
      oldestAggregatedAt,
      snapshotSchoolIds,
      liveSchoolIds,
    } = studentMetricsResult;

    // تجميع مؤشرات الطلاب حسب المدرسة (وفق R-01: متوسط نسب الطلاب مباشرة داخل المدرسة)
    const studentsBySchool = new Map<number, StudentMetricAggregateRow[]>();
    for (const r of studentRows) {
      const list = studentsBySchool.get(r.school_id) ?? [];
      list.push(r);
      studentsBySchool.set(r.school_id, list);
    }

    let items = schoolsMeta.map((s) => {
      const sStudents = studentsBySchool.get(s.id) ?? [];
      const activity = schoolLessonActivity.get(s.id);
      const studentAgg = this.summarizeStudentAggregateRows(sStudents);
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

    if (query.teachingStarted !== undefined) {
      items = items.filter((i) => i.teachingStarted === query.teachingStarted);
    }

    // ترتيب مع ضمان NULLS LAST للنسب (URS §4)
    const sortBy = query.sortBy ?? 'avgCompletionPercent';
    const dir = query.sortDir === 'asc' ? 1 : -1;
    items.sort((a, b) => {
      if (sortBy === 'name') {
        return AR_COLLATOR.compare(a.name, b.name) * dir;
      }
      const va = a[sortBy];
      const vb = b[sortBy];
      if (va === null && vb === null) return AR_COLLATOR.compare(a.name, b.name);
      if (va === null) return 1; // NULLS LAST
      if (vb === null) return -1; // NULLS LAST
      if (va !== vb) return (va - vb) * dir;
      return AR_COLLATOR.compare(a.name, b.name);
    });

    const total = items.length;
    const paged = items.slice((page - 1) * limit, page * limit);

    const meta = await this.ctxService.buildMeta(ctx, {
      dataFreshnessMode: freshnessMode,
      snapshotSchoolIds,
      liveSchoolIds,
      asOfDate: freshnessMode !== 'LIVE' ? oldestAggregatedAt : ctx.now,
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

    const sourcePlanPromise = this.resolveStudentMetricSources(ctx);
    const studentMetricsPromise = this.loadStudentMetricAggregates(
      ctx,
      'SECTION',
      sourcePlanPromise,
    );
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
      studentMetricsPromise,
      this.loadLessonActivityBySchool(ctx, sourcePlanPromise),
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
      this.loadLessonActivityBySection(ctx, schoolId, sourcePlanPromise),
    ]);

    const s = schoolsMeta[0];
    if (!s) {
      throw new NotFoundException({
        errorCode: 'RESOURCE_NOT_FOUND',
        message: SUPERVISION_NOT_FOUND_MESSAGE,
      });
    }

    const {
      rows: studentRows,
      freshnessMode,
      oldestAggregatedAt,
      snapshotSchoolIds,
      liveSchoolIds,
    } = studentMetricsResult;

    const kpis = this.aggregateKpis(
      schoolsMeta,
      studentRows,
      schoolLessonActivity,
      activeTeachersCount,
    );

    const studentsBySection = new Map<number, StudentMetricAggregateRow[]>();
    for (const r of studentRows) {
      if (r.section_id === null) continue;
      const list = studentsBySection.get(r.section_id) ?? [];
      list.push(r);
      studentsBySection.set(r.section_id, list);
    }

    const sectionsComparison = sectionsMeta.map((sec) => {
      const secStudents = studentsBySection.get(sec.id) ?? [];
      const agg = this.summarizeStudentAggregateRows(secStudents);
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
      snapshotSchoolIds,
      liveSchoolIds,
      asOfDate: freshnessMode !== 'LIVE' ? oldestAggregatedAt : ctx.now,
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
    const normTeacherPattern = query.search
      ? buildNormalizedContainsPattern(query.search)
      : null;
    const searchFilter = normTeacherPattern
      ? Prisma.sql`AND public.normalize_arabic_search(u.name) LIKE ${normTeacherPattern} ESCAPE '\'`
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
      const sourcePlan = await this.resolveStudentMetricSources(ctx);
      const meta = await this.ctxService.buildMeta(ctx, {
        dataFreshnessMode: sourcePlan.freshnessMode,
        snapshotSchoolIds: sourcePlan.snapshotSchoolIds,
        liveSchoolIds: sourcePlan.liveSchoolIds,
        asOfDate:
          sourcePlan.freshnessMode !== 'LIVE'
            ? sourcePlan.oldestAggregatedAt
            : ctx.now,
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
    const sortBy = query.sortBy ?? 'publishedLessonsCount';
    const dir = query.sortDir === 'asc' ? 1 : -1;
    const periodStartCond = ctx.period.startAt
      ? Prisma.sql`AND published_at >= ${ctx.period.startAt}`
      : Prisma.empty;
    const periodStartCompCond = ctx.period.startAt
      ? Prisma.sql`AND sp.effective_completed_at >= ${ctx.period.startAt}`
      : Prisma.empty;
    const periodStartResCond = ctx.period.startAt
      ? Prisma.sql`AND r.effective_event_at >= ${ctx.period.startAt}`
      : Prisma.empty;

    // B3: مسار سريع لقائمة المعلمين — عند الفرز بالاسم (بلا publishingStatus) أو بـ publishedLessonsCount/lastPublishedAt،
    // نحدّد صفحة المعلمين (<=25) أولاً ثم نحسب مؤشرات الطلاب الثقيلة لها فقط بدلاً من كل الـ400 معلم!
    const allTeacherEntries = Array.from(teacherMap.values());
    let statsTeacherEntries = allTeacherEntries;
    let prePaged = false;
    let preTotal = allTeacherEntries.length;
    const pubStatsMap = new Map<
      number,
      { publishedLessonsCount: number; lastPublishedAt: Date | null }
    >();

    if (sortBy === 'name' && !query.publishingStatus) {
      const sorted = [...allTeacherEntries].sort(
        (a, b) =>
          AR_COLLATOR.compare(a.name, b.name) * dir ||
          a.teacherId - b.teacherId,
      );
      preTotal = sorted.length;
      statsTeacherEntries = sorted.slice((page - 1) * limit, page * limit);
      prePaged = true;
    } else if (
      sortBy === 'publishedLessonsCount' ||
      sortBy === 'lastPublishedAt' ||
      sortBy === 'name'
    ) {
      if (ctx.termIds.length > 0 && teacherIds.length > 0) {
        const pubOnlyRows = await this.prisma.$queryRaw<
          Array<{
            teacher_id: number;
            published_lessons_count: number;
            last_published_at: Date | null;
          }>
        >(Prisma.sql`
          WITH scoped_lessons AS (
            SELECT
              l.teacher_id,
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
          )
          SELECT
            teacher_id,
            COUNT(*) FILTER (WHERE TRUE ${periodStartCond})::int AS published_lessons_count,
            MAX(published_at) FILTER (WHERE TRUE ${periodStartCond}) AS last_published_at
          FROM scoped_lessons
          GROUP BY teacher_id
        `);
        for (const row of pubOnlyRows) {
          pubStatsMap.set(row.teacher_id, {
            publishedLessonsCount: row.published_lessons_count,
            lastPublishedAt: row.last_published_at,
          });
        }
      }

      const filtered = query.publishingStatus
        ? allTeacherEntries.filter((t) => {
            const count = pubStatsMap.get(t.teacherId)?.publishedLessonsCount ?? 0;
            const status = count > 0 ? 'PUBLISHED' : 'NO_LESSONS_IN_PERIOD';
            return status === query.publishingStatus;
          })
        : allTeacherEntries;

      const sorted = [...filtered].sort((a, b) => {
        if (sortBy === 'name') {
          return (
            AR_COLLATOR.compare(a.name, b.name) * dir ||
            a.teacherId - b.teacherId
          );
        }
        if (sortBy === 'lastPublishedAt') {
          const ta = pubStatsMap.get(a.teacherId)?.lastPublishedAt?.getTime() ?? null;
          const tb = pubStatsMap.get(b.teacherId)?.lastPublishedAt?.getTime() ?? null;
          if (ta === null && tb === null) {
            return AR_COLLATOR.compare(a.name, b.name) || a.teacherId - b.teacherId;
          }
          if (ta === null) return 1;
          if (tb === null) return -1;
          if (ta !== tb) return (ta - tb) * dir;
          return AR_COLLATOR.compare(a.name, b.name) || a.teacherId - b.teacherId;
        }
        const ca = pubStatsMap.get(a.teacherId)?.publishedLessonsCount ?? 0;
        const cb = pubStatsMap.get(b.teacherId)?.publishedLessonsCount ?? 0;
        if (ca !== cb) return (ca - cb) * dir;
        return AR_COLLATOR.compare(a.name, b.name) || a.teacherId - b.teacherId;
      });
      preTotal = sorted.length;
      statsTeacherEntries = sorted.slice((page - 1) * limit, page * limit);
      prePaged = true;
    }

    const statsTeacherIds = statsTeacherEntries.map((t) => t.teacherId);
    const teacherSchoolIds = Array.from(
      new Set(statsTeacherEntries.map((t) => t.schoolId)),
    );
    const teacherYearIds = Array.from(
      new Set(
        teacherSchoolIds
          .map((id) => ctx.schoolYearIds.get(id))
          .filter((id): id is number => id !== undefined),
      ),
    );
    const statsTermIds = this.termIdsForSchools(ctx, teacherSchoolIds);

    // 2) إحصاءات النشر والإكمال والفهم للمعلمين المطلوبين فقط (داخل نطاق الموجه المترابط نفسه!)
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

    if (
      statsTermIds.length > 0 &&
      statsTeacherIds.length > 0 &&
      teacherYearIds.length > 0
    ) {
      const statRows = await runBoundedReadQuery(this.prisma, (tx) =>
        tx.$queryRaw<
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
        WITH scoped_lessons AS MATERIALIZED (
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
          WHERE l.teacher_id = ANY(${statsTeacherIds}::int[])
            AND l.term_id = ANY(${statsTermIds}::int[])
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
        active_students AS MATERIALIZED (
          SELECT
            u.school_id,
            e.year_id,
            e.section_id,
            e.student_id
          FROM student_enrollments e
          JOIN users u ON u.id = e.student_id
          WHERE u.school_id = ANY(${teacherSchoolIds}::int[])
            AND u.user_type = 'STUDENT'
            AND u.is_active = true
            AND u.is_deleted = false
            AND e.year_id = ANY(${teacherYearIds}::int[])
            AND e.status = 'ACTIVE'
            AND e.is_deleted = false
        ),
        teacher_due_by_section AS MATERIALIZED (
          SELECT
            teacher_id,
            school_id,
            year_id,
            section_id,
            COUNT(DISTINCT lesson_id)::int AS due_count
          FROM scoped_lessons
          GROUP BY teacher_id, school_id, year_id, section_id
        ),
        due_by_teacher_student AS (
          SELECT
            tds.teacher_id,
            s.student_id,
            SUM(tds.due_count)::int AS due_count
          FROM teacher_due_by_section tds
          JOIN active_students s
            ON s.school_id = tds.school_id
           AND s.year_id = tds.year_id
           AND s.section_id = tds.section_id
          GROUP BY tds.teacher_id, s.student_id
        ),
        student_progress AS MATERIALIZED (
          SELECT
            s.school_id,
            s.year_id,
            s.section_id,
            p.student_id,
            p.lesson_id,
            p.effective_completed_at
          FROM active_students s
          JOIN student_lesson_progress p
            ON p.student_id = s.student_id
           AND p.is_deleted = false
           AND p.status = 'COMPLETED'
           AND p.effective_completed_at < ${ctx.period.cutoffAt}
        ),
        completed_by_teacher_student AS (
          SELECT
            sl.teacher_id,
            sp.student_id,
            COUNT(DISTINCT sl.lesson_id)::int AS completed_due_count,
            COUNT(DISTINCT sl.lesson_id) FILTER (
              WHERE sp.effective_completed_at >= sl.published_at ${periodStartCompCond}
            )::int AS completed_in_period_count
          FROM student_progress sp
          JOIN scoped_lessons sl
            ON sl.lesson_id = sp.lesson_id
           AND sl.section_id = sp.section_id
           AND sl.year_id = sp.year_id
           AND sl.school_id = sp.school_id
           AND sp.effective_completed_at >= sl.published_at
          GROUP BY sl.teacher_id, sp.student_id
        ),
        due_per_student AS (
          SELECT
            teacher_id,
            student_id,
            SUM(due_count)::int AS due_count,
            SUM(completed_due_count)::int AS completed_due_count,
            SUM(completed_in_period_count)::int AS completed_in_period_count
          FROM (
            SELECT
              teacher_id,
              student_id,
              due_count,
              0::int AS completed_due_count,
              0::int AS completed_in_period_count
            FROM due_by_teacher_student
            UNION ALL
            SELECT
              teacher_id,
              student_id,
              0::int,
              completed_due_count,
              completed_in_period_count
            FROM completed_by_teacher_student
          ) combined
          GROUP BY teacher_id, student_id
          HAVING SUM(due_count) > 0
        ),
        student_results AS MATERIALIZED (
          SELECT
            s.school_id,
            s.year_id,
            s.section_id,
            r.student_id,
            r.lesson_id,
            r.earned_points,
            r.total_points,
            r.effective_event_at,
            r.accepted_at,
            r.version,
            r.id
          FROM active_students s
          JOIN student_lesson_results r
            ON r.student_id = s.student_id
           AND r.is_deleted = false
           AND r.total_points > 0
           AND r.effective_event_at < ${ctx.period.cutoffAt}
           ${periodStartResCond}
        ),
        latest_attempts AS (
          SELECT DISTINCT ON (sl.teacher_id, sr.student_id, sr.lesson_id)
            sl.teacher_id,
            sr.student_id,
            sr.lesson_id,
            sr.earned_points,
            sr.total_points
          FROM student_results sr
          JOIN scoped_lessons sl
            ON sl.lesson_id = sr.lesson_id
           AND sl.section_id = sr.section_id
           AND sl.year_id = sr.year_id
           AND sl.school_id = sr.school_id
           AND sr.effective_event_at >= sl.published_at
          ORDER BY
            sl.teacher_id,
            sr.student_id,
            sr.lesson_id,
            sr.effective_event_at DESC,
            sr.accepted_at DESC,
            sr.version DESC,
            sr.id DESC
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
      `),
      );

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

    let items = statsTeacherEntries.map((t) => {
      const st = teacherStatsMap.get(t.teacherId);
      const publishedCount =
        st?.publishedLessonsCount ??
        pubStatsMap.get(t.teacherId)?.publishedLessonsCount ??
        0;
      const lastPub =
        st?.lastPublishedAt ??
        pubStatsMap.get(t.teacherId)?.lastPublishedAt ??
        null;
      return {
        teacherUuid: t.teacherUuid,
        name: t.name,
        school: { schoolUuid: t.schoolUuid, name: t.schoolName },
        subjects: Array.from(t.subjects.values())
          .sort(
            (a, b) =>
              a.gradeSort - b.gradeSort ||
              AR_COLLATOR.compare(a.name, b.name),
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
        lastPublishedAt: toAdenIsoString(lastPub),
        targetStudentsCount: st?.targetStudentsCount ?? 0,
        completedLessonsInPeriodCount: st?.completedLessonsInPeriodCount ?? 0,
        avgCompletionPercent: st?.avgCompletionPercent ?? null,
        studentsWithDueLessonsCount: st?.studentsWithDueLessonsCount ?? 0,
        avgUnderstandingPercent: st?.avgUnderstandingPercent ?? null,
        studentsWithResultsCount: st?.studentsWithResultsCount ?? 0,
      };
    });

    let total: number;
    let paged: typeof items;
    if (prePaged) {
      total = preTotal;
      paged = items;
    } else {
      if (query.publishingStatus) {
        items = items.filter((i) => i.publishingStatus === query.publishingStatus);
      }

      items.sort((a, b) => {
        if (sortBy === 'name') return AR_COLLATOR.compare(a.name, b.name) * dir;
        if (sortBy === 'lastPublishedAt') {
          const ta = a.lastPublishedAt ? Date.parse(a.lastPublishedAt) : null;
          const tb = b.lastPublishedAt ? Date.parse(b.lastPublishedAt) : null;
          if (ta === null && tb === null) return AR_COLLATOR.compare(a.name, b.name);
          if (ta === null) return 1;
          if (tb === null) return -1;
          return (ta - tb) * dir;
        }
        const va = a[sortBy];
        const vb = b[sortBy];
        if (va === null && vb === null) return AR_COLLATOR.compare(a.name, b.name);
        if (va === null) return 1;
        if (vb === null) return -1;
        if (va !== vb) return (va - vb) * dir;
        return AR_COLLATOR.compare(a.name, b.name);
      });

      total = items.length;
      paged = items.slice((page - 1) * limit, page * limit);
    }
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

    const sortBy = query.sortBy ?? 'name';
    const sortDir = query.sortDir === 'asc' ? 'asc' : 'desc';
    const pageOffset = (page - 1) * limit;
    const studentFilters = {
      gradeDictionaryId: query.gradeDictionaryId,
      gradeId: query.gradeId,
      sectionId: query.sectionId,
      subjectId: query.subjectId,
    };
    const listOptions: StudentMetricListOptions = {
      search: query.search,
      loginStatus: query.loginStatus,
      sortBy,
      sortDir,
      take: pageOffset + limit,
    };
    const identitySorted =
      sortBy === 'name' ||
      sortBy === 'studentCode' ||
      sortBy === 'loginStatus';
    let selectedIdentity: StudentListIdentityCandidate[] | undefined;
    let knownTotalCount: number | undefined;
    if (identitySorted) {
      const identityRows = await this.queryStudentListIdentityCandidates(
        ctx,
        studentFilters,
        listOptions,
      );
      const compareIdentity = (
        a: StudentListIdentityCandidate,
        b: StudentListIdentityCandidate,
      ): number => {
        let compared = 0;
        if (sortBy === 'name') {
          compared = AR_COLLATOR.compare(a.student_name, b.student_name);
        } else if (sortBy === 'studentCode') {
          compared = a.student_code - b.student_code;
        } else {
          const aRank = a.last_login_at !== null ? 0 : 1;
          const bRank = b.last_login_at !== null ? 0 : 1;
          compared = aRank - bRank;
        }
        if (sortDir === 'desc') compared *= -1;
        return (
          compared ||
          AR_COLLATOR.compare(a.student_name, b.student_name) ||
          a.student_id - b.student_id
        );
      };
      knownTotalCount = identityRows.length;
      selectedIdentity = identityRows
        .sort(compareIdentity)
        .slice(pageOffset, pageOffset + limit);

      if (selectedIdentity.length === 0) {
        const sourcePlan = await this.resolveStudentMetricSources(ctx);
        const meta = await this.ctxService.buildMeta(ctx, {
          dataFreshnessMode: sourcePlan.freshnessMode,
          snapshotSchoolIds: sourcePlan.snapshotSchoolIds,
          liveSchoolIds: sourcePlan.liveSchoolIds,
          asOfDate:
            sourcePlan.freshnessMode !== 'LIVE'
              ? sourcePlan.oldestAggregatedAt
              : ctx.now,
          gradeId: query.gradeId,
          pagination: { page, limit, total: knownTotalCount },
        });
        return { data: { items: [] }, meta };
      }

      listOptions.studentIds = selectedIdentity.map((row) => row.student_id);
      listOptions.take = selectedIdentity.length;
    }
    const {
      rows: metricRows,
      freshnessMode,
      oldestAggregatedAt,
      snapshotSchoolIds,
      liveSchoolIds,
      totalCount,
    } = await this.loadStudentMetrics(
      ctx,
      studentFilters,
      listOptions,
      selectedIdentity,
      knownTotalCount,
    );

    if (totalCount === 0 || metricRows.length === 0) {
      const meta = await this.ctxService.buildMeta(ctx, {
        dataFreshnessMode: freshnessMode,
        snapshotSchoolIds,
        liveSchoolIds,
        asOfDate: freshnessMode !== 'LIVE' ? oldestAggregatedAt : ctx.now,
        gradeId: query.gradeId,
        pagination: { page, limit, total: totalCount },
      });
      return { data: { items: [] }, meta };
    }

    const compareCandidates = (
      a: StudentMetricListCandidate,
      b: StudentMetricListCandidate,
    ): number => {
      let compared = 0;
      if (sortBy === 'name') {
        compared = AR_COLLATOR.compare(a.student_name, b.student_name) * (sortDir === 'asc' ? 1 : -1);
      } else if (sortBy === 'studentCode') {
        compared = (a.student_code - b.student_code) * (sortDir === 'asc' ? 1 : -1);
      } else if (sortBy === 'loginStatus') {
        const aStatus = a.has_logged_in ? 'LOGGED_IN' : 'NEVER_LOGGED_IN';
        const bStatus = b.has_logged_in ? 'LOGGED_IN' : 'NEVER_LOGGED_IN';
        compared = aStatus === bStatus ? 0 : (aStatus < bStatus ? -1 : 1) * (sortDir === 'asc' ? 1 : -1);
      } else {
        const valueFor = (row: StudentMetricListCandidate): number | null => {
          if (sortBy === 'dueLessonsCount') return row.due_lessons_count;
          if (sortBy === 'completedDueCount') return row.completed_due_count;
          if (sortBy === 'completionPercent') return row.completion_percent;
          return row.understanding_percent;
        };
        const va = valueFor(a);
        const vb = valueFor(b);
        if (va === null && vb !== null) return 1;
        if (vb === null && va !== null) return -1;
        if (va !== null && vb !== null && va !== vb) {
          compared = (va - vb) * (sortDir === 'asc' ? 1 : -1);
        }
      }
      return (
        compared ||
        AR_COLLATOR.compare(a.student_name, b.student_name) ||
        a.student_id - b.student_id
      );
    };
    const pageMetricRows = identitySorted
      ? [...metricRows].sort(compareCandidates)
      : [...metricRows]
          .sort(compareCandidates)
          .slice(pageOffset, pageOffset + limit);
    const studentIds = pageMetricRows.map((r) => r.student_id);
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

    const items = pageMetricRows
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

    const meta = await this.ctxService.buildMeta(ctx, {
      dataFreshnessMode: freshnessMode,
      snapshotSchoolIds,
      liveSchoolIds,
      asOfDate: freshnessMode !== 'LIVE' ? oldestAggregatedAt : ctx.now,
      gradeId: query.gradeId,
      pagination: { page, limit, total: totalCount },
    });

    return {
      data: { items },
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
  private async queryStudentListIdentityCandidates(
    ctx: ReportingRequestContext,
    filters: {
      gradeDictionaryId?: number;
      gradeId?: number;
      sectionId?: number;
      subjectId?: number;
    } | undefined,
    listOptions: StudentMetricListOptions,
  ): Promise<StudentListIdentityCandidate[]> {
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

    return runBoundedReadQuery(this.prisma, (tx) =>
      tx.$queryRaw<StudentListIdentityCandidate[]>(Prisma.sql`
        SELECT DISTINCT ON (u.id)
          u.school_id,
          e.grade_id,
          e.section_id,
          u.id AS student_id,
          u.name AS student_name,
          u.code AS student_code,
          u.last_login_at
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
          ${buildStudentMetricListFilterSql({ ...listOptions, studentIds: undefined })}
        ORDER BY u.id ASC
      `),
    );
  }

  private async loadStudentMetrics(
    ctx: ReportingRequestContext,
    filters: {
      gradeDictionaryId?: number;
      gradeId?: number;
      sectionId?: number;
      subjectId?: number;
    } | undefined,
    listOptions: StudentMetricListOptions,
    selectedIdentity?: StudentListIdentityCandidate[],
    knownTotalCount?: number,
  ): Promise<StudentMetricResult> {
    if (ctx.effectiveSchoolIds.length === 0 || ctx.yearIds.length === 0) {
      return {
        rows: [],
        snapshotSchoolIds: [],
        liveSchoolIds: [],
        freshnessMode: 'LIVE',
        oldestAggregatedAt: null,
        totalCount: 0,
      };
    }

    const sourcePlan = await this.resolveStudentMetricSources(ctx);

    let snapSchoolIds = sourcePlan.snapshotSchoolIds;
    let liveSchoolIds = sourcePlan.liveSchoolIds;
    let snapListOptions: StudentMetricListOptions = listOptions;
    let liveListOptions: StudentMetricListOptions = listOptions;

    if (selectedIdentity) {
      const snapSet = new Set(sourcePlan.snapshotSchoolIds);
      const snapStudents = selectedIdentity.filter((row) =>
        snapSet.has(row.school_id),
      );
      const liveStudents = selectedIdentity.filter(
        (row) => !snapSet.has(row.school_id),
      );
      snapSchoolIds = Array.from(
        new Set(snapStudents.map((row) => row.school_id)),
      );
      liveSchoolIds = Array.from(
        new Set(liveStudents.map((row) => row.school_id)),
      );
      snapListOptions = {
        ...listOptions,
        studentIds: snapStudents.map((row) => row.student_id),
        take: snapStudents.length,
      };
      liveListOptions = {
        ...listOptions,
        studentIds: liveStudents.map((row) => row.student_id),
        take: liveStudents.length,
      };
    }

    const snapshotCtx = this.withEffectiveSchools(ctx, snapSchoolIds);
    const liveCtx = this.withEffectiveSchools(ctx, liveSchoolIds);
    const [snapshotRows, liveRows, totalCount] = await Promise.all([
      snapSchoolIds.length > 0 &&
      (!selectedIdentity || (snapListOptions.studentIds?.length ?? 0) > 0)
        ? this.queryStudentMetricsFromSnapshots(
            snapshotCtx,
            filters,
            undefined,
            snapListOptions,
          )
        : Promise.resolve([]),
      liveSchoolIds.length > 0 &&
      (!selectedIdentity || (liveListOptions.studentIds?.length ?? 0) > 0)
        ? this.queryStudentMetricsLive(
            liveCtx,
            filters,
            undefined,
            liveListOptions,
          )
        : Promise.resolve([]),
      knownTotalCount !== undefined
        ? Promise.resolve(knownTotalCount)
        : this.countStudentMetricCandidates(ctx, filters, listOptions),
    ]);

    return {
      ...sourcePlan,
      rows: [...snapshotRows, ...liveRows],
      totalCount,
    };
  }

  private async countStudentMetricCandidates(
    ctx: ReportingRequestContext,
    filters: {
      gradeDictionaryId?: number;
      gradeId?: number;
      sectionId?: number;
      subjectId?: number;
    } | undefined,
    listOptions: StudentMetricListOptions,
  ): Promise<number> {
    const gradeDictJoin =
      filters?.gradeDictionaryId !== undefined
        ? Prisma.sql`JOIN school_grades sg ON sg.id = e.grade_id AND sg.is_deleted = false`
        : Prisma.empty;
    const gradeDictCond =
      filters?.gradeDictionaryId !== undefined
        ? Prisma.sql`AND (sg.dictionary_id = ${filters.gradeDictionaryId} OR EXISTS (SELECT 1 FROM subjects sub_gd JOIN subject_dictionary sd_gd ON sd_gd.id = sub_gd.dictionary_id AND sd_gd.is_deleted = false WHERE sub_gd.grade_id = e.grade_id AND sub_gd.is_deleted = false AND sub_gd.is_active = true AND sd_gd.grade_dictionary_id = ${filters.gradeDictionaryId}))`
        : Prisma.empty;
    const gradeCond = filters?.gradeId !== undefined
      ? Prisma.sql`AND e.grade_id = ${filters.gradeId}`
      : Prisma.empty;
    const sectionCond = filters?.sectionId !== undefined
      ? Prisma.sql`AND e.section_id = ${filters.sectionId}`
      : Prisma.empty;
    const search = listOptions.search?.trim();
    const normPattern = search ? buildNormalizedContainsPattern(search) : null;
    const codePattern = search ? `%${escapeLikePattern(search)}%` : null;
    const searchCond =
      normPattern && codePattern
        ? Prisma.sql`AND (public.normalize_arabic_search(u.name) LIKE ${normPattern} ESCAPE '\' OR u.code::text LIKE ${codePattern} ESCAPE '\')`
        : codePattern
          ? Prisma.sql`AND u.code::text LIKE ${codePattern} ESCAPE '\'`
          : Prisma.empty;
    const loginCond =
      listOptions.loginStatus === 'LOGGED_IN'
        ? Prisma.sql`AND u.last_login_at IS NOT NULL`
        : listOptions.loginStatus === 'NEVER_LOGGED_IN'
          ? Prisma.sql`AND u.last_login_at IS NULL`
          : Prisma.empty;
    const rows = await this.prisma.$queryRaw<Array<{ total: number }>>(Prisma.sql`
      SELECT COUNT(DISTINCT u.id)::int AS total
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
        ${searchCond}
        ${loginCond}
    `);
    return rows[0]?.total ?? 0;
  }

  private async loadStudentMetricAggregates(
    ctx: ReportingRequestContext,
    groupBy: StudentMetricGroupBy,
    sourcePlanPromise?: Promise<StudentMetricSourcePlan>,
  ): Promise<StudentMetricAggregateResult> {
    const sourcePlan = await (sourcePlanPromise ??
      this.resolveStudentMetricSources(ctx));
    const snapshotCtx = this.withEffectiveSchools(
      ctx,
      sourcePlan.snapshotSchoolIds,
    );
    const liveCtx = this.withEffectiveSchools(ctx, sourcePlan.liveSchoolIds);
    const [snapshotRows, liveRows] = await Promise.all([
      sourcePlan.snapshotSchoolIds.length > 0
        ? this.queryStudentMetricsFromSnapshots(
            snapshotCtx,
            undefined,
            groupBy,
          )
        : Promise.resolve([]),
      sourcePlan.liveSchoolIds.length > 0
        ? this.queryStudentMetricsLive(liveCtx, undefined, groupBy)
        : Promise.resolve([]),
    ]);
    return {
      ...sourcePlan,
      rows: [...snapshotRows, ...liveRows],
    };
  }

  private async resolveStudentMetricSources(
    ctx: ReportingRequestContext,
  ): Promise<StudentMetricSourcePlan> {
    if (ctx.effectiveSchoolIds.length === 0 || ctx.yearIds.length === 0) {
      return {
        snapshotSchoolIds: [],
        liveSchoolIds: [],
        freshnessMode: 'LIVE',
        oldestAggregatedAt: null,
      };
    }
    const canTrySnapshot =
      ctx.period.preset === 'TERM' &&
      ctx.termIds.length > 0 &&
      !hasTeacherScopedAssignment(ctx.scope);
    if (!canTrySnapshot) {
      return {
        snapshotSchoolIds: [],
        liveSchoolIds: [...ctx.effectiveSchoolIds],
        freshnessMode: 'LIVE',
        oldestAggregatedAt: null,
      };
    }
    return this.checkSnapshotCoverageBySchool(ctx);
  }

  private withEffectiveSchools(
    ctx: ReportingRequestContext,
    schoolIds: number[],
  ): ReportingRequestContext {
    const selected = new Set(schoolIds);
    const schoolTerms = new Map(
      Array.from(ctx.schoolTerms.entries()).filter(([schoolId]) =>
        selected.has(schoolId),
      ),
    );
    const schoolYearIds = new Map(
      Array.from(ctx.schoolYearIds.entries()).filter(([schoolId]) =>
        selected.has(schoolId),
      ),
    );
    return {
      ...ctx,
      effectiveSchoolIds: schoolIds,
      schoolTerms,
      schoolYearIds,
      yearIds: Array.from(new Set(schoolYearIds.values())),
      termIds: Array.from(new Set(Array.from(schoolTerms.values(), (term) => term.termId))),
    };
  }

  private termIdsForSchools(
    ctx: ReportingRequestContext,
    schoolIds: number[],
  ): number[] {
    const selected = new Set(schoolIds);
    return Array.from(
      new Set(
        Array.from(ctx.schoolTerms.values())
          .filter((term) => selected.has(term.schoolId))
          .map((term) => term.termId),
      ),
    );
  }

  private async checkSnapshotCoverageBySchool(
    ctx: ReportingRequestContext,
  ): Promise<StudentMetricSourcePlan> {
    // GET trusts post-commit dirty writers plus the worker reconciler instead of
    // rescanning progress/result timestamps on every request. A missed write is
    // therefore repaired on the worker cadence; `MIXED` identifies requests
    // that combine ready snapshots with schools still being served live.
    const requestedTerms = Array.from(ctx.schoolTerms.values());
    const termSchoolIds = new Set(requestedTerms.map((term) => term.schoolId));
    if (requestedTerms.length === 0) {
      return {
        snapshotSchoolIds: [],
        liveSchoolIds: [...ctx.effectiveSchoolIds],
        freshnessMode: 'LIVE',
        oldestAggregatedAt: null,
      };
    }

    const schoolIds = requestedTerms.map((term) => term.schoolId);
    const yearIds = requestedTerms.map((term) => term.yearId);
    const termIds = requestedTerms.map((term) => term.termId);
    const pairRows = await runBoundedReadQuery(this.prisma, (tx) =>
      tx.$queryRaw<
        Array<{
          school_id: number;
          is_ready: boolean;
          oldest_aggregated_at: Date | null;
        }>
      >(Prisma.sql`
        WITH requested_pairs AS (
          SELECT *
          FROM UNNEST(
            ${schoolIds}::int[],
            ${yearIds}::int[],
            ${termIds}::int[]
          ) AS rp(school_id, year_id, term_id)
        ),
        live_counts AS (
          SELECT
            rp.school_id,
            rp.year_id,
            rp.term_id,
            COUNT(DISTINCT u.id)::int AS live_count
          FROM requested_pairs rp
          LEFT JOIN student_enrollments e
            ON e.year_id = rp.year_id
           AND e.status = 'ACTIVE'
           AND e.is_deleted = false
          LEFT JOIN users u
            ON u.id = e.student_id
           AND u.school_id = rp.school_id
           AND u.user_type = 'STUDENT'
           AND u.is_active = true
           AND u.is_deleted = false
          GROUP BY rp.school_id, rp.year_id, rp.term_id
        ),
        snapshot_counts AS (
          SELECT
            rp.school_id,
            rp.year_id,
            rp.term_id,
            COUNT(s.student_id)::int AS snapshot_count,
            MIN(s.aggregated_at) AS oldest_aggregated_at
          FROM requested_pairs rp
          LEFT JOIN rpt_student_term_snapshots s
            ON s.school_id = rp.school_id
           AND s.year_id = rp.year_id
           AND s.term_id = rp.term_id
          GROUP BY rp.school_id, rp.year_id, rp.term_id
        )
        SELECT
          lc.school_id,
          (
            NOT EXISTS (
              SELECT 1
              FROM rpt_dirty_school_terms d
              WHERE d.school_id = lc.school_id
                AND d.year_id = lc.year_id
                AND d.term_id = lc.term_id
            )
            AND lc.live_count = sc.snapshot_count
          ) AS is_ready,
          sc.oldest_aggregated_at
        FROM live_counts lc
        JOIN snapshot_counts sc
          ON sc.school_id = lc.school_id
         AND sc.year_id = lc.year_id
         AND sc.term_id = lc.term_id
      `),
    );

    const pairReadyBySchool = new Map<number, boolean>();
    let oldestAggregatedAt: Date | null = null;
    for (const row of pairRows) {
      pairReadyBySchool.set(
        row.school_id,
        (pairReadyBySchool.get(row.school_id) ?? true) && row.is_ready,
      );
      if (
        row.is_ready &&
        row.oldest_aggregated_at &&
        (!oldestAggregatedAt || row.oldest_aggregated_at < oldestAggregatedAt)
      ) {
        oldestAggregatedAt = row.oldest_aggregated_at;
      }
    }

    const snapshotSchoolIds = ctx.effectiveSchoolIds.filter(
      (schoolId) => pairReadyBySchool.get(schoolId) === true,
    );
    const snapshotSet = new Set(snapshotSchoolIds);
    const liveSchoolIds = ctx.effectiveSchoolIds.filter(
      (schoolId) => !snapshotSet.has(schoolId) || !termSchoolIds.has(schoolId),
    );
    const freshnessMode: ReportingFreshnessMode =
      snapshotSchoolIds.length === 0
        ? 'LIVE'
        : liveSchoolIds.length === 0
          ? 'SNAPSHOT'
          : 'MIXED';
    return {
      snapshotSchoolIds,
      liveSchoolIds,
      freshnessMode,
      oldestAggregatedAt,
    };
  }

  private queryStudentMetricsFromSnapshots(
    ctx: ReportingRequestContext,
    filters?: {
      gradeDictionaryId?: number;
      gradeId?: number;
      sectionId?: number;
      subjectId?: number;
    },
  ): Promise<StudentMetricRow[]>;
  private queryStudentMetricsFromSnapshots(
    ctx: ReportingRequestContext,
    filters: undefined,
    groupBy: StudentMetricGroupBy,
  ): Promise<StudentMetricAggregateRow[]>;
  private queryStudentMetricsFromSnapshots(
    ctx: ReportingRequestContext,
    filters: {
      gradeDictionaryId?: number;
      gradeId?: number;
      sectionId?: number;
      subjectId?: number;
    } | undefined,
    groupBy: undefined,
    listOptions: StudentMetricListOptions,
  ): Promise<StudentMetricListCandidate[]>;
  private async queryStudentMetricsFromSnapshots(
    ctx: ReportingRequestContext,
    filters?: {
      gradeDictionaryId?: number;
      gradeId?: number;
      sectionId?: number;
      subjectId?: number;
    },
    groupBy?: StudentMetricGroupBy,
    listOptions?: StudentMetricListOptions,
  ): Promise<
    StudentMetricRow[] | StudentMetricAggregateRow[] | StudentMetricListCandidate[]
  > {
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
      if (listOptions) {
        const listRows = await this.prisma.$queryRaw<StudentMetricListRawRow[]>(
          Prisma.sql`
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
              base.understanding_percent::text AS understanding_percent,
              u.name AS student_name,
              u.code AS student_code,
              u.last_login_at
            FROM rpt_student_term_snapshots base
            JOIN users u
              ON u.id = base.student_id
             AND u.school_id = base.school_id
             AND u.user_type = 'STUDENT'
             AND u.is_active = true
             AND u.is_deleted = false
            ${gradeDictJoin}
            WHERE base.school_id = ANY(${ctx.effectiveSchoolIds}::int[])
              AND base.term_id = ANY(${ctx.termIds}::int[])
              ${gradeDictCond}
              ${gradeCond}
              ${sectionCond}
              ${buildStudentMetricListFilterSql(listOptions)}
            ${buildStudentMetricListOrderSql(listOptions)}
            LIMIT ${listOptions.take}
          `,
        );
        return listRows.map((row) => ({
          ...row,
          completion_percent:
            row.completion_percent === null
              ? null
              : Number(row.completion_percent),
          understanding_percent:
            row.understanding_percent === null
              ? null
              : Number(row.understanding_percent),
        }));
      }
      if (groupBy) {
        const groupSectionSelect =
          groupBy === 'SECTION'
            ? Prisma.sql`base.section_id`
            : Prisma.sql`NULL::int`;
        const groupSectionBy =
          groupBy === 'SECTION' ? Prisma.sql`, base.section_id` : Prisma.empty;
        const aggregateRows = await this.prisma.$queryRaw<
          Array<{
            school_id: number;
            section_id: number | null;
            student_accounts_created_count: number;
            students_logged_in_count: number;
            students_with_due_count: number;
            completed_due_count_sum: number;
            completion_percent_sum: string;
            students_with_results_count: number;
            understanding_percent_sum: string;
          }>
        >(Prisma.sql`
          SELECT
            base.school_id,
            ${groupSectionSelect} AS section_id,
            COUNT(*)::int AS student_accounts_created_count,
            COUNT(*) FILTER (WHERE base.has_logged_in)::int AS students_logged_in_count,
            COUNT(*) FILTER (WHERE base.completion_percent IS NOT NULL)::int AS students_with_due_count,
            SUM(base.completed_due_count)::int AS completed_due_count_sum,
            COALESCE(SUM(base.completion_percent), 0)::text AS completion_percent_sum,
            COUNT(*) FILTER (WHERE base.understanding_percent IS NOT NULL)::int AS students_with_results_count,
            COALESCE(SUM(base.understanding_percent), 0)::text AS understanding_percent_sum
          FROM rpt_student_term_snapshots base
          ${gradeDictJoin}
          WHERE base.school_id = ANY(${ctx.effectiveSchoolIds}::int[])
            AND base.term_id = ANY(${ctx.termIds}::int[])
            ${gradeDictCond}
            ${gradeCond}
            ${sectionCond}
          GROUP BY base.school_id ${groupSectionBy}
        `);
        return aggregateRows.map((row) => ({
          ...row,
          completion_percent_sum: Number(row.completion_percent_sum),
          understanding_percent_sum: Number(row.understanding_percent_sum),
        }));
      }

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

    if (groupBy || listOptions) {
      const groupSectionSelect =
        groupBy === 'SECTION'
          ? Prisma.sql`student_metrics.section_id`
          : Prisma.sql`NULL::int`;
      const groupSectionBy =
        groupBy === 'SECTION'
          ? Prisma.sql`, student_metrics.section_id`
          : Prisma.empty;
      const aggregateRows = listOptions
        ? await runBoundedReadQuery(this.prisma, (tx) =>
            tx.$queryRaw<StudentMetricListRawRow[]>(Prisma.sql`
            WITH filtered_students AS MATERIALIZED (
              SELECT
                base.school_id,
                base.year_id,
                base.term_id,
                base.grade_id,
                base.section_id,
                base.student_id,
                base.has_logged_in,
                u.name AS student_name,
                u.code AS student_code,
                u.last_login_at
              FROM rpt_student_term_snapshots base
              JOIN users u
                ON u.id = base.student_id
               AND u.school_id = base.school_id
               AND u.user_type = 'STUDENT'
               AND u.is_active = true
               AND u.is_deleted = false
              ${gradeDictJoin}
              WHERE base.school_id = ANY(${ctx.effectiveSchoolIds}::int[])
                AND base.term_id = ANY(${ctx.termIds}::int[])
                ${gradeDictCond}
                ${gradeCond}
                ${sectionCond}
                ${buildStudentMetricListFilterSql(listOptions)}
            ),
            subj_agg AS (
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
              JOIN filtered_students fs
                ON fs.school_id = ssnap.school_id
               AND fs.year_id = ssnap.year_id
               AND fs.term_id = ssnap.term_id
               AND fs.student_id = ssnap.student_id
              WHERE ssnap.school_id = ANY(${ctx.effectiveSchoolIds}::int[])
                AND ssnap.term_id = ANY(${ctx.termIds}::int[])
                AND ${correlatedSnapSql}
                ${dictCond}
                ${subjectIdCond}
              GROUP BY ssnap.school_id, ssnap.year_id, ssnap.term_id, ssnap.student_id
            ),
            student_metrics AS (
              SELECT
                fs.school_id,
                fs.grade_id,
                fs.section_id,
                fs.student_id,
                fs.has_logged_in,
                fs.student_name,
                fs.student_code,
                fs.last_login_at,
                COALESCE(sa.due_lessons_count, 0)::int AS due_lessons_count,
                COALESCE(sa.completed_due_count, 0)::int AS completed_due_count,
                CASE
                  WHEN COALESCE(sa.due_lessons_count, 0) = 0 THEN NULL
                  ELSE ROUND((sa.completed_due_count::numeric / sa.due_lessons_count::numeric) * 100.0, 3)
                END AS completion_percent,
                COALESCE(sa.evaluated_lessons_count, 0)::int AS evaluated_lessons_count,
                CASE
                  WHEN COALESCE(sa.evaluated_lessons_count, 0) = 0 OR COALESCE(sa.total_points_sum, 0) <= 0 THEN NULL
                  ELSE ROUND((sa.earned_points_sum::numeric / sa.total_points_sum::numeric) * 100.0, 3)
                END AS understanding_percent
              FROM filtered_students fs
              LEFT JOIN subj_agg sa
                ON sa.school_id = fs.school_id
               AND sa.year_id = fs.year_id
               AND sa.term_id = fs.term_id
               AND sa.student_id = fs.student_id
            )
            SELECT
              student_metrics.school_id,
              student_metrics.grade_id,
              student_metrics.section_id,
              student_metrics.student_id,
              student_metrics.has_logged_in,
              student_metrics.due_lessons_count,
              student_metrics.completed_due_count,
              student_metrics.completion_percent::text AS completion_percent,
              student_metrics.evaluated_lessons_count,
              student_metrics.understanding_percent::text AS understanding_percent,
              student_metrics.student_name,
              student_metrics.student_code,
              student_metrics.last_login_at
            FROM student_metrics
            ${buildStudentMetricListOrderSql(listOptions, {
              name: 'student_metrics.student_name',
              code: 'student_metrics.student_code',
              loginAt: 'student_metrics.last_login_at',
              id: 'student_metrics.student_id',
            })}
            LIMIT ${listOptions.take}
          `),
          )
        : await runBoundedReadQuery(this.prisma, (tx) =>
            tx.$queryRaw<StudentMetricAggregateRawRow[]>(Prisma.sql`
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
            ),
            student_metrics AS (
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
                  ELSE ROUND((sa.completed_due_count::numeric / sa.due_lessons_count::numeric) * 100.0, 3)
                END AS completion_percent,
                COALESCE(sa.evaluated_lessons_count, 0)::int AS evaluated_lessons_count,
                CASE
                  WHEN COALESCE(sa.evaluated_lessons_count, 0) = 0 OR COALESCE(sa.total_points_sum, 0) <= 0 THEN NULL
                  ELSE ROUND((sa.earned_points_sum::numeric / sa.total_points_sum::numeric) * 100.0, 3)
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
            )
            SELECT
              student_metrics.school_id,
              ${groupSectionSelect} AS section_id,
              COUNT(*)::int AS student_accounts_created_count,
              COUNT(*) FILTER (WHERE student_metrics.has_logged_in)::int AS students_logged_in_count,
              COUNT(*) FILTER (WHERE student_metrics.completion_percent IS NOT NULL)::int AS students_with_due_count,
              SUM(student_metrics.completed_due_count)::int AS completed_due_count_sum,
              COALESCE(SUM(student_metrics.completion_percent), 0)::text AS completion_percent_sum,
              COUNT(*) FILTER (WHERE student_metrics.understanding_percent IS NOT NULL)::int AS students_with_results_count,
              COALESCE(SUM(student_metrics.understanding_percent), 0)::text AS understanding_percent_sum
            FROM student_metrics
            GROUP BY student_metrics.school_id ${groupSectionBy}
          `),
          );
      if (listOptions) {
        return (aggregateRows as StudentMetricListRawRow[]).map((row) => ({
          ...row,
          completion_percent:
            row.completion_percent === null
              ? null
              : Number(row.completion_percent),
          understanding_percent:
            row.understanding_percent === null
              ? null
              : Number(row.understanding_percent),
        }));
      }
      return (aggregateRows as StudentMetricAggregateRawRow[]).map((row) => ({
        ...row,
        completion_percent_sum: Number(row.completion_percent_sum),
        understanding_percent_sum: Number(row.understanding_percent_sum),
      })) as StudentMetricAggregateRow[];
    }

    const rows = await runBoundedReadQuery(this.prisma, (tx) =>
      tx.$queryRaw<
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
    `),
    );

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

  private queryStudentMetricsLive(
    ctx: ReportingRequestContext,
    filters?: {
      gradeDictionaryId?: number;
      gradeId?: number;
      sectionId?: number;
      subjectId?: number;
    },
  ): Promise<StudentMetricRow[]>;
  private queryStudentMetricsLive(
    ctx: ReportingRequestContext,
    filters: undefined,
    groupBy: StudentMetricGroupBy,
  ): Promise<StudentMetricAggregateRow[]>;
  private queryStudentMetricsLive(
    ctx: ReportingRequestContext,
    filters: {
      gradeDictionaryId?: number;
      gradeId?: number;
      sectionId?: number;
      subjectId?: number;
    } | undefined,
    groupBy: undefined,
    listOptions: StudentMetricListOptions,
  ): Promise<StudentMetricListCandidate[]>;
  private async queryStudentMetricsLive(
    ctx: ReportingRequestContext,
    filters?: {
      gradeDictionaryId?: number;
      gradeId?: number;
      sectionId?: number;
      subjectId?: number;
    },
    groupBy?: StudentMetricGroupBy,
    listOptions?: StudentMetricListOptions,
  ): Promise<
    StudentMetricRow[] | StudentMetricAggregateRow[] | StudentMetricListCandidate[]
  > {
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
    const groupSectionSelect =
      groupBy === 'SECTION'
        ? Prisma.sql`student_metrics.section_id`
        : Prisma.sql`NULL::int`;
    const groupSectionBy =
      groupBy === 'SECTION'
        ? Prisma.sql`, student_metrics.section_id`
        : Prisma.empty;
    const outputSql = listOptions
      ? Prisma.sql`
          SELECT
            student_metrics.school_id,
            student_metrics.grade_id,
            student_metrics.section_id,
            student_metrics.student_id,
            student_metrics.has_logged_in,
            student_metrics.due_lessons_count,
            student_metrics.completed_due_count,
            student_metrics.completion_percent::text AS completion_percent,
            student_metrics.evaluated_lessons_count,
            student_metrics.understanding_percent::text AS understanding_percent,
            student_metrics.student_name,
            student_metrics.student_code,
            student_metrics.last_login_at
          FROM student_metrics
          ${buildStudentMetricListOrderSql(listOptions, {
            name: 'student_metrics.student_name',
            code: 'student_metrics.student_code',
            loginAt: 'student_metrics.last_login_at',
            id: 'student_metrics.student_id',
          })}
          LIMIT ${listOptions.take}
        `
      : groupBy
      ? Prisma.sql`
          SELECT
            student_metrics.school_id,
            ${groupSectionSelect} AS section_id,
            COUNT(*)::int AS student_accounts_created_count,
            COUNT(*) FILTER (WHERE student_metrics.has_logged_in)::int AS students_logged_in_count,
            COUNT(*) FILTER (WHERE student_metrics.completion_percent IS NOT NULL)::int AS students_with_due_count,
            SUM(student_metrics.completed_due_count)::int AS completed_due_count_sum,
            COALESCE(SUM(student_metrics.completion_percent), 0)::text AS completion_percent_sum,
            COUNT(*) FILTER (WHERE student_metrics.understanding_percent IS NOT NULL)::int AS students_with_results_count,
            COALESCE(SUM(student_metrics.understanding_percent), 0)::text AS understanding_percent_sum
          FROM student_metrics
          GROUP BY student_metrics.school_id ${groupSectionBy}
        `
      : Prisma.sql`
          SELECT
            student_metrics.school_id,
            student_metrics.grade_id,
            student_metrics.section_id,
            student_metrics.student_id,
            student_metrics.has_logged_in,
            student_metrics.due_lessons_count,
            student_metrics.completed_due_count,
            student_metrics.completion_percent::text AS completion_percent,
            student_metrics.evaluated_lessons_count,
            student_metrics.understanding_percent::text AS understanding_percent
          FROM student_metrics
        `;

    const rows = await runBoundedReadQuery(this.prisma, (tx) =>
      tx.$queryRaw<
        Array<
          | StudentMetricLiveRawRow
          | StudentMetricAggregateRawRow
          | StudentMetricListRawRow
        >
      >(Prisma.sql`
      WITH active_students AS MATERIALIZED (
        SELECT
          u.school_id,
          e.year_id,
          e.grade_id,
          e.section_id,
          e.student_id,
          (u.last_login_at IS NOT NULL) AS has_logged_in,
          u.name AS student_name,
          u.code AS student_code,
          u.last_login_at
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
          ${listOptions ? buildStudentMetricListFilterSql(listOptions) : Prisma.empty}
      ),
      section_lessons AS MATERIALIZED (
        SELECT DISTINCT
          l.school_id,
          l.year_id,
          lt.section_id,
          lt.lesson_id,
          lt.published_at
        FROM lesson_targets lt
        JOIN lessons l ON l.id = lt.lesson_id
        JOIN lesson_templates tpl ON tpl.id = l.template_id
        JOIN subjects sub ON sub.id = l.subject_id
        WHERE l.school_id = ANY(${ctx.effectiveSchoolIds}::int[])
          AND l.year_id = ANY(${ctx.yearIds}::int[])
          AND l.term_id = ANY(${ctx.termIds}::int[])
          AND lt.published_at IS NOT NULL
          AND lt.published_at < ${ctx.period.cutoffAt}
          AND l.is_deleted = false
          AND l.is_active = true
          AND tpl.is_deleted = false
          AND ${correlatedLessonSql}
          ${dictFilterSub}
          ${subjectIdCond}
      ),
      due_by_section AS (
        SELECT
          school_id,
          year_id,
          section_id,
          COUNT(*)::int AS due_lessons_count
        FROM section_lessons
        GROUP BY school_id, year_id, section_id
      ),
      student_progress AS MATERIALIZED (
        SELECT
          as_stu.school_id,
          as_stu.year_id,
          as_stu.section_id,
          p.student_id,
          p.lesson_id,
          p.effective_completed_at
        FROM active_students as_stu
        JOIN student_lesson_progress p
          ON p.student_id = as_stu.student_id
         AND p.is_deleted = false
         AND p.status = 'COMPLETED'
         AND p.effective_completed_at < ${ctx.period.cutoffAt}
      ),
      completed_by_student AS (
        SELECT
          sp.student_id,
          COUNT(DISTINCT sl.lesson_id)::int AS completed_due_count
        FROM student_progress sp
        JOIN section_lessons sl
          ON sl.school_id = sp.school_id
         AND sl.year_id = sp.year_id
         AND sl.section_id = sp.section_id
         AND sl.lesson_id = sp.lesson_id
         AND sp.effective_completed_at >= sl.published_at
        GROUP BY sp.student_id
      ),
      student_results AS MATERIALIZED (
        SELECT
          as_stu.school_id,
          as_stu.year_id,
          as_stu.section_id,
          r.student_id,
          r.lesson_id,
          r.earned_points,
          r.total_points,
          r.effective_event_at,
          r.accepted_at,
          r.version,
          r.id
        FROM active_students as_stu
        JOIN student_lesson_results r
          ON r.student_id = as_stu.student_id
         AND r.is_deleted = false
         AND r.total_points > 0
         AND r.effective_event_at < ${ctx.period.cutoffAt}
         ${periodStartResCond}
      ),
      latest_attempts AS (
        SELECT DISTINCT ON (sr.student_id, sr.lesson_id)
          sr.student_id,
          sr.lesson_id,
          sr.earned_points,
          sr.total_points
        FROM student_results sr
        JOIN section_lessons sl
          ON sl.school_id = sr.school_id
         AND sl.year_id = sr.year_id
         AND sl.section_id = sr.section_id
         AND sl.lesson_id = sr.lesson_id
         AND sr.effective_event_at >= sl.published_at
        ORDER BY
          sr.student_id,
          sr.lesson_id,
          sr.effective_event_at DESC,
          sr.accepted_at DESC,
          sr.version DESC,
          sr.id DESC
      ),
      und_per_student AS (
        SELECT
          student_id,
          COUNT(*)::int AS evaluated_lessons_count,
          COALESCE(SUM(earned_points), 0)::double precision AS earned_points_sum,
          COALESCE(SUM(total_points), 0)::double precision AS total_points_sum
        FROM latest_attempts
        GROUP BY student_id
      ),
      combined_student_metrics AS (
        SELECT
          as_stu.school_id,
          as_stu.grade_id,
          as_stu.section_id,
          as_stu.student_id,
          as_stu.has_logged_in,
          as_stu.student_name,
          as_stu.student_code,
          as_stu.last_login_at,
          COALESCE(due.due_lessons_count, 0)::int AS due_lessons_count,
          0::int AS completed_due_count,
          0::int AS evaluated_lessons_count,
          0::double precision AS earned_points_sum,
          0::double precision AS total_points_sum,
          1::int AS is_active_student
        FROM active_students as_stu
        LEFT JOIN due_by_section due
          ON due.school_id = as_stu.school_id
         AND due.year_id = as_stu.year_id
         AND due.section_id = as_stu.section_id
        UNION ALL
        SELECT
          NULL::int,
          NULL::int,
          NULL::int,
          completed.student_id,
          NULL::boolean,
          NULL::text,
          NULL::int,
          NULL::timestamp,
          0::int,
          completed.completed_due_count,
          0::int,
          0::double precision,
          0::double precision,
          0::int
        FROM completed_by_student completed
        UNION ALL
        SELECT
          NULL::int,
          NULL::int,
          NULL::int,
          u.student_id,
          NULL::boolean,
          NULL::text,
          NULL::int,
          NULL::timestamp,
          0::int,
          0::int,
          u.evaluated_lessons_count,
          u.earned_points_sum,
          u.total_points_sum,
          0::int
        FROM und_per_student u
      ),
      student_metrics AS (
        SELECT
          MAX(school_id)::int AS school_id,
          MAX(grade_id)::int AS grade_id,
          MAX(section_id)::int AS section_id,
          student_id,
          BOOL_OR(COALESCE(has_logged_in, false)) AS has_logged_in,
          MAX(student_name) AS student_name,
          MAX(student_code)::int AS student_code,
          MAX(last_login_at) AS last_login_at,
          SUM(due_lessons_count)::int AS due_lessons_count,
          SUM(completed_due_count)::int AS completed_due_count,
          CASE
            WHEN SUM(due_lessons_count) = 0 THEN NULL
            ELSE ROUND((SUM(completed_due_count)::numeric / SUM(due_lessons_count)::numeric) * 100.0, 3)
          END AS completion_percent,
          SUM(evaluated_lessons_count)::int AS evaluated_lessons_count,
          CASE
            WHEN SUM(evaluated_lessons_count) = 0 OR SUM(total_points_sum) <= 0 THEN NULL
            ELSE ROUND((SUM(earned_points_sum)::numeric / SUM(total_points_sum)::numeric) * 100.0, 3)
          END AS understanding_percent
        FROM combined_student_metrics
        GROUP BY student_id
        HAVING MAX(is_active_student) = 1
      )
      ${outputSql}
      `),
    );

    if (listOptions) {
      return (rows as StudentMetricListRawRow[]).map((row) => ({
        ...row,
        completion_percent:
          row.completion_percent === null
            ? null
            : Number(row.completion_percent),
        understanding_percent:
          row.understanding_percent === null
            ? null
            : Number(row.understanding_percent),
      }));
    }
    if (groupBy) {
      return (rows as StudentMetricAggregateRawRow[]).map((r) => ({
        ...r,
        completion_percent_sum: Number(r.completion_percent_sum),
        understanding_percent_sum: Number(r.understanding_percent_sum),
      }));
    }
    return rows.map((r) => ({
      school_id: (r as StudentMetricLiveRawRow).school_id,
      grade_id: (r as StudentMetricLiveRawRow).grade_id,
      section_id: (r as StudentMetricLiveRawRow).section_id,
      student_id: (r as StudentMetricLiveRawRow).student_id,
      has_logged_in: (r as StudentMetricLiveRawRow).has_logged_in,
      due_lessons_count: (r as StudentMetricLiveRawRow).due_lessons_count,
      completed_due_count: (r as StudentMetricLiveRawRow).completed_due_count,
      completion_percent:
        (r as StudentMetricLiveRawRow).completion_percent === null
          ? null
          : Number((r as StudentMetricLiveRawRow).completion_percent),
      evaluated_lessons_count: (r as StudentMetricLiveRawRow).evaluated_lessons_count,
      understanding_percent:
        (r as StudentMetricLiveRawRow).understanding_percent === null
          ? null
          : Number((r as StudentMetricLiveRawRow).understanding_percent),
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

  private async loadLessonActivityBySchool(
    ctx: ReportingRequestContext,
    studentMetricsPromise?: Promise<StudentMetricSourcePlan>,
  ) {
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

    const sourcePlanPromise = studentMetricsPromise ??
      Promise.resolve<StudentMetricSourcePlan>({
        snapshotSchoolIds: [],
        liveSchoolIds: [...ctx.effectiveSchoolIds],
        freshnessMode: 'LIVE',
        oldestAggregatedAt: null,
      });
    const pubPromise = this.prisma.$queryRaw<
      Array<{
        school_id: number;
        published_in_period: number;
        total_term_published: number;
        first_published_at: Date | null;
      }>
    >(Prisma.sql`
      SELECT
        l.school_id,
        COUNT(*) FILTER (WHERE lt.published_at < ${ctx.period.cutoffAt} ${ctx.period.startAt ? Prisma.sql`AND lt.published_at >= ${ctx.period.startAt}` : Prisma.empty})::int AS published_in_period,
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
        AND ${buildCorrelatedLessonSql(ctx.scope, 'l', 'sub', ctx.effectiveSchoolIds)}
        ${ctx.subjectDictionaryId ? Prisma.sql`AND sub.dictionary_id = ${ctx.subjectDictionaryId}` : Prisma.empty}
      GROUP BY l.school_id
    `);
    const sourcePlan = await sourcePlanPromise;
    const snapshotSchoolIds =
      ctx.period.preset === 'TERM' ? sourcePlan.snapshotSchoolIds : [];
    const liveSchoolIds =
      ctx.period.preset === 'TERM'
        ? sourcePlan.liveSchoolIds
        : [...ctx.effectiveSchoolIds];
    const snapshotTermIds = this.termIdsForSchools(ctx, snapshotSchoolIds);
    const liveTermIds = this.termIdsForSchools(ctx, liveSchoolIds);
    const dictFilterSub = ctx.subjectDictionaryId
      ? Prisma.sql`AND sub.dictionary_id = ${ctx.subjectDictionaryId}`
      : Prisma.empty;
    const periodStartComp = ctx.period.startAt
      ? Prisma.sql`AND p.effective_completed_at >= ${ctx.period.startAt}`
      : Prisma.empty;

    const needsSubjectLevel =
      ctx.subjectDictionaryId !== null ||
      (ctx.scope.role === 'SUPERVISOR' &&
        ctx.scope.supervisorAssignments.some(
          (a) => a.subjectScopeMode === 'SELECTED_SUBJECTS',
        ));
    const snapshotCorrelatedSql =
      snapshotSchoolIds.length > 0 && needsSubjectLevel
        ? buildCorrelatedSnapshotSubjectSql(
            ctx.scope,
            'ssnap',
            snapshotSchoolIds,
          )
        : Prisma.empty;
    const snapshotCompPromise =
      snapshotSchoolIds.length > 0
        ? needsSubjectLevel
          ? this.prisma.$queryRaw<
              Array<{ school_id: number; completed_in_period: number }>
            >(Prisma.sql`
              SELECT
                ssnap.school_id,
                SUM(ssnap.completed_due_count)::int AS completed_in_period
              FROM rpt_student_subject_term_snapshots ssnap
              WHERE ssnap.school_id = ANY(${snapshotSchoolIds}::int[])
                AND ssnap.term_id = ANY(${snapshotTermIds}::int[])
                AND ${snapshotCorrelatedSql}
                ${ctx.subjectDictionaryId ? Prisma.sql`AND ssnap.subject_dictionary_id = ${ctx.subjectDictionaryId}` : Prisma.empty}
              GROUP BY ssnap.school_id
            `)
          : this.prisma.$queryRaw<
              Array<{ school_id: number; completed_in_period: number }>
            >(Prisma.sql`
              SELECT
                base.school_id,
                COALESCE(SUM(base.completed_due_count), 0)::int AS completed_in_period
              FROM rpt_student_term_snapshots base
              WHERE base.school_id = ANY(${snapshotSchoolIds}::int[])
                AND base.term_id = ANY(${snapshotTermIds}::int[])
              GROUP BY base.school_id
            `)
        : Promise.resolve([]);
    const liveYearIds = Array.from(
      new Set(
        liveSchoolIds
          .map((id) => ctx.schoolYearIds.get(id))
          .filter((id): id is number => id !== undefined),
      ),
    );
    const liveCorrelatedSql =
      liveSchoolIds.length > 0
        ? buildCorrelatedLessonSql(ctx.scope, 'l', 'sub', liveSchoolIds)
        : Prisma.empty;
    const liveCompPromise =
      liveSchoolIds.length > 0 && liveYearIds.length > 0
        ? runBoundedReadQuery(this.prisma, (tx) =>
            tx.$queryRaw<
              Array<{ school_id: number; completed_in_period: number }>
            >(Prisma.sql`
              WITH section_lessons AS MATERIALIZED (
                SELECT DISTINCT
                  l.school_id,
                  l.year_id,
                  lt.section_id,
                  lt.lesson_id,
                  lt.published_at
                FROM lesson_targets lt
                JOIN lessons l ON l.id = lt.lesson_id
                JOIN lesson_templates tpl ON tpl.id = l.template_id
                JOIN subjects sub ON sub.id = l.subject_id
                WHERE l.school_id = ANY(${liveSchoolIds}::int[])
                  AND l.term_id = ANY(${liveTermIds}::int[])
                  AND l.is_deleted = false
                  AND l.is_active = true
                  AND tpl.is_deleted = false
                  AND lt.published_at IS NOT NULL
                  AND lt.published_at < ${ctx.period.cutoffAt}
                  AND ${liveCorrelatedSql}
                  ${dictFilterSub}
              ),
              active_students AS MATERIALIZED (
                SELECT
                  u.school_id,
                  e.year_id,
                  e.section_id,
                  e.student_id
                FROM student_enrollments e
                JOIN users u ON u.id = e.student_id
                WHERE u.school_id = ANY(${liveSchoolIds}::int[])
                  AND u.user_type = 'STUDENT'
                  AND u.is_active = true
                  AND u.is_deleted = false
                  AND e.year_id = ANY(${liveYearIds}::int[])
                  AND e.status = 'ACTIVE'
                  AND e.is_deleted = false
              ),
              student_progress AS MATERIALIZED (
                SELECT
                  s.school_id,
                  s.year_id,
                  s.section_id,
                  p.lesson_id,
                  p.effective_completed_at
                FROM active_students s
                JOIN student_lesson_progress p
                  ON p.student_id = s.student_id
                 AND p.is_deleted = false
                 AND p.status = 'COMPLETED'
                 AND p.effective_completed_at < ${ctx.period.cutoffAt}
                 ${periodStartComp}
              )
              SELECT
                sp.school_id,
                COUNT(*)::int AS completed_in_period
              FROM student_progress sp
              JOIN section_lessons sl
                ON sl.lesson_id = sp.lesson_id
               AND sl.section_id = sp.section_id
               AND sl.year_id = sp.year_id
               AND sl.school_id = sp.school_id
               AND sp.effective_completed_at >= sl.published_at
              GROUP BY sp.school_id
            `),
          )
        : Promise.resolve([]);
    const [pubRows, snapshotCompRows, liveCompRows] = await Promise.all([
      pubPromise,
      snapshotCompPromise,
      liveCompPromise,
    ]);
    const compRows = [...snapshotCompRows, ...liveCompRows];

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
    sourcePlanPromise?: Promise<StudentMetricSourcePlan>,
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
    const sourcePlan = await (sourcePlanPromise ??
      this.resolveStudentMetricSources(ctx));
    const useSnapshotCompletions =
      ctx.period.preset === 'TERM' &&
      sourcePlan.snapshotSchoolIds.includes(schoolId);
    const needsSubjectLevel =
      ctx.subjectDictionaryId !== null ||
      (ctx.scope.role === 'SUPERVISOR' &&
        ctx.scope.supervisorAssignments.some(
          (a) => a.subjectScopeMode === 'SELECTED_SUBJECTS',
        ));
    const snapshotCorrelatedSql =
      useSnapshotCompletions && needsSubjectLevel
        ? buildCorrelatedSnapshotSubjectSql(ctx.scope, 'ssnap', [schoolId])
        : Prisma.empty;
    const completionPromise = useSnapshotCompletions
      ? needsSubjectLevel
        ? this.prisma.$queryRaw<
            Array<{ section_id: number; completed_in_period: number }>
          >(Prisma.sql`
            SELECT
              ssnap.section_id,
              SUM(ssnap.completed_due_count)::int AS completed_in_period
            FROM rpt_student_subject_term_snapshots ssnap
            WHERE ssnap.school_id = ${schoolId}
              AND ssnap.term_id = ${schoolTerm.termId}
              AND ${snapshotCorrelatedSql}
              ${ctx.subjectDictionaryId ? Prisma.sql`AND ssnap.subject_dictionary_id = ${ctx.subjectDictionaryId}` : Prisma.empty}
            GROUP BY ssnap.section_id
          `)
        : this.prisma.$queryRaw<
            Array<{ section_id: number; completed_in_period: number }>
          >(Prisma.sql`
            SELECT
              base.section_id,
              COALESCE(SUM(base.completed_due_count), 0)::int AS completed_in_period
            FROM rpt_student_term_snapshots base
            WHERE base.school_id = ${schoolId}
              AND base.term_id = ${schoolTerm.termId}
            GROUP BY base.section_id
          `)
      : this.prisma.$queryRaw<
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
        `);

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
      completionPromise,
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

  private async loadActivityTrend(
    ctx: ReportingRequestContext,
    sourcePlanPromise?: Promise<StudentMetricSourcePlan>,
  ): Promise<ActivityTrendRow[]> {
    if (ctx.effectiveSchoolIds.length === 0 || ctx.termIds.length === 0) {
      return [];
    }
    const rawTtl = process.env.SUPERVISION_ACTIVITY_TREND_CACHE_TTL_MS;
    const parsedTtl = rawTtl !== undefined && rawTtl.trim() !== '' ? Number(rawTtl) : NaN;
    const ttlMs = Number.isFinite(parsedTtl)
      ? Math.max(0, Math.trunc(parsedTtl))
      : process.env.NODE_ENV === 'test'
        ? 0
        : 5_000;
    if (ttlMs <= 0) {
      return this.loadActivityTrendUncached(ctx);
    }

    const sourcePlan = await (sourcePlanPromise ??
      this.resolveStudentMetricSources(ctx));
    const supKey =
      ctx.scope.role === 'SUPERVISOR'
        ? ctx.scope.supervisorAssignments
            .map(
              (a) =>
                `${[...a.resolvedSchoolIds].sort((x, y) => x - y).join('.')}:${a.subjectScopeMode}:${[...a.subjectDictionaryIds].sort((x, y) => x - y).join('.')}:${a.teacherScopeMode}:${[...a.teacherUserIds].sort((x, y) => x - y).join('.')}`,
            )
            .sort()
            .join('|')
        : '';
    const key = [
      ctx.scope.role,
      [...ctx.effectiveSchoolIds].sort((a, b) => a - b).join(','),
      [...ctx.termIds].sort((a, b) => a - b).join(','),
      ctx.period.preset,
      ctx.period.startAt?.getTime() ?? '',
      Math.floor(ctx.period.cutoffAt.getTime() / 5000),
      ctx.subjectDictionaryId ?? '',
      sourcePlan.freshnessMode,
      sourcePlan.oldestAggregatedAt?.getTime() ?? '',
      supKey,
    ].join(';');
    const cached = this.activityTrendCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.rows;
    const pending = this.activityTrendInFlight.get(key);
    if (pending) return pending;

    const promise = this.loadActivityTrendUncached(ctx)
      .then((rows) => {
        while (this.activityTrendCache.size >= 100) {
          const oldestKey = this.activityTrendCache.keys().next().value;
          if (oldestKey === undefined) break;
          this.activityTrendCache.delete(oldestKey);
        }
        this.activityTrendCache.set(key, {
          rows,
          expiresAt: Date.now() + ttlMs,
        });
        return rows;
      })
      .finally(() => {
        this.activityTrendInFlight.delete(key);
      });
    this.activityTrendInFlight.set(key, promise);
    return promise;
  }

  private async loadActivityTrendUncached(
    ctx: ReportingRequestContext,
  ): Promise<ActivityTrendRow[]> {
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
    const periodStartComp = ctx.period.startAt
      ? Prisma.sql`AND p.effective_completed_at >= ${ctx.period.startAt}`
      : Prisma.empty;

    const rows = await runBoundedReadQuery(this.prisma, (tx) =>
      tx.$queryRaw<
      Array<{
        bucket_date: string;
        published_lessons_count: number;
        completed_lessons_count: number;
      }>
    >(Prisma.sql`
      WITH section_lessons AS MATERIALIZED (
        SELECT DISTINCT
          l.school_id,
          l.year_id,
          lt.section_id,
          lt.lesson_id,
          lt.published_at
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
          AND ${correlatedLessonSql}
          ${dictFilterSub}
      ),
      active_students AS MATERIALIZED (
        SELECT
          u.school_id,
          e.year_id,
          e.section_id,
          e.student_id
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
      student_progress AS MATERIALIZED (
        SELECT
          s.school_id,
          s.year_id,
          s.section_id,
          p.lesson_id,
          p.effective_completed_at
        FROM active_students s
        JOIN student_lesson_progress p
          ON p.student_id = s.student_id
         AND p.is_deleted = false
         AND p.status = 'COMPLETED'
         AND p.effective_completed_at < ${ctx.period.cutoffAt}
         ${periodStartComp}
      ),
      pub_days AS (
        SELECT
          TO_CHAR(((sl.published_at AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Aden')::date, 'YYYY-MM-DD') AS bucket_date,
          COUNT(*)::int AS published_lessons_count
        FROM section_lessons sl
        WHERE TRUE
          ${ctx.period.startAt ? Prisma.sql`AND sl.published_at >= ${ctx.period.startAt}` : Prisma.empty}
        GROUP BY 1
      ),
      comp_days AS (
        SELECT
          TO_CHAR((sp.effective_completed_at AT TIME ZONE 'Asia/Aden')::date, 'YYYY-MM-DD') AS bucket_date,
          COUNT(*)::int AS completed_lessons_count
        FROM student_progress sp
        JOIN section_lessons sl
          ON sl.lesson_id = sp.lesson_id
         AND sl.section_id = sp.section_id
         AND sl.year_id = sp.year_id
         AND sl.school_id = sp.school_id
         AND sp.effective_completed_at >= (sl.published_at AT TIME ZONE 'UTC')
        GROUP BY 1
      )
      SELECT
        COALESCE(pd.bucket_date, cd.bucket_date) AS bucket_date,
        COALESCE(pd.published_lessons_count, 0)::int AS published_lessons_count,
        COALESCE(cd.completed_lessons_count, 0)::int AS completed_lessons_count
      FROM pub_days pd
      FULL OUTER JOIN comp_days cd ON cd.bucket_date = pd.bucket_date
      ORDER BY 1 ASC
    `),
    );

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

  private summarizeStudentAggregateRows(rows: StudentMetricAggregateRow[]) {
    let created = 0;
    let loggedIn = 0;
    let studentsWithDue = 0;
    let compSum = 0;
    let studentsWithResults = 0;
    let undSum = 0;
    for (const row of rows) {
      created += row.student_accounts_created_count;
      loggedIn += row.students_logged_in_count;
      studentsWithDue += row.students_with_due_count;
      compSum += row.completion_percent_sum;
      studentsWithResults += row.students_with_results_count;
      undSum += row.understanding_percent_sum;
    }
    return {
      created,
      loggedIn,
      neverLoggedIn: created - loggedIn,
      studentsWithDue,
      completionPercentSum: compSum,
      avgCompletionPercent:
        studentsWithDue === 0 ? null : round1(compSum / studentsWithDue),
      studentsWithResults,
      understandingPercentSum: undSum,
      avgUnderstandingPercent:
        studentsWithResults === 0 ? null : round1(undSum / studentsWithResults),
    };
  }

  private aggregateKpis(
    schoolsMeta: Array<{ id: number; studentAccountsReadyAt: Date | null }>,
    studentRows: StudentMetricRow[] | StudentMetricAggregateRow[],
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
    const stuAgg =
      studentRows.length > 0 &&
      'student_accounts_created_count' in studentRows[0]
        ? this.summarizeStudentAggregateRows(
            studentRows as StudentMetricAggregateRow[],
          )
        : this.summarizeStudents(studentRows as StudentMetricRow[]);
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
    studentRows: StudentMetricAggregateRow[],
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
          students: StudentMetricAggregateRow[];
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
        const agg = this.summarizeStudentAggregateRows(g.students);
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
          return AR_COLLATOR.compare(a.name, b.name);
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
    studentRows: StudentMetricAggregateRow[],
    schoolLessonActivity: Map<
      number,
      { publishedInPeriod: number; totalTermPublished: number }
    >,
  ) {
    const bySchool = new Map<number, StudentMetricAggregateRow[]>();
    for (const r of studentRows) {
      const list = bySchool.get(r.school_id) ?? [];
      list.push(r);
      bySchool.set(r.school_id, list);
    }

    return schoolsMeta
      .map((s) => {
        const agg = this.summarizeStudentAggregateRows(bySchool.get(s.id) ?? []);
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
          return AR_COLLATOR.compare(a.name, b.name);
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
