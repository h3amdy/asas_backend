import { UpdateCheckService } from './update-check.service';
import {
  countDevicesByReleaseId,
  getCandidateReleaseVersionCodes,
  normalizeLegacySplitBuildForThreshold,
  resolveReleaseIdForBuild,
} from './build-number.util';

describe('normalizeLegacySplitBuildForThreshold', () => {
  it('normalizes verified legacy split-per-abi builds (1001..2999) when threshold < 1000', () => {
    expect(normalizeLegacySplitBuildForThreshold(2013, 15)).toBe(13);
    expect(normalizeLegacySplitBuildForThreshold(2015, 15)).toBe(15);
    expect(normalizeLegacySplitBuildForThreshold(2016, 15)).toBe(16);
    expect(normalizeLegacySplitBuildForThreshold(1013, 15)).toBe(13);
    expect(normalizeLegacySplitBuildForThreshold(1015, 15)).toBe(15);
  });

  it('does NOT normalize when threshold >= 1000 (unified build track 10017+)', () => {
    expect(normalizeLegacySplitBuildForThreshold(2013, 10017)).toBe(2013);
    expect(normalizeLegacySplitBuildForThreshold(2015, 10017)).toBe(2015);
    expect(normalizeLegacySplitBuildForThreshold(2016, 10017)).toBe(2016);
    expect(normalizeLegacySplitBuildForThreshold(2016, 1000)).toBe(2016);
  });

  it('does NOT normalize builds outside the legacy split-per-abi range or exact multiples of 1000', () => {
    expect(normalizeLegacySplitBuildForThreshold(15, 15)).toBe(15);
    expect(normalizeLegacySplitBuildForThreshold(16, 15)).toBe(16);
    expect(normalizeLegacySplitBuildForThreshold(1000, 15)).toBe(1000);
    expect(normalizeLegacySplitBuildForThreshold(2000, 15)).toBe(2000);
    expect(normalizeLegacySplitBuildForThreshold(3000, 15)).toBe(3000);
    expect(normalizeLegacySplitBuildForThreshold(3015, 15)).toBe(3015);
    expect(normalizeLegacySplitBuildForThreshold(10017, 15)).toBe(10017);
    expect(normalizeLegacySplitBuildForThreshold(10018, 15)).toBe(10018);
    expect(normalizeLegacySplitBuildForThreshold(10019, 15)).toBe(10019);
  });
});

describe('build-number release matching helpers', () => {
  it('getCandidateReleaseVersionCodes returns exact build first and legacy base build for 1001..2999', () => {
    expect(getCandidateReleaseVersionCodes(2016)).toEqual([2016, 16]);
    expect(getCandidateReleaseVersionCodes(1013)).toEqual([1013, 13]);
    expect(getCandidateReleaseVersionCodes(16)).toEqual([16]);
    expect(getCandidateReleaseVersionCodes(1000)).toEqual([1000]);
    expect(getCandidateReleaseVersionCodes(2000)).toEqual([2000]);
    expect(getCandidateReleaseVersionCodes(10017)).toEqual([10017]);
  });

  it('resolveReleaseIdForBuild prioritizes exact match over legacy base build', () => {
    const map = new Map<number, number>([
      [16, 11],
      [2016, 99],
      [10017, 12],
    ]);
    expect(resolveReleaseIdForBuild(2016, map)).toBe(99);
    expect(resolveReleaseIdForBuild(1016, map)).toBe(11);
    expect(resolveReleaseIdForBuild(16, map)).toBe(11);
    expect(resolveReleaseIdForBuild(10017, map)).toBe(12);
    expect(resolveReleaseIdForBuild(15, map)).toBeNull();
  });

  it('countDevicesByReleaseId aggregates exact and legacy split-ABI counts per release', () => {
    const releases = [
      { id: 12, versionCode: 10017 },
      { id: 11, versionCode: 16 },
      { id: 6, versionCode: 22 },
    ];
    const buildCounts = [
      { currentBuild: 10017, _count: { id: 1034 } },
      { currentBuild: 16, _count: { id: 1949 } },
      { currentBuild: 2016, _count: { id: 333 } },
      { currentBuild: 1016, _count: { id: 2 } },
      { currentBuild: 15, _count: { id: 4356 } },
    ];
    const counts = countDevicesByReleaseId(releases, buildCounts);
    expect(counts.get(12)).toBe(1034);
    expect(counts.get(11)).toBe(2284);
    expect(counts.get(6)).toBeUndefined();
  });
});

describe('UpdateCheckService — 10017 unified track & historical build normalization', () => {
  const buildService = (opts: {
    appStatus?: string;
    latestRelease: {
      id: number;
      versionName: string;
      versionCode: number;
      updatePolicy: 'OPTIONAL' | 'REQUIRED';
      minimumSupportedVersionCode: number | null;
    } | null;
    installedReleases?: Array<{ id: number; versionCode: number }>;
  }) => {
    const prisma = {
      app: {
        findUnique: jest.fn().mockResolvedValue({
          id: 1,
          code: 'PUBLIC',
          status: opts.appStatus ?? 'ACTIVE',
          isDeleted: false,
        }),
      },
      school: {
        findUnique: jest.fn().mockResolvedValue(null),
      },
      schoolReleaseAssignment: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      release: {
        findFirst: jest.fn().mockResolvedValue(
          opts.latestRelease
            ? {
                ...opts.latestRelease,
                releaseNotesAr: 'تحديث جديد',
                checksum: null,
                distributions: [
                  {
                    downloadUrl:
                      'https://play.google.com/store/apps/details?id=com.mafhooom.schools',
                    fileSize: null,
                  },
                ],
              }
            : null,
        ),
        findMany: jest.fn().mockResolvedValue(opts.installedReleases ?? []),
      },
      deviceInstallation: {
        upsert: jest.fn().mockResolvedValue({}),
      },
    };

    const service = new UpdateCheckService(prisma as any);
    return { service, prisma };
  };

  const makeDto = (currentVersion: string, currentBuild: number) => ({
    appCode: 'PUBLIC',
    packageName: 'com.mafhooom.schools',
    platform: 'ANDROID' as any,
    currentVersion,
    currentBuild,
    installationId: `dev-${currentBuild}`,
  });

  describe('Transition release 2.0.1+10017 (OPTIONAL, minimumSupportedVersionCode = 15)', () => {
    const release = {
      id: 20,
      versionName: '2.0.1',
      versionCode: 10017,
      updatePolicy: 'OPTIONAL' as const,
      minimumSupportedVersionCode: 15,
    };

    it.each([
      ['1.3.2', 11, true, 'REQUIRED'],
      ['1.4.1', 13, true, 'REQUIRED'],
      ['1.4.1 (split-abi)', 2013, true, 'REQUIRED'],
      ['1.4.1 (armeabi-v7a)', 1013, true, 'REQUIRED'],
      ['1.5.0', 15, true, 'OPTIONAL'],
      ['1.5.0 (split-abi)', 2015, true, 'OPTIONAL'],
      ['2.0.0', 16, true, 'OPTIONAL'],
      ['2.0.0 (split-abi)', 2016, true, 'OPTIONAL'],
      ['2.0.1 (unified)', 10017, false, 'NONE'],
    ])(
      'device %s (build %i) → updateAvailable=%s, policy=%s',
      async (ver, build, expectedAvailable, expectedPolicy) => {
        const { service } = buildService({ latestRelease: release });
        const res = await service.checkUpdate(makeDto(ver, build));

        expect(res.updateAvailable).toBe(expectedAvailable);
        expect(res.updatePolicy).toBe(expectedPolicy);
        if (expectedAvailable) {
          expect(res.latestBuild).toBe(10017);
          expect(res.latestVersion).toBe('2.0.1');
        }
      },
    );
  });

  describe('Force-all transition 2.0.1+10017 (OPTIONAL, minimumSupportedVersionCode = 10017)', () => {
    const release = {
      id: 20,
      versionName: '2.0.1',
      versionCode: 10017,
      updatePolicy: 'OPTIONAL' as const,
      minimumSupportedVersionCode: 10017,
    };

    it.each([11, 13, 15, 16, 2013, 2015, 2016])(
      'legacy build %i is forced to REQUIRED',
      async (build) => {
        const { service } = buildService({ latestRelease: release });
        const res = await service.checkUpdate(makeDto('old', build));
        expect(res.updateAvailable).toBe(true);
        expect(res.updatePolicy).toBe('REQUIRED');
      },
    );

    it('build 10017 receives NONE', async () => {
      const { service } = buildService({ latestRelease: release });
      const res = await service.checkUpdate(makeDto('2.0.1', 10017));
      expect(res.updateAvailable).toBe(false);
      expect(res.updatePolicy).toBe('NONE');
    });
  });

  describe('Follow-up unified releases 2.0.2+10018 (min=10017) & 2.1.0+10019 (REQUIRED)', () => {
    it('2.0.2+10018 with min=10017: 15/16/2015/2016 → REQUIRED, 10017 → OPTIONAL, 10018 → NONE', async () => {
      const { service } = buildService({
        latestRelease: {
          id: 21,
          versionName: '2.0.2',
          versionCode: 10018,
          updatePolicy: 'OPTIONAL',
          minimumSupportedVersionCode: 10017,
        },
      });

      for (const legacyBuild of [15, 16, 2015, 2016]) {
        const r = await service.checkUpdate(makeDto('old', legacyBuild));
        expect(r.updateAvailable).toBe(true);
        expect(r.updatePolicy).toBe('REQUIRED');
      }

      const r10017 = await service.checkUpdate(makeDto('2.0.1', 10017));
      expect(r10017.updateAvailable).toBe(true);
      expect(r10017.updatePolicy).toBe('OPTIONAL');

      const r10018 = await service.checkUpdate(makeDto('2.0.2', 10018));
      expect(r10018.updateAvailable).toBe(false);
      expect(r10018.updatePolicy).toBe('NONE');
    });

    it('2.1.0+10019 with REQUIRED policy requires upgrade for 10017 and 10018, NONE for 10019', async () => {
      const { service } = buildService({
        latestRelease: {
          id: 22,
          versionName: '2.1.0',
          versionCode: 10019,
          updatePolicy: 'REQUIRED',
          minimumSupportedVersionCode: null,
        },
      });

      for (const b of [15, 16, 2015, 2016, 10017, 10018]) {
        const r = await service.checkUpdate(makeDto('prev', b));
        expect(r.updateAvailable).toBe(true);
        expect(r.updatePolicy).toBe('REQUIRED');
      }

      const r10019 = await service.checkUpdate(makeDto('2.1.0', 10019));
      expect(r10019.updateAvailable).toBe(false);
      expect(r10019.updatePolicy).toBe('NONE');
    });
  });

  describe('Archived app isolation', () => {
    it('returns NONE and performs no device upsert when app is ARCHIVED', async () => {
      const { service, prisma } = buildService({
        appStatus: 'ARCHIVED',
        latestRelease: {
          id: 20,
          versionName: '2.0.1',
          versionCode: 10017,
          updatePolicy: 'REQUIRED',
          minimumSupportedVersionCode: 10017,
        },
      });

      const res = await service.checkUpdate(makeDto('1.5.0', 15));
      expect(res.updateAvailable).toBe(false);
      expect(res.updatePolicy).toBe('NONE');
      expect(prisma.deviceInstallation.upsert).not.toHaveBeenCalled();
    });
  });

  describe('Installed releaseId linking & appCode sync', () => {
    it('links releaseId to actual installed release even when no PUBLISHED targetRelease exists', async () => {
      const { service, prisma } = buildService({
        latestRelease: null,
        installedReleases: [{ id: 12, versionCode: 10017 }],
      });

      const res = await service.checkUpdate(makeDto('2.0.1', 10017));
      expect(res.updateAvailable).toBe(false);
      expect(prisma.release.findMany).toHaveBeenCalledWith({
        where: {
          appId: 1,
          versionCode: { in: [10017] },
          isDeleted: false,
        },
        select: { id: true, versionCode: true },
      });
      expect(prisma.deviceInstallation.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({
            appCode: 'PUBLIC',
            releaseId: 12,
          }),
          update: expect.objectContaining({
            appCode: 'PUBLIC',
            releaseId: 12,
          }),
        }),
      );
    });

    it('links releaseId to installed build (not targetRelease.id) when a newer PUBLISHED release exists', async () => {
      const { service, prisma } = buildService({
        latestRelease: {
          id: 99,
          versionName: '2.0.3',
          versionCode: 10019,
          updatePolicy: 'OPTIONAL',
          minimumSupportedVersionCode: null,
        },
        installedReleases: [{ id: 11, versionCode: 16 }],
      });

      const res = await service.checkUpdate(makeDto('2.0.0', 2016));
      expect(res.updateAvailable).toBe(true);
      expect(prisma.release.findMany).toHaveBeenCalledWith({
        where: {
          appId: 1,
          versionCode: { in: [2016, 16] },
          isDeleted: false,
        },
        select: { id: true, versionCode: true },
      });
      expect(prisma.deviceInstallation.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({ releaseId: 11 }),
          update: expect.objectContaining({ releaseId: 11, appCode: 'PUBLIC' }),
        }),
      );
    });

    it('prefers exact match over legacy base build when both exist', async () => {
      const { service, prisma } = buildService({
        latestRelease: null,
        installedReleases: [
          { id: 11, versionCode: 16 },
          { id: 44, versionCode: 2016 },
        ],
      });

      await service.checkUpdate(makeDto('2.0.0', 2016));
      expect(prisma.deviceInstallation.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({ releaseId: 44 }),
          update: expect.objectContaining({ releaseId: 44 }),
        }),
      );
    });

    it('stores releaseId: null when device build has no matching release instead of targetRelease.id', async () => {
      const { service, prisma } = buildService({
        latestRelease: {
          id: 99,
          versionName: '2.0.3',
          versionCode: 10019,
          updatePolicy: 'OPTIONAL',
          minimumSupportedVersionCode: null,
        },
        installedReleases: [],
      });

      await service.checkUpdate(makeDto('1.5.0', 15));
      expect(prisma.deviceInstallation.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({ releaseId: null }),
          update: expect.objectContaining({ releaseId: null, appCode: 'PUBLIC' }),
        }),
      );
    });
  });
});
