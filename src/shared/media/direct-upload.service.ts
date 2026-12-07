// src/shared/media/direct-upload.service.ts
// ═══════════════════════════════════════════════════════════════
// ☁️ M2 — خدمة الرفع المباشر إلى Cloudflare R2 (غير الفيديو)
// المرجع المجمّد: docs/Media/MEDIA-PROCESSING-ARCH-001.md (v1.8 §3.2, §4, §5.2, E1)
// الشروط الحاكمة (chat384.md):
//   1. Zero R2 I/O inside PostgreSQL transactions (COMPLETING + CAS + completing_token).
//   2. Explicit Client Opt-In (uploadModePreference === "DIRECT_R2") + أعلام الخادم.
//   3. التمييز بالانتماء الصريح: PRE_SEND_PHASES vs POST_SEND_PHASES (لا مقارنات نصية).
//   4. تجميد قائمة الأجزاء (verified_parts_json) + البروتوكول المحافظ E1 (Single In-Flight + Quiet Period 900s + Ceiling 3).
//   5. حظر Abort/Delete لأي جلسة تحمل complete_request_started_at IS NOT NULL دون قرار مصالحة.
//   6. عند CLOSED_NOT_IN_R2: حظر إدراج DeleteObject في media_r2_orphan_cleanup أو حذف الملفات المحلية.
//   7. HeadObject يثبت الوجود والحجم فقط (وليس SHA-256)، و ETag ليس بديلاً عن SHA-256.
// ═══════════════════════════════════════════════════════════════

import {
  BadRequestException,
  ConflictException,
  GoneException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  MediaKind,
  MediaUploadStatus,
  Prisma,
  ProcessingStatus,
} from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { CompleteUploadSessionDto } from '../../school/media/dto/complete-upload-session.dto';
import { InitUploadSessionDto } from '../../school/media/dto/init-upload-session.dto';
import {
  isOriginalMimePlayable,
  isSniffCompatibleWithKind,
  isUnsupportedImageMime,
  normalizeSniffForKind,
  sniffMediaType,
} from './media-magic-bytes';
export { isOriginalMimePlayable };
import { R2StorageProvider } from './r2-storage.provider';
import { StorageOperationError } from './storage-errors';
import { StorageService } from './storage.service';
import { cleanupOrphanedBlockItemsForDeletedAsset } from './orphan-block-item-cleanup.helper';
import { UploadValidationHelper } from './upload-validation.helper';
import { VideoMediaConfig } from './video-media.config';
import {
  buildLightMediaJobSpec,
  isLightMediaKind,
} from './worker/light-media.util';

export const VERIFY_ORIGINAL_JOB = 'VERIFY_ORIGINAL';
export const MIN_MULTIPART_PART_BYTES = 5 * 1024 * 1024; // 5 MiB

export type CompletionPhase =
  | 'PRE_VERIFY'
  | 'PARTS_VERIFIED'
  | 'COMPLETE_REQUESTED'
  | 'COMPLETE_CONFIRMED'
  | 'OBJECT_VERIFIED';

/** مجموعتا المراحل الصريحة (D3 — ممنوع الاعتماد على المقارنات النصية) */
export const PRE_SEND_PHASES: ReadonlySet<string> = new Set<CompletionPhase>([
  'PRE_VERIFY',
  'PARTS_VERIFIED',
]);

export const POST_SEND_PHASES: ReadonlySet<string> = new Set<CompletionPhase>([
  'COMPLETE_REQUESTED',
  'COMPLETE_CONFIRMED',
  'OBJECT_VERIFIED',
]);

export const TERMINAL_SESSION_STATUSES: ReadonlySet<MediaUploadStatus> =
  new Set<MediaUploadStatus>([
    MediaUploadStatus.COMPLETED,
    MediaUploadStatus.FAILED,
    MediaUploadStatus.CANCELED,
  ]);

/** جدول الانتقالات الصريحة المسموحة لمراحل completion_phase (بلا أي انتقال عكسي) */
export const ALLOWED_PHASE_TRANSITIONS: Readonly<
  Record<CompletionPhase | 'NULL', ReadonlySet<CompletionPhase>>
> = {
  NULL: new Set<CompletionPhase>(['PRE_VERIFY']),
  PRE_VERIFY: new Set<CompletionPhase>(['PARTS_VERIFIED', 'OBJECT_VERIFIED']),
  PARTS_VERIFIED: new Set<CompletionPhase>(['COMPLETE_REQUESTED']),
  COMPLETE_REQUESTED: new Set<CompletionPhase>(['COMPLETE_CONFIRMED']),
  COMPLETE_CONFIRMED: new Set<CompletionPhase>(['OBJECT_VERIFIED']),
  OBJECT_VERIFIED: new Set<CompletionPhase>([]),
};

export function assertAllowedPhaseTransition(
  current: CompletionPhase | null,
  next: CompletionPhase,
): void {
  const key = current ?? 'NULL';
  const allowed = ALLOWED_PHASE_TRANSITIONS[key];
  if (!allowed || !allowed.has(next)) {
    throw new ConflictException({
      error: 'INVALID_COMPLETION_PHASE_TRANSITION',
      current_phase: current,
      target_phase: next,
    });
  }
}

export interface FrozenVerifiedPart {
  part_number: number;
  etag: string;
  size_bytes: number;
}

export function normalizeEtag(etag: string | null | undefined): string {
  return (etag ?? '').trim().replace(/^"+|"+$/g, '');
}

export interface DirectInitContext {
  ownerType: 'SCHOOL' | 'PLATFORM';
  schoolId: number | null;
  schoolUuid: string | null;
  uploaderUserId: number | null;
  platformUserId: number | null;
}

export type ReconcileAction = 'PROBE_AND_ADOPT' | 'CLOSE_NOT_IN_R2';

export interface ReconcileSessionOptions {
  operatorId: string;
  action: ReconcileAction;
  now?: Date;
}

export interface DirectSessionActor {
  sessionId: number;
  ownerType: 'SCHOOL' | 'PLATFORM';
  schoolId: number | null;
  schoolUuid?: string | null;
}

@Injectable()
export class DirectUploadService {
  private readonly logger = new Logger(DirectUploadService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: VideoMediaConfig,
    private readonly r2: R2StorageProvider,
    private readonly storage: StorageService,
    private readonly validation: UploadValidationHelper,
  ) {}

  /** هل الطلب مؤهل ومفعّل لـ DIRECT_R2 وفق قاعدة Explicit Client Opt-In وبوابة الطابور؟ */
  shouldUseDirectR2(
    dto: InitUploadSessionDto,
    ctx: Pick<DirectInitContext, 'ownerType' | 'schoolUuid'>,
  ): boolean {
    if (dto.uploadModePreference !== 'DIRECT_R2') {
      return false;
    }
    // M3-AB-1 (P0-2 & D5): إذا تعطل طابور المعالجة لـ IMAGE/AUDIO، يرتد الطلب حتمياً لـ VPS_CHUNKED المحصَّن
    if (
      (dto.kind === MediaKind.IMAGE || dto.kind === MediaKind.AUDIO) &&
      !this.config.isQueuedProcessingEnabled(dto.kind)
    ) {
      return false;
    }
    return this.config.isDirectUploadAllowed({
      kind: dto.kind,
      ownerType: ctx.ownerType,
      schoolUuid: ctx.schoolUuid,
    });
  }

  /** ① إنشاء جلسة رفع مباشر (SINGLE_PUT أو MULTIPART) + تثبيت r2_temp_key مسبقاً */
  async initDirectSession(dto: InitUploadSessionDto, ctx: DirectInitContext) {
    if (dto.kind === MediaKind.VIDEO) {
      this.config.assertUploadEnabled();
    }
    if (
      !this.config.isDirectUploadAllowed({
        kind: dto.kind,
        ownerType: ctx.ownerType,
        schoolUuid: ctx.schoolUuid,
      })
    ) {
      throw new BadRequestException({
        error: 'DIRECT_R2_NOT_ENABLED_FOR_CONTEXT',
        kind: dto.kind,
        owner_type: ctx.ownerType,
      });
    }

    this.validation.validateFileSize(dto.totalSizeBytes, dto.kind);
    this.validation.validateContentType(
      dto.contentType,
      dto.kind,
      ctx.ownerType,
    );

    // منع التكرار بـ clientRequestUuid
    if (dto.clientRequestUuid) {
      const existing = await this.findByClientRequestUuid(
        ctx,
        dto.clientRequestUuid,
      );
      if (existing) {
        return this.formatInitResponseForExistingSession(existing);
      }
    }

    const d = this.config.directUpload;
    const isMultipart = dto.totalSizeBytes >= d.multipartThresholdBytes;
    const sha256Hex = dto.originalSha256?.trim().toLowerCase() ?? null;

    if (!isMultipart && !sha256Hex) {
      throw new BadRequestException({
        error: 'SHA256_REQUIRED_FOR_SINGLE_PUT',
        message: 'originalSha256 إلزامي في الرفع المباشر SINGLE_PUT (< 8 MiB)',
      });
    }

    const transport = isMultipart
      ? 'DIRECT_R2_MULTIPART'
      : 'DIRECT_R2_SINGLE_PUT';
    const partSizeBytes = isMultipart
      ? Math.max(MIN_MULTIPART_PART_BYTES, d.partSizeBytes)
      : dto.totalSizeBytes;
    const totalParts = isMultipart
      ? Math.ceil(dto.totalSizeBytes / partSizeBytes)
      : 1;

    const ext = this.validation.getExtFromContentType(dto.contentType);
    const assetUuid = randomUUID();
    const sessionUuid = randomUUID();
    const scopePrefix =
      ctx.ownerType === 'PLATFORM' ? 'platform' : (ctx.schoolUuid ?? 'school');
    const r2TempKey = `${scopePrefix}/${assetUuid}/original.${ext}`;
    const expiresAt = new Date(Date.now() + d.sessionTtlSec * 1000);

    let asset: { id: number; uuid: string };
    let session: { id: number; uuid: string };
    try {
      const created = await this.prisma.$transaction(async (tx) => {
        const createdAsset = await tx.mediaAsset.create({
          data: {
            uuid: assetUuid,
            schoolId: ctx.schoolId,
            ownerType: ctx.ownerType,
            kind: dto.kind,
            contentType: dto.contentType,
            sizeBytes: BigInt(dto.totalSizeBytes),
            storageProvider: 'R2',
            processingStatus: ProcessingStatus.PENDING,
            originalStatus: 'UPLOADING',
            isOriginalPlayable: false,
            variantsStatus: 'NOT_REQUIRED',
          },
          select: { id: true, uuid: true },
        });
        const createdSession = await tx.mediaUploadSession.create({
          data: {
            uuid: sessionUuid,
            mediaAssetId: createdAsset.id,
            schoolId: ctx.schoolId,
            ownerType: ctx.ownerType,
            uploaderUserId: ctx.uploaderUserId,
            platformUserId: ctx.platformUserId,
            kind: dto.kind,
            contentType: dto.contentType,
            totalSizeBytes: BigInt(dto.totalSizeBytes),
            chunkSizeBytes: partSizeBytes,
            status: MediaUploadStatus.INITIATED,
            uploadTransport: transport,
            r2TempKey,
            expectedSha256: sha256Hex,
            clientRequestUuid: dto.clientRequestUuid ?? null,
            expiresAt,
          },
          select: { id: true, uuid: true },
        });
        return { asset: createdAsset, session: createdSession };
      });
      asset = created.asset;
      session = created.session;
    } catch (err) {
      // سباق idempotency على الفهرس الفريد الجزئي
      if (
        dto.clientRequestUuid &&
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        const existing = await this.findByClientRequestUuid(
          ctx,
          dto.clientRequestUuid,
        );
        if (existing) {
          return this.formatInitResponseForExistingSession(existing);
        }
      }
      throw err;
    }

    if (!isMultipart) {
      const sha256Base64 = Buffer.from(sha256Hex!, 'hex').toString('base64');
      const presigned = await this.r2.getPresignedPutUrl(r2TempKey, {
        contentType: dto.contentType,
        sha256Base64,
        expiresInSec: d.partUrlTtlSec,
      });
      return {
        upload_session_uuid: session.uuid,
        media_asset_uuid: asset.uuid,
        transport,
        upload_url: presigned.url,
        method: 'PUT',
        required_headers: presigned.requiredHeaders,
        url_expires_at: presigned.expiresAt.toISOString(),
        expires_at: expiresAt.toISOString(),
      };
    }

    // MULTIPART: إنشاء UploadId في R2 خارج أي معاملة ثم حفظه في صف الجلسة
    let uploadId: string;
    try {
      const mp = await this.r2.createMultipartUpload(
        r2TempKey,
        dto.contentType,
      );
      uploadId = mp.uploadId;
    } catch (err) {
      await this.prisma.mediaUploadSession.update({
        where: { id: session.id },
        data: {
          status: MediaUploadStatus.FAILED,
          lastError: `CREATE_MULTIPART_FAILED: ${err instanceof Error ? err.message : String(err)}`,
        },
      });
      throw new ServiceUnavailableException({
        error: 'STORAGE_PROVIDER_UNAVAILABLE',
        message: 'تعذر تهيئة جلسة الرفع المتعدد على R2',
      });
    }

    await this.prisma.mediaUploadSession.update({
      where: { id: session.id },
      data: { r2UploadId: uploadId },
    });

    const initialBatchCount = Math.min(totalParts, 20);
    const parts = await this.signPartBatch(
      r2TempKey,
      uploadId,
      Array.from({ length: initialBatchCount }, (_, i) => i + 1),
      d.partUrlTtlSec,
    );

    return {
      upload_session_uuid: session.uuid,
      media_asset_uuid: asset.uuid,
      transport,
      part_size_bytes: partSizeBytes,
      total_parts: totalParts,
      parts,
      expires_at: expiresAt.toISOString(),
    };
  }

  /** ② طلب/تجديد روابط UploadPart قصيرة الصلاحية (<= 15 دقيقة) */
  async requestUploadParts(sessionId: number, partNumbers: number[]) {
    const session = await this.prisma.mediaUploadSession.findUnique({
      where: { id: sessionId },
    });
    if (!session) {
      throw new NotFoundException('SESSION_NOT_FOUND');
    }
    if (session.uploadTransport !== 'DIRECT_R2_MULTIPART') {
      throw new BadRequestException({
        error: 'INVALID_UPLOAD_TRANSPORT',
        transport: session.uploadTransport,
      });
    }
    if (
      session.status !== MediaUploadStatus.INITIATED &&
      session.status !== MediaUploadStatus.UPLOADING
    ) {
      throw new ConflictException({
        error: 'SESSION_NOT_ACCEPTING_PARTS',
        status: session.status,
      });
    }
    if (session.expiresAt < new Date()) {
      throw new GoneException('SESSION_EXPIRED');
    }
    if (!session.r2TempKey || !session.r2UploadId || !session.totalSizeBytes) {
      throw new ConflictException('SESSION_MISSING_R2_METADATA');
    }

    const totalParts = Math.ceil(
      Number(session.totalSizeBytes) / session.chunkSizeBytes,
    );
    const uniqueSorted = Array.from(new Set(partNumbers)).sort((a, b) => a - b);
    for (const num of uniqueSorted) {
      if (!Number.isInteger(num) || num < 1 || num > totalParts) {
        throw new BadRequestException({
          error: 'INVALID_PART_NUMBER',
          part_number: num,
          total_parts: totalParts,
        });
      }
    }

    const parts = await this.signPartBatch(
      session.r2TempKey,
      session.r2UploadId,
      uniqueSorted,
      this.config.directUpload.partUrlTtlSec,
    );

    return {
      upload_session_uuid: session.uuid,
      total_parts: totalParts,
      parts,
      expires_at: session.expiresAt.toISOString(),
    };
  }

  /** ③ فحص حالة الجلسة (GET /sessions/:uuid) — لا استدعاء لـ ListParts في COMPLETED/RECONCILIATION_REQUIRED/COMPLETING */
  async probeDirectSession(sessionId: number) {
    const session = await this.prisma.mediaUploadSession.findUnique({
      where: { id: sessionId },
      include: { mediaAsset: true },
    });
    if (!session) {
      throw new NotFoundException('SESSION_NOT_FOUND');
    }

    if (session.status === MediaUploadStatus.COMPLETED) {
      return {
        upload_session_uuid: session.uuid,
        media_asset_uuid: session.mediaAsset.uuid,
        transport: session.uploadTransport,
        status: session.status,
        original_status: session.mediaAsset.originalStatus,
        original_playable: session.mediaAsset.isOriginalPlayable,
        variants_status: session.mediaAsset.variantsStatus,
        processing_status: session.mediaAsset.processingStatus,
        expires_at: session.expiresAt.toISOString(),
      };
    }

    if (session.status === MediaUploadStatus.COMPLETING) {
      return {
        upload_session_uuid: session.uuid,
        media_asset_uuid: session.mediaAsset.uuid,
        transport: session.uploadTransport,
        status: session.status,
        completion_phase: session.completionPhase,
        retry_after_sec: 15,
        allow_reupload_same_session: false,
        allow_new_session: false,
        expires_at: session.expiresAt.toISOString(),
      };
    }

    if (session.status === MediaUploadStatus.RECONCILIATION_REQUIRED) {
      return {
        upload_session_uuid: session.uuid,
        media_asset_uuid: session.mediaAsset.uuid,
        transport: session.uploadTransport,
        status: session.status,
        completion_phase: session.completionPhase,
        code: 'COMPLETE_OUTCOME_LOST',
        recovery_attempt_count: session.recoveryAttemptCount,
        allow_reupload_same_session: false,
        allow_new_session: true,
        expires_at: session.expiresAt.toISOString(),
      };
    }

    if (
      session.status === MediaUploadStatus.FAILED ||
      session.status === MediaUploadStatus.CANCELED
    ) {
      return {
        upload_session_uuid: session.uuid,
        media_asset_uuid: session.mediaAsset.uuid,
        transport: session.uploadTransport,
        status: session.status,
        last_error: session.lastError,
        reconciliation_decision: session.reconciliationDecision,
        expires_at: session.expiresAt.toISOString(),
      };
    }

    // INITIATED / UPLOADING
    let uploadedParts: Array<{
      part_number: number;
      etag: string;
      size_bytes: number;
    }> = [];
    if (
      session.uploadTransport === 'DIRECT_R2_MULTIPART' &&
      session.r2TempKey &&
      session.r2UploadId
    ) {
      const listed = await this.r2.listAllParts(
        session.r2TempKey,
        session.r2UploadId,
      );
      if (listed.kind === 'FOUND') {
        uploadedParts = listed.parts.map((p) => ({
          part_number: p.partNumber,
          etag: p.etag,
          size_bytes: p.sizeBytes,
        }));
      }
    }

    return {
      upload_session_uuid: session.uuid,
      media_asset_uuid: session.mediaAsset.uuid,
      transport: session.uploadTransport,
      status: session.status,
      part_size_bytes: session.chunkSizeBytes,
      total_size_bytes: session.totalSizeBytes
        ? Number(session.totalSizeBytes)
        : null,
      uploaded_parts: uploadedParts,
      expires_at: session.expiresAt.toISOString(),
    };
  }

  /** ④ إتمام جلسة الرفع المباشر (Zero R2 I/O Inside PG TX + CAS + E1) */
  async completeDirectSession(
    sessionId: number,
    dto?: CompleteUploadSessionDto,
    options?: {
      /** خطاف اختباري لمحاكاة الانقطاع/الفشل بين الخطوات الحتمية */
      onPhaseCommitted?: (phase: CompletionPhase) => Promise<void> | void;
      now?: Date;
    },
  ) {
    const d = this.config.directUpload;
    const now = options?.now ?? new Date();

    type LockDecision =
      | { kind: 'ALREADY_COMPLETED'; payload: Record<string, unknown> }
      | {
          kind: 'PROCEED_VERIFY_AND_COMPLETE';
          token: bigint;
          phase: CompletionPhase;
          expectedSha256: string;
          leaseUntil: Date;
          sessionSnapshot: LockedDirectSession;
        }
      | {
          kind: 'PROCEED_RECOVERY';
          token: bigint;
          leaseUntil: Date;
          sessionSnapshot: LockedDirectSession;
        };

    // 1. معاملة DB قصيرة #1 (FOR UPDATE فقط لنقل الحالة وتثبيت PRE_VERIFY قبل أي I/O)
    const decision = await this.prisma.$transaction<LockDecision>(
      async (tx) => {
        const rows = await tx.$queryRaw<Array<RawSessionLockRow>>`
          SELECT s.*, a.uuid AS asset_uuid, a.original_status, a.is_original_playable,
                 a.variants_status, a.processing_status AS asset_processing_status
          FROM media_upload_sessions s
          JOIN media_assets a ON a.id = s.media_asset_id
          WHERE s.id = ${sessionId}
          FOR UPDATE OF s
        `;
        const row = rows[0];
        if (!row) {
          throw new NotFoundException('SESSION_NOT_FOUND');
        }

        if (row.status === MediaUploadStatus.COMPLETED) {
          return {
            kind: 'ALREADY_COMPLETED',
            payload: {
              asset_uuid: row.asset_uuid,
              media_asset_uuid: row.asset_uuid,
              original_status: row.original_status,
              original_playable: row.is_original_playable,
              variants_status: row.variants_status,
              processing_status: row.asset_processing_status,
              status_url: this.buildStatusUrl(row.owner_type, row.asset_uuid),
              already_completed: true,
            },
          };
        }

        if (row.status === MediaUploadStatus.RECONCILIATION_REQUIRED) {
          throw new ConflictException({
            upload_session_uuid: row.uuid,
            media_asset_uuid: row.asset_uuid,
            status: 'RECONCILIATION_REQUIRED',
            completion_phase: row.completion_phase,
            code: 'COMPLETE_OUTCOME_LOST',
            allow_reupload_same_session: false,
            allow_new_session: true,
          });
        }

        if (row.status === MediaUploadStatus.CANCELED) {
          throw new ConflictException('SESSION_CANCELED');
        }
        if (row.status === MediaUploadStatus.FAILED) {
          throw new ConflictException({
            error: 'SESSION_FAILED',
            last_error: row.last_error,
          });
        }

        if (row.status === MediaUploadStatus.COMPLETING) {
          const leaseUntil = row.completing_lease_until
            ? new Date(row.completing_lease_until)
            : null;
          if (leaseUntil && leaseUntil > now) {
            throw new ConflictException({
              error: 'SESSION_COMPLETING',
              completion_phase: row.completion_phase,
              retry_after_sec: 15,
            });
          }

          // انتهى Lease: استحواذ مسيّج على الاسترداد
          const nextLease = new Date(now.getTime() + d.completeLeaseSec * 1000);
          const updated = await tx.$queryRaw<
            Array<{ completing_token: bigint }>
          >`
            UPDATE media_upload_sessions
            SET completing_token = completing_token + 1,
                completing_lease_until = ${nextLease},
                recovery_attempt_count = recovery_attempt_count + 1,
                last_recovery_probe_at = ${now},
                updated_at = ${now}
            WHERE id = ${sessionId}
              AND status = 'COMPLETING'
            RETURNING completing_token
          `;
          return {
            kind: 'PROCEED_RECOVERY',
            token: updated[0].completing_token,
            leaseUntil: nextLease,
            sessionSnapshot: this.mapLockedRow(row),
          };
        }

        // INITIATED / UPLOADING
        if (new Date(row.expires_at) < now) {
          throw new GoneException('SESSION_EXPIRED');
        }

        const effectiveSha256 = (
          dto?.original_sha256 ??
          row.expected_sha256 ??
          ''
        )
          .trim()
          .toLowerCase();
        if (!/^[a-f0-9]{64}$/.test(effectiveSha256)) {
          throw new BadRequestException({
            error: 'SHA256_REQUIRED',
            message: 'يلزم إرسال original_sha256 (64-char hex) لإتمام التحقق',
          });
        }

        assertAllowedPhaseTransition(null, 'PRE_VERIFY');
        const nextLease = new Date(now.getTime() + d.completeLeaseSec * 1000);
        const updated = await tx.$queryRaw<Array<{ completing_token: bigint }>>`
          UPDATE media_upload_sessions
          SET status = 'COMPLETING',
              completing_started_at = ${now},
              completing_token = completing_token + 1,
              completing_lease_until = ${nextLease},
              completion_phase = 'PRE_VERIFY',
              expected_sha256 = ${effectiveSha256},
              updated_at = ${now}
          WHERE id = ${sessionId}
            AND status IN ('INITIATED', 'UPLOADING')
          RETURNING completing_token
        `;
        if (!updated[0]) {
          throw new ConflictException('CONCURRENT_SESSION_STATE_CHANGED');
        }

        return {
          kind: 'PROCEED_VERIFY_AND_COMPLETE',
          token: updated[0].completing_token,
          phase: 'PRE_VERIFY',
          expectedSha256: effectiveSha256,
          leaseUntil: nextLease,
          sessionSnapshot: this.mapLockedRow(row),
        };
      },
      { timeout: 15_000, maxWait: 10_000 },
    );

    if (decision.kind === 'ALREADY_COMPLETED') {
      return decision.payload;
    }

    if (decision.kind === 'PROCEED_RECOVERY') {
      return this.runRecoveryWithLease(
        decision.sessionSnapshot,
        decision.token,
        decision.leaseUntil,
        now,
      );
    }

    // 2. خارج معاملة DB تماماً: تنفيذ خطوات R2
    const currentToken = decision.token;
    const currentLease = decision.leaseUntil;
    const snap = decision.sessionSnapshot;
    const expectedSha256 = decision.expectedSha256;

    if (snap.uploadTransport === 'DIRECT_R2_MULTIPART') {
      if (!snap.r2TempKey || !snap.r2UploadId || !snap.totalSizeBytes) {
        await this.markFailedPreSend(
          snap.id,
          currentToken,
          snap.assetId,
          'SESSION_MISSING_R2_METADATA',
        );
        throw new ConflictException('SESSION_MISSING_R2_METADATA');
      }

      // (أ) التحقق من ListParts من 6 نقاط
      let listedParts: Array<{
        partNumber: number;
        etag: string;
        sizeBytes: number;
      }>;
      try {
        const listed = await this.r2.listAllParts(
          snap.r2TempKey,
          snap.r2UploadId,
        );
        if (listed.kind === 'NO_SUCH_UPLOAD') {
          await this.revertPreSendToUploading(
            snap.id,
            currentToken,
            'LIST_PARTS_NO_SUCH_UPLOAD_PRE_SEND',
          );
          throw new BadRequestException({
            error: 'INCOMPLETE_UPLOAD',
            message: 'جلسة الأجزاء غير موجودة على R2 قبل الإكمال',
          });
        }
        listedParts = listed.parts;
      } catch (err) {
        if (err instanceof BadRequestException) throw err;
        // خطأ R2 عابر ضمن PRE_SEND_PHASES ← إرجاع إلى UPLOADING بأمان
        await this.revertPreSendToUploading(
          snap.id,
          currentToken,
          `LIST_PARTS_TRANSIENT: ${err instanceof Error ? err.message : String(err)}`,
        );
        throw new ServiceUnavailableException({
          error: 'STORAGE_PROVIDER_UNAVAILABLE',
          retryable: true,
        });
      }

      const validationErr = this.validateSixListPartsRules({
        listedParts,
        clientParts: dto?.parts,
        partSizeBytes: snap.chunkSizeBytes,
        totalSizeBytes: snap.totalSizeBytes,
      });
      if (validationErr) {
        await this.revertPreSendToUploading(
          snap.id,
          currentToken,
          validationErr.error,
        );
        throw new BadRequestException(validationErr);
      }

      const frozenParts: FrozenVerifiedPart[] = [...listedParts]
        .sort((a, b) => a.partNumber - b.partNumber)
        .map((p) => ({
          part_number: p.partNumber,
          etag: p.etag,
          size_bytes: p.sizeBytes,
        }));

      // (ب) تثبيت PARTS_VERIFIED + تجميد verified_parts_json بـ CAS
      await this.commitPhaseTransitionCas({
        sessionId: snap.id,
        token: currentToken,
        fromPhase: 'PRE_VERIFY',
        toPhase: 'PARTS_VERIFIED',
        verifiedPartsJson: frozenParts,
      });
      await options?.onPhaseCommitted?.('PARTS_VERIFIED');

      // ضمان مهلة القفل قبل الإرسال: leaseUntil > NOW() + r2RequestTimeoutSec
      await this.ensureLeaseHeadroom(snap.id, currentToken, currentLease);

      // (ج) تثبيت COMPLETE_REQUESTED + complete_request_started_at + complete_attempt_count قبل إرسال CompleteMultipartUpload
      const attemptNow = new Date();
      await this.commitPhaseTransitionCas({
        sessionId: snap.id,
        token: currentToken,
        fromPhase: 'PARTS_VERIFIED',
        toPhase: 'COMPLETE_REQUESTED',
        completeRequestStartedAt: attemptNow,
        lastCompleteAttemptAt: attemptNow,
        incrementCompleteAttemptCount: true,
      });
      await options?.onPhaseCommitted?.('COMPLETE_REQUESTED');

      // (د) إرسال CompleteMultipartUpload الفعلي إلى R2
      try {
        await this.r2.completeMultipartUpload(
          snap.r2TempKey,
          snap.r2UploadId,
          frozenParts.map((p) => ({
            partNumber: p.part_number,
            etag: p.etag,
          })),
          { timeoutMs: d.r2RequestTimeoutSec * 1000 },
        );
      } catch (err) {
        return this.handlePostSendCompleteError(
          snap,
          currentToken,
          expectedSha256,
          err,
          attemptNow,
        );
      }

      // (هـ) نجاح مؤكد من R2 ← COMPLETE_CONFIRMED
      await this.commitPhaseTransitionCas({
        sessionId: snap.id,
        token: currentToken,
        fromPhase: 'COMPLETE_REQUESTED',
        toPhase: 'COMPLETE_CONFIRMED',
      });
      await options?.onPhaseCommitted?.('COMPLETE_CONFIRMED');

      return this.verifyAndAdoptCompletedObject({
        snap,
        token: currentToken,
        currentPhase: 'COMPLETE_CONFIRMED',
        expectedSha256,
        now: attemptNow,
      });
    }

    // مسار SINGLE_PUT (< 8 MiB): ما زلنا في PRE_VERIFY (PRE_SEND_PHASES)
    return this.verifyAndAdoptCompletedObject({
      snap,
      token: currentToken,
      currentPhase: 'PRE_VERIFY',
      expectedSha256,
      now,
    });
  }

  /** استرداد الجلسة العالقة في COMPLETING (الصفوف 1..7 من Crash Recovery Matrix + E1) */
  async runRecoveryWithLease(
    snap: LockedDirectSession,
    token: bigint,
    leaseUntil: Date,
    now: Date = new Date(),
  ): Promise<Record<string, unknown>> {
    const phase = snap.completionPhase;
    const d = this.config.directUpload;

    if (!snap.r2TempKey || !snap.totalSizeBytes || !snap.expectedSha256) {
      await this.markFailedPreSend(
        snap.id,
        token,
        snap.assetId,
        'RECOVERY_MISSING_METADATA',
      );
      throw new ConflictException('SESSION_FAILED');
    }

    // الصف 6: قد يكون التحقق اكتمل مسبقاً (COMPLETE_CONFIRMED) أو يحتاج التحقق واعتماد TX #2
    if (phase === 'OBJECT_VERIFIED') {
      return this.probeDirectSession(snap.id);
    }

    const head = await this.r2.headObjectDetailed(snap.r2TempKey);

    if (head.kind === 'FOUND') {
      // الصف 4: الكائن موجود بحجم خاطئ ← حجر HOLD_FOR_REVIEW بلا حذف تلقائي!
      if (head.info.sizeBytes !== snap.totalSizeBytes) {
        await this.quarantineSizeMismatch({
          snap,
          token,
          actualSize: head.info.sizeBytes,
          now,
        });
        throw new ConflictException({
          error: 'SIZE_MISMATCH_QUARANTINED',
          status: 'FAILED',
          hold_for_review: true,
          expected_size_bytes: snap.totalSizeBytes,
          actual_size_bytes: head.info.sizeBytes,
        });
      }

      // الصف 5 & 6: الكائن موجود بالحجم الصحيح ← نقل لـ COMPLETE_CONFIRMED (إن كان COMPLETE_REQUESTED) ثم التحقق والاعتماد
      let activePhase = phase as CompletionPhase;
      if (activePhase === 'COMPLETE_REQUESTED') {
        await this.commitPhaseTransitionCas({
          sessionId: snap.id,
          token,
          fromPhase: 'COMPLETE_REQUESTED',
          toPhase: 'COMPLETE_CONFIRMED',
        });
        activePhase = 'COMPLETE_CONFIRMED';
      }

      return this.verifyAndAdoptCompletedObject({
        snap,
        token,
        currentPhase: activePhase,
        expectedSha256: snap.expectedSha256,
        now,
      });
    }

    if (head.kind === 'ERROR' || head.kind === 'FORBIDDEN') {
      await this.updateRecoveryProbeResult(
        snap.id,
        token,
        `HEAD_${head.kind}_${head.kind === 'ERROR' ? head.code : '403'}`,
        now,
      );
      return this.buildPendingOutcomeResponse(snap);
    }

    // هنا head.kind === 'NOT_FOUND' (HeadObject = 404)
    // التمييز الصريح بانتماء المجموعة: PRE_SEND_PHASES vs COMPLETE_REQUESTED
    if (!phase || PRE_SEND_PHASES.has(phase)) {
      // الصف 1: لم يُرسل طلب الإكمال بعد (PRE_SEND_PHASES)
      if (snap.uploadTransport === 'DIRECT_R2_MULTIPART' && snap.r2UploadId) {
        const listed = await this.r2.listAllParts(
          snap.r2TempKey,
          snap.r2UploadId,
        );
        if (listed.kind === 'FOUND' && new Date(snap.expiresAt) > now) {
          await this.revertPreSendToUploading(
            snap.id,
            token,
            'RECOVERED_PRE_SEND_TO_UPLOADING',
          );
          return {
            upload_session_uuid: snap.uuid,
            media_asset_uuid: snap.assetUuid,
            status: 'UPLOADING',
            reverted_from_pre_send: true,
          };
        }
      }

      // انتهت الجلسة في PRE_SEND_PHASES ولم تتجاوز الإرسال ← إلغاء وتنظيف
      if (new Date(snap.expiresAt) <= now) {
        await this.cancelAndCleanupPreSend(snap, token, now);
        throw new GoneException('SESSION_EXPIRED');
      }

      await this.revertPreSendToUploading(
        snap.id,
        token,
        'RECOVERED_PRE_SEND_SINGLE_PUT_TO_UPLOADING',
      );
      return {
        upload_session_uuid: snap.uuid,
        media_asset_uuid: snap.assetUuid,
        status: 'UPLOADING',
      };
    }

    // من هنا: داخل POST_SEND_PHASES — ممنوع منعاً باتاً الرجوع إلى UPLOADING أو الحذف التلقائي!
    if (
      snap.uploadTransport === 'DIRECT_R2_MULTIPART' &&
      snap.r2UploadId &&
      phase === 'COMPLETE_REQUESTED'
    ) {
      const listed = await this.r2.listAllParts(
        snap.r2TempKey,
        snap.r2UploadId,
      );

      // الصف 2 (D2 + E1): HeadObject = 404 وَ ListParts = FOUND
      if (listed.kind === 'FOUND') {
        const frozen = this.parseVerifiedParts(snap.verifiedPartsJson);
        if (!frozen || !this.doListedPartsMatchFrozen(listed.parts, frozen)) {
          // تغيرت الأجزاء أو غابت القائمة المجمّدة (مثلاً رفع متأخر غيّر ETag) ← RECONCILIATION_REQUIRED بلا حذف!
          await this.moveToReconciliationRequired(
            snap.id,
            token,
            'PARTS_MISMATCH_WITH_FROZEN_MANIFEST',
            now,
          );
          throw new ConflictException(
            this.buildReconciliationConflictPayload(snap),
          );
        }

        if (snap.completeAttemptCount >= d.completeMaxAttempts) {
          await this.moveToReconciliationRequired(
            snap.id,
            token,
            'MAX_COMPLETE_ATTEMPTS_EXCEEDED',
            now,
          );
          throw new ConflictException(
            this.buildReconciliationConflictPayload(snap),
          );
        }

        const lastAttempt = snap.lastCompleteAttemptAt
          ? new Date(snap.lastCompleteAttemptAt)
          : snap.completeRequestStartedAt
            ? new Date(snap.completeRequestStartedAt)
            : null;
        const quietElapsedSec = lastAttempt
          ? (now.getTime() - lastAttempt.getTime()) / 1000
          : Infinity;

        if (quietElapsedSec < d.completeQuietPeriodSec) {
          await this.updateRecoveryProbeResult(
            snap.id,
            token,
            `QUIET_PERIOD_WAIT_${Math.ceil(quietElapsedSec)}s`,
            now,
          );
          return this.buildPendingOutcomeResponse(snap);
        }

        // استيفاء جميع شروط E1 البند 2: قفل كافٍ + هدوء >= quietPeriod + فحص حديث + تحديث CAS قبل الإرسال
        await this.ensureLeaseHeadroom(snap.id, token, leaseUntil);
        const attemptAt = new Date();
        const casInc = await this.prisma.$executeRaw`
          UPDATE media_upload_sessions
          SET complete_attempt_count = complete_attempt_count + 1,
              last_complete_attempt_at = ${attemptAt},
              last_recovery_probe_at = ${attemptAt},
              last_recovery_result = 'REISSUING_COMPLETE_FROM_FROZEN',
              updated_at = ${attemptAt}
          WHERE id = ${snap.id}
            AND status = 'COMPLETING'
            AND completion_phase = 'COMPLETE_REQUESTED'
            AND completing_token = ${token}
        `;
        if (casInc !== 1) {
          throw new ConflictException('CONCURRENT_SESSION_STATE_CHANGED');
        }

        try {
          await this.r2.completeMultipartUpload(
            snap.r2TempKey,
            snap.r2UploadId,
            frozen.map((p) => ({
              partNumber: p.part_number,
              etag: p.etag,
            })),
            { timeoutMs: d.r2RequestTimeoutSec * 1000 },
          );
        } catch (err) {
          return this.handlePostSendCompleteError(
            snap,
            token,
            snap.expectedSha256,
            err,
            attemptAt,
          );
        }

        await this.commitPhaseTransitionCas({
          sessionId: snap.id,
          token,
          fromPhase: 'COMPLETE_REQUESTED',
          toPhase: 'COMPLETE_CONFIRMED',
        });

        return this.verifyAndAdoptCompletedObject({
          snap,
          token,
          currentPhase: 'COMPLETE_CONFIRMED',
          expectedSha256: snap.expectedSha256,
          now: attemptAt,
        });
      }
    }

    // الصف 3 (C1 + D1 + D4): HeadObject = 404 وَ ListParts = NoSuchUpload ضمن COMPLETE_REQUESTED
    const startedAt = snap.completeRequestStartedAt
      ? new Date(snap.completeRequestStartedAt)
      : now;
    const elapsedSec = (now.getTime() - startedAt.getTime()) / 1000;

    if (elapsedSec >= d.completeUnknownWindowSec) {
      await this.moveToReconciliationRequired(
        snap.id,
        token,
        'COMPLETE_UNKNOWN_WINDOW_EXHAUSTED',
        now,
      );
      this.logger.warn(
        JSON.stringify({
          event: 'MEDIA_UPLOAD_RECONCILIATION_REQUIRED',
          sessionUuid: snap.uuid,
          assetUuid: snap.assetUuid,
          elapsedSec: Math.floor(elapsedSec),
        }),
      );
      throw new ConflictException(
        this.buildReconciliationConflictPayload(snap),
      );
    }

    await this.updateRecoveryProbeResult(
      snap.id,
      token,
      'UNKNOWN_OUTCOME_HEAD_404_NO_SUCH_UPLOAD',
      now,
    );
    return this.buildPendingOutcomeResponse(snap);
  }

  /**
   * ⑤ مسار المصالحة اليدوية للمشغّل (D1 + E1 البند 4 + شرط chat384.md الإلزامي)
   * - PROBE_AND_ADOPT: يفحص HeadObject + الحجم + SHA-256 ويعتمد الأصل أو يحجر تضارب الحجم.
   * - CLOSE_NOT_IN_R2:
   *     * يُرفض قبل انقضاء quietPeriodSec وَ unknownWindowSec.
   *     * يُرفض إذا أظهر R2 أن ListParts = FOUND أو HeadObject = FOUND.
   *     * شرط chat384.md الإلزامي: لا يُدرج أي DeleteObject في media_r2_orphan_cleanup ولا يُنفذ Abort/Delete.
   */
  async reconcileSession(
    sessionUuid: string,
    opts: ReconcileSessionOptions,
  ): Promise<{
    sessionUuid: string;
    decision: string;
    sessionStatus: string;
    originalStatus: string;
  }> {
    const now = opts.now ?? new Date();
    const d = this.config.directUpload;

    const session = await this.prisma.mediaUploadSession.findUnique({
      where: { uuid: sessionUuid },
      include: { mediaAsset: true },
    });
    if (!session) {
      throw new NotFoundException('SESSION_NOT_FOUND');
    }
    if (
      session.status === MediaUploadStatus.COMPLETING &&
      session.completingLeaseUntil &&
      new Date(session.completingLeaseUntil) > now
    ) {
      throw new ConflictException({
        error: 'RECONCILE_FORBIDDEN_ACTIVE_LEASE',
        completing_lease_until: new Date(
          session.completingLeaseUntil,
        ).toISOString(),
      });
    }
    if (
      session.status !== MediaUploadStatus.RECONCILIATION_REQUIRED &&
      !(
        session.status === MediaUploadStatus.COMPLETING &&
        session.completionPhase &&
        POST_SEND_PHASES.has(session.completionPhase)
      )
    ) {
      throw new ConflictException({
        error: 'SESSION_NOT_ELIGIBLE_FOR_RECONCILE',
        status: session.status,
      });
    }
    if (
      !session.r2TempKey ||
      !session.totalSizeBytes ||
      !session.expectedSha256
    ) {
      throw new ConflictException('SESSION_MISSING_R2_METADATA');
    }

    const head = await this.r2.headObjectDetailed(session.r2TempKey);

    if (opts.action === 'PROBE_AND_ADOPT') {
      if (head.kind === 'NOT_FOUND') {
        await this.prisma.mediaUploadSession.update({
          where: { id: session.id },
          data: {
            recoveryAttemptCount: { increment: 1 },
            lastRecoveryProbeAt: now,
            lastRecoveryResult: 'RECONCILE_PROBE_HEAD_404',
          },
        });
        return {
          sessionUuid: session.uuid,
          decision: 'STILL_NOT_FOUND_IN_R2',
          sessionStatus: session.status,
          originalStatus: session.mediaAsset.originalStatus,
        };
      }
      if (head.kind !== 'FOUND') {
        throw new ServiceUnavailableException({
          error: 'STORAGE_PROVIDER_UNAVAILABLE',
          headKind: head.kind,
        });
      }

      const expectedSize = Number(session.totalSizeBytes);
      if (head.info.sizeBytes !== expectedSize) {
        await this.prisma.$transaction(async (tx) => {
          await tx.mediaUploadSession.update({
            where: { id: session.id },
            data: {
              status: MediaUploadStatus.FAILED,
              reconciliationDecision: 'SIZE_MISMATCH_QUARANTINED',
              reconciledBy: opts.operatorId,
              reconciledAt: now,
              lastError: `RECONCILE_SIZE_MISMATCH: expected=${expectedSize}, actual=${head.info.sizeBytes}`,
            },
          });
          await tx.mediaAsset.update({
            where: { id: session.mediaAssetId },
            data: {
              originalStatus: 'ORIGINAL_FAILED',
              isOriginalPlayable: false,
              processingStatus: ProcessingStatus.ERROR,
            },
          });
          await tx.mediaR2OrphanCleanup.create({
            data: {
              storageKey: session.r2TempKey!,
              r2UploadId: session.r2UploadId,
              sessionId: session.id,
              assetId: session.mediaAssetId,
              reason: 'SIZE_MISMATCH_QUARANTINED',
              status: 'HOLD_FOR_REVIEW',
            },
          });
        });
        return {
          sessionUuid: session.uuid,
          decision: 'SIZE_MISMATCH_QUARANTINED',
          sessionStatus: 'FAILED',
          originalStatus: 'ORIGINAL_FAILED',
        };
      }

      // بث SHA-256 وفحص Magic Bytes قبل الاعتماد
      const headBytes = await this.r2.readObjectHeadBytes(
        session.r2TempKey,
        4096,
      );
      const sniff = sniffMediaType(headBytes);
      if (sniff && isUnsupportedImageMime(sniff.contentType)) {
        throw new UnprocessableEntityException({
          error: 'UNSUPPORTED_IMAGE_FORMAT',
          detected: sniff.contentType,
          message:
            'صيغة HEIC/HEIF غير مدعومة حالياً؛ يرجى تحويل الصورة إلى JPEG أو PNG أو WebP',
        });
      }
      if (!isSniffCompatibleWithKind(sniff, session.kind)) {
        throw new UnprocessableEntityException({
          error: 'UNSUPPORTED_MEDIA_CONTENT',
          detected: sniff?.contentType ?? null,
        });
      }
      const normalized = normalizeSniffForKind(sniff!, session.kind);
      const streamRes = await this.r2.streamComputeSha256(session.r2TempKey);
      if (
        streamRes.bytes !== expectedSize ||
        streamRes.sha256Hex !== session.expectedSha256.toLowerCase()
      ) {
        await this.prisma.$transaction(async (tx) => {
          await tx.mediaUploadSession.update({
            where: { id: session.id },
            data: {
              status: MediaUploadStatus.FAILED,
              reconciliationDecision: 'SHA256_MISMATCH_HOLD_FOR_REVIEW',
              reconciledBy: opts.operatorId,
              reconciledAt: now,
              lastError: 'RECONCILE_SHA256_MISMATCH',
            },
          });
          await tx.mediaAsset.update({
            where: { id: session.mediaAssetId },
            data: {
              originalStatus: 'ORIGINAL_FAILED',
              isOriginalPlayable: false,
              variantsJson: null,
              processingStatus: ProcessingStatus.ERROR,
            },
          });
          await tx.mediaR2OrphanCleanup.create({
            data: {
              storageKey: session.r2TempKey!,
              r2UploadId: session.r2UploadId,
              sessionId: session.id,
              assetId: session.mediaAssetId,
              reason: 'RECONCILE_SHA256_MISMATCH',
              status: 'HOLD_FOR_REVIEW',
            },
          });
        });
        return {
          sessionUuid: session.uuid,
          decision: 'SHA256_MISMATCH_HOLD_FOR_REVIEW',
          sessionStatus: 'FAILED',
          originalStatus: 'ORIGINAL_FAILED',
        };
      }

      const isVideoReconcile = session.kind === MediaKind.VIDEO;
      const isLightReconcile = isLightMediaKind(session.kind);
      const playable = isOriginalMimePlayable(
        normalized.contentType,
        session.kind,
      );
      const isDirectlyPlayableVideoMp4 =
        isVideoReconcile && normalized.contentType === 'video/mp4';
      const effectivePlayable = isVideoReconcile
        ? isDirectlyPlayableVideoMp4
        : playable;
      const bgEnabled =
        typeof this.config?.isBackgroundProcessingEnabled === 'function'
          ? this.config.isBackgroundProcessingEnabled(session.kind)
          : true;
      const enqueueVideoReconcile =
        isVideoReconcile && (bgEnabled || !isDirectlyPlayableVideoMp4);
      const enqueueLightReconcile =
        isLightReconcile && (bgEnabled || !playable);
      const variantsJsonPayload =
        !isVideoReconcile && !enqueueLightReconcile && playable
          ? JSON.stringify({
              original: {
                status: 'VERIFIED',
                storage_key: session.r2TempKey,
                size_bytes: expectedSize,
                sha256: streamRes.sha256Hex,
                etag: head.info.etag,
                content_type: normalized.contentType,
              },
            })
          : null;

      await this.prisma.$transaction(async (tx) => {
        await tx.mediaUploadSession.update({
          where: { id: session.id },
          data: {
            status: MediaUploadStatus.COMPLETED,
            completionPhase: 'OBJECT_VERIFIED',
            completedAt: now,
            reconciliationDecision: 'ADOPTED_AFTER_RECONCILE',
            reconciledBy: opts.operatorId,
            reconciledAt: now,
            lastRecoveryProbeAt: now,
            lastRecoveryResult: 'ADOPTED_AFTER_RECONCILE',
            ...(enqueueLightReconcile
              ? { processingStatus: ProcessingStatus.PROCESSING }
              : isLightReconcile && playable
                ? { processingStatus: ProcessingStatus.DONE }
                : isVideoReconcile && !enqueueVideoReconcile
                  ? { processingStatus: ProcessingStatus.DONE }
                  : {}),
          },
        });
        const updatedAsset = await tx.mediaAsset.update({
          where: { id: session.mediaAssetId },
          data: {
            storageProvider: 'R2',
            storageKey: session.r2TempKey!,
            originalStorageKey: session.r2TempKey!,
            originalSha256: streamRes.sha256Hex,
            originalSizeBytes: BigInt(expectedSize),
            originalContentType: normalized.contentType,
            originalStatus: 'ORIGINAL_STORED',
            isOriginalPlayable: effectivePlayable,
            variantsStatus: isVideoReconcile
              ? enqueueVideoReconcile
                ? 'PENDING'
                : 'NOT_REQUIRED'
              : isLightReconcile
                ? enqueueLightReconcile
                  ? 'QUEUED'
                  : 'NOT_REQUIRED'
                : 'NOT_REQUIRED',
            processingStatus: isVideoReconcile
              ? enqueueVideoReconcile
                ? ProcessingStatus.PENDING
                : ProcessingStatus.DONE
              : isLightReconcile
                ? enqueueLightReconcile
                  ? ProcessingStatus.PROCESSING
                  : ProcessingStatus.DONE
                : playable
                  ? ProcessingStatus.DONE
                  : ProcessingStatus.PROCESSING,
            sha256: streamRes.sha256Hex,
            etag: head.info.etag,
            ...(enqueueLightReconcile
              ? { variantsJson: null }
              : variantsJsonPayload
                ? { variantsJson: variantsJsonPayload }
                : {}),
            rowVersion: { increment: 1 },
          },
          select: { processingProfileVersion: true },
        });
        if (enqueueVideoReconcile) {
          await tx.mediaProcessingJob.upsert({
            where: {
              idempotencyKey: `TRANSCODE_VIDEO:${session.mediaAsset.uuid}`,
            },
            create: {
              mediaAssetId: session.mediaAssetId,
              jobType: 'TRANSCODE_VIDEO',
              status: 'PENDING',
              priority: 40,
              workerType: 'HEAVY_VIDEO',
              idempotencyKey: `TRANSCODE_VIDEO:${session.mediaAsset.uuid}`,
              payloadJson: JSON.stringify({
                assetUuid: session.mediaAsset.uuid,
                sourceOrigin: 'R2_ORIGINAL',
                originalStorageKey: session.r2TempKey!,
                contentType: normalized.contentType,
              }),
            },
            update: {},
          });
        } else if (enqueueLightReconcile) {
          const ownerPrefix =
            session.r2TempKey!.split('/')[0] ||
            (session.ownerType === 'PLATFORM' ? 'platform' : 'unknown-school');
          const spec = buildLightMediaJobSpec({
            kind: session.kind,
            assetId: session.mediaAssetId,
            assetUuid: session.mediaAsset.uuid,
            ownerPrefix,
            sourceProvider: 'R2',
            originalStorageKey: session.r2TempKey!,
            originalContentType: normalized.contentType,
            originalSha256: streamRes.sha256Hex,
            originalSizeBytes: expectedSize,
            profileVersion: updatedAsset?.processingProfileVersion ?? 1,
          });
          await tx.mediaProcessingJob.upsert({
            where: { idempotencyKey: spec.idempotencyKey },
            create: {
              mediaAssetId: session.mediaAssetId,
              jobType: spec.jobType,
              status: 'PENDING',
              priority: spec.priority,
              workerType: spec.workerType,
              profileVersion: spec.profileVersion,
              idempotencyKey: spec.idempotencyKey,
              payloadJson: spec.payloadJson,
            },
            update: {},
          });
        }
      });

      return {
        sessionUuid: session.uuid,
        decision: 'ADOPTED_AFTER_RECONCILE',
        sessionStatus: 'COMPLETED',
        originalStatus: 'ORIGINAL_STORED',
      };
    }

    // opts.action === 'CLOSE_NOT_IN_R2' — فرض شروط E1 البند (4) + حظر أي Delete/Abort (chat384.md)
    const lastAttempt = session.lastCompleteAttemptAt
      ? new Date(session.lastCompleteAttemptAt)
      : session.completeRequestStartedAt
        ? new Date(session.completeRequestStartedAt)
        : null;
    const quietElapsedSec = lastAttempt
      ? (now.getTime() - lastAttempt.getTime()) / 1000
      : 0;
    if (quietElapsedSec < d.completeQuietPeriodSec) {
      throw new ConflictException({
        error: 'CLOSED_NOT_IN_R2_QUIET_PERIOD_NOT_ELAPSED',
        quiet_elapsed_sec: Math.floor(quietElapsedSec),
        required_quiet_sec: d.completeQuietPeriodSec,
      });
    }

    const startedAt = session.completeRequestStartedAt
      ? new Date(session.completeRequestStartedAt)
      : null;
    const windowElapsedSec = startedAt
      ? (now.getTime() - startedAt.getTime()) / 1000
      : 0;
    if (windowElapsedSec < d.completeUnknownWindowSec) {
      throw new ConflictException({
        error: 'CLOSED_NOT_IN_R2_UNKNOWN_WINDOW_NOT_ELAPSED',
        window_elapsed_sec: Math.floor(windowElapsedSec),
        required_window_sec: d.completeUnknownWindowSec,
      });
    }

    if (head.kind === 'FOUND') {
      throw new ConflictException({
        error: 'CLOSED_NOT_IN_R2_FORBIDDEN_OBJECT_FOUND',
        message: 'الكائن موجود في R2 — استخدم PROBE_AND_ADOPT بدلاً من الإغلاق',
      });
    }
    if (head.kind !== 'NOT_FOUND') {
      throw new ServiceUnavailableException({
        error: 'STORAGE_PROVIDER_UNAVAILABLE',
      });
    }

    if (
      session.uploadTransport === 'DIRECT_R2_MULTIPART' &&
      session.r2UploadId
    ) {
      const listed = await this.r2.listAllParts(
        session.r2TempKey,
        session.r2UploadId,
      );
      if (listed.kind === 'FOUND') {
        throw new ConflictException({
          error: 'CLOSED_NOT_IN_R2_FORBIDDEN_LIST_PARTS_FOUND',
          parts_count: listed.parts.length,
          message:
            'لا يجوز إغلاق الجلسة مع بقاء ListParts = FOUND (E1 البند 4)',
        });
      }
    }

    // إغلاق صف DB فقط — يُمنع إدراج DeleteObject في media_r2_orphan_cleanup أو استدعاء Abort/Delete (chat384.md)
    await this.prisma.$transaction(async (tx) => {
      await tx.mediaUploadSession.update({
        where: { id: session.id },
        data: {
          status: MediaUploadStatus.FAILED,
          reconciliationDecision: 'CLOSED_NOT_IN_R2',
          reconciledBy: opts.operatorId,
          reconciledAt: now,
          lastRecoveryProbeAt: now,
          lastRecoveryResult: 'CLOSED_NOT_IN_R2',
          lastError: 'CLOSED_NOT_IN_R2',
        },
      });
      await tx.mediaAsset.update({
        where: { id: session.mediaAssetId },
        data: {
          originalStatus: 'ORIGINAL_FAILED',
          isOriginalPlayable: false,
          processingStatus: ProcessingStatus.ERROR,
        },
      });
    });

    return {
      sessionUuid: session.uuid,
      decision: 'CLOSED_NOT_IN_R2',
      sessionStatus: 'FAILED',
      originalStatus: 'ORIGINAL_FAILED',
    };
  }

  /** ⑥ إلغاء الجلسة (مرفوض متى ثبت complete_request_started_at IS NOT NULL أو في POST_SEND/COMPLETING/RECONCILIATION_REQUIRED) */
  async cancelDirectSession(sessionId: number) {
    const preRead = await this.prisma.mediaUploadSession.findUnique({
      where: { id: sessionId },
      select: {
        id: true,
        uuid: true,
        mediaAssetId: true,
        status: true,
        r2TempKey: true,
        r2UploadId: true,
        uploadTransport: true,
        completeRequestStartedAt: true,
        completionPhase: true,
      },
    });
    if (!preRead) {
      throw new NotFoundException('SESSION_NOT_FOUND');
    }
    if (preRead.status === MediaUploadStatus.CANCELED) {
      return { upload_session_uuid: preRead.uuid, status: 'CANCELED' };
    }
    if (
      preRead.completeRequestStartedAt !== null ||
      (preRead.completionPhase &&
        POST_SEND_PHASES.has(preRead.completionPhase)) ||
      preRead.status === MediaUploadStatus.COMPLETING ||
      preRead.status === MediaUploadStatus.RECONCILIATION_REQUIRED ||
      preRead.status === MediaUploadStatus.COMPLETED
    ) {
      throw new ConflictException({
        error: 'CANNOT_CANCEL_SESSION_IN_CURRENT_STATE',
        status: preRead.status,
        completion_phase: preRead.completionPhase,
      });
    }

    const now = new Date();
    const runInTx = async (tx: Prisma.TransactionClient) => {
      const updated = await tx.mediaUploadSession.updateMany({
        where: {
          id: preRead.id,
          status: {
            in: [MediaUploadStatus.INITIATED, MediaUploadStatus.UPLOADING],
          },
          completeRequestStartedAt: null,
        },
        data: {
          status: MediaUploadStatus.CANCELED,
          canceledAt: now,
        },
      });
      if (updated.count !== 1) {
        throw new ConflictException('CONCURRENT_SESSION_STATE_CHANGED');
      }

      if (
        preRead.mediaAssetId != null &&
        typeof tx.mediaAsset?.updateMany === 'function'
      ) {
        const deletedAsset = await tx.mediaAsset.updateMany({
          where: {
            id: preRead.mediaAssetId,
            isDeleted: false,
            originalStatus: 'UPLOADING',
            processingStatus: ProcessingStatus.PENDING,
          },
          data: { isDeleted: true, deletedAt: now },
        });
        if (deletedAsset.count > 0) {
          await cleanupOrphanedBlockItemsForDeletedAsset(
            tx,
            preRead.mediaAssetId,
            now,
          );
        }
      }
    };

    if (typeof this.prisma.$transaction === 'function') {
      await this.prisma.$transaction(runInTx, {
        timeout: 15_000,
        maxWait: 10_000,
      });
    } else {
      await runInTx(this.prisma as unknown as Prisma.TransactionClient);
    }

    // بعد التزام CANCELED فقط وضمن PRE_SEND_PHASES: تنظيف R2 أو الإدراج في media_r2_orphan_cleanup
    if (preRead.r2TempKey) {
      await this.cleanupPreSendR2ObjectsBestEffort({
        key: preRead.r2TempKey,
        uploadId: preRead.r2UploadId,
        sessionId: preRead.id,
        reason: 'SESSION_CANCELED_PRE_SEND',
      });
    }

    return { upload_session_uuid: preRead.uuid, status: 'CANCELED' };
  }

  /** استرداد دوري للجلسات العالقة في COMPLETING بعد انتهاء completing_lease_until */
  async recoverStaleCompletingSessions(
    now: Date = new Date(),
  ): Promise<number> {
    const d = this.config.directUpload;
    const stale = await this.prisma.mediaUploadSession.findMany({
      where: {
        status: MediaUploadStatus.COMPLETING,
        completingLeaseUntil: { lt: now },
      },
      orderBy: { id: 'asc' },
      take: 25,
      select: { id: true },
    });

    let processed = 0;
    for (const item of stale) {
      try {
        const claimed = await this.prisma.$transaction(async (tx) => {
          const nextLease = new Date(now.getTime() + d.completeLeaseSec * 1000);
          const rows = await tx.$queryRaw<Array<RawSessionLockRow>>`
            UPDATE media_upload_sessions s
            SET completing_token = completing_token + 1,
                completing_lease_until = ${nextLease},
                recovery_attempt_count = recovery_attempt_count + 1,
                last_recovery_probe_at = ${now},
                updated_at = ${now}
            WHERE s.id = ${item.id}
              AND s.status = 'COMPLETING'
              AND s.completing_lease_until < ${now}
            RETURNING s.*
          `;
          const row = rows[0];
          if (!row) return null;
          const asset = await tx.mediaAsset.findUniqueOrThrow({
            where: { id: row.media_asset_id },
            select: {
              uuid: true,
              originalStatus: true,
              isOriginalPlayable: true,
              variantsStatus: true,
              processingStatus: true,
            },
          });
          return {
            token: row.completing_token,
            leaseUntil: nextLease,
            snap: this.mapLockedRow({
              ...row,
              asset_uuid: asset.uuid,
              original_status: asset.originalStatus,
              is_original_playable: asset.isOriginalPlayable,
              variants_status: asset.variantsStatus,
              asset_processing_status: asset.processingStatus,
            }),
          };
        });
        if (!claimed) continue;
        await this.runRecoveryWithLease(
          claimed.snap,
          claimed.token,
          claimed.leaseUntil,
          now,
        ).catch((err) => {
          this.logger.warn(
            `Recovery step notice for session ${claimed.snap.uuid}: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
        processed++;
      } catch (err) {
        this.logger.warn(
          `recoverStaleCompletingSessions item #${item.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return processed;
  }

  // ── أدوات التحقق والاسترداد الداخلية ────────────────────────────

  /** فحص الشروط الستة الإلزامية على R2 ListParts (§3.2.3) */
  validateSixListPartsRules(params: {
    listedParts: Array<{ partNumber: number; etag: string; sizeBytes: number }>;
    clientParts?: Array<{ part_number: number; etag: string }>;
    partSizeBytes: number;
    totalSizeBytes: number;
  }): { error: string; message: string } | null {
    const { listedParts, clientParts, partSizeBytes, totalSizeBytes } = params;
    const expectedTotalParts = Math.ceil(totalSizeBytes / partSizeBytes);

    if (listedParts.length === 0) {
      return {
        error: 'INCOMPLETE_UPLOAD',
        message: 'لم تُرفع أي أجزاء على R2 بعد',
      };
    }

    const sorted = [...listedParts].sort((a, b) => a.partNumber - b.partNumber);
    // (أ) تسلسل بدون فجوات أو تكرار 1..N
    for (let i = 0; i < sorted.length; i++) {
      if (sorted[i].partNumber !== i + 1) {
        return {
          error: 'INVALID_PART_LIST',
          message: `فجوة أو تكرار في تسلسل الأجزاء عند الجزء ${i + 1}`,
        };
      }
    }

    // (ج) عدد الأجزاء الفعلي N === total_parts المتوقع
    if (sorted.length !== expectedTotalParts) {
      return {
        error:
          sorted.length < expectedTotalParts
            ? 'INCOMPLETE_UPLOAD'
            : 'PART_COUNT_MISMATCH',
        message: `عدد الأجزاء الفعلي ${sorted.length} لا يطابق المتوقع ${expectedTotalParts}`,
      };
    }

    // (ب) تطابق ETag لكل جزء مع مدخلات العميل إن أُرسلت
    if (clientParts && clientParts.length > 0) {
      if (clientParts.length !== sorted.length) {
        return {
          error: 'PART_COUNT_MISMATCH',
          message: 'عدد الأجزاء المرسلة من العميل لا يطابق أجزاء R2',
        };
      }
      const clientMap = new Map<number, string>();
      for (const cp of clientParts) {
        if (clientMap.has(cp.part_number)) {
          return {
            error: 'INVALID_PART_LIST',
            message: `تكرار رقم الجزء ${cp.part_number} في قائمة العميل`,
          };
        }
        clientMap.set(cp.part_number, normalizeEtag(cp.etag));
      }
      for (const sp of sorted) {
        const cEtag = clientMap.get(sp.partNumber);
        if (!cEtag || cEtag !== normalizeEtag(sp.etag)) {
          return {
            error: 'PART_ETAG_MISMATCH',
            message: `تعارض ETag عند الجزء ${sp.partNumber}`,
          };
        }
      }
    }

    // (د) + (هـ) أحجام الأجزاء والحد الأدنى 5 MiB لكل جزء عدا الأخير
    let totalSum = 0;
    for (let i = 0; i < sorted.length; i++) {
      const part = sorted[i];
      totalSum += part.sizeBytes;
      const isLast = i === sorted.length - 1;
      if (!isLast) {
        if (part.sizeBytes < MIN_MULTIPART_PART_BYTES) {
          return {
            error: 'PART_SIZE_BELOW_MINIMUM',
            message: `حجم الجزء ${part.partNumber} (${part.sizeBytes}B) أقل من الحد الأدنى 5 MiB`,
          };
        }
        if (part.sizeBytes !== partSizeBytes) {
          return {
            error: 'INVALID_PART_LIST',
            message: `حجم الجزء ${part.partNumber} (${part.sizeBytes}B) لا يطابق ${partSizeBytes}B`,
          };
        }
      }
    }

    // (و) مجموع أحجام الأجزاء === session.totalSizeBytes
    if (totalSum !== totalSizeBytes) {
      return {
        error: 'INCOMPLETE_UPLOAD',
        message: `مجموع أحجام الأجزاء (${totalSum}B) لا يطابق الحجم المتوقع (${totalSizeBytes}B)`,
      };
    }

    return null;
  }

  private async verifyAndAdoptCompletedObject(params: {
    snap: LockedDirectSession;
    token: bigint;
    currentPhase: CompletionPhase;
    expectedSha256: string;
    now: Date;
  }): Promise<Record<string, unknown>> {
    const { snap, token, currentPhase, expectedSha256, now } = params;
    const key = snap.r2TempKey!;
    const expectedSize = snap.totalSizeBytes!;
    const inPostSend = POST_SEND_PHASES.has(currentPhase);

    const head = await this.r2.headObjectDetailed(key);
    if (head.kind === 'NOT_FOUND') {
      if (inPostSend) {
        return this.buildPendingOutcomeResponse(snap);
      }
      await this.markFailedPreSend(
        snap.id,
        token,
        snap.assetId,
        'OBJECT_NOT_FOUND_IN_R2',
      );
      throw new NotFoundException({ error: 'OBJECT_NOT_FOUND_IN_R2' });
    }
    if (head.kind === 'ERROR' || head.kind === 'FORBIDDEN') {
      if (inPostSend) {
        return this.buildPendingOutcomeResponse(snap);
      }
      await this.revertPreSendToUploading(snap.id, token, 'HEAD_TRANSIENT');
      throw new ServiceUnavailableException({
        error: 'STORAGE_PROVIDER_UNAVAILABLE',
      });
    }

    // تضارب الحجم ← حجر HOLD_FOR_REVIEW (بلا حذف تلقائي أبداً!)
    if (head.info.sizeBytes !== expectedSize) {
      await this.quarantineSizeMismatch({
        snap,
        token,
        actualSize: head.info.sizeBytes,
        now,
      });
      throw new ConflictException({
        error: 'SIZE_MISMATCH_QUARANTINED',
        status: 'FAILED',
        hold_for_review: true,
        expected_size_bytes: expectedSize,
        actual_size_bytes: head.info.sizeBytes,
      });
    }

    // قراءة أول 4 KiB لفحص Magic Bytes
    const headBytes = await this.r2.readObjectHeadBytes(key, 4096);
    const sniff = sniffMediaType(headBytes);
    // بوابة HEIC #2 (DIRECT_R2 /complete): رفض فوري إذا زُوّر Content-Type لملف HEIC/HEIF
    if (sniff && isUnsupportedImageMime(sniff.contentType)) {
      await this.failIntegrityAndCleanup({
        snap,
        token,
        reason: 'UNSUPPORTED_IMAGE_FORMAT_HEIC',
        errorCode: 'UNSUPPORTED_IMAGE_FORMAT',
        now,
      });
      throw new UnprocessableEntityException({
        error: 'UNSUPPORTED_IMAGE_FORMAT',
        detected: sniff.contentType,
        message:
          'صيغة HEIC/HEIF غير مدعومة حالياً؛ يرجى تحويل الصورة إلى JPEG أو PNG أو WebP',
      });
    }
    if (!isSniffCompatibleWithKind(sniff, snap.kind)) {
      await this.failIntegrityAndCleanup({
        snap,
        token,
        reason: 'UNSUPPORTED_MEDIA_CONTENT',
        errorCode: 'UNSUPPORTED_MEDIA_CONTENT',
        now,
      });
      throw new UnprocessableEntityException({
        error: 'UNSUPPORTED_MEDIA_CONTENT',
        detected: sniff?.contentType ?? null,
      });
    }
    const normalized = normalizeSniffForKind(sniff!, snap.kind);
    const isVideo = snap.kind === MediaKind.VIDEO;
    const isDirectlyPlayableVideoMp4 =
      isVideo && normalized.contentType === 'video/mp4';
    const playable = isVideo
      ? isDirectlyPlayableVideoMp4
      : isOriginalMimePlayable(normalized.contentType, snap.kind);

    // بوابة البصمة المبكرة إن وجدت ترويسة ChecksumSHA256 من R2 (دون تنزيل الملف للـ VPS)
    if (
      snap.uploadTransport === 'DIRECT_R2_SINGLE_PUT' &&
      head.info.checksumSha256Base64
    ) {
      const expectedB64 = Buffer.from(expectedSha256, 'hex').toString('base64');
      if (head.info.checksumSha256Base64 !== expectedB64) {
        await this.failIntegrityAndCleanup({
          snap,
          token,
          reason: 'SHA256_MISMATCH',
          errorCode: 'SHA256_MISMATCH',
          now,
        });
        throw new ConflictException({ error: 'SHA256_MISMATCH' });
      }
    }

    const verifiedShaHex = expectedSha256;

    // معاملة DB قصيرة #2 مسيّجة بـ CAS + completing_token — إتاحة فورية من R2 دون انتظار VERIFY_ORIGINAL أو تنزيل الملف للـ VPS
    assertAllowedPhaseTransition(currentPhase, 'OBJECT_VERIFIED');
    const isLightMedia = isLightMediaKind(snap.kind);
    const bgEnabled =
      typeof this.config?.isBackgroundProcessingEnabled === 'function'
        ? this.config.isBackgroundProcessingEnabled(snap.kind)
        : true;
    const shouldEnqueueVideo =
      isVideo && (bgEnabled || !isDirectlyPlayableVideoMp4);
    const shouldEnqueueLightMedia = isLightMedia && (bgEnabled || !playable);
    const variantsJsonPayload =
      !shouldEnqueueVideo && !shouldEnqueueLightMedia && playable && !isVideo
        ? JSON.stringify({
            original: {
              status: 'VERIFIED',
              storage_key: key,
              size_bytes: expectedSize,
              sha256: verifiedShaHex,
              etag: head.info.etag,
              content_type: normalized.contentType,
            },
          })
        : null;

    const committedVariantsStatus = shouldEnqueueVideo
      ? 'PENDING'
      : shouldEnqueueLightMedia
        ? 'QUEUED'
        : 'NOT_REQUIRED';
    const committedProcessingStatus = shouldEnqueueVideo
      ? ProcessingStatus.PENDING
      : shouldEnqueueLightMedia
        ? ProcessingStatus.PROCESSING
        : playable
          ? ProcessingStatus.DONE
          : ProcessingStatus.PROCESSING;

    await this.prisma.$transaction(async (tx) => {
      const res = await tx.mediaUploadSession.updateMany({
        where: {
          id: snap.id,
          status: MediaUploadStatus.COMPLETING,
          completionPhase: currentPhase,
          completingToken: token,
        },
        data: {
          status: MediaUploadStatus.COMPLETED,
          completionPhase: 'OBJECT_VERIFIED',
          completedAt: now,
          ...(isVideo || isLightMedia
            ? { processingStatus: committedProcessingStatus }
            : {}),
        },
      });
      if (res.count !== 1) {
        throw new ConflictException('CONCURRENT_SESSION_STATE_CHANGED');
      }

      const updatedAsset = await tx.mediaAsset.update({
        where: { id: snap.assetId },
        data: {
          storageProvider: 'R2',
          storageKey: key,
          originalStorageKey: key,
          originalSha256: verifiedShaHex,
          originalSizeBytes: BigInt(expectedSize),
          originalContentType: normalized.contentType,
          originalStatus: 'ORIGINAL_STORED',
          isOriginalPlayable: playable,
          variantsStatus: committedVariantsStatus,
          processingStatus: committedProcessingStatus,
          sha256: verifiedShaHex,
          etag: head.info.etag,
          ...(shouldEnqueueLightMedia
            ? { variantsJson: null }
            : variantsJsonPayload
              ? { variantsJson: variantsJsonPayload }
              : {}),
          rowVersion: { increment: 1 },
        },
        select: { processingProfileVersion: true },
      });

      if (shouldEnqueueVideo) {
        await tx.mediaProcessingJob.upsert({
          where: { idempotencyKey: `TRANSCODE_VIDEO:${snap.assetUuid}` },
          create: {
            mediaAssetId: snap.assetId,
            jobType: 'TRANSCODE_VIDEO',
            status: 'PENDING',
            priority: 40,
            workerType: 'HEAVY_VIDEO',
            idempotencyKey: `TRANSCODE_VIDEO:${snap.assetUuid}`,
            payloadJson: JSON.stringify({
              assetUuid: snap.assetUuid,
              sourceOrigin: 'R2_ORIGINAL',
              originalStorageKey: key,
              contentType: normalized.contentType,
              sizeBytes: expectedSize,
            }),
          },
          update: {},
        });
      } else if (shouldEnqueueLightMedia) {
        const ownerPrefix =
          key.split('/')[0] ||
          (snap.ownerType === 'PLATFORM' ? 'platform' : 'unknown-school');
        const spec = buildLightMediaJobSpec({
          kind: snap.kind,
          assetId: snap.assetId,
          assetUuid: snap.assetUuid,
          ownerPrefix,
          sourceProvider: 'R2',
          originalStorageKey: key,
          originalContentType: normalized.contentType,
          originalSha256: verifiedShaHex,
          originalSizeBytes: expectedSize,
          profileVersion: updatedAsset?.processingProfileVersion ?? 1,
        });
        await tx.mediaProcessingJob.upsert({
          where: { idempotencyKey: spec.idempotencyKey },
          create: {
            mediaAssetId: snap.assetId,
            jobType: spec.jobType,
            status: 'PENDING',
            priority: spec.priority,
            workerType: spec.workerType,
            profileVersion: spec.profileVersion,
            idempotencyKey: spec.idempotencyKey,
            payloadJson: spec.payloadJson,
          },
          update: {},
        });
      }
    });

    return {
      asset_uuid: snap.assetUuid,
      media_asset_uuid: snap.assetUuid,
      original_status: 'ORIGINAL_STORED',
      original_playable: playable,
      variants_status: committedVariantsStatus,
      processing_status: String(committedProcessingStatus),
      status_url: this.buildStatusUrl(snap.ownerType, snap.assetUuid),
      already_completed: false,
    };
  }

  private async handlePostSendCompleteError(
    snap: LockedDirectSession,
    token: bigint,
    expectedSha256: string,
    err: unknown,
    attemptNow: Date,
  ): Promise<Record<string, unknown>> {
    const code = err instanceof StorageOperationError ? err.code : '';
    if (code === 'InvalidPart' || code === 'InvalidPartOrder') {
      await this.moveToReconciliationRequired(
        snap.id,
        token,
        `COMPLETE_${code}`,
        attemptNow,
      );
      throw new ConflictException(
        this.buildReconciliationConflictPayload(snap),
      );
    }

    // حتى مع Timeout / NoSuchUpload / 5xx: نفحص HeadObject أولاً
    if (snap.r2TempKey && snap.totalSizeBytes) {
      const head = await this.r2.headObjectDetailed(snap.r2TempKey);
      if (head.kind === 'FOUND') {
        if (head.info.sizeBytes !== snap.totalSizeBytes) {
          await this.quarantineSizeMismatch({
            snap,
            token,
            actualSize: head.info.sizeBytes,
            now: attemptNow,
          });
          throw new ConflictException({
            error: 'SIZE_MISMATCH_QUARANTINED',
            status: 'FAILED',
            hold_for_review: true,
          });
        }
        await this.commitPhaseTransitionCas({
          sessionId: snap.id,
          token,
          fromPhase: 'COMPLETE_REQUESTED',
          toPhase: 'COMPLETE_CONFIRMED',
        });
        return this.verifyAndAdoptCompletedObject({
          snap,
          token,
          currentPhase: 'COMPLETE_CONFIRMED',
          expectedSha256,
          now: attemptNow,
        });
      }
    }

    await this.updateRecoveryProbeResult(
      snap.id,
      token,
      `COMPLETE_OUTCOME_PENDING_${code || 'TIMEOUT'}`,
      attemptNow,
    );
    return this.buildPendingOutcomeResponse(snap);
  }

  private async commitPhaseTransitionCas(params: {
    sessionId: number;
    token: bigint;
    fromPhase: CompletionPhase;
    toPhase: CompletionPhase;
    verifiedPartsJson?: FrozenVerifiedPart[];
    completeRequestStartedAt?: Date;
    lastCompleteAttemptAt?: Date;
    incrementCompleteAttemptCount?: boolean;
  }): Promise<void> {
    assertAllowedPhaseTransition(params.fromPhase, params.toPhase);
    const now = new Date();
    const partsJsonStr = params.verifiedPartsJson
      ? JSON.stringify(params.verifiedPartsJson)
      : null;

    const count = await this.prisma.$executeRaw`
      UPDATE media_upload_sessions
      SET completion_phase = ${params.toPhase},
          verified_parts_json = COALESCE(${partsJsonStr}::jsonb, verified_parts_json),
          complete_request_started_at = COALESCE(complete_request_started_at, ${params.completeRequestStartedAt ?? null}),
          last_complete_attempt_at = COALESCE(${params.lastCompleteAttemptAt ?? null}, last_complete_attempt_at),
          complete_attempt_count = complete_attempt_count + ${params.incrementCompleteAttemptCount ? 1 : 0},
          updated_at = ${now}
      WHERE id = ${params.sessionId}
        AND status = 'COMPLETING'
        AND completion_phase = ${params.fromPhase}
        AND completing_token = ${params.token}
    `;
    if (count !== 1) {
      throw new ConflictException({
        error: 'CAS_PHASE_TRANSITION_FAILED',
        from_phase: params.fromPhase,
        to_phase: params.toPhase,
      });
    }
  }

  private async ensureLeaseHeadroom(
    sessionId: number,
    token: bigint,
    currentLease: Date,
  ): Promise<Date> {
    const d = this.config.directUpload;
    const requiredMin = new Date(
      Date.now() + (d.r2RequestTimeoutSec + 5) * 1000,
    );
    if (currentLease > requiredMin) return currentLease;

    const extended = new Date(Date.now() + d.completeLeaseSec * 1000);
    const updated = await this.prisma.$executeRaw`
      UPDATE media_upload_sessions
      SET completing_lease_until = ${extended},
          updated_at = NOW()
      WHERE id = ${sessionId}
        AND status = 'COMPLETING'
        AND completing_token = ${token}
    `;
    if (updated !== 1) {
      throw new ConflictException('CONCURRENT_SESSION_STATE_CHANGED');
    }
    return extended;
  }

  private async revertPreSendToUploading(
    sessionId: number,
    token: bigint,
    reason: string,
  ): Promise<void> {
    // يُحظر تماماً الرجوع لـ UPLOADING خارج PRE_SEND_PHASES!
    await this.prisma.$executeRaw`
      UPDATE media_upload_sessions
      SET status = 'UPLOADING',
          completion_phase = NULL,
          last_error = ${reason},
          updated_at = NOW()
      WHERE id = ${sessionId}
        AND status = 'COMPLETING'
        AND completion_phase IN ('PRE_VERIFY', 'PARTS_VERIFIED')
        AND complete_request_started_at IS NULL
        AND completing_token = ${token}
    `;
  }

  private async markFailedPreSend(
    sessionId: number,
    token: bigint,
    assetId: number,
    reason: string,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.$executeRaw`
        UPDATE media_upload_sessions
        SET status = 'FAILED',
            last_error = ${reason},
            updated_at = NOW()
        WHERE id = ${sessionId}
          AND status = 'COMPLETING'
          AND completion_phase IN ('PRE_VERIFY', 'PARTS_VERIFIED')
          AND complete_request_started_at IS NULL
          AND completing_token = ${token}
      `;
      if (updated === 1) {
        await tx.mediaAsset.update({
          where: { id: assetId },
          data: {
            originalStatus: 'ORIGINAL_FAILED',
            isOriginalPlayable: false,
            variantsJson: null,
            processingStatus: ProcessingStatus.ERROR,
          },
        });
      }
    });
  }

  private async cancelAndCleanupPreSend(
    snap: LockedDirectSession,
    token: bigint,
    now: Date,
  ): Promise<void> {
    const updated = await this.prisma.$executeRaw`
      UPDATE media_upload_sessions
      SET status = 'CANCELED',
          canceled_at = ${now},
          last_error = 'EXPIRED_IN_PRE_SEND',
          updated_at = ${now}
      WHERE id = ${snap.id}
        AND status = 'COMPLETING'
        AND completion_phase IN ('PRE_VERIFY', 'PARTS_VERIFIED')
        AND complete_request_started_at IS NULL
        AND completing_token = ${token}
    `;
    if (updated === 1 && snap.r2TempKey) {
      await this.cleanupPreSendR2ObjectsBestEffort({
        key: snap.r2TempKey,
        uploadId: snap.r2UploadId,
        sessionId: snap.id,
        reason: 'EXPIRED_IN_PRE_SEND',
      });
    }
  }

  private async moveToReconciliationRequired(
    sessionId: number,
    token: bigint,
    reason: string,
    now: Date,
  ): Promise<void> {
    // تبقى original_status = 'UPLOADING' (لا ORIGINAL_FAILED، لا حذف، لا إعادة رفع على نفس الجلسة)
    await this.prisma.$executeRaw`
      UPDATE media_upload_sessions
      SET status = 'RECONCILIATION_REQUIRED',
          last_recovery_probe_at = ${now},
          last_recovery_result = ${reason},
          last_error = 'COMPLETE_OUTCOME_LOST',
          updated_at = ${now}
      WHERE id = ${sessionId}
        AND status = 'COMPLETING'
        AND completing_token = ${token}
    `;
  }

  private async quarantineSizeMismatch(params: {
    snap: LockedDirectSession;
    token: bigint;
    actualSize: number;
    now: Date;
  }): Promise<void> {
    const { snap, token, actualSize, now } = params;
    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.$executeRaw`
        UPDATE media_upload_sessions
        SET status = 'FAILED',
            last_error = 'SIZE_MISMATCH_QUARANTINED',
            last_recovery_result = 'SIZE_MISMATCH_QUARANTINED',
            updated_at = ${now}
        WHERE id = ${snap.id}
          AND status = 'COMPLETING'
          AND completing_token = ${token}
      `;
      if (updated === 1) {
        await tx.mediaAsset.update({
          where: { id: snap.assetId },
          data: {
            originalStatus: 'ORIGINAL_FAILED',
            isOriginalPlayable: false,
            variantsJson: null,
            processingStatus: ProcessingStatus.ERROR,
          },
        });
        await tx.mediaR2OrphanCleanup.create({
          data: {
            storageKey: snap.r2TempKey!,
            r2UploadId: snap.r2UploadId,
            sessionId: snap.id,
            assetId: snap.assetId,
            reason: `SIZE_MISMATCH_QUARANTINED (expected=${snap.totalSizeBytes}, actual=${actualSize})`,
            status: 'HOLD_FOR_REVIEW',
          },
        });
      }
    });
  }

  private async failIntegrityAndCleanup(params: {
    snap: LockedDirectSession;
    token: bigint;
    reason: string;
    errorCode: string;
    now: Date;
  }): Promise<void> {
    const { snap, token, reason, errorCode, now } = params;
    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.$executeRaw`
        UPDATE media_upload_sessions
        SET status = 'FAILED',
            last_error = ${errorCode},
            updated_at = ${now}
        WHERE id = ${snap.id}
          AND status = 'COMPLETING'
          AND completing_token = ${token}
      `;
      if (updated === 1) {
        await tx.mediaAsset.update({
          where: { id: snap.assetId },
          data: {
            originalStatus: 'ORIGINAL_FAILED',
            isOriginalPlayable: false,
            variantsJson: null,
            processingStatus: ProcessingStatus.ERROR,
          },
        });
      }
    });

    if (snap.r2TempKey) {
      let deletedVerified = false;
      try {
        await this.r2.deleteObject(snap.r2TempKey);
        const h = await this.r2.headObject(snap.r2TempKey);
        deletedVerified = h.kind === 'NOT_FOUND';
      } catch {
        deletedVerified = false;
      }
      if (!deletedVerified) {
        await this.prisma.mediaR2OrphanCleanup.create({
          data: {
            storageKey: snap.r2TempKey,
            r2UploadId: snap.r2UploadId,
            sessionId: snap.id,
            assetId: snap.assetId,
            reason,
            status: 'PENDING',
          },
        });
      }
    }
  }

  private async cleanupPreSendR2ObjectsBestEffort(params: {
    key: string;
    uploadId: string | null;
    sessionId: number;
    reason: string;
  }): Promise<void> {
    let clean = false;
    try {
      if (params.uploadId) {
        await this.r2.abortMultipartUpload(params.key, params.uploadId);
      }
      await this.r2.deleteObject(params.key);
      const h = await this.r2.headObject(params.key);
      clean = h.kind === 'NOT_FOUND';
    } catch {
      clean = false;
    }
    if (!clean) {
      await this.prisma.mediaR2OrphanCleanup.create({
        data: {
          storageKey: params.key,
          r2UploadId: params.uploadId,
          sessionId: params.sessionId,
          reason: params.reason,
          status: 'PENDING',
        },
      });
    }
  }

  private async updateRecoveryProbeResult(
    sessionId: number,
    token: bigint,
    result: string,
    now: Date,
  ): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE media_upload_sessions
      SET last_recovery_probe_at = ${now},
          last_recovery_result = ${result},
          updated_at = ${now}
      WHERE id = ${sessionId}
        AND status = 'COMPLETING'
        AND completing_token = ${token}
    `;
  }

  private buildPendingOutcomeResponse(snap: LockedDirectSession) {
    return {
      upload_session_uuid: snap.uuid,
      media_asset_uuid: snap.assetUuid,
      status: 'COMPLETING',
      completion_phase: snap.completionPhase ?? 'COMPLETE_REQUESTED',
      code: 'COMPLETE_OUTCOME_PENDING',
      retry_after_sec: 15,
      poll_url: this.buildPollUrl(snap.ownerType, snap.uuid),
      allow_reupload_same_session: false,
      allow_new_session: false,
    };
  }

  private buildReconciliationConflictPayload(snap: LockedDirectSession) {
    return {
      upload_session_uuid: snap.uuid,
      media_asset_uuid: snap.assetUuid,
      status: 'RECONCILIATION_REQUIRED',
      completion_phase: snap.completionPhase ?? 'COMPLETE_REQUESTED',
      code: 'COMPLETE_OUTCOME_LOST',
      allow_reupload_same_session: false,
      allow_new_session: true,
    };
  }

  private parseVerifiedParts(raw: unknown): FrozenVerifiedPart[] | null {
    if (!raw) return null;
    const arr = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw;
    if (!Array.isArray(arr) || arr.length === 0) return null;
    return arr as FrozenVerifiedPart[];
  }

  private doListedPartsMatchFrozen(
    listed: Array<{ partNumber: number; etag: string; sizeBytes: number }>,
    frozen: FrozenVerifiedPart[],
  ): boolean {
    if (listed.length !== frozen.length) return false;
    const sortedListed = [...listed].sort(
      (a, b) => a.partNumber - b.partNumber,
    );
    const sortedFrozen = [...frozen].sort(
      (a, b) => a.part_number - b.part_number,
    );
    for (let i = 0; i < sortedFrozen.length; i++) {
      if (sortedListed[i].partNumber !== sortedFrozen[i].part_number) {
        return false;
      }
      if (
        normalizeEtag(sortedListed[i].etag) !==
        normalizeEtag(sortedFrozen[i].etag)
      ) {
        return false;
      }
      if (sortedListed[i].sizeBytes !== sortedFrozen[i].size_bytes) {
        return false;
      }
    }
    return true;
  }

  private async signPartBatch(
    key: string,
    uploadId: string,
    partNumbers: number[],
    ttlSec: number,
  ) {
    const out: Array<{
      part_number: number;
      upload_url: string;
      expires_at: string;
    }> = [];
    for (const num of partNumbers) {
      const p = await this.r2.getPresignedUploadPartUrl(
        key,
        uploadId,
        num,
        ttlSec,
      );
      out.push({
        part_number: num,
        upload_url: p.url,
        expires_at: p.expiresAt.toISOString(),
      });
    }
    return out;
  }

  private async findByClientRequestUuid(
    ctx: DirectInitContext,
    clientRequestUuid: string,
  ) {
    return this.prisma.mediaUploadSession.findFirst({
      where:
        ctx.ownerType === 'SCHOOL'
          ? { uploaderUserId: ctx.uploaderUserId!, clientRequestUuid }
          : { platformUserId: ctx.platformUserId!, clientRequestUuid },
      include: { mediaAsset: true },
    });
  }

  private async formatInitResponseForExistingSession(session: {
    uuid: string;
    uploadTransport: string;
    r2TempKey: string | null;
    r2UploadId: string | null;
    contentType: string;
    expectedSha256: string | null;
    chunkSizeBytes: number;
    totalSizeBytes: bigint | null;
    expiresAt: Date;
    mediaAsset: { uuid: string };
  }) {
    const d = this.config.directUpload;
    if (
      session.uploadTransport === 'DIRECT_R2_SINGLE_PUT' &&
      session.r2TempKey &&
      session.expectedSha256
    ) {
      const presigned = await this.r2.getPresignedPutUrl(session.r2TempKey, {
        contentType: session.contentType,
        sha256Base64: Buffer.from(session.expectedSha256, 'hex').toString(
          'base64',
        ),
        expiresInSec: d.partUrlTtlSec,
      });
      return {
        upload_session_uuid: session.uuid,
        media_asset_uuid: session.mediaAsset.uuid,
        transport: session.uploadTransport,
        upload_url: presigned.url,
        method: 'PUT',
        required_headers: presigned.requiredHeaders,
        url_expires_at: presigned.expiresAt.toISOString(),
        expires_at: session.expiresAt.toISOString(),
      };
    }

    const totalParts = session.totalSizeBytes
      ? Math.ceil(Number(session.totalSizeBytes) / session.chunkSizeBytes)
      : 1;
    const parts =
      session.r2TempKey && session.r2UploadId
        ? await this.signPartBatch(
            session.r2TempKey,
            session.r2UploadId,
            Array.from({ length: Math.min(totalParts, 20) }, (_, i) => i + 1),
            d.partUrlTtlSec,
          )
        : [];
    return {
      upload_session_uuid: session.uuid,
      media_asset_uuid: session.mediaAsset.uuid,
      transport: session.uploadTransport,
      part_size_bytes: session.chunkSizeBytes,
      total_parts: totalParts,
      parts,
      expires_at: session.expiresAt.toISOString(),
    };
  }

  private buildStatusUrl(ownerType: string, assetUuid: string): string {
    return ownerType === 'PLATFORM'
      ? `/platform/media/${assetUuid}/status`
      : `/school/media/${assetUuid}/status`;
  }

  private buildPollUrl(ownerType: string, sessionUuid: string): string {
    return ownerType === 'PLATFORM'
      ? `/platform/media-upload/sessions/${sessionUuid}`
      : `/school/media-upload/sessions/${sessionUuid}`;
  }

  private mapLockedRow(row: RawSessionLockRow): LockedDirectSession {
    return {
      id: row.id,
      uuid: row.uuid,
      assetId: row.media_asset_id,
      assetUuid: row.asset_uuid,
      ownerType: row.owner_type,
      kind: row.kind,
      contentType: row.content_type,
      totalSizeBytes: row.total_size_bytes
        ? Number(row.total_size_bytes)
        : null,
      chunkSizeBytes: row.chunk_size_bytes,
      status: row.status,
      uploadTransport: row.upload_transport,
      completionPhase: row.completion_phase as CompletionPhase | null,
      completeRequestStartedAt: row.complete_request_started_at,
      completeAttemptCount: row.complete_attempt_count ?? 0,
      lastCompleteAttemptAt: row.last_complete_attempt_at,
      verifiedPartsJson: row.verified_parts_json,
      expectedSha256: row.expected_sha256,
      r2UploadId: row.r2_upload_id,
      r2TempKey: row.r2_temp_key,
      expiresAt: row.expires_at,
    };
  }
}

interface RawSessionLockRow {
  id: number;
  uuid: string;
  media_asset_id: number;
  asset_uuid: string;
  owner_type: string;
  kind: MediaKind;
  content_type: string;
  total_size_bytes: bigint | null;
  chunk_size_bytes: number;
  status: MediaUploadStatus;
  upload_transport: string;
  completion_phase: string | null;
  complete_request_started_at: Date | null;
  complete_attempt_count: number;
  last_complete_attempt_at: Date | null;
  verified_parts_json: unknown;
  expected_sha256: string | null;
  r2_upload_id: string | null;
  r2_temp_key: string | null;
  expires_at: Date;
  original_status: string;
  is_original_playable: boolean;
  variants_status: string;
  asset_processing_status: string;
  last_error: string | null;
  completing_token: bigint;
  completing_lease_until: Date | null;
}

export interface LockedDirectSession {
  id: number;
  uuid: string;
  assetId: number;
  assetUuid: string;
  ownerType: string;
  kind: MediaKind;
  contentType: string;
  totalSizeBytes: number | null;
  chunkSizeBytes: number;
  status: MediaUploadStatus;
  uploadTransport: string;
  completionPhase: CompletionPhase | null;
  completeRequestStartedAt: Date | null;
  completeAttemptCount: number;
  lastCompleteAttemptAt: Date | null;
  verifiedPartsJson: unknown;
  expectedSha256: string | null;
  r2UploadId: string | null;
  r2TempKey: string | null;
  expiresAt: Date;
}
