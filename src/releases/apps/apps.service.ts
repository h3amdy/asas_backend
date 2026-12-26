import { Injectable, NotFoundException, ConflictException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateAppDto } from '../dto/create-app.dto';
import { UpdateAppDto } from '../dto/update-app.dto';
import { countDevicesByReleaseId } from '../update-check/build-number.util';

@Injectable()
export class AppsService {
  constructor(private prisma: PrismaService) {}

  /** قائمة التطبيقات مع آخر إصدار وعدد الأجهزة */
  async findAll() {
    const apps = await this.prisma.app.findMany({
      where: { isDeleted: false },
      include: {
        school: { select: { id: true, name: true, schoolCode: true } },
        releases: {
          where: { isDeleted: false, status: 'PUBLISHED' },
          orderBy: { versionCode: 'desc' },
          take: 1,
          select: {
            uuid: true,
            versionName: true,
            versionCode: true,
            status: true,
            publishedAt: true,
          },
        },
        _count: {
          select: {
            releases: { where: { isDeleted: false } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    // عدد الأجهزة لكل تطبيق (بناءً على appId وليس appCode النصي)
    const deviceCounts = await this.prisma.deviceInstallation.groupBy({
      by: ['appId'],
      where: { appId: { not: null } },
      _count: { id: true },
    });
    const deviceMap = new Map(
      deviceCounts.map((d) => [d.appId as number, d._count.id]),
    );

    return apps.map((app) => ({
      ...app,
      latestRelease: app.releases[0] || null,
      releases: undefined,
      deviceCount: deviceMap.get(app.id) || 0,
      releaseCount: app._count.releases,
      _count: undefined,
    }));
  }

  /** تفاصيل تطبيق واحد */
  async findOne(uuid: string) {
    const app = await this.prisma.app.findUnique({
      where: { uuid },
      include: {
        school: { select: { id: true, name: true, schoolCode: true } },
        releases: {
          where: { isDeleted: false },
          orderBy: { versionCode: 'desc' },
          include: {
            distributions: true,
          },
        },
      },
    });

    if (!app || app.isDeleted) {
      throw new NotFoundException('التطبيق غير موجود');
    }

    const buildCounts = await this.prisma.deviceInstallation.groupBy({
      by: ['currentBuild'],
      where: { appId: app.id },
      _count: { id: true },
    });
    const deviceCountByRelease = countDevicesByReleaseId(
      app.releases,
      buildCounts,
    );

    return {
      ...app,
      releases: app.releases.map((release) => ({
        ...release,
        _count: {
          deviceInstallations: deviceCountByRelease.get(release.id) ?? 0,
        },
      })),
    };
  }

  /** إنشاء تطبيق جديد */
  async create(dto: CreateAppDto) {
    // التحقق من عدم تكرار الكود
    const existing = await this.prisma.app.findUnique({
      where: { code: dto.code },
    });
    if (existing) {
      throw new ConflictException(`التطبيق بالكود "${dto.code}" موجود مسبقاً`);
    }

    // التحقق من المدرسة إن وُجدت
    if (dto.schoolId) {
      const school = await this.prisma.school.findUnique({
        where: { id: dto.schoolId },
      });
      if (!school) {
        throw new NotFoundException('المدرسة غير موجودة');
      }
    }

    return this.prisma.app.create({
      data: {
        code: dto.code,
        name: dto.name,
        description: dto.description,
        appType: dto.appType as any,
        packageName: dto.packageName,
        bundleId: dto.bundleId,
        schoolId: dto.schoolId,
        platforms: (dto.platforms as any) || ['ANDROID'],
      },
      include: {
        school: { select: { id: true, name: true, schoolCode: true } },
      },
    });
  }

  /** تعديل تطبيق */
  async update(uuid: string, dto: UpdateAppDto) {
    const app = await this.prisma.app.findUnique({ where: { uuid } });
    if (!app || app.isDeleted) {
      throw new NotFoundException('التطبيق غير موجود');
    }

    // التحقق من عدم تكرار الكود إن تغيّر
    if (dto.code && dto.code !== app.code) {
      const existing = await this.prisma.app.findUnique({
        where: { code: dto.code },
      });
      if (existing) {
        throw new ConflictException(
          `التطبيق بالكود "${dto.code}" موجود مسبقاً`,
        );
      }
    }

    const updateData = {
      ...(dto.code !== undefined && { code: dto.code }),
      ...(dto.name !== undefined && { name: dto.name }),
      ...(dto.description !== undefined && { description: dto.description }),
      ...(dto.appType !== undefined && { appType: dto.appType as any }),
      ...(dto.packageName !== undefined && { packageName: dto.packageName }),
      ...(dto.bundleId !== undefined && { bundleId: dto.bundleId }),
      ...(dto.schoolId !== undefined && { schoolId: dto.schoolId }),
      ...(dto.platforms !== undefined && {
        platforms: dto.platforms as any,
      }),
      ...(dto.status !== undefined && { status: dto.status as any }),
    };

    if (dto.code !== undefined && dto.code !== app.code) {
      const [updatedApp] = await this.prisma.$transaction([
        this.prisma.app.update({
          where: { uuid },
          data: updateData,
          include: {
            school: { select: { id: true, name: true, schoolCode: true } },
          },
        }),
        this.prisma.deviceInstallation.updateMany({
          where: { appId: app.id },
          data: { appCode: dto.code },
        }),
      ]);
      return updatedApp;
    }

    return this.prisma.app.update({
      where: { uuid },
      data: updateData,
      include: {
        school: { select: { id: true, name: true, schoolCode: true } },
      },
    });
  }
}
