// src/supervision/reporting/supervision-snapshots-worker.service.ts
import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { isSupervisionPortalEnabled } from '../supervision-feature-flag';
import {
  SnapshotRefreshResult,
  SupervisionSnapshotsService,
} from './supervision-snapshots.service';

export interface SnapshotWorkerConfig {
  /** الفاصل الزمني بين الدورات بالملي ثانية (افتراضي مبدئي قابل للضبط والقياس: 3 دقائق = 180000ms) */
  pollIntervalMs: number;
  /** حجم الدفعة في كل دورة (افتراضي مبدئي قابل للضبط والقياس: 15 مدرسة/فصل) */
  batchSize: number;
  /** تفعيل/تعطيل جدولة اللقطات (يخضع دائماً لبوابة SUPERVISION_PORTAL_ENABLED أيضاً) */
  enabled: boolean;
  /**
   * الفاصل الزمني لمُصلح الأمان الدوري (افتراضي: 15 دقيقة = 900000ms، القيمة 0 تعطّله).
   * يمثّل هذا فاصل الاكتشاف والإدراج في الطابور فقط عند ضياع إشارة dirty بعد تعطل بين COMMIT والتسجيل،
   * وليس ضماناً لاكتمال إعادة البناء خلال 15 دقيقة عندما يتجاوز التراكم حد المُصلح (`limit` = 50)
   * أو حجم دفعة العامل (`batchSize` = 15 في كل دورة `pollIntervalMs`).
   */
  reconcileIntervalMs: number;
}

export interface SnapshotWorkerCycleSummary {
  executed: boolean;
  skippedReason?:
    | 'PORTAL_DISABLED'
    | 'WORKER_DISABLED'
    | 'STOPPED'
    | 'OVERLAPPING_CYCLE';
  processedCount: number;
  skippedLockedCount: number;
  dirtyClearedCount: number;
  dirtyRetainedCount: number;
  reconcileEnqueuedCount: number;
  durationMs: number;
  results: SnapshotRefreshResult[];
}

export function resolveSnapshotWorkerConfig(
  env: NodeJS.ProcessEnv = process.env,
): SnapshotWorkerConfig {
  const rawPoll = Number(env.SUPERVISION_SNAPSHOT_POLL_MS);
  const pollIntervalMs =
    Number.isFinite(rawPoll) && rawPoll >= 1000 ? Math.trunc(rawPoll) : 180_000;

  const rawBatch = Number(env.SUPERVISION_SNAPSHOT_BATCH_SIZE);
  const batchSize =
    Number.isFinite(rawBatch) && rawBatch >= 1
      ? Math.min(200, Math.trunc(rawBatch))
      : 15;

  const workerFlag = (env.SUPERVISION_SNAPSHOT_WORKER_ENABLED ?? 'true')
    .trim()
    .toLowerCase();
  const enabled = workerFlag !== 'false' && workerFlag !== '0';

  const rawReconcile = env.SUPERVISION_SNAPSHOT_RECONCILE_MS;
  let reconcileIntervalMs = 900_000;
  if (rawReconcile !== undefined && rawReconcile.trim() !== '') {
    const parsed = Number(rawReconcile);
    if (Number.isFinite(parsed)) {
      reconcileIntervalMs = parsed <= 0 ? 0 : Math.max(60_000, Math.trunc(parsed));
    }
  }

  return { pollIntervalMs, batchSize, enabled, reconcileIntervalMs };
}

/**
 * عامل التحديث الدوري للقطات الإشراف (يعمل ضمن asas-worker بأولوية nice منخفضة).
 * - يتحقق من SUPERVISION_PORTAL_ENABLED قبل أي استعلام على rpt_*.
 * - يمنع تداخل الدورات داخل العملية عبر قفل inFlight + جدولة setTimeout ذاتية بعد انتهاء الدورة.
 * - يمنع تداخل عاملَين على نفس (school, year, term) عبر pg_try_advisory_xact_lock داخل SupervisionSnapshotsService.
 * - يدعم الإيقاف الآمن (stop / onModuleDestroy) بانتظار اكتمال الدورة الجارية قبل إنهاء العملية.
 */
@Injectable()
export class SupervisionSnapshotsWorkerService implements OnModuleDestroy {
  private readonly logger = new Logger(SupervisionSnapshotsWorkerService.name);
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<SnapshotWorkerCycleSummary> | null = null;
  private started = false;
  private stopping = false;
  private lastReconcileAtMs = 0;
  private overrideConfig: Partial<SnapshotWorkerConfig> | null = null;

  constructor(private readonly snapshots: SupervisionSnapshotsService) {}

  getConfig(): SnapshotWorkerConfig {
    const base = resolveSnapshotWorkerConfig();
    return {
      pollIntervalMs:
        this.overrideConfig?.pollIntervalMs ?? base.pollIntervalMs,
      batchSize: this.overrideConfig?.batchSize ?? base.batchSize,
      enabled: this.overrideConfig?.enabled ?? base.enabled,
      reconcileIntervalMs:
        this.overrideConfig?.reconcileIntervalMs ?? base.reconcileIntervalMs,
    };
  }

  /** ضبط الإعدادات برمجياً للاختبارات فقط */
  configureForTesting(overrides: Partial<SnapshotWorkerConfig> | null): void {
    this.overrideConfig = overrides;
  }

  isRunning(): boolean {
    return this.started && !this.stopping;
  }

  hasInFlightCycle(): boolean {
    return this.inFlight !== null;
  }

  start(): boolean {
    if (this.started && !this.stopping) {
      return true;
    }
    this.stopping = false;
    const cfg = this.getConfig();

    if (!isSupervisionPortalEnabled()) {
      this.logger.log(
        '⏸️ [SupervisionSnapshotsWorker] بوابة الإشراف معطلة (SUPERVISION_PORTAL_ENABLED=false) — لن تُجدوَل مهمات اللقطات ولن تصدر أي استعلامات على rpt_*.',
      );
      this.started = false;
      return false;
    }

    if (!cfg.enabled) {
      this.logger.log(
        '⏸️ [SupervisionSnapshotsWorker] جدولة اللقطات معطلة عبر SUPERVISION_SNAPSHOT_WORKER_ENABLED=false.',
      );
      this.started = false;
      return false;
    }

    this.started = true;
    this.lastReconcileAtMs = Date.now();
    this.logger.log(
      `🔄 [SupervisionSnapshotsWorker] بدء الجدولة الدورية للقطات الإشراف (pollMs=${cfg.pollIntervalMs}, batchSize=${cfg.batchSize}, reconcileMs=${cfg.reconcileIntervalMs}).`,
    );
    this.scheduleNext(cfg.pollIntervalMs);
    return true;
  }

  /** تشغيل مُصلح الأمان الدوري مباشرةً (مع احترام بوابة الإشراف وتعطيل العامل). */
  async runReconcileNow(limit = 50): Promise<{ enqueuedCount: number; scannedTerms: number }> {
    if (!isSupervisionPortalEnabled() || !this.getConfig().enabled) {
      return { enqueuedCount: 0, scannedTerms: 0 };
    }
    const summary = await this.snapshots.reconcileStaleActiveSchoolTerms(limit);
    this.lastReconcileAtMs = Date.now();
    return {
      enqueuedCount: summary.enqueuedCount,
      scannedTerms: summary.scannedTerms,
    };
  }

  private scheduleNext(delayMs: number): void {
    if (this.stopping || !this.started) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.stopping || !this.started) return;
      void this.runCycleNow().finally(() => {
        if (!this.stopping && this.started) {
          this.scheduleNext(this.getConfig().pollIntervalMs);
        }
      });
    }, delayMs);
    this.timer.unref?.();
  }

  async runCycleNow(): Promise<SnapshotWorkerCycleSummary> {
    const startedAt = Date.now();
    if (this.stopping) {
      return {
        executed: false,
        skippedReason: 'STOPPED',
        processedCount: 0,
        skippedLockedCount: 0,
        dirtyClearedCount: 0,
        dirtyRetainedCount: 0,
        reconcileEnqueuedCount: 0,
        durationMs: 0,
        results: [],
      };
    }

    if (!isSupervisionPortalEnabled()) {
      return {
        executed: false,
        skippedReason: 'PORTAL_DISABLED',
        processedCount: 0,
        skippedLockedCount: 0,
        dirtyClearedCount: 0,
        dirtyRetainedCount: 0,
        reconcileEnqueuedCount: 0,
        durationMs: 0,
        results: [],
      };
    }

    const cfg = this.getConfig();
    if (!cfg.enabled) {
      return {
        executed: false,
        skippedReason: 'WORKER_DISABLED',
        processedCount: 0,
        skippedLockedCount: 0,
        dirtyClearedCount: 0,
        dirtyRetainedCount: 0,
        reconcileEnqueuedCount: 0,
        durationMs: 0,
        results: [],
      };
    }

    if (this.inFlight) {
      this.logger.debug(
        '⏭️ [SupervisionSnapshotsWorker] تم تخطي دورة متداخلة لأن الدورة السابقة ما زالت قيد التنفيذ.',
      );
      return {
        executed: false,
        skippedReason: 'OVERLAPPING_CYCLE',
        processedCount: 0,
        skippedLockedCount: 0,
        dirtyClearedCount: 0,
        dirtyRetainedCount: 0,
        reconcileEnqueuedCount: 0,
        durationMs: 0,
        results: [],
      };
    }

    const runPromise = (async (): Promise<SnapshotWorkerCycleSummary> => {
      try {
        let reconcileEnqueuedCount = 0;
        if (
          cfg.reconcileIntervalMs > 0 &&
          Date.now() - this.lastReconcileAtMs >= cfg.reconcileIntervalMs
        ) {
          try {
            const rec = await this.snapshots.reconcileStaleActiveSchoolTerms();
            reconcileEnqueuedCount = rec.enqueuedCount;
            this.lastReconcileAtMs = Date.now();
          } catch (error: any) {
            this.logger.error(
              `❌ [SupervisionSnapshotsWorker] فشل مُصلح الأمان الدوري (ستستمر معالجة الطابور): ${error?.message ?? error}`,
            );
          }
        }

        const results = await this.snapshots.processDirtyQueue(cfg.batchSize, {
          shouldContinue: () => !this.stopping && isSupervisionPortalEnabled(),
        });
        const skippedLockedCount = results.filter((r) => r.skippedLocked).length;
        const processedCount = results.length - skippedLockedCount;
        const dirtyClearedCount = results.filter(
          (r) => !r.skippedLocked && r.dirtyCleared,
        ).length;
        const dirtyRetainedCount = results.filter(
          (r) => !r.skippedLocked && !r.dirtyCleared,
        ).length;
        const durationMs = Date.now() - startedAt;

        if (results.length > 0 || reconcileEnqueuedCount > 0) {
          this.logger.log(
            `✅ [SupervisionSnapshotsWorker] دورة مكتملة: processed=${processedCount}, cleared=${dirtyClearedCount}, retained=${dirtyRetainedCount}, skippedLocked=${skippedLockedCount}, reconciled=${reconcileEnqueuedCount}, durationMs=${durationMs}`,
          );
        }

        return {
          executed: true,
          processedCount,
          skippedLockedCount,
          dirtyClearedCount,
          dirtyRetainedCount,
          reconcileEnqueuedCount,
          durationMs,
          results,
        };
      } finally {
        this.inFlight = null;
      }
    })();

    this.inFlight = runPromise;
    return runPromise;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.started = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inFlight) {
      this.logger.log(
        '🛑 [SupervisionSnapshotsWorker] انتظار اكتمال دورة تحديث اللقطات الجارية قبل الإيقاف الآمن...',
      );
      await this.inFlight.catch(() => undefined);
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.stop();
  }
}
