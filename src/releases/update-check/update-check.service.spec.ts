import { UpdateCheckService } from './update-check.service';
import { normalizeLegacySplitBuildForThreshold } from './build-number.util';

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
});
