// src/supervision/admin/supervision-admin.service.ts
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { randomInt } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { SupervisionAuditService } from '../audit/supervision-audit.service';
import { SUPERVISION_NOT_FOUND_MESSAGE } from '../scope/supervision-scope-resolver.service';
import { SupervisionAuthenticatedActor } from '../scope/supervision-scope.types';
import {
  ListProvinceOfficialsQueryDto,
  UpdateProvinceOfficialProfileDto,
} from './dto/supervision-admin.dto';

function generateStrongTemporaryPassword(length = 14): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const symbols = '@#$%&*!';
  const all = upper + lower + digits + symbols;
  const chars = [
    upper[randomInt(0, upper.length)],
    lower[randomInt(0, lower.length)],
    digits[randomInt(0, digits.length)],
    symbols[randomInt(0, symbols.length)],
  ];
  for (let i = 4; i < length; i++) {
    chars.push(all[randomInt(0, all.length)]);
  }
  // خلط Fisher-Yates غير منحاز باستخدام randomInt
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(0, i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

/**
 * الشاشة 7ب: إدارة بيانات مسؤولي المحافظة (PROVINCE_EDUCATION_DIRECTOR فقط — قرار A-02).
 * - تشمل مسؤولي المحافظة ومدير التوجيه ومسؤولي المديريات والموجهين في محافظته فقط.
 * - تستثني مديري المدارس كلياً، وتمنع إنشاء/حذف الحسابات أو تعديل الأدوار والنطاقات.
 */
@Injectable()
export class SupervisionAdminService {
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

  async listProvinceOfficials(
    actor: SupervisionAuthenticatedActor,
    query: ListProvinceOfficialsQueryDto,
  ) {
    const provinceId = this.requireProvinceId(actor);
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(100, Math.max(1, query.limit ?? 25));

    const where: Prisma.SupervisionUserWhereInput = {
      provinceId,
      isDeleted: false,
      ...(query.search && query.search.trim().length > 0
        ? {
            OR: [
              { name: { contains: query.search.trim(), mode: 'insensitive' } },
              { username: { contains: query.search.trim(), mode: 'insensitive' } },
              { jobTitle: { contains: query.search.trim(), mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const [total, items] = await Promise.all([
      this.prisma.supervisionUser.count({ where }),
      this.prisma.supervisionUser.findMany({
        where,
        orderBy: [{ role: 'asc' }, { name: 'asc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
        select: {
          uuid: true,
          username: true,
          name: true,
          jobTitle: true,
          role: true,
          phone: true,
          email: true,
          isActive: true,
          mustChangePassword: true,
          lastLoginAt: true,
          district: { select: { id: true, name: true } },
        },
      }),
    ]);

    return {
      data: {
        items: items.map((u) => ({
          officialUuid: u.uuid,
          username: u.username,
          name: u.name,
          jobTitle: u.jobTitle,
          role: u.role,
          phone: u.phone,
          email: u.email,
          isActive: u.isActive,
          mustChangePassword: u.mustChangePassword,
          lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
          district: u.district ? { id: u.district.id, name: u.district.name } : null,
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

  /** تعديل البيانات الأساسية فقط (name, phone, email, jobTitle) لمسؤول في نفس المحافظة */
  async updateOfficialProfile(
    actor: SupervisionAuthenticatedActor,
    officialUuid: string,
    dto: UpdateProvinceOfficialProfileDto,
  ) {
    const provinceId = this.requireProvinceId(actor);

    const data: Prisma.SupervisionUserUpdateInput = {};
    if (dto.name !== undefined) data.name = dto.name.trim();
    if (dto.phone !== undefined) data.phone = dto.phone ? dto.phone.trim() : null;
    if (dto.email !== undefined) data.email = dto.email ? dto.email.trim().toLowerCase() : null;
    if (dto.jobTitle !== undefined) data.jobTitle = dto.jobTitle.trim();

    if (Object.keys(data).length === 0) {
      throw new BadRequestException({
        errorCode: 'NO_FIELDS_TO_UPDATE',
        message: 'لم يتم تمرير أي حقول للتعديل',
      });
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const target = await tx.supervisionUser.findFirst({
        where: { uuid: officialUuid, provinceId, isDeleted: false },
        select: {
          id: true,
          uuid: true,
          role: true,
          name: true,
          phone: true,
          email: true,
          jobTitle: true,
          districtId: true,
        },
      });
      if (!target) {
        throw new NotFoundException({
          errorCode: 'RESOURCE_NOT_FOUND',
          message: SUPERVISION_NOT_FOUND_MESSAGE,
        });
      }
      if (
        target.role === 'PROVINCE_EDUCATION_DIRECTOR' &&
        target.id !== actor.userId
      ) {
        throw new ForbiddenException({
          errorCode: 'PEER_ROLE_MANAGEMENT_FORBIDDEN',
          message:
            'لا يمكنك تعديل بيانات مدير تربية آخر؛ يتم ذلك من لوحة مالك المنصة فقط',
        });
      }

      const next = await tx.supervisionUser.update({
        where: { id: target.id },
        data,
        select: {
          uuid: true,
          name: true,
          phone: true,
          email: true,
          jobTitle: true,
          updatedAt: true,
        },
      });

      await this.audit.recordTx(tx, {
        actorType: 'SUPERVISION_USER',
        actorId: actor.userId,
        actorRoleAtEvent: 'PROVINCE_EDUCATION_DIRECTOR',
        action: 'OFFICIAL_PROFILE_UPDATED',
        targetType: 'SUPERVISION_USER',
        targetId: target.uuid,
        provinceId,
        districtId: target.districtId,
        result: 'SUCCESS',
        beforeSafe: {
          name: target.name,
          phone: target.phone,
          email: target.email,
          jobTitle: target.jobTitle,
        },
        afterSafe: {
          name: next.name,
          phone: next.phone,
          email: next.email,
          jobTitle: next.jobTitle,
        },
      });

      return next;
    });

    return {
      data: {
        officialUuid: updated.uuid,
        name: updated.name,
        phone: updated.phone,
        email: updated.email,
        jobTitle: updated.jobTitle,
        updatedAt: updated.updatedAt.toISOString(),
      },
    };
  }

  /**
   * إعادة تعيين كلمة مرور مسؤول في نفس المحافظة (عدا نفسه ومديري المدارس).
   * - يُبطل جميع جلساته النشطة في supervision_auth_sessions.
   * - يسجل OFFICIAL_PASSWORD_RESET بسياسة Zero-Secret (بلا أي كلمة مرور أو Hash في التدقيق).
   * - يعيد كلمة المرور المؤقتة مرة واحدة فقط (مع ترويسة Cache-Control: no-store من المتحكم).
   */
  async resetOfficialPassword(
    actor: SupervisionAuthenticatedActor,
    officialUuid: string,
  ) {
    const provinceId = this.requireProvinceId(actor);
    const temporaryPassword = generateStrongTemporaryPassword(14);
    const passwordHash = await bcrypt.hash(temporaryPassword, 10);
    const now = new Date();

    const result = await this.prisma.$transaction(async (tx) => {
      const target = await tx.supervisionUser.findFirst({
        where: { uuid: officialUuid, provinceId, isDeleted: false },
        select: {
          id: true,
          uuid: true,
          role: true,
          username: true,
          name: true,
          districtId: true,
        },
      });

      if (!target) {
        throw new NotFoundException({
          errorCode: 'RESOURCE_NOT_FOUND',
          message: SUPERVISION_NOT_FOUND_MESSAGE,
        });
      }

      if (target.id === actor.userId) {
        throw new ForbiddenException({
          errorCode: 'SELF_PASSWORD_RESET_FORBIDDEN',
          message: 'لا يمكنك إعادة تعيين كلمة مرورك من هنا؛ استخدم شاشة تغيير كلمة المرور',
        });
      }

      if (target.role === 'PROVINCE_EDUCATION_DIRECTOR') {
        throw new ForbiddenException({
          errorCode: 'PEER_ROLE_PASSWORD_RESET_FORBIDDEN',
          message:
            'لا يمكنك إعادة تعيين كلمة مرور مدير تربية آخر؛ يتم ذلك من لوحة مالك المنصة فقط',
        });
      }

      await tx.supervisionUser.update({
        where: { id: target.id },
        data: {
          passwordHash,
          mustChangePassword: true,
          passwordChangedAt: now,
        },
      });

      const revoked = await tx.supervisionAuthSession.updateMany({
        where: {
          accountKind: 'OFFICIAL',
          supervisionUserId: target.id,
          revokedAt: null,
        },
        data: {
          revokedAt: now,
          revokeReason: 'ADMIN_REVOKE',
        },
      });

      await this.audit.recordTx(tx, {
        actorType: 'SUPERVISION_USER',
        actorId: actor.userId,
        actorRoleAtEvent: 'PROVINCE_EDUCATION_DIRECTOR',
        action: 'OFFICIAL_PASSWORD_RESET',
        targetType: 'SUPERVISION_USER',
        targetId: target.uuid,
        provinceId,
        districtId: target.districtId,
        result: 'SUCCESS',
        beforeSafe: null,
        afterSafe: {
          passwordReset: true,
          mustChangePassword: true,
          sessionsRevokedCount: revoked.count,
        },
      });

      return {
        officialUuid: target.uuid,
        username: target.username,
        name: target.name,
        sessionsRevokedCount: revoked.count,
      };
    });

    return {
      data: {
        officialUuid: result.officialUuid,
        username: result.username,
        name: result.name,
        temporaryPassword,
        mustChangePassword: true,
        sessionsRevokedCount: result.sessionsRevokedCount,
      },
    };
  }
}
