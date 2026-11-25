// src/shared/media/worker/media-worker.service.ts
// ═══════════════════════════════════════════════════════════════
// 🎬 VIDEO P4-4 — منسق عامل معالجة الفيديو الخلفي (MediaWorkerService)
// مرجع: docs/features/video/10-VIDEO-BACKEND-IMPLEMENTATION-PLAN.md (v1.2 §5)
//        p4-4-design-and-audit.md (v1.7)
// ═══════════════════════════════════════════════════════════════

import {
  Injectable,
  Logger,
  OnApplicationShutdown,
  Optional,
} from '@nestjs/common';
import { ChildProcess } from 'child_process';
import * as crypto from 'crypto';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { StorageProviderName } from '../object-storage.interface';
import { ObjectStorageRegistry } from '../object-storage.registry';
import { VideoMediaConfig } from '../video-media.config';
import {
  ClaimedJobRow,
  JobLockContext,
  MediaJobQueueService,
} from '../queue/media-job-queue.service';
import {
  DELETE_OBJECTS_JOB,
  DeleteObjectsProcessor,
} from './delete-objects.processor';
import {
  LIGHT_MEDIA_LANE_JOB_TYPES,
  PROCESS_AUDIO_JOB,
  PROCESS_IMAGE_JOB,
} from './light-media.util';
import { MoveSourceProcessor } from './move-source.processor';
import { ProcessAudioProcessor } from './process-audio.processor';
import { ProcessImageProcessor } from './process-image.processor';
import { ResourceGuardService } from './resource-guard.service';
import {
  killAndVerifyProcessExited,
  TranscodeSlotLockAcquireOptions,
  TranscodeSlotLockHandle,
  TranscodeSlotLockService,
} from './transcode-slot-lock.service';
import { VideoTranscodeProcessor } from './video-transcode.processor';
import { VerifyOriginalProcessor } from './verify-original.processor';
import {
  DirectUploadService,
  VERIFY_ORIGINAL_JOB,
} from '../direct-upload.service';

export { LIGHT_MEDIA_LANE_JOB_TYPES, PROCESS_AUDIO_JOB, PROCESS_IMAGE_JOB };

export const FAST_LANE_JOB_TYPES: readonly string[] = [
  VERIFY_ORIGINAL_JOB,
  'MOVE_SOURCE',
  DELETE_OBJECTS_JOB,
];
export const HEAVY_LANE_JOB_TYPES: readonly string[] = ['TRANSCODE_VIDEO'];

@Injectable()
export class MediaWorkerService implements OnApplicationShutdown {
  private readonly logger = new Logger('MediaWorkerService');
  readonly workerId: string;

  private running = false;
  private fastPollTimers: Array<NodeJS.Timeout | null> = [];
  private lightMediaPollTimers: Array<NodeJS.Timeout | null> = [];
  private heavyPollTimer: NodeJS.Timeout | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private readonly activeFastPromises = new Set<Promise<unknown>>();
  private readonly activeLightMediaPromises = new Set<Promise<unknown>>();
  private activeHeavyPromise: Promise<unknown> | null = null;
  private shutdownAbort = new AbortController();

  constructor(
    private readonly config: VideoMediaConfig,
    private readonly queue: MediaJobQueueService,
    private readonly transcodeProcessor: VideoTranscodeProcessor,
    private readonly moveSourceProcessor: MoveSourceProcessor,
    private readonly storageRegistry: ObjectStorageRegistry,
    @Optional()
    private readonly deleteObjectsProcessor?: DeleteObjectsProcessor,
    @Optional()
    private readonly verifyOriginalProcessor?: VerifyOriginalProcessor,
    @Optional()
    private readonly directUploadService?: DirectUploadService,
    @Optional()
    private readonly resourceGuard?: ResourceGuardService,
    @Optional()
    private readonly slotLock?: TranscodeSlotLockService,
    @Optional()
    private readonly processImageProcessor?: ProcessImageProcessor,
    @Optional()
    private readonly processAudioProcessor?: ProcessAudioProcessor,
  ) {
    const shortId = crypto.randomUUID().slice(0, 8);
    this.workerId = `video-worker-${os.hostname()}-${process.pid}-${shortId}`;
  }

  /**
   * بدء مسارات العامل المستقلة داخل العملية:
   * - Fast Lane (lightConcurrency = 2): VERIFY_ORIGINAL / MOVE_SOURCE / DELETE_OBJECTS بلا ResourceGuard
   * - Light Media Lane (lightMediaConcurrency = 1): PROCESS_IMAGE / PROCESS_AUDIO مع عزل ذاكرة وفحص قرص
   * - Heavy Lane (Global Slot = 1): TRANSCODE_VIDEO محمي بـ ResourceGuard + Session Lock + flock
   */
  async start(): Promise<void> {
    if (this.running) return;
    await this.config.validateWorkerStartup();

    this.running = true;
    this.shutdownAbort = new AbortController();

    const tuning = this.config.ffmpegTuning;
    const lightConcurrency = this.config.workerLightConcurrency;
    const lightMediaConcurrency = this.config.workerLightMediaConcurrency;
    const enabledLightTypes = this.resolveEnabledLightMediaJobTypes();
    const fastLaneEnabled =
      this.filterSupportedJobTypes(FAST_LANE_JOB_TYPES).length > 0;
    const heavyLaneEnabled =
      this.filterSupportedJobTypes(HEAVY_LANE_JOB_TYPES).length > 0;

    this.logger.log(
      `بدء عامل الوسائط ثلاثي المسارات (${this.workerId}) — fastLane=${fastLaneEnabled ? lightConcurrency : 0}, ` +
        `lightMediaLane=${enabledLightTypes.length > 0 ? lightMediaConcurrency : 0}, ` +
        `heavyGlobalSlot=${heavyLaneEnabled ? this.config.transcodeGlobalConcurrency : 0}, ` +
        `poll=${this.config.workerPollMs}ms, lease=${this.config.workerLeaseSec}s, ` +
        `ffmpeg(preset=${tuning.preset}, encThreads=${tuning.encoderThreads}, filterThreads=${tuning.filterThreads}, decThreads=${tuning.decodeThreads === 0 ? 'auto' : tuning.decodeThreads})`,
    );

    // مسحة أولية لاستعادة أي قفل منتهي الصلاحية عند الإقلاع
    await this.runPeriodicSweepOnce().catch((err: unknown) => {
      this.logger.warn(`فشل المسح الأولي عند إقلاع العامل: ${String(err)}`);
    });

    this.sweepTimer = setInterval(() => {
      void this.runPeriodicSweepOnce().catch((err: unknown) => {
        this.logger.warn(`فشل المسح الدوري: ${String(err)}`);
      });
    }, this.config.workerSweepMs);
    this.sweepTimer.unref?.();

    if (fastLaneEnabled) {
      this.fastPollTimers = Array.from(
        { length: lightConcurrency },
        () => null,
      );
      for (let i = 0; i < lightConcurrency; i++) {
        this.scheduleNextFastPoll(i, 0);
      }
    }
    if (enabledLightTypes.length > 0) {
      this.lightMediaPollTimers = Array.from(
        { length: lightMediaConcurrency },
        () => null,
      );
      for (let i = 0; i < lightMediaConcurrency; i++) {
        this.scheduleNextLightMediaPoll(i, 0);
      }
    }
    if (heavyLaneEnabled) {
      this.scheduleNextHeavyPoll(0);
    }
  }

  /**
   * إيقاف رشيق للعامل (SIGTERM / SIGINT):
   * يرسل إشارة Abort لجميع المسارات وينتظر تحرير الأقفال بأمان.
   */
  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;

    for (let i = 0; i < this.fastPollTimers.length; i++) {
      const t = this.fastPollTimers[i];
      if (t) clearTimeout(t);
      this.fastPollTimers[i] = null;
    }
    for (let i = 0; i < this.lightMediaPollTimers.length; i++) {
      const t = this.lightMediaPollTimers[i];
      if (t) clearTimeout(t);
      this.lightMediaPollTimers[i] = null;
    }
    if (this.heavyPollTimer) {
      clearTimeout(this.heavyPollTimer);
      this.heavyPollTimer = null;
    }
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }

    this.shutdownAbort.abort(new Error('WORKER_GRACEFUL_SHUTDOWN'));

    const allInFlight = [
      ...Array.from(this.activeFastPromises),
      ...Array.from(this.activeLightMediaPromises),
      ...(this.activeHeavyPromise ? [this.activeHeavyPromise] : []),
    ];
    if (allInFlight.length > 0) {
      await Promise.race([
        Promise.allSettled(allInFlight),
        new Promise((resolve) => setTimeout(resolve, 15_000)),
      ]);
    }

    this.logger.log(`توقف عامل معالجة الوسائط (${this.workerId}) بأمان.`);
  }

  async onApplicationShutdown(signal?: string): Promise<void> {
    this.logger.log(
      `استلام إشارة إيقاف (${signal ?? 'shutdown'}) في العامل ${this.workerId}`,
    );
    await this.stop();
  }

  /** دورة واحدة للمسار السريع (VERIFY_ORIGINAL / MOVE_SOURCE / DELETE_OBJECTS) بلا ResourceGuard */
  async processFastLaneOnce(
    workerIdOverride?: string,
    abortSignal?: AbortSignal,
  ): Promise<{ claimed: boolean; jobId?: number; jobType?: string }> {
    const allowedJobTypes = this.filterSupportedJobTypes(FAST_LANE_JOB_TYPES);
    if (allowedJobTypes.length === 0) {
      return { claimed: false };
    }
    const effectiveWorkerId = workerIdOverride ?? `${this.workerId}-fast`;
    const job = await this.queue.claimNextJob(
      effectiveWorkerId,
      this.config.workerLeaseSec,
      { allowedJobTypes },
    );
    if (!job) {
      return { claimed: false };
    }
    await this.dispatchClaimedJob(
      job,
      effectiveWorkerId,
      abortSignal ?? this.shutdownAbort.signal,
    );
    return {
      claimed: true,
      jobId: job.id,
      jobType: job.job_type,
    };
  }

  /**
   * دورة واحدة لمسار الوسائط الخفيفة المستقل (PROCESS_IMAGE / PROCESS_AUDIO):
   * يفحص WORKER_SUPPORTED_JOB_TYPES وتوفر مساحة القرص قبل السحب.
   */
  async processLightMediaLaneOnce(
    workerIdOverride?: string,
    abortSignal?: AbortSignal,
  ): Promise<{
    claimed: boolean;
    jobId?: number;
    jobType?: string;
    deferred?: 'DISK_PRESSURE';
  }> {
    const allowedJobTypes = this.resolveEnabledLightMediaJobTypes();
    if (allowedJobTypes.length === 0) {
      return { claimed: false };
    }
    if (!(await this.hasSufficientDiskForLightMedia())) {
      return { claimed: false, deferred: 'DISK_PRESSURE' };
    }

    const effectiveWorkerId = workerIdOverride ?? `${this.workerId}-light`;
    const job = await this.queue.claimNextJob(
      effectiveWorkerId,
      this.config.workerLeaseSec,
      { allowedJobTypes },
    );
    if (!job) {
      return { claimed: false };
    }

    await this.dispatchClaimedJob(
      job,
      effectiveWorkerId,
      abortSignal ?? this.shutdownAbort.signal,
    );
    return {
      claimed: true,
      jobId: job.id,
      jobType: job.job_type,
    };
  }

  /** دورة واحدة للمسار الثقيل (TRANSCODE_VIDEO) محمية بـ ResourceGuard + Session Lock + flock + ESRCH */
  async processHeavyLaneOnce(
    workerIdOverride?: string,
    abortSignal?: AbortSignal,
    lockOptions?: TranscodeSlotLockAcquireOptions,
  ): Promise<{
    claimed: boolean;
    jobId?: number;
    jobType?: string;
    deferred?: 'RESOURCE_GUARD' | 'SLOT_LOCK_BUSY';
  }> {
    const allowedJobTypes = this.filterSupportedJobTypes(HEAVY_LANE_JOB_TYPES);
    if (allowedJobTypes.length === 0) {
      return { claimed: false };
    }

    if (this.resourceGuard) {
      const admission = await this.resourceGuard.canAdmitTranscode();
      if (!admission.admitted) {
        return { claimed: false, deferred: 'RESOURCE_GUARD' };
      }
    }

    const effectiveWorkerId = workerIdOverride ?? this.workerId;
    const baseAbort = abortSignal ?? this.shutdownAbort.signal;

    let activeChild: ChildProcess | null = null;
    const jobScopeAbort = new AbortController();
    const lockHandle: TranscodeSlotLockHandle | null = this.slotLock
      ? await this.slotLock.tryAcquire({
          ...lockOptions,
          onLockLost: async (reason) => {
            jobScopeAbort.abort(new Error(reason));
            await lockOptions?.onLockLost?.(reason);
          },
        })
      : null;

    if (this.slotLock && !lockHandle) {
      return { claimed: false, deferred: 'SLOT_LOCK_BUSY' };
    }

    try {
      const job = await this.queue.claimNextJob(
        effectiveWorkerId,
        this.config.workerLeaseSec,
        { allowedJobTypes },
      );
      if (!job) {
        await lockHandle?.releaseAfterProcessExit(() => Promise.resolve());
        return { claimed: false };
      }

      const combinedAbort = AbortSignal.any([
        baseAbort,
        jobScopeAbort.signal,
        ...(lockHandle ? [lockHandle.signal] : []),
      ]);

      try {
        const ctx: JobLockContext = {
          jobId: job.id,
          workerId: effectiveWorkerId,
          fencingToken: BigInt(job.fencing_token),
        };
        await this.transcodeProcessor.processClaimedJob(
          job,
          ctx,
          combinedAbort,
          {
            onActiveChildChanged: (child) => {
              activeChild = child;
            },
          },
        );
      } finally {
        if (lockHandle) {
          await lockHandle.releaseAfterProcessExit(async () => {
            if (activeChild?.pid) {
              await killAndVerifyProcessExited(activeChild.pid, activeChild);
            }
          });
        }
      }

      return {
        claimed: true,
        jobId: job.id,
        jobType: job.job_type,
      };
    } catch (err) {
      if (lockHandle) {
        await lockHandle
          .releaseAfterProcessExit(async () => {
            if (activeChild?.pid) {
              await killAndVerifyProcessExited(activeChild.pid, activeChild);
            }
          })
          .catch(() => undefined);
      }
      throw err;
    }
  }

  /**
   * سحب وتنفيذ مهمة واحدة فقط (محفوظة للتوافق الخلفي مع الاختبارات الحتمية في P4-4).
   */
  async processNextJobOnce(
    workerIdOverride?: string,
    abortSignal?: AbortSignal,
  ): Promise<{ claimed: boolean; jobId?: number; jobType?: string }> {
    const effectiveWorkerId = workerIdOverride ?? this.workerId;
    const supported = this.config.workerSupportedJobTypes;
    const job = await this.queue.claimNextJob(
      effectiveWorkerId,
      this.config.workerLeaseSec,
      supported ? { allowedJobTypes: [...supported] } : undefined,
    );
    if (!job) {
      return { claimed: false };
    }

    await this.dispatchClaimedJob(
      job,
      effectiveWorkerId,
      abortSignal ?? this.shutdownAbort.signal,
    );

    return {
      claimed: true,
      jobId: job.id,
      jobType: job.job_type,
    };
  }

  private async dispatchClaimedJob(
    job: ClaimedJobRow,
    effectiveWorkerId: string,
    effectiveAbort: AbortSignal,
  ): Promise<void> {
    const ctx: JobLockContext = {
      jobId: job.id,
      workerId: effectiveWorkerId,
      fencingToken: BigInt(job.fencing_token),
    };

    switch (job.job_type) {
      case 'TRANSCODE_VIDEO':
        await this.transcodeProcessor.processClaimedJob(
          job,
          ctx,
          effectiveAbort,
        );
        break;
      case 'MOVE_SOURCE':
        await this.moveSourceProcessor.processClaimedJob(
          job,
          ctx,
          effectiveAbort,
        );
        break;
      case DELETE_OBJECTS_JOB:
        if (!this.deleteObjectsProcessor) {
          // لا نُفشل مهمة حذف بسبب غياب المعالج: نعيدها للطابور دون زيادة المحاولات
          await this.queue.releaseOnGracefulShutdown(ctx);
          break;
        }
        await this.deleteObjectsProcessor.processClaimedJob(
          job,
          ctx,
          effectiveAbort,
        );
        break;
      case VERIFY_ORIGINAL_JOB:
        if (!this.verifyOriginalProcessor) {
          await this.queue.releaseOnGracefulShutdown(ctx);
          break;
        }
        await this.verifyOriginalProcessor.processClaimedJob(
          job,
          ctx,
          effectiveAbort,
        );
        break;
      case PROCESS_IMAGE_JOB:
        if (!this.processImageProcessor) {
          await this.queue.releaseOnGracefulShutdown(ctx);
          break;
        }
        await this.processImageProcessor.processClaimedJob(
          job,
          ctx,
          effectiveAbort,
        );
        break;
      case PROCESS_AUDIO_JOB:
        if (!this.processAudioProcessor) {
          await this.queue.releaseOnGracefulShutdown(ctx);
          break;
        }
        await this.processAudioProcessor.processClaimedJob(
          job,
          ctx,
          effectiveAbort,
        );
        break;
      default:
        await this.queue.failOrRetryJob(
          ctx,
          `UNSUPPORTED_WORKER_JOB_TYPE: ${job.job_type}`,
          { forceTerminalFailure: true },
        );
        break;
    }
  }

  /**
   * دورة مصالحة واحدة: استعادة الأقفال المنتهية + تنظيف الأجيال اليتيمة + مسح مجلدات attempt-f* اليتيمة.
   */
  async runPeriodicSweepOnce(): Promise<{
    recoveredToRetrying: number;
    markedFailed: number;
    keysDeleted: number;
    generationsClosed: number;
    generationsVerifiedAbsent: number;
    recoveredDirectCompleting?: number;
    orphanAttemptDirsRemoved?: number;
  }> {
    const leaseRes = await this.queue.recoverStaleLeases();
    const sweepRes = await this.queue.sweepOrphanGenerationKeys(
      (name: StorageProviderName) => this.storageRegistry.get(name),
    );
    let recoveredDirectCompleting = 0;
    if (this.directUploadService) {
      recoveredDirectCompleting =
        await this.directUploadService.recoverStaleCompletingSessions();
    }
    const orphanDirsRes = await this.transcodeProcessor
      .sweepOrphanAttemptDirs()
      .catch(() => ({ removedAttempts: 0, removedParents: 0 }));
    const lightOrphanDirsRes = this.processImageProcessor
      ? await this.processImageProcessor
          .sweepOrphanAttemptDirs()
          .catch(() => ({ removedAttempts: 0, removedParents: 0 }))
      : { removedAttempts: 0, removedParents: 0 };

    return {
      recoveredToRetrying: leaseRes.recoveredToRetrying,
      markedFailed: leaseRes.markedFailed,
      keysDeleted: sweepRes.keysDeleted,
      generationsClosed: sweepRes.generationsClosed,
      generationsVerifiedAbsent: sweepRes.generationsVerifiedAbsent,
      recoveredDirectCompleting,
      orphanAttemptDirsRemoved:
        orphanDirsRes.removedAttempts + lightOrphanDirsRes.removedAttempts,
    };
  }

  private filterSupportedJobTypes(types: readonly string[]): string[] {
    return types.filter((t) => this.config.isWorkerJobTypeEnabled(t));
  }

  private resolveEnabledLightMediaJobTypes(): string[] {
    const enabled: string[] = [];
    if (
      this.processImageProcessor &&
      this.config.isWorkerJobTypeEnabled(PROCESS_IMAGE_JOB)
    ) {
      enabled.push(PROCESS_IMAGE_JOB);
    }
    if (
      this.processAudioProcessor &&
      this.config.isWorkerJobTypeEnabled(PROCESS_AUDIO_JOB)
    ) {
      enabled.push(PROCESS_AUDIO_JOB);
    }
    return enabled;
  }

  protected async hasSufficientDiskForLightMedia(): Promise<boolean> {
    const baseDir = path.resolve(process.env.MEDIA_STORAGE_PATH || './storage');
    let stat = await fsp.statfs(baseDir).catch(() => null);
    if (!stat) {
      stat = await fsp.statfs(os.tmpdir()).catch(() => null);
    }
    if (!stat) return true;
    const freeBytes = Number(stat.bavail) * Number(stat.bsize);
    return freeBytes >= this.config.workerMinFreeBytes;
  }

  private scheduleNextFastPoll(laneIndex: number, delayMs: number): void {
    if (!this.running) return;
    this.fastPollTimers[laneIndex] = setTimeout(() => {
      void this.fastPollTick(laneIndex);
    }, delayMs);
  }

  private async fastPollTick(laneIndex: number): Promise<void> {
    if (!this.running) return;
    let claimed = false;
    const p = this.processFastLaneOnce(`${this.workerId}-fast-${laneIndex}`);
    this.activeFastPromises.add(p);
    try {
      const res = await p;
      claimed = res.claimed;
    } catch (err: unknown) {
      this.logger.error(
        `خطأ غير متوقع في دورة Fast Lane #${laneIndex}: ${String(err)}`,
      );
    } finally {
      this.activeFastPromises.delete(p);
    }

    if (!this.running) return;
    this.scheduleNextFastPoll(
      laneIndex,
      claimed ? 50 : this.config.workerPollMs,
    );
  }

  private scheduleNextLightMediaPoll(laneIndex: number, delayMs: number): void {
    if (!this.running) return;
    this.lightMediaPollTimers[laneIndex] = setTimeout(() => {
      void this.lightMediaPollTick(laneIndex);
    }, delayMs);
  }

  private async lightMediaPollTick(laneIndex: number): Promise<void> {
    if (!this.running) return;
    let claimed = false;
    const p = this.processLightMediaLaneOnce(
      `${this.workerId}-light-${laneIndex}`,
    );
    this.activeLightMediaPromises.add(p);
    try {
      const res = await p;
      claimed = res.claimed;
    } catch (err: unknown) {
      this.logger.error(
        `خطأ غير متوقع في دورة Light Media Lane #${laneIndex}: ${String(err)}`,
      );
    } finally {
      this.activeLightMediaPromises.delete(p);
    }

    if (!this.running) return;
    this.scheduleNextLightMediaPoll(
      laneIndex,
      claimed ? 50 : this.config.workerPollMs,
    );
  }

  private scheduleNextHeavyPoll(delayMs: number): void {
    if (!this.running) return;
    this.heavyPollTimer = setTimeout(() => {
      void this.heavyPollTick();
    }, delayMs);
  }

  private async heavyPollTick(): Promise<void> {
    if (!this.running) return;
    let claimed = false;
    const p = this.processHeavyLaneOnce();
    this.activeHeavyPromise = p;
    try {
      const res = await p;
      claimed = res.claimed;
    } catch (err: unknown) {
      this.logger.error(`خطأ غير متوقع في دورة Heavy Lane: ${String(err)}`);
    } finally {
      this.activeHeavyPromise = null;
    }

    if (!this.running) return;
    this.scheduleNextHeavyPoll(claimed ? 50 : this.config.workerPollMs);
  }
}
