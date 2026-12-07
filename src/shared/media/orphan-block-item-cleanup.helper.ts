import { touchRelatedLessons } from '../../school/common/helpers/lesson-revision.helper';

type CleanupClient = {
  lessonBlockItem?: {
    findMany?: (args: {
      where: { mediaAssetId: number; isDeleted: boolean };
      select: { id: true; block: { select: { templateId: true } } };
    }) => Promise<Array<{ id: number; block?: { templateId?: number | null } | null }>>;
    updateMany?: (args: {
      where: { id: { in: number[] }; isDeleted: boolean };
      data: { isDeleted: boolean; deletedAt: Date };
    }) => Promise<{ count: number }>;
  };
  lesson?: {
    updateMany?: (...args: unknown[]) => Promise<unknown>;
  };
};

/**
 * تنظيف عناصر فقرات الدروس اليتيمة عند الحذف المنطقي لأصل وسائط لم يكتمل رفعه/فشل:
 * - يحذف العناصر منطقياً (isDeleted = true) دون تعديل contentRevision.
 * - يستدعي touchRelatedLessons لتحديث lessons.updatedAt لمزامنة صامتة لدى الطلاب.
 */
export async function cleanupOrphanedBlockItemsForDeletedAsset(
  tx: unknown,
  mediaAssetId: number,
  now: Date = new Date(),
): Promise<{ deletedItemsCount: number; touchedTemplateIds: number[] }> {
  const client = tx as CleanupClient | null | undefined;
  if (
    typeof client?.lessonBlockItem?.findMany !== 'function' ||
    typeof client?.lessonBlockItem?.updateMany !== 'function'
  ) {
    return { deletedItemsCount: 0, touchedTemplateIds: [] };
  }

  const activeItems = await client.lessonBlockItem.findMany({
    where: { mediaAssetId, isDeleted: false },
    select: { id: true, block: { select: { templateId: true } } },
  });

  if (activeItems.length === 0) {
    return { deletedItemsCount: 0, touchedTemplateIds: [] };
  }

  const itemIds = activeItems.map((item) => item.id);
  await client.lessonBlockItem.updateMany({
    where: { id: { in: itemIds }, isDeleted: false },
    data: { isDeleted: true, deletedAt: now },
  });

  const templateIdSet = new Set<number>();
  for (const item of activeItems) {
    const templateId = item.block?.templateId;
    if (typeof templateId === 'number') {
      templateIdSet.add(templateId);
    }
  }
  const touchedTemplateIds = Array.from(templateIdSet);

  if (typeof client.lesson?.updateMany === 'function') {
    for (const templateId of touchedTemplateIds) {
      await touchRelatedLessons(
        client as unknown as Parameters<typeof touchRelatedLessons>[0],
        templateId,
      );
    }
  }

  return {
    deletedItemsCount: itemIds.length,
    touchedTemplateIds,
  };
}
