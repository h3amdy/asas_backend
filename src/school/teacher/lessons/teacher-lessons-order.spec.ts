/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return */
import { TeacherLessonsService } from './teacher-lessons.service';

jest.mock('../../common/helpers/lesson-revision.helper', () => ({
  bumpContentRevision: jest.fn().mockResolvedValue(undefined),
  bumpQuestionsRevision: jest.fn().mockResolvedValue(undefined),
  touchRelatedLessons: jest.fn().mockResolvedValue(undefined),
}));

describe('TeacherLessonsService — OrderIndex Conflict Auto-Resolution (TUX-024)', () => {
  function createHarness() {
    const units = [
      { id: 1, uuid: 'unit-1', subjectId: 10, isDeleted: false },
      { id: 2, uuid: 'unit-2', subjectId: 10, isDeleted: false },
    ];
    const lessonTemplates: Array<any> = [
      {
        id: 102,
        uuid: 'lesson-102',
        subjectId: 10,
        unitId: 1,
        orderIndex: 2,
        title: 'الدرس المتبقي بعد حذف 1',
        status: 'DRAFT',
        coverMediaAssetId: null,
        isDeleted: false,
      },
      {
        id: 201,
        uuid: 'lesson-201',
        subjectId: 10,
        unitId: 2,
        orderIndex: 1,
        title: 'درس 1 في وحدة 2',
        status: 'DRAFT',
        coverMediaAssetId: null,
        isDeleted: false,
      },
      {
        id: 202,
        uuid: 'lesson-202',
        subjectId: 10,
        unitId: 2,
        orderIndex: 2,
        title: 'درس 2 في وحدة 2',
        status: 'DRAFT',
        coverMediaAssetId: null,
        isDeleted: false,
      },
    ];
    let nextId = 300;
    const orderHistory: Array<{ id: number; orderIndex: number }> = [];

    const tx: any = {
      unit: {
        findFirst: jest.fn(({ where }: any) =>
          Promise.resolve(
            units.find(
              (u) =>
                u.uuid === where.uuid &&
                u.subjectId === where.subjectId &&
                u.isDeleted === false,
            ) ?? null,
          ),
        ),
      },
      lessonTemplate: {
        aggregate: jest.fn(({ where }: any) => {
          const matched = lessonTemplates.filter(
            (l) =>
              l.unitId === where.unitId &&
              l.isDeleted === false &&
              (!where.id?.not || l.id !== where.id.not),
          );
          const max = matched.reduce(
            (acc, l) => (l.orderIndex > acc ? l.orderIndex : acc),
            0,
          );
          return Promise.resolve({
            _max: { orderIndex: matched.length > 0 ? max : null },
          });
        }),
        findFirst: jest.fn(({ where }: any) =>
          Promise.resolve(
            lessonTemplates.find(
              (l) =>
                (!where.uuid || l.uuid === where.uuid) &&
                (!where.unitId || l.unitId === where.unitId) &&
                (where.orderIndex === undefined ||
                  l.orderIndex === where.orderIndex) &&
                l.isDeleted === false &&
                (!where.id?.not || l.id !== where.id.not),
            ) ?? null,
          ),
        ),
        findMany: jest.fn(({ where }: any) =>
          Promise.resolve(
            lessonTemplates
              .filter(
                (l) => l.unitId === where.unitId && l.isDeleted === false,
              )
              .sort((a, b) => a.orderIndex - b.orderIndex),
          ),
        ),
        create: jest.fn(({ data }: any) => {
          const created = {
            id: nextId++,
            uuid: `lesson-${nextId}`,
            ...data,
            createdAt: new Date(),
          };
          lessonTemplates.push(created);
          return Promise.resolve(created);
        }),
        update: jest.fn(({ where, data }: any) => {
          const item = lessonTemplates.find((l) => l.id === where.id);
          if (!item) throw new Error('Lesson not found');
          if (data.orderIndex !== undefined) {
            orderHistory.push({ id: item.id, orderIndex: data.orderIndex });
          }
          Object.assign(item, data);
          return Promise.resolve({ ...item, updatedAt: new Date() });
        }),
      },
    };

    const prisma: any = {
      user: {
        findFirst: jest.fn().mockResolvedValue({
          id: 5,
          uuid: 'teacher-1',
          schoolId: 1,
          teacher: { userId: 5 },
        }),
      },
      subject: {
        findFirst: jest.fn().mockResolvedValue({ id: 10, uuid: 'subj-1' }),
      },
      subjectSectionTeacher: {
        findFirst: jest.fn().mockResolvedValue({ id: 99 }),
      },
      lessonTemplate: {
        findFirst: jest.fn(({ where }: any) => {
          const found = lessonTemplates.find(
            (l) => l.uuid === where.uuid && l.isDeleted === false,
          );
          return Promise.resolve(
            found
              ? {
                  ...found,
                  unit: units.find((u) => u.id === found.unitId) ?? null,
                }
              : null,
          );
        }),
      },
      $transaction: jest.fn(async (cb: (txClient: any) => Promise<any>) => cb(tx)),
    };

    const service = new TeacherLessonsService(prisma);
    return { service, lessonTemplates, orderHistory };
  }

  it('auto-resolves colliding orderIndex (e.g. gap [2] + orderIndex: 2 -> 3) in createLesson', async () => {
    const { service } = createHarness();
    const res = await service.createLesson(1, 'teacher-1', 'subj-1', 'unit-1', {
      title: 'الدرس الثاني',
      orderIndex: 2,
    });
    expect(res.orderIndex).toBe(3);
  });

  it('assigns max + 1 when orderIndex is omitted in createLesson', async () => {
    const { service } = createHarness();
    const res = await service.createLesson(1, 'teacher-1', 'subj-1', 'unit-1', {
      title: 'درس تلقائي',
    });
    expect(res.orderIndex).toBe(3);
  });

  it('auto-assigns max + 1 in target unit when moving lesson across units without orderIndex', async () => {
    const { service } = createHarness();
    const res = await service.updateLesson(1, 'teacher-1', 'lesson-102', {
      unitUuid: 'unit-2',
    });
    expect(res.unitId).toBe(2);
    expect(res.orderIndex).toBe(3);
  });

  it('reindexes smoothly via negative temp phase when moving a lesson to an occupied orderIndex in same unit', async () => {
    const { service, lessonTemplates, orderHistory } = createHarness();
    const res = await service.updateLesson(1, 'teacher-1', 'lesson-202', {
      orderIndex: 1,
    });
    expect(res.orderIndex).toBe(1);
    const l201 = lessonTemplates.find((l) => l.id === 201);
    const l202 = lessonTemplates.find((l) => l.id === 202);
    expect(l202.orderIndex).toBe(1);
    expect(l201.orderIndex).toBe(2);
    expect(orderHistory.some((h) => h.orderIndex < 0)).toBe(true);
  });
});

