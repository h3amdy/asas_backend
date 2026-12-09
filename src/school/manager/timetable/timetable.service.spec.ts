import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { TimetableService } from './timetable.service';
import { reconcileScheduledTargetsForChangedSlots } from './timetable-schedule-reconciliation.helper';

describe('TimetableService & schedule reconciliation', () => {
    afterEach(() => {
        jest.useRealTimers();
    });

    function buildDeleteMocks() {
        const timetableSlotUpdate = jest.fn().mockResolvedValue({});
        const lessonTargetUpdate = jest.fn().mockResolvedValue({});
        const lessonDeliveryLogCreate = jest.fn().mockResolvedValue({});
        const lessonUpdate = jest.fn().mockResolvedValue({});

        const tx = {
            timetableSlot: {
                update: timetableSlotUpdate,
            },
            lessonTimetableSlot: {
                findMany: jest.fn(),
            },
            lessonTarget: {
                findUnique: jest.fn(),
                findMany: jest.fn(),
                update: lessonTargetUpdate,
            },
            lessonDeliveryLog: {
                create: lessonDeliveryLogCreate,
            },
            lesson: {
                findUnique: jest.fn(),
                update: lessonUpdate,
            },
        };

        const prisma = {
            timetableSlot: {
                findFirst: jest.fn().mockResolvedValue({
                    id: 50,
                    timetable: {
                        id: 20,
                        sectionId: 10,
                        isDeleted: false,
                        section: {
                            isDeleted: false,
                            grade: { schoolId: 1, isDeleted: false },
                        },
                    },
                }),
            },
            user: {
                findFirst: jest.fn().mockResolvedValue({ id: 55 }),
            },
            $transaction: jest.fn(async (cb: (txArg: typeof tx) => unknown) => cb(tx)),
        };

        const service = new TimetableService(prisma as any);
        return {
            service,
            prisma,
            tx,
            timetableSlotUpdate,
            lessonTargetUpdate,
            lessonDeliveryLogCreate,
            lessonUpdate,
        };
    }

    function buildSaveMocks() {
        const timetableSlotUpsert = jest.fn().mockResolvedValue({});
        const lessonTargetUpdate = jest.fn().mockResolvedValue({});
        const lessonDeliveryLogCreate = jest.fn().mockResolvedValue({});
        const lessonUpdate = jest.fn().mockResolvedValue({});

        const tx = {
            timetable: {
                upsert: jest.fn().mockResolvedValue({ id: 77 }),
            },
            timetableSlot: {
                findMany: jest.fn().mockResolvedValue([]),
                upsert: timetableSlotUpsert,
            },
            lessonTimetableSlot: {
                findMany: jest.fn().mockResolvedValue([]),
            },
            lessonTarget: {
                findUnique: jest.fn(),
                findMany: jest.fn(),
                update: lessonTargetUpdate,
            },
            lessonDeliveryLog: {
                create: lessonDeliveryLogCreate,
            },
            lesson: {
                findUnique: jest.fn(),
                update: lessonUpdate,
            },
        };

        const prisma = {
            section: { findFirst: jest.fn().mockResolvedValue({ id: 10 }) },
            term: { findFirst: jest.fn().mockResolvedValue({ id: 5 }) },
            subjectSection: { findMany: jest.fn().mockResolvedValue([{ id: 17 }, { id: 20 }]) },
            user: { findFirst: jest.fn().mockResolvedValue({ id: 55 }) },
            $transaction: jest.fn(async (cb: (txArg: typeof tx) => unknown) => cb(tx)),
        };

        const service = new TimetableService(prisma as any);
        jest.spyOn(service, 'getTimetable').mockResolvedValue({
            timetableUuid: 'tt-uuid-77',
            status: 'PUBLISHED',
            slots: [],
        } as any);

        return {
            service,
            prisma,
            tx,
            timetableSlotUpsert,
            lessonTargetUpdate,
            lessonDeliveryLogCreate,
            lessonUpdate,
        };
    }

    describe('deleteSlot', () => {
        it('records the actual acting manager actorUserId (not 0 and not lesson teacherId) when deleting the last slot', async () => {
            const {
                service,
                prisma,
                tx,
                lessonTargetUpdate,
                lessonDeliveryLogCreate,
                lessonUpdate,
            } = buildDeleteMocks();

            const lessonTeacherId = 77;
            const actingManagerId = 55;
            prisma.user.findFirst.mockResolvedValueOnce({ id: actingManagerId });

            tx.lessonTimetableSlot.findMany
                .mockResolvedValueOnce([
                    {
                        timetableSlotId: 50,
                        target: {
                            id: 300,
                            lessonId: 400,
                            sectionId: 10,
                            publishedAt: null,
                            scheduledAt: new Date('2026-12-10T21:00:00.000Z'),
                        },
                    },
                ])
                .mockResolvedValueOnce([]); // لم تبقَ أي حصة

            tx.lessonTarget.findUnique.mockResolvedValueOnce({
                lessonId: 400,
                sectionId: 10,
                lesson: { subjectId: 17, status: 'SCHEDULED' },
            });
            tx.lessonTarget.findMany.mockResolvedValueOnce([
                { publishedAt: null, scheduledAt: null },
            ]);

            const res = await service.deleteSlot(1, 'slot-uuid-1', 10, 'mgr-uuid-1');

            expect(res).toEqual({ success: true });
            expect(prisma.user.findFirst).toHaveBeenCalledWith({
                where: { uuid: 'mgr-uuid-1', schoolId: 1, isDeleted: false },
                select: { id: true },
            });
            expect(lessonTargetUpdate).toHaveBeenCalledWith({
                where: { id: 300 },
                data: { scheduledAt: null },
            });
            expect(lessonDeliveryLogCreate).toHaveBeenCalledTimes(1);

            const logData = lessonDeliveryLogCreate.mock.calls[0][0].data;
            expect(logData.actorUserId).toBe(actingManagerId);
            expect(logData.actorUserId).not.toBe(0);
            expect(logData.actorUserId).not.toBe(lessonTeacherId);
            expect(logData.action).toBe('INVALIDATE_SCHEDULE');
            expect(JSON.parse(logData.details)).toMatchObject({
                reason: 'SLOT_DELETED',
                deletedSlotUuid: 'slot-uuid-1',
                sectionId: 10,
            });

            expect(lessonUpdate).toHaveBeenCalledWith({
                where: { id: 400 },
                data: { status: 'READY' },
            });
        });

        it('records the actual acting manager actorUserId when all remaining slots are in the past', async () => {
            jest.useFakeTimers().setSystemTime(new Date('2026-12-09T10:00:00.000Z'));

            const { service, prisma, tx, lessonTargetUpdate, lessonDeliveryLogCreate } =
                buildDeleteMocks();
            prisma.user.findFirst.mockResolvedValueOnce({ id: 55 });

            tx.lessonTimetableSlot.findMany
                .mockResolvedValueOnce([
                    {
                        timetableSlotId: 50,
                        target: {
                            id: 301,
                            lessonId: 401,
                            sectionId: 10,
                            publishedAt: null,
                            scheduledAt: new Date('2026-12-10T21:00:00.000Z'),
                        },
                    },
                ])
                .mockResolvedValueOnce([
                    {
                        weekDate: new Date('2026-12-05T00:00:00.000Z'),
                        timetableSlot: {
                            weekday: 3, // الثلاثاء 2026-12-08 -> 2026-12-07T21:00:00Z (ماضٍ)
                            timetable: {
                                term: { startDate: new Date('2026-12-05T00:00:00.000Z') },
                            },
                        },
                    },
                ]);

            tx.lessonTarget.findUnique.mockResolvedValueOnce({
                lessonId: 401,
                sectionId: 10,
                lesson: { subjectId: 17, status: 'SCHEDULED' },
            });
            tx.lessonTarget.findMany.mockResolvedValueOnce([
                { publishedAt: null, scheduledAt: null },
            ]);

            await service.deleteSlot(1, 'slot-uuid-2', 10, 'mgr-uuid-1');

            expect(lessonTargetUpdate).toHaveBeenCalledWith({
                where: { id: 301 },
                data: { scheduledAt: null },
            });
            expect(lessonDeliveryLogCreate).toHaveBeenCalledTimes(1);

            const logData = lessonDeliveryLogCreate.mock.calls[0][0].data;
            expect(logData.actorUserId).toBe(55);
            expect(logData.actorUserId).not.toBe(0);
            expect(logData.action).toBe('INVALIDATE_SCHEDULE');
            expect(JSON.parse(logData.details)).toMatchObject({
                reason: 'ALL_REMAINING_SLOTS_PAST',
                deletedSlotUuid: 'slot-uuid-2',
            });
        });

        it('rejects a non-existent actor UUID before opening a transaction', async () => {
            const { service, prisma } = buildDeleteMocks();
            prisma.user.findFirst.mockResolvedValueOnce(null);

            await expect(
                service.deleteSlot(1, 'slot-uuid-1', 10, 'missing-uuid'),
            ).rejects.toThrow(new ForbiddenException('ACTOR_NOT_FOUND'));

            expect(prisma.$transaction).not.toHaveBeenCalled();
        });

        it('rejects a user from another school or a soft-deleted user using school-scoped lookup', async () => {
            const { service, prisma } = buildDeleteMocks();
            prisma.user.findFirst.mockResolvedValueOnce(null);

            await expect(
                service.deleteSlot(1, 'slot-uuid-1', 10, 'other-school-mgr-uuid'),
            ).rejects.toThrow(new ForbiddenException('ACTOR_NOT_FOUND'));

            expect(prisma.user.findFirst).toHaveBeenCalledWith({
                where: {
                    uuid: 'other-school-mgr-uuid',
                    schoolId: 1,
                    isDeleted: false,
                },
                select: { id: true },
            });
            expect(prisma.$transaction).not.toHaveBeenCalled();
        });

        it('rejects missing or blank actorUserUuid before opening a transaction', async () => {
            const { service, prisma } = buildDeleteMocks();

            await expect(service.deleteSlot(1, 'slot-uuid-1', 10)).rejects.toThrow(
                new ForbiddenException('ACTOR_REQUIRED'),
            );
            await expect(
                service.deleteSlot(1, 'slot-uuid-1', 10, '   '),
            ).rejects.toThrow(new ForbiddenException('ACTOR_REQUIRED'));

            expect(prisma.user.findFirst).not.toHaveBeenCalled();
            expect(prisma.$transaction).not.toHaveBeenCalled();
        });

        it('propagates transaction failure cleanly (atomic rollback) and does not touch published targets', async () => {
            const { service, prisma, tx, lessonTargetUpdate } = buildDeleteMocks();
            prisma.user.findFirst.mockResolvedValueOnce({ id: 55 });

            tx.lessonTimetableSlot.findMany
                .mockResolvedValueOnce([
                    {
                        timetableSlotId: 50,
                        target: {
                            id: 299, // منشور بالفعل — يجب تجاهله
                            lessonId: 399,
                            sectionId: 10,
                            publishedAt: new Date('2026-12-07T21:00:00.000Z'),
                            scheduledAt: new Date('2026-12-07T21:00:00.000Z'),
                        },
                    },
                    {
                        timetableSlotId: 50,
                        target: {
                            id: 300,
                            lessonId: 400,
                            sectionId: 10,
                            publishedAt: null,
                            scheduledAt: new Date('2026-12-10T21:00:00.000Z'),
                        },
                    },
                ])
                .mockResolvedValueOnce([]);

            tx.lessonTarget.findUnique.mockResolvedValueOnce({
                lessonId: 400,
                sectionId: 10,
                lesson: { subjectId: 17, status: 'SCHEDULED' },
            });
            tx.lessonDeliveryLog.create.mockRejectedValueOnce(new Error('DB_LOG_WRITE_FAILED'));

            await expect(
                service.deleteSlot(1, 'slot-uuid-1', 10, 'mgr-uuid-1'),
            ).rejects.toThrow('DB_LOG_WRITE_FAILED');

            expect(lessonTargetUpdate).toHaveBeenCalledTimes(1);
            expect(lessonTargetUpdate).toHaveBeenCalledWith({
                where: { id: 300 },
                data: { scheduledAt: null },
            });
        });

        it('still checks slot ownership first and throws SLOT_NOT_FOUND if slot is invalid', async () => {
            const { service, prisma } = buildDeleteMocks();
            prisma.timetableSlot.findFirst.mockResolvedValueOnce(null);

            await expect(
                service.deleteSlot(1, 'unknown-slot', 10, 'mgr-uuid-1'),
            ).rejects.toThrow(new NotFoundException('SLOT_NOT_FOUND'));

            expect(prisma.user.findFirst).not.toHaveBeenCalled();
            expect(prisma.$transaction).not.toHaveBeenCalled();
        });
    });

    describe('saveTimetable (bulk save reconciliation)', () => {
        it('invalidates linked scheduled lesson and logs real manager actorUserId when clearing a slot (subjectSectionId: null)', async () => {
            const {
                service,
                prisma,
                tx,
                lessonTargetUpdate,
                lessonDeliveryLogCreate,
                lessonUpdate,
            } = buildSaveMocks();

            prisma.user.findFirst.mockResolvedValueOnce({ id: 55 });
            tx.timetableSlot.findMany.mockResolvedValueOnce([
                { id: 1, uuid: 'slot-sun-1', weekday: 1, lessonNumber: 1, subjectSectionId: 17 },
            ]);
            tx.lessonTimetableSlot.findMany
                .mockResolvedValueOnce([
                    {
                        timetableSlotId: 1,
                        target: {
                            id: 13,
                            lessonId: 10,
                            sectionId: 10,
                            publishedAt: null,
                            scheduledAt: new Date('2026-12-12T21:00:00.000Z'),
                        },
                    },
                ])
                .mockResolvedValueOnce([]); // لا توجد حصص متبقية

            tx.lessonTarget.findUnique.mockResolvedValueOnce({
                lessonId: 10,
                sectionId: 10,
                lesson: { subjectId: 17, status: 'SCHEDULED' },
            });
            tx.lessonTarget.findMany.mockResolvedValueOnce([
                { publishedAt: null, scheduledAt: null },
            ]);

            await service.saveTimetable(
                1,
                10,
                1,
                1,
                { slots: [{ weekday: 1, lessonNumber: 1, subjectSectionId: null }] },
                'mgr-uuid-1',
            );

            expect(lessonTargetUpdate).toHaveBeenCalledWith({
                where: { id: 13 },
                data: { scheduledAt: null },
            });
            expect(lessonDeliveryLogCreate).toHaveBeenCalledTimes(1);

            const logData = lessonDeliveryLogCreate.mock.calls[0][0].data;
            expect(logData.actorUserId).toBe(55);
            expect(logData.actorUserId).not.toBe(0);
            expect(logData.action).toBe('INVALIDATE_SCHEDULE');
            expect(JSON.parse(logData.details)).toMatchObject({
                reason: 'SLOT_CLEARED',
                deletedSlotUuid: 'slot-sun-1',
                previousSubjectSectionId: 17,
                newSubjectSectionId: null,
            });
            expect(lessonUpdate).toHaveBeenCalledWith({
                where: { id: 10 },
                data: { status: 'READY' },
            });
        });

        it('recalculates scheduledAt to another remaining future slot when changing a slot subject (no INVALIDATE_SCHEDULE log)', async () => {
            jest.useFakeTimers().setSystemTime(new Date('2026-12-09T10:00:00.000Z'));

            const { service, tx, lessonTargetUpdate, lessonDeliveryLogCreate, lessonUpdate } =
                buildSaveMocks();

            tx.timetableSlot.findMany.mockResolvedValueOnce([
                { id: 1, uuid: 'slot-sun-1', weekday: 1, lessonNumber: 1, subjectSectionId: 17 },
            ]);
            tx.lessonTimetableSlot.findMany
                .mockResolvedValueOnce([
                    {
                        timetableSlotId: 1,
                        target: {
                            id: 14,
                            lessonId: 11,
                            sectionId: 10,
                            publishedAt: null,
                            scheduledAt: new Date('2026-12-12T21:00:00.000Z'),
                        },
                    },
                ])
                .mockResolvedValueOnce([
                    {
                        weekDate: new Date('2026-12-08T00:00:00.000Z'),
                        timetableSlot: {
                            weekday: 5, // الخميس 2026-12-10 -> 2026-12-09T21:00:00.000Z
                            timetable: {
                                term: { startDate: new Date('2026-09-01T00:00:00.000Z') },
                            },
                        },
                    },
                ]);

            tx.lessonTarget.findUnique.mockResolvedValueOnce({
                lessonId: 11,
                sectionId: 10,
                lesson: { subjectId: 17, status: 'SCHEDULED' },
            });
            tx.lessonTarget.findMany.mockResolvedValueOnce([
                { publishedAt: null, scheduledAt: new Date('2026-12-09T21:00:00.000Z') },
            ]);

            await service.saveTimetable(
                1,
                10,
                1,
                1,
                { slots: [{ weekday: 1, lessonNumber: 1, subjectSectionId: 20 }] },
                'mgr-uuid-1',
            );

            expect(lessonTargetUpdate).toHaveBeenCalledWith({
                where: { id: 14 },
                data: { scheduledAt: new Date('2026-12-09T21:00:00.000Z') },
            });
            expect(lessonDeliveryLogCreate).not.toHaveBeenCalled();
            expect(lessonUpdate).toHaveBeenCalledWith({
                where: { id: 11 },
                data: { status: 'SCHEDULED' },
            });
        });

        it('invalidates target with SLOT_SUBJECT_CHANGED when slot subject changes and no slot of old subject remains', async () => {
            const { service, tx, lessonTargetUpdate, lessonDeliveryLogCreate } = buildSaveMocks();

            tx.timetableSlot.findMany.mockResolvedValueOnce([
                { id: 1, uuid: 'slot-sun-1', weekday: 1, lessonNumber: 1, subjectSectionId: 17 },
            ]);
            tx.lessonTimetableSlot.findMany
                .mockResolvedValueOnce([
                    {
                        timetableSlotId: 1,
                        target: {
                            id: 15,
                            lessonId: 12,
                            sectionId: 10,
                            publishedAt: null,
                            scheduledAt: new Date('2026-12-12T21:00:00.000Z'),
                        },
                    },
                ])
                .mockResolvedValueOnce([]);

            tx.lessonTarget.findUnique.mockResolvedValueOnce({
                lessonId: 12,
                sectionId: 10,
                lesson: { subjectId: 17, status: 'SCHEDULED' },
            });
            tx.lessonTarget.findMany.mockResolvedValueOnce([
                { publishedAt: null, scheduledAt: null },
            ]);

            await service.saveTimetable(
                1,
                10,
                1,
                1,
                { slots: [{ weekday: 1, lessonNumber: 1, subjectSectionId: 20 }] },
                'mgr-uuid-1',
            );

            expect(lessonTargetUpdate).toHaveBeenCalledWith({
                where: { id: 15 },
                data: { scheduledAt: null },
            });
            expect(lessonDeliveryLogCreate).toHaveBeenCalledTimes(1);
            const logData = lessonDeliveryLogCreate.mock.calls[0][0].data;
            expect(logData.actorUserId).toBe(55);
            expect(JSON.parse(logData.details)).toMatchObject({
                reason: 'SLOT_SUBJECT_CHANGED',
                previousSubjectSectionId: 17,
                newSubjectSectionId: 20,
            });
        });

        it('does NOT touch lessons or write audit logs when re-submitting an unchanged timetable', async () => {
            const { service, tx, lessonTargetUpdate, lessonDeliveryLogCreate, lessonUpdate } =
                buildSaveMocks();

            tx.timetableSlot.findMany.mockResolvedValueOnce([
                { id: 1, uuid: 'slot-sun-1', weekday: 1, lessonNumber: 1, subjectSectionId: 17 },
            ]);

            await service.saveTimetable(
                1,
                10,
                1,
                1,
                { slots: [{ weekday: 1, lessonNumber: 1, subjectSectionId: 17 }] },
                'mgr-uuid-1',
            );

            expect(tx.lessonTimetableSlot.findMany).not.toHaveBeenCalled();
            expect(lessonTargetUpdate).not.toHaveBeenCalled();
            expect(lessonDeliveryLogCreate).not.toHaveBeenCalled();
            expect(lessonUpdate).not.toHaveBeenCalled();
        });

        it('never invalidates or reschedules already-published lessons when their slot is cleared', async () => {
            const { service, tx, lessonTargetUpdate, lessonDeliveryLogCreate, lessonUpdate } =
                buildSaveMocks();

            tx.timetableSlot.findMany.mockResolvedValueOnce([
                { id: 1, uuid: 'slot-sun-1', weekday: 1, lessonNumber: 1, subjectSectionId: 17 },
            ]);
            tx.lessonTimetableSlot.findMany.mockResolvedValueOnce([
                {
                    timetableSlotId: 1,
                    target: {
                        id: 8,
                        lessonId: 8,
                        sectionId: 10,
                        publishedAt: new Date('2026-12-09T11:17:07.000Z'),
                        scheduledAt: null,
                    },
                },
            ]);

            await service.saveTimetable(
                1,
                10,
                1,
                1,
                { slots: [{ weekday: 1, lessonNumber: 1, subjectSectionId: null }] },
                'mgr-uuid-1',
            );

            expect(tx.lessonTarget.findUnique).not.toHaveBeenCalled();
            expect(lessonTargetUpdate).not.toHaveBeenCalled();
            expect(lessonDeliveryLogCreate).not.toHaveBeenCalled();
            expect(lessonUpdate).not.toHaveBeenCalled();
        });

        it('rejects cross-school/missing actor before $transaction and fails atomically if omitted actor hits invalidation', async () => {
            const { service, prisma, tx } = buildSaveMocks();

            prisma.user.findFirst.mockResolvedValueOnce(null);
            await expect(
                service.saveTimetable(
                    1,
                    10,
                    1,
                    1,
                    { slots: [{ weekday: 1, lessonNumber: 1, subjectSectionId: null }] },
                    'other-school-mgr',
                ),
            ).rejects.toThrow(new ForbiddenException('ACTOR_NOT_FOUND'));
            expect(prisma.$transaction).not.toHaveBeenCalled();

            await expect(
                service.saveTimetable(
                    1,
                    10,
                    1,
                    1,
                    { slots: [{ weekday: 1, lessonNumber: 1, subjectSectionId: null }] },
                    '   ',
                ),
            ).rejects.toThrow(new ForbiddenException('ACTOR_REQUIRED'));
            expect(prisma.$transaction).not.toHaveBeenCalled();

            // استدعاء بدون actorUserUuid: يفشل ذرياً إذا وُجد درس مجدول متأثر بالإبطال
            tx.timetableSlot.findMany.mockResolvedValueOnce([
                { id: 1, uuid: 'slot-sun-1', weekday: 1, lessonNumber: 1, subjectSectionId: 17 },
            ]);
            tx.lessonTimetableSlot.findMany
                .mockResolvedValueOnce([
                    {
                        timetableSlotId: 1,
                        target: {
                            id: 13,
                            lessonId: 10,
                            sectionId: 10,
                            publishedAt: null,
                            scheduledAt: new Date('2026-12-12T21:00:00.000Z'),
                        },
                    },
                ])
                .mockResolvedValueOnce([]);
            tx.lessonTarget.findUnique.mockResolvedValueOnce({
                lessonId: 10,
                sectionId: 10,
                lesson: { subjectId: 17, status: 'SCHEDULED' },
            });

            await expect(
                service.saveTimetable(1, 10, 1, 1, {
                    slots: [{ weekday: 1, lessonNumber: 1, subjectSectionId: null }],
                }),
            ).rejects.toThrow(new ForbiddenException('ACTOR_REQUIRED'));
        });

        it('propagates failure inside $transaction so timetable upsert and schedule invalidation roll back together', async () => {
            const { service, tx } = buildSaveMocks();

            tx.timetableSlot.findMany.mockResolvedValueOnce([
                { id: 1, uuid: 'slot-sun-1', weekday: 1, lessonNumber: 1, subjectSectionId: 17 },
            ]);
            tx.lessonTimetableSlot.findMany
                .mockResolvedValueOnce([
                    {
                        timetableSlotId: 1,
                        target: {
                            id: 13,
                            lessonId: 10,
                            sectionId: 10,
                            publishedAt: null,
                            scheduledAt: new Date('2026-12-12T21:00:00.000Z'),
                        },
                    },
                ])
                .mockResolvedValueOnce([]);
            tx.lessonTarget.findUnique.mockResolvedValueOnce({
                lessonId: 10,
                sectionId: 10,
                lesson: { subjectId: 17, status: 'SCHEDULED' },
            });
            tx.lessonDeliveryLog.create.mockRejectedValueOnce(new Error('TX_AUDIT_FAILED'));

            await expect(
                service.saveTimetable(
                    1,
                    10,
                    1,
                    1,
                    { slots: [{ weekday: 1, lessonNumber: 1, subjectSectionId: null }] },
                    'mgr-uuid-1',
                ),
            ).rejects.toThrow('TX_AUDIT_FAILED');
        });
    });

    describe('reconcileScheduledTargetsForChangedSlots (SLOT_RESCHEDULED)', () => {
        it('recalculates scheduledAt without INVALIDATE_SCHEDULE log when slot day/time moves to another future day', async () => {
            const now = new Date('2026-12-08T10:00:00.000Z');
            const lessonTargetUpdate = jest.fn().mockResolvedValue({});
            const lessonDeliveryLogCreate = jest.fn().mockResolvedValue({});
            const lessonUpdate = jest.fn().mockResolvedValue({});

            const tx = {
                lessonTimetableSlot: {
                    findMany: jest
                        .fn()
                        .mockResolvedValueOnce([
                            {
                                timetableSlotId: 8,
                                target: {
                                    id: 20,
                                    lessonId: 20,
                                    sectionId: 1,
                                    publishedAt: null,
                                    scheduledAt: new Date('2026-12-08T21:00:00.000Z'),
                                },
                            },
                        ])
                        .mockResolvedValueOnce([
                            {
                                weekDate: new Date('2026-12-08T00:00:00.000Z'),
                                timetableSlot: {
                                    weekday: 5, // انتقل من الأربعاء إلى الخميس 2026-12-10 -> 2026-12-09T21:00:00Z
                                    timetable: {
                                        term: { startDate: new Date('2026-09-01T00:00:00.000Z') },
                                    },
                                },
                            },
                        ]),
                },
                lessonTarget: {
                    findUnique: jest.fn().mockResolvedValueOnce({
                        lessonId: 20,
                        sectionId: 1,
                        lesson: { subjectId: 17, status: 'SCHEDULED' },
                    }),
                    findMany: jest.fn().mockResolvedValueOnce([
                        { publishedAt: null, scheduledAt: new Date('2026-12-09T21:00:00.000Z') },
                    ]),
                    update: lessonTargetUpdate,
                },
                lessonDeliveryLog: { create: lessonDeliveryLogCreate },
                lesson: { update: lessonUpdate },
            };

            const res = await reconcileScheduledTargetsForChangedSlots(tx, {
                changedSlots: [{ slotId: 8, slotUuid: 'slot-uuid-8', reason: 'SLOT_RESCHEDULED' }],
                actorUserId: 55,
                now,
            });

            expect(res).toEqual({
                affectedTargets: 1,
                invalidatedTargets: 0,
                recalculatedTargets: 1,
            });
            expect(lessonTargetUpdate).toHaveBeenCalledWith({
                where: { id: 20 },
                data: { scheduledAt: new Date('2026-12-09T21:00:00.000Z') },
            });
            expect(lessonDeliveryLogCreate).not.toHaveBeenCalled();
            expect(lessonUpdate).toHaveBeenCalledWith({
                where: { id: 20 },
                data: { status: 'SCHEDULED' },
            });
        });

        it('deduplicates affectedSlotUuids while preserving insertion order when a target spans the same slot across multiple weeks', async () => {
            const lessonTargetUpdate = jest.fn().mockResolvedValue({});
            const lessonDeliveryLogCreate = jest.fn().mockResolvedValue({});
            const lessonUpdate = jest.fn().mockResolvedValue({});

            const tx = {
                lessonTimetableSlot: {
                    findMany: jest
                        .fn()
                        .mockResolvedValueOnce([
                            {
                                timetableSlotId: 1,
                                target: {
                                    id: 13,
                                    lessonId: 10,
                                    sectionId: 1,
                                    publishedAt: null,
                                    scheduledAt: new Date('2026-12-12T21:00:00.000Z'),
                                },
                            },
                            {
                                timetableSlotId: 1, // نفس الحصة في أسبوع ثانٍ
                                target: {
                                    id: 13,
                                    lessonId: 10,
                                    sectionId: 1,
                                    publishedAt: null,
                                    scheduledAt: new Date('2026-12-12T21:00:00.000Z'),
                                },
                            },
                            {
                                timetableSlotId: 2, // حصة ثانية متأثرة
                                target: {
                                    id: 13,
                                    lessonId: 10,
                                    sectionId: 1,
                                    publishedAt: null,
                                    scheduledAt: new Date('2026-12-12T21:00:00.000Z'),
                                },
                            },
                        ])
                        .mockResolvedValueOnce([]),
                },
                lessonTarget: {
                    findUnique: jest.fn().mockResolvedValueOnce({
                        lessonId: 10,
                        sectionId: 1,
                        lesson: { subjectId: 17, status: 'SCHEDULED' },
                    }),
                    findMany: jest.fn().mockResolvedValueOnce([
                        { publishedAt: null, scheduledAt: null },
                    ]),
                    update: lessonTargetUpdate,
                },
                lessonDeliveryLog: { create: lessonDeliveryLogCreate },
                lesson: { update: lessonUpdate },
            };

            const res = await reconcileScheduledTargetsForChangedSlots(tx, {
                changedSlots: [
                    {
                        slotId: 1,
                        slotUuid: 'slot-sun-1',
                        reason: 'SLOT_CLEARED',
                        previousSubjectSectionId: 17,
                        newSubjectSectionId: null,
                    },
                    {
                        slotId: 2,
                        slotUuid: 'slot-thu-2',
                        reason: 'SLOT_CLEARED',
                        previousSubjectSectionId: 17,
                        newSubjectSectionId: null,
                    },
                ],
                actorUserId: 2,
            });

            expect(res).toEqual({
                affectedTargets: 1,
                invalidatedTargets: 1,
                recalculatedTargets: 0,
            });
            expect(lessonDeliveryLogCreate).toHaveBeenCalledTimes(1);

            const details = JSON.parse(
                lessonDeliveryLogCreate.mock.calls[0][0].data.details,
            );
            expect(details.affectedSlotUuids).toEqual(['slot-sun-1', 'slot-thu-2']);
        });
    });
});
