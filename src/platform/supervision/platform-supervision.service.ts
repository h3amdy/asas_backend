// src/platform/supervision/platform-supervision.service.ts
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { randomBytes } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { SupervisionAuditService } from '../../supervision/audit/supervision-audit.service';
import { CreateSupervisionUserDto } from './dto/create-supervision-user.dto';
import { ResetSupervisionUserPasswordDto } from './dto/reset-supervision-user-password.dto';
import { UpdateSupervisionUserDto } from './dto/update-supervision-user.dto';
import { UpdateSchoolSupervisionProfileDto } from './dto/update-school-supervision-profile.dto';
import { SupervisionRole, UserType } from '@prisma/client';
import { mapSchoolSectorToEducationType } from '../../owner/schools/school-sector.util';

function generateStrongTempPassword(): string {
  const alphabet =
    'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%';
  const bytes = randomBytes(12);
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

@Injectable()
export class PlatformSupervisionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: SupervisionAuditService,
  ) {}

  private async resolvePlatformAdminId(platformUserUuid: string): Promise<number> {
    const admin = await this.prisma.platformUser.findUnique({
      where: { uuid: platformUserUuid },
      select: { id: true, isDeleted: true, isActive: true },
    });
    if (!admin || admin.isDeleted || !admin.isActive) {
      throw new NotFoundException('حساب مدير المنصة غير متاح');
    }
    return admin.id;
  }

  private async validateRoleAndGeo(
    role: SupervisionRole,
    provinceId: number,
    districtId: number | null | undefined,
  ): Promise<number | null> {
    const province = await this.prisma.province.findUnique({
      where: { id: provinceId },
      select: { id: true },
    });
    if (!province) {
      throw new BadRequestException('المحافظة المحددة غير موجودة');
    }

    if (role === 'DISTRICT_REPORT_VIEWER') {
      if (!districtId) {
        throw new BadRequestException(
          'يجب تحديد المديرية عند إنشاء دور مسؤول المديرية',
        );
      }
      const district = await this.prisma.district.findUnique({
        where: { id: districtId },
        select: { id: true, provinceId: true },
      });
      if (!district || district.provinceId !== provinceId) {
        throw new BadRequestException(
          'المديرية المحددة غير تابعة للمحافظة المختارة',
        );
      }
      return district.id;
    }

    if (districtId !== undefined && districtId !== null) {
      throw new BadRequestException(
        'لا يجوز تعيين مديرية لدور على مستوى المحافظة أو الموجه (يُحدد نطاق الموجه عبر التكليفات)',
      );
    }
    return null;
  }

  async listUsers(query: {
    provinceId?: number;
    role?: SupervisionRole;
    search?: string;
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(100, Math.max(1, query.limit ?? 25));
    const trimmedSearch = query.search?.trim();
    const where = {
      isDeleted: false,
      ...(query.provinceId ? { provinceId: query.provinceId } : {}),
      ...(query.role ? { role: query.role } : {}),
      ...(trimmedSearch
        ? {
            OR: [
              { name: { contains: trimmedSearch, mode: 'insensitive' as const } },
              {
                username: {
                  contains: trimmedSearch,
                  mode: 'insensitive' as const,
                },
              },
              {
                jobTitle: {
                  contains: trimmedSearch,
                  mode: 'insensitive' as const,
                },
              },
              { phone: { contains: trimmedSearch, mode: 'insensitive' as const } },
              { email: { contains: trimmedSearch, mode: 'insensitive' as const } },
            ],
          }
        : {}),
    };

    const now = new Date();
    const [total, rawItems] = await Promise.all([
      this.prisma.supervisionUser.count({ where }),
      this.prisma.supervisionUser.findMany({
        where,
        select: {
          uuid: true,
          username: true,
          name: true,
          jobTitle: true,
          role: true,
          email: true,
          phone: true,
          isActive: true,
          mustChangePassword: true,
          lastLoginAt: true,
          createdAt: true,
          province: { select: { id: true, name: true } },
          district: { select: { id: true, name: true } },
          assignments: {
            where: {
              status: 'ACTIVE',
              effectiveFrom: { lte: now },
              OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
            },
            select: { id: true },
          },
        },
        orderBy: [{ createdAt: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    const items = rawItems.map(({ assignments, ...user }) => {
      const activeAssignmentsCount = assignments.length;
      const assignmentStatus:
        | 'NOT_APPLICABLE'
        | 'AWAITING_ASSIGNMENT'
        | 'ASSIGNED' =
        user.role !== 'SUPERVISOR'
          ? 'NOT_APPLICABLE'
          : activeAssignmentsCount > 0
            ? 'ASSIGNED'
            : 'AWAITING_ASSIGNMENT';
      return {
        ...user,
        activeAssignmentsCount,
        assignmentStatus,
      };
    });

    return {
      items,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  async createUser(
    platformUserUuid: string,
    dto: CreateSupervisionUserDto,
    requestId?: string,
  ) {
    const adminId = await this.resolvePlatformAdminId(platformUserUuid);
    const normalizedDistrictId = await this.validateRoleAndGeo(
      dto.role,
      dto.provinceId,
      dto.districtId,
    );

    const username = dto.username.trim();
    const email = dto.email?.trim() || null;

    const existing = await this.prisma.supervisionUser.findFirst({
      where: {
        OR: [
          { username: { equals: username, mode: 'insensitive' } },
          ...(email
            ? [{ email: { equals: email, mode: 'insensitive' as const } }]
            : []),
        ],
      },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictException('اسم المستخدم أو البريد الإلكتروني مستخدم مسبقاً');
    }

    const tempPassword =
      dto.initialPassword?.trim() || generateStrongTempPassword();
    const passwordHash = await bcrypt.hash(tempPassword, 10);

    const created = await this.prisma.$transaction(async (tx) => {
      const user = await tx.supervisionUser.create({
        data: {
          username,
          name: dto.name.trim(),
          jobTitle: dto.jobTitle.trim(),
          role: dto.role,
          provinceId: dto.provinceId,
          districtId: normalizedDistrictId,
          email,
          phone: dto.phone?.trim() || null,
          passwordHash,
          mustChangePassword: true,
          createdByPlatformId: adminId,
        },
        include: {
          province: { select: { id: true, name: true } },
          district: { select: { id: true, name: true } },
        },
      });

      await this.audit.recordTx(tx, {
        actorType: 'PLATFORM_ADMIN',
        actorId: adminId,
        action: 'SUPERVISION_USER_CREATED',
        targetType: 'SUPERVISION_USER',
        targetId: user.uuid,
        provinceId: user.provinceId,
        districtId: user.districtId,
        result: 'SUCCESS',
        requestId,
        afterSafe: {
          username: user.username,
          name: user.name,
          jobTitle: user.jobTitle,
          role: user.role,
          provinceId: user.provinceId,
          districtId: user.districtId,
          mustChangePassword: true,
        },
      });

      return user;
    });

    return {
      user: {
        uuid: created.uuid,
        username: created.username,
        name: created.name,
        jobTitle: created.jobTitle,
        role: created.role,
        email: created.email,
        phone: created.phone,
        isActive: created.isActive,
        mustChangePassword: created.mustChangePassword,
        province: created.province,
        district: created.district,
      },
      // تُعاد كلمة المرور المؤقتة مرة واحدة فقط مع Cache-Control: no-store ولا تُحفظ في سجل التدقيق
      temporaryPassword: tempPassword,
    };
  }

  async updateUser(
    platformUserUuid: string,
    targetUuid: string,
    dto: UpdateSupervisionUserDto,
    requestId?: string,
  ) {
    const adminId = await this.resolvePlatformAdminId(platformUserUuid);
    const existing = await this.prisma.supervisionUser.findUnique({
      where: { uuid: targetUuid },
    });
    if (!existing || existing.isDeleted) {
      throw new NotFoundException('الحساب الإشرافي غير موجود');
    }

    const nextRole = dto.role ?? existing.role;
    const nextProvinceId = dto.provinceId ?? existing.provinceId;
    const nextDistrictInput =
      dto.districtId !== undefined
        ? dto.districtId
        : nextRole === 'DISTRICT_REPORT_VIEWER'
          ? existing.districtId
          : null;

    const normalizedDistrictId = await this.validateRoleAndGeo(
      nextRole,
      nextProvinceId,
      nextDistrictInput,
    );

    const nextIsActive = dto.isActive ?? existing.isActive;
    const scopeOrStatusChanged =
      nextRole !== existing.role ||
      nextProvinceId !== existing.provinceId ||
      normalizedDistrictId !== existing.districtId ||
      nextIsActive !== existing.isActive;

    const now = new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      const user = await tx.supervisionUser.update({
        where: { id: existing.id },
        data: {
          ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
          ...(dto.jobTitle !== undefined
            ? { jobTitle: dto.jobTitle.trim() }
            : {}),
          ...(dto.email !== undefined
            ? { email: dto.email ? dto.email.trim() : null }
            : {}),
          ...(dto.phone !== undefined
            ? { phone: dto.phone ? dto.phone.trim() : null }
            : {}),
          role: nextRole,
          provinceId: nextProvinceId,
          districtId: normalizedDistrictId,
          isActive: nextIsActive,
          ...(scopeOrStatusChanged
            ? { authorizationVersion: { increment: 1 } }
            : {}),
        },
        include: {
          province: { select: { id: true, name: true } },
          district: { select: { id: true, name: true } },
        },
      });

      let sessionsRevokedCount = 0;
      if (scopeOrStatusChanged) {
        const revoked = await tx.supervisionAuthSession.updateMany({
          where: { supervisionUserId: existing.id, revokedAt: null },
          data: { revokedAt: now, revokeReason: 'ADMIN_REVOKE' },
        });
        sessionsRevokedCount = revoked.count;
      }

      await this.audit.recordTx(tx, {
        actorType: 'PLATFORM_ADMIN',
        actorId: adminId,
        action: 'SUPERVISION_USER_UPDATED',
        targetType: 'SUPERVISION_USER',
        targetId: user.uuid,
        provinceId: user.provinceId,
        districtId: user.districtId,
        result: 'SUCCESS',
        requestId,
        beforeSafe: {
          name: existing.name,
          jobTitle: existing.jobTitle,
          role: existing.role,
          provinceId: existing.provinceId,
          districtId: existing.districtId,
          isActive: existing.isActive,
        },
        afterSafe: {
          name: user.name,
          jobTitle: user.jobTitle,
          role: user.role,
          provinceId: user.provinceId,
          districtId: user.districtId,
          isActive: user.isActive,
          sessionsRevokedCount,
        },
      });

      return user;
    });

    return {
      uuid: updated.uuid,
      username: updated.username,
      name: updated.name,
      jobTitle: updated.jobTitle,
      role: updated.role,
      email: updated.email,
      phone: updated.phone,
      isActive: updated.isActive,
      authorizationVersion: updated.authorizationVersion,
      province: updated.province,
      district: updated.district,
    };
  }

  async resetUserPassword(
    platformUserUuid: string,
    targetUuid: string,
    dto?: ResetSupervisionUserPasswordDto,
    requestId?: string,
  ) {
    const adminId = await this.resolvePlatformAdminId(platformUserUuid);
    const existing = await this.prisma.supervisionUser.findUnique({
      where: { uuid: targetUuid },
    });
    if (!existing || existing.isDeleted) {
      throw new NotFoundException('الحساب الإشرافي غير موجود');
    }

    const customPassword = dto?.initialPassword?.trim() || '';
    const tempPassword = customPassword || generateStrongTempPassword();
    const passwordHash = await bcrypt.hash(tempPassword, 10);
    const now = new Date();

    const { user, sessionsRevokedCount } = await this.prisma.$transaction(
      async (tx) => {
        const updatedUser = await tx.supervisionUser.update({
          where: { id: existing.id },
          data: {
            passwordHash,
            mustChangePassword: true,
            authorizationVersion: { increment: 1 },
          },
          include: {
            province: { select: { id: true, name: true } },
            district: { select: { id: true, name: true } },
          },
        });

        const revoked = await tx.supervisionAuthSession.updateMany({
          where: { supervisionUserId: existing.id, revokedAt: null },
          data: { revokedAt: now, revokeReason: 'PASSWORD_CHANGED' },
        });

        await this.audit.recordTx(tx, {
          actorType: 'PLATFORM_ADMIN',
          actorId: adminId,
          action: 'SUPERVISION_USER_PASSWORD_RESET',
          targetType: 'SUPERVISION_USER',
          targetId: updatedUser.uuid,
          provinceId: updatedUser.provinceId,
          districtId: updatedUser.districtId,
          result: 'SUCCESS',
          requestId,
          afterSafe: {
            username: updatedUser.username,
            role: updatedUser.role,
            mustChangePassword: true,
            sessionsRevokedCount: revoked.count,
            generatedAutomatically: customPassword.length === 0,
          },
        });

        return { user: updatedUser, sessionsRevokedCount: revoked.count };
      },
    );

    return {
      user: {
        uuid: user.uuid,
        username: user.username,
        name: user.name,
        jobTitle: user.jobTitle,
        role: user.role,
        email: user.email,
        phone: user.phone,
        isActive: user.isActive,
        mustChangePassword: user.mustChangePassword,
        province: user.province,
        district: user.district,
      },
      // تُعاد كلمة المرور المؤقتة مرة واحدة فقط مع Cache-Control: no-store ولا تُحفظ في سجل التدقيق
      temporaryPassword: tempPassword,
      mustChangePassword: true,
      sessionsRevokedCount,
    };
  }

  async getGeography() {
    const provinces = await this.prisma.province.findMany({
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        districts: {
          orderBy: { name: 'asc' },
          select: { id: true, name: true },
        },
      },
    });
    return { provinces };
  }

  private async computeSchoolReadiness(
    schoolId: number,
    effectiveDistrictId: number | null,
    effectiveSector: string | null,
  ) {
    const [
      totalStudentAccounts,
      activeEnrolledStudentsCount,
      loggedInStudents,
      activeAdminCount,
      activeTeachersCount,
      subjectDictionaryTotal,
      subjectDictionaryLinked,
    ] = await Promise.all([
      this.prisma.user.count({
        where: {
          schoolId,
          userType: UserType.STUDENT,
          isDeleted: false,
          isActive: true,
        },
      }),
      this.prisma.studentEnrollment.count({
        where: {
          isDeleted: false,
          status: 'ACTIVE',
          year: { schoolId, isCurrent: true },
          student: {
            user: {
              schoolId,
              userType: UserType.STUDENT,
              isDeleted: false,
              isActive: true,
            },
          },
        },
      }),
      this.prisma.user.count({
        where: {
          schoolId,
          userType: UserType.STUDENT,
          isDeleted: false,
          isActive: true,
          lastLoginAt: { not: null },
        },
      }),
      this.prisma.user.count({
        where: {
          schoolId,
          userType: UserType.ADMIN,
          isDeleted: false,
          isActive: true,
        },
      }),
      this.prisma.user.count({
        where: {
          schoolId,
          userType: UserType.TEACHER,
          isDeleted: false,
          isActive: true,
        },
      }),
      this.prisma.subject.count({
        where: { schoolId, isDeleted: false },
      }),
      this.prisma.subject.count({
        where: { schoolId, isDeleted: false, dictionaryId: { not: null } },
      }),
    ]);

    const districtLinked = effectiveDistrictId !== null;
    const sectorSet = effectiveSector !== null;
    const hasActivePrincipal = activeAdminCount >= 1;
    const hasActiveStudents = totalStudentAccounts >= 1;
    const unenrolledStudentAccounts = Math.max(
      0,
      totalStudentAccounts - activeEnrolledStudentsCount,
    );
    const enrollmentCoveragePercent =
      totalStudentAccounts === 0
        ? 0
        : Math.round(
            (activeEnrolledStudentsCount / totalStudentAccounts) * 1000,
          ) / 10;
    const requiredEnrollmentCoveragePercent = null;
    const fullEnrollmentCoverage =
      hasActiveStudents &&
      activeEnrolledStudentsCount === totalStudentAccounts;

    // الشروط الإلزامية لاعتماد تسليم حسابات الطلاب (studentAccountsReadyAt) فقط:
    // وجود حسابات طلاب نشطين مُعدّة للتسليم + إقرار صريح بالتسليم (confirmCredentialsDelivered=true).
    // أما المديرية والقطاع والمدير ونسبة تغطية القيد فتُعرض كمؤشرات مستقلة لملف المدرسة ولا تمنع اعتماد التسليم.
    const missingPrerequisites: string[] = [];
    if (!hasActiveStudents) {
      missingPrerequisites.push(
        'إنشاء حسابات طلاب نشطين في المدرسة قبل اعتماد التسليم',
      );
    }

    const warnings: string[] = [];
    if (hasActiveStudents && !fullEnrollmentCoverage) {
      warnings.push(
        `تغطية قيد الطلاب في شعب السنة الحالية غير مكتملة: ${activeEnrolledStudentsCount} / ${totalStudentAccounts} (${enrollmentCoveragePercent}% — متبقي ${unenrolledStudentAccounts} دون قيد). هذا تحذير معلوماتي يُوثَّق في التدقيق ولا يمنع اعتماد تسليم الحسابات.`,
      );
    }

    const eligibleForApproval = missingPrerequisites.length === 0;

    return {
      totalStudentAccounts,
      activeEnrolledStudentsCount,
      unenrolledStudentAccounts,
      enrollmentCoveragePercent,
      requiredEnrollmentCoveragePercent,
      loggedInStudents,
      activeAdminCount,
      activeTeachersCount,
      subjectDictionaryTotal,
      subjectDictionaryLinked,
      criteria: {
        districtLinked,
        sectorSet,
        hasActivePrincipal,
        hasActiveStudents,
        fullEnrollmentCoverage,
      },
      warnings,
      eligibleForApproval,
      missingPrerequisites,
    };
  }

  async getSchoolSupervisionProfile(schoolUuid: string) {
    const school = await this.prisma.school.findUnique({
      where: { uuid: schoolUuid },
      include: {
        districtRef: {
          include: { province: { select: { id: true, name: true } } },
        },
      },
    });
    if (!school || school.isDeleted) {
      throw new NotFoundException('المدرسة غير موجودة');
    }

    const readiness = await this.computeSchoolReadiness(
      school.id,
      school.districtId,
      school.sector,
    );

    return {
      schoolUuid: school.uuid,
      schoolCode: school.schoolCode,
      name: school.name,
      provinceText: school.province,
      educationType: school.educationType,
      district: school.districtRef
        ? {
            id: school.districtRef.id,
            name: school.districtRef.name,
            province: school.districtRef.province,
          }
        : null,
      sector: school.sector,
      isExcludedFromSupervision: school.isExcludedFromSupervision,
      studentAccountsReadyAt:
        school.studentAccountsReadyAt?.toISOString() ?? null,
      readiness,
    };
  }

  async updateSchoolSupervisionProfile(
    platformUserUuid: string,
    schoolUuid: string,
    dto: UpdateSchoolSupervisionProfileDto,
    requestId?: string,
  ) {
    const adminId = await this.resolvePlatformAdminId(platformUserUuid);
    const existing = await this.prisma.school.findUnique({
      where: { uuid: schoolUuid },
      include: { districtRef: { select: { id: true, provinceId: true } } },
    });
    if (!existing || existing.isDeleted) {
      throw new NotFoundException('المدرسة غير موجودة');
    }

    let nextProvinceId = existing.districtRef?.provinceId ?? null;
    let syncedProvinceName: string | undefined;
    let syncedDistrictName: string | null | undefined;
    if (dto.districtId !== undefined) {
      if (dto.districtId === null) {
        nextProvinceId = null;
        syncedDistrictName = null;
      } else {
        const district = await this.prisma.district.findUnique({
          where: { id: dto.districtId },
          include: { province: { select: { id: true, name: true } } },
        });
        if (!district) {
          throw new BadRequestException('المديرية المحددة غير موجودة');
        }
        nextProvinceId = district.provinceId;
        syncedProvinceName = district.province.name;
        syncedDistrictName = district.name;
      }
    }

    const effectiveDistrictId =
      dto.districtId !== undefined ? dto.districtId : existing.districtId;
    const effectiveSector =
      dto.sector !== undefined ? dto.sector : existing.sector;

    // معيار اعتماد تسليم حسابات الطلاب (studentAccountsReadyAt):
    // 1) وجود حسابات طلاب نشطين مُعدّة للتسليم (totalStudentAccounts >= 1)،
    // 2) إقرار صريح بتسليم بيانات الدخول للمدرسة (confirmCredentialsDelivered=true).
    // ربط المديرية والقطاع وتغطية القيد مؤشرات مستقلة تُحفظ لقطتها في التدقيق دون أن تمنع اعتماد التسليم.
    let readinessSnapshot: Awaited<
      ReturnType<PlatformSupervisionService['computeSchoolReadiness']>
    > | null = null;
    if (
      dto.studentAccountsReadyAt !== undefined &&
      dto.studentAccountsReadyAt !== null
    ) {
      readinessSnapshot = await this.computeSchoolReadiness(
        existing.id,
        effectiveDistrictId,
        effectiveSector,
      );
      if (!readinessSnapshot.eligibleForApproval) {
        throw new BadRequestException(
          `لا يمكن اعتماد تسليم حسابات الطلاب لعدم وجود حسابات طلاب نشطين مُعدّة للتسليم في المدرسة.`,
        );
      }
      if (dto.confirmCredentialsDelivered !== true) {
        throw new BadRequestException(
          'يتطلب اعتماد تسليم حسابات الطلاب إقراراً صريحاً بتسليم بيانات الدخول للمدرسة (confirmCredentialsDelivered=true).',
        );
      }
    }

    const syncedEducationType =
      dto.sector !== undefined
        ? mapSchoolSectorToEducationType(dto.sector)
        : undefined;

    const now = new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      const school = await tx.school.update({
        where: { id: existing.id },
        data: {
          ...(dto.districtId !== undefined
            ? { districtId: dto.districtId }
            : {}),
          ...(syncedProvinceName !== undefined
            ? { province: syncedProvinceName }
            : {}),
          ...(syncedDistrictName !== undefined
            ? { district: syncedDistrictName }
            : {}),
          ...(dto.sector !== undefined ? { sector: dto.sector } : {}),
          ...(syncedEducationType !== undefined && syncedEducationType !== null
            ? { educationType: syncedEducationType }
            : {}),
          ...(dto.isExcludedFromSupervision !== undefined
            ? { isExcludedFromSupervision: dto.isExcludedFromSupervision }
            : {}),
          ...(dto.studentAccountsReadyAt !== undefined
            ? {
                studentAccountsReadyAt: dto.studentAccountsReadyAt
                  ? new Date(dto.studentAccountsReadyAt)
                  : null,
              }
            : {}),
        },
        include: {
          districtRef: {
            include: { province: { select: { id: true, name: true } } },
          },
        },
      });

      let revokedPrincipalSessions = 0;
      if (school.isExcludedFromSupervision) {
        const revoked = await tx.supervisionAuthSession.updateMany({
          where: { schoolId: school.id, revokedAt: null },
          data: { revokedAt: now, revokeReason: 'ADMIN_REVOKE' },
        });
        revokedPrincipalSessions = revoked.count;
      }

      await this.audit.recordTx(tx, {
        actorType: 'PLATFORM_ADMIN',
        actorId: adminId,
        action: 'SCHOOL_SUPERVISION_PROFILE_UPDATED',
        targetType: 'SCHOOL',
        targetId: school.uuid,
        provinceId: nextProvinceId,
        districtId: school.districtId,
        schoolId: school.id,
        result: 'SUCCESS',
        requestId,
        beforeSafe: {
          districtId: existing.districtId,
          sector: existing.sector,
          isExcludedFromSupervision: existing.isExcludedFromSupervision,
          studentAccountsReadyAt:
            existing.studentAccountsReadyAt?.toISOString() ?? null,
        },
        afterSafe: {
          districtId: school.districtId,
          sector: school.sector,
          isExcludedFromSupervision: school.isExcludedFromSupervision,
          studentAccountsReadyAt:
            school.studentAccountsReadyAt?.toISOString() ?? null,
          revokedPrincipalSessions,
          ...(readinessSnapshot
            ? {
                deliveryAttested: true,
                enrollmentCoveragePercent:
                  readinessSnapshot.enrollmentCoveragePercent,
                verifiedStudentAccounts: readinessSnapshot.totalStudentAccounts,
                verifiedEnrolledStudents:
                  readinessSnapshot.activeEnrolledStudentsCount,
                verifiedUnenrolledStudents:
                  readinessSnapshot.unenrolledStudentAccounts,
                verifiedLoggedInStudents: readinessSnapshot.loggedInStudents,
                verifiedActiveAdmins: readinessSnapshot.activeAdminCount,
                districtLinkedAtApproval:
                  readinessSnapshot.criteria.districtLinked,
                sectorSetAtApproval: readinessSnapshot.criteria.sectorSet,
              }
            : {}),
        },
      });

      return school;
    });

    const readiness =
      readinessSnapshot ??
      (await this.computeSchoolReadiness(
        updated.id,
        updated.districtId,
        updated.sector,
      ));

    return {
      schoolUuid: updated.uuid,
      schoolCode: updated.schoolCode,
      name: updated.name,
      provinceText: updated.province,
      educationType: updated.educationType,
      district: updated.districtRef
        ? {
            id: updated.districtRef.id,
            name: updated.districtRef.name,
            province: updated.districtRef.province,
          }
        : null,
      sector: updated.sector,
      isExcludedFromSupervision: updated.isExcludedFromSupervision,
      studentAccountsReadyAt:
        updated.studentAccountsReadyAt?.toISOString() ?? null,
      readiness,
    };
  }
}
