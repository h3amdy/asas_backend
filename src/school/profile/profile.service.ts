// src/school/profile/profile.service.ts
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { MediaUploadStatus, Prisma } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../../prisma/prisma.service';
import { SCHOOL_AUTH_ERRORS } from '../auth/constants';
import {
  normalizePasswordInput,
  validatePasswordStrength,
} from '../../common/security/password-policy.util';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { ChangeMyPasswordDto } from './dto/change-password.dto';

/** الحقول الآمنة للإرجاع (بدون passwordHash) */
const SAFE_USER_SELECT = {
  uuid: true,
  userType: true,
  code: true,
  name: true,
  displayName: true,
  gender: true,
  phone: true,
  email: true,
  province: true,
  district: true,
  addressArea: true,
  addressDetails: true,
  mustChangePassword: true,
  updatedAt: true,
  avatarMediaAsset: { select: { uuid: true } },
} as const;

@Injectable()
export class ProfileService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * جلب الملف الشخصي
   */
  async getMe(userUuid: string) {
    const user = await this.prisma.user.findFirst({
      where: { uuid: userUuid, isDeleted: false },
      select: SAFE_USER_SELECT,
    });

    if (!user) throw new NotFoundException(SCHOOL_AUTH_ERRORS.USER_NOT_FOUND);

    return {
      uuid: user.uuid,
      userType: user.userType,
      code: user.code ?? null,
      name: user.name,
      displayName: user.displayName ?? user.name,
      gender: user.gender ?? null,
      phone: user.phone ?? null,
      email: user.email ?? null,
      province: user.province ?? null,
      district: user.district ?? null,
      addressArea: user.addressArea ?? null,
      addressDetails: user.addressDetails ?? null,
      mustChangePassword: user.mustChangePassword,
      avatarMediaAssetUuid: user.avatarMediaAsset?.uuid ?? null,
      updatedAt: user.updatedAt,
    };
  }

  /**
   * تعديل الملف الشخصي (الحقول المسموحة فقط)
   */
  async updateMe(userUuid: string, dto: UpdateProfileDto) {
    const runInTx = async (tx: Prisma.TransactionClient) => {
      const user = await tx.user.findFirst({
        where: { uuid: userUuid, isDeleted: false },
        select: { id: true, schoolId: true, avatarMediaAssetId: true },
      });

      if (!user) throw new NotFoundException(SCHOOL_AUTH_ERRORS.USER_NOT_FOUND);

      // بناء كائن التحديث فقط من الحقول المُرسلة
      const data: Record<string, any> = {};
      if (dto.displayName !== undefined) data.displayName = dto.displayName;
      if (dto.gender !== undefined) data.gender = dto.gender;
      if (dto.email !== undefined) data.email = dto.email;
      if (dto.province !== undefined) data.province = dto.province;
      if (dto.district !== undefined) data.district = dto.district;
      if (dto.addressArea !== undefined) data.addressArea = dto.addressArea;
      if (dto.addressDetails !== undefined)
        data.addressDetails = dto.addressDetails;

      // معالجة الصورة الشخصية
      if (dto.avatarMediaAssetUuid !== undefined) {
        if (dto.avatarMediaAssetUuid === null) {
          // حذف الصورة
          data.avatarMediaAssetId = null;
        } else {
          if (!user.schoolId) {
            throw new BadRequestException('User does not belong to a school');
          }

          // قفل صف الأصل بـ FOR UPDATE قبل فحص المراجع والملكية لمنع سباق TOCTOU
          if (typeof tx.$queryRaw === 'function') {
            await tx.$queryRaw`
              SELECT id
              FROM media_assets
              WHERE uuid = ${dto.avatarMediaAssetUuid}
              FOR UPDATE
            `;
          }

          // تعيين صورة جديدة — resolve UUID → ID + فحص الملكية وجميع العلاقات الـ 21 في Schema
          const asset = await tx.mediaAsset.findFirst({
            where: {
              uuid: dto.avatarMediaAssetUuid,
              schoolId: user.schoolId,
              ownerType: 'SCHOOL',
              isDeleted: false,
            },
            select: {
              id: true,
              kind: true,
              processingStatus: true,
              uploadSessions: {
                where: {
                  uploaderUserId: user.id,
                  schoolId: user.schoolId,
                  ownerType: 'SCHOOL',
                  status: MediaUploadStatus.COMPLETED,
                },
                select: { id: true },
                take: 1,
              },
              _count: {
                select: {
                  schoolsAsLogo: true,
                  blockItemsAsMedia: true,
                  lessonContentsAsMedia: true,
                  lessonTemplatesAsCover: true,
                  matchingPairsAsLeftAudio: true,
                  matchingPairsAsLeftImage: true,
                  matchingPairsAsRightAudio: true,
                  matchingPairsAsRightImage: true,
                  questionOptionsAsAudio: true,
                  questionOptionsAsImage: true,
                  orderingItemsAsAudio: true,
                  orderingItemsAsImage: true,
                  questionsAsExplanationAudio: true,
                  questionsAsExplanationImage: true,
                  questionsAsAudio: true,
                  questionsAsImage: true,
                  booksAsCover: true,
                  booksAsPdf: true,
                  subjectDictsAsCover: true,
                  subjectsAsCover: true,
                  usersAsAvatar: { where: { id: { not: user.id } } },
                },
              },
            },
          });
          if (!asset) {
            throw new BadRequestException(
              'Media asset not found or does not belong to this school',
            );
          }
          if (asset.kind === 'VIDEO') {
            throw new BadRequestException({
              code: 'VIDEO_NOT_ALLOWED_HERE',
              message: 'VIDEO assets can only be linked to lesson_block_items',
            });
          }
          // SEC-MEDIA-03: الصورة الشخصية صورة فقط، ولا تُربط بأصل فشلت معالجته
          if (asset.kind !== 'IMAGE' || asset.processingStatus === 'ERROR') {
            throw new BadRequestException({
              code: 'IMAGE_REQUIRED',
              message: 'Avatar must be a valid IMAGE asset',
            });
          }
          if (asset.id !== user.avatarMediaAssetId) {
            // SEC-PRF-01: التحقق أن الصورة مرفوعة من المستخدم نفسه وليست مرتبطة بأي من علاقات الـ 21 في Schema
            const uploadedByUser =
              Array.isArray(asset.uploadSessions) &&
              asset.uploadSessions.length > 0;
            if (!uploadedByUser) {
              throw new ForbiddenException({
                code: 'AVATAR_ASSET_NOT_OWNED',
                message: 'You can only set an avatar image that you uploaded',
              });
            }
            const refCounts = asset._count;
            const externalRefs = refCounts
              ? refCounts.schoolsAsLogo +
                refCounts.blockItemsAsMedia +
                refCounts.lessonContentsAsMedia +
                refCounts.lessonTemplatesAsCover +
                refCounts.matchingPairsAsLeftAudio +
                refCounts.matchingPairsAsLeftImage +
                refCounts.matchingPairsAsRightAudio +
                refCounts.matchingPairsAsRightImage +
                refCounts.questionOptionsAsAudio +
                refCounts.questionOptionsAsImage +
                refCounts.orderingItemsAsAudio +
                refCounts.orderingItemsAsImage +
                refCounts.questionsAsExplanationAudio +
                refCounts.questionsAsExplanationImage +
                refCounts.questionsAsAudio +
                refCounts.questionsAsImage +
                refCounts.booksAsCover +
                refCounts.booksAsPdf +
                refCounts.subjectDictsAsCover +
                refCounts.subjectsAsCover +
                refCounts.usersAsAvatar
              : 0;
            if (externalRefs > 0) {
              throw new BadRequestException({
                code: 'AVATAR_ASSET_IN_USE',
                message: 'Media asset is already linked to another resource',
              });
            }
          }
          data.avatarMediaAssetId = asset.id;
        }
      }

      await tx.user.update({
        where: { id: user.id },
        data,
      });
    };

    if (typeof this.prisma.$transaction === 'function') {
      await this.prisma.$transaction(runInTx, {
        timeout: 15_000,
        maxWait: 10_000,
      });
    } else {
      await runInTx(this.prisma as unknown as Prisma.TransactionClient);
    }

    // إرجاع البيانات المحدّثة
    return this.getMe(userUuid);
  }

  /**
   * تغيير كلمة المرور (MULTI-ACCOUNT-ARCH-001 BE-4 / BE-REV-003):
   * - يسمح بكلمة مرور رقمية أو حرفية بحرية، مع منع الكلمات الضعيفة.
   * - الحد الأدنى 8 خانات لمدير المدرسة (ADMIN) و6 خانات لباقي الأدوار.
   * - يُصفّر mustChangePassword ويحدّث passwordChangedAt عند النجاح.
   * - يُبقي الجلسة الحالية (currentSessionUuid من JWT الموثّق) نشطة، ويلغي جميع
   *   جلسات المستخدم نفسه الأخرى ذرياً دون المساس بحسابات المستخدمين الآخرين على الجهاز.
   */
  async changePassword(
    userUuid: string,
    dto: ChangeMyPasswordDto,
    currentSessionUuid?: string,
  ) {
    const user = await this.prisma.user.findFirst({
      where: { uuid: userUuid, isDeleted: false },
      select: {
        id: true,
        userType: true,
        code: true,
        phone: true,
        isActive: true,
        passwordHash: true,
      },
    });

    if (!user) throw new NotFoundException(SCHOOL_AUTH_ERRORS.USER_NOT_FOUND);
    if (user.isActive === false) {
      throw new ForbiddenException(SCHOOL_AUTH_ERRORS.USER_INACTIVE);
    }

    const oldPassword = normalizePasswordInput(dto.oldPassword);
    const newPassword = normalizePasswordInput(dto.newPassword);

    // التحقق من كلمة المرور القديمة
    const isMatch = await bcrypt.compare(oldPassword, user.passwordHash);
    if (!isMatch) {
      throw new UnauthorizedException(SCHOOL_AUTH_ERRORS.OLD_PASSWORD_WRONG);
    }

    // التحقق من أن الجديدة مختلفة عن القديمة
    if (oldPassword === newPassword) {
      throw new BadRequestException(
        SCHOOL_AUTH_ERRORS.NEW_PASSWORD_SAME_AS_OLD,
      );
    }

    // التحقق من عدم ضعف كلمة المرور الجديدة (حسب الدور + منع الأنماط الشائعة والبيانات الشخصية)
    const strength = validatePasswordStrength(newPassword, {
      role: user.userType,
      userCode: user.code,
      phone: user.phone,
    });
    if (!strength.valid) {
      throw new BadRequestException({
        statusCode: 400,
        code: SCHOOL_AUTH_ERRORS.WEAK_PASSWORD,
        message: SCHOOL_AUTH_ERRORS.WEAK_PASSWORD,
        reason: strength.reason,
        minLength: strength.minLength,
      });
    }

    // تحديث كلمة المرور وتصفير علامة التغيير الإجباري + إلغاء جلسات المستخدم الأخرى وتصفير pushToken للأجهزة المطرودة ذرياً (P1-2)
    const newHash = await bcrypt.hash(newPassword, 10);
    const now = new Date();
    const runUpdate = async (db: typeof this.prisma | any) => {
      // 1) ترتيب قفل صارم خالٍ من الجمود (user_devices → auth_sessions) والتحقق من نشاط الجلسة الحالية
      let lockedDeviceIds: number[] | null = null;
      if (typeof db.$queryRaw === 'function') {
        const devRows = (await db.$queryRaw`
          SELECT id
          FROM user_devices
          WHERE user_id = ${user.id}
          ORDER BY id ASC
          FOR UPDATE
        `) as Array<{ id: number }>;
        lockedDeviceIds = devRows.map((r) => r.id);

        if (currentSessionUuid) {
          const curSessRows = (await db.$queryRaw`
            SELECT uuid, revoked_at AS "revokedAt"
            FROM auth_sessions
            WHERE uuid = ${currentSessionUuid} AND user_id = ${user.id}
            FOR UPDATE
          `) as Array<{ uuid: string; revokedAt: Date | null }>;
          const curSess = curSessRows[0];
          if (!curSess || curSess.revokedAt) {
            throw new ForbiddenException(SCHOOL_AUTH_ERRORS.SESSION_REVOKED);
          }
        }
      }

      // 2) CAS ذري على passwordHash لمنع سباق changePassword متزامن أو Reset إداري
      if (typeof db.user?.updateMany === 'function') {
        const updated = await db.user.updateMany({
          where: {
            id: user.id,
            isDeleted: false,
            isActive: true,
            passwordHash: user.passwordHash,
          },
          data: {
            passwordHash: newHash,
            mustChangePassword: false,
            passwordChangedAt: now,
          },
        });
        if (updated.count !== 1) {
          throw new UnauthorizedException(SCHOOL_AUTH_ERRORS.OLD_PASSWORD_WRONG);
        }
      } else {
        await db.user.update({
          where: { id: user.id },
          data: {
            passwordHash: newHash,
            mustChangePassword: false,
            passwordChangedAt: now,
          },
        });
      }

      // 3) إلغاء جميع جلسات المستخدم نفسه الأخرى (الإبقاء على الجلسة الحالية نشطة)
      if (db.authSession && typeof db.authSession.updateMany === 'function') {
        await db.authSession.updateMany({
          where: {
            userId: user.id,
            revokedAt: null,
            ...(currentSessionUuid ? { uuid: { not: currentSessionUuid } } : {}),
          },
          data: {
            revokedAt: now,
            revokeReason: 'PASSWORD_CHANGED',
          },
        });
      }
      if (
        db.supervisionAuthSession &&
        typeof db.supervisionAuthSession.updateMany === 'function'
      ) {
        await db.supervisionAuthSession.updateMany({
          where: {
            schoolUserId: user.id,
            revokedAt: null,
          },
          data: {
            revokedAt: now,
            revokeReason: 'PASSWORD_CHANGED',
          },
        });
      }

      // 4) تصفير pushToken للأجهزة المطرودة التي لم تعد لها جلسات نشطة لهذا المستخدم فقط (P1-2)
      if (db.userDevice && typeof db.userDevice.updateMany === 'function') {
        if (lockedDeviceIds === null || lockedDeviceIds.length > 0) {
          await db.userDevice.updateMany({
            where: {
              ...(lockedDeviceIds !== null
                ? { id: { in: lockedDeviceIds } }
                : { userId: user.id }),
              pushToken: { not: null },
              sessions: {
                none: {
                  revokedAt: null,
                  expiresAt: { gt: now },
                },
              },
            },
            data: { pushToken: null },
          });
        }
      }
    };

    if (typeof this.prisma.$transaction === 'function') {
      await this.prisma.$transaction((tx) => runUpdate(tx));
    } else {
      await runUpdate(this.prisma);
    }

    return { success: true };
  }
}
