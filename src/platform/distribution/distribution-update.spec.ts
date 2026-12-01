jest.mock('sharp', () => jest.fn());

import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { DistributionService } from './distribution.service';
import { PlatformContentService } from '../../school/shared/platform-content/platform-content.service';

describe('Platform Lesson Update Distribution (Phase 2)', () => {
    describe('DistributionService', () => {
        function createBaseMockPrisma() {
            const tx: any = {
                $executeRaw: jest.fn().mockResolvedValue(1),
                contentDistribution: {
                    findUnique: jest.fn(),
                    update: jest.fn().mockResolvedValue({}),
                },
                lessonBlockItem: {
                    findMany: jest.fn().mockResolvedValue([]),
                    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
                    create: jest.fn().mockResolvedValue({ id: 1 }),
                },
                lessonContentBlock: {
                    findMany: jest.fn().mockResolvedValue([]),
                    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
                    create: jest.fn().mockResolvedValue({ id: 1 }),
                },
                question: {
                    findMany: jest.fn().mockResolvedValue([]),
                    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
                    create: jest.fn().mockResolvedValue({ id: 1 }),
                },
                questionOption: { updateMany: jest.fn(), create: jest.fn() },
                questionMatchingPair: { updateMany: jest.fn(), create: jest.fn() },
                questionOrderingItem: { updateMany: jest.fn(), create: jest.fn() },
                questionFillBlank: { updateMany: jest.fn(), create: jest.fn() },
                questionFillAnswer: { updateMany: jest.fn(), create: jest.fn() },
                lessonTemplate: {
                    update: jest.fn().mockResolvedValue({}),
                },
                lesson: {
                    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
                },
            };

            const prisma: any = {
                platformUser: {
                    findFirst: jest.fn().mockResolvedValue({
                        id: 1,
                        uuid: 'admin-uuid',
                        role: 'PLATFORM_ADMIN',
                        isActive: true,
                        isDeleted: false,
                    }),
                },
                lessonTemplate: {
                    findMany: jest.fn(),
                },
                contentDistribution: {
                    findMany: jest.fn(),
                },
                distributionBatch: {
                    create: jest.fn().mockResolvedValue({ uuid: 'batch-update-uuid' }),
                },
                $transaction: jest.fn(async (cb: any) => cb(tx)),
                __tx: tx,
            };

            return prisma;
        }

        it('forbids PLATFORM_TEACHER from getPendingUpdates / previewUpdate / pushUpdate', async () => {
            const prisma = createBaseMockPrisma();
            prisma.platformUser.findFirst.mockResolvedValue({
                id: 2,
                uuid: 'teacher-uuid',
                role: 'PLATFORM_TEACHER',
                isActive: true,
                isDeleted: false,
            });
            const service = new DistributionService(prisma);

            await expect(service.getPendingUpdates('teacher-uuid')).rejects.toThrow(
                ForbiddenException,
            );
            await expect(
                service.previewUpdate('teacher-uuid', {
                    lessonTemplateUuids: ['l-1'],
                }),
            ).rejects.toThrow(ForbiddenException);
            await expect(
                service.pushUpdate('teacher-uuid', {
                    lessonTemplateUuids: ['l-1'],
                }),
            ).rejects.toThrow(ForbiddenException);
        });

        it('blocks pushUpdate if any selected platform lesson is DRAFT (Decision 4-أ)', async () => {
            const prisma = createBaseMockPrisma();
            prisma.lessonTemplate.findMany.mockResolvedValue([
                {
                    id: 10,
                    uuid: 'lesson-1',
                    title: 'الدرس الأول',
                    status: 'DRAFT',
                    coverMediaAssetId: null,
                    templateVersion: 2,
                    contentRevision: 2,
                    questionsRevision: 1,
                    metadataRevision: 1,
                },
            ]);
            const service = new DistributionService(prisma);

            await expect(
                service.pushUpdate('admin-uuid', {
                    lessonTemplateUuids: ['lesson-1'],
                }),
            ).rejects.toThrow(BadRequestException);
        });

        it('Smart Hybrid pushUpdate auto-updates Clean Forks, notifies Customized Forks, and syncs Unforked independently', async () => {
            const prisma = createBaseMockPrisma();
            const service = new DistributionService(prisma);

            prisma.lessonTemplate.findMany.mockResolvedValue([
                {
                    id: 10,
                    uuid: 'lesson-1',
                    title: 'درس الكسور',
                    status: 'READY',
                    coverMediaAssetId: null,
                    templateVersion: 2,
                    contentRevision: 2,
                    questionsRevision: 1,
                    metadataRevision: 1,
                },
            ]);

            prisma.contentDistribution.findMany.mockResolvedValue([
                {
                    id: 101,
                    schoolId: 1,
                    sourceLessonTemplateId: 10,
                    distributedVersion: 1,
                    school: { uuid: 'sch-clean', name: 'مدرسة نظيفة' },
                },
                {
                    id: 102,
                    schoolId: 2,
                    sourceLessonTemplateId: 10,
                    distributedVersion: 1,
                    school: { uuid: 'sch-custom', name: 'مدرسة معدّلة' },
                },
                {
                    id: 103,
                    schoolId: 3,
                    sourceLessonTemplateId: 10,
                    distributedVersion: 1,
                    school: { uuid: 'sch-unforked', name: 'مدرسة غير ناسخة' },
                },
            ]);

            // Return different fork states per distribution inside independent transactions
            prisma.__tx.contentDistribution.findUnique
                .mockResolvedValueOnce({
                    id: 101,
                    isDeleted: false,
                    status: 'ACTIVE',
                    distributedVersion: 1,
                    schoolLessonTemplate: {
                        id: 501,
                        isDeleted: false,
                        coverMediaAssetId: null,
                        sourceVersion: 1,
                        sourceContentRevision: 1,
                        sourceQuestionsRevision: 1,
                        sourceMetadataRevision: 1,
                        contentModifiedLocally: false,
                        questionsModifiedLocally: false,
                    },
                })
                .mockResolvedValueOnce({
                    id: 102,
                    isDeleted: false,
                    status: 'ACTIVE',
                    distributedVersion: 1,
                    schoolLessonTemplate: {
                        id: 502,
                        isDeleted: false,
                        coverMediaAssetId: null,
                        sourceVersion: 1,
                        sourceContentRevision: 1,
                        sourceQuestionsRevision: 1,
                        sourceMetadataRevision: 1,
                        contentModifiedLocally: true,
                        questionsModifiedLocally: false,
                    },
                })
                .mockResolvedValueOnce({
                    id: 103,
                    isDeleted: false,
                    status: 'ACTIVE',
                    distributedVersion: 1,
                    schoolLessonTemplate: null,
                });

            const res = await service.pushUpdate('admin-uuid', {
                lessonTemplateUuids: ['lesson-1'],
                updateNote: 'تصحيح مثال رقم 3',
            });

            expect(res.batchUuid).toBe('batch-update-uuid');
            expect(res.batchType).toBe('UPDATE');
            expect(res.updatedAuto).toBe(1);
            expect(res.notifiedPending).toBe(1);
            expect(res.unforkedUpdated).toBe(1);
            expect(res.failed).toBe(0);
            // Independent transaction per school (3 calls)
            expect(prisma.$transaction).toHaveBeenCalledTimes(3);
            // Clean fork triggered template update + contentRevision bump; Customized fork did NOT touch schoolTemplate 502
            const touchedTemplateIds = prisma.__tx.lessonTemplate.update.mock.calls.map(
                (c: any) => c[0].where.id,
            );
            expect(touchedTemplateIds).toContain(501);
            expect(touchedTemplateIds).not.toContain(502);
            // Batch saved with batchType UPDATE and note
            expect(prisma.distributionBatch.create).toHaveBeenCalledWith(
                expect.objectContaining({
                    data: expect.objectContaining({
                        batchType: 'UPDATE',
                        updatedAuto: 1,
                        notifiedPending: 1,
                        description: 'تصحيح مثال رقم 3',
                    }),
                }),
            );
        });
    });

    describe('PlatformContentService gating & teacher actions', () => {
        it('does NOT mark state=updated when platform edited lesson without pushing (distributedVersion == sourceVersion)', async () => {
            const prisma: any = {
                user: {
                    findFirst: jest.fn().mockResolvedValue({
                        id: 7,
                        teacher: { userId: 7 },
                    }),
                },
                subjectSectionTeacher: {
                    findMany: jest.fn().mockResolvedValue([
                        {
                            subjectSection: {
                                subject: {
                                    id: 30,
                                    uuid: 'sub-uuid',
                                    dictionaryId: 99,
                                    grade: { displayName: 'الصف الرابع' },
                                    dictionary: { id: 99, uuid: 'dict-99', defaultName: 'رياضيات' },
                                },
                            },
                        },
                    ]),
                },
                contentDistribution: {
                    findMany: jest.fn().mockResolvedValue([
                        {
                            uuid: 'dist-1',
                            distributedVersion: 1,
                            distributedContentRevision: 1,
                            distributedQuestionsRevision: 1,
                            distributedMetadataRevision: 1,
                            lastUpdateNote: null,
                            lastUpdateSentAt: null,
                            dismissedVersion: null,
                            sourceLessonTemplate: {
                                uuid: 'plat-lesson-1',
                                title: 'درس 1',
                                status: 'READY',
                                ownerType: 'PLATFORM',
                                isDeleted: false,
                                subjectDictionaryId: 99,
                                templateVersion: 3, // Edited in platform, NOT pushed yet!
                                unit: { uuid: 'u-1', title: 'الوحدة 1', orderIndex: 1 },
                                subjectDictionary: { uuid: 'dict-99', defaultName: 'رياضيات' },
                                _count: { contentBlocks: 2, questions: 3 },
                            },
                            schoolLessonTemplate: {
                                id: 500,
                                uuid: 'school-lesson-1',
                                isDeleted: false,
                                sourceVersion: 1,
                                sourceContentRevision: 1,
                                sourceQuestionsRevision: 1,
                                sourceMetadataRevision: 1,
                                contentModifiedLocally: true,
                                questionsModifiedLocally: false,
                            },
                        },
                    ]),
                },
            };

            const service = new PlatformContentService(prisma);
            const result = await service.getPlatformLessons(1, 'user-uuid');

            const lesson = result.subjects[0].units[0].lessons[0];
            expect(lesson.state).toBe('forked'); // NOT 'updated' because distributedVersion is still 1!
            expect(lesson.canApplyUpdate).toBe(false);
        });

        it('blocks forkLesson when distributed platform lesson is temporarily DRAFT (Decision 4-أ)', async () => {
            const prisma: any = {
                user: {
                    findFirst: jest.fn().mockResolvedValue({
                        id: 7,
                        teacher: { userId: 7 },
                    }),
                },
                contentDistribution: {
                    findFirst: jest.fn().mockResolvedValue({
                        id: 1,
                        sourceLessonTemplate: {
                            id: 10,
                            status: 'DRAFT',
                            subjectDictionaryId: 99,
                        },
                        schoolLessonTemplate: null,
                    }),
                },
            };

            const service = new PlatformContentService(prisma);
            await expect(
                service.forkLesson(1, 'user-uuid', 'plat-lesson-1'),
            ).rejects.toThrow(BadRequestException);
        });

        it('Fix #2: blocks applyPlatformUpdate when no update was pushed yet (unpushed edits guard)', async () => {
            const tx: any = {
                $executeRaw: jest.fn().mockResolvedValue(1),
                contentDistribution: {
                    findUnique: jest.fn().mockResolvedValue({
                        id: 1,
                        isDeleted: false,
                        status: 'ACTIVE',
                        distributedVersion: 1,
                        distributedContentRevision: 1,
                        distributedQuestionsRevision: 1,
                        distributedMetadataRevision: 1,
                        dismissedVersion: null,
                        sourceLessonTemplate: {
                            id: 10,
                            uuid: 'plat-lesson-1',
                            title: 'درس 1',
                            status: 'READY',
                            coverMediaAssetId: null,
                            templateVersion: 2, // Unpushed!
                            contentRevision: 2,
                            questionsRevision: 1,
                            metadataRevision: 1,
                            isDeleted: false,
                        },
                        schoolLessonTemplate: {
                            id: 500,
                            uuid: 'school-lesson-1',
                            isDeleted: false,
                            coverMediaAssetId: null,
                            sourceVersion: 1,
                            sourceContentRevision: 1,
                            sourceQuestionsRevision: 1,
                            sourceMetadataRevision: 1,
                            contentModifiedLocally: false,
                            questionsModifiedLocally: false,
                            metadataModifiedLocally: false,
                        },
                    }),
                },
            };

            const prisma: any = {
                user: {
                    findFirst: jest.fn().mockResolvedValue({
                        id: 7,
                        teacher: { userId: 7 },
                    }),
                },
                subjectSectionTeacher: {
                    findFirst: jest.fn().mockResolvedValue({ id: 1 }),
                },
                contentDistribution: {
                    findFirst: jest.fn().mockResolvedValue({
                        id: 1,
                        sourceLessonTemplate: {
                            id: 10,
                            status: 'READY',
                            subjectDictionaryId: 99,
                        },
                        schoolLessonTemplate: { id: 500, isDeleted: false },
                    }),
                },
                $transaction: jest.fn(async (cb: any) => cb(tx)),
            };

            const service = new PlatformContentService(prisma);
            await expect(
                service.applyPlatformUpdate(1, 'user-uuid', 'plat-lesson-1', 'ALL'),
            ).rejects.toThrow(BadRequestException);
        });

        it('Fix #5: treats fork with metadataModifiedLocally=true (title/cover customized) as Customized Fork', async () => {
            const tx: any = {
                $executeRaw: jest.fn().mockResolvedValue(1),
                contentDistribution: {
                    findUnique: jest.fn().mockResolvedValue({
                        id: 201,
                        isDeleted: false,
                        status: 'ACTIVE',
                        distributedVersion: 1,
                        schoolLessonTemplate: {
                            id: 601,
                            isDeleted: false,
                            coverMediaAssetId: null,
                            sourceVersion: 1,
                            sourceContentRevision: 1,
                            sourceQuestionsRevision: 1,
                            sourceMetadataRevision: 1,
                            contentModifiedLocally: false,
                            questionsModifiedLocally: false,
                            metadataModifiedLocally: true, // Teacher renamed title locally!
                        },
                    }),
                    update: jest.fn().mockResolvedValue({}),
                },
                lessonTemplate: { update: jest.fn() },
            };

            const prisma: any = {
                platformUser: {
                    findFirst: jest.fn().mockResolvedValue({
                        id: 1,
                        uuid: 'admin-uuid',
                        role: 'PLATFORM_ADMIN',
                        isActive: true,
                        isDeleted: false,
                    }),
                },
                lessonTemplate: {
                    findMany: jest.fn().mockResolvedValue([
                        {
                            id: 10,
                            uuid: 'lesson-1',
                            title: 'عنوان منصة جديد',
                            status: 'READY',
                            coverMediaAssetId: null,
                            templateVersion: 2,
                            contentRevision: 1,
                            questionsRevision: 1,
                            metadataRevision: 2,
                        },
                    ]),
                },
                contentDistribution: {
                    findMany: jest.fn().mockResolvedValue([
                        {
                            id: 201,
                            schoolId: 1,
                            sourceLessonTemplateId: 10,
                            distributedVersion: 1,
                            school: { uuid: 'sch-title-custom', name: 'مدرسة خصصت العنوان' },
                        },
                    ]),
                },
                distributionBatch: {
                    create: jest.fn().mockResolvedValue({ uuid: 'batch-meta-uuid' }),
                },
                $transaction: jest.fn(async (cb: any) => cb(tx)),
            };

            const service = new DistributionService(prisma);
            const res = await service.pushUpdate('admin-uuid', {
                lessonTemplateUuids: ['lesson-1'],
            });

            expect(res.updatedAuto).toBe(0);
            expect(res.notifiedPending).toBe(1);
            expect(tx.lessonTemplate.update).not.toHaveBeenCalled();
        });
    });
});
