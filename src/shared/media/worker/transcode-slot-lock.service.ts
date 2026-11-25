// src/shared/media/worker/transcode-slot-lock.service.ts
// ═══════════════════════════════════════════════════════════════
// 🔒 M3 R3 — قفل التزامن العام للتحويل (Session PG Lock + Same-VPS flock + ESRCH Kill)
// مرجع: docs/Media/M3-DIRECT-VIDEO-UPLOAD-DESIGN.md (v1.3 §5.3)
// ═══════════════════════════════════════════════════════════════
// - يستخدم اتصال pg.Client مخصص غير مجمّع (لا يمر عبر Prisma Pool) لحجز:
//     SELECT pg_try_advisory_lock(hashtext('asas_media_transcode_global_slot'))
// - يقرنه بقفل نواة محلي (flock LOCK_EX|LOCK_NB عبر fcntl) على نفس الخادم.
// - يحتفظ بالقفلين طوال عمر عملية التحويل و FFmpeg (لا يُحرران بانتهاء معاملة Claim).
// - مراقب الاتصال (SELECT 1 + أحداث error/end) يطلق Kill + التحقق من ESRCH.
// - ممنوع تحرير flock أو pg_advisory_unlock قبل تأكيد انتهاء عملية FFmpeg (ESRCH).
// ═══════════════════════════════════════════════════════════════

import { Injectable, Logger, Optional } from '@nestjs/common';
import { ChildProcess, spawn } from 'child_process';
import * as path from 'path';
import { Client } from 'pg';
import { VideoMediaConfig } from '../video-media.config';

export const GLOBAL_TRANSCODE_LOCK_KEY = 'asas_media_transcode_global_slot';

export interface TranscodeSlotLockAcquireOptions {
  databaseUrl?: string;
  lockFilePath?: string;
  watchdogMs?: number;
  probeTimeoutMs?: number;
  onLockLost?: (reason: string) => void | Promise<void>;
}

export interface TranscodeSlotLockHandle {
  readonly backendPid: number;
  readonly lockFilePath: string;
  readonly signal: AbortSignal;
  isLost(): boolean;
  /** يُنفّذ waitForProcessExitFn أولاً ثم يحرر flock وقفل جلسة PG بعد التأكد من ESRCH */
  releaseAfterProcessExit(
    waitForProcessExitFn: () => Promise<void>,
  ): Promise<void>;
}

interface FlockHolder {
  release: () => Promise<void>;
}

function isErrnoWithCode(err: unknown, code: string): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as NodeJS.ErrnoException).code === code
  );
}

/**
 * يقتل عملية نظام تشغيل (ومجموعة عملياتها POSIX إن أمكن) بـ SIGKILL
 * ويتحقق فعلياً من غياب الـ PID من جدول العمليات عبر ESRCH قبل العودة.
 */
export async function killAndVerifyProcessExited(
  pid: number | undefined | null,
  child?: ChildProcess | null,
  timeoutMs = 5_000,
): Promise<void> {
  if (!pid || !Number.isInteger(pid) || pid <= 0) {
    return;
  }

  const exitPromise =
    child && child.exitCode === null && child.signalCode === null
      ? new Promise<void>((resolve) => {
          const done = () => resolve();
          child.once('close', done);
          child.once('exit', done);
        })
      : Promise.resolve();

  // إرسال SIGKILL لمجموعة العمليات (-pid) ثم للعملية نفسها (pid)
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // تجاهل إذا لم تكن العملية قائدة لمجموعة عمليات
    }
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch (err) {
    if (!isErrnoWithCode(err, 'ESRCH')) {
      // الاستمرار للفحص أدناه
    }
  }

  await Promise.race([
    exitPromise,
    new Promise<void>((resolve) =>
      setTimeout(resolve, Math.min(timeoutMs, 1500)),
    ),
  ]);

  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    try {
      process.kill(pid, 0);
      // العملية ما زالت موجودة في جدول النظام: نعيد القتل وننتظر قليلاً
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // تجاهل
      }
      await new Promise((r) => setTimeout(r, 25));
    } catch (err) {
      if (isErrnoWithCode(err, 'ESRCH')) {
        return; // تأكد غياب PID فعلياً من النظام
      }
      if (isErrnoWithCode(err, 'EPERM')) {
        throw err;
      }
      return;
    }
  }

  throw new Error(
    `TRANSCODE_PROCESS_STILL_ALIVE_AFTER_KILL: pid=${pid} لم ينتهِ خلال ${timeoutMs}ms`,
  );
}

/**
 * يكتسب قفل نواة متوافقاً مع Linux و macOS عبر fcntl.flock(LOCK_EX | LOCK_NB).
 * مربوط بـ stdin pipe: إذا قُتلت عملية Node بـ SIGKILL يُغلق الأنبوب ويخرج الحارس فيتحرر flock فوراً.
 */
async function acquireKernelFlock(
  lockFilePath: string,
): Promise<FlockHolder | null> {
  const pyCode = [
    'import fcntl, os, sys',
    'p = sys.argv[1]',
    'os.makedirs(os.path.dirname(p), exist_ok=True)',
    'fd = os.open(p, os.O_CREAT | os.O_RDWR, 0o600)',
    'try:',
    '    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)',
    'except BlockingIOError:',
    '    sys.exit(2)',
    'sys.stdout.write("LOCKED\\n")',
    'sys.stdout.flush()',
    'sys.stdin.read()',
  ].join('\n');

  return new Promise<FlockHolder | null>((resolve, reject) => {
    const holder = spawn('python3', ['-u', '-c', pyCode, lockFilePath], {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let settled = false;
    let stdout = '';
    let stderr = '';

    const failTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        holder.kill('SIGKILL');
      } catch {
        // تجاهل
      }
      reject(new Error(`FLOCK_ACQUIRE_TIMEOUT: ${lockFilePath}`));
    }, 5_000);
    failTimer.unref?.();

    holder.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      if (!settled && stdout.includes('LOCKED')) {
        settled = true;
        clearTimeout(failTimer);
        resolve({
          release: () =>
            new Promise<void>((resDone) => {
              if (holder.exitCode !== null || holder.signalCode !== null) {
                resDone();
                return;
              }
              let killTimer: NodeJS.Timeout | null = null;
              const done = () => {
                if (killTimer) clearTimeout(killTimer);
                resDone();
              };
              holder.once('close', done);
              holder.once('exit', done);
              try {
                holder.stdin?.end();
              } catch {
                try {
                  holder.kill('SIGKILL');
                } catch {
                  done();
                }
              }
              killTimer = setTimeout(() => {
                if (holder.exitCode === null && holder.signalCode === null) {
                  try {
                    holder.kill('SIGKILL');
                  } catch {
                    done();
                  }
                }
              }, 500);
              killTimer.unref?.();
            }),
        });
      }
    });

    holder.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    holder.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(failTimer);
      reject(err);
    });

    holder.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(failTimer);
      if (code === 2) {
        resolve(null); // القفل محجوز حالياً على نفس الخادم
        return;
      }
      reject(
        new Error(
          `FLOCK_HOLDER_EXITED (code=${String(code)}): ${stderr.trim()}`,
        ),
      );
    });
  });
}

@Injectable()
export class TranscodeSlotLockService {
  private readonly logger = new Logger(TranscodeSlotLockService.name);

  constructor(@Optional() private readonly config?: VideoMediaConfig) {}

  async tryAcquire(
    options: TranscodeSlotLockAcquireOptions = {},
  ): Promise<TranscodeSlotLockHandle | null> {
    const databaseUrl = (
      options.databaseUrl ??
      process.env.DATABASE_URL ??
      ''
    ).trim();
    if (!databaseUrl) {
      this.logger.warn(
        'تعذّر اكتساب قفل التحويل العام: DATABASE_URL غير مضبوط.',
      );
      return null;
    }

    const baseStorage = path.resolve(
      process.env.MEDIA_STORAGE_PATH || './storage',
    );
    const lockFilePath =
      options.lockFilePath ??
      path.join(baseStorage, 'tmp', '.transcode-slot.lock');

    const watchdogMs =
      options.watchdogMs ?? this.config?.transcodeLockWatchdogMs ?? 10_000;
    const probeTimeoutMs =
      options.probeTimeoutMs ??
      this.config?.transcodeLockProbeTimeoutMs ??
      5_000;

    const client = new Client({
      connectionString: databaseUrl,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
      application_name: 'asas_transcode_slot_lock',
    });

    let pgAcquired = false;
    let backendPid = 0;

    try {
      await client.connect();
      const res = await client.query<{
        acquired: boolean;
        backend_pid: number;
      }>(
        `SELECT pg_try_advisory_lock(hashtext('${GLOBAL_TRANSCODE_LOCK_KEY}')) AS acquired, pg_backend_pid() AS backend_pid`,
      );
      const row = res.rows[0];
      pgAcquired = Boolean(row?.acquired);
      backendPid = Number(row?.backend_pid ?? 0);

      if (!pgAcquired) {
        await client.end().catch(() => undefined);
        return null;
      }
    } catch (err) {
      this.logger.warn(
        `تعذّر الاتصال أو حجز قفل جلسة PG للتحويل: ${err instanceof Error ? err.message : String(err)}`,
      );
      await client.end().catch(() => undefined);
      return null;
    }

    let flockHolder: FlockHolder | null = null;
    try {
      flockHolder = await acquireKernelFlock(lockFilePath);
    } catch (err) {
      this.logger.warn(
        `تعذّر حجز flock المحلي (${lockFilePath}): ${err instanceof Error ? err.message : String(err)}`,
      );
      flockHolder = null;
    }

    if (!flockHolder) {
      await client
        .query(
          `SELECT pg_advisory_unlock(hashtext('${GLOBAL_TRANSCODE_LOCK_KEY}'))`,
        )
        .catch(() => undefined);
      await client.end().catch(() => undefined);
      return null;
    }

    const abortController = new AbortController();
    let lost = false;
    let releasingNormally = false;
    let watchdogTimer: NodeJS.Timeout | null = null;
    let probeInFlight = false;
    let released = false;

    const triggerLockLost = (reason: string): void => {
      if (lost || releasingNormally || released) return;
      lost = true;
      if (watchdogTimer) {
        clearInterval(watchdogTimer);
        watchdogTimer = null;
      }
      this.logger.error(
        `[TranscodeSlotLock] فُقد قفل التحويل العام (backendPid=${backendPid}): ${reason}`,
      );
      abortController.abort(new Error(reason));
      void Promise.resolve(options.onLockLost?.(reason)).catch((cbErr) => {
        this.logger.error(
          `خطأ داخل onLockLost: ${cbErr instanceof Error ? cbErr.message : String(cbErr)}`,
        );
      });
    };

    client.on('error', (err) => {
      triggerLockLost(`PG_LOCK_CLIENT_ERROR: ${err.message}`);
    });
    client.on('end', () => {
      triggerLockLost('PG_LOCK_CONNECTION_ENDED');
    });

    watchdogTimer = setInterval(() => {
      if (lost || releasingNormally || released || probeInFlight) return;
      probeInFlight = true;
      void (async () => {
        let timeoutHandle: NodeJS.Timeout | null = null;
        try {
          await Promise.race([
            client.query('SELECT 1 AS ok'),
            new Promise<never>((_resolve, reject) => {
              timeoutHandle = setTimeout(() => {
                reject(new Error('PG_LOCK_WATCHDOG_TIMEOUT'));
              }, probeTimeoutMs);
              timeoutHandle.unref?.();
            }),
          ]);
        } catch (err) {
          triggerLockLost(
            err instanceof Error ? err.message : 'PG_LOCK_WATCHDOG_FAILED',
          );
        } finally {
          if (timeoutHandle) clearTimeout(timeoutHandle);
          probeInFlight = false;
        }
      })();
    }, watchdogMs);
    watchdogTimer.unref?.();

    return {
      backendPid,
      lockFilePath,
      signal: abortController.signal,
      isLost: () => lost,
      releaseAfterProcessExit: async (
        waitForProcessExitFn: () => Promise<void>,
      ): Promise<void> => {
        if (released) return;
        // الضمان الحاسم (R3): ممنوع تحرير flock أو قفل PG قبل انتهاء عملية FFmpeg وتأكيد ESRCH
        await waitForProcessExitFn();

        released = true;
        releasingNormally = true;
        if (watchdogTimer) {
          clearInterval(watchdogTimer);
          watchdogTimer = null;
        }

        await flockHolder.release().catch(() => undefined);

        if (!lost) {
          await client
            .query(
              `SELECT pg_advisory_unlock(hashtext('${GLOBAL_TRANSCODE_LOCK_KEY}'))`,
            )
            .catch(() => undefined);
        }
        await client.end().catch(() => undefined);
      },
    };
  }
}
