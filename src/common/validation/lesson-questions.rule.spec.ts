/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return */
import { BadRequestException } from '@nestjs/common';
import {
  MIN_LESSON_QUESTIONS,
  assertCanDeleteQuestionFromTemplate,
  assertMinimumQuestionsForForkPublish,
  assertMinimumQuestionsForPlatformUpdate,
  assertMinimumQuestionsForPublish,
  assertMinimumQuestionsForReady,
  lockLessonTemplateStatusForUpdate,
} from './lesson-questions.rule';
import { TeacherLessonsService } from '../../school/teacher/lessons/teacher-lessons.service';
import { TeacherLessonTargetingService } from '../../school/teacher/lesson-targeting/teacher-lesson-targeting.service';
import { TeacherQuestionsService } from '../../school/teacher/questions/teacher-questions.service';
import { PlatformLessonsService } from '../../platform/lessons/platform-lessons.service';
import { PlatformQuestionsService } from '../../platform/questions/platform-questions.service';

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

describe('Lesson Minimum Questions Rule (MIN_LESSON_QUESTIONS = 5)', () => {
  describe('pure helpers & FOR UPDATE lock helper', () => {
    it('exports MIN_LESSON_QUESTIONS = 5', () => {
      expect(MIN_LESSON_QUESTIONS).toBe(5);
    });

    it('rejects < 5 questions for READY, PUBLISH, FORK_PUBLISH, and PLATFORM_UPDATE', () => {
      for (const count of [0, 1, 4]) {
        expect(() => assertMinimumQuestionsForReady(count)).toThrow(
          BadRequestException,
        );
        expect(() => assertMinimumQuestionsForPublish(count)).toThrow(
          BadRequestException,
        );
        expect(() => assertMinimumQuestionsForForkPublish(count)).toThrow(
          BadRequestException,
        );
        expect(() => assertMinimumQuestionsForPlatformUpdate(count)).toThrow(
          BadRequestException,
        );
      }
    });

    it('allows >= 5 questions for READY, PUBLISH, FORK_PUBLISH, and PLATFORM_UPDATE', () => {
      for (const count of [5, 6, 12]) {
        expect(() => assertMinimumQuestionsForReady(count)).not.toThrow();
        expect(() => assertMinimumQuestionsForPublish(count)).not.toThrow();
        expect(() => assertMinimumQuestionsForForkPublish(count)).not.toThrow();
        expect(() =>
          assertMinimumQuestionsForPlatformUpdate(count),
        ).not.toThrow();
      }
    });

    it('blocks deleting question when template is non-DRAFT and count <= 5', () => {
      expect(() => assertCanDeleteQuestionFromTemplate('READY', 5)).toThrow(
        BadRequestException,
      );
      expect(() => assertCanDeleteQuestionFromTemplate('READY', 3)).toThrow(
        BadRequestException,
      );
      expect(() => assertCanDeleteQuestionFromTemplate('PUBLISHED', 5)).toThrow(
        BadRequestException,
      );
    });

    it('allows deleting question when template is DRAFT or count > 5', () => {
      expect(() =>
        assertCanDeleteQuestionFromTemplate('DRAFT', 1),
      ).not.toThrow();
      expect(() =>
        assertCanDeleteQuestionFromTemplate('READY', 6),
      ).not.toThrow();
    });

    it('acquires FOR UPDATE row lock and returns live DB status', async () => {
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([{ status: 'READY' }]),
      };
      const status = await lockLessonTemplateStatusForUpdate(tx, 42, 'DRAFT');
      expect(status).toBe('READY');
      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    });
  });

  describe('TeacherLessonsService.updateStatus (DRAFT → READY)', () => {
    function buildService(blocksCount: number, questionsCount: number) {
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([{ status: 'DRAFT' }]),
        lessonContentBlock: {
          count: jest.fn().mockResolvedValue(blocksCount),
        },
        question: {
          count: jest.fn().mockResolvedValue(questionsCount),
        },
        lesson: {
          count: jest.fn().mockResolvedValue(0),
          updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        },
        lessonTemplate: {
          update: jest.fn().mockResolvedValue({
            id: 10,
            uuid: 'lesson-1',
            status: 'READY',
            updatedAt: new Date(),
          }),
        },
      };
      const prisma: any = {
        user: {
          findFirst: jest
            .fn()
            .mockResolvedValue({ id: 7, teacher: { userId: 7 } }),
        },
        lessonTemplate: {
          findFirst: jest.fn().mockResolvedValue({
            id: 10,
            uuid: 'lesson-1',
            schoolId: 1,
            subjectId: 2,
            status: 'DRAFT',
          }),
        },
        subjectSectionTeacher: {
          findFirst: jest.fn().mockResolvedValue({ id: 99 }),
        },
        $transaction: jest.fn((cb: any) => cb(tx)),
      };
      return { service: new TeacherLessonsService(prisma), tx };
    }

    it('throws BadRequestException when questionsCount < 5', async () => {
      const { service, tx } = buildService(2, 4);
      await expect(
        service.updateStatus(1, 'teacher-uuid', 'lesson-1', {
          status: 'READY',
        }),
      ).rejects.toThrow(BadRequestException);
      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(tx.lessonTemplate.update).not.toHaveBeenCalled();
    });

    it('succeeds when blocksCount >= 1 and questionsCount >= 5', async () => {
      const { service, tx } = buildService(1, 5);
      const res = await service.updateStatus(1, 'teacher-uuid', 'lesson-1', {
        status: 'READY',
      });
      expect(res.status).toBe('READY');
      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(tx.lessonTemplate.update).toHaveBeenCalledTimes(1);
    });
  });

  describe('TeacherLessonTargetingService.publishLesson', () => {
    function buildService(questionsCount: number) {
      const prisma: any = {
        user: {
          findFirst: jest
            .fn()
            .mockResolvedValue({ id: 7, teacher: { userId: 7 } }),
        },
        lessonTemplate: {
          findFirst: jest.fn().mockResolvedValue({
            id: 10,
            uuid: 'lesson-1',
            schoolId: 1,
            subjectId: 2,
            status: 'READY',
          }),
        },
        subjectSectionTeacher: {
          findFirst: jest.fn().mockResolvedValue({ id: 99 }),
        },
        lesson: {
          findFirst: jest.fn().mockResolvedValue({
            id: 50,
            uuid: 'pub-lesson-1',
            status: 'READY',
            targets: [{ id: 1 }],
          }),
        },
        question: {
          count: jest.fn().mockResolvedValue(questionsCount),
        },
        school: {
          findUnique: jest.fn().mockResolvedValue({ deliveryPolicy: 'OPEN' }),
        },
      };
      const deliveryService: any = {
        deliverLesson: jest.fn().mockResolvedValue({ status: 'PUBLISHED' }),
      };
      return {
        service: new TeacherLessonTargetingService(prisma, deliveryService),
        deliveryService,
      };
    }

    it('blocks publishing legacy READY lesson with < 5 questions', async () => {
      const { service, deliveryService } = buildService(3);
      await expect(
        service.publishLesson(1, 'teacher-uuid', 'lesson-1'),
      ).rejects.toThrow(BadRequestException);
      expect(deliveryService.deliverLesson).not.toHaveBeenCalled();
    });

    it('publishes when lesson has >= 5 questions', async () => {
      const { service, deliveryService } = buildService(5);
      const res = await service.publishLesson(1, 'teacher-uuid', 'lesson-1');
      expect(res.status).toBe('PUBLISHED');
      expect(deliveryService.deliverLesson).toHaveBeenCalledTimes(1);
    });
  });

  describe('TeacherQuestionsService.deleteQuestion (with FOR UPDATE race protection)', () => {
    function buildService(
      preLockStatus: string,
      lockedStatus: string,
      activeQuestionsCount: number,
    ) {
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([{ status: lockedStatus }]),
        question: {
          count: jest.fn().mockResolvedValue(activeQuestionsCount),
          update: jest.fn().mockResolvedValue({}),
        },
        questionOption: { updateMany: jest.fn().mockResolvedValue({}) },
        questionMatchingPair: { updateMany: jest.fn().mockResolvedValue({}) },
        questionOrderingItem: { updateMany: jest.fn().mockResolvedValue({}) },
        questionFillBlank: { updateMany: jest.fn().mockResolvedValue({}) },
        questionFillAnswer: { updateMany: jest.fn().mockResolvedValue({}) },
      };
      const prisma: any = {
        user: {
          findFirst: jest
            .fn()
            .mockResolvedValue({ id: 7, teacher: { userId: 7 } }),
        },
        question: {
          findFirst: jest.fn().mockResolvedValue({
            id: 100,
            uuid: 'q-100',
            template: {
              id: 10,
              subjectId: 2,
              schoolId: 1,
              status: preLockStatus,
            },
          }),
        },
        subjectSectionTeacher: {
          findFirst: jest.fn().mockResolvedValue({ id: 99 }),
        },
        $transaction: jest.fn((cb: any) => cb(tx)),
      };
      return { service: new TeacherQuestionsService(prisma), tx };
    }

    it('blocks deleting when READY and active questions == 5', async () => {
      const { service, tx } = buildService('READY', 'READY', 5);
      await expect(
        service.deleteQuestion(1, 'teacher-uuid', 'q-100'),
      ).rejects.toThrow(BadRequestException);
      expect(tx.question.update).not.toHaveBeenCalled();
    });

    it('blocks race where pre-lock status was DRAFT but locked row became READY with 5 questions', async () => {
      const { service, tx } = buildService('DRAFT', 'READY', 5);
      await expect(
        service.deleteQuestion(1, 'teacher-uuid', 'q-100'),
      ).rejects.toThrow(BadRequestException);
      expect(tx.question.update).not.toHaveBeenCalled();
    });

    it('allows deleting when READY and active questions == 6', async () => {
      const { service, tx } = buildService('READY', 'READY', 6);
      const res = await service.deleteQuestion(1, 'teacher-uuid', 'q-100');
      expect(res.message).toContain('تم حذف السؤال');
      expect(tx.question.update).toHaveBeenCalledTimes(1);
    });

    it('allows deleting when DRAFT even with 1 question', async () => {
      const { service, tx } = buildService('DRAFT', 'DRAFT', 1);
      const res = await service.deleteQuestion(1, 'teacher-uuid', 'q-100');
      expect(res.message).toContain('تم حذف السؤال');
      expect(tx.question.update).toHaveBeenCalledTimes(1);
    });
  });

  describe('PlatformLessonsService.updateStatus & PlatformQuestionsService.deleteQuestion', () => {
    it('blocks platform lesson READY transition with < 5 questions and allows with >= 5', async () => {
      const makePlatformLessonService = (questionsCount: number) => {
        const tx: any = {
          $queryRaw: jest.fn().mockResolvedValue([{ status: 'DRAFT' }]),
          lessonContentBlock: { count: jest.fn().mockResolvedValue(2) },
          question: { count: jest.fn().mockResolvedValue(questionsCount) },
          lessonTemplate: {
            update: jest.fn().mockResolvedValue({
              uuid: 'plat-lesson-1',
              status: 'READY',
              updatedAt: new Date(),
            }),
          },
        };
        const prisma: any = {
          platformUser: {
            findFirst: jest.fn().mockResolvedValue({
              id: 1,
              uuid: 'plat-1',
              role: 'PLATFORM_ADMIN',
            }),
          },
          lessonTemplate: {
            findFirst: jest.fn().mockResolvedValue({
              id: 20,
              uuid: 'plat-lesson-1',
              ownerType: 'PLATFORM',
              status: 'DRAFT',
              subjectDictionaryId: 3,
            }),
          },
          $transaction: jest.fn((cb: any) => cb(tx)),
        };
        return new PlatformLessonsService(prisma);
      };

      await expect(
        makePlatformLessonService(4).updateStatus('plat-1', 'plat-lesson-1', {
          status: 'READY',
        }),
      ).rejects.toThrow(BadRequestException);

      const ok = await makePlatformLessonService(5).updateStatus(
        'plat-1',
        'plat-lesson-1',
        { status: 'READY' },
      );
      expect(ok.status).toBe('READY');
    });

    it('blocks platform question deletion on READY template when count <= 5', async () => {
      const makePlatformQuestionService = (
        status: string,
        activeCount: number,
      ) => {
        const tx: any = {
          $queryRaw: jest.fn().mockResolvedValue([{ status }]),
          question: {
            count: jest.fn().mockResolvedValue(activeCount),
            update: jest.fn().mockResolvedValue({}),
          },
          questionOption: { updateMany: jest.fn().mockResolvedValue({}) },
          questionMatchingPair: { updateMany: jest.fn().mockResolvedValue({}) },
          questionOrderingItem: { updateMany: jest.fn().mockResolvedValue({}) },
          questionFillBlank: { updateMany: jest.fn().mockResolvedValue({}) },
          questionFillAnswer: { updateMany: jest.fn().mockResolvedValue({}) },
        };
        const prisma: any = {
          platformUser: {
            findFirst: jest.fn().mockResolvedValue({
              id: 1,
              uuid: 'plat-1',
              role: 'PLATFORM_ADMIN',
            }),
          },
          question: {
            findFirst: jest.fn().mockResolvedValue({
              id: 200,
              uuid: 'pq-200',
              templateId: 20,
              template: {
                id: 20,
                subjectDictionaryId: 3,
                ownerType: 'PLATFORM',
                isDeleted: false,
                status,
              },
            }),
          },
          $transaction: jest.fn((cb: any) => cb(tx)),
        };
        return { service: new PlatformQuestionsService(prisma), tx };
      };

      const blocked = makePlatformQuestionService('READY', 5);
      await expect(
        blocked.service.deleteQuestion('plat-1', 'pq-200'),
      ).rejects.toThrow(BadRequestException);
      expect(blocked.tx.question.update).not.toHaveBeenCalled();

      const allowed = makePlatformQuestionService('READY', 6);
      const res = await allowed.service.deleteQuestion('plat-1', 'pq-200');
      expect(res.message).toContain('تم حذف السؤال');
      expect(allowed.tx.question.update).toHaveBeenCalledTimes(1);
    });
  });
});
