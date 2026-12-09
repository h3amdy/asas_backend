/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return */
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { TeacherQuestionsService } from './teacher-questions.service';

jest.mock('../../common/helpers/lesson-revision.helper', () => ({
  bumpQuestionsRevision: jest.fn().mockResolvedValue(undefined),
}));

describe('TeacherQuestionsService — getQuestions (summary & includeDetails)', () => {
  function createHarness({
    userExists = true,
    lessonExists = true,
    hasAssignment = true,
  }: {
    userExists?: boolean;
    lessonExists?: boolean;
    hasAssignment?: boolean;
  } = {}) {
    const findManyMock = jest.fn(({ include }: any) => {
      if (include && include._count) {
        return Promise.resolve([
          {
            id: 11,
            uuid: 'q-uuid-1',
            type: 'MCQ',
            orderIndex: 1,
            questionText: 'ما ناتج ٢ + ٢؟',
            questionImageAssetId: 50,
            questionAudioAssetId: null,
            _count: {
              options: 4,
              matchingPairs: 0,
              orderingItems: 0,
              fillBlanks: 0,
            },
          },
        ]);
      }

      return Promise.resolve([
        {
          id: 11,
          uuid: 'q-uuid-1',
          type: 'MCQ',
          orderIndex: 1,
          instructionText: 'اختر الإجابة الصحيحة',
          questionText: 'ما ناتج ٢ + ٢؟',
          questionImageAssetId: 50,
          questionImageAsset: { uuid: 'img-uuid-50' },
          questionAudioAssetId: null,
          questionAudioAsset: null,
          score: 1,
          explanationText: '٢ + ٢ = ٤',
          explanationImageAssetId: null,
          explanationAudioAssetId: null,
          options: [
            {
              id: 101,
              uuid: 'opt-uuid-1',
              optionText: '٤',
              imageAssetId: null,
              imageAsset: null,
              audioAssetId: null,
              audioAsset: null,
              isCorrect: true,
              orderIndex: 1,
            },
          ],
          matchingPairs: [],
          orderingItems: [],
          fillBlanks: [],
          fillAnswers: [
            {
              id: 201,
              uuid: 'ans-uuid-1',
              blankKey: 'b1',
              answerText: '٤',
              isPrimary: true,
            },
          ],
        },
      ]);
    });

    const prisma: any = {
      user: {
        findFirst: jest.fn(() =>
          Promise.resolve(
            userExists ? { id: 7, teacher: { userId: 7 } } : null,
          ),
        ),
      },
      lessonTemplate: {
        findFirst: jest.fn(() =>
          Promise.resolve(
            lessonExists
              ? {
                  id: 33,
                  uuid: 'lesson-1',
                  schoolId: 1,
                  subjectId: 9,
                  contentRevision: 2,
                  questionsRevision: 4,
                }
              : null,
          ),
        ),
      },
      subjectSectionTeacher: {
        findFirst: jest.fn(() =>
          Promise.resolve(hasAssignment ? { id: 99 } : null),
        ),
      },
      question: {
        findMany: findManyMock,
      },
    };

    const service = new TeacherQuestionsService(prisma);
    return { service, findManyMock };
  }

  it('returns summary questions by default (includeDetails = false)', async () => {
    const { service, findManyMock } = createHarness();

    const res = await service.getQuestions(1, 'teacher-uuid', 'lesson-1');

    expect(findManyMock).toHaveBeenCalledTimes(1);
    const callArg = findManyMock.mock.calls[0][0];
    expect(callArg.include._count).toBeDefined();
    expect(res.questions).toEqual([
      {
        id: 11,
        uuid: 'q-uuid-1',
        type: 'MCQ',
        orderIndex: 1,
        questionText: 'ما ناتج ٢ + ٢؟',
        hasImage: true,
        hasAudio: false,
        optionsCount: 4,
        pairsCount: 0,
        itemsCount: 0,
        blanksCount: 0,
      },
    ]);
    expect(res.contentRevision).toBe(2);
    expect(res.questionsRevision).toBe(4);
    expect((res.questions[0] as any).options).toBeUndefined();
  });

  it('returns full formatted question details when includeDetails = true', async () => {
    const { service, findManyMock } = createHarness();

    const res = await service.getQuestions(1, 'teacher-uuid', 'lesson-1', true);

    expect(findManyMock).toHaveBeenCalledTimes(1);
    const callArg = findManyMock.mock.calls[0][0];
    expect(callArg.include.questionImageAsset).toBeDefined();
    expect(callArg.include.questionAudioAsset).toBeDefined();
    expect(callArg.include.options).toBeDefined();
    expect(callArg.include.matchingPairs).toBeDefined();
    expect(callArg.include.orderingItems).toBeDefined();
    expect(callArg.include.fillBlanks).toBeDefined();
    expect(callArg.include.fillAnswers).toBeDefined();

    expect(res.questions).toHaveLength(1);
    expect(res.questions[0]).toMatchObject({
      id: 11,
      uuid: 'q-uuid-1',
      type: 'MCQ',
      instructionText: 'اختر الإجابة الصحيحة',
      questionImageAssetUuid: 'img-uuid-50',
      explanationText: '٢ + ٢ = ٤',
      options: [
        {
          id: 101,
          uuid: 'opt-uuid-1',
          optionText: '٤',
          isCorrect: true,
          orderIndex: 1,
        },
      ],
      fillAnswers: [
        {
          id: 201,
          uuid: 'ans-uuid-1',
          blankKey: 'b1',
          answerText: '٤',
          isPrimary: true,
        },
      ],
    });
  });

  it('throws ForbiddenException when teacher lacks assignment', async () => {
    const { service } = createHarness({ hasAssignment: false });

    await expect(
      service.getQuestions(1, 'teacher-uuid', 'lesson-1', true),
    ).rejects.toThrow(ForbiddenException);
  });

  it('throws NotFoundException when lesson is missing', async () => {
    const { service } = createHarness({ lessonExists: false });

    await expect(
      service.getQuestions(1, 'teacher-uuid', 'lesson-1', true),
    ).rejects.toThrow(NotFoundException);
  });
});

