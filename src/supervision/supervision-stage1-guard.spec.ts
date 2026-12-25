// src/supervision/supervision-stage1-guard.spec.ts
import { SupervisionPdfExportService } from './exports/supervision-pdf-export.service';
import { markDirtySchoolTermByLessonAfterCommit } from './reporting/helpers/dirty-snapshot.helper';
import {
  isSupervisionPortalEnabled,
  SupervisionPortalEnabledMiddleware,
} from './supervision-feature-flag';

describe('Supervision Stage-1 Guard (SUPERVISION_PORTAL_ENABLED=false)', () => {
  const originalFlag = process.env.SUPERVISION_PORTAL_ENABLED;

  afterEach(() => {
    if (originalFlag === undefined) {
      delete process.env.SUPERVISION_PORTAL_ENABLED;
    } else {
      process.env.SUPERVISION_PORTAL_ENABLED = originalFlag;
    }
  });

  it('defaults to enabled when env var is unset or true', () => {
    delete process.env.SUPERVISION_PORTAL_ENABLED;
    expect(isSupervisionPortalEnabled()).toBe(true);
    process.env.SUPERVISION_PORTAL_ENABLED = 'true';
    expect(isSupervisionPortalEnabled()).toBe(true);
  });

  it('skips M4 dirty-snapshot SQL completely when disabled so Stage-1 tx never aborts', async () => {
    process.env.SUPERVISION_PORTAL_ENABLED = 'false';
    const executeRaw = jest.fn();
    const res = await markDirtySchoolTermByLessonAfterCommit(
      { $executeRaw: executeRaw, $transaction: jest.fn() },
      123,
      'QUIZ_SUBMIT',
    );
    expect(res).toBe(false);
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it('skips M5 PDF startup sweep and expired cleanup timer queries when disabled', async () => {
    process.env.SUPERVISION_PORTAL_ENABLED = 'false';
    const updateMany = jest.fn();
    const findMany = jest.fn();
    const prismaMock = {
      supervisionPdfExportJob: { updateMany, findMany },
    } as any;
    const svc = new SupervisionPdfExportService(prismaMock, {} as any);
    try {
      await svc.onModuleInit();
      await svc.cleanupExpiredJobs();
      expect(updateMany).not.toHaveBeenCalled();
      expect(findMany).not.toHaveBeenCalled();
    } finally {
      svc.onModuleDestroy();
    }
  });

  it('returns 503 SUPERVISION_MAINTENANCE on portal routes when disabled and calls next when enabled', () => {
    const mw = new SupervisionPortalEnabledMiddleware();
    const next = jest.fn();
    const json = jest.fn();
    const status = jest.fn().mockReturnValue({ json });

    process.env.SUPERVISION_PORTAL_ENABLED = 'false';
    mw.use({} as any, { status } as any, next);
    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ errorCode: 'SUPERVISION_MAINTENANCE' }),
    );
    expect(next).not.toHaveBeenCalled();

    process.env.SUPERVISION_PORTAL_ENABLED = 'true';
    mw.use({} as any, { status } as any, next);
    expect(next).toHaveBeenCalledTimes(1);
  });
});
