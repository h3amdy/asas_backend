// src/shared/media/worker/resource-guard.service.ts
// ═══════════════════════════════════════════════════════════════
// 🛡️ M3-1 — حارس موارد القبول المسبق لـ Heavy Lane (ResourceGuardService)
// مرجع: docs/Media/M3-DIRECT-VIDEO-UPLOAD-DESIGN.md (v1.3 §9.2, Adjustments A & B, R5)
// ═══════════════════════════════════════════════════════════════
// - يطبّق Admission Control فقط قبل سحب مهمة TRANSCODE_VIDEO.
// - لا يحدّ Fast Lane (VERIFY_ORIGINAL / MOVE_SOURCE / DELETE_OBJECTS).
// - على Linux: يقرأ MemAvailable من /proc/meminfo (لا MemFree/freemem)
//   ويقيس استهلاك CPU الفعلي على نافذة قصيرة من /proc/stat + loadavg(1m) + statfs.
// ═══════════════════════════════════════════════════════════════

import { Injectable, Logger, Optional } from '@nestjs/common';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { VideoMediaConfig } from '../video-media.config';

export interface ResourceGuardThresholds {
  maxLoadAvg: number;
  maxCpuPct: number;
  minFreeRamMb: number;
  minFreeDiskBytes: bigint;
  cpuSampleWindowMs: number;
}

export interface ResourceSnapshot {
  load1m: number;
  cpuBusyPct: number;
  memAvailableMb: number;
  diskFreeBytes: bigint;
}

export interface ResourceAdmissionResult {
  admitted: boolean;
  reasons: string[];
  snapshot: ResourceSnapshot;
}

export interface SystemResourceReader {
  platform: NodeJS.Platform;
  getLoadAvg1m(): number;
  sampleCpuBusyPct(windowMs: number): Promise<number>;
  getAvailableRamMb(): Promise<number>;
  getFreeDiskBytes(targetDir: string): Promise<bigint>;
}

function readFloatEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = (env[name] ?? '').trim();
  if (!raw) return fallback;
  const val = Number(raw);
  return Number.isFinite(val) && val >= min && val <= max ? val : fallback;
}

function readBigIntFloorEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: bigint,
): bigint {
  const raw = (env[name] ?? '').trim();
  if (!/^\d+$/.test(raw)) return fallback;
  const val = BigInt(raw);
  return val > 0n ? val : fallback;
}

export function parseLinuxMemAvailableMb(
  procMeminfoContent: string,
): number | null {
  const match = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(procMeminfoContent);
  if (!match) return null;
  const kb = Number(match[1]);
  if (!Number.isFinite(kb) || kb < 0) return null;
  return Math.floor(kb / 1024);
}

export function parseLinuxProcStatCpuLine(procStatContent: string): {
  idle: number;
  total: number;
} | null {
  const line = procStatContent.split(/\r?\n/).find((l) => /^cpu\s+/.test(l));
  if (!line) return null;
  const parts = line
    .trim()
    .split(/\s+/)
    .slice(1)
    .map((v) => Number(v));
  if (parts.length < 4 || parts.some((n) => !Number.isFinite(n) || n < 0)) {
    return null;
  }
  const idle = (parts[3] ?? 0) + (parts[4] ?? 0); // idle + iowait
  const total = parts.reduce((acc, n) => acc + n, 0);
  if (total <= 0) return null;
  return { idle, total };
}

export function computeCpuBusyPctFromSamples(
  first: { idle: number; total: number },
  second: { idle: number; total: number },
): number {
  const totalDelta = second.total - first.total;
  const idleDelta = second.idle - first.idle;
  if (totalDelta <= 0) return 0;
  const busyPct = ((totalDelta - Math.max(0, idleDelta)) / totalDelta) * 100;
  return Math.max(0, Math.min(100, Math.round(busyPct * 10) / 10));
}

export function evaluateResourceAdmission(
  snapshot: ResourceSnapshot,
  thresholds: ResourceGuardThresholds,
  estimatedJobBytes = 0n,
): ResourceAdmissionResult {
  const reasons: string[] = [];

  if (snapshot.load1m > thresholds.maxLoadAvg) {
    reasons.push(
      `LOAD_AVG_HIGH (${snapshot.load1m.toFixed(2)} > ${thresholds.maxLoadAvg})`,
    );
  }
  if (snapshot.cpuBusyPct > thresholds.maxCpuPct) {
    reasons.push(
      `CPU_BUSY_HIGH (${snapshot.cpuBusyPct.toFixed(1)}% > ${thresholds.maxCpuPct}%)`,
    );
  }
  if (snapshot.memAvailableMb < thresholds.minFreeRamMb) {
    reasons.push(
      `RAM_LOW (${snapshot.memAvailableMb}MB < ${thresholds.minFreeRamMb}MB)`,
    );
  }
  const requiredDisk =
    estimatedJobBytes > thresholds.minFreeDiskBytes
      ? estimatedJobBytes
      : thresholds.minFreeDiskBytes;
  if (snapshot.diskFreeBytes < requiredDisk) {
    reasons.push(
      `DISK_LOW (${snapshot.diskFreeBytes.toString()}B < ${requiredDisk.toString()}B)`,
    );
  }

  return {
    admitted: reasons.length === 0,
    reasons,
    snapshot,
  };
}

class DefaultSystemResourceReader implements SystemResourceReader {
  readonly platform: NodeJS.Platform = process.platform;

  getLoadAvg1m(): number {
    return os.loadavg()[0] ?? 0;
  }

  async sampleCpuBusyPct(windowMs: number): Promise<number> {
    if (this.platform !== 'linux') {
      return 0;
    }
    try {
      const firstRaw = await fsp.readFile('/proc/stat', 'utf8');
      const first = parseLinuxProcStatCpuLine(firstRaw);
      if (!first) return 0;
      await new Promise((r) => setTimeout(r, Math.max(50, windowMs)));
      const secondRaw = await fsp.readFile('/proc/stat', 'utf8');
      const second = parseLinuxProcStatCpuLine(secondRaw);
      if (!second) return 0;
      return computeCpuBusyPctFromSamples(first, second);
    } catch {
      return 0;
    }
  }

  async getAvailableRamMb(): Promise<number> {
    if (this.platform === 'linux') {
      try {
        const raw = await fsp.readFile('/proc/meminfo', 'utf8');
        const memAvailable = parseLinuxMemAvailableMb(raw);
        if (memAvailable !== null) {
          return memAvailable;
        }
      } catch {
        // السقوط الآمن إلى os.freemem()
      }
    }
    return Math.floor(os.freemem() / (1024 * 1024));
  }

  async getFreeDiskBytes(targetDir: string): Promise<bigint> {
    await fsp.mkdir(targetDir, { recursive: true });
    const stat = await fsp.statfs(targetDir);
    return BigInt(stat.bavail) * BigInt(stat.bsize);
  }
}

@Injectable()
export class ResourceGuardService {
  private readonly logger = new Logger(ResourceGuardService.name);
  readonly stagingTmpDir: string;
  readonly thresholds: ResourceGuardThresholds;
  private readonly reader: SystemResourceReader;
  private lastDeferLogAt = 0;

  constructor(
    @Optional() private readonly config?: VideoMediaConfig,
    @Optional() reader?: SystemResourceReader,
  ) {
    const basePath = path.resolve(
      process.env.MEDIA_STORAGE_PATH || './storage',
    );
    this.stagingTmpDir = path.join(basePath, 'tmp');
    this.reader = reader ?? new DefaultSystemResourceReader();

    const defaultDiskFloor = BigInt(
      config?.workerMinFreeBytes ?? 5_368_709_120,
    );
    this.thresholds = {
      maxLoadAvg: readFloatEnv(
        process.env,
        'WORKER_MAX_LOAD_AVG',
        2.6,
        0.1,
        64,
      ),
      maxCpuPct: readFloatEnv(process.env, 'WORKER_MAX_CPU_PCT', 70, 5, 100),
      minFreeRamMb: readFloatEnv(
        process.env,
        'WORKER_MIN_FREE_RAM_MB',
        2048,
        64,
        1_048_576,
      ),
      minFreeDiskBytes: readBigIntFloorEnv(
        process.env,
        'MEDIA_WORKER_MIN_FREE_BYTES',
        defaultDiskFloor > 5_368_709_120n ? defaultDiskFloor : 5_368_709_120n,
      ),
      cpuSampleWindowMs: readFloatEnv(
        process.env,
        'WORKER_CPU_SAMPLE_MS',
        250,
        50,
        2_000,
      ),
    };
  }

  async canAdmitTranscode(
    estimatedJobBytes = 0n,
  ): Promise<ResourceAdmissionResult> {
    const [cpuBusyPct, memAvailableMb, diskFreeBytes] = await Promise.all([
      this.reader.sampleCpuBusyPct(this.thresholds.cpuSampleWindowMs),
      this.reader.getAvailableRamMb(),
      this.reader.getFreeDiskBytes(this.stagingTmpDir),
    ]);
    const load1m = this.reader.getLoadAvg1m();

    const result = evaluateResourceAdmission(
      { load1m, cpuBusyPct, memAvailableMb, diskFreeBytes },
      this.thresholds,
      estimatedJobBytes,
    );

    if (!result.admitted) {
      const now = Date.now();
      if (now - this.lastDeferLogAt >= 15_000) {
        this.lastDeferLogAt = now;
        this.logger.warn(
          JSON.stringify({
            event: 'RESOURCE_GUARD_DEFERRED',
            reasons: result.reasons,
            load1m: result.snapshot.load1m,
            cpuBusyPct: result.snapshot.cpuBusyPct,
            memAvailableMb: result.snapshot.memAvailableMb,
            diskFreeBytes: result.snapshot.diskFreeBytes.toString(),
          }),
        );
      }
    }

    return result;
  }
}
