// src/shared/media/worker/process-audio.processor.ts
// ═══════════════════════════════════════════════════════════════
// 🎵 M3-AB-2 — معالج الصوت الخلفي (PROCESS_AUDIO)
// مرجع: docs/Media/M3-IMAGE-AUDIO-FROM-URL-DESIGN.md (v1.3 §2–§5)
// ═══════════════════════════════════════════════════════════════

import { Injectable, Logger } from '@nestjs/common';
import { MediaKind, ProcessingStatus } from '@prisma/client';
import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { PrismaService } from '../../../prisma/prisma.service';
import { FfprobeService } from '../ffprobe.service';
import {
  isProbedAudioPlayable,
  isSniffCompatibleWithKind,
  normalizeSniffForKind,
  sniffMediaType,
} from '../media-magic-bytes';
import { StorageProviderName } from '../object-storage.interface';
import { ObjectStorageRegistry } from '../object-storage.registry';
import {
  ClaimedJobRow,
  JobLockContext,
  LeaseLostError,
  MAX_DISK_DEFERRALS,
  MediaJobQueueService,
  parseJobStepState,
} from '../queue/media-job-queue.service';
import { StorageService } from '../storage.service';
import { VideoMediaConfig } from '../video-media.config';
import {
  AUDIO_SELECTIVE_BITRATE_THRESHOLD_BPS,
  AUDIO_SELECTIVE_SIZE_THRESHOLD_BYTES,
  buildLightMediaAttemptDir,
  cleanupLightMediaAttemptDir,
  DeterministicLightMediaError,
  downloadOriginalToAttempt,
  HEX_SHA256_RE,
  isTerminalLightMediaError,
  LIGHT_MEDIA_FFMPEG_MAX_RUNTIME_MS,
  LIGHT_MEDIA_MAX_AUDIO_BYTES,
  parseLightMediaPayload,
  uploadLightMediaVariant,
  VerifiedFlatVariantRecord,
} from './light-media.util';
import { killAndVerifyProcessExited } from './transcode-slot-lock.service';
import { DiskPressureError } from './video-transcode.processor';

/**
 * قرار التحويل الانتقائي للصوت (v1.8 §3.4 + DESIGN §3.1):
 * - تحويل إلزامي للصيغ غير المتوافقة (ogg/opus/flac/amr/webm)
 * - تحويل لـ WAV أو ملف > 1 MiB أو معدل بت > 128 kbps
 * - تخطي للملف المتوافق الصغير والمضغوط أصلاً (<= 1 MiB و <= 128 kbps)
 */
export function shouldTranscodeAudioToLow(params: {
  contentType: string;
  isOriginalPlayable: boolean;
  sizeBytes: number;
  bitRateBps: number | null;
}): boolean {
  if (!params.isOriginalPlayable) return true;
  const normalized = params.contentType.trim().toLowerCase().split(';')[0];
  if (normalized === 'audio/wav' || normalized === 'audio/x-wav') {
    return true;
  }
  if (params.sizeBytes > AUDIO_SELECTIVE_SIZE_THRESHOLD_BYTES) {
    return true;
  }
  if (
    params.bitRateBps !== null &&
    params.bitRateBps > AUDIO_SELECTIVE_BITRATE_THRESHOLD_BPS
  ) {
    return true;
  }
  return false;
}

/**
 * ملف تعريف الترميز الموحد (D3=A): AAC-LC 44.1 kHz
 * - 64 kbps للصوت الأحادي (1ch)
 * - 96 kbps للصوت الستيريو (2ch فأكثر)
 */
export function selectAudioTranscodeProfile(channels: number): {
  bitrateKbps: 64 | 96;
  targetChannels: 1 | 2;
  sampleRateHz: 44100;
} {
  if (channels <= 1) {
    return { bitrateKbps: 64, targetChannels: 1, sampleRateHz: 44100 };
  }
  return { bitrateKbps: 96, targetChannels: 2, sampleRateHz: 44100 };
}

@Injectable()
export class ProcessAudioProcessor {
  private readonly logger = new Logger('ProcessAudioProcessor');

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: VideoMediaConfig,
    private readonly storage: StorageService,
    private readonly storageRegistry: ObjectStorageRegistry,
    private readonly ffprobe: FfprobeService,
    private readonly queue: MediaJobQueueService,
  ) {}

  protected async getFreeDiskBytes(): Promise<number> {
    const stat = await fsp.statfs(this.storage.getBasePath());
    return Number(stat.bavail) * Number(stat.bsize);
  }

  async processClaimedJob(
    job: ClaimedJobRow,
    ctx: JobLockContext,
    externalAbortSignal?: AbortSignal,
  ): Promise<void> {
    const asset = await this.prisma.mediaAsset.findUnique({
      where: { id: job.media_asset_id },
      include: { school: { select: { uuid: true } } },
    });

    if (!asset || asset.isDeleted) {
      await this.queue.runFencedMutation(ctx, async (tx) => {
        await tx.mediaProcessingJob.update({
          where: { id: ctx.jobId },
          data: {
            status: 'CANCELED',
            finishedAt: new Date(),
            lockedBy: null,
            leaseUntil: null,
            lastError: 'ASSET_DELETED_OR_MISSING',
          },
        });
      });
      return;
    }

    const payload = parseLightMediaPayload(job.payload_json, asset.uuid);
    const ownerPrefix =
      payload.ownerPrefix ??
      (asset.ownerType === 'PLATFORM'
        ? 'platform'
        : (asset.school?.uuid ?? 'unknown-school'));
    const providerName: StorageProviderName =
      payload.sourceProvider ??
      (asset.storageProvider === 'R2' ? 'R2' : 'LOCAL');
    const provider = this.storageRegistry.get(providerName);

    // الخطوة 2: تثبيت حالة المعالجة تحت التسييج وإعادة فحص الحذف
    const abortedBeforeStart = await this.queue.runFencedMutation(
      ctx,
      async (tx) => {
        const fresh = await tx.mediaAsset.findUnique({
          where: { id: asset.id },
          select: { isDeleted: true },
        });
        if (!fresh || fresh.isDeleted) {
          await tx.mediaProcessingJob.update({
            where: { id: ctx.jobId },
            data: {
              status: 'CANCELED',
              finishedAt: new Date(),
              lockedBy: null,
              leaseUntil: null,
              lastError: 'ASSET_DELETED_OR_MISSING',
            },
          });
          return true;
        }
        await tx.mediaAsset.update({
          where: { id: asset.id },
          data: { variantsStatus: 'PROCESSING' },
        });
        await tx.mediaProcessingJob.update({
          where: { id: ctx.jobId },
          data: { progressPercent: 5, lastProgressAt: new Date() },
        });
        return false;
      },
    );
    if (abortedBeforeStart) return;

    // الخطوة 3: التسجيل المسبق لمفتاح الجيل المحتمل low.m4a
    const buildGenerationKeys = (token: bigint): string[] => {
      const f = token.toString();
      return [`${ownerPrefix}/${asset.uuid}/f${f}/low.m4a`];
    };

    await this.queue.registerGenerationCandidateKeys(
      ctx,
      buildGenerationKeys(ctx.fencingToken),
      buildGenerationKeys,
    );

    const { assetTmpDir, attemptDir } = buildLightMediaAttemptDir(
      this.storage.getBasePath(),
      asset.uuid,
      ctx.fencingToken,
    );

    const jobAbort = new AbortController();
    const onExternalAbort = (): void => {
      jobAbort.abort(
        externalAbortSignal?.reason ?? new Error('EXTERNAL_SHUTDOWN_ABORT'),
      );
    };
    if (externalAbortSignal) {
      if (externalAbortSignal.aborted) {
        onExternalAbort();
      } else {
        externalAbortSignal.addEventListener('abort', onExternalAbort, {
          once: true,
        });
      }
    }

    const tracker = {
      startedAt: Date.now(),
      lastProgressAt: Date.now(),
    };
    let leaseLostDuringHeartbeat: LeaseLostError | null = null;
    const heartbeatTimer = setInterval(() => {
      void (async () => {
        try {
          const hb = await this.queue.heartbeatIfProgressing(ctx, tracker);
          if (!hb.extended) {
            jobAbort.abort(new Error(hb.reason));
          }
        } catch (err: unknown) {
          if (err instanceof LeaseLostError) {
            leaseLostDuringHeartbeat = err;
            jobAbort.abort(err);
          }
        }
      })();
    }, this.config.workerHeartbeatMs);
    heartbeatTimer.unref?.();

    let activeChild: ChildProcess | null = null;
    let verifiedOriginalRecord: VerifiedFlatVariantRecord | null = null;
    let probedDurationSec: number | null = null;

    try {
      const originalStorageKey =
        payload.originalStorageKey ??
        asset.originalStorageKey ??
        asset.storageKey ??
        '';
      const originalSha256 = (
        payload.originalSha256 ??
        asset.originalSha256 ??
        asset.sha256 ??
        ''
      ).trim();
      const rawSize =
        payload.originalSizeBytes ??
        Number(asset.originalSizeBytes ?? asset.sizeBytes ?? 0);
      const declaredContentType =
        payload.originalContentType ??
        asset.originalContentType ??
        asset.contentType;

      if (!originalStorageKey || !HEX_SHA256_RE.test(originalSha256)) {
        throw new DeterministicLightMediaError(
          'INVALID_ORIGINAL_METADATA: missing storageKey or sha256',
        );
      }
      if (
        !Number.isFinite(rawSize) ||
        rawSize <= 0 ||
        rawSize > LIGHT_MEDIA_MAX_AUDIO_BYTES
      ) {
        throw new DeterministicLightMediaError(
          `AUDIO_SIZE_OUT_OF_BOUNDS: ${String(rawSize)}`,
        );
      }

      const freeBytes = await this.getFreeDiskBytes();
      if (freeBytes < this.config.workerMinFreeBytes) {
        throw new DiskPressureError(
          freeBytes,
          this.config.workerMinFreeBytes,
          'light-audio:pre-download',
        );
      }

      await fsp.mkdir(attemptDir, { recursive: true });
      const origExt =
        path.extname(originalStorageKey).replace(/^\./, '') || 'bin';
      const originalPath = path.join(attemptDir, `original.${origExt}`);

      // الخطوة 4: تنزيل الأصل الخام بالتدفق مع إثبات البصمة والحجم
      await downloadOriginalToAttempt({
        provider,
        key: originalStorageKey,
        destPath: originalPath,
        expectedDigest: {
          sizeBytes: rawSize,
          sha256Hex: originalSha256.toLowerCase(),
          sha256Base64: Buffer.from(originalSha256, 'hex').toString('base64'),
        },
        abortSignal: jobAbort.signal,
        tracker,
      });

      if (jobAbort.signal.aborted) {
        throw jobAbort.signal.reason instanceof Error
          ? jobAbort.signal.reason
          : new Error('PROCESS_AUDIO_ABORTED');
      }

      // فحص Magic Bytes الفعلي لأول 4 KiB (البوابة الدفاعية داخل العامل)
      const headBuf = await this.readHeadBytes(originalPath, 4096);
      const sniff = sniffMediaType(headBuf);
      if (sniff && !isSniffCompatibleWithKind(sniff, MediaKind.AUDIO)) {
        throw new DeterministicLightMediaError(
          `AUDIO_MAGIC_BYTES_MISMATCH: ${sniff.contentType}`,
        );
      }
      const effectiveMime = sniff
        ? normalizeSniffForKind(sniff, MediaKind.AUDIO).contentType
        : declaredContentType;

      // الخطوة 5: بوابة فحص ffprobe الإلزامية للأصل
      const probeRes = await this.ffprobe.probeAudio(originalPath);
      if (!probeRes.valid || !probeRes.info) {
        throw new DeterministicLightMediaError(
          `CORRUPT_AUDIO_PROBE_FAILED: ${probeRes.errors.join('; ')}`,
        );
      }
      tracker.lastProgressAt = Date.now();
      probedDurationSec = Math.max(1, Math.round(probeRes.info.durationSec));

      const mimePlayable = Boolean(
        sniff && isProbedAudioPlayable(effectiveMime, probeRes.info.audioCodec),
      );
      if (mimePlayable) {
        verifiedOriginalRecord = {
          status: 'VERIFIED',
          storage_key: originalStorageKey,
          size_bytes: rawSize,
          sha256: originalSha256.toLowerCase(),
          etag: asset.etag ?? null,
          content_type: effectiveMime,
          duration_sec: Math.round(probeRes.info.durationSec * 100) / 100,
          bitrate_kbps: probeRes.info.bitRate
            ? Math.round(probeRes.info.bitRate / 1000)
            : undefined,
          verified_at: new Date().toISOString(),
        };
      }

      const needsLow = shouldTranscodeAudioToLow({
        contentType: effectiveMime,
        isOriginalPlayable: mimePlayable,
        sizeBytes: rawSize,
        bitRateBps: probeRes.info.bitRate,
      });

      // M3-AB/M4: إتاحة الصوت المتوافق فور نجاح ffprobe (<1s) أثناء تحويل نسخة low بالخلفية
      if (mimePlayable && needsLow && verifiedOriginalRecord) {
        await this.queue.runFencedMutation(ctx, async (tx) => {
          await tx.mediaAsset.update({
            where: { id: asset.id },
            data: {
              isOriginalPlayable: true,
              durationSec: probedDurationSec,
              rowVersion: { increment: 1 },
            },
          });
        });
      }

      const variantsMap: Record<string, VerifiedFlatVariantRecord> = {};
      if (verifiedOriginalRecord) {
        variantsMap.original = verifiedOriginalRecord;
      }

      if (needsLow) {
        const profile = selectAudioTranscodeProfile(probeRes.info.channels);
        const lowPartPath = path.join(attemptDir, 'low.part.m4a');
        const lowPath = path.join(attemptDir, 'low.m4a');
        await fsp.unlink(lowPartPath).catch(() => undefined);

        const ffmpegAbort = AbortSignal.any([
          jobAbort.signal,
          AbortSignal.timeout(LIGHT_MEDIA_FFMPEG_MAX_RUNTIME_MS),
        ]);

        const sizeWatchController = new AbortController();
        const combinedSignal = AbortSignal.any([
          ffmpegAbort,
          sizeWatchController.signal,
        ]);

        const args = [
          '-y',
          '-i',
          originalPath,
          '-vn',
          '-sn',
          '-dn',
          '-map',
          '0:a:0',
          '-threads',
          '1',
          '-c:a',
          'aac',
          '-profile:a',
          'aac_low',
          '-b:a',
          `${profile.bitrateKbps}k`,
          '-ac',
          String(profile.targetChannels),
          '-ar',
          String(profile.sampleRateHz),
          '-movflags',
          '+faststart',
          '-progress',
          'pipe:1',
          '-nostats',
          lowPartPath,
        ];

        await this.runFfmpegAudioProcess({
          args,
          abortSignal: combinedSignal,
          tracker,
          onTotalSizeProgress: (bytes) => {
            if (bytes > LIGHT_MEDIA_MAX_AUDIO_BYTES) {
              sizeWatchController.abort(
                new DeterministicLightMediaError(
                  `AUDIO_OUTPUT_SIZE_LIMIT_EXCEEDED: ${bytes}B`,
                ),
              );
            }
          },
          onActiveChildChanged: (child) => {
            activeChild = child;
          },
        });

        const outStat = await fsp.stat(lowPartPath).catch(() => null);
        if (!outStat || outStat.size <= 0) {
          throw new Error('AUDIO_FFMPEG_EMPTY_OUTPUT');
        }
        if (outStat.size > LIGHT_MEDIA_MAX_AUDIO_BYTES) {
          throw new DeterministicLightMediaError(
            `AUDIO_OUTPUT_SIZE_LIMIT_EXCEEDED: ${outStat.size}B`,
          );
        }
        await fsp.rename(lowPartPath, lowPath);

        // بوابة فحص ffprobe الإلزامية للمخرج low.m4a قبل الرفع
        const outProbe = await this.ffprobe.probeAudio(lowPath);
        if (!outProbe.valid || !outProbe.info) {
          throw new Error(
            `AUDIO_OUTPUT_FFPROBE_FAILED: ${outProbe.errors.join('; ')}`,
          );
        }
        if (outProbe.info.audioCodec !== 'aac') {
          throw new Error(
            `AUDIO_OUTPUT_CODEC_UNEXPECTED: ${outProbe.info.audioCodec}`,
          );
        }
        tracker.lastProgressAt = Date.now();

        const targetKey = `${ownerPrefix}/${asset.uuid}/f${ctx.fencingToken.toString()}/low.m4a`;
        const uploaded = await uploadLightMediaVariant({
          ctx,
          queue: this.queue,
          provider,
          localFilePath: lowPath,
          targetKey,
          contentType: 'audio/mp4',
          abortSignal: jobAbort.signal,
          uploadMaxDurationMs: this.config.uploadMaxDurationMs,
          tracker,
        });

        variantsMap.low = {
          status: 'VERIFIED',
          storage_key: targetKey,
          size_bytes: uploaded.digest.sizeBytes,
          sha256: uploaded.digest.sha256Hex,
          etag: uploaded.etag,
          content_type: 'audio/mp4',
          duration_sec: Math.round(outProbe.info.durationSec * 100) / 100,
          bitrate_kbps: outProbe.info.bitRate
            ? Math.round(outProbe.info.bitRate / 1000)
            : profile.bitrateKbps,
          verified_at: new Date().toISOString(),
        };
      }

      // الخطوة 7: المعاملة النهائية المسيّجة (إعادة فحص الحذف + اعتماد variantsJson + DONE)
      await this.queue.runFencedMutation(ctx, async (tx, jobRow) => {
        const fresh = await tx.mediaAsset.findUnique({
          where: { id: asset.id },
          select: { isDeleted: true },
        });
        const now = new Date();
        const state = parseJobStepState(jobRow.step_state_json);

        if (!fresh || fresh.isDeleted) {
          const nextState = {
            ...state,
            generations_registry: this.queue.markGenerationForSweep(
              state.generations_registry,
              ctx.fencingToken,
            ),
          };
          await tx.mediaProcessingJob.update({
            where: { id: ctx.jobId },
            data: {
              status: 'CANCELED',
              finishedAt: now,
              lockedBy: null,
              leaseUntil: null,
              stepStateJson: JSON.stringify(nextState),
              lastError: 'ASSET_DELETED_DURING_PROCESSING',
            },
          });
          return;
        }

        const nextStepStateJson = !needsLow
          ? JSON.stringify({
              ...state,
              generations_registry: this.queue.markGenerationForSweep(
                state.generations_registry,
                ctx.fencingToken,
              ),
            })
          : undefined;

        await tx.mediaAsset.update({
          where: { id: asset.id },
          data: {
            isOriginalPlayable: mimePlayable,
            variantsStatus: needsLow ? 'VARIANTS_READY' : 'NOT_REQUIRED',
            processingStatus: ProcessingStatus.DONE,
            variantsJson: JSON.stringify(variantsMap),
            durationSec: probedDurationSec,
            preferredVariant: needsLow ? 'low' : 'original',
            rowVersion: { increment: 1 },
          },
        });
        await tx.mediaUploadSession.updateMany({
          where: { mediaAssetId: asset.id },
          data: { processingStatus: ProcessingStatus.DONE },
        });
        await tx.mediaProcessingJob.update({
          where: { id: ctx.jobId },
          data: {
            status: 'COMPLETED',
            progressPercent: 100,
            lastProgressAt: now,
            finishedAt: now,
            lockedBy: null,
            leaseUntil: null,
            lastError: null,
            ...(nextStepStateJson !== undefined
              ? { stepStateJson: nextStepStateJson }
              : {}),
          },
        });
      });

      this.logger.log(
        `تمت معالجة الصوت ${asset.uuid} (job=#${ctx.jobId}, playable=${String(mimePlayable)}, transcoded=${String(needsLow)})`,
      );
    } catch (err: unknown) {
      if (activeChild && (activeChild as ChildProcess).pid) {
        await killAndVerifyProcessExited(
          (activeChild as ChildProcess).pid,
          activeChild,
        ).catch(() => undefined);
      }
      await this.handleError({
        err,
        ctx,
        assetId: asset.id,
        externalAbortSignal,
        leaseLostDuringHeartbeat,
        verifiedOriginalRecord,
        probedDurationSec,
      });
    } finally {
      clearInterval(heartbeatTimer);
      if (externalAbortSignal) {
        externalAbortSignal.removeEventListener('abort', onExternalAbort);
      }
      if (activeChild && (activeChild as ChildProcess).pid) {
        await killAndVerifyProcessExited(
          (activeChild as ChildProcess).pid,
          activeChild,
        ).catch(() => undefined);
      }
      await cleanupLightMediaAttemptDir(assetTmpDir, attemptDir);
    }
  }

  protected runFfmpegAudioProcess(params: {
    args: string[];
    abortSignal: AbortSignal;
    tracker: { lastProgressAt: number };
    onTotalSizeProgress?: (totalSizeBytes: number) => void;
    onActiveChildChanged?: (child: ChildProcess | null) => void;
  }): Promise<void> {
    const {
      args,
      abortSignal,
      tracker,
      onTotalSizeProgress,
      onActiveChildChanged,
    } = params;

    let cmdBin = this.config.ffmpegBin;
    let cmdArgs = args;
    if (process.platform === 'linux') {
      const hasIonice = fs.existsSync('/usr/bin/ionice');
      const hasNice = fs.existsSync('/usr/bin/nice');
      if (hasIonice && hasNice) {
        cmdBin = '/usr/bin/ionice';
        cmdArgs = [
          '-c',
          String(this.config.ffmpegIoniceClass),
          '-n',
          String(this.config.ffmpegIoniceLevel),
          '/usr/bin/nice',
          '-n',
          String(this.config.ffmpegNice),
          this.config.ffmpegBin,
          ...args,
        ];
      } else if (hasNice) {
        cmdBin = '/usr/bin/nice';
        cmdArgs = [
          '-n',
          String(this.config.ffmpegNice),
          this.config.ffmpegBin,
          ...args,
        ];
      }
    }

    return new Promise<void>((resolve, reject) => {
      if (abortSignal.aborted) {
        reject(
          abortSignal.reason instanceof Error
            ? abortSignal.reason
            : new Error('FFMPEG_ABORTED_BEFORE_START'),
        );
        return;
      }

      const child = spawn(cmdBin, cmdArgs, {
        shell: false,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      onActiveChildChanged?.(child);

      const ffmpegPid = child.pid;
      let parentDeathTether: ReturnType<typeof spawn> | null = null;
      if (
        typeof ffmpegPid === 'number' &&
        ffmpegPid > 0 &&
        process.platform !== 'win32'
      ) {
        try {
          parentDeathTether = spawn(
            '/bin/sh',
            [
              '-c',
              'read line || true; if [ "$line" != "CLEAN" ]; then kill -9 "$1" 2>/dev/null || true; fi',
              '--',
              String(ffmpegPid),
            ],
            {
              shell: false,
              stdio: ['pipe', 'ignore', 'ignore'],
              detached: true,
            },
          );
          parentDeathTether.unref();
          parentDeathTether.stdin?.on('error', () => undefined);
          parentDeathTether.on('error', () => undefined);
        } catch {
          parentDeathTether = null;
        }
      }

      let tetherDisarmed = false;
      const disarmTether = (): void => {
        if (tetherDisarmed) return;
        tetherDisarmed = true;
        if (!parentDeathTether) return;
        try {
          parentDeathTether.stdin?.end('CLEAN\n');
        } catch {
          try {
            parentDeathTether.kill('SIGKILL');
          } catch {
            // تجاهل
          }
        }
        parentDeathTether = null;
      };

      let lastOutTimeUs = -1;
      let lastTotalSize = -1;
      let stdoutRemainder = '';
      let stderrTail = '';

      const onAbort = (): void => {
        disarmTether();
        void killAndVerifyProcessExited(child.pid, child).catch(
          () => undefined,
        );
      };
      abortSignal.addEventListener('abort', onAbort, { once: true });

      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutRemainder += chunk.toString('utf8');
        const lines = stdoutRemainder.split(/\r?\n/);
        stdoutRemainder = lines.pop() ?? '';

        for (const rawLine of lines) {
          const line = rawLine.trim();
          const eqIdx = line.indexOf('=');
          if (eqIdx <= 0) continue;
          const key = line.slice(0, eqIdx).trim();
          const valStr = line.slice(eqIdx + 1).trim();

          if (key === 'out_time_us' || key === 'out_time_ms') {
            const outUs = Number(valStr);
            if (Number.isFinite(outUs) && outUs > lastOutTimeUs) {
              lastOutTimeUs = outUs;
              tracker.lastProgressAt = Date.now();
            }
          } else if (key === 'total_size') {
            const totalSize = Number(valStr);
            if (Number.isFinite(totalSize) && totalSize > lastTotalSize) {
              lastTotalSize = totalSize;
              tracker.lastProgressAt = Date.now();
              onTotalSizeProgress?.(totalSize);
            }
          }
        }
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000);
      });

      child.on('error', (err) => {
        abortSignal.removeEventListener('abort', onAbort);
        disarmTether();
        onActiveChildChanged?.(null);
        reject(err);
      });

      child.on('close', (code, signal) => {
        abortSignal.removeEventListener('abort', onAbort);
        disarmTether();
        onActiveChildChanged?.(null);
        if (abortSignal.aborted) {
          reject(
            abortSignal.reason instanceof Error
              ? abortSignal.reason
              : new Error('FFMPEG_ABORTED'),
          );
          return;
        }
        if (code === 0) {
          resolve();
          return;
        }
        reject(
          new Error(
            `FFMPEG_AUDIO_EXIT_ERROR (code=${String(code)}, signal=${String(signal)}): ${stderrTail.trim()}`,
          ),
        );
      });
    });
  }

  private async handleError(params: {
    err: unknown;
    ctx: JobLockContext;
    assetId: number;
    externalAbortSignal?: AbortSignal;
    leaseLostDuringHeartbeat: LeaseLostError | null;
    verifiedOriginalRecord: VerifiedFlatVariantRecord | null;
    probedDurationSec: number | null;
  }): Promise<void> {
    const {
      err,
      ctx,
      assetId,
      externalAbortSignal,
      leaseLostDuringHeartbeat,
      verifiedOriginalRecord,
      probedDurationSec,
    } = params;

    if (leaseLostDuringHeartbeat || err instanceof LeaseLostError) {
      this.logger.warn(
        (leaseLostDuringHeartbeat ?? (err as LeaseLostError)).message,
      );
      return;
    }

    if (externalAbortSignal?.aborted) {
      await this.queue.releaseOnGracefulShutdown(ctx).catch(() => undefined);
      return;
    }

    try {
      if (err instanceof DiskPressureError) {
        const snapshot = await this.queue.runFencedMutation(
          ctx,
          (_tx, jobRow) =>
            Promise.resolve(parseJobStepState(jobRow.step_state_json)),
        );
        const currentDeferrals = snapshot.disk_deferral_count ?? 0;
        if (currentDeferrals + 1 < MAX_DISK_DEFERRALS) {
          await this.queue.deferOnDiskPressure(ctx, err.message);
          return;
        }
      }

      const errorReason = err instanceof Error ? err.message : String(err);
      const forceTerminalFailure = isTerminalLightMediaError(err);

      const failRes = await this.queue.failOrRetryJob(ctx, errorReason, {
        forceTerminalFailure,
        onBeforeTerminalFailure: async (tx) => {
          if (verifiedOriginalRecord !== null) {
            await tx.mediaAsset.update({
              where: { id: assetId },
              data: {
                isOriginalPlayable: true,
                variantsStatus: 'FAILED',
                processingStatus: ProcessingStatus.DONE,
                variantsJson: JSON.stringify({
                  original: verifiedOriginalRecord,
                }),
                preferredVariant: 'original',
                durationSec: probedDurationSec,
                rowVersion: { increment: 1 },
              },
            });
            await tx.mediaUploadSession.updateMany({
              where: { mediaAssetId: assetId },
              data: { processingStatus: ProcessingStatus.DONE },
            });
          } else {
            await tx.mediaAsset.update({
              where: { id: assetId },
              data: {
                isOriginalPlayable: false,
                variantsStatus: 'FAILED',
                processingStatus: ProcessingStatus.ERROR,
                variantsJson: null,
                rowVersion: { increment: 1 },
              },
            });
            await tx.mediaUploadSession.updateMany({
              where: { mediaAssetId: assetId },
              data: {
                processingStatus: ProcessingStatus.ERROR,
                lastError: errorReason.slice(0, 2000),
              },
            });
          }
        },
      });

      if (failRes.status === 'FAILED') {
        await this.queue
          .sweepOrphanGenerationKeys(
            (name: StorageProviderName) => this.storageRegistry.get(name),
            { jobId: ctx.jobId },
          )
          .catch(() => undefined);
      }
    } catch (innerErr: unknown) {
      if (innerErr instanceof LeaseLostError) {
        this.logger.warn(innerErr.message);
        return;
      }
      this.logger.error(
        `فشل معالجة خطأ مهمة الصوت #${ctx.jobId}: ${String(innerErr)}`,
      );
    }
  }

  private async readHeadBytes(
    filePath: string,
    maxBytes: number,
  ): Promise<Buffer> {
    const fh = await fsp.open(filePath, 'r');
    try {
      const buf = Buffer.alloc(maxBytes);
      const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
      return buf.subarray(0, bytesRead);
    } finally {
      await fh.close();
    }
  }
}
