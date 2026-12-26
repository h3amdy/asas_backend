import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateReleaseDto } from '../dto/create-release.dto';
import { UpdateReleaseDto } from '../dto/update-release.dto';
import { CreateDistributionDto } from '../dto/create-distribution.dto';
import { countDevicesByReleaseId } from '../update-check/build-number.util';

@Injectable()
export class ReleasesService {
  private readonly logger = new Logger(ReleasesService.name);

  constructor(private prisma: PrismaService) {}

  /** إصدارات تطبيق معين */
  async findByApp(appUuid: string) {
    const app = await this.prisma.app.findUnique({
      where: { uuid: appUuid },
    });
    if (!app || app.isDeleted) {
      throw new NotFoundException('التطبيق غير موجود');
    }

    const [releases, buildCounts] = await Promise.all([
      this.prisma.release.findMany({
        where: { appId: app.id, isDeleted: false },
        include: {
          distributions: true,
          _count: {
            select: {
              schoolAssignments: { where: { isActive: true } },
            },
          },
        },
        orderBy: { versionCode: 'desc' },
      }),
      this.prisma.deviceInstallation.groupBy({
        by: ['currentBuild'],
        where: { appId: app.id },
        _count: { id: true },
      }),
    ]);

    const deviceCountByRelease = countDevicesByReleaseId(releases, buildCounts);

    return releases.map((release) => ({
      ...release,
      _count: {
        ...release._count,
        deviceInstallations: deviceCountByRelease.get(release.id) ?? 0,
      },
    }));
  }

  /** إنشاء إصدار جديد */
  async create(appUuid: string, dto: CreateReleaseDto) {
    const app = await this.prisma.app.findUnique({
      where: { uuid: appUuid },
    });
    if (!app || app.isDeleted) {
      throw new NotFoundException('التطبيق غير موجود');
    }

    // التحقق من عدم تكرار versionCode
    const existing = await this.prisma.release.findUnique({
      where: {
        appId_versionCode: {
          appId: app.id,
          versionCode: dto.versionCode,
        },
      },
    });
    if (existing) {
      throw new ConflictException(
        `الإصدار بالكود ${dto.versionCode} موجود مسبقاً لهذا التطبيق`,
      );
    }

    const created = await this.prisma.release.create({
      data: {
        appId: app.id,
        versionName: dto.versionName,
        versionCode: dto.versionCode,
        buildNumber: dto.buildNumber,
        channel: (dto.channel as any) || 'STABLE',
        updatePolicy: (dto.updatePolicy as any) || 'OPTIONAL',
        minimumSupportedVersionCode: dto.minimumSupportedVersionCode,
        releaseNotesAr: dto.releaseNotesAr,
        releaseNotesEn: dto.releaseNotesEn,
        checksum: dto.checksum,
      },
      include: { distributions: true },
    });

    await this._syncDeviceInstallationsForRelease(
      app.id,
      created.id,
      created.versionCode,
    );

    return created;
  }

  /** تعديل إصدار */
  async update(uuid: string, dto: UpdateReleaseDto) {
    const release = await this.prisma.release.findUnique({
      where: { uuid },
    });
    if (!release || release.isDeleted) {
      throw new NotFoundException('الإصدار غير موجود');
    }

    // لا يمكن تعديل إصدار منشور (إلا الملاحظات والسياسة)
    if (release.status === 'PUBLISHED' || release.status === 'DEPRECATED') {
      const allowedFields = [
        'updatePolicy',
        'minimumSupportedVersionCode',
        'releaseNotesAr',
        'releaseNotesEn',
      ];
      const dtoKeys = Object.keys(dto).filter(
        (k) => dto[k] !== undefined,
      );
      const disallowed = dtoKeys.filter((k) => !allowedFields.includes(k));
      if (disallowed.length > 0) {
        throw new BadRequestException(
          `لا يمكن تعديل الحقول التالية لإصدار منشور: ${disallowed.join(', ')}`,
        );
      }
    }

    const updated = await this.prisma.release.update({
      where: { uuid },
      data: {
        ...(dto.versionName !== undefined && {
          versionName: dto.versionName,
        }),
        ...(dto.versionCode !== undefined && {
          versionCode: dto.versionCode,
        }),
        ...(dto.buildNumber !== undefined && {
          buildNumber: dto.buildNumber,
        }),
        ...(dto.channel !== undefined && { channel: dto.channel as any }),
        ...(dto.updatePolicy !== undefined && {
          updatePolicy: dto.updatePolicy as any,
        }),
        ...(dto.minimumSupportedVersionCode !== undefined && {
          minimumSupportedVersionCode: dto.minimumSupportedVersionCode,
        }),
        ...(dto.releaseNotesAr !== undefined && {
          releaseNotesAr: dto.releaseNotesAr,
        }),
        ...(dto.releaseNotesEn !== undefined && {
          releaseNotesEn: dto.releaseNotesEn,
        }),
        ...(dto.checksum !== undefined && { checksum: dto.checksum }),
      },
      include: { distributions: true },
    });

    if (
      dto.versionCode !== undefined &&
      dto.versionCode !== release.versionCode
    ) {
      await this._resyncReleaseDeviceLinksAfterVersionChange(
        release.appId,
        updated.id,
        updated.versionCode,
      );
    }

    return updated;
  }

  /** تغيير حالة الإصدار: DRAFT → TESTING */
  async setTesting(uuid: string) {
    return this._transition(uuid, ['DRAFT'], 'TESTING');
  }

  /** نشر إصدار: DRAFT/TESTING → PUBLISHED */
  async publish(uuid: string) {
    // ── Publish Validation: يجب أن يوجد Distribution مفعّل واحد على الأقل ──
    const release = await this.prisma.release.findUnique({
      where: { uuid },
      include: {
        distributions: { where: { isEnabled: true } },
      },
    });
    if (!release || release.isDeleted) {
      throw new NotFoundException('الإصدار غير موجود');
    }
    if (release.distributions.length === 0) {
      throw new BadRequestException(
        'لا يمكن نشر إصدار بدون قناة توزيع (Distribution) مفعّلة. أضف رابط تحميل أولاً.',
      );
    }

    // ── Monotonic Version Guard: منع نشر إصدار برقم بناء أقل من أو يساوي أعلى إصدار سبق نشره ──
    const highestPreviouslyPublished = await this.prisma.release.findFirst({
      where: {
        appId: release.appId,
        isDeleted: false,
        id: { not: release.id },
        OR: [
          { status: { in: ['PUBLISHED', 'DEPRECATED'] } },
          { publishedAt: { not: null } },
        ],
      },
      orderBy: { versionCode: 'desc' },
      select: { versionCode: true, versionName: true, status: true },
    });

    if (
      highestPreviouslyPublished &&
      release.versionCode <= highestPreviouslyPublished.versionCode
    ) {
      throw new BadRequestException(
        `لا يمكن نشر إصدار برقم بناء (${release.versionCode}) أقل من أو يساوي أعلى إصدار سبق نشره (${highestPreviouslyPublished.versionName} / ${highestPreviouslyPublished.versionCode}) لنفس التطبيق.`,
      );
    }

    return this._transition(uuid, ['DRAFT', 'TESTING'], 'PUBLISHED', {
      publishedAt: new Date(),
    });
  }

  /** إهمال إصدار: PUBLISHED → DEPRECATED */
  async deprecate(uuid: string) {
    return this._transition(uuid, ['PUBLISHED'], 'DEPRECATED');
  }

  /** إلغاء إصدار: أي حالة → REVOKED */
  async revoke(uuid: string) {
    return this._transition(
      uuid,
      ['DRAFT', 'TESTING', 'PUBLISHED', 'DEPRECATED'],
      'REVOKED',
    );
  }

  /** إضافة قناة توزيع */
  async addDistribution(releaseUuid: string, dto: CreateDistributionDto) {
    const release = await this.prisma.release.findUnique({
      where: { uuid: releaseUuid },
    });
    if (!release || release.isDeleted) {
      throw new NotFoundException('الإصدار غير موجود');
    }

    // التحقق من عدم وجود توزيع بنفس (channelType + platform) لهذا الإصدار
    const existing = await this.prisma.releaseDistribution.findFirst({
      where: {
        releaseId: release.id,
        channelType: dto.channelType as any,
        platform: dto.platform as any,
      },
    });
    if (existing) {
      throw new ConflictException(
        `يوجد رابط تحميل مسجّل لهذه المنصة (${dto.platform}) والقناة (${dto.channelType}) بالفعل. عدّله بدلاً من إضافة جديد.`,
      );
    }

    const dist = await this.prisma.releaseDistribution.create({
      data: {
        releaseId: release.id,
        channelType: dto.channelType as any,
        platform: dto.platform as any,
        downloadUrl: dto.downloadUrl,
        fileSize: dto.fileSize ? BigInt(dto.fileSize) : null,
      },
    });

    return {
      ...dist,
      fileSize: dist.fileSize ? Number(dist.fileSize) : null,
    };
  }

  /** تعديل قناة توزيع */
  async updateDistribution(
    uuid: string,
    data: { downloadUrl?: string; fileSize?: number; isEnabled?: boolean },
  ) {
    const dist = await this.prisma.releaseDistribution.findUnique({
      where: { uuid },
    });
    if (!dist) {
      throw new NotFoundException('قناة التوزيع غير موجودة');
    }

    const updated = await this.prisma.releaseDistribution.update({
      where: { uuid },
      data: {
        ...(data.downloadUrl !== undefined && {
          downloadUrl: data.downloadUrl,
        }),
        ...(data.fileSize !== undefined && {
          fileSize: BigInt(data.fileSize),
        }),
        ...(data.isEnabled !== undefined && { isEnabled: data.isEnabled }),
      },
    });

    return {
      ...updated,
      fileSize: updated.fileSize ? Number(updated.fileSize) : null,
    };
  }

  /** حذف قناة توزيع */
  async deleteDistribution(uuid: string) {
    const dist = await this.prisma.releaseDistribution.findUnique({
      where: { uuid },
    });
    if (!dist) {
      throw new NotFoundException('قناة التوزيع غير موجودة');
    }

    return this.prisma.releaseDistribution.delete({ where: { uuid } });
  }

  // ── Helper: تحويل حالة الإصدار ────────────────────────────────────────
  private async _transition(
    uuid: string,
    allowedFrom: string[],
    to: string,
    extraData: Record<string, any> = {},
  ) {
    const release = await this.prisma.release.findUnique({
      where: { uuid },
    });
    if (!release || release.isDeleted) {
      throw new NotFoundException('الإصدار غير موجود');
    }

    if (!allowedFrom.includes(release.status)) {
      throw new BadRequestException(
        `لا يمكن تحويل الإصدار من "${release.status}" إلى "${to}"`,
      );
    }

    return this.prisma.release.update({
      where: { uuid },
      data: { status: to as any, ...extraData },
      include: { distributions: true },
    });
  }

  // ── Helper: ربط الأجهزة الحالية بإصدار أُنشئ أو عُدّل رقم بنائه ───────
  private async _syncDeviceInstallationsForRelease(
    appId: number,
    releaseId: number,
    versionCode: number,
  ) {
    if (!this.prisma.deviceInstallation?.updateMany) return;
    try {
      await this.prisma.deviceInstallation.updateMany({
        where: { appId, currentBuild: versionCode },
        data: { releaseId },
      });

      if (versionCode >= 1 && versionCode <= 999) {
        await this.prisma.deviceInstallation.updateMany({
          where: {
            appId,
            currentBuild: { in: [1000 + versionCode, 2000 + versionCode] },
            releaseId: null,
          },
          data: { releaseId },
        });
      }
    } catch (error) {
      this.logger.warn(
        `Failed to sync devices for release=${releaseId}: ${error.message}`,
      );
    }
  }

  private async _resyncReleaseDeviceLinksAfterVersionChange(
    appId: number,
    releaseId: number,
    newVersionCode: number,
  ) {
    if (!this.prisma.deviceInstallation?.updateMany) return;
    try {
      await this.prisma.deviceInstallation.updateMany({
        where: { appId, releaseId },
        data: { releaseId: null },
      });
      await this._syncDeviceInstallationsForRelease(
        appId,
        releaseId,
        newVersionCode,
      );
    } catch (error) {
      this.logger.warn(
        `Failed to resync devices after versionCode change for release=${releaseId}: ${error.message}`,
      );
    }
  }
}
