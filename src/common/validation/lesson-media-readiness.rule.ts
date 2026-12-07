import { BadRequestException } from '@nestjs/common';

export type LessonMediaReadinessStatus = 'READY' | 'UPLOADING' | 'FAILED';

export interface LessonMediaAssetReadinessInput {
  kind?: string | null;
  isDeleted?: boolean | null;
  originalStatus?: string | null;
  processingStatus?: string | null;
  isOriginalPlayable?: boolean | null;
}

type LessonMediaReadinessClient = {
  lessonBlockItem?: {
    findMany?: (args: {
      where: {
        isDeleted: boolean;
        mediaAssetId: { not: null };
        block: { templateId: number; isDeleted: boolean };
      };
      select: {
        id: true;
        itemType: true;
        mediaAsset: {
          select: {
            kind: true;
            isDeleted: true;
            originalStatus: true;
            processingStatus: true;
            isOriginalPlayable: true;
          };
        };
      };
    }) => Promise<
      Array<{
        id: number;
        itemType: string;
        mediaAsset: LessonMediaAssetReadinessInput | null;
      }>
    >;
  };
};

/**
 * تصنيف جاهزية أصل الوسائط قبل تجهيز الدرس (READY) أو نشره (PUBLISH):
 * - يُحظر إذا لم يكتمل رفعه بعد (UPLOADING + PENDING) أو فشل بدون أصل قابل للتشغيل.
 * - يُسمح للأصول القديمة السليمة (UPLOADING + DONE) وللأصول المرفوعة بالكامل
 *   (ORIGINAL_STORED + isOriginalPlayable=true) حتى أثناء تحويل الجودات.
 */
export function classifyLessonMediaAssetReadiness(
  asset: LessonMediaAssetReadinessInput | null | undefined,
): LessonMediaReadinessStatus {
  if (!asset || asset.isDeleted === true) {
    return 'READY';
  }

  const proc = String(asset.processingStatus ?? '');
  const orig =
    typeof asset.originalStatus === 'string' ? asset.originalStatus : null;

  if (orig === 'ORIGINAL_FAILED') {
    return 'FAILED';
  }
  if (proc === 'ERROR' && asset.isOriginalPlayable !== true) {
    return 'FAILED';
  }
  if (orig === 'UPLOADING' && proc === 'PENDING') {
    return 'UPLOADING';
  }

  return 'READY';
}

async function assertLessonMediaReady(
  client: unknown,
  templateId: number,
  action: 'تجهيز' | 'نشر',
): Promise<void> {
  const prismaClient = client as LessonMediaReadinessClient | null | undefined;
  if (typeof prismaClient?.lessonBlockItem?.findMany !== 'function') {
    return;
  }

  const items = await prismaClient.lessonBlockItem.findMany({
    where: {
      isDeleted: false,
      mediaAssetId: { not: null },
      block: { templateId, isDeleted: false },
    },
    select: {
      id: true,
      itemType: true,
      mediaAsset: {
        select: {
          kind: true,
          isDeleted: true,
          originalStatus: true,
          processingStatus: true,
          isOriginalPlayable: true,
        },
      },
    },
  });

  let uploadingVideos = 0;
  let uploadingOther = 0;
  let failedCount = 0;

  for (const item of items) {
    const status = classifyLessonMediaAssetReadiness(item.mediaAsset);
    if (status === 'UPLOADING') {
      const kind = String(item.mediaAsset?.kind ?? item.itemType ?? '').toUpperCase();
      if (kind === 'VIDEO') {
        uploadingVideos++;
      } else {
        uploadingOther++;
      }
    } else if (status === 'FAILED') {
      failedCount++;
    }
  }

  const totalUploading = uploadingVideos + uploadingOther;
  if (totalUploading > 0) {
    const label = uploadingOther === 0 ? 'فيديو' : 'وسيط';
    throw new BadRequestException(
      `لا يمكن ${action} الدرس قبل اكتمال رفع جميع الوسائط (يوجد ${totalUploading} ${label} قيد الرفع حالياً). انتظر اكتمال الرفع، أو احذفه وأعد رفعه إذا توقف.`,
    );
  }

  if (failedCount > 0) {
    throw new BadRequestException(
      `لا يمكن ${action} الدرس لوجود ${failedCount} وسيط فشلت معالجته. احذف الوسيط التالف أو أعد رفعه أولاً.`,
    );
  }
}

export async function assertLessonMediaReadyForReady(
  client: unknown,
  templateId: number,
): Promise<void> {
  return assertLessonMediaReady(client, templateId, 'تجهيز');
}

export async function assertLessonMediaReadyForPublish(
  client: unknown,
  templateId: number,
): Promise<void> {
  return assertLessonMediaReady(client, templateId, 'نشر');
}

