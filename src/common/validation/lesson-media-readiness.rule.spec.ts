/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return */
import { BadRequestException } from '@nestjs/common';
import { PlatformLessonsService } from '../../platform/lessons/platform-lessons.service';
import { TeacherLessonTargetingService } from '../../school/teacher/lesson-targeting/teacher-lesson-targeting.service';
import { TeacherLessonsService } from '../../school/teacher/lessons/teacher-lessons.service';
import { VideoMediaConfig } from '../../shared/media/video-media.config';
import { classifyLessonMediaAssetReadiness } from './lesson-media-readiness.rule';

jest.mock('../../school/common/helpers/lesson-revision.helper', () => ({
  bumpContentRevision: jest.fn().mockResolvedValue(undefined),
  bumpQuestionsRevision: jest.fn().mockResolvedValue(undefined),
  touchRelatedLessons: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../platform/common/helpers/platform-revision.helper', () => ({
  bumpPlatformContentRevision: jest.fn().mockResolvedValue(undefined),
  bumpPlatformQuestionsRevision: jest.fn().mockResolvedValue(undefined),
  bumpPlatformMetadataRevision: jest.fn().mockResolvedValue(undefined),
}));

describe('Lesson Media Readiness Guard (READY & PUBLISH)', () => {
  describe('classifyLessonMediaAssetReadiness', () => {
    it('blocks UPLOADING + PENDING and failed non-playable assets', () => {
      expect(
        classifyLessonMediaAssetReadiness({
          kind: 'VIDEO',
          isDeleted: false,
          originalStatus: 'UPLOADING',
          processingStatus: 'PENDING',
          isOriginalPlayable: false,
        }),
      ).toBe('UPLOADING');

      expect(
        classifyLessonMediaAssetReadiness({
          kind: 'VIDEO',
          isDeleted: false,
          originalStatus: 'ORIGINAL_FAILED',
          processingStatus: 'ERROR',
          isOriginalPlayable: false,
        }),
      ).toBe('FAILED');

      expect(
        classifyLessonMediaAssetReadiness({
          kind: 'IMAGE',
          isDeleted: false,
          originalStatus: 'ORIGINAL_STORED',
          processingStatus: 'ERROR',
          isOriginalPlayable: false,
        }),
      ).toBe('FAILED');
    });

    it('allows legacy UPLOADING+DONE, playable ORIGINAL_STORED while transcoding, DONE, and deleted', () => {
      expect(
        classifyLessonMediaAssetReadiness({
          kind: 'VIDEO',
          isDeleted: false,
          originalStatus: 'UPLOADING',
          processingStatus: 'DONE',
          isOriginalPlayable: false,
        }),
      ).toBe('READY');

      expect(
        classifyLessonMediaAssetReadiness({
          kind: 'VIDEO',
          isDeleted: false,
          originalStatus: 'ORIGINAL_STORED',
          processingStatus: 'PROCESSING',
          isOriginalPlayable: true,
        }),
      ).toBe('READY');

      expect(
        classifyLessonMediaAssetReadiness({
          kind: 'VIDEO',
          isDeleted: false,
          originalStatus: 'ORIGINAL_STORED',
          processingStatus: 'PENDING',
          isOriginalPlayable: true,
        }),
      ).toBe('READY');

      expect(
        classifyLessonMediaAssetReadiness({
          kind: 'AUDIO',
          isDeleted: false,
          originalStatus: 'ORIGINAL_STORED',
          processingStatus: 'DONE',
          isOriginalPlayable: true,
        }),
      ).toBe('READY');

      expect(
        classifyLessonMediaAssetReadiness({
          kind: 'VIDEO',
          isDeleted: true,
          originalStatus: 'UPLOADING',
          processingStatus: 'PENDING',
          isOriginalPlayable: false,
        }),
      ).toBe('READY');
    });
  });

  describe('TeacherLessonsService.updateStatus', () => {
    function buildTeacherUpdateHarness(opts: {
      currentStatus?: string;
      blockItems: Array<{ itemType: string; mediaAsset: any }>;
    }) {
      const currentStatus = opts.currentStatus ?? 'DRAFT';
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([{ status: currentStatus }]),
        lessonContentBlock: {
          count: jest.fn().mockResolvedValue(1),
        },
        question: {
          count: jest.fn().mockResolvedValue(5),
        },
        lessonBlockItem: {
          findMany: jest.fn().mockResolvedValue(
            opts.blockItems.map((b, idx) => ({
              id: idx + 1,
              itemType: b.itemType,
              mediaAsset: b.mediaAsset,
            })),
          ),
        },
        lesson: {
          count: jest.fn().mockResolvedValue(0),
          updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        },
        lessonTemplate: {
          update: jest.fn().mockResolvedValue({
            uuid: 'tpl-1',
            status: currentStatus === 'DRAFT' ? 'READY' : 'DRAFT',
            updatedAt: new Date(),
          }),
        },
      };

      const prisma: any = {
        user: {
          findFirst: jest
            .fn()
            .mockResolvedValue({ id: 10, teacher: { userId: 10 } }),
        },
        lessonTemplate: {
          findFirst: jest.fn().mockResolvedValue({
            id: 500,
            uuid: 'tpl-1',
            subjectId: 3,
            status: currentStatus,
          }),
        },
        subjectSectionTeacher: {
          findFirst: jest.fn().mockResolvedValue({ id: 1 }),
        },
        $transaction: jest.fn().mockImplementation(async (cb: any) => cb(tx)),
      };

      const service = new TeacherLessonsService(
        prisma,
        {} as any,
        {} as any,
        new VideoMediaConfig(),
      );
      return { service, tx };
    }

    it('rejects DRAFT -> READY when a video block item is UPLOADING + PENDING or ORIGINAL_FAILED', async () => {
      const uploading = buildTeacherUpdateHarness({
        blockItems: [
          {
            itemType: 'VIDEO',
            mediaAsset: {
              kind: 'VIDEO',
              isDeleted: false,
              originalStatus: 'UPLOADING',
              processingStatus: 'PENDING',
              isOriginalPlayable: false,
            },
          },
        ],
      });
      await expect(
        uploading.service.updateStatus(1, 't-uuid', 'tpl-1', {
          status: 'READY',
        } as any),
      ).rejects.toThrow(BadRequestException);
      expect(uploading.tx.lessonTemplate.update).not.toHaveBeenCalled();

      const failed = buildTeacherUpdateHarness({
        blockItems: [
          {
            itemType: 'VIDEO',
            mediaAsset: {
              kind: 'VIDEO',
              isDeleted: false,
              originalStatus: 'ORIGINAL_FAILED',
              processingStatus: 'ERROR',
              isOriginalPlayable: false,
            },
          },
        ],
      });
      await expect(
        failed.service.updateStatus(1, 't-uuid', 'tpl-1', {
          status: 'READY',
        } as any),
      ).rejects.toThrow(BadRequestException);
      expect(failed.tx.lessonTemplate.update).not.toHaveBeenCalled();
    });

    it('allows DRAFT -> READY for legacy UPLOADING+DONE and playable ORIGINAL_STORED while PROCESSING', async () => {
      const { service, tx } = buildTeacherUpdateHarness({
        blockItems: [
          {
            itemType: 'IMAGE',
            mediaAsset: {
              kind: 'IMAGE',
              isDeleted: false,
              originalStatus: 'UPLOADING',
              processingStatus: 'DONE',
              isOriginalPlayable: false,
            },
          },
          {
            itemType: 'VIDEO',
            mediaAsset: {
              kind: 'VIDEO',
              isDeleted: false,
              originalStatus: 'ORIGINAL_STORED',
              processingStatus: 'PROCESSING',
              isOriginalPlayable: true,
            },
          },
        ],
      });

      const res = await service.updateStatus(1, 't-uuid', 'tpl-1', {
        status: 'READY',
      } as any);
      expect(res.status).toBe('READY');
      expect(tx.lessonTemplate.update).toHaveBeenCalledTimes(1);
    });

    it('allows READY -> DRAFT without checking media readiness', async () => {
      const { service, tx } = buildTeacherUpdateHarness({
        currentStatus: 'READY',
        blockItems: [
          {
            itemType: 'VIDEO',
            mediaAsset: {
              kind: 'VIDEO',
              isDeleted: false,
              originalStatus: 'UPLOADING',
              processingStatus: 'PENDING',
              isOriginalPlayable: false,
            },
          },
        ],
      });

      const res = await service.updateStatus(1, 't-uuid', 'tpl-1', {
        status: 'DRAFT',
      } as any);
      expect(res.status).toBe('DRAFT');
      expect(tx.lessonBlockItem.findMany).not.toHaveBeenCalled();
    });
  });

  describe('PlatformLessonsService.updateStatus', () => {
    function buildPlatformUpdateHarness(
      blockItems: Array<{ itemType: string; mediaAsset: any }>,
    ) {
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([{ status: 'DRAFT' }]),
        lessonContentBlock: {
          count: jest.fn().mockResolvedValue(1),
        },
        question: {
          count: jest.fn().mockResolvedValue(5),
        },
        lessonBlockItem: {
          findMany: jest.fn().mockResolvedValue(
            blockItems.map((b, idx) => ({
              id: idx + 1,
              itemType: b.itemType,
              mediaAsset: b.mediaAsset,
            })),
          ),
        },
        lessonTemplate: {
          update: jest.fn().mockResolvedValue({
            uuid: 'p-tpl-1',
            status: 'READY',
            updatedAt: new Date(),
          }),
        },
      };

      const prisma: any = {
        platformUser: {
          findFirst: jest.fn().mockResolvedValue({
            id: 1,
            uuid: 'p-admin',
            role: 'PLATFORM_ADMIN',
          }),
        },
        lessonTemplate: {
          findFirst: jest.fn().mockResolvedValue({
            id: 900,
            uuid: 'p-tpl-1',
            ownerType: 'PLATFORM',
            status: 'DRAFT',
          }),
        },
        $transaction: jest.fn().mockImplementation(async (cb: any) => cb(tx)),
      };

      const service = new PlatformLessonsService(prisma, {} as any, {} as any);
      return { service, tx };
    }

    it('rejects UPLOADING + PENDING and allows ORIGINAL_STORED + isOriginalPlayable', async () => {
      const blocked = buildPlatformUpdateHarness([
        {
          itemType: 'VIDEO',
          mediaAsset: {
            kind: 'VIDEO',
            isDeleted: false,
            originalStatus: 'UPLOADING',
            processingStatus: 'PENDING',
            isOriginalPlayable: false,
          },
        },
      ]);
      await expect(
        blocked.service.updateStatus('p-admin', 'p-tpl-1', {
          status: 'READY',
        } as any),
      ).rejects.toThrow(BadRequestException);
      expect(blocked.tx.lessonTemplate.update).not.toHaveBeenCalled();

      const allowed = buildPlatformUpdateHarness([
        {
          itemType: 'VIDEO',
          mediaAsset: {
            kind: 'VIDEO',
            isDeleted: false,
            originalStatus: 'ORIGINAL_STORED',
            processingStatus: 'PROCESSING',
            isOriginalPlayable: true,
          },
        },
      ]);
      const res = await allowed.service.updateStatus('p-admin', 'p-tpl-1', {
        status: 'READY',
      } as any);
      expect(res.status).toBe('READY');
      expect(allowed.tx.lessonTemplate.update).toHaveBeenCalledTimes(1);
    });
  });

  describe('TeacherLessonTargetingService.publishLesson', () => {
    function buildPublishHarness(
      blockItems: Array<{ itemType: string; mediaAsset: any }>,
    ) {
      const deliveryService: any = {
        deliverLesson: jest.fn().mockResolvedValue({ status: 'PUBLISHED' }),
      };

      const prisma: any = {
        user: {
          findFirst: jest
            .fn()
            .mockResolvedValue({ id: 10, teacher: { userId: 10 } }),
        },
        lessonTemplate: {
          findFirst: jest.fn().mockResolvedValue({
            id: 500,
            uuid: 'tpl-1',
            subjectId: 3,
            status: 'READY',
          }),
        },
        subjectSectionTeacher: {
          findFirst: jest.fn().mockResolvedValue({ id: 1 }),
        },
        lesson: {
          findFirst: jest.fn().mockResolvedValue({
            id: 77,
            status: 'READY',
            targets: [{ id: 1 }],
          }),
        },
        question: {
          count: jest.fn().mockResolvedValue(5),
        },
        lessonBlockItem: {
          findMany: jest.fn().mockResolvedValue(
            blockItems.map((b, idx) => ({
              id: idx + 1,
              itemType: b.itemType,
              mediaAsset: b.mediaAsset,
            })),
          ),
        },
        school: {
          findUnique: jest.fn().mockResolvedValue({
            deliveryPolicy: 'IMMEDIATE',
          }),
        },
      };

      const service = new TeacherLessonTargetingService(
        prisma,
        deliveryService,
      );
      return { service, deliveryService };
    }

    it('blocks publishing when media is UPLOADING + PENDING, allows legacy UPLOADING+DONE and ORIGINAL_STORED+playable', async () => {
      const blocked = buildPublishHarness([
        {
          itemType: 'VIDEO',
          mediaAsset: {
            kind: 'VIDEO',
            isDeleted: false,
            originalStatus: 'UPLOADING',
            processingStatus: 'PENDING',
            isOriginalPlayable: false,
          },
        },
      ]);
      await expect(
        blocked.service.publishLesson(1, 't-uuid', 'tpl-1'),
      ).rejects.toThrow(BadRequestException);
      expect(blocked.deliveryService.deliverLesson).not.toHaveBeenCalled();

      const allowed = buildPublishHarness([
        {
          itemType: 'IMAGE',
          mediaAsset: {
            kind: 'IMAGE',
            isDeleted: false,
            originalStatus: 'UPLOADING',
            processingStatus: 'DONE',
            isOriginalPlayable: false,
          },
        },
        {
          itemType: 'VIDEO',
          mediaAsset: {
            kind: 'VIDEO',
            isDeleted: false,
            originalStatus: 'ORIGINAL_STORED',
            processingStatus: 'PROCESSING',
            isOriginalPlayable: true,
          },
        },
      ]);
      await expect(
        allowed.service.publishLesson(1, 't-uuid', 'tpl-1'),
      ).resolves.toEqual({ status: 'PUBLISHED' });
      expect(allowed.deliveryService.deliverLesson).toHaveBeenCalledTimes(1);
    });
  });
});

