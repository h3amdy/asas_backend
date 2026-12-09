/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call */
import { TeacherLessonTargetingService } from './teacher-lesson-targeting.service';

describe('TUX-005/014: TeacherLessonTargetingService.getAvailableSections subjectSlotsCount', () => {
  function createSetup(options: {
    assignments: Array<{
      sectionUuid: string;
      sectionName: string;
      sectionId: number;
      subjectSectionId: number;
      publishedTimetableId?: number;
    }>;
    groupedSlots?: Array<{
      timetableId: number;
      subjectSectionId: number | null;
      count: number;
    }>;
  }) {
    const groupByMock = jest.fn().mockResolvedValue(
      (options.groupedSlots ?? []).map((g) => ({
        timetableId: g.timetableId,
        subjectSectionId: g.subjectSectionId,
        _count: { _all: g.count },
      })),
    );

    const lessonTargetFindMany = jest.fn().mockResolvedValue([]);
    const lessonTemplateFindFirst = jest.fn().mockResolvedValue({ id: 900 });

    const prisma: any = {
      user: {
        findFirst: jest.fn().mockResolvedValue({
          id: 1,
          uuid: 'teacher-1',
          teacher: { userId: 10 },
        }),
      },
      subject: {
        findFirst: jest.fn().mockResolvedValue({ id: 30, uuid: 'subj-1' }),
      },
      subjectSectionTeacher: {
        findFirst: jest.fn().mockResolvedValue({ id: 99 }),
        findMany: jest.fn().mockResolvedValue(
          options.assignments.map((a) => ({
            subjectSection: {
              id: a.subjectSectionId,
              sectionId: a.sectionId,
              section: {
                uuid: a.sectionUuid,
                name: a.sectionName,
                gradeId: 5,
                grade: { displayName: 'الأول الثانوي' },
                timetables:
                  a.publishedTimetableId != null
                    ? [{ id: a.publishedTimetableId }]
                    : [],
              },
            },
          })),
        ),
      },
      timetableSlot: {
        groupBy: groupByMock,
      },
      lessonTemplate: {
        findFirst: lessonTemplateFindFirst,
      },
      lessonTarget: {
        findMany: lessonTargetFindMany,
      },
    };

    const service = new TeacherLessonTargetingService(prisma, {} as any);
    return { service, groupByMock, lessonTargetFindMany, lessonTemplateFindFirst };
  }

  it('returns accurate subjectSlotsCount across published with slots, published without subject slots, and unpublished timetable', async () => {
    const { service, groupByMock } = createSetup({
      assignments: [
        {
          sectionUuid: 'sec-a',
          sectionName: 'أ',
          sectionId: 1,
          subjectSectionId: 101,
          publishedTimetableId: 501,
        },
        {
          sectionUuid: 'sec-b',
          sectionName: 'ب',
          sectionId: 2,
          subjectSectionId: 102,
          publishedTimetableId: 502,
        },
        {
          sectionUuid: 'sec-c',
          sectionName: 'ج',
          sectionId: 3,
          subjectSectionId: 103,
        },
      ],
      groupedSlots: [
        { timetableId: 501, subjectSectionId: 101, count: 3 },
      ],
    });

    const result = await service.getAvailableSections(1, 'teacher-1', 'subj-1');

    expect(groupByMock).toHaveBeenCalledTimes(1);
    expect(result.sections).toEqual([
      expect.objectContaining({
        uuid: 'sec-a',
        hasPublishedTimetable: true,
        subjectSlotsCount: 3,
      }),
      expect.objectContaining({
        uuid: 'sec-b',
        hasPublishedTimetable: true,
        subjectSlotsCount: 0,
      }),
      expect.objectContaining({
        uuid: 'sec-c',
        hasPublishedTimetable: false,
        subjectSlotsCount: 0,
      }),
    ]);
  });

  it('does not query timetableSlot.groupBy when no section has a published timetable', async () => {
    const { service, groupByMock, lessonTargetFindMany } = createSetup({
      assignments: [
        {
          sectionUuid: 'sec-c',
          sectionName: 'ج',
          sectionId: 3,
          subjectSectionId: 103,
        },
      ],
    });

    const result = await service.getAvailableSections(1, 'teacher-1', 'subj-1');

    expect(groupByMock).not.toHaveBeenCalled();
    expect(lessonTargetFindMany).not.toHaveBeenCalled();
    expect(result.sections).toEqual([
      expect.objectContaining({
        uuid: 'sec-c',
        hasPublishedTimetable: false,
        subjectSlotsCount: 0,
        coveredByColleague: null,
      }),
    ]);
  });

  it('marks sections already covered by a colleague when lessonTemplateUuid is provided (DEC-027)', async () => {
    const { service, lessonTargetFindMany } = createSetup({
      assignments: [
        {
          sectionUuid: 'sec-a',
          sectionName: 'أ',
          sectionId: 1,
          subjectSectionId: 101,
          publishedTimetableId: 501,
        },
        {
          sectionUuid: 'sec-b',
          sectionName: 'ب',
          sectionId: 2,
          subjectSectionId: 102,
          publishedTimetableId: 502,
        },
      ],
      groupedSlots: [],
    });

    lessonTargetFindMany.mockResolvedValueOnce([
      {
        section: { id: 1, uuid: 'sec-a', name: 'أ' },
        lesson: {
          status: 'PUBLISHED',
          teacher: { user: { name: 'أحمد', displayName: 'أ. أحمد' } },
        },
      },
    ]);

    const result = await service.getAvailableSections(
      1,
      'teacher-1',
      'subj-1',
      'tpl-uuid',
    );

    expect(lessonTargetFindMany).toHaveBeenCalledTimes(1);
    expect(result.sections).toEqual([
      expect.objectContaining({
        uuid: 'sec-a',
        coveredByColleague: { teacherName: 'أ. أحمد', status: 'PUBLISHED' },
      }),
      expect.objectContaining({
        uuid: 'sec-b',
        coveredByColleague: null,
      }),
    ]);
  });
});

