import {
    bumpPlatformContentRevision,
    bumpPlatformMetadataRevision,
    bumpPlatformQuestionsRevision,
} from './platform-revision.helper';

function createMockTx(returnValue: Record<string, number> = {}) {
    return {
        lessonTemplate: {
            update: jest.fn().mockResolvedValue(returnValue),
        },
    };
}

describe('platform-revision.helper', () => {
    describe('bumpPlatformContentRevision', () => {
        it('increments templateVersion and contentRevision only', async () => {
            const tx = createMockTx({ templateVersion: 2, contentRevision: 2 });
            const res = await bumpPlatformContentRevision(tx as any, 101);

            expect(res).toEqual({ templateVersion: 2, contentRevision: 2 });
            expect(tx.lessonTemplate.update).toHaveBeenCalledTimes(1);
            const arg = tx.lessonTemplate.update.mock.calls[0][0];
            expect(arg.where).toEqual({ id: 101 });
            expect(arg.data).toEqual({
                templateVersion: { increment: 1 },
                contentRevision: { increment: 1 },
            });
            expect(arg.data.questionsRevision).toBeUndefined();
            expect(arg.data.metadataRevision).toBeUndefined();
        });
    });

    describe('bumpPlatformQuestionsRevision', () => {
        it('increments templateVersion and questionsRevision only', async () => {
            const tx = createMockTx({ templateVersion: 3, questionsRevision: 2 });
            const res = await bumpPlatformQuestionsRevision(tx as any, 202);

            expect(res).toEqual({ templateVersion: 3, questionsRevision: 2 });
            expect(tx.lessonTemplate.update).toHaveBeenCalledTimes(1);
            const arg = tx.lessonTemplate.update.mock.calls[0][0];
            expect(arg.where).toEqual({ id: 202 });
            expect(arg.data).toEqual({
                templateVersion: { increment: 1 },
                questionsRevision: { increment: 1 },
            });
            expect(arg.data.contentRevision).toBeUndefined();
            expect(arg.data.metadataRevision).toBeUndefined();
        });
    });

    describe('bumpPlatformMetadataRevision', () => {
        it('increments templateVersion and metadataRevision only', async () => {
            const tx = createMockTx({ templateVersion: 4, metadataRevision: 2 });
            const res = await bumpPlatformMetadataRevision(tx as any, 303);

            expect(res).toEqual({ templateVersion: 4, metadataRevision: 2 });
            expect(tx.lessonTemplate.update).toHaveBeenCalledTimes(1);
            const arg = tx.lessonTemplate.update.mock.calls[0][0];
            expect(arg.where).toEqual({ id: 303 });
            expect(arg.data).toEqual({
                templateVersion: { increment: 1 },
                metadataRevision: { increment: 1 },
            });
            expect(arg.data.contentRevision).toBeUndefined();
            expect(arg.data.questionsRevision).toBeUndefined();
        });
    });
});
