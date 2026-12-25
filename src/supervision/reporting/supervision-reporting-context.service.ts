// src/supervision/reporting/supervision-reporting-context.service.ts
import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import {
  SUPERVISION_NOT_FOUND_MESSAGE,
  SupervisionScopeResolverService,
} from '../scope/supervision-scope-resolver.service';
import {
  ResolvedSupervisionScope,
  SupervisionAuthenticatedActor,
} from '../scope/supervision-scope.types';
import { BaseReportingQueryDto } from './dto/reporting-query.dto';
import {
  ResolvedReportingPeriod,
  resolveReportingPeriod,
  round1,
  toAdenIsoString,
} from './helpers/reporting-period.helper';
import { runBoundedReadQuery } from './helpers/reporting-query-timeout.helper';

interface TimedCacheEntry<T> {
  value: T;
  expiresAt: number;
}

const META_CACHE_MAX_ENTRIES = 200;

function getMetaCacheTtlMs(): number {
  const raw = process.env.SUPERVISION_META_CACHE_TTL_MS;
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) {
      return Math.min(300_000, Math.max(0, Math.round(parsed)));
    }
  }
  if (process.env.NODE_ENV === 'test') {
    return 0;
  }
  return 30_000;
}

function setBoundedCacheEntry<T>(
  map: Map<string, TimedCacheEntry<T>>,
  key: string,
  value: T,
  ttlMs: number,
): void {
  if (map.has(key)) {
    map.delete(key);
  }
  while (map.size >= META_CACHE_MAX_ENTRIES) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
  map.set(key, { value, expiresAt: Date.now() + ttlMs });
}

function sortedNumericKey(ids: number[]): string {
  return [...ids].sort((a, b) => a - b).join(',');
}

export interface ResolvedSchoolTermRow {
  schoolId: number;
  yearId: number;
  yearName: string;
  termId: number;
  termOrder: number;
  termName: string;
}

export interface ReportingRequestContext {
  requestId: string;
  now: Date;
  actor: SupervisionAuthenticatedActor;
  scope: ResolvedSupervisionScope;
  period: ResolvedReportingPeriod;
  /** المدارس الفعلية بعد تطبيق النطاق + الفلاتر الجغرافية والقطاعية (districtId, schoolUuid, sector) */
  effectiveSchoolIds: number[];
  /** الفصل المحسوم لكل مدرسة ضمن effectiveSchoolIds (قد تغيب مدرسة لا تملك فصلاً مطابقاً وفق R-03) */
  schoolTerms: Map<number, ResolvedSchoolTermRow>;
  /** السنة المحسومة لكل مدرسة، بما فيها المدارس التي لا تملك فصلاً مطابقاً */
  schoolYearIds: Map<number, number>;
  termIds: number[];
  yearIds: number[];
  provinceName: string | null;
  subjectDictionaryId: number | null;
  termOrderFilter: 1 | 2 | null;
  yearIdFilter: number | null;
}

export interface ReportingMeta {
  requestId: string;
  asOf: string;
  lastStudentSyncAt: string | null;
  dataFreshnessMode: 'SNAPSHOT' | 'LIVE' | 'MIXED';
  academicContext: {
    yearId: number | null;
    yearName: string | null;
    termOrder: number | null;
    termLabel: string;
  };
  period: {
    preset: string;
    startAt: string | null;
    endAtExclusive: string;
  };
  appliedScope: {
    role: string;
    provinceId: number | null;
    provinceName: string | null;
    districtId: number | null;
    schoolUuid: string | null;
  };
  dataQuality: {
    subjectDictionaryCoveragePercent: number | null;
    totalActiveSubjectsCount: number;
    unmappedSubjectsCount: number;
  };
  pagination?: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

@Injectable()
export class SupervisionReportingContextService {
  private readonly dataQualityCache = new Map<
    string,
    TimedCacheEntry<ReportingMeta['dataQuality']>
  >();
  private readonly dataQualityInFlight = new Map<
    string,
    Promise<ReportingMeta['dataQuality']>
  >();
  private readonly lastSyncCache = new Map<string, TimedCacheEntry<Date | null>>();
  private readonly lastSyncInFlight = new Map<string, Promise<Date | null>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly scopeResolver: SupervisionScopeResolverService,
  ) {}

  clearMetaCaches(): void {
    this.dataQualityCache.clear();
    this.dataQualityInFlight.clear();
    this.lastSyncCache.clear();
    this.lastSyncInFlight.clear();
  }

  async resolveContext(
    actor: SupervisionAuthenticatedActor,
    query: BaseReportingQueryDto,
    options?: { forceSchoolUuid?: string },
  ): Promise<ReportingRequestContext> {
    const now = new Date();
    const requestId = `req_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const scope = await this.scopeResolver.resolveScope(actor, now);
    const period = resolveReportingPeriod({
      preset: query.periodPreset ?? 'TERM',
      dateFrom: query.dateFrom,
      dateTo: query.dateTo,
      now,
    });

    // 1) فحص الفلاتر الجغرافية ضد النطاق (404 Anti-Enumeration لأي مورد خارج النطاق)
    let targetDistrictId: number | null = null;
    if (query.districtId !== undefined) {
      await this.scopeResolver.assertDistrictInScope(scope, query.districtId);
      targetDistrictId = query.districtId;
    }

    const schoolUuidParam = options?.forceSchoolUuid ?? query.schoolUuid;
    let targetSchoolId: number | null = null;
    if (schoolUuidParam) {
      const checked = await this.scopeResolver.assertSchoolInScope(
        scope,
        schoolUuidParam,
      );
      targetSchoolId = checked.id;
    }

    // 2) حسم قائمة المدارس الفعلية بعد تطبيق (districtId + schoolUuid + sector)
    let effectiveSchoolIds: number[] = [];
    if (scope.allowedSchoolIds.length > 0) {
      const where: Prisma.SchoolWhereInput = {
        id: targetSchoolId !== null ? targetSchoolId : { in: scope.allowedSchoolIds },
        isDeleted: false,
        isActive: true,
        isExcludedFromSupervision: false,
      };
      if (targetDistrictId !== null) {
        where.districtId = targetDistrictId;
      }
      if (query.sector) {
        where.sector = query.sector;
      }
      const rows = await this.prisma.school.findMany({
        where,
        select: { id: true },
      });
      effectiveSchoolIds = rows.map((r) => r.id);
    }

    // 3) حسم السنة لكل مدرسة ثم الفصل المختار (يدعم order_index=1|2، الافتراضي is_current، ويحافظ على عدّاد الطلاب حتى لو غاب الفصل وفق R-03)
    const schoolTerms = new Map<number, ResolvedSchoolTermRow>();
    const schoolYearIds = new Map<number, number>();
    let yearIds: number[] = [];
    if (effectiveSchoolIds.length > 0) {
      const yearCond = query.yearId
        ? Prisma.sql`y.id = ${query.yearId}`
        : Prisma.sql`y.is_current = true`;
      const termCond = query.termOrder
        ? Prisma.sql`t.order_index = ${query.termOrder}`
        : Prisma.sql`t.is_current = true`;

      const yearRows = await this.prisma.$queryRaw<
        Array<{ school_id: number; year_id: number }>
      >(Prisma.sql`
        SELECT DISTINCT ON (y.school_id) y.school_id, y.id AS year_id
        FROM years y
        WHERE y.school_id = ANY(${effectiveSchoolIds}::int[])
          AND y.is_deleted = false
          AND ${yearCond}
        ORDER BY y.school_id, y.is_current DESC, y.id DESC
      `);
      yearIds = Array.from(new Set(yearRows.map((r) => r.year_id)));
      for (const row of yearRows) {
        schoolYearIds.set(row.school_id, row.year_id);
      }

      const termRows = await this.prisma.$queryRaw<
        Array<{
          school_id: number;
          year_id: number;
          year_name: string;
          term_id: number;
          order_index: number;
          term_name: string;
        }>
      >(Prisma.sql`
        SELECT DISTINCT ON (y.school_id)
          y.school_id,
          y.id AS year_id,
          y.name AS year_name,
          t.id AS term_id,
          t.order_index,
          t.name AS term_name
        FROM years y
        JOIN terms t ON t.year_id = y.id AND t.is_deleted = false
        WHERE y.school_id = ANY(${effectiveSchoolIds}::int[])
          AND y.is_deleted = false
          AND ${yearCond}
          AND ${termCond}
        ORDER BY y.school_id, t.is_current DESC, t.order_index ASC, t.id ASC
      `);

      for (const row of termRows) {
        schoolTerms.set(row.school_id, {
          schoolId: row.school_id,
          yearId: row.year_id,
          yearName: row.year_name,
          termId: row.term_id,
          termOrder: row.order_index,
          termName: row.term_name,
        });
      }
    }

    let provinceName: string | null = null;
    if (scope.provinceId) {
      const prov = await this.prisma.province.findUnique({
        where: { id: scope.provinceId },
        select: { name: true },
      });
      provinceName = prov?.name ?? null;
    }

    const termIds = Array.from(schoolTerms.values()).map((t) => t.termId);

    return {
      requestId,
      now,
      actor,
      scope,
      period,
      effectiveSchoolIds,
      schoolTerms,
      schoolYearIds,
      termIds,
      yearIds,
      provinceName,
      subjectDictionaryId: query.subjectDictionaryId ?? null,
      termOrderFilter: query.termOrder ?? null,
      yearIdFilter: query.yearId ?? null,
    };
  }

  /**
   * حسم نطاق الفاعل وفحص المورد الجغرافي عند تمريره (يُستخدم أيضاً في /filter-options).
   */
  async resolveActorScope(actor: SupervisionAuthenticatedActor, now: Date = new Date()) {
    return this.scopeResolver.resolveScope(actor, now);
  }

  async assertDistrictInScope(scope: ResolvedSupervisionScope, districtId: number) {
    return this.scopeResolver.assertDistrictInScope(scope, districtId);
  }

  async assertSchoolInScope(scope: ResolvedSupervisionScope, schoolUuid: string) {
    return this.scopeResolver.assertSchoolInScope(scope, schoolUuid);
  }

  /**
   * التحقق من انتماء gradeId / sectionId للمدارس الفعلية في النطاق (404 Anti-Enumeration).
   */
  async assertGradeAndSectionInScope(
    effectiveSchoolIds: number[],
    gradeId?: number,
    sectionId?: number,
  ): Promise<void> {
    if (gradeId !== undefined) {
      const grade = await this.prisma.schoolGrade.findFirst({
        where: {
          id: gradeId,
          isDeleted: false,
          isActive: true,
          schoolId: { in: effectiveSchoolIds },
        },
        select: { id: true },
      });
      if (!grade) {
        throw new NotFoundException({
          errorCode: 'RESOURCE_NOT_FOUND',
          message: SUPERVISION_NOT_FOUND_MESSAGE,
        });
      }
    }

    if (sectionId !== undefined) {
      const section = await this.prisma.section.findFirst({
        where: {
          id: sectionId,
          isDeleted: false,
          grade: {
            isDeleted: false,
            schoolId: { in: effectiveSchoolIds },
            ...(gradeId !== undefined ? { id: gradeId } : {}),
          },
        },
        select: { id: true },
      });
      if (!section) {
        throw new NotFoundException({
          errorCode: 'RESOURCE_NOT_FOUND',
          message: SUPERVISION_NOT_FOUND_MESSAGE,
        });
      }
    }
  }

  /**
   * التحقق من انتماء subjectId للمدارس الفعلية في النطاق والصف المختار إن وُجد (404 Anti-Enumeration).
   */
  async assertSubjectInScope(
    effectiveSchoolIds: number[],
    subjectId?: number,
    gradeId?: number,
  ): Promise<void> {
    if (subjectId === undefined) return;
    const subject = await this.prisma.subject.findFirst({
      where: {
        id: subjectId,
        isDeleted: false,
        isActive: true,
        schoolId: { in: effectiveSchoolIds },
        ...(gradeId !== undefined ? { gradeId } : {}),
      },
      select: { id: true },
    });
    if (!subject) {
      throw new NotFoundException({
        errorCode: 'RESOURCE_NOT_FOUND',
        message: SUPERVISION_NOT_FOUND_MESSAGE,
      });
    }
  }

  /**
   * حساب meta.dataQuality بدقة وفق التعريف الموحّد في API Contracts v1.5 §1.3:
   * - يُحسب دائماً على المواد النشطة داخل effectiveSchoolIds (+ gradeId إن وُجد)
   * - يُحسب **قبل** تطبيق فلتر subjectDictionaryId وقبل فلتر termOrder/period.
   */
  async computeDataQuality(
    effectiveSchoolIds: number[],
    gradeId?: number,
  ): Promise<ReportingMeta['dataQuality']> {
    if (effectiveSchoolIds.length === 0) {
      return {
        subjectDictionaryCoveragePercent: null,
        totalActiveSubjectsCount: 0,
        unmappedSubjectsCount: 0,
      };
    }

    const gradeClause =
      gradeId !== undefined ? Prisma.sql`AND sub.grade_id = ${gradeId}` : Prisma.empty;

    const loadQuality = async (): Promise<ReportingMeta['dataQuality']> => {
      const rows = await this.prisma.$queryRaw<
        Array<{ total_count: number; mapped_count: number }>
      >(Prisma.sql`
        SELECT
          COUNT(*)::int AS total_count,
          COUNT(*) FILTER (WHERE sub.dictionary_id IS NOT NULL)::int AS mapped_count
        FROM subjects sub
        JOIN school_grades sg ON sg.id = sub.grade_id AND sg.is_deleted = false
        WHERE sub.school_id = ANY(${effectiveSchoolIds}::int[])
          AND sub.is_active = true
          AND sub.is_deleted = false
          ${gradeClause}
      `);

      const total = rows[0]?.total_count ?? 0;
      const mapped = rows[0]?.mapped_count ?? 0;
      const unmapped = total - mapped;
      return {
        subjectDictionaryCoveragePercent:
          total === 0 ? null : round1((mapped / total) * 100),
        totalActiveSubjectsCount: total,
        unmappedSubjectsCount: unmapped,
      };
    };

    const ttlMs = getMetaCacheTtlMs();
    if (ttlMs <= 0) {
      return loadQuality();
    }

    const cacheKey = `dq:${gradeId ?? 'all'}:${sortedNumericKey(effectiveSchoolIds)}`;
    const cached = this.dataQualityCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }

    const pending = this.dataQualityInFlight.get(cacheKey);
    if (pending) return pending;

    const promise = loadQuality()
      .then((result) => {
        setBoundedCacheEntry(this.dataQualityCache, cacheKey, result, ttlMs);
        return result;
      })
      .finally(() => {
        this.dataQualityInFlight.delete(cacheKey);
      });
    this.dataQualityInFlight.set(cacheKey, promise);
    return promise;
  }

  /** حساب أحدث وقت مزامنة طالب داخل المدارس والفصول المختارة */
  async computeLastStudentSyncAt(
    ctx: ReportingRequestContext,
    dataFreshnessMode: 'SNAPSHOT' | 'LIVE' | 'MIXED' = 'LIVE',
    sourceSchools?: { snapshotSchoolIds: number[]; liveSchoolIds: number[] },
  ): Promise<Date | null> {
    if (ctx.effectiveSchoolIds.length === 0 || ctx.termIds.length === 0) {
      return null;
    }

    const loadLastSync = async (): Promise<Date | null> => {
      // المسار السريع: في وضع SNAPSHOT نقرأ MAX(last_student_received_at) من اللقطات المفهرسة
      // بدلاً من مسح جدولي التقدم والنتائج الكاملين في كل طلب تقرير.
      if (dataFreshnessMode === 'SNAPSHOT') {
        const snapshotSchoolIds =
          sourceSchools?.snapshotSchoolIds ?? ctx.effectiveSchoolIds;
        const snapshotSet = new Set(snapshotSchoolIds);
        const snapshotTermIds = ctx.schoolTerms
          ? Array.from(
              new Set(
                Array.from(ctx.schoolTerms.values())
                  .filter((term) => snapshotSet.has(term.schoolId))
                  .map((term) => term.termId),
              ),
            )
          : ctx.termIds;
        const snapRows = await this.prisma.$queryRaw<
          Array<{ max_received_at: Date | null }>
        >(Prisma.sql`
          SELECT MAX(s.last_student_received_at) AS max_received_at
          FROM rpt_student_term_snapshots s
          WHERE s.school_id = ANY(${snapshotSchoolIds}::int[])
            AND s.term_id = ANY(${snapshotTermIds}::int[])
            AND s.last_student_received_at IS NOT NULL
        `);
        return snapRows[0]?.max_received_at ?? null;
      }

      if (dataFreshnessMode === 'MIXED' && sourceSchools) {
        const snapshotSchoolIds = sourceSchools.snapshotSchoolIds;
        const liveSchoolIds = sourceSchools.liveSchoolIds;
        const snapshotSet = new Set(snapshotSchoolIds);
        const liveSet = new Set(liveSchoolIds);
        const snapshotTermIds = ctx.schoolTerms
          ? Array.from(
              new Set(
                Array.from(ctx.schoolTerms.values())
                  .filter((term) => snapshotSet.has(term.schoolId))
                  .map((term) => term.termId),
              ),
            )
          : ctx.termIds;
        const liveTermIds = ctx.schoolTerms
          ? Array.from(
              new Set(
                Array.from(ctx.schoolTerms.values())
                  .filter((term) => liveSet.has(term.schoolId))
                  .map((term) => term.termId),
              ),
            )
          : ctx.termIds;
        const rows = await runBoundedReadQuery(this.prisma, (tx) =>
          tx.$queryRaw<Array<{ max_received_at: Date | null }>>(
            Prisma.sql`
              SELECT MAX(rec_at) AS max_received_at
              FROM (
                SELECT MAX(s.last_student_received_at) AS rec_at
                FROM rpt_student_term_snapshots s
                WHERE s.school_id = ANY(${snapshotSchoolIds}::int[])
                  AND s.term_id = ANY(${snapshotTermIds}::int[])
                  AND s.last_student_received_at IS NOT NULL
                UNION ALL
                SELECT MAX(p.received_at) AS rec_at
                FROM student_lesson_progress p
                JOIN lessons l ON l.id = p.lesson_id
                WHERE l.school_id = ANY(${liveSchoolIds}::int[])
                  AND l.term_id = ANY(${liveTermIds}::int[])
                  AND p.is_deleted = false
                  AND p.received_at IS NOT NULL
                UNION ALL
                SELECT MAX(r.received_at) AS rec_at
                FROM student_lesson_results r
                JOIN lessons l ON l.id = r.lesson_id
                WHERE l.school_id = ANY(${liveSchoolIds}::int[])
                  AND l.term_id = ANY(${liveTermIds}::int[])
                  AND r.is_deleted = false
                  AND r.received_at IS NOT NULL
              ) combined
            `,
          ),
        );
        return rows[0]?.max_received_at ?? null;
      }

      const rows = await runBoundedReadQuery(this.prisma, (tx) =>
        tx.$queryRaw<Array<{ max_received_at: Date | null }>>(
          Prisma.sql`
            SELECT MAX(rec_at) AS max_received_at
            FROM (
              SELECT MAX(p.received_at) AS rec_at
              FROM student_lesson_progress p
              JOIN lessons l ON l.id = p.lesson_id
              WHERE l.school_id = ANY(${ctx.effectiveSchoolIds}::int[])
                AND l.term_id = ANY(${ctx.termIds}::int[])
                AND p.is_deleted = false
                AND p.received_at IS NOT NULL
              UNION ALL
              SELECT MAX(r.received_at) AS rec_at
              FROM student_lesson_results r
              JOIN lessons l ON l.id = r.lesson_id
              WHERE l.school_id = ANY(${ctx.effectiveSchoolIds}::int[])
                AND l.term_id = ANY(${ctx.termIds}::int[])
                AND r.is_deleted = false
                AND r.received_at IS NOT NULL
            ) combined
          `,
        ),
      );
      return rows[0]?.max_received_at ?? null;
    };

    const ttlMs = getMetaCacheTtlMs();
    if (ttlMs <= 0) {
      return loadLastSync();
    }

    const sourceKey =
      dataFreshnessMode === 'MIXED' && sourceSchools
        ? `${sortedNumericKey(sourceSchools.snapshotSchoolIds)}:${sortedNumericKey(sourceSchools.liveSchoolIds)}`
        : sortedNumericKey(ctx.effectiveSchoolIds);
    const cacheKey = `sync:${dataFreshnessMode}:${sourceKey}:${sortedNumericKey(ctx.termIds)}`;
    const cached = this.lastSyncCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }

    const pending = this.lastSyncInFlight.get(cacheKey);
    if (pending) return pending;

    const promise = loadLastSync()
      .then((result) => {
        setBoundedCacheEntry(this.lastSyncCache, cacheKey, result, ttlMs);
        return result;
      })
      .finally(() => {
        this.lastSyncInFlight.delete(cacheKey);
      });
    this.lastSyncInFlight.set(cacheKey, promise);
    return promise;
  }

  /** بناء غلاف meta القياسي لكل استجابات التقارير */
  async buildMeta(
    ctx: ReportingRequestContext,
    params: {
      dataFreshnessMode: 'SNAPSHOT' | 'LIVE' | 'MIXED';
      snapshotSchoolIds?: number[];
      liveSchoolIds?: number[];
      asOfDate?: Date | null;
      gradeId?: number;
      schoolUuid?: string | null;
      pagination?: { page: number; limit: number; total: number };
    },
  ): Promise<ReportingMeta> {
    const [dataQuality, lastSync] = await Promise.all([
      this.computeDataQuality(ctx.effectiveSchoolIds, params.gradeId),
      this.computeLastStudentSyncAt(ctx, params.dataFreshnessMode, {
        snapshotSchoolIds: params.snapshotSchoolIds ?? ctx.effectiveSchoolIds,
        liveSchoolIds: params.liveSchoolIds ?? ctx.effectiveSchoolIds,
      }),
    ]);

    const sampleTerm = Array.from(ctx.schoolTerms.values())[0] ?? null;
    const termOrder = ctx.termOrderFilter ?? sampleTerm?.termOrder ?? null;
    const termLabel =
      termOrder === 1
        ? 'الفصل الأول'
        : termOrder === 2
          ? 'الفصل الثاني'
          : sampleTerm?.termName ?? 'الفصل الحالي';

    const meta: ReportingMeta = {
      requestId: ctx.requestId,
      asOf: toAdenIsoString(params.asOfDate ?? ctx.now)!,
      lastStudentSyncAt: toAdenIsoString(lastSync),
      dataFreshnessMode: params.dataFreshnessMode,
      academicContext: {
        yearId: ctx.yearIdFilter ?? (ctx.yearIds.length === 1 ? ctx.yearIds[0] : sampleTerm?.yearId ?? null),
        yearName: sampleTerm?.yearName ?? null,
        termOrder,
        termLabel,
      },
      period: {
        preset: ctx.period.preset,
        startAt: toAdenIsoString(ctx.period.startAt),
        endAtExclusive: toAdenIsoString(ctx.period.endAtExclusive)!,
      },
      appliedScope: {
        role: ctx.scope.role,
        provinceId: ctx.scope.provinceId,
        provinceName: ctx.provinceName,
        districtId: ctx.scope.districtId,
        schoolUuid: params.schoolUuid ?? ctx.actor.schoolUuid ?? null,
      },
      dataQuality,
    };

    if (params.pagination) {
      const { page, limit, total } = params.pagination;
      meta.pagination = {
        page,
        limit,
        total,
        totalPages: total === 0 ? 0 : Math.ceil(total / limit),
      };
    }

    return meta;
  }
}
