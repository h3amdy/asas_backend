jest.mock('sharp', () => jest.fn());

import {
    applyPlatformUpdateToSchoolTemplateTx,
    computeDistributionPendingParts,
    computeSchoolForkPendingUpdate,
} from './platform-lesson-sync.helper';

function createMockMediaLifecycle() {
    return {
        normalizeAndSortAssetIds: jest.fn((ids: Array<number | null | undefined>) =>
            Array.from(
                new Set(ids.filter((id): id is number => typeof id === 'number')),
            ).sort((a, b) => a - b),
        ),
        lockMediaAssetsForUpdate: jest.fn(async (_tx: any, ids: number[]) =>
            ids.map((id) => ({ id, isDeleted: false })),
        ),
        reconcileUnlinkedAssetsUnderLock: jest.fn().mockResolvedValue(undefined),
    };
}

function createMockTx() {
    return {
        lessonBlockItem: {
            findMany: jest.fn().mockResolvedValue([]),
            updateMany: jest.fn().mockResolvedValue({ count: 0 }),
            create: jest.fn().mockResolvedValue({ id: 500 }),
        },
        lessonContentBlock: {
            findMany: jest.fn().mockResolvedValue([]),
            updateMany: jest.fn().mockResolvedValue({ count: 0 }),
            create: jest.fn().mockResolvedValue({ id: 400 }),
        },
        question: {
            findMany: jest.fn().mockResolvedValue([]),
            updateMany: jest.fn().mockResolvedValue({ count: 0 }),
            create: jest.fn().mockResolvedValue({ id: 600 }),
        },
        questionOption: {
            updateMany: jest.fn().mockResolvedValue({ count: 0 }),
            create: jest.fn().mockResolvedValue({ id: 700 }),
        },
        questionMatchingPair: {
            updateMany: jest.fn().mockResolvedValue({ count: 0 }),
            create: jest.fn().mockResolvedValue({ id: 701 }),
        },
        questionOrderingItem: {
            updateMany: jest.fn().mockResolvedValue({ count: 0 }),
            create: jest.fn().mockResolvedValue({ id: 702 }),
        },
        questionFillBlank: {
            updateMany: jest.fn().mockResolvedValue({ count: 0 }),
            create: jest.fn().mockResolvedValue({ id: 703 }),
        },
        questionFillAnswer: {
            updateMany: jest.fn().mockResolvedValue({ count: 0 }),
            create: jest.fn().mockResolvedValue({ id: 704 }),
        },
        lessonTemplate: {
            update: jest.fn().mockResolvedValue({}),
        },
        lesson: {
            updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
    };
}

describe('platform-lesson-sync.helper', () => {
    describe('computeDistributionPendingParts', () => {
        it('returns false when source version is not newer than distributedVersion', () => {
            const res = computeDistributionPendingParts(
                {
                    templateVersion: 2,
                    contentRevision: 2,
                    questionsRevision: 1,
                    metadataRevision: 1,
                },
                {
                    distributedVersion: 2,
                    distributedContentRevision: 2,
                    distributedQuestionsRevision: 1,
                    distributedMetadataRevision: 1,
                },
            );
            expect(res.hasPendingUpdate).toBe(false);
            expect(res.parts).toEqual({
                content: false,
                questions: false,
                metadata: false,
            });
        });

        it('detects metadata-only update accurately (Decision 2-ب)', () => {
            const res = computeDistributionPendingParts(
                {
                    templateVersion: 2,
                    contentRevision: 1,
                    questionsRevision: 1,
                    metadataRevision: 2,
                },
                {
                    distributedVersion: 1,
                    distributedContentRevision: 1,
                    distributedQuestionsRevision: 1,
                    distributedMetadataRevision: 1,
                },
            );
            expect(res.hasPendingUpdate).toBe(true);
            expect(res.parts).toEqual({
                content: false,
                questions: false,
                metadata: true,
            });
        });
    });

    describe('computeSchoolForkPendingUpdate', () => {
        it('hides update when dismissedVersion >= distributedVersion', () => {
            const res = computeSchoolForkPendingUpdate(
                {
                    distributedVersion: 3,
                    distributedContentRevision: 2,
                    distributedQuestionsRevision: 2,
                    distributedMetadataRevision: 1,
                    dismissedVersion: 3,
                },
                {
                    sourceVersion: 1,
                    sourceContentRevision: 1,
                    sourceQuestionsRevision: 1,
                    sourceMetadataRevision: 1,
                },
            );
            expect(res.hasUpdate).toBe(false);
        });

        it('re-shows update when a newer version is pushed after dismissal', () => {
            const res = computeSchoolForkPendingUpdate(
                {
                    distributedVersion: 4,
                    distributedContentRevision: 2,
                    distributedQuestionsRevision: 3,
                    distributedMetadataRevision: 1,
                    dismissedVersion: 3,
                },
                {
                    sourceVersion: 1,
                    sourceContentRevision: 1,
                    sourceQuestionsRevision: 1,
                    sourceMetadataRevision: 1,
                },
            );
            expect(res.hasUpdate).toBe(true);
            expect(res.parts).toEqual({
                content: true,
                questions: true,
                metadata: false,
            });
        });

        it('Fix #1: keeps remaining unapplied part pending even after partial apply when sourceVersion is caught up', () => {
            const res = computeSchoolForkPendingUpdate(
                {
                    distributedVersion: 3,
                    distributedContentRevision: 2,
                    distributedQuestionsRevision: 2,
                    distributedMetadataRevision: 1,
                    dismissedVersion: null,
                },
                {
                    sourceVersion: 3,
                    sourceContentRevision: 1, // NOT applied yet
                    sourceQuestionsRevision: 2, // Applied via scope='QUESTIONS'
                    sourceMetadataRevision: 1,
                },
            );
            expect(res.hasUpdate).toBe(true);
            expect(res.parts).toEqual({
                content: true,
                questions: false,
                metadata: false,
            });
        });
    });

    describe('applyPlatformUpdateToSchoolTemplateTx', () => {
        it('Decision 2-ب: metadata-only update updates title/cover and touches Lesson without bumping student revisions', async () => {
            const tx = createMockTx();
            const mediaLifecycle = createMockMediaLifecycle();

            const result = await applyPlatformUpdateToSchoolTemplateTx(tx, {
                sourceTemplate: {
                    id: 10,
                    title: 'العنوان المحدّث',
                    coverMediaAssetId: 88,
                    templateVersion: 2,
                    contentRevision: 1,
                    questionsRevision: 1,
                    metadataRevision: 2,
                },
                schoolTemplate: {
                    id: 20,
                    coverMediaAssetId: 77,
                    sourceVersion: 1,
                    sourceContentRevision: 1,
                    sourceQuestionsRevision: 1,
                    sourceMetadataRevision: 1,
                    contentModifiedLocally: false,
                    questionsModifiedLocally: false,
                },
                scope: 'ALL',
                mediaLifecycle: mediaLifecycle as any,
            });

            expect(result).toEqual({
                appliedContent: false,
                appliedQuestions: false,
                appliedMetadata: true,
            });
            // Must NOT soft-delete blocks or questions
            expect(tx.lessonContentBlock.updateMany).not.toHaveBeenCalled();
            expect(tx.question.updateMany).not.toHaveBeenCalled();
            // Must update title + cover + sourceVersion + sourceMetadataRevision
            expect(tx.lessonTemplate.update).toHaveBeenCalledTimes(1);
            const updateData = tx.lessonTemplate.update.mock.calls[0][0].data;
            expect(updateData.title).toBe('العنوان المحدّث');
            expect(updateData.coverMediaAssetId).toBe(88);
            expect(updateData.sourceVersion).toBe(2);
            expect(updateData.contentRevision).toBeUndefined();
            expect(updateData.questionsRevision).toBeUndefined();
            // Must reconcile old cover asset (77) and touch related lessons
            expect(mediaLifecycle.reconcileUnlinkedAssetsUnderLock).toHaveBeenCalledWith(tx, [77]);
            expect(tx.lesson.updateMany).toHaveBeenCalledTimes(1);
        });

        it('Decision 3-أ: partial scope QUESTIONS leaves content untouched and resets only questionsModifiedLocally', async () => {
            const tx = createMockTx();
            const mediaLifecycle = createMockMediaLifecycle();

            tx.question.findMany
                .mockResolvedValueOnce([
                    {
                        id: 901,
                        questionImageAssetId: 55,
                        options: [],
                        matchingPairs: [],
                        orderingItems: [],
                    },
                ])
                .mockResolvedValueOnce([
                    {
                        id: 1001,
                        type: 'MCQ',
                        orderIndex: 1,
                        questionText: 'سؤال جديد',
                        questionImageAssetId: 66,
                        score: 1,
                        options: [{ optionText: 'أ', isCorrect: true, orderIndex: 1 }],
                        matchingPairs: [],
                        orderingItems: [],
                        fillBlanks: [],
                        fillAnswers: [],
                    },
                ])
                .mockResolvedValueOnce([
                    {
                        id: 1001,
                        type: 'MCQ',
                        orderIndex: 1,
                        questionText: 'سؤال جديد',
                        questionImageAssetId: 66,
                        score: 1,
                        options: [{ optionText: 'أ', isCorrect: true, orderIndex: 1 }],
                        matchingPairs: [],
                        orderingItems: [],
                        fillBlanks: [],
                        fillAnswers: [],
                    },
                ]);

            const result = await applyPlatformUpdateToSchoolTemplateTx(tx, {
                sourceTemplate: {
                    id: 10,
                    title: 'درس 1',
                    coverMediaAssetId: null,
                    templateVersion: 3,
                    contentRevision: 2,
                    questionsRevision: 2,
                    metadataRevision: 1,
                },
                schoolTemplate: {
                    id: 20,
                    coverMediaAssetId: null,
                    sourceVersion: 1,
                    sourceContentRevision: 1,
                    sourceQuestionsRevision: 1,
                    sourceMetadataRevision: 1,
                    contentModifiedLocally: true,
                    questionsModifiedLocally: true,
                },
                scope: 'QUESTIONS',
                mediaLifecycle: mediaLifecycle as any,
            });

            expect(result).toEqual({
                appliedContent: false,
                appliedQuestions: true,
                appliedMetadata: false,
            });
            // Content untouched
            expect(tx.lessonContentBlock.updateMany).not.toHaveBeenCalled();
            // Old questions soft-deleted, new question copied
            expect(tx.question.updateMany).toHaveBeenCalledTimes(1);
            expect(tx.question.create).toHaveBeenCalledTimes(1);
            expect(tx.questionOption.create).toHaveBeenCalledTimes(1);
            // Template tracking updated: questionsModifiedLocally reset, contentModifiedLocally untouched, sourceVersion NOT prematurely bumped
            const trackingUpdate = tx.lessonTemplate.update.mock.calls[0][0].data;
            expect(trackingUpdate.sourceQuestionsRevision).toBe(2);
            expect(trackingUpdate.questionsModifiedLocally).toBe(false);
            expect(trackingUpdate.contentModifiedLocally).toBeUndefined();
            expect(trackingUpdate.sourceVersion).toBeUndefined();
            // Questions revision bumped (second update call) without marking locally modified and clearing lastEditedByUserId on platform auto-sync
            const bumpCall = tx.lessonTemplate.update.mock.calls[1][0].data;
            expect(bumpCall.questionsRevision).toEqual({ increment: 1 });
            expect(bumpCall.questionsModifiedLocally).toBeUndefined();
            expect(bumpCall.lastEditedByUserId).toBeNull();
            expect(bumpCall.lastEditScope).toBe('QUESTIONS');
            // Removed question asset reconciled
            expect(mediaLifecycle.reconcileUnlinkedAssetsUnderLock).toHaveBeenCalledWith(tx, [55]);
        });
    });
});
