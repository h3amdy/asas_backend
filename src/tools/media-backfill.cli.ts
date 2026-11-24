// src/tools/media-backfill.cli.ts
// ═══════════════════════════════════════════════════════════════
// 📊 M2 §7.1 — أداة CLI لتشغيل وتدقيق Backfill المصنّف (Dry-Run افتراضياً)
// ═══════════════════════════════════════════════════════════════
import 'dotenv/config';
import { PrismaService } from '../prisma/prisma.service';
import { MediaBackfillService } from '../shared/media/media-backfill.service';
import { R2StorageProvider } from '../shared/media/r2-storage.provider';
import { VideoMediaConfig } from '../shared/media/video-media.config';

interface ParsedBackfillArgs {
  dryRun: boolean;
  verifyVideoSha256: boolean;
  batchSize?: number;
  limit?: number;
  help: boolean;
}

function parseIntFlag(arg: string, flag: string): number {
  const val = Number(arg.slice(flag.length));
  if (!Number.isFinite(val) || val < 1) {
    throw new Error(`Invalid numeric value for ${flag}: ${arg}`);
  }
  return Math.trunc(val);
}

function parseArgs(argv: string[]): ParsedBackfillArgs {
  const args = argv.slice(2);
  let dryRun = true;
  let verifyVideoSha256 = false;
  let batchSize: number | undefined;
  let limit: number | undefined;
  let help = false;

  for (const arg of args) {
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--execute') {
      dryRun = false;
    } else if (arg === '--verify-video-sha256') {
      verifyVideoSha256 = true;
    } else if (arg.startsWith('--batch-size=')) {
      batchSize = parseIntFlag(arg, '--batch-size=');
    } else if (arg.startsWith('--limit=')) {
      limit = parseIntFlag(arg, '--limit=');
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  return { dryRun, verifyVideoSha256, batchSize, limit, help };
}

function printHelp(): void {
  console.log(`
Media Classified Backfill CLI (M2 — §7.1)

Usage:
  npx ts-node src/tools/media-backfill.cli.ts [options]

Options:
  --dry-run                Classify and report only without writing to DB (default)
  --execute                Persist classified original_* and variants_status fields with rowVersion CAS
  --verify-video-sha256    Stream video source objects from R2 and verify SHA-256 before granting ORIGINAL_STORED
  --batch-size=100         Cursor batch size (1..200)
  --limit=N                Max assets to scan
  --help, -h               Show help
`);
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv);
  if (parsed.help) {
    printHelp();
    return;
  }

  const prisma = new PrismaService();
  await prisma.onModuleInit();
  const config = new VideoMediaConfig();
  const r2 = new R2StorageProvider(config);
  const service = new MediaBackfillService(prisma, r2);

  try {
    const report = await service.runBackfill({
      dryRun: parsed.dryRun,
      verifyVideoSha256: parsed.verifyVideoSha256,
      batchSize: parsed.batchSize,
      limit: parsed.limit,
    });
    console.log('=== Media Classified Backfill Report ===');
    console.log(JSON.stringify(report, null, 2));
  } finally {
    r2.onModuleDestroy();
    await prisma.onModuleDestroy();
  }
}

main().catch((err) => {
  console.error(
    'Backfill CLI failed:',
    err instanceof Error ? err.message : err,
  );
  process.exit(1);
});

