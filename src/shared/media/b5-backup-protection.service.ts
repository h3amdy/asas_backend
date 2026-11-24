// src/shared/media/b5-backup-protection.service.ts
// ═══════════════════════════════════════════════════════════════
// 🛡️ M2 B5 — قفل وحاجز تنسيق الحذف المرتبط بالنسخ الاحتياطي والاستعادة
// مرجع: docs/Media/MEDIA-PROCESSING-ARCH-001.md (v1.8 §3.6) + chat387.md
// ═══════════════════════════════════════════════════════════════
// البروتوكول الذري ذو المرحلتين (Two-Phase Lease Barrier):
// 1. كل عملية حذف (R2 أو محلي) تكتسب إيجاراً ذرياً في media_backup_deletion_leases
//    تحت القفل المشترك pg_advisory_xact_lock(8675309) بعد التحقق من غياب أي
//    BackupJob أو RestoreJob بحالة PENDING أو RUNNING.
// 2. يتجدد الإيجار دورياً عبر Heartbeat باستخدام lease_token مع ساعة رتيبة
//    (performance.now()) وهامش أمان > مهلة طلب R2 المفرد، وينسحب تعاونياً فور بدء
//    مهمة نسخ أو استعادة جديدة دون قتل الطلب الشبكي المفرد الجاري.
// 3. قبل بدء pg_dump أو مراحل الاستعادة، ينتظر المنسق تفريغ جميع الإيجارات النشطة
//    مع حصد الإيجارات المنتهية الصلاحية بعد انهيار العمال.
// 4. فحص BackupInstance يمسح بـ cursor بدون حد take: 100 لحماية كل النسخ المثبّتة.
// ═══════════════════════════════════════════════════════════════

import { Injectable, Logger, Optional } from '@nestjs/common';
import { BackupJobStatus, RestoreJobStatus } from '@prisma/client';
import { randomUUID } from 'crypto';
import * as fsp from 'fs/promises';
import * as os from 'os';
import { performance } from 'perf_hooks';
import { PrismaService } from '../../prisma/prisma.service';
import { VideoMediaConfig } from './video-media.config';

export const BACKUP_COORD_ADVISORY_LOCK = 8675309;

export type DeletionLeaseOperation =
  | 'DELETE_OBJECTS'
  | 'ORPHAN_CLEANUP'
  | 'CLEANUP_LOCAL'
  | 'CLEANUP_DELETED_LOCAL'
  | 'EXPIRED_DIRECT_SESSION';

export interface DeletionLeaseConfig {
  leaseTtlSec: number;
  heartbeatIntervalSec: number;
  safetyMarginSec: number;
}

export interface BackupProtectionCheckResult {
  protected: boolean;
  matchedKeys: string[];
  reason?:
    | 'ACTIVE_BACKUP_JOB_IN_PROGRESS'
    | 'ACTIVE_RESTORE_JOB_IN_PROGRESS'
    | 'LEASE_ACQUIRE_FAILED'
    | 'KEY_IN_ACTIVE_OR_PINNED_BACKUP'
    | 'BACKUP_MANIFEST_UNREADABLE';
  backupNames: string[];
}

export class DeletionLeaseLostError extends Error {
  constructor(
    public readonly reasonCode:
      | 'B5_YIELD_FOR_BACKUP_OR_RESTORE'
      | 'B5_LEASE_EXPIRED_OR_REVOKED'
      | 'B5_LEASE_LOCAL_DEADLINE_EXCEEDED',
    message?: string,
  ) {
    super(message ?? reasonCode);
    this.name = 'DeletionLeaseLostError';
  }
}

export interface ActiveDeletionLeaseHandle {
  readonly leaseToken: string;
  readonly signal: AbortSignal;
  readonly isYieldRequested: boolean;
  readonly isRevoked: boolean;
  ensureActiveOrAbort(): void;
  renewNow(): Promise<boolean>;
  release(): Promise<void>;
}

export type AcquireDeletionLeaseResult =
  | { acquired: true; lease: ActiveDeletionLeaseHandle }
  | { acquired: false; check: BackupProtectionCheckResult };

export interface WaitForDrainOptions {
  ownerLabel: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  maxRounds?: number;
  onWarn?: (
    message: string,
    meta: Record<string, unknown>,
  ) => Promise<void> | void;
}

export interface DrainLeasesResult {
  drained: boolean;
  reapedCount: number;
  waitedMs: number;
  roundsUsed: number;
  activeLeases: Array<{
    leaseToken: string;
    holder: string;
    operation: string;
    acquiredAt: Date;
    expiresAt: Date;
  }>;
}

const DEFAULT_BACKUP_RETENTION_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
const INSTANCE_PAGE_SIZE = 200;

@Injectable()
export class B5BackupProtectionService {
  private readonly logger = new Logger(B5BackupProtectionService.name);
  private readonly defaultLeaseConfig: DeletionLeaseConfig;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() config?: VideoMediaConfig,
  ) {
    const r2TimeoutSec = config?.directUpload?.r2RequestTimeoutSec ?? 30;
    const safetyMarginSec = Math.max(35, r2TimeoutSec + 5);
    const leaseTtlSec = Math.max(120, safetyMarginSec + 85);
    const heartbeatIntervalSec = Math.min(30, Math.floor(leaseTtlSec / 4));
    this.defaultLeaseConfig = {
      leaseTtlSec,
      heartbeatIntervalSec,
      safetyMarginSec,
    };
  }

  getDefaultLeaseConfig(): DeletionLeaseConfig {
    return { ...this.defaultLeaseConfig };
  }

  private resolveAndValidateConfig(
    override?: Partial<DeletionLeaseConfig>,
  ): DeletionLeaseConfig {
    const resolved: DeletionLeaseConfig = {
      leaseTtlSec: override?.leaseTtlSec ?? this.defaultLeaseConfig.leaseTtlSec,
      heartbeatIntervalSec:
        override?.heartbeatIntervalSec ??
        this.defaultLeaseConfig.heartbeatIntervalSec,
      safetyMarginSec:
        override?.safetyMarginSec ?? this.defaultLeaseConfig.safetyMarginSec,
    };
    if (
      !(
        resolved.leaseTtlSec > 0 &&
        resolved.heartbeatIntervalSec > 0 &&
        resolved.safetyMarginSec > 0 &&
        resolved.leaseTtlSec >= resolved.heartbeatIntervalSec * 3 &&
        resolved.safetyMarginSec < resolved.leaseTtlSec &&
        resolved.leaseTtlSec - resolved.safetyMarginSec >
          resolved.heartbeatIntervalSec
      )
    ) {
      throw new Error(
        `INVALID_B5_LEASE_CONFIG: ttl=${resolved.leaseTtlSec}, heartbeat=${resolved.heartbeatIntervalSec}, margin=${resolved.safetyMarginSec}`,
      );
    }
    return resolved;
  }

  private hasTransactionalSqlSupport(): boolean {
    return (
      typeof this.prisma?.$transaction === 'function' &&
      typeof this.prisma?.$executeRaw === 'function' &&
      typeof this.prisma?.$queryRaw === 'function'
    );
  }

  private async findBlockingJobNames(
    client: {
      backupJob?: {
        findFirst: (args: {
          where: { status: { in: BackupJobStatus[] } };
          select: { id: true; uuid: true; status: true };
        }) => Promise<{ id: number; uuid: string; status: string } | null>;
      };
      restoreJob?: {
        findFirst: (args: {
          where: { status: { in: RestoreJobStatus[] } };
          select: { id: true; uuid: true; status: true };
        }) => Promise<{ id: number; uuid: string; status: string } | null>;
      };
    },
    keysForResult: string[],
  ): Promise<BackupProtectionCheckResult | null> {
    if (typeof client?.backupJob?.findFirst === 'function') {
      const activeBackup = await client.backupJob.findFirst({
        where: {
          status: { in: [BackupJobStatus.PENDING, BackupJobStatus.RUNNING] },
        },
        select: { id: true, uuid: true, status: true },
      });
      if (activeBackup) {
        return {
          protected: true,
          matchedKeys: keysForResult,
          reason: 'ACTIVE_BACKUP_JOB_IN_PROGRESS',
          backupNames: [`backup-job:${activeBackup.uuid}`],
        };
      }
    }

    if (typeof client?.restoreJob?.findFirst === 'function') {
      const activeRestore = await client.restoreJob.findFirst({
        where: {
          status: { in: [RestoreJobStatus.PENDING, RestoreJobStatus.RUNNING] },
        },
        select: { id: true, uuid: true, status: true },
      });
      if (activeRestore) {
        return {
          protected: true,
          matchedKeys: keysForResult,
          reason: 'ACTIVE_RESTORE_JOB_IN_PROGRESS',
          backupNames: [`restore-job:${activeRestore.uuid}`],
        };
      }
    }

    return null;
  }

  private async reapExpiredLeasesInTx(tx: {
    $queryRaw: (...args: any[]) => Promise<any>;
  }): Promise<number> {
    const reaped = (await tx.$queryRaw`
      DELETE FROM media_backup_deletion_leases
      WHERE expires_at <= NOW()
      RETURNING
        lease_token::text AS lease_token,
        holder,
        operation,
        acquired_at,
        expires_at
    `) as Array<{
      lease_token: string;
      holder: string;
      operation: string;
      acquired_at: Date;
      expires_at: Date;
    }>;

    for (const row of reaped) {
      this.logger.warn(
        JSON.stringify({
          event: 'B5_EXPIRED_DELETION_LEASE_REAPED',
          leaseToken: row.lease_token,
          holder: row.holder,
          operation: row.operation,
          acquiredAt:
            row.acquired_at instanceof Date
              ? row.acquired_at.toISOString()
              : String(row.acquired_at),
          expiresAt:
            row.expires_at instanceof Date
              ? row.expires_at.toISOString()
              : String(row.expires_at),
        }),
      );
    }

    return reaped.length;
  }

  /**
   * تنظيف أي إيجارات موروثة من نسخة dump مباشرة بعد RESTORE_DB تحت القفل المشترك.
   */
  async reapAllLeasesUnderLock(tx: {
    $executeRaw?: (...args: any[]) => Promise<any>;
  }): Promise<void> {
    if (typeof tx?.$executeRaw === 'function') {
      await tx.$executeRaw`DELETE FROM media_backup_deletion_leases`;
    }
  }

  /**
   * فحص مباشر (قرائي) مع تغطية BackupJob + RestoreJob + مسح كامل للنسخ دون take: 100.
   * للاستخدام في الاختبارات أو الفحص الاستباقي؛ التنفيذ الحقيقي للحذف يجب أن يستعمل acquireDeletionLease.
   */
  async isAnyKeyProtectedByBackup(
    keys: string[],
    now: Date = new Date(),
  ): Promise<BackupProtectionCheckResult> {
    const cleanKeys = keys.filter((k) => typeof k === 'string' && k.length > 0);
    if (cleanKeys.length === 0) {
      return { protected: false, matchedKeys: [], backupNames: [] };
    }

    const activeJobCheck = await this.findBlockingJobNames(
      this.prisma,
      cleanKeys,
    );
    if (activeJobCheck) {
      this.logger.warn(
        JSON.stringify({
          event: 'B5_ACTIVE_JOB_LOCK',
          reason: activeJobCheck.reason,
          keysCount: cleanKeys.length,
          jobs: activeJobCheck.backupNames,
        }),
      );
      return activeJobCheck;
    }

    return this.checkBackupInstancesManifests(cleanKeys, now);
  }

  private async checkBackupInstancesManifests(
    cleanKeys: string[],
    now: Date = new Date(),
  ): Promise<BackupProtectionCheckResult> {
    if (cleanKeys.length === 0) {
      return { protected: false, matchedKeys: [], backupNames: [] };
    }

    const candidateSet = new Set(cleanKeys);
    const matchedKeys = new Set<string>();
    const protectedBackupNames = new Set<string>();
    let unreadableWithR2 = false;

    let cursorId = 0;
    let firstQuery = true;

    while (true) {
      const batch = (await this.prisma.backupInstance.findMany({
        where: {
          ...(firstQuery ? {} : { id: { gt: cursorId } }),
          isDeleted: false,
          status: { in: ['SUCCESS', 'PARTIAL_SUCCESS'] },
        },
        include: {
          plan: { select: { maxAgeDays: true } },
        },
        orderBy: { id: 'asc' },
        take: INSTANCE_PAGE_SIZE,
      })) as Array<{
        id?: number;
        backupName: string;
        storagePath: string;
        isPinned: boolean;
        createdAt: Date;
        missingMedia?: unknown;
        plan?: { maxAgeDays?: number | null } | null;
      }>;

      firstQuery = false;
      if (batch.length === 0) break;

      for (const inst of batch) {
        const retentionDays =
          inst.plan?.maxAgeDays ?? DEFAULT_BACKUP_RETENTION_DAYS;
        const cutoff = new Date(now.getTime() - retentionDays * DAY_MS);
        const isWithinWindow = inst.isPinned || inst.createdAt >= cutoff;
        if (!isWithinWindow) continue;

        const sidecarR2Path = `${inst.storagePath}.r2_manifest.json`;
        const manifestData = await this.tryReadR2Manifest(sidecarR2Path);
        if (manifestData) {
          for (const entry of manifestData.keys) {
            if (candidateSet.has(entry.storageKey)) {
              matchedKeys.add(entry.storageKey);
              protectedBackupNames.add(inst.backupName);
            }
          }
          continue;
        }

        const missingMeta = inst.missingMedia as
          | { r2MediaKeysCount?: number }
          | null
          | undefined;
        const r2Count =
          typeof missingMeta?.r2MediaKeysCount === 'number'
            ? missingMeta.r2MediaKeysCount
            : 0;
        if (r2Count > 0) {
          unreadableWithR2 = true;
          protectedBackupNames.add(inst.backupName);
          this.logger.warn(
            `B5 Fail-Closed: تعذّر قراءة ${sidecarR2Path} لنسخة سارية/مثبتة تحوي ${r2Count} مفتاح R2`,
          );
        }
      }

      const lastRow = batch[batch.length - 1];
      if (
        batch.length < INSTANCE_PAGE_SIZE ||
        typeof lastRow?.id !== 'number' ||
        lastRow.id <= cursorId
      ) {
        break;
      }
      cursorId = lastRow.id;
    }

    if (matchedKeys.size > 0) {
      return {
        protected: true,
        matchedKeys: Array.from(matchedKeys),
        reason: 'KEY_IN_ACTIVE_OR_PINNED_BACKUP',
        backupNames: Array.from(protectedBackupNames),
      };
    }

    if (unreadableWithR2) {
      return {
        protected: true,
        matchedKeys: [],
        reason: 'BACKUP_MANIFEST_UNREADABLE',
        backupNames: Array.from(protectedBackupNames),
      };
    }

    return { protected: false, matchedKeys: [], backupNames: [] };
  }

  /**
   * المرحلة 1+2: اكتساب إيجار حذف ذرياً تحت pg_advisory_xact_lock(8675309)
   * مع تجديد دوري وتحقق من lease_token وساعة رتيبة.
   */
  async acquireDeletionLease(params: {
    keys: string[];
    operation: DeletionLeaseOperation;
    holder?: string;
    checkManifests?: boolean;
    configOverride?: Partial<DeletionLeaseConfig>;
    now?: Date;
  }): Promise<AcquireDeletionLeaseResult> {
    const cleanKeys = params.keys.filter(
      (k) => typeof k === 'string' && k.length > 0,
    );
    const cfg = this.resolveAndValidateConfig(params.configOverride);
    const holder = (
      params.holder ?? `${os.hostname()}:${process.pid}:${params.operation}`
    ).slice(0, 128);
    const shouldCheckManifests =
      params.checkManifests !== false && cleanKeys.length > 0;

    // Fallback آمن لمحاكيات اختبارات الوحدة التي لا تحتوي على قاعدة بيانات حقيقية
    if (!this.hasTransactionalSqlSupport()) {
      const blockingJob = await this.findBlockingJobNames(
        this.prisma,
        cleanKeys,
      );
      if (blockingJob) {
        return { acquired: false, check: blockingJob };
      }
      if (shouldCheckManifests) {
        const manifestCheck = await this.checkBackupInstancesManifests(
          cleanKeys,
          params.now,
        );
        if (manifestCheck.protected) {
          return { acquired: false, check: manifestCheck };
        }
      }
      return {
        acquired: true,
        lease: this.createInMemoryLeaseHandle(),
      };
    }

    const leaseToken = randomUUID();
    let acquireStartMonoMs = performance.now();

    try {
      const txOutcome = await this.prisma.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(
            `SELECT pg_advisory_xact_lock(${BACKUP_COORD_ADVISORY_LOCK})`,
          );
          await this.reapExpiredLeasesInTx(tx);

          const blockingJob = await this.findBlockingJobNames(tx, cleanKeys);
          if (blockingJob) {
            return { acquired: false as const, check: blockingJob };
          }

          acquireStartMonoMs = performance.now();
          await tx.$executeRaw`
            INSERT INTO media_backup_deletion_leases (
              lease_token,
              holder,
              operation,
              target_keys_count,
              acquired_at,
              last_heartbeat_at,
              expires_at
            ) VALUES (
              ${leaseToken}::uuid,
              ${holder},
              ${params.operation},
              ${cleanKeys.length},
              NOW(),
              NOW(),
              NOW() + make_interval(secs => ${cfg.leaseTtlSec}::double precision)
            )
          `;
          return { acquired: true as const };
        },
        { timeout: 15_000, maxWait: 10_000 },
      );

      if (!txOutcome.acquired) {
        this.logger.warn(
          JSON.stringify({
            event: 'B5_LEASE_REJECTED_ACTIVE_JOB',
            operation: params.operation,
            reason: txOutcome.check.reason,
            jobs: txOutcome.check.backupNames,
          }),
        );
        return txOutcome;
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(
        JSON.stringify({
          event: 'B5_LEASE_ACQUIRE_FAILED_FAIL_CLOSED',
          operation: params.operation,
          error: msg,
        }),
      );
      return {
        acquired: false,
        check: {
          protected: true,
          matchedKeys: cleanKeys,
          reason: 'LEASE_ACQUIRE_FAILED',
          backupNames: [],
        },
      };
    }

    const handle = this.createPgLeaseHandle({
      leaseToken,
      cfg,
      initialAcquireMonoMs: acquireStartMonoMs,
    });

    if (shouldCheckManifests) {
      try {
        const manifestCheck = await this.checkBackupInstancesManifests(
          cleanKeys,
          params.now,
        );
        if (manifestCheck.protected) {
          await handle.release();
          return { acquired: false, check: manifestCheck };
        }
      } catch (err: unknown) {
        await handle.release();
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.error(
          JSON.stringify({
            event: 'B5_MANIFEST_CHECK_FAILED_FAIL_CLOSED',
            operation: params.operation,
            error: msg,
          }),
        );
        return {
          acquired: false,
          check: {
            protected: true,
            matchedKeys: cleanKeys,
            reason: 'BACKUP_MANIFEST_UNREADABLE',
            backupNames: [],
          },
        };
      }
    }

    return { acquired: true, lease: handle };
  }

  private createInMemoryLeaseHandle(): ActiveDeletionLeaseHandle {
    const controller = new AbortController();
    let released = false;
    return {
      leaseToken: randomUUID(),
      signal: controller.signal,
      isYieldRequested: false,
      isRevoked: false,
      ensureActiveOrAbort: () => {
        if (released) {
          throw new DeletionLeaseLostError('B5_LEASE_EXPIRED_OR_REVOKED');
        }
      },
      renewNow: () => Promise.resolve(!released),
      release: () => {
        released = true;
        return Promise.resolve();
      },
    };
  }

  private createPgLeaseHandle(params: {
    leaseToken: string;
    cfg: DeletionLeaseConfig;
    initialAcquireMonoMs: number;
  }): ActiveDeletionLeaseHandle {
    const { leaseToken, cfg } = params;
    const safeWindowMs = (cfg.leaseTtlSec - cfg.safetyMarginSec) * 1000;
    let leaseDeadlineMonoMs = params.initialAcquireMonoMs + safeWindowMs;
    const controller = new AbortController();
    let yieldRequested = false;
    let revoked = false;
    let released = false;
    let renewing = false;

    const triggerAbort = (reason: DeletionLeaseLostError) => {
      if (!controller.signal.aborted) {
        controller.abort(reason);
      }
    };

    const renewNow = async (): Promise<boolean> => {
      if (released || revoked || yieldRequested) return false;
      if (renewing) return !revoked && !yieldRequested;
      renewing = true;
      const renewalStartMonoMs = performance.now();

      try {
        const outcome = await this.prisma.$transaction(
          async (tx) => {
            await tx.$executeRawUnsafe(
              `SELECT pg_advisory_xact_lock(${BACKUP_COORD_ADVISORY_LOCK})`,
            );
            const blocking = await this.findBlockingJobNames(tx, []);
            if (blocking) {
              return { status: 'YIELD' as const, blocking };
            }
            const updatedRows = await tx.$executeRaw`
              UPDATE media_backup_deletion_leases
              SET expires_at = NOW() + make_interval(secs => ${cfg.leaseTtlSec}::double precision),
                  last_heartbeat_at = NOW()
              WHERE lease_token = ${leaseToken}::uuid
                AND expires_at > NOW()
            `;
            return {
              status:
                updatedRows === 1 ? ('RENEWED' as const) : ('LOST' as const),
            };
          },
          { timeout: 10_000, maxWait: 5_000 },
        );

        if (released) return false;

        if (outcome.status === 'YIELD') {
          yieldRequested = true;
          this.logger.warn(
            JSON.stringify({
              event: 'B5_LEASE_YIELD_REQUESTED',
              leaseToken,
              reason: outcome.blocking.reason,
              jobs: outcome.blocking.backupNames,
            }),
          );
          triggerAbort(
            new DeletionLeaseLostError('B5_YIELD_FOR_BACKUP_OR_RESTORE'),
          );
          return false;
        }

        if (outcome.status === 'LOST') {
          revoked = true;
          this.logger.error(
            JSON.stringify({
              event: 'B5_LEASE_RENEWAL_LOST',
              leaseToken,
            }),
          );
          triggerAbort(
            new DeletionLeaseLostError('B5_LEASE_EXPIRED_OR_REVOKED'),
          );
          return false;
        }

        leaseDeadlineMonoMs = renewalStartMonoMs + safeWindowMs;
        return true;
      } catch (err: unknown) {
        // Fail-safe: لا نقدّم الموعد المحلي؛ إذا استمر الانقطاع حتى الموعد يتوقف الهدم تلقائياً
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          JSON.stringify({
            event: 'B5_LEASE_HEARTBEAT_ERROR',
            leaseToken,
            error: msg,
          }),
        );
        return false;
      } finally {
        renewing = false;
      }
    };

    const intervalMs = Math.max(
      50,
      Math.round(cfg.heartbeatIntervalSec * 1000),
    );
    const timer = setInterval(() => {
      void renewNow();
    }, intervalMs);
    timer.unref();

    const release = async (): Promise<void> => {
      if (released) return;
      released = true;
      clearInterval(timer);
      try {
        await this.prisma.$executeRaw`
          DELETE FROM media_backup_deletion_leases
          WHERE lease_token = ${leaseToken}::uuid
        `;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          JSON.stringify({
            event: 'B5_LEASE_RELEASE_FAILED_WILL_EXPIRE',
            leaseToken,
            error: msg,
          }),
        );
      }
    };

    return {
      leaseToken,
      signal: controller.signal,
      get isYieldRequested() {
        return yieldRequested;
      },
      get isRevoked() {
        return revoked;
      },
      ensureActiveOrAbort: () => {
        if (yieldRequested) {
          const err = new DeletionLeaseLostError(
            'B5_YIELD_FOR_BACKUP_OR_RESTORE',
          );
          triggerAbort(err);
          throw err;
        }
        if (revoked || released) {
          const err = new DeletionLeaseLostError('B5_LEASE_EXPIRED_OR_REVOKED');
          revoked = true;
          triggerAbort(err);
          throw err;
        }
        if (performance.now() >= leaseDeadlineMonoMs) {
          const err = new DeletionLeaseLostError(
            'B5_LEASE_LOCAL_DEADLINE_EXCEEDED',
          );
          revoked = true;
          triggerAbort(err);
          throw err;
        }
      },
      renewNow,
      release,
    };
  }

  /**
   * ينتظر منسق النسخ الاحتياطي أو الاستعادة تفريغ جميع إيجارات الحذف النشطة
   * قبل بدء pg_dump أو عمليات الاستعادة، مع حصد الإيجارات المنتهية ومهل/محاولات محدودة.
   */
  async waitForActiveDeletionLeasesToDrain(
    options: WaitForDrainOptions,
  ): Promise<DrainLeasesResult> {
    if (!this.hasTransactionalSqlSupport()) {
      return {
        drained: true,
        reapedCount: 0,
        waitedMs: 0,
        roundsUsed: 0,
        activeLeases: [],
      };
    }

    const roundTimeoutMs =
      options.timeoutMs ?? (this.defaultLeaseConfig.leaseTtlSec + 30) * 1000;
    const pollIntervalMs = options.pollIntervalMs ?? 500;
    const maxRounds = Math.max(1, options.maxRounds ?? 2);
    const overallStartMs = Date.now();
    let totalReaped = 0;
    let lastWarnAtMs = 0;
    let lastActive: DrainLeasesResult['activeLeases'] = [];

    for (let round = 1; round <= maxRounds; round++) {
      const roundStartMs = Date.now();

      while (true) {
        const snapshot = await this.prisma.$transaction(
          async (tx) => {
            await tx.$executeRawUnsafe(
              `SELECT pg_advisory_xact_lock(${BACKUP_COORD_ADVISORY_LOCK})`,
            );
            const reaped = await this.reapExpiredLeasesInTx(tx);
            const rows = await tx.$queryRaw<
              Array<{
                lease_token: string;
                holder: string;
                operation: string;
                acquired_at: Date;
                expires_at: Date;
              }>
            >`
              SELECT
                lease_token::text AS lease_token,
                holder,
                operation,
                acquired_at,
                expires_at
              FROM media_backup_deletion_leases
              WHERE expires_at > NOW()
              ORDER BY acquired_at ASC
            `;
            return { reaped, rows };
          },
          { timeout: 10_000, maxWait: 5_000 },
        );

        totalReaped += snapshot.reaped;
        lastActive = snapshot.rows.map((r) => ({
          leaseToken: r.lease_token,
          holder: r.holder,
          operation: r.operation,
          acquiredAt: new Date(r.acquired_at),
          expiresAt: new Date(r.expires_at),
        }));

        if (lastActive.length === 0) {
          return {
            drained: true,
            reapedCount: totalReaped,
            waitedMs: Date.now() - overallStartMs,
            roundsUsed: round,
            activeLeases: [],
          };
        }

        const nowMs = Date.now();
        if (nowMs - lastWarnAtMs >= 10_000) {
          lastWarnAtMs = nowMs;
          const warnPayload = {
            event: 'B5_DRAIN_WAITING',
            owner: options.ownerLabel,
            round,
            maxRounds,
            activeCount: lastActive.length,
            operations: lastActive.map((a) => a.operation),
          };
          this.logger.warn(JSON.stringify(warnPayload));
          if (options.onWarn) {
            await options.onWarn(
              `Waiting for ${lastActive.length} active deletion lease(s) (round ${round}/${maxRounds})`,
              warnPayload,
            );
          }
        }

        if (nowMs - roundStartMs >= roundTimeoutMs) {
          break;
        }

        await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
      }
    }

    return {
      drained: false,
      reapedCount: totalReaped,
      waitedMs: Date.now() - overallStartMs,
      roundsUsed: maxRounds,
      activeLeases: lastActive,
    };
  }

  private async tryReadR2Manifest(
    filePath: string,
  ): Promise<{ keys: Array<{ storageKey: string }> } | null> {
    try {
      const raw = await fsp.readFile(filePath, 'utf-8');
      const parsed = JSON.parse(raw) as { keys?: unknown };
      if (!Array.isArray(parsed?.keys)) return null;
      const validKeys: Array<{ storageKey: string }> = [];
      for (const item of parsed.keys) {
        if (
          item &&
          typeof item === 'object' &&
          typeof (item as { storageKey?: unknown }).storageKey === 'string'
        ) {
          validKeys.push({
            storageKey: (item as { storageKey: string }).storageKey,
          });
        }
      }
      return { keys: validKeys };
    } catch {
      return null;
    }
  }
}
