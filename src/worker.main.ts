// src/worker.main.ts
// ═══════════════════════════════════════════════════════════════
// 🎬 VIDEO P4-4 — نقطة الدخول المستقلة لعامل معالجة الفيديو الخلفي
// مرجع: docs/features/video/10-VIDEO-BACKEND-IMPLEMENTATION-PLAN.md (v1.2 §5.1)
//        p4-4-design-and-audit.md (v1.7)
// ═══════════════════════════════════════════════════════════════

import 'dotenv/config';
import { Logger, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import * as os from 'os';
import { PrismaModule } from './prisma/prisma.module';
import { SharedMediaModule } from './shared/media/shared-media.module';
import { VideoMediaConfig } from './shared/media/video-media.config';
import { MediaWorkerService } from './shared/media/worker/media-worker.service';
import { SupervisionSnapshotsWorkerModule } from './supervision/reporting/supervision-snapshots-worker.module';
import { SupervisionSnapshotsWorkerService } from './supervision/reporting/supervision-snapshots-worker.service';

@Module({
  imports: [
    PrismaModule,
    SharedMediaModule,
    SupervisionSnapshotsWorkerModule,
  ],
})
export class MediaWorkerAppModule {}

/**
 * M5 (v1.8 §3.5): يضبط أولوية عملية العامل على nice منخفض لحماية API و PostgreSQL و Sync
 * (خصوصاً لأن عملية PROCESS_IMAGE عبر sharp تعمل داخل نفس العملية، كما يرث ffmpeg الأولوية).
 * فشل الضبط في الحاويات المقيدة لا يُسقط العامل بل يُسجَّل كتحذير غير معطّل.
 */
export function applyWorkerLowPriority(
  niceLevel: number,
  logger?: Logger,
  setPriorityFn: (pid: number, priority: number) => void = os.setPriority,
): { applied: boolean; priority: number; error?: string } {
  const numeric = Number.isFinite(niceLevel) ? Math.trunc(niceLevel) : 15;
  const priority = Math.max(0, Math.min(19, numeric));

  try {
    setPriorityFn(0, priority);
    logger?.log(
      `⚙️ [WorkerPriority] تم ضبط أولوية عملية العامل على nice=${priority}.`,
    );
    return { applied: true, priority };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    logger?.warn(
      `⚠️ [WorkerPriority] تعذّر ضبط nice=${priority} لعملية العامل (يواصل العامل بأولوية النظام): ${message}`,
    );
    return { applied: false, priority, error: message };
  }
}

export async function bootstrapVideoWorker(): Promise<void> {
  const logger = new Logger('VideoWorkerMain');
  const app = await NestFactory.createApplicationContext(MediaWorkerAppModule);
  app.enableShutdownHooks();

  const config = app.get(VideoMediaConfig);
  applyWorkerLowPriority(config.ffmpegNice, logger);

  const workerService = app.get(MediaWorkerService);
  await workerService.start();

  const snapshotWorker = app.get(SupervisionSnapshotsWorkerService);
  snapshotWorker.start();

  logger.log('عامل الخلفية (الوسائط + لقطات الإشراف) يعمل وجاهز لسحب المهام.');
}

if (require.main === module) {
  bootstrapVideoWorker().catch((err: unknown) => {
    const logger = new Logger('VideoWorkerMain');
    logger.error(
      `فشل إقلاع عامل معالجة الفيديو (Fail-Closed): ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  });
}
