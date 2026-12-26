import { BadRequestException } from '@nestjs/common';
import { ReleasesService } from './releases.service';

describe('ReleasesService.publish — Monotonic versionCode guard', () => {
  const buildService = (opts: {
    target: {
      id: number;
      uuid: string;
      appId: number;
      versionName: string;
      versionCode: number;
      status: string;
      hasDistribution?: boolean;
    };
    highestPreviouslyPublished: {
      versionCode: number;
      versionName: string;
      status: string;
    } | null;
  }) => {
    const releaseRecord = {
      ...opts.target,
      isDeleted: false,
      distributions:
        opts.target.hasDistribution === false
          ? []
          : [{ id: 1, isEnabled: true, downloadUrl: 'https://example.com' }],
    };

    const prisma = {
      release: {
        findUnique: jest.fn().mockResolvedValue(releaseRecord),
        findFirst: jest.fn().mockResolvedValue(opts.highestPreviouslyPublished),
        update: jest.fn().mockImplementation(async ({ data }) => ({
          ...releaseRecord,
          ...data,
        })),
      },
    };

    return { service: new ReleasesService(prisma as any), prisma };
  };

  it('allows publishing 2.0.1+10017 when highest previously published is 1.3.9 (22)', async () => {
    const { service, prisma } = buildService({
      target: {
        id: 20,
        uuid: 'rel-10017',
        appId: 1,
        versionName: '2.0.1',
        versionCode: 10017,
        status: 'DRAFT',
      },
      highestPreviouslyPublished: {
        versionCode: 22,
        versionName: '1.3.9',
        status: 'REVOKED',
      },
    });

    const published = await service.publish('rel-10017');
    expect(published.status).toBe('PUBLISHED');
    expect(prisma.release.update).toHaveBeenCalledTimes(1);
  });

  it('allows publishing 2.0.2+10018 after 2.0.1+10017', async () => {
    const { service } = buildService({
      target: {
        id: 21,
        uuid: 'rel-10018',
        appId: 1,
        versionName: '2.0.2',
        versionCode: 10018,
        status: 'TESTING',
      },
      highestPreviouslyPublished: {
        versionCode: 10017,
        versionName: '2.0.1',
        status: 'PUBLISHED',
      },
    });

    const published = await service.publish('rel-10018');
    expect(published.status).toBe('PUBLISHED');
  });

  it('blocks publishing a lower versionCode (e.g. 16 or 2016 or 10016) after 10017', async () => {
    for (const lowerCode of [16, 2016, 10016]) {
      const { service, prisma } = buildService({
        target: {
          id: 25,
          uuid: `rel-${lowerCode}`,
          appId: 1,
          versionName: '2.0.0',
          versionCode: lowerCode,
          status: 'DRAFT',
        },
        highestPreviouslyPublished: {
          versionCode: 10017,
          versionName: '2.0.1',
          status: 'PUBLISHED',
        },
      });

      await expect(service.publish(`rel-${lowerCode}`)).rejects.toThrow(
        BadRequestException,
      );
      expect(prisma.release.update).not.toHaveBeenCalled();
    }
  });

  it('blocks publishing an equal versionCode (10017) when highest previously published is 10017', async () => {
    const { service, prisma } = buildService({
      target: {
        id: 26,
        uuid: 'rel-dup',
        appId: 1,
        versionName: '2.0.1-dup',
        versionCode: 10017,
        status: 'DRAFT',
      },
      highestPreviouslyPublished: {
        versionCode: 10017,
        versionName: '2.0.1',
        status: 'DEPRECATED',
      },
    });

    await expect(service.publish('rel-dup')).rejects.toThrow(
      BadRequestException,
    );
    expect(prisma.release.update).not.toHaveBeenCalled();
  });

  it('allows publishing first release when no previously published release exists', async () => {
    const { service } = buildService({
      target: {
        id: 30,
        uuid: 'rel-first',
        appId: 9,
        versionName: '2.0.1',
        versionCode: 10017,
        status: 'DRAFT',
      },
      highestPreviouslyPublished: null,
    });

    const published = await service.publish('rel-first');
    expect(published.status).toBe('PUBLISHED');
  });

  it('still blocks publishing without any enabled distribution', async () => {
    const { service, prisma } = buildService({
      target: {
        id: 31,
        uuid: 'rel-nodist',
        appId: 1,
        versionName: '2.0.1',
        versionCode: 10017,
        status: 'DRAFT',
        hasDistribution: false,
      },
      highestPreviouslyPublished: null,
    });

    await expect(service.publish('rel-nodist')).rejects.toThrow(
      BadRequestException,
    );
    expect(prisma.release.findFirst).not.toHaveBeenCalled();
  });
});

describe('ReleasesService.findByApp — Dynamic per-release device counting', () => {
  it('counts devices by actual currentBuild across DRAFT/PUBLISHED/REVOKED releases and merges legacy split-ABI builds', async () => {
    const prisma = {
      app: {
        findUnique: jest.fn().mockResolvedValue({
          id: 1,
          uuid: 'app-public',
          code: 'PUBLIC',
          isDeleted: false,
        }),
      },
      release: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 12,
            versionName: '2.0.1',
            versionCode: 10017,
            status: 'DRAFT',
            distributions: [],
            _count: { schoolAssignments: 0 },
          },
          {
            id: 6,
            versionName: '1.3.9',
            versionCode: 22,
            status: 'REVOKED',
            distributions: [],
            _count: { schoolAssignments: 1 },
          },
          {
            id: 11,
            versionName: '2.0.0',
            versionCode: 16,
            status: 'DRAFT',
            distributions: [],
            _count: { schoolAssignments: 2 },
          },
        ]),
      },
      deviceInstallation: {
        groupBy: jest.fn().mockResolvedValue([
          { currentBuild: 10017, _count: { id: 1034 } },
          { currentBuild: 16, _count: { id: 1949 } },
          { currentBuild: 2016, _count: { id: 333 } },
          { currentBuild: 15, _count: { id: 4356 } },
        ]),
      },
    };

    const service = new ReleasesService(prisma as any);
    const result = await service.findByApp('app-public');

    expect(prisma.deviceInstallation.groupBy).toHaveBeenCalledWith({
      by: ['currentBuild'],
      where: { appId: 1 },
      _count: { id: true },
    });

    const byId = new Map(result.map((r) => [r.id, r]));
    expect(byId.get(12)?._count).toEqual({
      schoolAssignments: 0,
      deviceInstallations: 1034,
    });
    expect(byId.get(11)?._count).toEqual({
      schoolAssignments: 2,
      deviceInstallations: 2282,
    });
    expect(byId.get(6)?._count).toEqual({
      schoolAssignments: 1,
      deviceInstallations: 0,
    });
  });
});
