/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return */
import { TeacherUnitsService } from './teacher-units.service';

describe('TeacherUnitsService — OrderIndex Conflict Auto-Resolution (TUX-024)', () => {
  function createHarness() {
    const units: Array<any> = [
      { id: 1, uuid: 'unit-1', subjectId: 10, title: 'الوحدة 1', orderIndex: 1, description: null, isDeleted: false },
      { id: 2, uuid: 'unit-2', subjectId: 10, title: 'الوحدة 2', orderIndex: 2, description: null, isDeleted: false },
    ];
    let nextId = 10;
    const orderHistory: Array<{ id: number; orderIndex: number }> = [];

    const tx: any = {
      unit: {
        aggregate: jest.fn(({ where }: any) => {
          const matched = units.filter(
            (u) => u.subjectId === where.subjectId && u.isDeleted === false,
          );
          const max = matched.reduce(
            (acc, u) => (u.orderIndex > acc ? u.orderIndex : acc),
            0,
          );
          return Promise.resolve({
            _max: { orderIndex: matched.length > 0 ? max : null },
          });
        }),
        findFirst: jest.fn(({ where }: any) =>
          Promise.resolve(
            units.find(
              (u) =>
                (!where.uuid || u.uuid === where.uuid) &&
                u.subjectId === where.subjectId &&
                (where.orderIndex === undefined ||
                  u.orderIndex === where.orderIndex) &&
                u.isDeleted === false &&
                (!where.id?.not || u.id !== where.id.not),
            ) ?? null,
          ),
        ),
        findMany: jest.fn(({ where }: any) =>
          Promise.resolve(
            units
              .filter(
                (u) => u.subjectId === where.subjectId && u.isDeleted === false,
              )
              .sort((a, b) => a.orderIndex - b.orderIndex),
          ),
        ),
        create: jest.fn(({ data }: any) => {
          const created = {
            id: nextId++,
            uuid: `unit-${nextId}`,
            ...data,
          };
          units.push(created);
          return Promise.resolve(created);
        }),
        update: jest.fn(({ where, data }: any) => {
          const item = units.find((u) => u.id === where.id);
          if (!item) throw new Error('Unit not found');
          if (data.orderIndex !== undefined) {
            orderHistory.push({ id: item.id, orderIndex: data.orderIndex });
          }
          Object.assign(item, data);
          return Promise.resolve({ ...item });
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
      unit: {
        findFirst: tx.unit.findFirst,
      },
      $transaction: jest.fn(async (cb: (txClient: any) => Promise<any>) => cb(tx)),
    };

    const service = new TeacherUnitsService(prisma);
    return { service, units, orderHistory };
  }

  it('auto-resolves colliding orderIndex in createUnit instead of throwing 409', async () => {
    const { service } = createHarness();
    const res = await service.createUnit(1, 'teacher-1', 'subj-1', {
      title: 'الوحدة الثالثة',
      orderIndex: 1,
    });
    expect(res.orderIndex).toBe(3);
  });

  it('reorders units cleanly via negative temp phase when updateUnit selects an occupied orderIndex', async () => {
    const { service, units, orderHistory } = createHarness();
    const res = await service.updateUnit(1, 'teacher-1', 'subj-1', 'unit-2', {
      orderIndex: 1,
    });
    expect(res.orderIndex).toBe(1);
    expect(units.find((u) => u.id === 2).orderIndex).toBe(1);
    expect(units.find((u) => u.id === 1).orderIndex).toBe(2);
    expect(orderHistory.some((h) => h.orderIndex < 0)).toBe(true);
  });
});

