// src/supervision/scope/supervision-scope-resolver.service.ts
import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  ResolvedSupervisionScope,
  SupervisionAuthenticatedActor,
  SupervisorAssignmentSlice,
} from './supervision-scope.types';

export const SUPERVISION_NOT_FOUND_MESSAGE =
  'المورد المطلوب غير موجود أو خارج نطاق صلاحياتك';

export interface SupervisionResourceTuple {
  schoolId: number;
  subjectDictionaryId?: number | null;
  teacherUserId?: number | null;
}

/**
 * محرّك حسم نطاق الوصول الإشرافي في كل طلب من قاعدة البيانات مباشرةً (Authorization & Scope Design v2.2).
 * يضمن:
 *  - استبعاد المدارس المحذوفة والمعطّلة والمستبعدة (isExcludedFromSupervision = true) دائماً.
 *  - ربط قيود كل تكليف موجه معاً داخل التكليف نفسه ثم جمع التكليفات بـ OR (منع التركيبات المتقاطعة بين تكليفَين مختلفَين).
 *  - إرجاع 404 RESOURCE_NOT_FOUND عند أي محاولة للوصول لمورد خارج النطاق (منع الكشف).
 */
@Injectable()
export class SupervisionScopeResolverService {
  constructor(private readonly prisma: PrismaService) {}

  async resolveScope(
    actor: SupervisionAuthenticatedActor,
    now = new Date(),
  ): Promise<ResolvedSupervisionScope> {
    // 1) مدير المدرسة: مدرسته فقط
    if (actor.role === 'SCHOOL_REPORT_VIEWER') {
      if (!actor.schoolId) {
        return this.emptyScope(actor);
      }
      const school = await this.prisma.school.findFirst({
        where: {
          id: actor.schoolId,
          isDeleted: false,
          isActive: true,
          isExcludedFromSupervision: false,
        },
        select: {
          id: true,
          districtId: true,
          districtRef: { select: { provinceId: true } },
        },
      });
      return {
        role: actor.role,
        provinceId: school?.districtRef?.provinceId ?? null,
        districtId: school?.districtId ?? null,
        schoolId: school ? school.id : null,
        supervisorAssignments: [],
        allowedSchoolIds: school ? [school.id] : [],
      };
    }

    // 2) أدوار المحافظة الكاملة
    if (
      actor.role === 'PROVINCE_EDUCATION_DIRECTOR' ||
      actor.role === 'PROVINCE_REPORT_VIEWER' ||
      actor.role === 'PROVINCE_GUIDANCE_DIRECTOR'
    ) {
      if (!actor.provinceId) {
        return this.emptyScope(actor);
      }
      const schools = await this.prisma.school.findMany({
        where: {
          isDeleted: false,
          isActive: true,
          isExcludedFromSupervision: false,
          districtRef: { provinceId: actor.provinceId },
        },
        select: { id: true },
      });
      return {
        role: actor.role,
        provinceId: actor.provinceId,
        districtId: null,
        schoolId: null,
        supervisorAssignments: [],
        allowedSchoolIds: schools.map((s) => s.id),
      };
    }

    // 3) مسؤول المديرية
    if (actor.role === 'DISTRICT_REPORT_VIEWER') {
      if (!actor.provinceId || !actor.districtId) {
        return this.emptyScope(actor);
      }
      const schools = await this.prisma.school.findMany({
        where: {
          isDeleted: false,
          isActive: true,
          isExcludedFromSupervision: false,
          districtId: actor.districtId,
          districtRef: { provinceId: actor.provinceId },
        },
        select: { id: true },
      });
      return {
        role: actor.role,
        provinceId: actor.provinceId,
        districtId: actor.districtId,
        schoolId: null,
        supervisorAssignments: [],
        allowedSchoolIds: schools.map((s) => s.id),
      };
    }

    // 4) الموجه التربوي: حل مدارس كل تكليف على حدة لمنع أي تركيب متقاطع بين تكليفين
    if (actor.role === 'SUPERVISOR' && actor.provinceId) {
      const activeAssignments = await this.prisma.supervisorAssignment.findMany({
        where: {
          supervisorUserId: actor.userId,
          provinceId: actor.provinceId,
          status: 'ACTIVE',
          effectiveFrom: { lte: now },
          OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
        },
        include: {
          districts: { select: { districtId: true } },
          schools: { select: { schoolId: true } },
          subjectDictionaries: { select: { subjectDictionaryId: true } },
          teachers: { select: { teacherUserId: true } },
        },
      });

      if (activeAssignments.length === 0) {
        return this.emptyScope(actor);
      }

      // جلب جميع المدارس النشطة غير المستبعدة في المحافظة مرة واحدة ثم تصفيتها لكل تكليف بدقة
      const provinceSchools = await this.prisma.school.findMany({
        where: {
          isDeleted: false,
          isActive: true,
          isExcludedFromSupervision: false,
          districtRef: { provinceId: actor.provinceId },
        },
        select: { id: true, districtId: true },
      });

      const unionSchoolIds = new Set<number>();
      const slices: SupervisorAssignmentSlice[] = [];

      for (const a of activeAssignments) {
        const dIds = a.districts.map((d) => d.districtId);
        const sIds = a.schools.map((s) => s.schoolId);
        const dSet = new Set(dIds);
        const sSet = new Set(sIds);

        const resolvedSchoolIds = provinceSchools
          .filter((sc) =>
            a.geoScopeMode === 'SELECTED_DISTRICTS'
              ? sc.districtId !== null && dSet.has(sc.districtId)
              : sSet.has(sc.id),
          )
          .map((sc) => sc.id);

        if (resolvedSchoolIds.length === 0) {
          continue;
        }
        resolvedSchoolIds.forEach((id) => unionSchoolIds.add(id));

        slices.push({
          assignmentId: a.id,
          assignmentUuid: a.uuid,
          geoScopeMode: a.geoScopeMode,
          districtIds: dIds,
          schoolIds: sIds,
          resolvedSchoolIds,
          subjectScopeMode: a.subjectScopeMode,
          subjectDictionaryIds: a.subjectDictionaries.map(
            (s) => s.subjectDictionaryId,
          ),
          teacherScopeMode: a.teacherScopeMode,
          teacherUserIds: a.teachers.map((t) => t.teacherUserId),
        });
      }

      return {
        role: actor.role,
        provinceId: actor.provinceId,
        districtId: null,
        schoolId: null,
        supervisorAssignments: slices,
        allowedSchoolIds: Array.from(unionSchoolIds),
      };
    }

    return this.emptyScope(actor);
  }

  /**
   * فحص مترابط (Correlated Tuple Check): يضمن أن (schoolId, subjectDictionaryId, teacherUserId)
   * مقبولة معاً ضمن **نفس التكليف الفردي** للموجه، ويمنع التركيبات المتقاطعة بين تكليفين مختلفين.
   */
  isTupleInScope(
    scope: ResolvedSupervisionScope,
    tuple: SupervisionResourceTuple,
  ): boolean {
    if (!scope.allowedSchoolIds.includes(tuple.schoolId)) {
      return false;
    }
    if (scope.role !== 'SUPERVISOR') {
      return true;
    }
    return scope.supervisorAssignments.some((a) => {
      if (!a.resolvedSchoolIds.includes(tuple.schoolId)) {
        return false;
      }
      if (a.subjectScopeMode === 'SELECTED_SUBJECTS') {
        if (
          tuple.subjectDictionaryId === undefined ||
          tuple.subjectDictionaryId === null ||
          !a.subjectDictionaryIds.includes(tuple.subjectDictionaryId)
        ) {
          return false;
        }
      }
      if (a.teacherScopeMode === 'SELECTED_TEACHERS') {
        if (
          tuple.teacherUserId === undefined ||
          tuple.teacherUserId === null ||
          !a.teacherUserIds.includes(tuple.teacherUserId)
        ) {
          return false;
        }
      }
      return true;
    });
  }

  assertTupleInScope(
    scope: ResolvedSupervisionScope,
    tuple: SupervisionResourceTuple,
  ): void {
    if (!this.isTupleInScope(scope, tuple)) {
      throw new NotFoundException({
        errorCode: 'RESOURCE_NOT_FOUND',
        message: SUPERVISION_NOT_FOUND_MESSAGE,
      });
    }
  }

  /**
   * بناء شرط Prisma مترابط لكل تكليف على حدة ثم تجميعها بـ OR (للاستخدام في استعلامات الدروس في P3/P4).
   * يمنع تماماً إنشاء جداء ديكارتي (Cross-Product) بين تكليفات متعددة لنفس الموجه.
   */
  buildLessonScopeWhere(scope: ResolvedSupervisionScope): Prisma.LessonWhereInput {
    if (scope.allowedSchoolIds.length === 0) {
      return { id: -1 };
    }
    if (scope.role !== 'SUPERVISOR') {
      return {
        schoolId: { in: scope.allowedSchoolIds },
      };
    }
    if (scope.supervisorAssignments.length === 0) {
      return { id: -1 };
    }
    return {
      OR: scope.supervisorAssignments.map((a) => {
        const clause: Prisma.LessonWhereInput = {
          schoolId: { in: a.resolvedSchoolIds },
        };
        if (a.subjectScopeMode === 'SELECTED_SUBJECTS') {
          clause.subject = {
            dictionaryId: { in: a.subjectDictionaryIds },
          };
        }
        if (a.teacherScopeMode === 'SELECTED_TEACHERS') {
          clause.teacherId = { in: a.teacherUserIds };
        }
        return clause;
      }),
    };
  }

  async assertSchoolInScope(
    scope: ResolvedSupervisionScope,
    schoolUuid: string,
  ): Promise<{ id: number; uuid: string; name: string }> {
    const school = await this.prisma.school.findUnique({
      where: { uuid: schoolUuid },
      select: {
        id: true,
        uuid: true,
        name: true,
        isDeleted: true,
        isActive: true,
        isExcludedFromSupervision: true,
      },
    });
    if (
      !school ||
      school.isDeleted ||
      !school.isActive ||
      school.isExcludedFromSupervision ||
      !scope.allowedSchoolIds.includes(school.id)
    ) {
      throw new NotFoundException({
        errorCode: 'RESOURCE_NOT_FOUND',
        message: SUPERVISION_NOT_FOUND_MESSAGE,
      });
    }
    return { id: school.id, uuid: school.uuid, name: school.name };
  }

  async assertDistrictInScope(
    scope: ResolvedSupervisionScope,
    districtId: number,
  ): Promise<{ id: number; provinceId: number; name: string }> {
    const district = await this.prisma.district.findUnique({
      where: { id: districtId },
      select: { id: true, provinceId: true, name: true },
    });
    if (!district) {
      throw new NotFoundException({
        errorCode: 'RESOURCE_NOT_FOUND',
        message: SUPERVISION_NOT_FOUND_MESSAGE,
      });
    }
    if (
      scope.role === 'PROVINCE_EDUCATION_DIRECTOR' ||
      scope.role === 'PROVINCE_REPORT_VIEWER' ||
      scope.role === 'PROVINCE_GUIDANCE_DIRECTOR'
    ) {
      if (district.provinceId !== scope.provinceId) {
        throw new NotFoundException({
          errorCode: 'RESOURCE_NOT_FOUND',
          message: SUPERVISION_NOT_FOUND_MESSAGE,
        });
      }
      return district;
    }
    if (
      scope.role === 'DISTRICT_REPORT_VIEWER' ||
      scope.role === 'SCHOOL_REPORT_VIEWER'
    ) {
      if (district.id !== scope.districtId) {
        throw new NotFoundException({
          errorCode: 'RESOURCE_NOT_FOUND',
          message: SUPERVISION_NOT_FOUND_MESSAGE,
        });
      }
      return district;
    }
    // SUPERVISOR: must have at least one allowed school in this district
    const hasSchoolInDistrict =
      scope.allowedSchoolIds.length > 0 &&
      (await this.prisma.school.count({
        where: {
          id: { in: scope.allowedSchoolIds },
          districtId: district.id,
        },
      })) > 0;
    if (!hasSchoolInDistrict) {
      throw new NotFoundException({
        errorCode: 'RESOURCE_NOT_FOUND',
        message: SUPERVISION_NOT_FOUND_MESSAGE,
      });
    }
    return district;
  }

  private emptyScope(
    actor: SupervisionAuthenticatedActor,
  ): ResolvedSupervisionScope {
    return {
      role: actor.role,
      provinceId: actor.provinceId,
      districtId: actor.districtId,
      schoolId: actor.schoolId,
      supervisorAssignments: [],
      allowedSchoolIds: [],
    };
  }
}
