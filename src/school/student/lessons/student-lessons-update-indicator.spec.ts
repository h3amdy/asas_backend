jest.mock('sharp', () => jest.fn());

import { StudentLessonsService } from './student-lessons.service';

describe('StudentLessonsService — Lesson Update Indicator', () => {
    const buildService = (overrides?: {
        lessonTargets?: any[];
        lessonResults?: any[];
        lessonProgressRows?: any[];
        txLesson?: any;
        txExistingProgress?: any;
    }) => {
        const updateMock = jest.fn().mockResolvedValue({});
        const tx = {
            lesson: {
                findFirst: jest.fn().mockResolvedValue(overrides?.txLesson ?? null),
            },
            studentLessonProgress: {
                findUnique: jest.fn().mockResolvedValue(overrides?.txExistingProgress ?? null),
                update: updateMock,
            },
            $executeRaw: jest.fn().mockResolvedValue(1),
        };

        const prisma: any = {
            user: {
                findFirst: jest.fn().mockResolvedValue({
                    student: { userId: 10 },
                }),
            },
            studentEnrollment: {
                findFirst: jest.fn().mockResolvedValue({
                    sectionId: 5,
                }),
            },
            subject: {
                findFirst: jest.fn().mockResolvedValue({
                    id: 3,
                    uuid: 'sub-uuid',
                    displayName: 'ألعاب',
                }),
            },
            lessonTarget: {
                findMany: jest.fn().mockResolvedValue(overrides?.lessonTargets ?? []),
            },
            studentLessonResult: {
                findMany: jest.fn().mockResolvedValue(overrides?.lessonResults ?? []),
            },
            studentLessonProgress: {
                findMany: jest.fn().mockResolvedValue(overrides?.lessonProgressRows ?? []),
            },
            $transaction: jest.fn().mockImplementation(async (cb: any) => cb(tx)),
        };

        const progressSummary: any = {};
        const service = new StudentLessonsService(prisma, progressSummary);
        return { service, prisma, tx, updateMock };
    };

    const makeTarget = (
        id: number,
        uuid: string,
        contentRevision: number,
        questionsRevision: number,
    ) => ({
        publishedAt: new Date('2026-11-01T00:00:00Z'),
        lesson: {
            id,
            uuid,
            template: {
                title: `درس ${id}`,
                orderIndex: id,
                contentRevision,
                questionsRevision,
                unit: { title: 'الوحدة الأولى', orderIndex: 1 },
                coverMediaAsset: null,
                _count: { questions: 2 },
                contentBlocks: [],
            },
        },
    });

    it('computes granular hasContentUpdate, hasQuestionsUpdate, and hasUpdate accurately', async () => {
        const { service } = buildService({
            lessonTargets: [
                makeTarget(1, 'l-1', 3, 2), // completed, content updated (3 > 2), questions same (2 == 2)
                makeTarget(2, 'l-2', 2, 4), // completed, content same, questions updated (4 > 2)
                makeTarget(3, 'l-3', 2, 2), // completed, up to date
                makeTarget(4, 'l-4', 5, 5), // NOT completed, should never show update
                makeTarget(5, 'l-5', 4, 4), // completed with null seen revisions (defensive: false)
            ],
            lessonResults: [
                { lessonId: 1, percent: 90, gradeLabel: 'ممتاز', createdAt: new Date() },
                { lessonId: 2, percent: 80, gradeLabel: 'جيد جداً', createdAt: new Date() },
                { lessonId: 3, percent: 100, gradeLabel: 'ممتاز', createdAt: new Date() },
                { lessonId: 5, percent: 100, gradeLabel: 'ممتاز', createdAt: new Date() },
            ],
            lessonProgressRows: [
                { lessonId: 1, status: 'COMPLETED', seenContentRevision: 2, seenQuestionsRevision: 2, updatedAt: new Date() },
                { lessonId: 2, status: 'COMPLETED', seenContentRevision: 2, seenQuestionsRevision: 2, updatedAt: new Date() },
                { lessonId: 3, status: 'COMPLETED', seenContentRevision: 2, seenQuestionsRevision: 2, updatedAt: new Date() },
                { lessonId: 5, status: 'COMPLETED', seenContentRevision: null, seenQuestionsRevision: null, updatedAt: new Date() },
            ],
        });

        const res = await service.getMyLessons(1, 'user-uuid', 'sub-uuid');
        const byUuid = new Map(res.lessons.map((l) => [l.uuid, l]));

        expect(byUuid.get('l-1')?.progress).toMatchObject({
            status: 'COMPLETED',
            hasContentUpdate: true,
            hasQuestionsUpdate: false,
            hasUpdate: true,
        });
        expect(byUuid.get('l-2')?.progress).toMatchObject({
            status: 'COMPLETED',
            hasContentUpdate: false,
            hasQuestionsUpdate: true,
            hasUpdate: true,
        });
        expect(byUuid.get('l-3')?.progress).toMatchObject({
            status: 'COMPLETED',
            hasContentUpdate: false,
            hasQuestionsUpdate: false,
            hasUpdate: false,
        });
        expect(byUuid.get('l-4')?.progress).toMatchObject({
            status: 'NOT_STARTED',
            hasContentUpdate: false,
            hasQuestionsUpdate: false,
            hasUpdate: false,
        });
        expect(byUuid.get('l-5')?.progress).toMatchObject({
            status: 'COMPLETED',
            hasContentUpdate: false,
            hasQuestionsUpdate: false,
            hasUpdate: false,
        });
    });

    it('acknowledges only content revision without clearing pending questions revision and clamps above server revision', async () => {
        const { service, updateMock } = buildService({
            txLesson: {
                id: 1,
                uuid: 'l-1',
                template: { contentRevision: 3, questionsRevision: 4 },
            },
            txExistingProgress: {
                status: 'COMPLETED',
                isDeleted: false,
                seenContentRevision: 1,
                seenQuestionsRevision: 2,
            },
        });

        const res = await service.acknowledgeLessonUpdate(1, 'user-uuid', 'l-1', {
            seenContentRevision: 99, // should clamp to 3
        });

        expect(res).toEqual({
            lessonUuid: 'l-1',
            acknowledged: true,
            seenContentRevision: 3,
            seenQuestionsRevision: 2,
        });
        expect(updateMock).toHaveBeenCalledWith({
            where: { studentId_lessonId: { studentId: 10, lessonId: 1 } },
            data: {
                seenContentRevision: 3,
                seenQuestionsRevision: 2,
            },
        });
    });

    it('never regresses seen revisions when receiving older revision values', async () => {
        const { service, updateMock } = buildService({
            txLesson: {
                id: 1,
                uuid: 'l-1',
                template: { contentRevision: 5, questionsRevision: 5 },
            },
            txExistingProgress: {
                status: 'COMPLETED',
                isDeleted: false,
                seenContentRevision: 4,
                seenQuestionsRevision: 4,
            },
        });

        const res = await service.acknowledgeLessonUpdate(1, 'user-uuid', 'l-1', {
            seenContentRevision: 2,
            seenQuestionsRevision: 3,
        });

        expect(res).toEqual({
            lessonUuid: 'l-1',
            acknowledged: true,
            seenContentRevision: 4,
            seenQuestionsRevision: 4,
        });
        expect(updateMock).not.toHaveBeenCalled();
    });

    it('does not acknowledge updates for a lesson not yet completed', async () => {
        const { service, updateMock } = buildService({
            txLesson: {
                id: 1,
                uuid: 'l-1',
                template: { contentRevision: 3, questionsRevision: 2 },
            },
            txExistingProgress: null,
        });

        const res = await service.acknowledgeLessonUpdate(1, 'user-uuid', 'l-1', {
            seenContentRevision: 3,
        });

        expect(res.acknowledged).toBe(false);
        expect(updateMock).not.toHaveBeenCalled();
    });
});
