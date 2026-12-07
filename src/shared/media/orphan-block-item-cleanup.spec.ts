/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument */
import { MediaUploadStatus, ProcessingStatus } from '@prisma/client';
import { PlatformLessonsService } from '../../platform/lessons/platform-lessons.service';
import { MediaCleanupService } from '../../school/media/media-cleanup.service';
import { StudentLessonsService } from '../../school/student/lessons/student-lessons.service';
import { StudentSyncService } from '../../school/student/sync/student-sync.service';
import { TeacherLessonsService } from '../../school/teacher/lessons/teacher-lessons.service';
import { DirectUploadService } from './direct-upload.service';
import { cleanupOrphanedBlockItemsForDeletedAsset } from './orphan-block-item-cleanup.helper';
import { VideoMediaConfig } from './video-media.config';

describe('Orphaned lesson_block_items cleanup & read-path protection', () => {
  describe('cleanupOrphanedBlockItemsForDeletedAsset', () => {
    it('soft-deletes active block items, deduplicates templateIds, touches lessons, and never touches contentRevision', async () => {
      const now = new Date('2026-12-07T20:00:00.000Z');
      const lessonTemplateUpdate = jest.fn();
      const tx: any = {
        lessonBlockItem: {
          findMany: jest.fn().mockResolvedValue([
            { id: 101, block: { templateId: 501 } },
            { id: 102, block: { templateId: 501 } },
            { id: 103, block: { templateId: 502 } },
          ]),
          updateMany: jest.fn().mockResolvedValue({ count: 3 }),
        },
        lesson: {
          updateMany: jest.fn().mockResolvedValue({ count: 2 }),
        },
        lessonTemplate: {
          update: lessonTemplateUpdate,
        },
      };

      const res = await cleanupOrphanedBlockItemsForDeletedAsset(tx, 9625, now);

      expect(res).toEqual({
        deletedItemsCount: 3,
        touchedTemplateIds: [501, 502],
      });
      expect(tx.lessonBlockItem.findMany).toHaveBeenCalledWith({
        where: { mediaAssetId: 9625, isDeleted: false },
        select: { id: true, block: { select: { templateId: true } } },
      });
      expect(tx.lessonBlockItem.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [101, 102, 103] }, isDeleted: false },
        data: { isDeleted: true, deletedAt: now },
      });
      expect(tx.lesson.updateMany).toHaveBeenCalledTimes(2);
      expect(tx.lesson.updateMany).toHaveBeenNthCalledWith(1, {
        where: {
          templateId: 501,
          status: { not: 'ARCHIVED' },
          isDeleted: false,
        },
        data: { updatedAt: expect.any(Date) },
      });
      expect(tx.lesson.updateMany).toHaveBeenNthCalledWith(2, {
        where: {
          templateId: 502,
          status: { not: 'ARCHIVED' },
          isDeleted: false,
        },
        data: { updatedAt: expect.any(Date) },
      });
      expect(lessonTemplateUpdate).not.toHaveBeenCalled();
    });

    it('returns zero safely when no active items exist or mock tx lacks lessonBlockItem', async () => {
      const emptyTx: any = {
        lessonBlockItem: {
          findMany: jest.fn().mockResolvedValue([]),
          updateMany: jest.fn(),
        },
      };
      await expect(
        cleanupOrphanedBlockItemsForDeletedAsset(emptyTx, 10),
      ).resolves.toEqual({ deletedItemsCount: 0, touchedTemplateIds: [] });
      expect(emptyTx.lessonBlockItem.updateMany).not.toHaveBeenCalled();

      await expect(
        cleanupOrphanedBlockItemsForDeletedAsset({}, 10),
      ).resolves.toEqual({ deletedItemsCount: 0, touchedTemplateIds: [] });
    });
  });

  describe('MediaCleanupService.cleanupExpiredSessions', () => {
    it('soft-deletes mediaAsset, cleans up orphaned lesson_block_items, and touches related lessons', async () => {
      const pastDate = new Date(Date.now() - 3_600_000);
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([
          {
            id: 8538,
            status: MediaUploadStatus.INITIATED,
            expires_at: pastDate,
            media_asset_id: 9625,
            upload_transport: 'VPS_CHUNKED',
            r2_temp_key: null,
            r2_upload_id: null,
            complete_request_started_at: null,
            completion_phase: null,
            completing_lease_until: null,
          },
        ]),
        mediaUploadSession: {
          update: jest.fn().mockResolvedValue({}),
        },
        mediaAsset: {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        lessonBlockItem: {
          findMany: jest
            .fn()
            .mockResolvedValue([{ id: 37588, block: { templateId: 5127 } }]),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        lesson: {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
      };

      const prisma: any = {
        mediaUploadSession: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 8538,
              uuid: 'sess-uuid-8538',
              mediaAssetId: 9625,
              completeRequestStartedAt: null,
              mediaAsset: { id: 9625, uuid: 'asset-9625', isDeleted: false },
            },
          ]),
        },
        $transaction: jest.fn().mockImplementation(async (cb: any) => cb(tx)),
      };
      const storage: any = {
        deleteTempFile: jest.fn().mockResolvedValue(undefined),
      };

      const service = new MediaCleanupService(prisma, storage);
      const cleaned = await service.cleanupExpiredSessions();

      expect(cleaned).toBe(1);
      expect(tx.mediaAsset.updateMany).toHaveBeenCalledWith({
        where: { id: 9625, isDeleted: false },
        data: { isDeleted: true, deletedAt: expect.any(Date) },
      });
      expect(tx.lessonBlockItem.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [37588] }, isDeleted: false },
        data: { isDeleted: true, deletedAt: expect.any(Date) },
      });
      expect(tx.lesson.updateMany).toHaveBeenCalledWith({
        where: {
          templateId: 5127,
          status: { not: 'ARCHIVED' },
          isDeleted: false,
        },
        data: { updatedAt: expect.any(Date) },
      });
    });
  });

  describe('DirectUploadService.cancelDirectSession', () => {
    it('runs DB writes inside $transaction before R2 cleanup and cleans up orphaned block items', async () => {
      const events: string[] = [];
      const tx: any = {
        mediaUploadSession: {
          updateMany: jest.fn().mockImplementation(async () => {
            events.push('tx:cancelSession');
            return { count: 1 };
          }),
        },
        mediaAsset: {
          updateMany: jest.fn().mockImplementation(async () => {
            events.push('tx:deleteAsset');
            return { count: 1 };
          }),
        },
        lessonBlockItem: {
          findMany: jest
            .fn()
            .mockResolvedValue([{ id: 4001, block: { templateId: 6001 } }]),
          updateMany: jest.fn().mockImplementation(async () => {
            events.push('tx:deleteBlockItems');
            return { count: 1 };
          }),
        },
        lesson: {
          updateMany: jest.fn().mockImplementation(async () => {
            events.push('tx:touchLesson');
            return { count: 1 };
          }),
        },
      };
      const prisma: any = {
        mediaUploadSession: {
          findUnique: jest.fn().mockResolvedValue({
            id: 700,
            uuid: 'direct-sess-700',
            mediaAssetId: 9700,
            status: MediaUploadStatus.INITIATED,
            r2TempKey: 'school-1/asset-9700/original.mp4',
            r2UploadId: 'r2-upload-1',
            uploadTransport: 'DIRECT_R2_MULTIPART',
            completeRequestStartedAt: null,
            completionPhase: null,
          }),
        },
        $transaction: jest.fn().mockImplementation(async (cb: any) => {
          events.push('tx:start');
          const res = await cb(tx);
          events.push('tx:commit');
          return res;
        }),
      };

      const r2: any = {
        abortMultipartUpload: jest.fn().mockImplementation(async () => {
          events.push('r2:abort');
        }),
        deleteObject: jest.fn().mockImplementation(async () => {
          events.push('r2:delete');
        }),
        headObject: jest.fn().mockResolvedValue({ kind: 'NOT_FOUND' }),
      };

      const service = new DirectUploadService(
        prisma,
        {} as any,
        r2,
        new VideoMediaConfig(),
      );
      const result = await service.cancelDirectSession(700);

      expect(result).toEqual({
        upload_session_uuid: 'direct-sess-700',
        status: 'CANCELED',
      });
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(tx.mediaAsset.updateMany).toHaveBeenCalledWith({
        where: {
          id: 9700,
          isDeleted: false,
          originalStatus: 'UPLOADING',
          processingStatus: ProcessingStatus.PENDING,
        },
        data: { isDeleted: true, deletedAt: expect.any(Date) },
      });
      expect(tx.lessonBlockItem.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [4001] }, isDeleted: false },
        data: { isDeleted: true, deletedAt: expect.any(Date) },
      });
      expect(tx.lesson.updateMany).toHaveBeenCalledWith({
        where: {
          templateId: 6001,
          status: { not: 'ARCHIVED' },
          isDeleted: false,
        },
        data: { updatedAt: expect.any(Date) },
      });
      expect(events.slice(0, 6)).toEqual([
        'tx:start',
        'tx:cancelSession',
        'tx:deleteAsset',
        'tx:deleteBlockItems',
        'tx:touchLesson',
        'tx:commit',
      ]);
      expect(events[events.length - 1]).toMatch(/^r2:/);
    });
  });

  describe('StudentSyncService.pullLessons', () => {
    it('excludes deleted mediaAsset items while preserving TEXT and legacy UPLOADING+DONE items', async () => {
      const mockPrisma: any = {
        lesson: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 1,
              uuid: 'lesson-1',
              status: 'PUBLISHED',
              isActive: true,
              isDeleted: false,
              updatedAt: new Date('2026-12-07T10:00:00.000Z'),
              subject: {
                uuid: 'sub-1',
                displayName: 'العلوم',
                isDeleted: false,
                isActive: true,
              },
              targets: [{ publishedAt: new Date('2026-12-07T09:00:00.000Z') }],
              template: {
                title: 'درس تجريبي',
                orderIndex: 1,
                contentRevision: 1,
                questionsRevision: 1,
                unit: null,
                coverMediaAsset: null,
                _count: { questions: 0 },
                contentBlocks: [
                  {
                    uuid: 'blk-1',
                    title: 'فقرة 1',
                    orderIndex: 1,
                    items: [
                      {
                        uuid: 'item-text',
                        itemType: 'TEXT',
                        orderIndex: 1,
                        textContent: 'نص شرح',
                        caption: null,
                        mediaAsset: null,
                      },
                      {
                        uuid: 'item-deleted-video',
                        itemType: 'VIDEO',
                        orderIndex: 2,
                        textContent: null,
                        caption: 'فيديو معطوب',
                        mediaAsset: {
                          uuid: 'deleted-vid-uuid',
                          kind: 'VIDEO',
                          contentType: 'video/mp4',
                          durationSec: null,
                          processingStatus: 'PENDING',
                          variantsJson: null,
                          isDeleted: true,
                        },
                      },
                      {
                        uuid: 'item-deleted-img',
                        itemType: 'IMAGE',
                        orderIndex: 3,
                        textContent: null,
                        caption: null,
                        mediaAsset: {
                          uuid: 'deleted-img-uuid',
                          kind: 'IMAGE',
                          contentType: 'image/jpeg',
                          durationSec: null,
                          processingStatus: 'PENDING',
                          variantsJson: null,
                          isDeleted: true,
                        },
                      },
                      {
                        uuid: 'item-legacy-img',
                        itemType: 'IMAGE',
                        orderIndex: 4,
                        textContent: null,
                        caption: 'صورة قديمة تعمل',
                        mediaAsset: {
                          uuid: 'legacy-img-uuid',
                          kind: 'IMAGE',
                          contentType: 'image/jpeg',
                          durationSec: null,
                          processingStatus: 'DONE',
                          originalStatus: 'UPLOADING',
                          variantsJson: null,
                          isDeleted: false,
                        },
                      },
                      {
                        uuid: 'item-legacy-vid',
                        itemType: 'VIDEO',
                        orderIndex: 5,
                        textContent: null,
                        caption: 'فيديو قديم يعمل',
                        mediaAsset: {
                          uuid: 'legacy-vid-uuid',
                          kind: 'VIDEO',
                          contentType: 'video/mp4',
                          durationSec: 60,
                          processingStatus: 'DONE',
                          originalStatus: 'UPLOADING',
                          variantsJson: null,
                          isDeleted: false,
                        },
                      },
                    ],
                  },
                ],
              },
            },
          ]),
        },
      };

      const syncService = new StudentSyncService(mockPrisma, {} as any);
      const result: any = await (syncService as any).pullLessons(
        1,
        { sectionId: 10 },
        null,
        50,
        true,
      );

      expect(result.items).toHaveLength(1);
      const lesson = result.items[0];
      const itemUuids = lesson.contentBlocks[0].items.map((i: any) => i.uuid);
      expect(itemUuids).toEqual([
        'item-text',
        'item-legacy-img',
        'item-legacy-vid',
      ]);
      expect(lesson.mediaAssetUuids).toEqual(['legacy-img-uuid']);
    });
  });

  describe('StudentLessonsService.getLessonDetail', () => {
    it('excludes deleted mediaAsset items while preserving TEXT and active/legacy items', async () => {
      const mockPrisma: any = {
        user: {
          findFirst: jest.fn().mockResolvedValue({ student: { userId: 10 } }),
        },
        studentEnrollment: {
          findFirst: jest.fn().mockResolvedValue({ sectionId: 5 }),
        },
        lesson: {
          findFirst: jest.fn().mockResolvedValue({
            id: 1570,
            uuid: 'lesson-1570',
            status: 'PUBLISHED',
            template: {
              title: 'الدرس',
              contentRevision: 1,
              questionsRevision: 1,
              unit: { title: 'الوحدة' },
              _count: { questions: 0 },
              contentBlocks: [
                {
                  uuid: 'b-1',
                  title: 'فقرة',
                  orderIndex: 1,
                  items: [
                    {
                      uuid: 'it-text',
                      itemType: 'TEXT',
                      orderIndex: 1,
                      textContent: 'مرحبا',
                      caption: null,
                      mediaAsset: null,
                    },
                    {
                      uuid: 'it-del-vid',
                      itemType: 'VIDEO',
                      orderIndex: 2,
                      textContent: null,
                      caption: 'محذوف',
                      mediaAsset: {
                        uuid: '9b97de0d-7516-476a-b7a9-bf956497cdf2',
                        kind: 'VIDEO',
                        contentType: 'video/mp4',
                        durationSec: null,
                        processingStatus: 'PENDING',
                        variantsJson: null,
                        isDeleted: true,
                      },
                    },
                    {
                      uuid: 'it-ok-img',
                      itemType: 'IMAGE',
                      orderIndex: 3,
                      textContent: null,
                      caption: 'سليم',
                      mediaAsset: {
                        uuid: '311417ab-2645-4d71-91f7-867a0dff325b',
                        kind: 'IMAGE',
                        contentType: 'image/jpeg',
                        durationSec: null,
                        processingStatus: 'DONE',
                        variantsJson: null,
                        isDeleted: false,
                      },
                    },
                  ],
                },
              ],
            },
            subject: { displayName: 'العلوم' },
          }),
        },
        lessonTarget: {
          findFirst: jest
            .fn()
            .mockResolvedValue({ publishedAt: new Date('2026-12-04T00:00:00Z') }),
        },
      };

      const service = new StudentLessonsService(mockPrisma, {} as any);
      const detail: any = await service.getLessonDetail(
        31,
        'student-uuid',
        'lesson-1570',
      );

      expect(detail.blocks[0].items.map((i: any) => i.uuid)).toEqual([
        'it-text',
        'it-ok-img',
      ]);
    });
  });

  describe('TeacherLessonsService.getBlocks & computeLessonVideoUsage', () => {
    it('excludes deleted mediaAsset items from returned blocks, usedVideoBytes, and videoCount', async () => {
      const mockPrisma: any = {
        user: {
          findFirst: jest
            .fn()
            .mockResolvedValue({ id: 3995, teacher: { userId: 3995 } }),
        },
        lessonTemplate: {
          findFirst: jest.fn().mockResolvedValue({
            id: 5127,
            uuid: 'tpl-5127',
            subjectId: 12,
            unit: null,
          }),
        },
        subjectSectionTeacher: {
          findFirst: jest.fn().mockResolvedValue({ id: 99 }),
        },
        lessonContentBlock: {
          findMany: jest.fn().mockResolvedValue([
            {
              uuid: 'blk-1',
              title: 'فقرة 1',
              orderIndex: 1,
              items: [
                {
                  uuid: 'it-dead-vid',
                  itemType: 'VIDEO',
                  orderIndex: 1,
                  textContent: null,
                  caption: 'فيديو معطوب',
                  mediaAsset: {
                    uuid: 'dead-vid-uuid',
                    kind: 'VIDEO',
                    sizeBytes: BigInt(16_978_488),
                    originalSizeBytes: null,
                    durationSec: null,
                    isDeleted: true,
                  },
                },
                {
                  uuid: 'it-live-vid',
                  itemType: 'VIDEO',
                  orderIndex: 2,
                  textContent: null,
                  caption: 'فيديو سليم',
                  mediaAsset: {
                    uuid: 'live-vid-uuid',
                    kind: 'VIDEO',
                    sizeBytes: BigInt(5_000_000),
                    originalSizeBytes: BigInt(5_000_000),
                    durationSec: 45,
                    isDeleted: false,
                  },
                },
              ],
            },
          ]),
        },
        lessonBlockItem: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 37588,
              mediaAssetId: 9625,
              mediaAsset: {
                sizeBytes: BigInt(16_978_488),
                originalSizeBytes: null,
                isDeleted: true,
              },
            },
            {
              id: 37589,
              mediaAssetId: 9626,
              mediaAsset: {
                sizeBytes: BigInt(5_000_000),
                originalSizeBytes: BigInt(5_000_000),
                isDeleted: false,
              },
            },
          ]),
        },
      };

      const service = new TeacherLessonsService(
        mockPrisma,
        {} as any,
        {} as any,
        new VideoMediaConfig(),
      );

      const blocksRes = await service.getBlocks(31, 'teacher-uuid', 'tpl-5127');
      expect(blocksRes.blocks[0].items.map((i) => i.uuid)).toEqual([
        'it-live-vid',
      ]);
      expect(blocksRes.videoQuota.videoCount).toBe(1);
      expect(blocksRes.videoQuota.usedVideoBytes).toBe(5_000_000);

      const usage = await (service as any).computeLessonVideoUsage(
        mockPrisma,
        5127,
      );
      expect(usage.videoCount).toBe(1);
      expect(usage.usedVideoBytes).toBe(5_000_000);
      expect(Array.from(usage.assetIds)).toEqual([9626]);
    });
  });

  describe('TeacherLessonsService.reorderBlockItems', () => {
    it('succeeds when block has orphaned deleted-asset items and soft-deletes them inside transaction', async () => {
      const tx: any = {
        lessonBlockItem: {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          update: jest.fn().mockResolvedValue({}),
        },
        lessonTemplate: {
          update: jest.fn().mockResolvedValue({}),
        },
        lesson: {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
      };
      const mockPrisma: any = {
        user: {
          findFirst: jest
            .fn()
            .mockResolvedValue({ id: 3995, teacher: { userId: 3995 } }),
        },
        lessonTemplate: {
          findFirst: jest.fn().mockResolvedValue({
            id: 5127,
            uuid: 'tpl-5127',
            subjectId: 12,
            unit: null,
          }),
        },
        subjectSectionTeacher: {
          findFirst: jest.fn().mockResolvedValue({ id: 99 }),
        },
        lessonContentBlock: {
          findFirst: jest.fn().mockResolvedValue({ id: 23908, uuid: 'blk-1' }),
        },
        lessonBlockItem: {
          findMany: jest.fn().mockResolvedValue([
            { id: 1, uuid: 'it-1', mediaAsset: null },
            {
              id: 37588,
              uuid: 'it-dead-vid',
              mediaAsset: { isDeleted: true },
            },
            {
              id: 2,
              uuid: 'it-2',
              mediaAsset: { isDeleted: false },
            },
          ]),
        },
        $transaction: jest.fn().mockImplementation(async (cb: any) => cb(tx)),
      };

      const service = new TeacherLessonsService(
        mockPrisma,
        {} as any,
        {} as any,
        new VideoMediaConfig(),
      );

      const res = await service.reorderBlockItems(
        31,
        'teacher-uuid',
        'tpl-5127',
        'blk-1',
        { orderedUuids: ['it-2', 'it-1'] },
      );

      expect(res.message).toContain('بنجاح');
      expect(tx.lessonBlockItem.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [37588] }, isDeleted: false },
        data: { isDeleted: true, deletedAt: expect.any(Date) },
      });
      expect(tx.lessonBlockItem.update).toHaveBeenNthCalledWith(1, {
        where: { id: 2 },
        data: { orderIndex: 1 },
      });
      expect(tx.lessonBlockItem.update).toHaveBeenNthCalledWith(2, {
        where: { id: 1 },
        data: { orderIndex: 2 },
      });
    });
  });

  describe('PlatformLessonsService.getBlocks', () => {
    it('excludes deleted mediaAsset items while preserving TEXT and active items', async () => {
      const mockPrisma: any = {
        platformUser: {
          findFirst: jest
            .fn()
            .mockResolvedValue({ id: 1, uuid: 'plat-admin', role: 'PLATFORM_ADMIN' }),
        },
        lessonTemplate: {
          findFirst: jest.fn().mockResolvedValue({
            id: 900,
            uuid: 'plat-tpl-900',
            ownerType: 'PLATFORM',
            unit: null,
          }),
        },
        lessonContentBlock: {
          findMany: jest.fn().mockResolvedValue([
            {
              uuid: 'p-blk-1',
              title: 'فقرة منصة',
              orderIndex: 1,
              items: [
                {
                  uuid: 'p-it-text',
                  itemType: 'TEXT',
                  orderIndex: 1,
                  textContent: 'نص',
                  caption: null,
                  mediaAsset: null,
                },
                {
                  uuid: 'p-it-dead',
                  itemType: 'VIDEO',
                  orderIndex: 2,
                  textContent: null,
                  caption: 'محذوف',
                  mediaAsset: { uuid: 'dead-uuid', kind: 'VIDEO', isDeleted: true },
                },
                {
                  uuid: 'p-it-ok',
                  itemType: 'IMAGE',
                  orderIndex: 3,
                  textContent: null,
                  caption: 'سليم',
                  mediaAsset: { uuid: 'ok-uuid', kind: 'IMAGE', isDeleted: false },
                },
              ],
            },
          ]),
        },
      };

      const service = new PlatformLessonsService(mockPrisma, {} as any, {} as any);
      const res = await service.getBlocks('plat-admin', 'plat-tpl-900');

      expect(res.blocks[0].items.map((i) => i.uuid)).toEqual([
        'p-it-text',
        'p-it-ok',
      ]);
    });
  });
});

