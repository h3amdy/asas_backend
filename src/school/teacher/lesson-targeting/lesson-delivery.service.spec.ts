import { BadRequestException } from '@nestjs/common';
import { LessonDeliveryService } from './lesson-delivery.service';

describe('LessonDeliveryService (timezone scheduling)', () => {
    afterEach(() => {
        jest.useRealTimers();
    });

    function makeValidSlot(overrides?: {
        weekday?: number;
        termStartDate?: Date;
        isDeleted?: boolean;
        subjectSectionId?: number | null;
        subjectId?: number;
        timetableStatus?: string;
        timetableSectionId?: number;
        subjectSectionSectionId?: number;
    }) {
        const o = overrides ?? {};
        const subjectSectionId =
            'subjectSectionId' in o ? o.subjectSectionId : 200;
        const sectionId = o.timetableSectionId ?? 5;
        return {
            uuid: 'slot-uuid',
            weekday: o.weekday ?? 3,
            lessonNumber: 1,
            isDeleted: o.isDeleted ?? false,
            subjectSectionId,
            timetable: {
                sectionId,
                status: o.timetableStatus ?? 'PUBLISHED',
                isDeleted: false,
                section: {
                    isDeleted: false,
                    grade: {
                        schoolId: 1,
                        isDeleted: false,
                    },
                },
                term: {
                    startDate:
                        o.termStartDate ??
                        new Date('2026-09-05T00:00:00.000Z'),
                },
            },
            subjectSection:
                subjectSectionId == null
                    ? null
                    : {
                          subjectId: o.subjectId ?? 30,
                          sectionId: o.subjectSectionSectionId ?? sectionId,
                          isDeleted: false,
                      },
        };
    }

    function buildDeliveryMocks() {
        const targetUpdate = jest.fn().mockResolvedValue({});
        const logCreate = jest.fn().mockResolvedValue({});
        const lessonUpdate = jest.fn().mockResolvedValue({});

        const tx = {
            lessonTarget: {
                findMany: jest.fn(),
                update: targetUpdate,
            },
            lessonDeliveryLog: {
                create: logCreate,
            },
            lesson: {
                findUnique: jest.fn().mockResolvedValue({
                    id: 10,
                    uuid: 'lesson-uuid-10',
                    schoolId: 1,
                    subjectId: 30,
                    templateId: 50,
                    teacherId: 99,
                    status: 'READY',
                    linkType: 'SLOT_COVERAGE',
                    deliveryMethod: null,
                    template: { contentRevision: 1, questionsRevision: 1 },
                    targets: [],
                }),
                update: lessonUpdate,
            },
        };

        const prisma = {
            lesson: {
                findUnique: jest.fn().mockResolvedValue({
                    id: 10,
                    uuid: 'lesson-uuid-10',
                    status: 'READY',
                    linkType: 'SLOT_COVERAGE',
                    schoolId: 1,
                    subjectId: 30,
                }),
            },
            lessonTarget: {
                findMany: jest.fn(),
            },
            $transaction: jest.fn((cb: (txArg: typeof tx) => unknown) => cb(tx)),
        };

        const service = new LessonDeliveryService(prisma as any);
        return { service, prisma, tx, targetUpdate, logCreate, lessonUpdate };
    }

    it('schedules a target for 21:00 UTC on the previous day when current Yemen time is 23:30 before the target day', async () => {
        jest.useFakeTimers().setSystemTime(new Date('2026-12-07T20:30:00.000Z')); // 23:30 بتوقيت اليمن (7 ديسمبر)

        const { service, tx, targetUpdate } = buildDeliveryMocks();
        tx.lessonTarget.findMany
            .mockResolvedValueOnce([
                {
                    id: 101,
                    sectionId: 5,
                    section: { uuid: 'sec-5', name: 'أ' },
                    timetableSlots: [
                        {
                            weekDate: new Date('2026-12-05T00:00:00.000Z'), // السبت
                            timetableSlot: makeValidSlot({
                                weekday: 3, // الثلاثاء 2026-12-08
                                termStartDate: new Date('2026-09-05T00:00:00.000Z'),
                            }),
                        },
                    ],
                },
            ])
            .mockResolvedValueOnce([
                {
                    publishedAt: null,
                    scheduledAt: new Date('2026-12-07T21:00:00.000Z'),
                },
            ]);

        const result = await service.deliverLesson({
            lessonId: 10,
            schoolId: 1,
            actorUserId: 99,
            policy: 'SCHEDULED',
        });

        expect(result.summary).toEqual({ publishedNow: 0, scheduledForLater: 1 });
        expect(result.targets[0].scheduledAt).toBe('2026-12-07T21:00:00.000Z');
        expect(targetUpdate).toHaveBeenCalledWith({
            where: { id: 101 },
            data: { scheduledAt: new Date('2026-12-07T21:00:00.000Z') },
        });
    });

    it('publishes immediately when current Yemen time is 01:00 AM on the target day (22:00 UTC previous day)', async () => {
        jest.useFakeTimers().setSystemTime(new Date('2026-12-07T22:00:00.000Z')); // 01:00 فجراً بتوقيت اليمن (8 ديسمبر)

        const { service, tx, targetUpdate } = buildDeliveryMocks();
        tx.lessonTarget.findMany
            .mockResolvedValueOnce([
                {
                    id: 102,
                    sectionId: 5,
                    section: { uuid: 'sec-5', name: 'أ' },
                    timetableSlots: [
                        {
                            weekDate: new Date('2026-12-05T00:00:00.000Z'),
                            timetableSlot: makeValidSlot({
                                weekday: 3, // الثلاثاء 2026-12-08 -> 2026-12-07T21:00:00Z <= 22:00Z
                                termStartDate: new Date('2026-09-05T00:00:00.000Z'),
                            }),
                        },
                    ],
                },
            ])
            .mockResolvedValueOnce([
                {
                    publishedAt: new Date('2026-12-07T22:00:00.000Z'),
                    scheduledAt: null,
                },
            ]);

        const result = await service.deliverLesson({
            lessonId: 10,
            schoolId: 1,
            actorUserId: 99,
            policy: 'SCHEDULED',
        });

        expect(result.summary).toEqual({ publishedNow: 1, scheduledForLater: 0 });
        expect(result.targets[0].publishedAt).toBe('2026-12-07T22:00:00.000Z');
        expect(targetUpdate).toHaveBeenCalledWith({
            where: { id: 102 },
            data: { publishedAt: new Date('2026-12-07T22:00:00.000Z') },
        });
    });

    it('publishDueTargets queries scheduledAt <= now in UTC and publishes targets due at 00:00 Yemen (21:00 UTC)', async () => {
        const dueInstant = new Date('2026-12-07T21:00:00.000Z');
        jest.useFakeTimers().setSystemTime(dueInstant);

        const { service, prisma, tx, targetUpdate } = buildDeliveryMocks();
        prisma.lessonTarget.findMany.mockResolvedValueOnce([
            {
                id: 103,
                lessonId: 10,
                sectionId: 5,
                lesson: { uuid: 'lesson-uuid-10', teacherId: 7 },
            },
        ]);
        tx.lessonTarget.findMany.mockResolvedValueOnce([
            { publishedAt: dueInstant, scheduledAt: dueInstant },
        ]);

        const count = await service.publishDueTargets();

        expect(count).toBe(1);
        expect(prisma.lessonTarget.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    scheduledAt: { lte: dueInstant },
                    publishedAt: null,
                }),
            }),
        );
        expect(targetUpdate).toHaveBeenCalledWith({
            where: { id: 103 },
            data: { publishedAt: dueInstant },
        });
    });

    it('publishes immediately when scheduledAt === now (exact 00:00:00 Yemen boundary)', async () => {
        const exactBoundary = new Date('2026-12-07T21:00:00.000Z'); // 2026-12-08 00:00:00 بتوقيت اليمن
        jest.useFakeTimers().setSystemTime(exactBoundary);

        const { service, tx, targetUpdate } = buildDeliveryMocks();
        tx.lessonTarget.findMany
            .mockResolvedValueOnce([
                {
                    id: 104,
                    sectionId: 5,
                    section: { uuid: 'sec-5', name: 'أ' },
                    timetableSlots: [
                        {
                            weekDate: new Date('2026-12-05T00:00:00.000Z'),
                            timetableSlot: makeValidSlot({
                                weekday: 3, // الثلاثاء 2026-12-08 -> 2026-12-07T21:00:00.000Z === now
                                termStartDate: new Date('2026-09-05T00:00:00.000Z'),
                            }),
                        },
                    ],
                },
            ])
            .mockResolvedValueOnce([
                {
                    publishedAt: exactBoundary,
                    scheduledAt: null,
                },
            ]);

        const result = await service.deliverLesson({
            lessonId: 10,
            schoolId: 1,
            actorUserId: 99,
            policy: 'SCHEDULED',
        });

        expect(result.summary).toEqual({ publishedNow: 1, scheduledForLater: 0 });
        expect(result.targets[0].publishedAt).toBe('2026-12-07T21:00:00.000Z');
        expect(targetUpdate).toHaveBeenCalledWith({
            where: { id: 104 },
            data: { publishedAt: exactBoundary },
        });
    });

    it('schedules Thursday (weekday=5) correctly for a Tuesday-start term (2026-09-01)', async () => {
        jest.useFakeTimers().setSystemTime(new Date('2026-09-01T10:00:00.000Z')); // الثلاثاء 13:00 بتوقيت اليمن

        const { service, tx, targetUpdate } = buildDeliveryMocks();
        tx.lessonTarget.findMany
            .mockResolvedValueOnce([
                {
                    id: 105,
                    sectionId: 5,
                    section: { uuid: 'sec-5', name: 'أ' },
                    timetableSlots: [
                        {
                            weekDate: new Date('2026-09-01T00:00:00.000Z'), // الثلاثاء 2026-09-01
                            timetableSlot: makeValidSlot({
                                weekday: 5, // الخميس 2026-09-03 -> 2026-09-02T21:00:00.000Z
                                termStartDate: new Date('2026-09-01T00:00:00.000Z'),
                            }),
                        },
                    ],
                },
            ])
            .mockResolvedValueOnce([
                {
                    publishedAt: null,
                    scheduledAt: new Date('2026-09-02T21:00:00.000Z'),
                },
            ]);

        const result = await service.deliverLesson({
            lessonId: 10,
            schoolId: 1,
            actorUserId: 99,
            policy: 'SCHEDULED',
        });

        expect(result.summary).toEqual({ publishedNow: 0, scheduledForLater: 1 });
        expect(result.targets[0].scheduledAt).toBe('2026-09-02T21:00:00.000Z');
        expect(targetUpdate).toHaveBeenCalledWith({
            where: { id: 105 },
            data: { scheduledAt: new Date('2026-09-02T21:00:00.000Z') },
        });
    });

    it('اختبار 3: rejects deliverScheduled with 400 when all linked slots were cleared (subjectSectionId = null)', async () => {
        jest.useFakeTimers().setSystemTime(new Date('2026-12-09T12:00:00.000Z'));

        const { service, tx, targetUpdate, lessonUpdate } = buildDeliveryMocks();
        tx.lessonTarget.findMany.mockResolvedValueOnce([
            {
                id: 106,
                sectionId: 5,
                section: { uuid: 'sec-5', name: 'أ' },
                timetableSlots: [
                    {
                        weekDate: new Date('2026-12-08T00:00:00.000Z'),
                        timetableSlot: makeValidSlot({ weekday: 1, subjectSectionId: null }),
                    },
                    {
                        weekDate: new Date('2026-12-15T00:00:00.000Z'),
                        timetableSlot: makeValidSlot({ weekday: 1, subjectSectionId: null }),
                    },
                ],
            },
        ]);

        await expect(
            service.deliverLesson({
                lessonId: 10,
                schoolId: 1,
                actorUserId: 99,
                policy: 'SCHEDULED',
            }),
        ).rejects.toThrow(
            new BadRequestException(
                'يجب ربط حصة واحدة على الأقل في سياسة حسب الجدول. يمكنك إضافة حصص أو تغيير نوع الربط إلى "إضافي".',
            ),
        );

        expect(targetUpdate).not.toHaveBeenCalled();
        expect(lessonUpdate).not.toHaveBeenCalled();
    });

    it('اختبار 1: ignores earlier cleared slot in deliverScheduled and schedules strictly on valid slot', async () => {
        // اليوم: الثلاثاء 2026-09-01 (10:00 UTC) — الحصة المفرغة كانت السبت 2026-08-29، والصالحة الخميس 2026-09-03
        jest.useFakeTimers().setSystemTime(new Date('2026-09-01T10:00:00.000Z'));

        const { service, tx, targetUpdate } = buildDeliveryMocks();
        tx.lessonTarget.findMany
            .mockResolvedValueOnce([
                {
                    id: 107,
                    sectionId: 5,
                    section: { uuid: 'sec-5', name: 'أ' },
                    timetableSlots: [
                        {
                            weekDate: new Date('2026-08-29T00:00:00.000Z'),
                            timetableSlot: makeValidSlot({
                                weekday: 0, // حصة مفرّغة ماضية: لو احتُسبت لنُشر الدرس فوراً بالخطأ
                                subjectSectionId: null,
                                termStartDate: new Date('2026-09-01T00:00:00.000Z'),
                            }),
                        },
                        {
                            weekDate: new Date('2026-09-01T00:00:00.000Z'),
                            timetableSlot: makeValidSlot({
                                weekday: 5, // الخميس 2026-09-03 -> 2026-09-02T21:00:00.000Z
                                termStartDate: new Date('2026-09-01T00:00:00.000Z'),
                            }),
                        },
                    ],
                },
            ])
            .mockResolvedValueOnce([
                {
                    publishedAt: null,
                    scheduledAt: new Date('2026-09-02T21:00:00.000Z'),
                },
            ]);

        const result = await service.deliverLesson({
            lessonId: 10,
            schoolId: 1,
            actorUserId: 99,
            policy: 'SCHEDULED',
        });

        expect(result.summary).toEqual({ publishedNow: 0, scheduledForLater: 1 });
        expect(result.targets[0].scheduledAt).toBe('2026-09-02T21:00:00.000Z');
        expect(targetUpdate).toHaveBeenCalledWith({
            where: { id: 107 },
            data: { scheduledAt: new Date('2026-09-02T21:00:00.000Z') },
        });
    });

    it('ignores deleted, reassigned-subject, and draft-timetable slots in deliverScheduled', async () => {
        jest.useFakeTimers().setSystemTime(new Date('2026-12-09T12:00:00.000Z'));

        const { service, tx, targetUpdate } = buildDeliveryMocks();
        tx.lessonTarget.findMany.mockResolvedValueOnce([
            {
                id: 108,
                sectionId: 5,
                section: { uuid: 'sec-5', name: 'أ' },
                timetableSlots: [
                    {
                        weekDate: new Date('2026-12-08T00:00:00.000Z'),
                        timetableSlot: makeValidSlot({ isDeleted: true }),
                    },
                    {
                        weekDate: new Date('2026-12-08T00:00:00.000Z'),
                        timetableSlot: makeValidSlot({ subjectId: 999 }),
                    },
                    {
                        weekDate: new Date('2026-12-08T00:00:00.000Z'),
                        timetableSlot: makeValidSlot({ timetableStatus: 'DRAFT' }),
                    },
                ],
            },
        ]);

        await expect(
            service.deliverLesson({
                lessonId: 10,
                schoolId: 1,
                actorUserId: 99,
                policy: 'SCHEDULED',
            }),
        ).rejects.toThrow(BadRequestException);
        expect(targetUpdate).not.toHaveBeenCalled();
    });

    it('returns alreadyDelivered: true idempotently for PUBLISHED and SCHEDULED lessons with real targets under lock', async () => {
        const publishedAt = new Date('2026-12-08T10:00:00.000Z');
        const scheduledAt = new Date('2026-12-10T21:00:00.000Z');

        for (const [status, deliveryMethod, target] of [
            [
                'PUBLISHED',
                'OPEN',
                {
                    id: 201,
                    sectionId: 5,
                    publishedAt,
                    scheduledAt: null,
                    section: { uuid: 'sec-5', name: 'أ' },
                },
            ],
            [
                'SCHEDULED',
                'SCHEDULED',
                {
                    id: 202,
                    sectionId: 5,
                    publishedAt: null,
                    scheduledAt,
                    section: { uuid: 'sec-5', name: 'أ' },
                },
            ],
        ] as const) {
            const { service, prisma, tx, targetUpdate, logCreate, lessonUpdate } =
                buildDeliveryMocks();
            tx.lesson.findUnique.mockResolvedValue({
                id: 10,
                uuid: 'lesson-uuid-10',
                schoolId: 1,
                subjectId: 30,
                templateId: 50,
                teacherId: 99,
                status,
                deliveryMethod,
                linkType: 'SLOT_COVERAGE',
                template: { contentRevision: 1, questionsRevision: 1 },
                targets: [target],
            });

            const res = await service.deliverLesson({
                lessonId: 10,
                schoolId: 1,
                actorUserId: 99,
                policy: 'SCHEDULED',
            });

            expect(prisma.$transaction).toHaveBeenCalledTimes(1);
            expect(res).toMatchObject({
                uuid: 'lesson-uuid-10',
                status,
                deliveryMethod,
                alreadyDelivered: true,
            });
            expect(targetUpdate).not.toHaveBeenCalled();
            expect(logCreate).not.toHaveBeenCalled();
            expect(lessonUpdate).not.toHaveBeenCalled();
        }
    });

    it('throws BadRequestException instead of returning alreadyDelivered: true if PUBLISHED/SCHEDULED has zero delivered/scheduled targets', async () => {
        for (const status of ['PUBLISHED', 'SCHEDULED'] as const) {
            const { service, tx, targetUpdate, logCreate, lessonUpdate } =
                buildDeliveryMocks();
            tx.lesson.findUnique.mockResolvedValue({
                id: 10,
                uuid: 'lesson-uuid-10',
                schoolId: 1,
                subjectId: 30,
                templateId: 50,
                teacherId: 99,
                status,
                deliveryMethod: 'SCHEDULED',
                linkType: 'SLOT_COVERAGE',
                template: { contentRevision: 1, questionsRevision: 1 },
                targets: [
                    {
                        id: 203,
                        sectionId: 5,
                        publishedAt: null,
                        scheduledAt: null,
                        section: { uuid: 'sec-5', name: 'أ' },
                    },
                ],
            });

            await expect(
                service.deliverLesson({
                    lessonId: 10,
                    schoolId: 1,
                    actorUserId: 99,
                    policy: 'SCHEDULED',
                }),
            ).rejects.toThrow(
                new BadRequestException(
                    'حالة الدرس غير متسقة — لا توجد شُعب منشورة أو مجدولة فعلياً',
                ),
            );
            expect(targetUpdate).not.toHaveBeenCalled();
            expect(logCreate).not.toHaveBeenCalled();
            expect(lessonUpdate).not.toHaveBeenCalled();
        }
    });

    it('rejects ARCHIVED lessons under lock for both SCHEDULED and OPEN policies without touching targets', async () => {
        for (const policy of ['SCHEDULED', 'OPEN'] as const) {
            const { service, prisma, tx, targetUpdate, logCreate, lessonUpdate } =
                buildDeliveryMocks();
            tx.lesson.findUnique.mockResolvedValue({
                id: 10,
                uuid: 'lesson-uuid-10',
                schoolId: 1,
                subjectId: 30,
                templateId: 50,
                teacherId: 99,
                status: 'ARCHIVED',
                deliveryMethod: 'SCHEDULED',
                linkType: 'SLOT_COVERAGE',
                template: { contentRevision: 1, questionsRevision: 1 },
                targets: [],
            });

            await expect(
                service.deliverLesson({
                    lessonId: 10,
                    schoolId: 1,
                    actorUserId: 99,
                    policy,
                }),
            ).rejects.toThrow(
                new BadRequestException('الدرس مؤرشف — لا يمكن نشره'),
            );

            expect(prisma.$transaction).toHaveBeenCalledTimes(1);
            expect(targetUpdate).not.toHaveBeenCalled();
            expect(logCreate).not.toHaveBeenCalled();
            expect(lessonUpdate).not.toHaveBeenCalled();
        }
    });

    it('reads ADDITIONAL linkType after lock inside a single transaction under SCHEDULED policy', async () => {
        const { service, prisma, tx, targetUpdate, logCreate, lessonUpdate } =
            buildDeliveryMocks();
        tx.lesson.findUnique
            .mockResolvedValueOnce({
                id: 10,
                templateId: 50,
                teacherId: 99,
            })
            .mockResolvedValueOnce({
                id: 10,
                uuid: 'lesson-uuid-10',
                schoolId: 1,
                subjectId: 30,
                templateId: 50,
                teacherId: 99,
                status: 'READY',
                linkType: 'ADDITIONAL',
                deliveryMethod: null,
                template: { contentRevision: 1, questionsRevision: 1 },
                targets: [],
            })
            .mockResolvedValueOnce({ status: 'READY' });

        tx.lessonTarget.findMany
            .mockResolvedValueOnce([
                {
                    id: 301,
                    sectionId: 5,
                    section: { uuid: 'sec-5', name: 'أ' },
                },
            ])
            .mockResolvedValueOnce([
                { publishedAt: new Date(), scheduledAt: null },
            ]);

        const res = await service.deliverLesson({
            lessonId: 10,
            schoolId: 1,
            actorUserId: 99,
            policy: 'SCHEDULED',
        });

        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect(prisma.lesson.findUnique).not.toHaveBeenCalled();
        expect(res.deliveryMethod).toBe('OPEN');
        expect(res.status).toBe('PUBLISHED');
        expect(targetUpdate).toHaveBeenCalledTimes(1);
        expect(logCreate).toHaveBeenCalled();
        expect(lessonUpdate).toHaveBeenCalled();
    });
});
