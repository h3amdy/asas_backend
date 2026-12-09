/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return */
import { BadRequestException } from '@nestjs/common';
import { TeacherLessonsService } from './teacher-lessons.service';
import {
  bumpContentRevision,
  bumpQuestionsRevision,
} from '../../common/helpers/lesson-revision.helper';

describe('DEC-027: Multi-teacher lessons visibility, DRAFT guard, and shared edit transparency', () => {
  function createServiceSetup(options?: {
    currentUserId?: number;
    currentTeacherId?: number;
    templateStatus?: string;
    units?: any[];
    publishedOrScheduledCount?: number;
    colleagueActiveCount?: number;
  }) {
    const currentUserId = options?.currentUserId ?? 2;
    const currentTeacherId = options?.currentTeacherId ?? 20;
    const templateStatus = options?.templateStatus ?? 'READY';

    const tx: any = {
      $queryRaw: jest.fn().mockResolvedValue([{ status: templateStatus }]),
      lessonContentBlock: {
        count: jest.fn().mockResolvedValue(1),
      },
      question: {
        count: jest.fn().mockResolvedValue(5),
      },
      lesson: {
        count: jest
          .fn()
          .mockResolvedValueOnce(options?.publishedOrScheduledCount ?? 0)
          .mockResolvedValueOnce(options?.colleagueActiveCount ?? 0),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      lessonTemplate: {
        update: jest.fn().mockResolvedValue({
          id: 400,
          uuid: 'tpl-1',
          status: 'DRAFT',
          updatedAt: new Date(),
        }),
      },
    };

    const prisma: any = {
      user: {
        findFirst: jest.fn().mockResolvedValue({
          id: currentUserId,
          uuid: 'user-uuid',
          teacher: { userId: currentTeacherId },
        }),
      },
      subject: {
        findFirst: jest.fn().mockResolvedValue({ id: 30, uuid: 'subj-1' }),
      },
      subjectSectionTeacher: {
        findFirst: jest.fn().mockResolvedValue({ id: 99 }),
      },
      lessonTemplate: {
        findFirst: jest.fn().mockResolvedValue({
          id: 400,
          uuid: 'tpl-1',
          schoolId: 1,
          subjectId: 30,
          status: templateStatus,
          unit: { id: 1 },
        }),
      },
      unit: {
        findMany: jest.fn().mockResolvedValue(options?.units ?? []),
      },
      $transaction: jest.fn().mockImplementation(async (cb: any) => cb(tx)),
    };

    const service = new TeacherLessonsService(prisma);
    return { service, prisma, tx };
  }

  it('derives lesson status from current teacher only and surfaces colleagueDeliveries & colleagueEditNotice', async () => {
    const editedAt = new Date('2026-12-09T09:00:00.000Z');
    const { service } = createServiceSetup({
      currentUserId: 2,
      currentTeacherId: 20,
      units: [
        {
          id: 1,
          uuid: 'u-1',
          title: 'الوحدة الأولى',
          orderIndex: 1,
          description: null,
          lessonTemplates: [
            {
              id: 400,
              uuid: 'tpl-1',
              title: 'الدرس الأول',
              orderIndex: 1,
              status: 'READY',
              coverMediaAssetId: null,
              contentRevision: 3,
              questionsRevision: 2,
              lastEditedByUserId: 1,
              lastEditedAt: editedAt,
              lastEditScope: 'CONTENT',
              lastEditedByUser: {
                id: 1,
                name: 'أحمد',
                displayName: 'أ. أحمد',
              },
              _count: { contentBlocks: 2, questions: 5 },
              contentBlocks: [{ _count: { items: 3 } }],
              distributionsAsTarget: [],
              lessons: [
                {
                  uuid: 'lesson-a',
                  teacherId: 10,
                  status: 'PUBLISHED',
                  acknowledgedContentRevision: 3,
                  acknowledgedQuestionsRevision: 2,
                  teacher: {
                    user: { name: 'أحمد', displayName: 'أ. أحمد' },
                  },
                  targets: [
                    {
                      publishedAt: new Date(),
                      scheduledAt: null,
                      section: { uuid: 'sec-a', name: 'الشعبة أ' },
                    },
                  ],
                },
                {
                  uuid: 'lesson-b',
                  teacherId: 20,
                  status: 'READY',
                  acknowledgedContentRevision: 2,
                  acknowledgedQuestionsRevision: 2,
                  teacher: {
                    user: { name: 'سارة', displayName: 'أ. سارة' },
                  },
                  targets: [
                    {
                      publishedAt: null,
                      scheduledAt: null,
                      section: { uuid: 'sec-b', name: 'الشعبة ب' },
                    },
                  ],
                },
              ],
            },
            {
              id: 401,
              uuid: 'tpl-2',
              title: 'الدرس الثاني',
              orderIndex: 2,
              status: 'READY',
              coverMediaAssetId: null,
              contentRevision: 4,
              questionsRevision: 3,
              lastEditedByUserId: 1,
              lastEditedAt: editedAt,
              lastEditScope: 'QUESTIONS',
              lastEditedByUser: {
                id: 1,
                name: 'أحمد',
                displayName: 'أ. أحمد',
              },
              _count: { contentBlocks: 1, questions: 5 },
              contentBlocks: [{ _count: { items: 1 } }],
              distributionsAsTarget: [],
              lessons: [
                {
                  uuid: 'lesson-b2',
                  teacherId: 20,
                  status: 'PUBLISHED',
                  acknowledgedContentRevision: 4,
                  acknowledgedQuestionsRevision: 1,
                  teacher: {
                    user: { name: 'سارة', displayName: 'أ. سارة' },
                  },
                  targets: [],
                },
              ],
            },
          ],
        },
      ],
    });

    const result = await service.getLessonsByUnits(1, 'user-uuid', 'subj-1');
    const [lesson1, lesson2] = result.units[0].lessons;

    // الدرس 1: منشور عند أ. أحمد، لكن عند أ. سارة ما زال READY ولا يزال بإمكانها نشره لطلابها
    expect(lesson1.status).toBe('READY');
    expect(lesson1.colleagueDeliveries).toEqual([
      {
        teacherName: 'أ. أحمد',
        status: 'PUBLISHED',
        sections: [
          {
            uuid: 'sec-a',
            name: 'الشعبة أ',
            isPublished: true,
            isScheduled: false,
          },
        ],
      },
    ]);
    expect(lesson1.lastEdit).toEqual({
      editorName: 'أ. أحمد',
      editedAt,
      scope: 'CONTENT',
      isByMe: false,
    });
    // أ. سارة لم تنشر الدرس 1 بعد (READY) فلا تحتاج تنبيه "بعد نشرك له"
    expect(lesson1.colleagueEditNotice).toBeNull();

    // الدرس 2: منشور عند أ. سارة، وعدّل أ. أحمد الأسئلة بعد نشرها
    expect(lesson2.status).toBe('PUBLISHED');
    expect(lesson2.colleagueEditNotice).toEqual({
      editorName: 'أ. أحمد',
      editedAt,
      contentChanged: false,
      questionsChanged: true,
      contentRevision: 4,
      questionsRevision: 3,
    });
  });

  it('shows system/platform update notice when lastEditedByUserId is null and revision advanced', async () => {
    const editedAt = new Date('2026-12-09T10:00:00.000Z');
    const { service } = createServiceSetup({
      currentUserId: 2,
      currentTeacherId: 20,
      units: [
        {
          id: 1,
          uuid: 'u-1',
          title: 'الوحدة الأولى',
          orderIndex: 1,
          description: null,
          lessonTemplates: [
            {
              id: 405,
              uuid: 'tpl-plat',
              title: 'درس من المنصة',
              orderIndex: 1,
              status: 'READY',
              coverMediaAssetId: null,
              contentRevision: 3,
              questionsRevision: 2,
              lastEditedByUserId: null,
              lastEditedAt: editedAt,
              lastEditScope: null,
              lastEditedByUser: null,
              _count: { contentBlocks: 1, questions: 5 },
              contentBlocks: [{ _count: { items: 1 } }],
              distributionsAsTarget: [],
              lessons: [
                {
                  uuid: 'lesson-plat',
                  teacherId: 20,
                  status: 'PUBLISHED',
                  acknowledgedContentRevision: 2,
                  acknowledgedQuestionsRevision: 2,
                  teacher: { user: { name: 'سارة', displayName: 'أ. سارة' } },
                  targets: [],
                },
              ],
            },
          ],
        },
      ],
    });

    const result = await service.getLessonsByUnits(1, 'user-uuid', 'subj-1');
    expect(result.units[0].lessons[0].colleagueEditNotice).toEqual({
      editorName: 'تحديث المنصة',
      editedAt,
      contentChanged: true,
      questionsChanged: false,
      contentRevision: 3,
      questionsRevision: 2,
    });
  });

  it('keeps colleagueEditNotice for unacknowledged questionsRevision even after current teacher subsequently edits content', async () => {
    const editedAt = new Date('2026-12-09T11:00:00.000Z');
    const { service } = createServiceSetup({
      currentUserId: 2,
      currentTeacherId: 20,
      units: [
        {
          id: 1,
          uuid: 'u-1',
          title: 'الوحدة الأولى',
          orderIndex: 1,
          description: null,
          lessonTemplates: [
            {
              id: 406,
              uuid: 'tpl-overlap',
              title: 'درس بتعديل متداخل',
              orderIndex: 1,
              status: 'READY',
              coverMediaAssetId: null,
              contentRevision: 5,
              questionsRevision: 4,
              // المعلم الحالي (userId=2) عدّل المحتوى أو العنوان بعد تعديل الزميل للأسئلة
              lastEditedByUserId: 2,
              lastEditedAt: editedAt,
              lastEditScope: 'CONTENT',
              lastEditedByUser: { id: 2, name: 'سارة', displayName: 'أ. سارة' },
              _count: { contentBlocks: 1, questions: 5 },
              contentBlocks: [{ _count: { items: 1 } }],
              distributionsAsTarget: [],
              lessons: [
                {
                  uuid: 'lesson-overlap',
                  teacherId: 20,
                  status: 'PUBLISHED',
                  acknowledgedContentRevision: 5,
                  acknowledgedQuestionsRevision: 2,
                  teacher: { user: { name: 'سارة', displayName: 'أ. سارة' } },
                  targets: [],
                },
              ],
            },
          ],
        },
      ],
    });

    const result = await service.getLessonsByUnits(1, 'user-uuid', 'subj-1');
    expect(result.units[0].lessons[0].colleagueEditNotice).toEqual({
      editorName: 'زميل آخر',
      editedAt,
      contentChanged: false,
      questionsChanged: true,
      contentRevision: 5,
      questionsRevision: 4,
    });
  });

  describe('deleteLesson transactional lock & colleague guard', () => {
    it('locks template row inside transaction and aborts when an active lesson exists', async () => {
      const { service, tx } = createServiceSetup({
        templateStatus: 'DRAFT',
      });
      tx.lesson.count = jest.fn().mockResolvedValueOnce(1);

      await expect(
        service.deleteLesson(1, 'user-uuid', 'tpl-1'),
      ).rejects.toThrow(BadRequestException);

      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(tx.lesson.count).toHaveBeenCalledWith({
        where: {
          templateId: 400,
          schoolId: 1,
          isDeleted: false,
          status: { notIn: ['ARCHIVED'] },
        },
      });
      expect(tx.lessonTemplate.update).not.toHaveBeenCalled();
    });
  });

  describe('updateStatus(DRAFT) protection', () => {
    it('blocks reverting to DRAFT when any teacher has PUBLISHED or SCHEDULED lesson (even if template status is DRAFT)', async () => {
      const { service, tx } = createServiceSetup({
        templateStatus: 'DRAFT',
        publishedOrScheduledCount: 1,
        colleagueActiveCount: 0,
      });

      await expect(
        service.updateStatus(1, 'user-uuid', 'tpl-1', { status: 'DRAFT' } as any),
      ).rejects.toThrow(BadRequestException);

      expect(tx.lesson.updateMany).not.toHaveBeenCalled();
      expect(tx.lessonTemplate.update).not.toHaveBeenCalled();
    });

    it('blocks reverting to DRAFT when a colleague has an active READY targeting on the template', async () => {
      const { service, tx } = createServiceSetup({
        templateStatus: 'READY',
        publishedOrScheduledCount: 0,
        colleagueActiveCount: 1,
      });

      await expect(
        service.updateStatus(1, 'user-uuid', 'tpl-1', { status: 'DRAFT' } as any),
      ).rejects.toThrow(BadRequestException);

      expect(tx.lesson.updateMany).not.toHaveBeenCalled();
    });

    it('soft-deletes ONLY current teacher READY lesson when reverting to DRAFT is allowed', async () => {
      const { service, tx } = createServiceSetup({
        currentTeacherId: 20,
        templateStatus: 'READY',
        publishedOrScheduledCount: 0,
        colleagueActiveCount: 0,
      });

      await service.updateStatus(1, 'user-uuid', 'tpl-1', {
        status: 'DRAFT',
      } as any);

      expect(tx.lesson.updateMany).toHaveBeenCalledWith({
        where: {
          templateId: 400,
          teacherId: 20,
          status: 'READY',
          isDeleted: false,
        },
        data: { isDeleted: true, deletedAt: expect.any(Date) },
      });
    });
  });

  describe('Shared edit transparency helpers (bumpContentRevision / bumpQuestionsRevision)', () => {
    it('records lastEditor metadata, updates editor acknowledged revision, and writes AuditLog when colleagues published', async () => {
      const tx: any = {
        lessonTemplate: {
          update: jest.fn().mockResolvedValue({
            id: 400,
            uuid: 'tpl-1',
            schoolId: 1,
            contentRevision: 5,
            questionsRevision: 2,
          }),
        },
        lesson: {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          findMany: jest.fn().mockResolvedValue([{ teacherId: 10 }]),
        },
        auditLog: {
          create: jest.fn().mockResolvedValue({ id: 1 }),
        },
      };

      await bumpContentRevision(tx, 400, {
        markLocallyModified: true,
        actorUserId: 2,
        actorTeacherId: 20,
        schoolId: 1,
      });

      expect(tx.lessonTemplate.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 400 },
          data: expect.objectContaining({
            contentRevision: { increment: 1 },
            contentModifiedLocally: true,
            lastEditedByUserId: 2,
            lastEditScope: 'CONTENT',
          }),
        }),
      );
      expect(tx.lesson.updateMany).toHaveBeenCalledWith({
        where: {
          templateId: 400,
          teacherId: 20,
          isDeleted: false,
          status: { not: 'ARCHIVED' },
        },
        data: { acknowledgedContentRevision: 5 },
      });
      expect(tx.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          actorUserId: 2,
          schoolId: 1,
          entityType: 'LESSON_TEMPLATE',
          entityId: 'tpl-1',
          action: 'SHARED_LESSON_CONTENT_EDITED',
          metadata: expect.objectContaining({
            templateId: 400,
            contentRevision: 5,
            affectedTeacherIds: [10],
          }),
        }),
      });
    });

    it('skips AuditLog when no colleague has published or scheduled the lesson', async () => {
      const tx: any = {
        lessonTemplate: {
          update: jest.fn().mockResolvedValue({
            id: 400,
            uuid: 'tpl-1',
            schoolId: 1,
            contentRevision: 1,
            questionsRevision: 4,
          }),
        },
        lesson: {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          findMany: jest.fn().mockResolvedValue([]),
        },
        auditLog: {
          create: jest.fn(),
        },
      };

      await bumpQuestionsRevision(tx, 400, {
        markLocallyModified: true,
        actorUserId: 2,
        actorTeacherId: 20,
        schoolId: 1,
      });

      expect(tx.lesson.updateMany).toHaveBeenCalledWith({
        where: {
          templateId: 400,
          teacherId: 20,
          isDeleted: false,
          status: { not: 'ARCHIVED' },
        },
        data: { acknowledgedQuestionsRevision: 4 },
      });
      expect(tx.auditLog.create).not.toHaveBeenCalled();
    });

    it('clears lastEditedByUserId to null when isPlatformSync is true', async () => {
      const tx: any = {
        lessonTemplate: {
          update: jest.fn().mockResolvedValue({
            id: 400,
            uuid: 'tpl-1',
            schoolId: 1,
            contentRevision: 6,
            questionsRevision: 2,
          }),
        },
        lesson: {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
      };

      await bumpContentRevision(tx, 400, {
        markLocallyModified: false,
        isPlatformSync: true,
      });

      expect(tx.lessonTemplate.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 400 },
          data: expect.objectContaining({
            contentRevision: { increment: 1 },
            lastEditedByUserId: null,
            lastEditScope: 'CONTENT',
          }),
        }),
      );
    });
  });
});
