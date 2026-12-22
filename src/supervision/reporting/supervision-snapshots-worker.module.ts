// src/supervision/reporting/supervision-snapshots-worker.module.ts
import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { SupervisionSnapshotsService } from './supervision-snapshots.service';
import { SupervisionSnapshotsWorkerService } from './supervision-snapshots-worker.service';

/**
 * وحدة خفيفة لعامل تحديث اللقطات داخل asas-worker فقط
 * (لا تحمّل متحكمات HTTP ولا خدمة PDF).
 */
@Module({
  imports: [PrismaModule],
  providers: [SupervisionSnapshotsService, SupervisionSnapshotsWorkerService],
  exports: [SupervisionSnapshotsService, SupervisionSnapshotsWorkerService],
})
export class SupervisionSnapshotsWorkerModule {}
