// src/owner/schools/schools.service.ts
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { UserCodeGeneratorService } from '../../common/user-code/user-code-generator.service';
import { SupervisionAuditService } from '../../supervision/audit/supervision-audit.service';
import { LoginLockoutService } from '../../school/auth/login-lockout.service';
import { Prisma, AppType, UserType } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import {
  ADMIN_MIN_PASSWORD_LENGTH,
  generateNumericTempPassword,
  normalizePasswordInput,
  validatePasswordStrength,
} from '../../common/security/password-policy.util';
import { CreateSchoolDto } from './dto/create-school.dto';
import { UpdateSchoolDto } from './dto/update-school.dto';
import { CreateSchoolManagerDto } from './dto/create-school-manager.dto';
import {
  mapEducationTypeToSchoolSector,
  mapSchoolSectorToEducationType,
} from './school-sector.util';
import {
  isReservedSchoolWebSlug,
  isValidSchoolWebSlug,
  normalizeSchoolWebSlug,
} from '../../common/school-web/school-web-slug.policy';
import { SCHOOL_AUTH_ERRORS } from '../../school/auth/constants';

@Injectable()
export class SchoolsService {
  constructor(
    private prisma: PrismaService,
    private readonly userCodeGenerator: UserCodeGeneratorService,
    private readonly supervisionAudit: SupervisionAuditService,
    @Optional() private readonly lockout?: LoginLockoutService,
  ) { }

  // ✅ (1) تم التعديل: حساب الإحصائيات للمدارس غير المحذوفة فقط
  async getStats() {
    const [total, active, inactive] = await Promise.all([
      this.prisma.school.count({
        where: { isDeleted: false }, // كان يحسب المحذوف أيضاً سابقاً
      }),
      this.prisma.school.count({
        where: { isActive: true, isDeleted: false },
      }),
      this.prisma.school.count({
        where: { isActive: false, isDeleted: false },
      }),
    ]);

    return {
      totalSchools: total,
      activeSchools: active,
      inactiveSchools: inactive,
    };
  }

  async findAll() {
    return this.prisma.school.findMany({
      where: { isDeleted: false },
      orderBy: { createdAt: 'desc' },
      include: {
        districtRef: {
          include: { province: { select: { id: true, name: true } } },
        },
      },
    });
  }

  async findByUuid(uuid: string) {
    const school = await this.prisma.school.findUnique({
      where: { uuid },
      include: {
        districtRef: {
          include: { province: { select: { id: true, name: true } } },
        },
      },
    });

    if (!school || school.isDeleted) {
      throw new NotFoundException('لم يتم العثور على المدرسة');
    }

    return school;
  }

  private async generateNextSchoolCode(): Promise<number> {
    const last = await this.prisma.school.findFirst({
      orderBy: { schoolCode: 'desc' },
      select: { schoolCode: true },
    });

    const base = last?.schoolCode ?? 1000;
    return base + 1;
  }

  async create(
    dto: CreateSchoolDto,
    platformUserUuid: string,
    requestId?: string,
  ) {
    if (!platformUserUuid || !platformUserUuid.trim()) {
      throw new BadRequestException(
        'تعذّر التحقق من هوية مدير المنصة؛ لا يمكن إنشاء مدرسة دون توثيق في سجل التدقيق.',
      );
    }

    const platformAdmin = await this.prisma.platformUser.findUnique({
      where: { uuid: platformUserUuid },
      select: { id: true, isActive: true, isDeleted: true },
    });
    if (!platformAdmin || platformAdmin.isDeleted || !platformAdmin.isActive) {
      throw new BadRequestException(
        'حساب مدير المنصة غير متاح؛ لا يمكن إنشاء مدرسة دون سجل تدقيق معتمد.',
      );
    }

    const nextCode = await this.generateNextSchoolCode();

    let resolvedProvince = dto.province ?? null;
    let resolvedProvinceId: number | null = null;
    let resolvedDistrictName: string | null = null;
    if (dto.districtId !== undefined) {
      const district = await this.prisma.district.findUnique({
        where: { id: dto.districtId },
        include: { province: { select: { id: true, name: true } } },
      });
      if (!district) {
        throw new BadRequestException('المديرية المحددة غير موجودة');
      }
      resolvedProvinceId = district.province.id;
      resolvedProvince = district.province.name;
      resolvedDistrictName = district.name;
    }

    const resolvedSector =
      dto.sector ?? mapEducationTypeToSchoolSector(dto.educationType);
    const resolvedEducationType =
      dto.educationType ?? mapSchoolSectorToEducationType(resolvedSector);

    const data: Prisma.SchoolCreateInput = {
      name: dto.name,
      displayName: dto.name, // ✅ displayName يأخذ نفس قيمة name عند الإنشاء
      appType: dto.appType as AppType,
      schoolCode: nextCode,
      phone: dto.phone ?? null,
      email: dto.email ?? null,
      address: dto.address ?? null,
      province: resolvedProvince,
      district: resolvedDistrictName,
      ...(dto.districtId !== undefined
        ? { districtRef: { connect: { id: dto.districtId } } }
        : {}),
      educationType: resolvedEducationType,
      sector: resolvedSector,
      ownerNotes: dto.ownerNotes ?? null,
      primaryColor: dto.primaryColor ?? null,
      secondaryColor: dto.secondaryColor ?? null,
      backgroundColor: dto.backgroundColor ?? null,
    };

    // معاملة ذرّية واحدة وإلزامية: إنشاء المدرسة + توثيق الحدث في سجل التدقيق دائماً (أي فشل يُلغي الإنشاء بالكامل)
    const school = await this.prisma.$transaction(async (tx) => {
      const created = await tx.school.create({
        data,
        include: {
          districtRef: {
            include: { province: { select: { id: true, name: true } } },
          },
        },
      });

      await this.supervisionAudit.recordTx(tx, {
        actorType: 'PLATFORM_ADMIN',
        actorId: platformAdmin.id,
        action: 'SCHOOL_CREATED',
        targetType: 'SCHOOL',
        targetId: created.uuid,
        provinceId: resolvedProvinceId,
        districtId: created.districtId,
        schoolId: created.id,
        result: 'SUCCESS',
        requestId,
        beforeSafe: null,
        afterSafe: {
          schoolCode: created.schoolCode,
          name: created.name,
          districtId: created.districtId,
          sector: created.sector,
          isExcludedFromSupervision: created.isExcludedFromSupervision,
          studentAccountsReadyAt: null,
        },
      });

      return created;
    });
    return school;
  }

  async update(uuid: string, dto: UpdateSchoolDto) {
    await this.ensureExists(uuid);

    // ⚠️ حقول ملف الإشراف (districtId, sector, isExcludedFromSupervision, studentAccountsReadyAt)
    // تُعدَّل حصراً في معاملة ذرّية واحدة عبر PATCH /platform/schools/:schoolUuid/supervision-profile
    // ولا يُسمح بتغييرها عبر مسار التعديل العام حتى لا يحدث حفظ مزدوج أو تفويت للتدقيق.
    const data: Prisma.SchoolUpdateInput = {
      name: dto.name,
      appType: dto.appType as AppType,
      phone: dto.phone,
      email: dto.email,
      address: dto.address,
      ownerNotes: dto.ownerNotes,
      primaryColor: dto.primaryColor,
      secondaryColor: dto.secondaryColor,
      backgroundColor: dto.backgroundColor,
    };

    return this.prisma.school.update({
      where: { uuid },
      data,
      include: {
        districtRef: {
          include: { province: { select: { id: true, name: true } } },
        },
      },
    });
  }

  async updateStatus(uuid: string, isActive: boolean) {
    await this.ensureExists(uuid);

    return this.prisma.school.update({
      where: { uuid },
      data: { isActive },
    });
  }

  /**
   * SRS-WEB-001 v1.2 §2.1:
   * تعيين/تعديل/مسح `School.webSlug` بصلاحية مدير المنصة فقط مع التحقق الكامل وتسجيل `AuditLog`.
   */
  async updateWebSlug(
    uuid: string,
    rawSlug: string | null,
    platformUserUuid: string,
    requestId?: string,
  ) {
    if (!platformUserUuid || !platformUserUuid.trim()) {
      throw new BadRequestException(
        'تعذّر التحقق من هوية مدير المنصة؛ لا يمكن تحديث النطاق الفرعي دون تدقيق.',
      );
    }

    const platformAdmin = await this.prisma.platformUser.findUnique({
      where: { uuid: platformUserUuid },
      select: { id: true, isActive: true, isDeleted: true },
    });
    if (!platformAdmin || platformAdmin.isDeleted || !platformAdmin.isActive) {
      throw new BadRequestException('حساب مدير المنصة غير متاح');
    }

    const nextSlug =
      rawSlug === null || rawSlug === undefined || rawSlug.trim() === ''
        ? null
        : normalizeSchoolWebSlug(rawSlug);

    if (nextSlug !== null) {
      if (!isValidSchoolWebSlug(nextSlug)) {
        throw new BadRequestException(SCHOOL_AUTH_ERRORS.INVALID_WEB_SLUG);
      }
      if (isReservedSchoolWebSlug(nextSlug)) {
        throw new BadRequestException(SCHOOL_AUTH_ERRORS.RESERVED_WEB_SLUG);
      }
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const school = await tx.school.findUnique({
        where: { uuid },
        select: {
          id: true,
          uuid: true,
          isActive: true,
          isDeleted: true,
          webSlug: true,
        },
      });

      if (!school || school.isDeleted) {
        throw new NotFoundException('لم يتم العثور على المدرسة');
      }

      if (nextSlug !== null && !school.isActive) {
        throw new BadRequestException(SCHOOL_AUTH_ERRORS.SCHOOL_INACTIVE);
      }

      if (nextSlug !== null && nextSlug !== school.webSlug) {
        const conflict = await tx.school.findFirst({
          where: {
            webSlug: nextSlug,
            id: { not: school.id },
          },
          select: { id: true },
        });
        if (conflict) {
          throw new ConflictException(SCHOOL_AUTH_ERRORS.WEB_SLUG_TAKEN);
        }
      }

      const saved = await tx.school.update({
        where: { id: school.id },
        data: { webSlug: nextSlug },
        select: {
          id: true,
          uuid: true,
          name: true,
          displayName: true,
          webSlug: true,
          isActive: true,
        },
      });

      await tx.auditLog.create({
        data: {
          actorUserId: platformAdmin.id,
          schoolId: school.id,
          entityType: 'School',
          entityId: school.uuid,
          action: 'SCHOOL_WEB_SLUG_UPDATED',
          oldValues: { webSlug: school.webSlug },
          newValues: { webSlug: saved.webSlug },
          metadata: {
            actorType: 'PLATFORM_ADMIN',
            platformUserUuid,
            requestId: requestId ?? null,
          },
        },
      });

      return {
        school: saved,
        warning:
          school.webSlug && school.webSlug !== saved.webSlug
            ? 'تغيير النطاق الفرعي قد يؤثر على أيقونات PWA المثبتة مسبقاً على أجهزة المستخدمين.'
            : null,
      };
    });

    return updated;
  }

  private async ensureExists(uuid: string) {
    const exists = await this.prisma.school.findUnique({
      where: { uuid },
      select: { id: true, isDeleted: true },
    });

    if (!exists || exists.isDeleted) {
      throw new NotFoundException('لم يتم العثور على المدرسة');
    }
  }

  async delete(uuid: string) {
    const school = await this.prisma.school.findUnique({
      where: { uuid },
    });

    if (!school || school.isDeleted) {
      throw new NotFoundException('لم يتم العثور على المدرسة');
    }

    const now = new Date();

    await this.prisma.school.update({
      where: { uuid },
      data: {
        isDeleted: true,
        isActive: false,
        deletedAt: now,
        users: {
          updateMany: {
            where: {
              schoolId: school.id,
              isDeleted: false,
            },
            data: {
              isActive: false,
              isDeleted: true,
              deletedAt: now,
            },
          },
        },
      },
    });

    return { success: true };
  }

  async createOrUpdateManagerForSchool(
    uuid: string,
    dto: CreateSchoolManagerDto,
  ) {
    const school = await this.prisma.school.findUnique({
      where: { uuid },
    });

    if (!school || school.isDeleted) {
      throw new NotFoundException('لم يتم العثور على المدرسة');
    }

    let manager = await this.prisma.user.findFirst({
      where: {
        schoolId: school.id,
        userType: UserType.ADMIN,
        isDeleted: false,
      },
    });

    if (!manager) {
      const normalizedPassword = dto.password
        ? normalizePasswordInput(dto.password)
        : '';
      if (normalizedPassword.length < ADMIN_MIN_PASSWORD_LENGTH) {
        throw new BadRequestException(
          `كلمة المرور مطلوبة عند إنشاء مدير جديد وبطول لا يقل عن ${ADMIN_MIN_PASSWORD_LENGTH} خانات`,
        );
      }
      const strength = validatePasswordStrength(normalizedPassword, {
        role: UserType.ADMIN,
        phone: dto.phone,
      });
      if (!strength.valid) {
        throw new BadRequestException(
          'كلمة المرور ضعيفة وسهلة التخمين، يرجى اختيار كلمة مرور أقوى للمدير',
        );
      }

      const passwordHash = await bcrypt.hash(normalizedPassword, 10);

      // SRS-SCH-NUM-001: حجز الرقم المدرسي الموحد والإنشاء في معاملة واحدة
      manager = await this.prisma.$transaction(async (tx) => {
        const code = await this.userCodeGenerator.generateUserCode(tx, UserType.ADMIN);
        return tx.user.create({
          data: {
            schoolId: school.id,
            userType: UserType.ADMIN,
            code,
            name: dto.name,
            phone: dto.phone,
            email: null,
            passwordHash,
            mustChangePassword: true,
            isActive: true,
          },
        });
      });
    } else {
      const updateData: Prisma.UserUpdateInput = {
        name: dto.name,
        phone: dto.phone,
      };

      const normalizedPassword = dto.password
        ? normalizePasswordInput(dto.password)
        : '';
      let passwordUpdated = false;
      if (normalizedPassword.length > 0) {
        const strength = validatePasswordStrength(normalizedPassword, {
          role: UserType.ADMIN,
          userCode: manager.code,
          phone: dto.phone ?? manager.phone,
        });
        if (!strength.valid) {
          throw new BadRequestException(
            strength.reason === 'TOO_SHORT'
              ? `يجب أن تتكون كلمة مرور المدير من ${ADMIN_MIN_PASSWORD_LENGTH} خانات على الأقل`
              : 'كلمة المرور ضعيفة وسهلة التخمين، يرجى اختيار كلمة مرور أقوى للمدير',
          );
        }
        updateData.passwordHash = await bcrypt.hash(normalizedPassword, 10);
        updateData.mustChangePassword = true;
        passwordUpdated = true;
      }

      const existingManagerId = manager.id;
      if (passwordUpdated) {
        manager = await this.prisma.$transaction(async (tx) => {
          const updated = await tx.user.update({
            where: { id: existingManagerId },
            data: updateData,
          });
          await tx.authSession.updateMany({
            where: { userId: existingManagerId, revokedAt: null },
            data: { revokedAt: new Date(), revokeReason: 'PASSWORD_CHANGED' },
          });
          if (
            tx.supervisionAuthSession &&
            typeof tx.supervisionAuthSession.updateMany === 'function'
          ) {
            await tx.supervisionAuthSession.updateMany({
              where: { schoolUserId: existingManagerId, revokedAt: null },
              data: { revokedAt: new Date(), revokeReason: 'PASSWORD_CHANGED' },
            });
          }
          if (tx.userDevice && typeof tx.userDevice.updateMany === 'function') {
            await tx.userDevice.updateMany({
              where: { userId: existingManagerId, pushToken: { not: null } },
              data: { pushToken: null },
            });
          }
          return updated;
        });
      } else {
        manager = await this.prisma.user.update({
          where: { id: existingManagerId },
          data: updateData,
        });
      }
    }

    return {
      schoolName: school.name,
      schoolCode: school.schoolCode,
      appType: school.appType,
      managerCode: manager.code,
      managerName: manager.name,
    };
  }

  async resetManagerPasswordForSchool(uuid: string) {
    const school = await this.prisma.school.findUnique({
      where: { uuid },
    });

    if (!school || school.isDeleted) {
      throw new NotFoundException('لم يتم العثور على المدرسة');
    }

    const manager = await this.prisma.user.findFirst({
      where: {
        schoolId: school.id,
        userType: UserType.ADMIN,
        isDeleted: false,
      },
    });

    if (!manager) {
      throw new NotFoundException('لا يوجد مدير معين لهذه المدرسة');
    }

    const newPassword = generateNumericTempPassword(8);
    const passwordHash = await bcrypt.hash(newPassword, 10);

    const updated = await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.update({
        where: { id: manager.id },
        data: {
          passwordHash,
          mustChangePassword: true,
        },
      });
      await tx.authSession.updateMany({
        where: { userId: manager.id, revokedAt: null },
        data: { revokedAt: new Date(), revokeReason: 'PASSWORD_CHANGED' },
      });
      if (
        tx.supervisionAuthSession &&
        typeof tx.supervisionAuthSession.updateMany === 'function'
      ) {
        await tx.supervisionAuthSession.updateMany({
          where: { schoolUserId: manager.id, revokedAt: null },
          data: { revokedAt: new Date(), revokeReason: 'PASSWORD_CHANGED' },
        });
      }
      if (tx.userDevice && typeof tx.userDevice.updateMany === 'function') {
        await tx.userDevice.updateMany({
          where: { userId: manager.id, pushToken: { not: null } },
          data: { pushToken: null },
        });
      }
      return user;
    });

    try {
      if (this.lockout && manager.code) {
        await this.lockout.clearAllForCode(manager.code);
      }
    } catch {
      // لا نُفشل عملية تغيير كلمة المرور بعد الالتزام بسبب تنظيف القفل المؤقت
    }

    return {
      schoolName: school.name,
      schoolCode: school.schoolCode,
      appType: school.appType,
      managerCode: updated.code,
      managerName: updated.name,
      newPassword,
    };
  }

  // ✅ (2) & (3) تم التعديل: التحقق من حذف المدرسة ومن حذف المدير
  async getManagerForSchool(uuid: string) {
    const school = await this.prisma.school.findUnique({
      where: { uuid },
      select: {
        id: true,
        name: true,
        schoolCode: true,
        appType: true,
        isDeleted: true, // جلب حالة الحذف
      },
    });

    if (!school || school.isDeleted) {
      throw new NotFoundException('لم يتم العثور على المدرسة');
    }

    const manager = await this.prisma.user.findFirst({
      where: {
        schoolId: school.id,
        userType: UserType.ADMIN,
        isDeleted: false, // التأكد أن المدير غير محذوف
      },
      select: {
        name: true,
        phone: true,
        code: true,
        isActive: true,
      },
    });

    if (!manager) {
      return {
        hasManager: false,
        schoolName: school.name,
        schoolCode: school.schoolCode,
        appType: school.appType,
      };
    }

    return {
      hasManager: true,
      schoolName: school.name,
      schoolCode: school.schoolCode,
      appType: school.appType,
      manager: {
        name: manager.name,
        phone: manager.phone,
        code: manager.code,
        isActive: manager.isActive,
      },
    };
  }
}