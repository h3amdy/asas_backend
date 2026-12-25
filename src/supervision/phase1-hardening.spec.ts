// src/supervision/phase1-hardening.spec.ts
import {
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { THROTTLER_LIMIT } from '@nestjs/throttler/dist/throttler.constants';
import { runEnvironmentValidation } from '../config/environment-safety';
import { SupervisionAdminController } from './admin/supervision-admin.controller';
import { SupervisionAdminService } from './admin/supervision-admin.service';
import { SupervisionUserThrottlerGuard } from './auth/guards/supervision-user-throttler.guard';
import { resolveSupervisionJwtSecret } from './auth/supervision-auth.module';
import { SupervisionPdfExportController } from './exports/supervision-pdf-export.controller';
import { SupervisionGuidanceController } from './guidance/supervision-guidance.controller';
import { SupervisionLessonPreviewController } from './preview/supervision-lesson-preview.controller';
import {
  buildNormalizedContainsPattern,
  escapeLikePattern,
  normalizeArabicSearch,
} from './reporting/helpers/arabic-search.helper';
import {
  isPgStatementTimeoutError,
  resetReportingQuerySemaphoreForTesting,
  runBoundedReadQuery,
} from './reporting/helpers/reporting-query-timeout.helper';
import { SupervisionReportingContextService } from './reporting/supervision-reporting-context.service';
import { SupervisionReportingController } from './reporting/supervision-reporting.controller';

describe('Supervision Portal Phase 1 Hardening', () => {
  const ORIGINAL_ENV = process.env;

  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  describe('H5 — SUPERVISION_JWT_SECRET startup validation & resolution', () => {
    const baseProdEnv = () => {
      process.env.APP_ENV = 'production';
      process.env.DATABASE_URL = 'postgresql://user:pass@127.0.0.1:5432/asasprod';
      process.env.MEDIA_STORAGE_PATH = '/var/data/asas/media';
      process.env.BACKUP_STORAGE_PATH = '/var/backups/mafhooom';
      process.env.JWT_SECRET = 'A_Very_Strong_Main_App_Jwt_Secret_1234567890_XYZ!';
      process.env.IMPORT_CREDENTIALS_ENC_KEY = 'A_Very_Strong_Import_Enc_Key_1234567890_ABC!';
      process.env.SUPERVISION_PORTAL_ENABLED = 'true';
    };

    it('rejects missing SUPERVISION_JWT_SECRET in production when portal is enabled', () => {
      baseProdEnv();
      delete process.env.SUPERVISION_JWT_SECRET;
      const res = runEnvironmentValidation();
      expect(res.valid).toBe(false);
      expect(res.errors.some((e) => e.includes('SUPERVISION_JWT_SECRET'))).toBe(true);
    });

    it('rejects SUPERVISION_JWT_SECRET matching JWT_SECRET in production', () => {
      baseProdEnv();
      process.env.SUPERVISION_JWT_SECRET = process.env.JWT_SECRET;
      const res = runEnvironmentValidation();
      expect(res.valid).toBe(false);
      expect(res.errors.some((e) => e.includes('مختلفاً عن JWT_SECRET'))).toBe(true);
    });

    it('rejects weak/default SUPERVISION_JWT_SECRET in production', () => {
      baseProdEnv();
      process.env.SUPERVISION_JWT_SECRET = 'SUPER_SECRET_ASAS';
      const res = runEnvironmentValidation();
      expect(res.valid).toBe(false);
      expect(res.errors.some((e) => e.includes('ضعيف'))).toBe(true);
    });

    it('passes when distinct strong SUPERVISION_JWT_SECRET is set in production', () => {
      baseProdEnv();
      process.env.SUPERVISION_JWT_SECRET =
        'Completely_Distinct_Supervision_Jwt_Secret_9876543210_QRS!';
      const res = runEnvironmentValidation();
      expect(res.errors.filter((e) => e.includes('SUPERVISION_JWT_SECRET'))).toHaveLength(0);
    });

    it('skips SUPERVISION_JWT_SECRET enforcement and allows boot when portal is explicitly disabled', () => {
      baseProdEnv();
      process.env.SUPERVISION_PORTAL_ENABLED = 'false';
      delete process.env.SUPERVISION_JWT_SECRET;
      const res = runEnvironmentValidation();
      expect(res.errors.filter((e) => e.includes('SUPERVISION_JWT_SECRET'))).toHaveLength(0);

      const disabledSecret = resolveSupervisionJwtSecret();
      expect(disabledSecret).toBeTruthy();
      expect(disabledSecret.length).toBeGreaterThanOrEqual(32);
      expect(disabledSecret).not.toBe(process.env.JWT_SECRET);
      expect(disabledSecret).not.toBe('SUPER_SECRET_ASAS');
    });

    it('resolveSupervisionJwtSecret throws in production when unset and never falls back to static literal', () => {
      baseProdEnv();
      delete process.env.SUPERVISION_JWT_SECRET;
      expect(() => resolveSupervisionJwtSecret()).toThrow(/SUPERVISION_JWT_SECRET/);

      process.env.APP_ENV = 'local';
      delete process.env.JWT_SECRET;
      const ephemeral = resolveSupervisionJwtSecret();
      expect(ephemeral).toBeTruthy();
      expect(ephemeral).not.toBe('SUPER_SECRET_ASAS');
      expect(ephemeral.length).toBeGreaterThanOrEqual(32);
    });
  });

  describe('C2 — SupervisionUserThrottlerGuard & @Throttle metadata', () => {
    it('tracks authenticated requests by supervisionActor.userUuid and falls back to IP', async () => {
      const guard = Object.create(SupervisionUserThrottlerGuard.prototype) as any;
      const getTracker = SupervisionUserThrottlerGuard.prototype['getTracker'].bind(guard);

      await expect(
        getTracker({ supervisionActor: { userUuid: 'user-uuid-123' }, ip: '1.2.3.4' }),
      ).resolves.toBe('sup_user:user-uuid-123');

      await expect(getTracker({ ip: '10.0.0.9' })).resolves.toBe('10.0.0.9');
    });

    it('defines BOTH short and long throttle limits on Reporting, Admin, and Guidance controllers', () => {
      for (const ctrl of [
        SupervisionReportingController,
        SupervisionAdminController,
        SupervisionGuidanceController,
      ]) {
        const shortLimit = Reflect.getMetadata(`${THROTTLER_LIMIT}short`, ctrl);
        const longLimit = Reflect.getMetadata(`${THROTTLER_LIMIT}long`, ctrl);
        expect(typeof shortLimit).toBe('number');
        expect(shortLimit).toBeGreaterThanOrEqual(10);
        expect(typeof longLimit).toBe('number');
        expect(longLimit).toBeGreaterThanOrEqual(200);
      }

      const resetShort = Reflect.getMetadata(
        `${THROTTLER_LIMIT}short`,
        SupervisionAdminController.prototype.resetOfficialPassword,
      );
      const resetLong = Reflect.getMetadata(
        `${THROTTLER_LIMIT}long`,
        SupervisionAdminController.prototype.resetOfficialPassword,
      );
      expect(resetShort).toBe(10);
      expect(resetLong).toBe(60);
    });
  });

  describe('C2 — runBoundedReadQuery statement_timeout guardrail', () => {
    it('sets local statement_timeout inside transaction and returns query result', async () => {
      const execSpy = jest.fn().mockResolvedValue(1);
      const querySpy = jest.fn().mockResolvedValue([{ ok: true }]);
      const prismaMock = {
        $transaction: jest.fn(async (cb: any) =>
          cb({ $executeRaw: execSpy, $queryRaw: querySpy }),
        ),
      } as any;

      const out = await runBoundedReadQuery(
        prismaMock,
        (tx) => tx.$queryRaw`SELECT 1`,
        12_000,
      );

      expect(out).toEqual([{ ok: true }]);
      expect(execSpy).toHaveBeenCalledTimes(1);
      expect(prismaMock.$transaction).toHaveBeenCalledWith(
        expect.any(Function),
        expect.objectContaining({ timeout: 14_000, maxWait: 5_000 }),
      );
    });

    it('maps PostgreSQL 57014 statement_timeout into 503 REPORT_QUERY_TIMEOUT', async () => {
      expect(isPgStatementTimeoutError({ code: '57014' })).toBe(true);
      expect(
        isPgStatementTimeoutError({
          message: 'ERROR: canceling statement due to statement timeout',
        }),
      ).toBe(true);

      const prismaMock = {
        $transaction: jest.fn().mockRejectedValue({
          meta: { code: '57014', message: 'statement timeout' },
        }),
      } as any;

      await expect(
        runBoundedReadQuery(prismaMock, async () => [], 5_000),
      ).rejects.toThrow(ServiceUnavailableException);
    });
  });

  describe('H4 — buildMeta snapshot fast-path, caching, and in-flight dedupe', () => {
    it('uses snapshot fast-path, caches result when TTL > 0, deduplicates concurrent calls, and resets via clearMetaCaches()', async () => {
      process.env.SUPERVISION_META_CACHE_TTL_MS = '30000';
      const snapDate = new Date('2026-12-24T12:00:00Z');
      let resolveSnap!: (v: any) => void;
      const queryRaw = jest.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveSnap = resolve;
          }),
      );
      const prismaMock = { $queryRaw: queryRaw } as any;
      const svc = new SupervisionReportingContextService(prismaMock, {} as any);
      const ctx = {
        effectiveSchoolIds: [2, 1],
        termIds: [10],
      } as any;

      const p1 = svc.computeLastStudentSyncAt(ctx, 'SNAPSHOT');
      const p2 = svc.computeLastStudentSyncAt(
        { effectiveSchoolIds: [1, 2], termIds: [10] } as any,
        'SNAPSHOT',
      );
      expect(queryRaw).toHaveBeenCalledTimes(1);

      resolveSnap([{ max_received_at: snapDate }]);
      await expect(Promise.all([p1, p2])).resolves.toEqual([snapDate, snapDate]);

      // Subsequent call hits cache without querying DB again
      await expect(svc.computeLastStudentSyncAt(ctx, 'SNAPSHOT')).resolves.toEqual(
        snapDate,
      );
      expect(queryRaw).toHaveBeenCalledTimes(1);

      // Clearing cache triggers fresh query
      svc.clearMetaCaches();
      queryRaw.mockResolvedValueOnce([{ max_received_at: snapDate }]);
      await expect(svc.computeLastStudentSyncAt(ctx, 'SNAPSHOT')).resolves.toEqual(
        snapDate,
      );
      expect(queryRaw).toHaveBeenCalledTimes(2);
    });
  });

  describe('H6 — Peer PROVINCE_EDUCATION_DIRECTOR protection', () => {
    const actor = {
      userId: 101,
      userUuid: 'dir-1',
      role: 'PROVINCE_EDUCATION_DIRECTOR',
      provinceId: 8,
    } as any;

    const makeServiceWithTarget = (target: any) => {
      const tx = {
        supervisionUser: {
          findFirst: jest.fn().mockResolvedValue(target),
          update: jest.fn().mockResolvedValue({
            ...target,
            updatedAt: new Date('2026-12-25T00:00:00Z'),
          }),
        },
        supervisionAuthSession: {
          updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        },
      };
      const prisma = {
        $transaction: jest.fn((cb: any) => cb(tx)),
      } as any;
      const audit = { recordTx: jest.fn().mockResolvedValue(undefined) } as any;
      return { service: new SupervisionAdminService(prisma, audit), tx };
    };

    it('blocks updateOfficialProfile against another PROVINCE_EDUCATION_DIRECTOR (403)', async () => {
      const { service, tx } = makeServiceWithTarget({
        id: 202,
        uuid: 'dir-2',
        role: 'PROVINCE_EDUCATION_DIRECTOR',
        name: 'مدير آخر',
        phone: null,
        email: null,
        jobTitle: 'مدير عام',
        districtId: null,
      });

      await expect(
        service.updateOfficialProfile(actor, 'dir-2', { name: 'تعديل مرفوض' }),
      ).rejects.toThrow(ForbiddenException);
      expect(tx.supervisionUser.update).not.toHaveBeenCalled();
    });

    it('blocks resetOfficialPassword against another PROVINCE_EDUCATION_DIRECTOR (403)', async () => {
      const { service, tx } = makeServiceWithTarget({
        id: 202,
        uuid: 'dir-2',
        role: 'PROVINCE_EDUCATION_DIRECTOR',
        username: 'dir2',
        name: 'مدير آخر',
        districtId: null,
      });

      await expect(service.resetOfficialPassword(actor, 'dir-2')).rejects.toThrow(
        ForbiddenException,
      );
      expect(tx.supervisionUser.update).not.toHaveBeenCalled();
    });

    it('allows self profile edit and subordinate password reset', async () => {
      const self = makeServiceWithTarget({
        id: 101,
        uuid: 'dir-1',
        role: 'PROVINCE_EDUCATION_DIRECTOR',
        name: 'مدير المحافظة',
        phone: null,
        email: null,
        jobTitle: 'مدير عام',
        districtId: null,
      });
      await expect(
        self.service.updateOfficialProfile(actor, 'dir-1', { phone: '777000111' }),
      ).resolves.toBeDefined();

      const sub = makeServiceWithTarget({
        id: 303,
        uuid: 'sup-1',
        role: 'SUPERVISOR',
        username: 'sup1',
        name: 'موجه أول',
        districtId: 12,
      });
      const resetRes = await sub.service.resetOfficialPassword(actor, 'sup-1');
      expect(resetRes.data.temporaryPassword.length).toBe(14);
      expect(resetRes.data.temporaryPassword).toMatch(/[A-Z]/);
      expect(resetRes.data.temporaryPassword).toMatch(/[a-z]/);
      expect(resetRes.data.temporaryPassword).toMatch(/[2-9]/);
      expect(resetRes.data.temporaryPassword).toMatch(/[@#$%&*!]/);
    });
  });

  describe('Phase 3 — Query semaphore (B2), user throttlers (B4), Arabic search helper (M5)', () => {
    afterEach(() => {
      resetReportingQuerySemaphoreForTesting();
    });

    it('limits concurrent runBoundedReadQuery calls and releases permits on error', async () => {
      resetReportingQuerySemaphoreForTesting(2);
      let active = 0;
      let maxActive = 0;
      const resolvers: Array<() => void> = [];

      const prismaMock = {
        $transaction: jest.fn(async (cb: any) => {
          active++;
          maxActive = Math.max(maxActive, active);
          try {
            return await cb({
              $executeRaw: jest.fn().mockResolvedValue(1),
            });
          } finally {
            active--;
          }
        }),
      } as any;

      const makeTask = (shouldFail: boolean) =>
        runBoundedReadQuery(prismaMock, async () => {
          await new Promise<void>((resolve) => resolvers.push(resolve));
          if (shouldFail) throw new Error('BOOM');
          return 'ok';
        });

      const p1 = makeTask(true);
      const p2 = makeTask(false);
      const p3 = makeTask(false);

      await new Promise((r) => setTimeout(r, 15));
      expect(maxActive).toBe(2);
      expect(resolvers.length).toBe(2);

      // إنهاء المهمة الأولى بخطأ يجب أن يحرر الفتحة لتبدأ المهمة الثالثة فوراً
      resolvers[0]();
      await expect(p1).rejects.toThrow('BOOM');

      await new Promise((r) => setTimeout(r, 15));
      expect(resolvers.length).toBe(3);
      resolvers[1]();
      resolvers[2]();
      await expect(Promise.all([p2, p3])).resolves.toEqual(['ok', 'ok']);
      expect(maxActive).toBe(2);
    });

    it('attaches SupervisionUserThrottlerGuard on PDF export and lesson preview download-url (B4)', () => {
      const pdfGuards =
        Reflect.getMetadata(
          '__guards__',
          SupervisionPdfExportController.prototype.exportPdf,
        ) ?? [];
      expect(pdfGuards).toContain(SupervisionUserThrottlerGuard);

      const previewGuards =
        Reflect.getMetadata(
          '__guards__',
          SupervisionLessonPreviewController.prototype.getMediaDownloadUrl,
        ) ?? [];
      expect(previewGuards).toContain(SupervisionUserThrottlerGuard);
    });

    it('normalizes Arabic text and escapes LIKE wildcards safely (M5)', () => {
      expect(normalizeArabicSearch('  أَحْمَدُ   إبراهيم  آدم  ')).toBe('احمد ابراهيم ادم');
      expect(normalizeArabicSearch('مَدْرَسَـــة مُصْطَفَى')).toBe('مدرسه مصطفي');
      expect(escapeLikePattern('100%_test\\x')).toBe('100\\%\\_test\\\\x');
      expect(buildNormalizedContainsPattern('  أحمد% ')).toBe('%احمد\\%%');
      expect(buildNormalizedContainsPattern('   ـ  ')).toBeNull();
    });
  });
});
