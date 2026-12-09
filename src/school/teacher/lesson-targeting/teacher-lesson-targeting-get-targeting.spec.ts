/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call */
import { ForbiddenException } from '@nestjs/common';
import { TeacherLessonTargetingService } from './teacher-lesson-targeting.service';

describe('TeacherLessonTargetingService.getTargeting — filter cleared/invalid slots read-only', () => {
  function makeTimetableSlotEntry(overrides?: {
    uuid?: string;
    weekday?: number;
    lessonNumber?: number;
    weekDate?: Date;
    isDeleted?: boolean;
    subjectSectionId?: number | null;
    subjectId?: number;
    subjectSectionSectionId?: number;
    subjectSectionDeleted?: boolean;
    timetableSectionId?: number;
    timetableStatus?: string;
    timetableDeleted?: boolean;
    sectionDeleted?: boolean;
    gradeSchoolId?: number;
    gradeDeleted?: boolean;
    targetSectionId?: number;
    targetSectionUuid?: string;
  }) {
    const o = overrides ?? {};
    const subjectSectionId =
      'subjectSectionId' in o ? o.subjectSectionId : 200;
    const sectionId = o.timetableSectionId ?? 20;

    return {
      weekDate: o.weekDate ?? new Date('2026-12-08T00:00:00.000Z'),
      timetableSlot: {
        uuid: o.uuid ?? 'slot-valid',
        weekday: o.weekday ?? 5,
        lessonNumber: o.lessonNumber ?? 1,
        isDeleted: o.isDeleted ?? false,
        subjectSectionId,
        timetable: {
          sectionId,
          status: o.timetableStatus ?? 'PUBLISHED',
          isDeleted: o.timetableDeleted ?? false,
          section: {
            isDeleted: o.sectionDeleted ?? false,
            grade: {
              schoolId: o.gradeSchoolId ?? 1,
              isDeleted: o.gradeDeleted ?? false,
            },
          },
        },
        subjectSection:
          subjectSectionId == null
            ? null
            : {
                subjectId: o.subjectId ?? 30,
                sectionId: o.subjectSectionSectionId ?? sectionId,
                isDeleted: o.subjectSectionDeleted ?? false,
              },
      },
      target: {
        sectionId: o.targetSectionId ?? sectionId,
        section: { uuid: o.targetSectionUuid ?? 'sec-20' },
      },
    };
  }

  function createSetup(options?: {
    lessonStatus?: string;
    timetableSlots?: any[];
    targets?: any[];
  }) {
    const prisma: any = {
      user: {
        findFirst: jest.fn().mockResolvedValue({
          id: 1,
          uuid: 'teacher-user-1',
          teacher: { userId: 10 },
        }),
      },
      subjectSectionTeacher: {
        findFirst: jest.fn().mockResolvedValue({ id: 99 }),
      },
      lessonTemplate: {
        findFirst: jest.fn().mockResolvedValue({
          id: 400,
          uuid: 'tpl-uuid',
          schoolId: 1,
          subjectId: 30,
          status: 'READY',
        }),
      },
      lesson: {
        findFirst: jest.fn().mockResolvedValue({
          id: 10,
          uuid: 'lesson-uuid',
          status: options?.lessonStatus ?? 'READY',
          deliveryMethod: 'SCHEDULED',
          linkType: 'SLOT_COVERAGE',
          targets: options?.targets ?? [
            {
              sectionId: 20,
              scheduledAt: null,
              publishedAt: null,
              section: { id: 20, uuid: 'sec-20', name: 'أ' },
            },
          ],
          timetableSlots: options?.timetableSlots ?? [],
        }),
        update: jest.fn(),
        deleteMany: jest.fn(),
      },
      lessonTimetableSlot: {
        deleteMany: jest.fn(),
        updateMany: jest.fn(),
        create: jest.fn(),
      },
      $transaction: jest.fn(),
    };

    const deliveryService: any = {
      deliverLesson: jest.fn(),
      cancelSchedule: jest.fn(),
    };

    const service = new TeacherLessonTargetingService(prisma, deliveryService);
    return { service, prisma };
  }

  it('اختبار 3: excludes cleared slots (subjectSectionId = null) across weeks 15 & 16 without touching historical records', async () => {
    const { service, prisma } = createSetup({
      timetableSlots: [
        makeTimetableSlotEntry({
          uuid: 'slot-cleared-sun',
          weekday: 1,
          lessonNumber: 1,
          subjectSectionId: null,
          weekDate: new Date('2026-12-08T00:00:00.000Z'),
        }),
        makeTimetableSlotEntry({
          uuid: 'slot-cleared-sun',
          weekday: 1,
          lessonNumber: 1,
          subjectSectionId: null,
          weekDate: new Date('2026-12-15T00:00:00.000Z'),
        }),
      ],
    });

    const result = await service.getTargeting(1, 'teacher-user-1', 'tpl-uuid');

    expect(result.assignedSlots).toEqual([]);
    expect(result.excludedInvalidSlotsCount).toBe(2);
    expect(prisma.lessonTimetableSlot.deleteMany).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('اختبار 1 (pre-publish READY): excludes cleared slot while keeping valid slot for the same subject and section', async () => {
    const weekDate = new Date('2026-09-01T00:00:00.000Z');
    const { service } = createSetup({
      lessonStatus: 'READY',
      timetableSlots: [
        makeTimetableSlotEntry({
          uuid: 'slot-cleared-sat',
          weekday: 0,
          lessonNumber: 1,
          subjectSectionId: null,
          weekDate,
        }),
        makeTimetableSlotEntry({
          uuid: 'slot-valid-thu',
          weekday: 5,
          lessonNumber: 1,
          subjectSectionId: 200,
          weekDate,
        }),
      ],
    });

    const result = await service.getTargeting(1, 'teacher-user-1', 'tpl-uuid');

    expect(result.assignedSlots).toEqual([
      {
        slotUuid: 'slot-valid-thu',
        sectionUuid: 'sec-20',
        weekday: 5,
        lessonNumber: 1,
        weekDate,
      },
    ]);
    expect(result.excludedInvalidSlotsCount).toBe(1);
  });

  it('اختبار 2: retains valid Thursday slot with zero exclusions', async () => {
    const weekDate = new Date('2026-12-08T00:00:00.000Z');
    const { service } = createSetup({
      lessonStatus: 'SCHEDULED',
      timetableSlots: [
        makeTimetableSlotEntry({
          uuid: 'slot-valid-thu',
          weekday: 5,
          lessonNumber: 1,
          weekDate,
        }),
      ],
    });

    const result = await service.getTargeting(1, 'teacher-user-1', 'tpl-uuid');

    expect(result.assignedSlots).toHaveLength(1);
    expect(result.assignedSlots[0].slotUuid).toBe('slot-valid-thu');
    expect(result.excludedInvalidSlotsCount).toBe(0);
  });

  it('excludes slots changed to another subject, deleted slots, draft timetables, or mismatched sections', async () => {
    const { service } = createSetup({
      timetableSlots: [
        makeTimetableSlotEntry({ uuid: 'other-subj', subjectId: 999 }),
        makeTimetableSlotEntry({ uuid: 'deleted-slot', isDeleted: true }),
        makeTimetableSlotEntry({ uuid: 'draft-tt', timetableStatus: 'DRAFT' }),
        makeTimetableSlotEntry({
          uuid: 'wrong-sec',
          subjectSectionSectionId: 21,
          timetableSectionId: 21,
          targetSectionId: 20,
        }),
        makeTimetableSlotEntry({ uuid: 'ok-slot', weekday: 4, lessonNumber: 2 }),
      ],
    });

    const result = await service.getTargeting(1, 'teacher-user-1', 'tpl-uuid');

    expect(result.assignedSlots.map((s) => s.slotUuid)).toEqual(['ok-slot']);
    expect(result.excludedInvalidSlotsCount).toBe(4);
  });

  it('preserves full historical slots on PUBLISHED lessons even if a slot was later cleared (DEC-020 §10.1)', async () => {
    const weekDate = new Date('2026-09-01T00:00:00.000Z');
    const { service, prisma } = createSetup({
      lessonStatus: 'PUBLISHED',
      timetableSlots: [
        makeTimetableSlotEntry({
          uuid: 'slot-cleared-sat',
          weekday: 0,
          lessonNumber: 1,
          subjectSectionId: null,
          weekDate,
        }),
        makeTimetableSlotEntry({
          uuid: 'slot-valid-thu',
          weekday: 5,
          lessonNumber: 1,
          weekDate,
        }),
      ],
    });

    const result = await service.getTargeting(1, 'teacher-user-1', 'tpl-uuid');

    expect(result.status).toBe('PUBLISHED');
    expect(result.assignedSlots.map((s) => s.slotUuid)).toEqual([
      'slot-cleared-sat',
      'slot-valid-thu',
    ]);
    expect(result.excludedInvalidSlotsCount).toBe(0);
    expect(prisma.lesson.update).not.toHaveBeenCalled();
    expect(prisma.lesson.deleteMany).not.toHaveBeenCalled();
    expect(prisma.lessonTimetableSlot.deleteMany).not.toHaveBeenCalled();
    expect(prisma.lessonTimetableSlot.updateMany).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('preserves full historical slots on ARCHIVED lessons (DEC-020 §10.1)', async () => {
    const { service, prisma } = createSetup({
      lessonStatus: 'ARCHIVED',
      timetableSlots: [
        makeTimetableSlotEntry({ uuid: 'slot-old-cleared', subjectSectionId: null }),
      ],
    });

    const result = await service.getTargeting(1, 'teacher-user-1', 'tpl-uuid');

    expect(result.status).toBe('ARCHIVED');
    expect(result.assignedSlots.map((s) => s.slotUuid)).toEqual([
      'slot-old-cleared',
    ]);
    expect(result.excludedInvalidSlotsCount).toBe(0);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rejects direct API saveTargeting when submitting a cleared timetable slot UUID', async () => {
    const tx: any = {
      lesson: {
        create: jest.fn().mockResolvedValue({ id: 10, uuid: 'lesson-10' }),
        update: jest.fn(),
      },
      lessonTarget: {
        create: jest.fn().mockResolvedValue({ id: 13, sectionId: 20 }),
        deleteMany: jest.fn(),
      },
      lessonTimetableSlot: {
        create: jest.fn(),
        deleteMany: jest.fn(),
      },
      timetableSlot: {
        findFirst: jest.fn().mockResolvedValue(null),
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
      subjectSectionTeacher: {
        findFirst: jest.fn().mockResolvedValue({ id: 99 }),
        findMany: jest
          .fn()
          .mockResolvedValue([{ subjectSection: { sectionId: 20 } }]),
      },
      lessonTemplate: {
        findFirst: jest.fn().mockResolvedValue({
          id: 400,
          uuid: 'tpl-uuid',
          schoolId: 1,
          subjectId: 30,
          status: 'READY',
        }),
      },
      year: {
        findFirst: jest.fn().mockResolvedValue({
          id: 1,
          terms: [{ id: 1, startDate: null, endDate: null }],
        }),
      },
      section: {
        findMany: jest.fn().mockResolvedValue([{ id: 20, uuid: 'sec-20' }]),
      },
      question: {
        count: jest.fn().mockResolvedValue(5),
      },
      lesson: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      $transaction: jest.fn().mockImplementation(async (cb: any) => cb(tx)),
    };

    const service = new TeacherLessonTargetingService(prisma, {} as any);

    await expect(
      service.saveTargeting(1, 'teacher-user-1', 'tpl-uuid', {
        linkType: 'SLOT_COVERAGE',
        sectionUuids: ['sec-20'],
        slotAssignments: [
          {
            slotUuid: 'slot-cleared-sun',
            sectionUuid: 'sec-20',
            weekDate: '2026-12-08',
          },
        ],
      } as any),
    ).rejects.toThrow(
      new ForbiddenException(
        'الحصة الدراسية غير صالحة أو لا تتبع لهذه المادة والشعبة',
      ),
    );

    expect(tx.timetableSlot.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          uuid: 'slot-cleared-sun',
          isDeleted: false,
          subjectSection: expect.objectContaining({
            subjectId: 30,
            sectionId: 20,
            isDeleted: false,
          }),
        }),
      }),
    );
    expect(tx.lessonTimetableSlot.create).not.toHaveBeenCalled();
  });
});

