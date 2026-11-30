jest.mock('sharp', () => jest.fn());

import { StudentSyncService } from './student-sync.service';

describe('StudentSyncService — Lesson Update Indicator Sync', () => {
    const buildService = (opts?: {
        lessons?: any[];
        progressRows?: any[];
        existingProgress?: any;
        templateContentRev?: number;
        templateQuestionsRev?: number;
    }) => {
        const upsertMock = jest.fn().mockResolvedValue({});
        const tx: any = {
            processedClientChange: {
                findUnique: jest.fn().mockResolvedValue(null),
                create: jest.fn().mockResolvedValue({}),
            },
            lesson: {
                findFirst: jest.fn().mockResolvedValue({
                    id: 101,
                    uuid: 'lesson-uuid-1',
                    templateId: 55,
                    template: {
                        contentRevision: opts?.templateContentRev ?? 3,
                        questionsRevision: opts?.templateQuestionsRev ?? 4,
                    },
                    targets: [{ publishedAt: new Date('2026-11-01T00:00:00Z') }],
                }),
            },
            studentLessonProgress: {
                findUnique: jest.fn().mockResolvedValue(opts?.existingProgress ?? null),
                upsert: upsertMock,
            },
            studentLessonResult: {
                findFirst: jest.fn().mockResolvedValue({ id: 1 }),
            },
            question: {
                findMany: jest.fn().mockResolvedValue([]),
            },
        };

        const prisma: any = {
            user: {
                findFirst: jest.fn().mockResolvedValue({
                    student: { userId: 10, uuid: 'student-uuid-1' },
                }),
            },
            studentEnrollment: {
                findFirst: jest.fn().mockResolvedValue({
                    uuid: 'enr-1',
                    sectionId: 5,
                    gradeId: 2,
                    yearId: 1,
                    year: { uuid: 'y-1' },
                    grade: { uuid: 'g-1' },
                    section: { uuid: 'sec-1' },
                }),
            },
            term: {
                findFirst: jest.fn().mockResolvedValue({ id: 1, uuid: 't-1' }),
            },
            schoolSubscriptionSettings: {
                findUnique: jest.fn().mockResolvedValue({ isActivated: false }),
            },
            lesson: {
                findMany: jest.fn().mockResolvedValue(opts?.lessons ?? []),
            },
            studentLessonProgress: {
                findMany: jest.fn().mockResolvedValue(opts?.progressRows ?? []),
            },
            $transaction: jest.fn().mockImplementation(async (cb: any) => cb(tx)),
        };

        return { service: new StudentSyncService(prisma), upsertMock };
    };

    it('pull includes contentRevision & questionsRevision on lessons and seen revisions on progress', async () => {
        const { service } = buildService({
            lessons: [
                {
                    uuid: 'lesson-uuid-1',
                    status: 'PUBLISHED',
                    isActive: true,
                    isDeleted: false,
                    updatedAt: new Date('2026-11-15T10:00:00Z'),
                    subject: { uuid: 'sub-1', displayName: 'ألعاب', isActive: true, isDeleted: false },
                    targets: [{ publishedAt: new Date('2026-11-01T00:00:00Z') }],
                    template: {
                        title: 'درس 1',
                        orderIndex: 1,
                        contentRevision: 3,
                        questionsRevision: 4,
                        unit: { uuid: 'u-1', title: 'الوحدة 1', orderIndex: 1 },
                        coverMediaAsset: null,
                        _count: { questions: 2 },
                        contentBlocks: [],
                    },
                },
            ],
            progressRows: [
                {
                    uuid: 'prog-uuid-1',
                    status: 'COMPLETED',
                    lastPosition: null,
                    seenContentRevision: 2,
                    seenQuestionsRevision: 4,
                    isDeleted: false,
                    updatedAt: new Date('2026-11-10T10:00:00Z'),
                    rowVersion: 1,
                    lesson: { uuid: 'lesson-uuid-1' },
                },
            ],
        });

        const res = await service.pull(1, 'user-uuid-1', {
            cursors: { lessons: null, progress: null },
        } as any);

        expect(res.data.lessons.items[0]).toMatchObject({
            uuid: 'lesson-uuid-1',
            contentRevision: 3,
            questionsRevision: 4,
        });
        expect(res.data.progress.items[0]).toMatchObject({
            uuid: 'prog-uuid-1',
            seenContentRevision: 2,
            seenQuestionsRevision: 4,
        });
    });

    it('push clamps seen revisions to server template revision and never regresses existing values', async () => {
        const { service, upsertMock } = buildService({
            templateContentRev: 3,
            templateQuestionsRev: 4,
            existingProgress: {
                status: 'COMPLETED',
                lastPosition: null,
                seenContentRevision: 2,
                seenQuestionsRevision: 3,
            },
        });

        const res = await service.push(1, 'user-uuid-1', {
            changes: [
                {
                    clientChangeUuid: 'chg-1',
                    entityType: 'lesson_progress',
                    entityUuid: 'prog-uuid-1',
                    operation: 'upsert',
                    payload: {
                        lessonUuid: 'lesson-uuid-1',
                        status: 'COMPLETED',
                        seenContentRevision: 50, // clamped to 3
                        seenQuestionsRevision: 1, // older than 3 → keeps 3
                    },
                },
            ],
        } as any);

        expect(res.results[0]).toMatchObject({ clientChangeUuid: 'chg-1', status: 'OK' });
        expect(upsertMock).toHaveBeenCalledWith(
            expect.objectContaining({
                update: expect.objectContaining({
                    status: 'COMPLETED',
                    seenContentRevision: 3,
                    seenQuestionsRevision: 3,
                }),
            }),
        );
    });
});
