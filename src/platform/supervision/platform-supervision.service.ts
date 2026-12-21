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
import { UpdateSupervisionUserDto } from './dto/update-supervision-user.dto';
import { UpdateSchoolSupervisionProfileDto } from './dto/update-school-supervision-profile.dto';
import { SupervisionRole } from '@prisma/client';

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
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(100, Math.max(1, query.limit ?? 25));
    const where = {
      isDeleted: false,
      ...(query.provinceId ? { provinceId: query.provinceId } : {}),
      ...(query.role ? { role: query.role } : {}),
    };

    const [total, items] = await Promise.all([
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
        },
        orderBy: [{ createdAt: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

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
    if (dto.districtId !== undefined && dto.districtId !== null) {
      const district = await this.prisma.district.findUnique({
        where: { id: dto.districtId },
        select: { id: true, provinceId: true },
      });
      if (!district) {
        throw new BadRequestException('المديرية المحددة غير موجودة');
      }
      nextProvinceId = district.provinceId;
    }

    const now = new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      const school = await tx.school.update({
        where: { id: existing.id },
        data: {
          ...(dto.districtId !== undefined
            ? { districtId: dto.districtId }
            : {}),
          ...(dto.sector !== undefined ? { sector: dto.sector } : {}),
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
        },
      });

      return school;
    });

    return {
      schoolUuid: updated.uuid,
      name: updated.name,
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
    };
  }
}
