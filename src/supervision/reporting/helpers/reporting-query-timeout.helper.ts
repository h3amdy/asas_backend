// src/supervision/reporting/helpers/reporting-query-timeout.helper.ts
import { ServiceUnavailableException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';

const DEFAULT_TIMEOUT_MS = 15_000;
const MIN_TIMEOUT_MS = 2_000;
const MAX_TIMEOUT_MS = 45_000;

const DEFAULT_MAX_CONCURRENT_QUERIES = 6;
const MIN_CONCURRENT_QUERIES = 1;
const MAX_CONCURRENT_QUERIES = 20;
const DEFAULT_PERMIT_MAX_WAIT_MS = 5_000;

export function getReportingStatementTimeoutMs(): number {
  const raw = process.env.SUPERVISION_REPORTING_STATEMENT_TIMEOUT_MS;
  if (!raw || !raw.trim()) return DEFAULT_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(parsed)));
}

export function getReportingMaxConcurrentQueries(): number {
  if (semaphoreOverrideMax !== null) return semaphoreOverrideMax;
  const raw = process.env.SUPERVISION_REPORT_MAX_CONCURRENT_QUERIES;
  if (!raw || !raw.trim()) return DEFAULT_MAX_CONCURRENT_QUERIES;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_MAX_CONCURRENT_QUERIES;
  return Math.min(
    MAX_CONCURRENT_QUERIES,
    Math.max(MIN_CONCURRENT_QUERIES, Math.round(parsed)),
  );
}

let semaphoreOverrideMax: number | null = null;
let activeQueryPermits = 0;
const permitWaitQueue: Array<() => void> = [];

/** إعادة ضبط مُحدّد التزامن (للاختبارات فقط) */
export function resetReportingQuerySemaphoreForTesting(
  maxConcurrent?: number,
): void {
  semaphoreOverrideMax =
    maxConcurrent === undefined
      ? null
      : Math.min(
          MAX_CONCURRENT_QUERIES,
          Math.max(MIN_CONCURRENT_QUERIES, Math.round(maxConcurrent)),
        );
  activeQueryPermits = 0;
  permitWaitQueue.length = 0;
}

export async function acquireReportingQueryPermit(
  maxWaitMs: number = DEFAULT_PERMIT_MAX_WAIT_MS,
): Promise<void> {
  const maxConcurrent = getReportingMaxConcurrentQueries();
  if (activeQueryPermits < maxConcurrent) {
    activeQueryPermits++;
    return;
  }

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const onGrant = () => {
      if (settled) {
        releaseReportingQueryPermit();
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const idx = permitWaitQueue.indexOf(onGrant);
      if (idx !== -1) permitWaitQueue.splice(idx, 1);
      reject(
        new ServiceUnavailableException({
          errorCode: 'REPORT_QUERY_BUSY',
          message:
            'خادم التقارير مشغول حالياً، يرجى المحاولة مرة أخرى بعد قليل.',
        }),
      );
    }, maxWaitMs);
    timer.unref?.();
    permitWaitQueue.push(onGrant);
  });
}

export function releaseReportingQueryPermit(): void {
  const next = permitWaitQueue.shift();
  if (next) {
    next();
    return;
  }
  if (activeQueryPermits > 0) {
    activeQueryPermits--;
  }
}

export function isPgStatementTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as {
    code?: unknown;
    meta?: { code?: unknown; message?: unknown };
    message?: unknown;
  };
  if (rec.code === '57014' || rec.meta?.code === '57014') {
    return true;
  }
  const msg = `${String(rec.message ?? '')} ${String(rec.meta?.message ?? '')}`.toLowerCase();
  return (
    msg.includes('statement timeout') ||
    msg.includes('canceling statement due to statement timeout') ||
    msg.includes('code: "57014"') ||
    msg.includes('code: 57014')
  );
}

/**
 * تنفيذ استعلام قراءة تقارير ثقيل داخل معاملة محلية مقيّدة بـ `statement_timeout`
 * عبر `set_config('statement_timeout', ..., true)` وبسقف تزامن يحمي مجمّع اتصالات Prisma.
 */
export async function runBoundedReadQuery<T>(
  prisma: PrismaService,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
  timeoutMs: number = getReportingStatementTimeoutMs(),
): Promise<T> {
  const safeMs = Math.min(
    MAX_TIMEOUT_MS,
    Math.max(MIN_TIMEOUT_MS, Math.round(timeoutMs)),
  );
  await acquireReportingQueryPermit();
  try {
    return await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw(
          Prisma.sql`SELECT set_config('statement_timeout', ${String(safeMs)}, true)`,
        );
        return fn(tx);
      },
      {
        timeout: safeMs + 2_000,
        maxWait: 5_000,
      },
    );
  } catch (err) {
    if (isPgStatementTimeoutError(err)) {
      throw new ServiceUnavailableException({
        errorCode: 'REPORT_QUERY_TIMEOUT',
        message:
          'استغرق تجهيز التقرير وقتاً أطول من المتوقع. يرجى تضييق الفلاتر أو المحاولة مرة أخرى.',
      });
    }
    throw err;
  } finally {
    releaseReportingQueryPermit();
  }
}
