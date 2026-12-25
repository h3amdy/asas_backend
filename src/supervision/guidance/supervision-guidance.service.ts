// src/supervision/guidance/supervision-guidance.service.ts
import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { SupervisionAuditService } from '../audit/supervision-audit.service';
import { SUPERVISION_NOT_FOUND_MESSAGE } from '../scope/supervision-scope-resolver.service';
import { SupervisionAuthenticatedActor } from '../scope/supervision-scope.types';
import {
  CreateSupervisorAssignmentDto,
  ListGuidanceAuditQueryDto,
  ListGuidanceSupervisorsQueryDto,
  UpdateSupervisorAssignmentDto,
  UpdateSupervisorNameDto,
} from './dto/guidance.dto';

const GUIDANCE_AUDIT_ACTIONS = [
  'SUPERVISOR_NAME_UPDATED',
  'ASSIGNMENT_CREATED',
  'ASSIGNMENT_UPDATED',
  'ASSIGNMENT_ENDED',
  'ASSIGNMENT_REVOKED',
];

@Injectable()
export class SupervisionGuidanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: SupervisionAuditService,
  ) {}

  private requireProvinceId(actor: SupervisionAuthenticatedActor): number {
    if (!actor.provinceId) {
      throw new NotFoundException({
        errorCode: 'RESOURCE_NOT_FOUND',
        message: SUPERVISION_NOT_FOUND_MESSAGE,
      });
    }
    return actor.provinceId;
  }

  /** قائمة الموجهين في محافظة مدير التوجيه مع ملخص تكليفاتهم النشطة */
  async listSupervisors(
    actor: SupervisionAuthenticatedActor,
    query: ListGuidanceSupervisorsQueryDto,
  ) {
    const provinceId = this.requireProvinceId(actor);
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(100, Math.max(1, query.limit ?? 25));
    const now = new Date();

    const where: Prisma.SupervisionUserWhereInput = {
      provinceId,
      role: 'SUPERVISOR',
      isDeleted: false,
      ...(query.search && query.search.trim().length > 0
        ? {
            OR: [
              { name: { contains: query.search.trim(), mode: 'insensitive' } },
              { username: { contains: query.search.trim(), mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const [total, items] = await Promise.all([
      this.prisma.supervisionUser.count({ where }),
      this.prisma.supervisionUser.findMany({
        where,
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
        select: {
          uuid: true,
          username: true,
          name: true,
          jobTitle: true,
          phone: true,
          email: true,
          isActive: true,
          lastLoginAt: true,
          assignments: {
            where: {
              status: 'ACTIVE',
              effectiveFrom: { lte: now },
              OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
            },
            select: {
              uuid: true,
              geoScopeMode: true,
              subjectScopeMode: true,
              teacherScopeMode: true,
              effectiveFrom: true,
              effectiveTo: true,
              _count: {
                select: {
                  districts: true,
                  schools: true,
                  subjectDictionaries: true,
                  teachers: true,
                },
              },
            },
          },
        },
      }),
    ]);

    return {
      data: {
        items: items.map((s) => ({
          supervisorUuid: s.uuid,
          username: s.username,
          name: s.name,
          jobTitle: s.jobTitle,
          phone: s.phone,
          email: s.email,
          isActive: s.isActive,
          lastLoginAt: s.lastLoginAt?.toISOString() ?? null,
          activeAssignmentsCount: s.assignments.length,
          activeAssignments: s.assignments.map((a) => ({
            assignmentUuid: a.uuid,
            geoScopeMode: a.geoScopeMode,
            subjectScopeMode: a.subjectScopeMode,
            teacherScopeMode: a.teacherScopeMode,
            effectiveFrom: a.effectiveFrom.toISOString(),
            effectiveTo: a.effectiveTo?.toISOString() ?? null,
            counts: a._count,
          })),
        })),
      },
      meta: {
        pagination: {
          page,
          limit,
          total,
          totalPages: total === 0 ? 0 : Math.ceil(total / limit),
        },
      },
    };
  }

  /** تعديل اسم موجه فقط داخل المحافظة + تسجيل ذري في supervision_audit_events */
  async updateSupervisorName(
    actor: SupervisionAuthenticatedActor,
    supervisorUuid: string,
    dto: UpdateSupervisorNameDto,
  ) {
    const provinceId = this.requireProvinceId(actor);
    const trimmedName = dto.name.trim();
    if (trimmedName.length < 2) {
      throw new BadRequestException({
        errorCode: 'INVALID_NAME',
        message: 'الاسم قصير جداً',
      });
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const target = await tx.supervisionUser.findFirst({
        where: {
          uuid: supervisorUuid,
          provinceId,
          role: 'SUPERVISOR',
          isDeleted: false,
        },
        select: { id: true, uuid: true, name: true },
      });
      if (!target) {
        throw new NotFoundException({
          errorCode: 'RESOURCE_NOT_FOUND',
          message: SUPERVISION_NOT_FOUND_MESSAGE,
        });
      }

      const next = await tx.supervisionUser.update({
        where: { id: target.id },
        data: { name: trimmedName },
        select: { uuid: true, name: true, updatedAt: true },
      });

      await this.audit.recordTx(tx, {
        actorType: 'SUPERVISION_USER',
        actorId: actor.userId,
        actorRoleAtEvent: 'PROVINCE_GUIDANCE_DIRECTOR',
        action: 'SUPERVISOR_NAME_UPDATED',
        targetType: 'SUPERVISION_USER',
        targetId: target.uuid,
        provinceId,
        result: 'SUCCESS',
        beforeSafe: { name: target.name },
        afterSafe: { name: next.name },
      });

      return next;
    });

    return {
      data: {
        supervisorUuid: updated.uuid,
        name: updated.name,
        updatedAt: updated.updatedAt.toISOString(),
      },
    };
  }

  /** سجل تكليفات موجه محدد (ACTIVE / ENDED / REVOKED) */
  async listSupervisorAssignments(
    actor: SupervisionAuthenticatedActor,
    supervisorUuid: string,
  ) {
    const provinceId = this.requireProvinceId(actor);

    const target = await this.prisma.supervisionUser.findFirst({
      where: {
        uuid: supervisorUuid,
        provinceId,
        role: 'SUPERVISOR',
        isDeleted: false,
      },
      select: { id: true, uuid: true, name: true },
    });
    if (!target) {
      throw new NotFoundException({
        errorCode: 'RESOURCE_NOT_FOUND',
        message: SUPERVISION_NOT_FOUND_MESSAGE,
      });
    }

    const assignments = await this.prisma.supervisorAssignment.findMany({
      where: { supervisorUserId: target.id, provinceId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      include: {
        districts: { include: { district: { select: { id: true, name: true } } } },
        schools: {
          include: {
            school: { select: { uuid: true, name: true, displayName: true } },
          },
        },
        subjectDictionaries: {
          include: {
            subjectDictionary: { select: { id: true, defaultName: true, code: true } },
          },
        },
        teachers: {
          include: {
            teacher: {
              select: {
                user: { select: { uuid: true, name: true, schoolId: true } },
              },
            },
          },
        },
      },
    });

    return {
      data: {
        supervisor: { supervisorUuid: target.uuid, name: target.name },
        items: assignments.map((a) => this.serializeAssignment(a)),
      },
    };
  }

  /** إنشاء تكليف جديد لموجه مع التحقق الصارم من المحافظة وعدم قبول قوائم فارغة وارتباط المعلمين بالنطاق الجغرافي */
  async createAssignment(
    actor: SupervisionAuthenticatedActor,
    supervisorUuid: string,
    dto: CreateSupervisorAssignmentDto,
  ) {
    const provinceId = this.requireProvinceId(actor);

    const target = await this.prisma.supervisionUser.findFirst({
      where: {
        uuid: supervisorUuid,
        provinceId,
        role: 'SUPERVISOR',
        isDeleted: false,
      },
      select: { id: true, uuid: true, name: true },
    });
    if (!target) {
      throw new NotFoundException({
        errorCode: 'RESOURCE_NOT_FOUND',
        message: SUPERVISION_NOT_FOUND_MESSAGE,
      });
    }

    const resolved = await this.validateAndResolveAssignmentPayload(provinceId, {
      geoScopeMode: dto.geoScopeMode,
      districtIds: dto.districtIds ?? [],
      schoolUuids: dto.schoolUuids ?? [],
      subjectScopeMode: dto.subjectScopeMode,
      subjectDictionaryIds: dto.subjectDictionaryIds ?? [],
      teacherScopeMode: dto.teacherScopeMode,
      teacherUuids: dto.teacherUuids ?? [],
      effectiveFrom: new Date(dto.effectiveFrom),
      effectiveTo: dto.effectiveTo ? new Date(dto.effectiveTo) : null,
      notes: dto.notes ?? null,
    });

    const created = await this.prisma.$transaction(async (tx) => {
      const a = await tx.supervisorAssignment.create({
        data: {
          supervisorUserId: target.id,
          provinceId,
          geoScopeMode: resolved.geoScopeMode,
          subjectScopeMode: resolved.subjectScopeMode,
          teacherScopeMode: resolved.teacherScopeMode,
          status: 'ACTIVE',
          effectiveFrom: resolved.effectiveFrom,
          effectiveTo: resolved.effectiveTo,
          notes: resolved.notes,
          createdBySupervisionId: actor.userId,
          createdByPlatformId: null,
          districts:
            resolved.districtIds.length > 0
              ? { create: resolved.districtIds.map((districtId) => ({ districtId })) }
              : undefined,
          schools:
            resolved.schoolIds.length > 0
              ? { create: resolved.schoolIds.map((schoolId) => ({ schoolId })) }
              : undefined,
          subjectDictionaries:
            resolved.subjectDictionaryIds.length > 0
              ? {
                  create: resolved.subjectDictionaryIds.map((subjectDictionaryId) => ({
                    subjectDictionaryId,
                  })),
                }
              : undefined,
          teachers:
            resolved.teacherUserIds.length > 0
              ? { create: resolved.teacherUserIds.map((teacherUserId) => ({ teacherUserId })) }
              : undefined,
        },
        include: {
          districts: { include: { district: { select: { id: true, name: true } } } },
          schools: {
            include: {
              school: { select: { uuid: true, name: true, displayName: true } },
            },
          },
          subjectDictionaries: {
            include: {
              subjectDictionary: { select: { id: true, defaultName: true, code: true } },
            },
          },
          teachers: {
            include: {
              teacher: {
                select: { user: { select: { uuid: true, name: true, schoolId: true } } },
              },
            },
          },
        },
      });

      await this.audit.recordTx(tx, {
        actorType: 'SUPERVISION_USER',
        actorId: actor.userId,
        actorRoleAtEvent: 'PROVINCE_GUIDANCE_DIRECTOR',
        action: 'ASSIGNMENT_CREATED',
        targetType: 'SUPERVISOR_ASSIGNMENT',
        targetId: a.uuid,
        provinceId,
        result: 'SUCCESS',
        afterSafe: {
          supervisorUuid: target.uuid,
          geoScopeMode: a.geoScopeMode,
          subjectScopeMode: a.subjectScopeMode,
          teacherScopeMode: a.teacherScopeMode,
          districtIds: resolved.districtIds,
          schoolIds: resolved.schoolIds,
          subjectDictionaryIds: resolved.subjectDictionaryIds,
          teacherUserIds: resolved.teacherUserIds,
          effectiveFrom: a.effectiveFrom.toISOString(),
          effectiveTo: a.effectiveTo?.toISOString() ?? null,
        },
      });

      return a;
    });

    return { data: this.serializeAssignment(created) };
  }

  /** تعديل نطاق أو تواريخ تكليف قائم داخل محافظة مدير التوجيه */
  async updateAssignment(
    actor: SupervisionAuthenticatedActor,
    assignmentUuid: string,
    dto: UpdateSupervisorAssignmentDto,
  ) {
    const provinceId = this.requireProvinceId(actor);

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM supervisor_assignments WHERE uuid = ${assignmentUuid} AND province_id = ${provinceId} FOR UPDATE`;

      const existing = await tx.supervisorAssignment.findFirst({
        where: { uuid: assignmentUuid, provinceId },
        include: {
          districts: { select: { districtId: true } },
          schools: { include: { school: { select: { uuid: true } } } },
          subjectDictionaries: { select: { subjectDictionaryId: true } },
          teachers: {
            include: { teacher: { select: { user: { select: { uuid: true } } } } },
          },
        },
      });
      if (!existing) {
        throw new NotFoundException({
          errorCode: 'RESOURCE_NOT_FOUND',
          message: SUPERVISION_NOT_FOUND_MESSAGE,
        });
      }
      if (existing.status !== 'ACTIVE') {
        throw new BadRequestException({
          errorCode: 'ASSIGNMENT_NOT_ACTIVE',
          message: 'لا يمكن تعديل تكليف منتهٍ أو مسحوب',
        });
      }

      const mergedGeoMode = dto.geoScopeMode ?? existing.geoScopeMode;
      const mergedSubjMode = dto.subjectScopeMode ?? existing.subjectScopeMode;
      const mergedTeacherMode = dto.teacherScopeMode ?? existing.teacherScopeMode;

      const resolved = await this.validateAndResolveAssignmentPayload(
        provinceId,
        {
          geoScopeMode: mergedGeoMode,
          districtIds:
            dto.districtIds !== undefined
              ? dto.districtIds
              : mergedGeoMode === 'SELECTED_DISTRICTS'
                ? existing.districts.map((d) => d.districtId)
                : [],
          schoolUuids:
            dto.schoolUuids !== undefined
              ? dto.schoolUuids
              : mergedGeoMode === 'SELECTED_SCHOOLS'
                ? existing.schools.map((s) => s.school.uuid)
                : [],
          subjectScopeMode: mergedSubjMode,
          subjectDictionaryIds:
            dto.subjectDictionaryIds !== undefined
              ? dto.subjectDictionaryIds
              : mergedSubjMode === 'SELECTED_SUBJECTS'
                ? existing.subjectDictionaries.map((s) => s.subjectDictionaryId)
                : [],
          teacherScopeMode: mergedTeacherMode,
          teacherUuids:
            dto.teacherUuids !== undefined
              ? dto.teacherUuids
              : mergedTeacherMode === 'SELECTED_TEACHERS'
                ? existing.teachers.map((t) => t.teacher.user.uuid)
                : [],
          effectiveFrom: dto.effectiveFrom
            ? new Date(dto.effectiveFrom)
            : existing.effectiveFrom,
          effectiveTo:
            dto.effectiveTo !== undefined
              ? dto.effectiveTo
                ? new Date(dto.effectiveTo)
                : null
              : existing.effectiveTo,
          notes: dto.notes !== undefined ? dto.notes : existing.notes,
        },
        tx,
      );

      await tx.supervisorAssignmentDistrict.deleteMany({
        where: { assignmentId: existing.id },
      });
      await tx.supervisorAssignmentSchool.deleteMany({
        where: { assignmentId: existing.id },
      });
      await tx.supervisorAssignmentSubject.deleteMany({
        where: { assignmentId: existing.id },
      });
      await tx.supervisorAssignmentTeacher.deleteMany({
        where: { assignmentId: existing.id },
      });

      const next = await tx.supervisorAssignment.update({
        where: { id: existing.id },
        data: {
          geoScopeMode: resolved.geoScopeMode,
          subjectScopeMode: resolved.subjectScopeMode,
          teacherScopeMode: resolved.teacherScopeMode,
          effectiveFrom: resolved.effectiveFrom,
          effectiveTo: resolved.effectiveTo,
          notes: resolved.notes,
          districts:
            resolved.districtIds.length > 0
              ? { create: resolved.districtIds.map((districtId) => ({ districtId })) }
              : undefined,
          schools:
            resolved.schoolIds.length > 0
              ? { create: resolved.schoolIds.map((schoolId) => ({ schoolId })) }
              : undefined,
          subjectDictionaries:
            resolved.subjectDictionaryIds.length > 0
              ? {
                  create: resolved.subjectDictionaryIds.map((subjectDictionaryId) => ({
                    subjectDictionaryId,
                  })),
                }
              : undefined,
          teachers:
            resolved.teacherUserIds.length > 0
              ? { create: resolved.teacherUserIds.map((teacherUserId) => ({ teacherUserId })) }
              : undefined,
        },
        include: {
          districts: { include: { district: { select: { id: true, name: true } } } },
          schools: {
            include: {
              school: { select: { uuid: true, name: true, displayName: true } },
            },
          },
          subjectDictionaries: {
            include: {
              subjectDictionary: { select: { id: true, defaultName: true, code: true } },
            },
          },
          teachers: {
            include: {
              teacher: {
                select: { user: { select: { uuid: true, name: true, schoolId: true } } },
              },
            },
          },
        },
      });

      await this.audit.recordTx(tx, {
        actorType: 'SUPERVISION_USER',
        actorId: actor.userId,
        actorRoleAtEvent: 'PROVINCE_GUIDANCE_DIRECTOR',
        action: 'ASSIGNMENT_UPDATED',
        targetType: 'SUPERVISOR_ASSIGNMENT',
        targetId: existing.uuid,
        provinceId,
        result: 'SUCCESS',
        beforeSafe: {
          geoScopeMode: existing.geoScopeMode,
          subjectScopeMode: existing.subjectScopeMode,
          teacherScopeMode: existing.teacherScopeMode,
          districtIds: existing.districts.map((d) => d.districtId),
          subjectDictionaryIds: existing.subjectDictionaries.map(
            (s) => s.subjectDictionaryId,
          ),
          effectiveFrom: existing.effectiveFrom.toISOString(),
          effectiveTo: existing.effectiveTo?.toISOString() ?? null,
        },
        afterSafe: {
          geoScopeMode: next.geoScopeMode,
          subjectScopeMode: next.subjectScopeMode,
          teacherScopeMode: next.teacherScopeMode,
          districtIds: resolved.districtIds,
          schoolIds: resolved.schoolIds,
          subjectDictionaryIds: resolved.subjectDictionaryIds,
          teacherUserIds: resolved.teacherUserIds,
          effectiveFrom: next.effectiveFrom.toISOString(),
          effectiveTo: next.effectiveTo?.toISOString() ?? null,
        },
      });

      return next;
    });

    return { data: this.serializeAssignment(updated) };
  }

  /** إنهاء تكليف (status = ENDED) */
  async endAssignment(
    actor: SupervisionAuthenticatedActor,
    assignmentUuid: string,
  ) {
    const provinceId = this.requireProvinceId(actor);
    const now = new Date();

    const updated = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.supervisorAssignment.findFirst({
        where: { uuid: assignmentUuid, provinceId },
        select: { id: true, uuid: true, status: true, effectiveFrom: true },
      });
      if (!existing) {
        throw new NotFoundException({
          errorCode: 'RESOURCE_NOT_FOUND',
          message: SUPERVISION_NOT_FOUND_MESSAGE,
        });
      }
      if (existing.status !== 'ACTIVE') {
        throw new BadRequestException({
          errorCode: 'ASSIGNMENT_NOT_ACTIVE',
          message: 'التكليف غير نشط بالفعل',
        });
      }

      const endTs =
        now > existing.effectiveFrom
          ? now
          : new Date(existing.effectiveFrom.getTime() + 1000);

      const next = await tx.supervisorAssignment.update({
        where: { id: existing.id },
        data: { status: 'ENDED', effectiveTo: endTs },
        select: { uuid: true, status: true, effectiveTo: true },
      });

      await this.audit.recordTx(tx, {
        actorType: 'SUPERVISION_USER',
        actorId: actor.userId,
        actorRoleAtEvent: 'PROVINCE_GUIDANCE_DIRECTOR',
        action: 'ASSIGNMENT_ENDED',
        targetType: 'SUPERVISOR_ASSIGNMENT',
        targetId: existing.uuid,
        provinceId,
        result: 'SUCCESS',
        beforeSafe: { status: existing.status },
        afterSafe: { status: next.status, effectiveTo: next.effectiveTo?.toISOString() },
      });

      return next;
    });

    return {
      data: {
        assignmentUuid: updated.uuid,
        status: updated.status,
        effectiveTo: updated.effectiveTo?.toISOString() ?? null,
      },
    };
  }

  /** سحب فوري للتكليف + إبطال جلسات الموجه إذا لم يبقَ له أي تكليف نشط */
  async revokeAssignment(
    actor: SupervisionAuthenticatedActor,
    assignmentUuid: string,
  ) {
    const provinceId = this.requireProvinceId(actor);
    const now = new Date();

    const result = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.supervisorAssignment.findFirst({
        where: { uuid: assignmentUuid, provinceId },
        select: {
          id: true,
          uuid: true,
          status: true,
          supervisorUserId: true,
          effectiveFrom: true,
        },
      });
      if (!existing) {
        throw new NotFoundException({
          errorCode: 'RESOURCE_NOT_FOUND',
          message: SUPERVISION_NOT_FOUND_MESSAGE,
        });
      }
      if (existing.status === 'REVOKED') {
        throw new BadRequestException({
          errorCode: 'ASSIGNMENT_ALREADY_REVOKED',
          message: 'تم سحب هذا التكليف مسبقاً',
        });
      }

      const endTs =
        now > existing.effectiveFrom
          ? now
          : new Date(existing.effectiveFrom.getTime() + 1000);

      const next = await tx.supervisorAssignment.update({
        where: { id: existing.id },
        data: { status: 'REVOKED', effectiveTo: endTs },
        select: { uuid: true, status: true, effectiveTo: true },
      });

      // فحص إن كان بقي للموجه أي تكليف نشط سارٍ
      const remainingActiveCount = await tx.supervisorAssignment.count({
        where: {
          supervisorUserId: existing.supervisorUserId,
          provinceId,
          status: 'ACTIVE',
          effectiveFrom: { lte: now },
          OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
        },
      });

      let sessionsRevokedCount = 0;
      if (remainingActiveCount === 0) {
        const rev = await tx.supervisionAuthSession.updateMany({
          where: {
            accountKind: 'OFFICIAL',
            supervisionUserId: existing.supervisorUserId,
            revokedAt: null,
          },
          data: { revokedAt: now, revokeReason: 'ADMIN_REVOKE' },
        });
        sessionsRevokedCount = rev.count;
      }

      await this.audit.recordTx(tx, {
        actorType: 'SUPERVISION_USER',
        actorId: actor.userId,
        actorRoleAtEvent: 'PROVINCE_GUIDANCE_DIRECTOR',
        action: 'ASSIGNMENT_REVOKED',
        targetType: 'SUPERVISOR_ASSIGNMENT',
        targetId: existing.uuid,
        provinceId,
        result: 'SUCCESS',
        beforeSafe: { status: existing.status },
        afterSafe: {
          status: next.status,
          remainingActiveCount,
          sessionsRevokedCount,
        },
      });

      return { next, remainingActiveCount, sessionsRevokedCount };
    });

    return {
      data: {
        assignmentUuid: result.next.uuid,
        status: result.next.status,
        effectiveTo: result.next.effectiveTo?.toISOString() ?? null,
        remainingActiveAssignmentsCount: result.remainingActiveCount,
        sessionsRevokedCount: result.sessionsRevokedCount,
      },
    };
  }

  /** قراءة سجل تدقيق عمليات التوجيه في محافظة مدير التوجيه */
  async listGuidanceAuditEvents(
    actor: SupervisionAuthenticatedActor,
    query: ListGuidanceAuditQueryDto,
  ) {
    const provinceId = this.requireProvinceId(actor);
    if (query.action && !GUIDANCE_AUDIT_ACTIONS.includes(query.action)) {
      throw new BadRequestException({
        errorCode: 'INVALID_AUDIT_ACTION',
        message: 'نوع حدث التدقيق غير مسموح في سجل التوجيه',
      });
    }

    const res = await this.audit.listEvents({
      provinceId,
      ...(query.action
        ? { action: query.action }
        : { actions: GUIDANCE_AUDIT_ACTIONS }),
      ...(query.supervisorUuid ? { targetId: query.supervisorUuid } : {}),
      ...(query.dateFrom ? { dateFrom: new Date(query.dateFrom) } : {}),
      ...(query.dateTo ? { dateTo: new Date(query.dateTo) } : {}),
      page: query.page,
      limit: query.limit,
    });

    return {
      data: { items: res.items },
      meta: { pagination: res.pagination },
    };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // التحقق الصارم من حمولة التكليف (API Contracts v1.5 §7.1)
  // ───────────────────────────────────────────────────────────────────────────
  private async validateAndResolveAssignmentPayload(
    provinceId: number,
    input: {
      geoScopeMode: 'SELECTED_DISTRICTS' | 'SELECTED_SCHOOLS';
      districtIds: number[];
      schoolUuids: string[];
      subjectScopeMode: 'ALL_SUBJECTS' | 'SELECTED_SUBJECTS';
      subjectDictionaryIds: number[];
      teacherScopeMode: 'ALL_TEACHERS' | 'SELECTED_TEACHERS';
      teacherUuids: string[];
      effectiveFrom: Date;
      effectiveTo: Date | null;
      notes: string | null;
    },
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ) {
    if (Number.isNaN(input.effectiveFrom.getTime())) {
      throw new BadRequestException('effectiveFrom غير صالح');
    }
    if (input.effectiveTo) {
      if (
        Number.isNaN(input.effectiveTo.getTime()) ||
        input.effectiveTo <= input.effectiveFrom
      ) {
        throw new BadRequestException({
          errorCode: 'INVALID_ASSIGNMENT_DATES',
          message: 'يجب أن يكون effectiveTo أكبر من effectiveFrom',
        });
      }
    }

    let districtIds: number[] = [];
    let schoolIds: number[] = [];
    let allowedSchoolIdsForTeachers: Set<number>;

    if (input.geoScopeMode === 'SELECTED_DISTRICTS') {
      if (input.districtIds.length === 0 || input.schoolUuids.length > 0) {
        throw new BadRequestException({
          errorCode: 'INVALID_GEO_SCOPE',
          message:
            'عند SELECTED_DISTRICTS يجب تمرير districtIds غير فارغة وترك schoolUuids فارغة',
        });
      }
      const districts = await db.district.findMany({
        where: { id: { in: input.districtIds }, provinceId },
        select: { id: true },
      });
      if (districts.length !== input.districtIds.length) {
        throw new NotFoundException({
          errorCode: 'RESOURCE_NOT_FOUND',
          message: SUPERVISION_NOT_FOUND_MESSAGE,
        });
      }
      districtIds = districts.map((d) => d.id);
      const schoolsInDistricts = await db.school.findMany({
        where: {
          districtId: { in: districtIds },
          isDeleted: false,
          isActive: true,
          isExcludedFromSupervision: false,
        },
        select: { id: true },
      });
      allowedSchoolIdsForTeachers = new Set(schoolsInDistricts.map((s) => s.id));
    } else {
      if (input.schoolUuids.length === 0 || input.districtIds.length > 0) {
        throw new BadRequestException({
          errorCode: 'INVALID_GEO_SCOPE',
          message:
            'عند SELECTED_SCHOOLS يجب تمرير schoolUuids غير فارغة وترك districtIds فارغة',
        });
      }
      const schools = await db.school.findMany({
        where: {
          uuid: { in: input.schoolUuids },
          isDeleted: false,
          isActive: true,
          isExcludedFromSupervision: false,
          districtRef: { provinceId },
        },
        select: { id: true },
      });
      if (schools.length !== input.schoolUuids.length) {
        throw new NotFoundException({
          errorCode: 'RESOURCE_NOT_FOUND',
          message: SUPERVISION_NOT_FOUND_MESSAGE,
        });
      }
      schoolIds = schools.map((s) => s.id);
      allowedSchoolIdsForTeachers = new Set(schoolIds);
    }

    let subjectDictionaryIds: number[] = [];
    if (input.subjectScopeMode === 'SELECTED_SUBJECTS') {
      if (input.subjectDictionaryIds.length === 0) {
        throw new BadRequestException({
          errorCode: 'INVALID_SUBJECT_SCOPE',
          message: 'عند SELECTED_SUBJECTS يجب تمرير مادة واحدة على الأقل',
        });
      }
      const dicts = await db.subjectDictionary.findMany({
        where: { id: { in: input.subjectDictionaryIds }, isDeleted: false },
        select: { id: true },
      });
      if (dicts.length !== input.subjectDictionaryIds.length) {
        throw new BadRequestException({
          errorCode: 'SUBJECT_DICTIONARY_NOT_FOUND',
          message: 'بعض معرفات القاموس الموحد للمواد غير موجودة',
        });
      }
      subjectDictionaryIds = dicts.map((d) => d.id);
    } else if (input.subjectDictionaryIds.length > 0) {
      throw new BadRequestException({
        errorCode: 'INVALID_SUBJECT_SCOPE',
        message: 'عند ALL_SUBJECTS يجب ترك subjectDictionaryIds فارغة',
      });
    }

    let teacherUserIds: number[] = [];
    if (input.teacherScopeMode === 'SELECTED_TEACHERS') {
      if (input.teacherUuids.length === 0) {
        throw new BadRequestException({
          errorCode: 'INVALID_TEACHER_SCOPE',
          message: 'عند SELECTED_TEACHERS يجب تمرير معلم واحد على الأقل',
        });
      }
      const teachers = await db.user.findMany({
        where: {
          uuid: { in: input.teacherUuids },
          isDeleted: false,
          isActive: true,
          teacher: { isNot: null },
        },
        select: { id: true, schoolId: true },
      });
      if (
        teachers.length !== input.teacherUuids.length ||
        teachers.some(
          (t) =>
            t.schoolId === null || !allowedSchoolIdsForTeachers.has(t.schoolId),
        )
      ) {
        throw new BadRequestException({
          errorCode: 'TEACHER_OUTSIDE_ASSIGNMENT_GEO_SCOPE',
          message: 'يجب أن ينتمي كل معلم مختار لمدرسة تقع داخل النطاق الجغرافي للتكليف نفسه',
        });
      }
      teacherUserIds = teachers.map((t) => t.id);
    } else if (input.teacherUuids.length > 0) {
      throw new BadRequestException({
        errorCode: 'INVALID_TEACHER_SCOPE',
        message: 'عند ALL_TEACHERS يجب ترك teacherUuids فارغة',
      });
    }

    return {
      geoScopeMode: input.geoScopeMode,
      districtIds,
      schoolIds,
      subjectScopeMode: input.subjectScopeMode,
      subjectDictionaryIds,
      teacherScopeMode: input.teacherScopeMode,
      teacherUserIds,
      effectiveFrom: input.effectiveFrom,
      effectiveTo: input.effectiveTo,
      notes: input.notes,
    };
  }

  private serializeAssignment(a: any) {
    return {
      assignmentUuid: a.uuid,
      status: a.status,
      geoScopeMode: a.geoScopeMode,
      subjectScopeMode: a.subjectScopeMode,
      teacherScopeMode: a.teacherScopeMode,
      effectiveFrom: a.effectiveFrom.toISOString(),
      effectiveTo: a.effectiveTo?.toISOString() ?? null,
      notes: a.notes ?? null,
      districts: (a.districts ?? []).map((d: any) => ({
        id: d.district.id,
        name: d.district.name,
      })),
      schools: (a.schools ?? []).map((s: any) => ({
        schoolUuid: s.school.uuid,
        name: s.school.displayName || s.school.name,
      })),
      subjects: (a.subjectDictionaries ?? []).map((s: any) => ({
        subjectDictionaryId: s.subjectDictionary.id,
        code: s.subjectDictionary.code,
        name: s.subjectDictionary.defaultName,
      })),
      teachers: (a.teachers ?? []).map((t: any) => ({
        teacherUuid: t.teacher.user.uuid,
        name: t.teacher.user.name,
      })),
      createdAt: a.createdAt.toISOString(),
      updatedAt: a.updatedAt.toISOString(),
    };
  }
}
