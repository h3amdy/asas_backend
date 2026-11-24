// src/tools/media-upload-reconcile.cli.ts
// ═══════════════════════════════════════════════════════════════
// 🛠️ M2 — أداة المشغّل لمصالحة جلسات الرفع المباشر العالقة
// الاستخدام:
//   npx ts-node src/tools/media-upload-reconcile.cli.ts --session <uuid> --action probe|close-not-in-r2 --operator <id>
// ═══════════════════════════════════════════════════════════════
import 'dotenv/config';
import { PrismaService } from '../prisma/prisma.service';
import {
  DirectUploadService,
  ReconcileAction,
} from '../shared/media/direct-upload.service';
import { R2StorageProvider } from '../shared/media/r2-storage.provider';
import { StorageService } from '../shared/media/storage.service';
import { UploadValidationHelper } from '../shared/media/upload-validation.helper';
import { VideoMediaConfig } from '../shared/media/video-media.config';

interface ParsedArgs {
  sessionUuid: string;
  action: ReconcileAction;
  operatorId: string;
  help: boolean;
}

function getFlagValue(args: string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith(`${flag}=`)) {
      return a.slice(flag.length + 1).trim();
    }
    if (a === flag && i + 1 < args.length) {
      return args[i + 1].trim();
    }
  }
  return undefined;
}

function parseArgs(argv: string[]): ParsedArgs {
  const args = argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    return {
      sessionUuid: '',
      action: 'PROBE_AND_ADOPT',
      operatorId: '',
      help: true,
    };
  }

  const sessionUuid = getFlagValue(args, '--session') ?? '';
  const rawAction = (getFlagValue(args, '--action') ?? 'probe').toLowerCase();
  const operatorId =
    getFlagValue(args, '--operator') || process.env.USER || 'operator-cli';

  let action: ReconcileAction;
  if (rawAction === 'probe' || rawAction === 'probe_and_adopt') {
    action = 'PROBE_AND_ADOPT';
  } else if (rawAction === 'close-not-in-r2' || rawAction === 'close_not_in_r2') {
    action = 'CLOSE_NOT_IN_R2';
  } else {
    throw new Error(
      `Invalid --action "${rawAction}". Allowed: probe, close-not-in-r2`,
    );
  }

  if (!sessionUuid) {
    throw new Error('Missing required --session <uuid>');
  }

  return { sessionUuid, action, operatorId, help: false };
}

function printHelp(): void {
  console.log(`
Media Direct Upload Reconcile CLI (M2 — v1.8 E1)

Usage:
  npx ts-node src/tools/media-upload-reconcile.cli.ts --session <uuid> --action <probe|close-not-in-r2> [--operator <id>]

Actions:
  probe             Verify object in R2 (HeadObject + SHA-256) and adopt or quarantine mismatch
  close-not-in-r2   Close session as FAILED (CLOSED_NOT_IN_R2) ONLY after quiet period + unknown window + absent in R2
                    Never inserts DeleteObject into media_r2_orphan_cleanup or deletes local files.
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
  config.getR2Credentials();
  const r2 = new R2StorageProvider(config);
  const storage = new StorageService();
  const validation = new UploadValidationHelper(config);
  const directUpload = new DirectUploadService(
    prisma,
    config,
    r2,
    storage,
    validation,
  );

  try {
    const result = await directUpload.reconcileSession(parsed.sessionUuid, {
      action: parsed.action,
      operatorId: parsed.operatorId,
    });
    console.log(JSON.stringify(result, null, 2));
  } finally {
    r2.onModuleDestroy();
    await prisma.onModuleDestroy();
  }
}

main().catch((err) => {
  console.error(
    'Reconcile CLI failed:',
    err instanceof Error ? err.message : JSON.stringify(err),
  );
  process.exit(1);
});

