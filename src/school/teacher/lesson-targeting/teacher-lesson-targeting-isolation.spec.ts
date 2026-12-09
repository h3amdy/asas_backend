/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call */
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { TeacherLessonTargetingService } from './teacher-lesson-targeting.service';

describe('SEC-ISO-04 & SEC-TCH-01: TeacherLessonTargetingService isolation & ownership', () => {
  function createSetup(options?: {
    slotFound?: boolean;
    assignedSectionIds?: number[];
    ownsTemplateSubject?: boolean;
  }) {
    const assignedSectionIds = options?.assignedSectionIds ?? [20];
    const ownsTemplateSubject = options?.ownsTemplateSubject ?? true;

    const tx = {
      lesson: {
        create: jest.fn().mockResolvedValue({ id: 500, uuid: 'lesson-uuid' }),
        update: jest.fn().mockResolvedValue({ id: 500, uuid: 'lesson-uuid' }),
      },
      lessonTarget: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn().mockResolvedValue({ id: 700, sectionId: 20 }),
        deleteMany: jest.fn(),
      },
      lessonTimetableSlot: {
        create: jest.fn(),
        deleteMany: jest.fn(),
      },
      timetableSlot: {
        findFirst: jest
          .fn()
          .mockResolvedValue(
            options?.slotFound ? { id: 88, uuid: 'slot-valid' } : null,
          ),
      },
      lessonDeliveryLog: {
        create: jest.fn(),
      },
    };

    const prisma: any = {
      user: {
        findFirst: jest.fn().mockResolvedValue({
          id: 1,
          uuid: 'teacher-user-1',
          teacher: { userId: 10 },
        }),
      },
      subject: {
        findFirst: jest.fn().mockResolvedValue({ id: 30, uuid: 'subj-uuid' }),
      },
      subjectSectionTeacher: {
        findFirst: jest.fn().mockResolvedValue(
          ownsTemplateSubject ? { id: 99 } : null,
        ),
        findMany: jest.fn().mockResolvedValue(
          assignedSectionIds.map((id) => ({ subjectSection: { sectionId: id } })),
        ),
      },
      section: {
        findFirst: jest.fn().mockResolvedValue({ id: 20, uuid: 'sec-20' }),
        findMany: jest.fn().mockResolvedValue([{ id: 20, uuid: 'sec-20' }]),
      },
      subjectSection: {
        findFirst: jest.fn().mockResolvedValue({ id: 200 }),
      },
      year: {
        findFirst: jest.fn().mockResolvedValue({
          id: 1,
          terms: [{ id: 1, startDate: null, endDate: null }],
        }),
      },
      question: {
        count: jest.fn().mockResolvedValue(5),
      },
      timetable: {
        findFirst: jest.fn().mockResolvedValue({ id: 300 }),
      },
      timetableSlot: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      lessonTemplate: {
        findFirst: jest.fn().mockResolvedValue({
          id: 400,
          uuid: 'tpl-uuid',
          schoolId: 1,
          subjectId: 30,
          status: 'READY',
          contentRevision: 2,
          questionsRevision: 3,
        }),
      },
      lessonTarget: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      lesson: {
        findFirst: jest.fn().mockResolvedValue({
          id: 500,
          uuid: 'lesson-uuid',
          status: 'READY',
          linkType: 'SLOT_COVERAGE',
          targets: [
            {
              id: 700,
              sectionId: 20,
              scheduledAt: null,
              publishedAt: null,
              section: { uuid: 'sec-20', name: 'الشعبة ب' },
            },
          ],
          timetableSlots: [],
        }),
        update: jest.fn().mockResolvedValue({ id: 500 }),
      },
      school: {
        findUnique: jest.fn().mockResolvedValue({ deliveryPolicy: 'OPEN' }),
      },
      $transaction: jest.fn().mockImplementation(async (cb: any) => cb(tx)),
    };

    const deliveryService: any = {
      deliverLesson: jest.fn(),
      cancelSchedule: jest.fn(),
    };

    const service = new TeacherLessonTargetingService(prisma, deliveryService);
    return { service, prisma, tx, deliveryService };
  }

  it('rejects foreign or unauthorized slotUuid in saveTargeting and verifies full tenant scope', async () => {
    const { service, tx } = createSetup({ slotFound: false });

    await expect(
      service.saveTargeting(1, 'teacher-user-1', 'tpl-uuid', {
        linkType: 'SLOT_COVERAGE',
        sectionUuids: ['sec-20'],
        slotAssignments: [
          { slotUuid: 'foreign-school-slot', sectionUuid: 'sec-20' },
        ],
      } as any),
    ).rejects.toThrow(ForbiddenException);

    expect(tx.timetableSlot.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          uuid: 'foreign-school-slot',
          isDeleted: false,
          timetable: expect.objectContaining({
            sectionId: 20,
            status: 'PUBLISHED',
            section: { grade: { schoolId: 1, isDeleted: false } },
          }),
          subjectSection: expect.objectContaining({
            subjectId: 30,
            sectionId: 20,
          }),
        }),
      }),
    );
    expect(tx.lessonTimetableSlot.create).not.toHaveBeenCalled();
  });

  it('rejects targeting sections not assigned to the teacher (SEC-TCH-01)', async () => {
    const { service, tx } = createSetup({ assignedSectionIds: [] });

    await expect(
      service.saveTargeting(1, 'teacher-user-1', 'tpl-uuid', {
        linkType: 'GENERAL',
        sectionUuids: ['sec-20'],
      } as any),
    ).rejects.toThrow(ForbiddenException);

    expect(tx.lessonTarget.create).not.toHaveBeenCalled();
  });

  it('rejects publishLesson, cancelSchedule, getTargeting, and getDeliveryStatus if teacher does not own subject', async () => {
    const { service, deliveryService } = createSetup({ ownsTemplateSubject: false });

    await expect(
      service.publishLesson(1, 'teacher-user-1', 'tpl-uuid'),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      service.cancelSchedule(1, 'teacher-user-1', 'tpl-uuid'),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      service.getTargeting(1, 'teacher-user-1', 'tpl-uuid'),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      service.getDeliveryStatus(1, 'teacher-user-1', 'tpl-uuid'),
    ).rejects.toThrow(ForbiddenException);

    expect(deliveryService.deliverLesson).not.toHaveBeenCalled();
    expect(deliveryService.cancelSchedule).not.toHaveBeenCalled();
  });

  it('filters lessonTimetableSlots by schoolId and excludes ARCHIVED in getTimetableSlotsForSection', async () => {
    const { service, prisma } = createSetup();

    await service.getTimetableSlotsForSection(1, 'teacher-user-1', 'subj-uuid', 'sec-20');

    expect(prisma.timetableSlot.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.objectContaining({
          lessonTimetableSlots: expect.objectContaining({
            where: {
              lesson: {
                schoolId: 1,
                isDeleted: false,
                status: { not: 'ARCHIVED' },
              },
            },
          }),
        }),
      }),
    );
  });

  it('excludes ARCHIVED lessons returned in slot.lessonTimetableSlots from coverage', async () => {
    const { service, prisma } = createSetup();
    const weekDate = new Date('2026-09-06T00:00:00.000Z');
    prisma.timetableSlot.findMany.mockResolvedValue([
      {
        uuid: 'slot-1',
        weekday: 1,
        lessonNumber: 1,
        lessonTimetableSlots: [
          {
            weekDate,
            lesson: {
              uuid: 'lesson-archived',
              isDeleted: false,
              status: 'ARCHIVED',
              template: { title: 'درس مؤرشف' },
            },
          },
          {
            weekDate,
            lesson: {
              uuid: 'lesson-active',
              isDeleted: false,
              status: 'PUBLISHED',
              template: { title: 'درس نشط' },
            },
          },
        ],
      },
    ]);

    const result = await service.getTimetableSlotsForSection(
      1,
      'teacher-user-1',
      'subj-uuid',
      'sec-20',
    );

    expect(result.coverage).toEqual([
      {
        slotUuid: 'slot-1',
        weekDate,
        coveredByLessonTitle: 'درس نشط',
        coveredByLessonUuid: 'lesson-active',
      },
    ]);
  });

  describe('DEC-027: Multi-teacher per-teacher targeting & publishing isolation', () => {
    it('scopes saveTargeting, getTargeting, publishLesson, cancelSchedule, and getDeliveryStatus by teacherId and non-ARCHIVED status', async () => {
      const { service, prisma, deliveryService } = createSetup();
      prisma.lesson.findFirst.mockResolvedValueOnce(null); // saveTargeting: no existing for teacher B

      await service.saveTargeting(1, 'teacher-user-1', 'tpl-uuid', {
        linkType: 'ADDITIONAL',
        sectionUuids: ['sec-20'],
      } as any);

      expect(prisma.lesson.findFirst).toHaveBeenCalledWith({
        where: {
          templateId: 400,
          teacherId: 10,
          schoolId: 1,
          isDeleted: false,
          status: { not: 'ARCHIVED' },
        },
      });

      await service.getTargeting(1, 'teacher-user-1', 'tpl-uuid');
      expect(prisma.lesson.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            templateId: 400,
            teacherId: 10,
            schoolId: 1,
            isDeleted: false,
            status: { not: 'ARCHIVED' },
          },
        }),
      );

      deliveryService.deliverLesson.mockResolvedValue({ status: 'PUBLISHED' });
      await service.publishLesson(1, 'teacher-user-1', 'tpl-uuid');
      expect(deliveryService.deliverLesson).toHaveBeenCalledWith(
        expect.objectContaining({ lessonId: 500, actorUserId: 1 }),
      );

      deliveryService.cancelSchedule.mockResolvedValue({ status: 'READY' });
      await service.cancelSchedule(1, 'teacher-user-1', 'tpl-uuid');
      expect(deliveryService.cancelSchedule).toHaveBeenCalledWith({
        lessonId: 500,
        actorUserId: 1,
      });

      await service.getDeliveryStatus(1, 'teacher-user-1', 'tpl-uuid');
      expect(prisma.lesson.findFirst).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: {
            templateId: 400,
            teacherId: 10,
            schoolId: 1,
            isDeleted: false,
            status: { not: 'ARCHIVED' },
          },
        }),
      );
    });

    it('rejects saveTargeting with ConflictException when a section is already covered by a colleague', async () => {
      const { service, prisma, tx } = createSetup();
      prisma.lesson.findFirst.mockResolvedValueOnce(null);
      tx.lessonTarget.findMany.mockResolvedValueOnce([
        {
          section: { id: 20, uuid: 'sec-20', name: 'الشعبة أ' },
          lesson: {
            status: 'PUBLISHED',
            teacher: { user: { name: 'أحمد', displayName: 'أ. أحمد' } },
          },
        },
      ]);

      await expect(
        service.saveTargeting(1, 'teacher-user-1', 'tpl-uuid', {
          linkType: 'ADDITIONAL',
          sectionUuids: ['sec-20'],
        } as any),
      ).rejects.toThrow(ConflictException);

      expect(tx.lesson.create).not.toHaveBeenCalled();
      expect(tx.lessonTarget.create).not.toHaveBeenCalled();
    });

    it('rejects publishLesson with ConflictException if a colleague covered the section before publish', async () => {
      const { service, prisma, deliveryService } = createSetup();
      prisma.lessonTarget.findMany.mockResolvedValueOnce([
        {
          section: { id: 20, uuid: 'sec-20', name: 'الشعبة أ' },
          lesson: {
            status: 'PUBLISHED',
            teacher: { user: { name: 'أحمد', displayName: null } },
          },
        },
      ]);

      await expect(
        service.publishLesson(1, 'teacher-user-1', 'tpl-uuid'),
      ).rejects.toThrow(ConflictException);
      expect(deliveryService.deliverLesson).not.toHaveBeenCalled();
    });

    it('returns idempotent snapshot when publishLesson is retried after lesson is already PUBLISHED', async () => {
      const { service, prisma, deliveryService } = createSetup();
      const publishedAt = new Date('2026-12-09T08:00:00.000Z');
      prisma.lesson.findFirst.mockResolvedValueOnce({
        id: 500,
        uuid: 'lesson-uuid',
        status: 'PUBLISHED',
        deliveryMethod: 'OPEN',
        targets: [
          {
            id: 700,
            sectionId: 20,
            publishedAt,
            scheduledAt: null,
            section: { uuid: 'sec-20', name: 'الشعبة ب' },
          },
        ],
      });

      const res = await service.publishLesson(1, 'teacher-user-1', 'tpl-uuid');

      expect(deliveryService.deliverLesson).not.toHaveBeenCalled();
      expect(res).toEqual({
        uuid: 'lesson-uuid',
        status: 'PUBLISHED',
        deliveryMethod: 'OPEN',
        alreadyDelivered: true,
        summary: { publishedNow: 1, scheduledForLater: 0 },
        targets: [
          {
            sectionUuid: 'sec-20',
            sectionName: 'الشعبة ب',
            publishedAt: publishedAt.toISOString(),
            scheduledAt: null,
          },
        ],
      });
    });

    it('rejects publishLesson with ForbiddenException if section assignment was revoked after saveTargeting', async () => {
      const { service, prisma, deliveryService } = createSetup();
      prisma.subjectSectionTeacher.findMany.mockResolvedValueOnce([]);

      await expect(
        service.publishLesson(1, 'teacher-user-1', 'tpl-uuid'),
      ).rejects.toThrow(ForbiddenException);
      expect(deliveryService.deliverLesson).not.toHaveBeenCalled();
    });

    it('acknowledgeColleagueEdit pins to seen revisions and flags newer unseen edits', async () => {
      const { service, prisma } = createSetup();
      prisma.lesson.findFirst.mockResolvedValueOnce({
        id: 500,
        uuid: 'lesson-uuid',
        acknowledgedContentRevision: 1,
        acknowledgedQuestionsRevision: 1,
      });

      const res = await service.acknowledgeColleagueEdit(
        1,
        'teacher-user-1',
        'tpl-uuid',
        { seenContentRevision: 1, seenQuestionsRevision: 2 },
      );

      expect(prisma.lesson.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            templateId: 400,
            teacherId: 10,
            schoolId: 1,
            isDeleted: false,
            status: { in: ['PUBLISHED', 'SCHEDULED'] },
          },
        }),
      );
      expect(prisma.lesson.update).toHaveBeenCalledWith({
        where: { id: 500 },
        data: {
          acknowledgedContentRevision: 1,
          acknowledgedQuestionsRevision: 2,
        },
      });
      expect(res).toEqual({
        lessonUuid: 'lesson-uuid',
        acknowledgedContentRevision: 1,
        acknowledgedQuestionsRevision: 2,
        currentContentRevision: 2,
        currentQuestionsRevision: 3,
        hasNewerUnseenChanges: true,
      });
    });

    it('rejects saveTargeting with BadRequestException when sectionUuids is empty', async () => {
      const { service } = createSetup();

      await expect(
        service.saveTargeting(1, 'teacher-user-1', 'tpl-uuid', {
          linkType: 'ADDITIONAL' as any,
          sectionUuids: [],
        }),
      ).rejects.toThrow(BadRequestException);
    });
  });
});
