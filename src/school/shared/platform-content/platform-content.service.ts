// src/school/shared/platform-content/platform-content.service.ts
import {
    BadRequestException,
    ConflictException,
    ForbiddenException,
    Injectable,
    NotFoundException,
    Optional,
} from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { MediaAccessPolicyService } from '../../../shared/media/media-access-policy.service';
import { MediaLifecycleService } from '../../../shared/media/media-lifecycle.service';
import {
    applyPlatformUpdateToSchoolTemplateTx,
    computeSchoolForkPendingUpdate,
    copyBlocksAndItemsTx,
    copyQuestionsTx,
    PlatformUpdateScope,
} from './platform-lesson-sync.helper';
import {
    assertMinimumQuestionsForForkPublish,
    assertMinimumQuestionsForPlatformUpdate,
} from '../../../common/validation/lesson-questions.rule';

/**
 * 📖 خدمة محتوى المنصة — مكتبة المنصة للمعلم
 *
 * توفر:
 * 1. عرض دروس المنصة الموزعة للمدرسة
 * 2. تفاصيل درس كاملة (blocks + items + questions)
 * 3. Fork: نسخ درس إلى دروس المعلم
 * 4. Fork & Publish: نسخ + نشر مباشر مع استهداف شُعب
 */
@Injectable()
export class PlatformContentService {
    private readonly mediaLifecycle: MediaLifecycleService;

    constructor(
        private readonly prisma: PrismaService,
        @Optional() mediaLifecycle?: MediaLifecycleService,
        @Optional() mediaAccessPolicy?: MediaAccessPolicyService,
    ) {
        const policy =
            mediaAccessPolicy ?? new MediaAccessPolicyService(this.prisma);
        this.mediaLifecycle =
            mediaLifecycle ?? new MediaLifecycleService(policy);
    }

    // ─── Helpers ─────────────────────────────────────────────

    /**
     * جلب سياق المعلم والتحقق من صلاحياته
     */
    private async getTeacherContext(schoolId: number, userUuid: string) {
        const user = await this.prisma.user.findFirst({
            where: {
                uuid: userUuid,
                schoolId,
                isDeleted: false,
                isActive: true,
            },
            include: { teacher: { select: { userId: true } } },
        });
        if (!user || !user.teacher) {
            throw new ForbiddenException('ليس لديك صلاحية لهذا الإجراء');
        }
        return { userId: user.id, teacherId: user.teacher.userId };
    }

    /**
     * جلب المواد المسندة للمعلم التي لديها subjectDictionaryId مع سلسلة النشاط والعزل الكاملة
     */
    private async getTeacherSubjectsWithDict(schoolId: number, teacherId: number) {
        const assignments = await this.prisma.subjectSectionTeacher.findMany({
            where: {
                teacherId,
                isDeleted: false,
                isActive: true,
                subjectSection: {
                    isDeleted: false,
                    isActive: true,
                    section: {
                        isDeleted: false,
                        isActive: true,
                        grade: {
                            schoolId,
                            isDeleted: false,
                            isActive: true,
                        },
                    },
                    subject: {
                        schoolId,
                        isDeleted: false,
                        isActive: true,
                        dictionaryId: { not: null },
                        dictionary: {
                            isDeleted: false,
                            isActive: true,
                        },
                    },
                },
            },
            include: {
                subjectSection: {
                    include: {
                        subject: {
                            include: {
                                grade: true,
                                dictionary: true,
                            },
                        },
                    },
                },
            },
        });

        // Deduplicate by subject id
        const subjectMap = new Map<number, typeof assignments[0]['subjectSection']['subject']>();
        for (const a of assignments) {
            const sub = a.subjectSection.subject;
            if (!subjectMap.has(sub.id)) {
                subjectMap.set(sub.id, sub);
            }
        }
        return Array.from(subjectMap.values());
    }

    /**
     * SEC-TCH-03: التحقق المشترك من إسناد نشط فعلي للمعلم على مادة مدرسية نشطة بالمدرسة
     */
    private async findActiveTeacherSubjectAssignment(
        schoolId: number,
        teacherId: number,
        dictionaryId: number,
    ) {
        return this.prisma.subjectSectionTeacher.findFirst({
            where: {
                teacherId,
                isDeleted: false,
                isActive: true,
                subjectSection: {
                    isDeleted: false,
                    isActive: true,
                    section: {
                        isDeleted: false,
                        isActive: true,
                        grade: {
                            schoolId,
                            isDeleted: false,
                            isActive: true,
                        },
                    },
                    subject: {
                        schoolId,
                        dictionaryId,
                        isDeleted: false,
                        isActive: true,
                        dictionary: {
                            isDeleted: false,
                            isActive: true,
                        },
                    },
                },
            },
            include: {
                subjectSection: {
                    include: {
                        subject: true,
                    },
                },
            },
        });
    }

    // ═══════════════════════════════════════════════════════════
    //  1. قائمة دروس المنصة الموزعة
    // ═══════════════════════════════════════════════════════════

    async getPlatformLessons(schoolId: number, userUuid: string) {
        const { userId, teacherId } = await this.getTeacherContext(schoolId, userUuid);
        const teacherSubjects = await this.getTeacherSubjectsWithDict(schoolId, teacherId);

        if (teacherSubjects.length === 0) {
            return { subjects: [] };
        }

        // جمع dictionaryIds للمواد المسندة
        const dictIds = teacherSubjects
            .map((s) => s.dictionaryId!)
            .filter((id) => id != null);

        // جلب التوزيعات النشطة لهذه المدرسة
        const allDistributions = await this.prisma.contentDistribution.findMany({
            where: {
                schoolId,
                status: 'ACTIVE',
                isDeleted: false,
            },
            include: {
                sourceLessonTemplate: {
                    include: {
                        unit: { select: { uuid: true, title: true, orderIndex: true } },
                        subjectDictionary: { select: { uuid: true, defaultName: true } },
                        _count: {
                            select: {
                                contentBlocks: { where: { isDeleted: false } },
                                questions: { where: { isDeleted: false } },
                            },
                        },
                    },
                },
                schoolLessonTemplate: {
                    select: {
                        id: true,
                        uuid: true,
                        isDeleted: true,
                        sourceVersion: true,
                        sourceContentRevision: true,
                        sourceQuestionsRevision: true,
                        sourceMetadataRevision: true,
                        contentModifiedLocally: true,
                        questionsModifiedLocally: true,
                        metadataModifiedLocally: true,
                    },
                },
            },
        });

        // تصفية: فقط دروس المنصة المرتبطة بمواد المعلم
        const distributions = allDistributions.filter((d) => {
            const src = d.sourceLessonTemplate;
            return src
                && !src.isDeleted
                && src.ownerType === 'PLATFORM'
                && src.subjectDictionaryId != null
                && dictIds.includes(src.subjectDictionaryId);
        });

        // تجميع حسب المادة → الوحدة → الدروس
        type SubjectGroup = {
            subjectDictUuid: string;
            subjectName: string;
            gradeName: string;
            schoolSubjectUuid: string;
            units: Map<string, {
                unitUuid: string;
                unitTitle: string;
                orderIndex: number;
                lessons: any[];
            }>;
        };

        const subjectGroups = new Map<number, SubjectGroup>();

        for (const dist of distributions) {
            const src = dist.sourceLessonTemplate;
            const dictId = src.subjectDictionaryId!;
            const teacherSub = teacherSubjects.find((s) => s.dictionaryId === dictId);
            if (!teacherSub) continue;

            if (!subjectGroups.has(dictId)) {
                subjectGroups.set(dictId, {
                    subjectDictUuid: src.subjectDictionary!.uuid,
                    subjectName: src.subjectDictionary!.defaultName,
                    gradeName: teacherSub.grade.displayName,
                    schoolSubjectUuid: teacherSub.uuid,
                    units: new Map(),
                });
            }

            const group = subjectGroups.get(dictId)!;
            const unitKey = src.unit?.uuid ?? '__no_unit__';

            if (!group.units.has(unitKey)) {
                group.units.set(unitKey, {
                    unitUuid: src.unit?.uuid ?? '',
                    unitTitle: src.unit?.title ?? 'بدون وحدة',
                    orderIndex: src.unit?.orderIndex ?? 0,
                    lessons: [],
                });
            }

            // تحديد الحالة (بناءً على distributedVersion المُرسَل رسمياً وليس templateVersion مباشرة)
            const forkedTemplate = dist.schoolLessonTemplate;
            const isForked = Boolean(forkedTemplate && !forkedTemplate.isDeleted);
            let state: 'new' | 'updated' | 'forked' = 'new';
            let updateParts = { content: false, questions: false, metadata: false };

            if (isForked && forkedTemplate) {
                const pending = computeSchoolForkPendingUpdate(dist, forkedTemplate);
                if (pending.hasUpdate) {
                    state = 'updated';
                    updateParts = pending.parts;
                } else {
                    state = 'forked';
                }
            }

            const isPlatformReady = ['READY', 'PUBLISHED'].includes(src.status);
            const hasNoUnpushedPlatformEdits =
                src.templateVersion <= dist.distributedVersion;

            group.units.get(unitKey)!.lessons.push({
                distributionUuid: dist.uuid,
                lessonUuid: src.uuid,
                title: src.title,
                status: src.status,
                templateVersion: src.templateVersion,
                distributedVersion: dist.distributedVersion,
                blocksCount: src._count.contentBlocks,
                questionsCount: src._count.questions,
                state,
                forkedLessonUuid: isForked ? forkedTemplate!.uuid : null,
                sourceVersionAtFork: isForked ? forkedTemplate!.sourceVersion : null,
                updateNote: state === 'updated' ? (dist.lastUpdateNote ?? null) : null,
                lastUpdateSentAt: dist.lastUpdateSentAt ?? null,
                contentUpdated: updateParts.content,
                questionsUpdated: updateParts.questions,
                metadataUpdated: updateParts.metadata,
                contentModifiedLocally: isForked ? forkedTemplate!.contentModifiedLocally : false,
                questionsModifiedLocally: isForked ? forkedTemplate!.questionsModifiedLocally : false,
                metadataModifiedLocally: isForked ? forkedTemplate!.metadataModifiedLocally : false,
                canFork: !isForked && isPlatformReady,
                canApplyUpdate:
                    state === 'updated' &&
                    isPlatformReady &&
                    hasNoUnpushedPlatformEdits,
            });
        }

        // تحويل Map → مصفوفة مرتبة
        const subjects = Array.from(subjectGroups.values()).map((group) => ({
            subjectDictUuid: group.subjectDictUuid,
            subjectName: group.subjectName,
            gradeName: group.gradeName,
            schoolSubjectUuid: group.schoolSubjectUuid,
            units: Array.from(group.units.values())
                .sort((a, b) => a.orderIndex - b.orderIndex)
                .map((u) => ({
                    unitUuid: u.unitUuid,
                    unitTitle: u.unitTitle,
                    lessons: u.lessons,
                })),
        }));

        return { subjects };
    }

    // ═══════════════════════════════════════════════════════════
    //  2. تفاصيل درس المنصة
    // ═══════════════════════════════════════════════════════════

    async getPlatformLessonDetail(
        schoolId: number,
        userUuid: string,
        lessonUuid: string,
    ) {
        const { userId, teacherId } = await this.getTeacherContext(schoolId, userUuid);

        // التحقق أن الدرس موزع لهذه المدرسة
        const distribution = await this.prisma.contentDistribution.findFirst({
            where: {
                schoolId,
                status: 'ACTIVE',
                isDeleted: false,
                sourceLessonTemplate: {
                    uuid: lessonUuid,
                    ownerType: 'PLATFORM',
                    isDeleted: false,
                },
            },
            include: {
                sourceLessonTemplate: {
                    select: {
                        id: true,
                        subjectDictionaryId: true,
                    },
                },
            },
        });

        if (!distribution) {
            throw new NotFoundException('هذا الدرس غير متاح لمدرستك');
        }

        const sourceDictId = distribution.sourceLessonTemplate?.subjectDictionaryId;
        if (!sourceDictId) {
            throw new ForbiddenException('ليس لديك صلاحية لهذه المادة');
        }

        // SEC-TCH-03: التحقق أن المعلم مسند فعلياً وبشكل نشط لشعبة ومادة مدرسية نشطة مرتبطة بنفس SubjectDictionary
        const assignment = await this.findActiveTeacherSubjectAssignment(
            schoolId,
            teacherId,
            sourceDictId,
        );

        if (!assignment) {
            throw new ForbiddenException('ليس لديك صلاحية لهذه المادة');
        }

        // جلب الدرس مع كامل المحتوى
        const lesson = await this.prisma.lessonTemplate.findFirst({
            where: { uuid: lessonUuid, ownerType: 'PLATFORM', isDeleted: false },
            include: {
                contentBlocks: {
                    where: { isDeleted: false },
                    orderBy: { orderIndex: 'asc' },
                    include: {
                        items: {
                            where: { isDeleted: false },
                            orderBy: { orderIndex: 'asc' },
                            include: {
                                mediaAsset: { select: { uuid: true, kind: true, isDeleted: true } },
                            },
                        },
                    },
                },
                questions: {
                    where: { isDeleted: false },
                    orderBy: { orderIndex: 'asc' },
                    include: {
                        options: {
                            where: { isDeleted: false },
                            orderBy: { orderIndex: 'asc' },
                            include: {
                                imageAsset: { select: { uuid: true, kind: true } },
                                audioAsset: { select: { uuid: true, kind: true } },
                            },
                        },
                        matchingPairs: {
                            where: { isDeleted: false },
                            include: {
                                leftImageAsset: { select: { uuid: true, kind: true } },
                                leftAudioAsset: { select: { uuid: true, kind: true } },
                                rightImageAsset: { select: { uuid: true, kind: true } },
                                rightAudioAsset: { select: { uuid: true, kind: true } },
                            },
                        },
                        orderingItems: {
                            where: { isDeleted: false },
                            orderBy: { orderIndex: 'asc' },
                            include: {
                                imageAsset: { select: { uuid: true, kind: true } },
                                audioAsset: { select: { uuid: true, kind: true } },
                            },
                        },
                        fillBlanks: { where: { isDeleted: false }, orderBy: { orderIndex: 'asc' } },
                        fillAnswers: { where: { isDeleted: false } },
                        questionImageAsset: { select: { uuid: true, kind: true } },
                        questionAudioAsset: { select: { uuid: true, kind: true } },
                    },
                },
            },
        });

        if (!lesson) {
            throw new NotFoundException('الدرس غير موجود');
        }

        return {
            uuid: lesson.uuid,
            title: lesson.title,
            templateVersion: lesson.templateVersion,
            isReadOnly: true,
            blocks: lesson.contentBlocks.map((b) => ({
                uuid: b.uuid,
                title: b.title,
                orderIndex: b.orderIndex,
                items: b.items
                    .filter((item) => item.mediaAsset?.isDeleted !== true)
                    .map((item) => ({
                    uuid: item.uuid,
                    itemType: item.itemType,
                    orderIndex: item.orderIndex,
                    textContent: item.textContent,
                    mediaAssetUuid: item.mediaAsset?.uuid ?? null,
                    mediaAssetKind: item.mediaAsset?.kind ?? null,
                    caption: item.caption,
                })),
            })),
            questions: lesson.questions.map((q) => ({
                uuid: q.uuid,
                type: q.type,
                orderIndex: q.orderIndex,
                questionText: q.questionText,
                instructionText: q.instructionText,
                explanationText: q.explanationText,
                questionImageAssetUuid: q.questionImageAsset?.uuid ?? null,
                questionAudioAssetUuid: q.questionAudioAsset?.uuid ?? null,
                score: q.score,
                options: q.options.map((o) => ({
                    uuid: o.uuid,
                    optionText: o.optionText,
                    imageAssetUuid: o.imageAsset?.uuid ?? null,
                    audioAssetUuid: o.audioAsset?.uuid ?? null,
                    isCorrect: o.isCorrect,
                    orderIndex: o.orderIndex,
                })),
                matchingPairs: q.matchingPairs.map((p) => ({
                    uuid: p.uuid,
                    pairKey: p.pairKey,
                    leftText: p.leftText,
                    leftImageAssetUuid: p.leftImageAsset?.uuid ?? null,
                    leftAudioAssetUuid: p.leftAudioAsset?.uuid ?? null,
                    rightText: p.rightText,
                    rightImageAssetUuid: p.rightImageAsset?.uuid ?? null,
                    rightAudioAssetUuid: p.rightAudioAsset?.uuid ?? null,
                })),
                orderingItems: q.orderingItems.map((oi) => ({
                    uuid: oi.uuid,
                    itemText: oi.itemText,
                    imageAssetUuid: oi.imageAsset?.uuid ?? null,
                    audioAssetUuid: oi.audioAsset?.uuid ?? null,
                    correctIndex: oi.correctIndex,
                    orderIndex: oi.orderIndex,
                })),
                fillBlanks: q.fillBlanks.map((fb) => ({
                    uuid: fb.uuid,
                    blankKey: fb.blankKey,
                    orderIndex: fb.orderIndex,
                    placeholder: fb.placeholder,
                })),
                fillAnswers: q.fillAnswers.map((fa) => ({
                    uuid: fa.uuid,
                    blankKey: fa.blankKey,
                    answerText: fa.answerText,
                    isPrimary: fa.isPrimary,
                })),
            })),
        };
    }

    // ═══════════════════════════════════════════════════════════
    //  3. Fork — نسخ درس إلى دروس المعلم
    // ═══════════════════════════════════════════════════════════

    async forkLesson(
        schoolId: number,
        userUuid: string,
        lessonUuid: string,
    ) {
        const { userId, teacherId } = await this.getTeacherContext(schoolId, userUuid);

        // 1. التحقق من التوزيع
        const distribution = await this.prisma.contentDistribution.findFirst({
            where: {
                schoolId,
                status: 'ACTIVE',
                isDeleted: false,
                sourceLessonTemplate: {
                    uuid: lessonUuid,
                    ownerType: 'PLATFORM',
                    isDeleted: false,
                },
            },
            include: {
                sourceLessonTemplate: {
                    include: {
                        subjectDictionary: true,
                        unit: true,
                    },
                },
                schoolLessonTemplate: { select: { id: true, isDeleted: true } },
            },
        });

        if (!distribution) {
            throw new NotFoundException('هذا الدرس غير متاح لمدرستك');
        }

        // 2. التحقق من عدم النسخ المسبق
        if (distribution.schoolLessonTemplate && !distribution.schoolLessonTemplate.isDeleted) {
            throw new ConflictException('تم نسخ هذا الدرس مسبقاً');
        }

        const source = distribution.sourceLessonTemplate;
        if (!['READY', 'PUBLISHED'].includes(source.status)) {
            throw new BadRequestException(
                'هذا الدرس قيد التعديل حالياً من قبل المنصة، يرجى المحاولة لاحقاً',
            );
        }
        const dictId = source.subjectDictionaryId;

        if (!dictId) {
            throw new BadRequestException('الدرس غير مرتبط بمادة رسمية');
        }

        // 3. إيجاد المادة المدرسية المرتبطة بنفس SubjectDictionary
        const schoolSubject = await this.prisma.subject.findFirst({
            where: {
                schoolId,
                dictionaryId: dictId,
                isDeleted: false,
                isActive: true,
            },
        });

        if (!schoolSubject) {
            throw new BadRequestException('لا توجد مادة مدرسية مرتبطة بهذه المادة الرسمية');
        }

        // SEC-TCH-03: التحقق أن المعلم مسند فعلياً وبشكل نشط لشعبة ومادة مدرسية نشطة بالمدرسة نفسها
        const assignment = await this.findActiveTeacherSubjectAssignment(
            schoolId,
            teacherId,
            dictId,
        );

        if (!assignment) {
            throw new ForbiddenException('ليس لديك صلاحية لهذه المادة');
        }

        const targetSubject = assignment.subjectSection.subject;

        // 4. إيجاد أو إنشاء الوحدة بنفس الاسم
        let targetUnitId: number | null = null;
        if (source.unit) {
            let unit = await this.prisma.unit.findFirst({
                where: {
                    subjectId: targetSubject.id,
                    title: source.unit.title,
                    isDeleted: false,
                },
            });

            if (!unit) {
                // إنشاء وحدة جديدة بنفس الاسم
                const maxOrder = await this.prisma.unit.aggregate({
                    where: { subjectId: targetSubject.id, isDeleted: false },
                    _max: { orderIndex: true },
                });

                unit = await this.prisma.unit.create({
                    data: {
                        subjectId: targetSubject.id,
                        title: source.unit.title,
                        orderIndex: (maxOrder._max.orderIndex ?? 0) + 1,
                    },
                });
            }
            targetUnitId = unit.id;
        }

        // 5. Deep copy in transaction (with advisory lock to prevent double-fork / race with pushUpdate)
        return await this.prisma.$transaction(
            async (tx) => {
                await tx.$executeRaw`SELECT pg_advisory_xact_lock(${schoolId}::int, ${source.id}::int)`;

                const lockedDist = await tx.contentDistribution.findUnique({
                    where: { id: distribution.id },
                    include: {
                        schoolLessonTemplate: {
                            select: { id: true, isDeleted: true },
                        },
                    },
                });
                if (
                    !lockedDist ||
                    lockedDist.isDeleted ||
                    lockedDist.status !== 'ACTIVE'
                ) {
                    throw new NotFoundException('هذا الدرس غير متاح لمدرستك');
                }
                if (
                    lockedDist.schoolLessonTemplate &&
                    !lockedDist.schoolLessonTemplate.isDeleted
                ) {
                    throw new ConflictException('تم نسخ هذا الدرس مسبقاً');
                }

                // ترتيب آمن
                const maxOrder = await tx.lessonTemplate.aggregate({
                    where: {
                        unitId: targetUnitId,
                        isDeleted: false,
                    },
                    _max: { orderIndex: true },
                });
                const newOrderIndex = (maxOrder._max.orderIndex ?? 0) + 1;

                // 5a. نسخ LessonTemplate
                const newTemplate = await tx.lessonTemplate.create({
                    data: {
                        ownerType: 'SCHOOL',
                        schoolId,
                        subjectId: targetSubject.id,
                        unitId: targetUnitId,
                        title: source.title,
                        orderIndex: newOrderIndex,
                        status: 'DRAFT',
                        coverMediaAssetId: source.coverMediaAssetId,
                        templateVersion: 1,
                        sourceTemplateId: source.id,
                        sourceVersion: source.templateVersion,
                        sourceContentRevision: source.contentRevision,
                        sourceQuestionsRevision: source.questionsRevision,
                        sourceMetadataRevision: source.metadataRevision,
                        contentModifiedLocally: false,
                        questionsModifiedLocally: false,
                        metadataModifiedLocally: false,
                        createdByUserId: userId,
                    },
                });

                // 5b. نسخ ContentBlocks + Items
                await this.copyBlocksAndItems(tx, source.id, newTemplate.id);

                // 5c. نسخ Questions + all sub-types
                await this.copyQuestions(tx, source.id, newTemplate.id);

                // 5d. تحديث ContentDistribution ومزامنة رقم الإصدار الموزّع مع أحدث نسخة جاهزة
                await tx.contentDistribution.update({
                    where: { id: lockedDist.id },
                    data: {
                        schoolLessonTemplateId: newTemplate.id,
                        distributedVersion: Math.max(
                            lockedDist.distributedVersion,
                            source.templateVersion,
                        ),
                        distributedContentRevision: Math.max(
                            lockedDist.distributedContentRevision,
                            source.contentRevision,
                        ),
                        distributedQuestionsRevision: Math.max(
                            lockedDist.distributedQuestionsRevision,
                            source.questionsRevision,
                        ),
                        distributedMetadataRevision: Math.max(
                            lockedDist.distributedMetadataRevision,
                            source.metadataRevision,
                        ),
                        dismissedVersion: null,
                    },
                });

                return {
                    schoolLesson: {
                        uuid: newTemplate.uuid,
                        title: newTemplate.title,
                        status: newTemplate.status,
                        sourceTemplateId: source.id,
                        sourceVersion: source.templateVersion,
                    },
                    message: 'تم إضافة الدرس إلى دروسك — يمكنك تعديله ونشره الآن',
                };
            },
            { timeout: 15000 },
        );
    }

    // ═══════════════════════════════════════════════════════════
    //  4. Fork for Publish — نسخ الدرس تمهيداً للنشر عبر المسار العادي
    //
    //  قاعدة معمارية (DEC-020 §11 #4 / DEC-021 §3):
    //    Fork يُنشئ LessonTemplate فقط بحالة READY.
    //    لا يُنشئ Lesson ولا LessonTarget ولا يُعدّل status/publishedAt.
    //    النشر يتم عبر: saveTargeting() → publishLesson() → LessonDeliveryEngine.
    // ═══════════════════════════════════════════════════════════

    async forkForPublish(
        schoolId: number,
        userUuid: string,
        lessonUuid: string,
    ) {
        const { userId, teacherId } = await this.getTeacherContext(schoolId, userUuid);

        // 1. التحقق من التوزيع (نفس منطق fork)
        const distribution = await this.prisma.contentDistribution.findFirst({
            where: {
                schoolId,
                status: 'ACTIVE',
                isDeleted: false,
                sourceLessonTemplate: {
                    uuid: lessonUuid,
                    ownerType: 'PLATFORM',
                    isDeleted: false,
                },
            },
            include: {
                sourceLessonTemplate: {
                    include: {
                        subjectDictionary: true,
                        unit: true,
                    },
                },
                schoolLessonTemplate: { select: { id: true, isDeleted: true } },
            },
        });

        if (!distribution) {
            throw new NotFoundException('هذا الدرس غير متاح لمدرستك');
        }

        if (distribution.schoolLessonTemplate && !distribution.schoolLessonTemplate.isDeleted) {
            throw new ConflictException('تم نسخ هذا الدرس مسبقاً');
        }

        const source = distribution.sourceLessonTemplate;
        if (!['READY', 'PUBLISHED'].includes(source.status)) {
            throw new BadRequestException(
                'هذا الدرس قيد التعديل حالياً من قبل المنصة، يرجى المحاولة لاحقاً',
            );
        }

        const sourceQuestionsCount = await this.prisma.question.count({
            where: { templateId: source.id, isDeleted: false },
        });
        assertMinimumQuestionsForForkPublish(sourceQuestionsCount);
        const dictId = source.subjectDictionaryId;

        if (!dictId) {
            throw new BadRequestException('الدرس غير مرتبط بمادة رسمية');
        }

        // المادة المدرسية
        const schoolSubject = await this.prisma.subject.findFirst({
            where: { schoolId, dictionaryId: dictId, isDeleted: false, isActive: true },
        });
        if (!schoolSubject) {
            throw new BadRequestException('لا توجد مادة مدرسية مرتبطة');
        }

        // SEC-TCH-03: التحقق من الصلاحية عبر سلسلة النشاط الكاملة والعزل المدرسي
        const assignment = await this.findActiveTeacherSubjectAssignment(
            schoolId,
            teacherId,
            dictId,
        );
        if (!assignment) {
            throw new ForbiddenException('ليس لديك صلاحية لهذه المادة');
        }

        const targetSubject = assignment.subjectSection.subject;

        // الوحدة
        let targetUnitId: number | null = null;
        if (source.unit) {
            let unit = await this.prisma.unit.findFirst({
                where: { subjectId: targetSubject.id, title: source.unit.title, isDeleted: false },
            });
            if (!unit) {
                const maxOrder = await this.prisma.unit.aggregate({
                    where: { subjectId: targetSubject.id, isDeleted: false },
                    _max: { orderIndex: true },
                });
                unit = await this.prisma.unit.create({
                    data: {
                        subjectId: targetSubject.id,
                        title: source.unit.title,
                        orderIndex: (maxOrder._max.orderIndex ?? 0) + 1,
                    },
                });
            }
            targetUnitId = unit.id;
        }

        // Transaction: Fork LessonTemplate فقط — بحالة READY (مع قفل تزامني)
        return await this.prisma.$transaction(
            async (tx) => {
                await tx.$executeRaw`SELECT pg_advisory_xact_lock(${schoolId}::int, ${source.id}::int)`;

                const lockedDist = await tx.contentDistribution.findUnique({
                    where: { id: distribution.id },
                    include: {
                        schoolLessonTemplate: {
                            select: { id: true, isDeleted: true },
                        },
                    },
                });
                if (
                    !lockedDist ||
                    lockedDist.isDeleted ||
                    lockedDist.status !== 'ACTIVE'
                ) {
                    throw new NotFoundException('هذا الدرس غير متاح لمدرستك');
                }
                if (
                    lockedDist.schoolLessonTemplate &&
                    !lockedDist.schoolLessonTemplate.isDeleted
                ) {
                    throw new ConflictException('تم نسخ هذا الدرس مسبقاً');
                }

                // إعادة فحص عدد أسئلة المصدر داخل المعاملة المقفلة لمنع سباق التزامن
                const liveSourceQuestionsCount = await tx.question.count({
                    where: { templateId: source.id, isDeleted: false },
                });
                assertMinimumQuestionsForForkPublish(liveSourceQuestionsCount);

                // ترتيب آمن
                const maxOrder = await tx.lessonTemplate.aggregate({
                    where: { unitId: targetUnitId, isDeleted: false },
                    _max: { orderIndex: true },
                });
                const newOrderIndex = (maxOrder._max.orderIndex ?? 0) + 1;

                // Fork LessonTemplate — READY وليس PUBLISHED
                // (READY لأن المحتوى منسوخ من المنصة ومكتمل — saveTargeting يشترط READY)
                const newTemplate = await tx.lessonTemplate.create({
                    data: {
                        ownerType: 'SCHOOL',
                        schoolId,
                        subjectId: targetSubject.id,
                        unitId: targetUnitId,
                        title: source.title,
                        orderIndex: newOrderIndex,
                        status: 'READY',
                        coverMediaAssetId: source.coverMediaAssetId,
                        templateVersion: 1,
                        sourceTemplateId: source.id,
                        sourceVersion: source.templateVersion,
                        sourceContentRevision: source.contentRevision,
                        sourceQuestionsRevision: source.questionsRevision,
                        sourceMetadataRevision: source.metadataRevision,
                        contentModifiedLocally: false,
                        questionsModifiedLocally: false,
                        metadataModifiedLocally: false,
                        createdByUserId: userId,
                    },
                });

                // Copy content
                await this.copyBlocksAndItems(tx, source.id, newTemplate.id);
                await this.copyQuestions(tx, source.id, newTemplate.id);

                // Update distribution
                await tx.contentDistribution.update({
                    where: { id: lockedDist.id },
                    data: {
                        schoolLessonTemplateId: newTemplate.id,
                        distributedVersion: Math.max(
                            lockedDist.distributedVersion,
                            source.templateVersion,
                        ),
                        distributedContentRevision: Math.max(
                            lockedDist.distributedContentRevision,
                            source.contentRevision,
                        ),
                        distributedQuestionsRevision: Math.max(
                            lockedDist.distributedQuestionsRevision,
                            source.questionsRevision,
                        ),
                        distributedMetadataRevision: Math.max(
                            lockedDist.distributedMetadataRevision,
                            source.metadataRevision,
                        ),
                        dismissedVersion: null,
                    },
                });

                // لا Lesson، لا LessonTarget، لا DeliveryLog
                // النشر يتم عبر المسار العادي: saveTargeting → publishLesson → DeliveryEngine

                return {
                    schoolLesson: {
                        uuid: newTemplate.uuid,
                        title: newTemplate.title,
                        status: 'READY',
                    },
                    message: 'تم نسخ الدرس — حدد الشعب وانشره',
                };
            },
            { timeout: 15000 },
        );
    }

    // ═══════════════════════════════════════════════════════════
    //  5. Apply Platform Update — تطبيق تحديث المنصة على نسخة المعلم
    // ═══════════════════════════════════════════════════════════

    async applyPlatformUpdate(
        schoolId: number,
        userUuid: string,
        lessonUuid: string,
        scope: PlatformUpdateScope = 'ALL',
    ) {
        const { userId, teacherId } = await this.getTeacherContext(schoolId, userUuid);

        const distribution = await this.prisma.contentDistribution.findFirst({
            where: {
                schoolId,
                status: 'ACTIVE',
                isDeleted: false,
                sourceLessonTemplate: {
                    uuid: lessonUuid,
                    ownerType: 'PLATFORM',
                    isDeleted: false,
                },
            },
            include: {
                sourceLessonTemplate: {
                    select: {
                        id: true,
                        uuid: true,
                        title: true,
                        status: true,
                        subjectDictionaryId: true,
                        coverMediaAssetId: true,
                        templateVersion: true,
                        contentRevision: true,
                        questionsRevision: true,
                        metadataRevision: true,
                    },
                },
                schoolLessonTemplate: {
                    select: {
                        id: true,
                        uuid: true,
                        isDeleted: true,
                        coverMediaAssetId: true,
                        sourceVersion: true,
                        sourceContentRevision: true,
                        sourceQuestionsRevision: true,
                        sourceMetadataRevision: true,
                        contentModifiedLocally: true,
                        questionsModifiedLocally: true,
                        metadataModifiedLocally: true,
                    },
                },
            },
        });

        if (!distribution) {
            throw new NotFoundException('هذا الدرس غير متاح لمدرستك');
        }

        const source = distribution.sourceLessonTemplate;
        if (!source.subjectDictionaryId) {
            throw new ForbiddenException('ليس لديك صلاحية لهذه المادة');
        }

        const assignment = await this.findActiveTeacherSubjectAssignment(
            schoolId,
            teacherId,
            source.subjectDictionaryId,
        );
        if (!assignment) {
            throw new ForbiddenException('ليس لديك صلاحية لهذه المادة');
        }

        if (!['READY', 'PUBLISHED'].includes(source.status)) {
            throw new BadRequestException(
                'هذا الدرس قيد التعديل حالياً من قبل المنصة، يرجى المحاولة لاحقاً',
            );
        }

        const schoolFork = distribution.schoolLessonTemplate;
        if (!schoolFork || schoolFork.isDeleted) {
            throw new BadRequestException(
                'لم يتم نسخ هذا الدرس بعد — استخدم خيار النسخ للحصول على أحدث إصدار',
            );
        }

        return await this.prisma.$transaction(
            async (tx) => {
                await tx.$executeRaw`SELECT pg_advisory_xact_lock(${schoolId}::int, ${source.id}::int)`;

                const lockedDist = await tx.contentDistribution.findUnique({
                    where: { id: distribution.id },
                    include: {
                        sourceLessonTemplate: {
                            select: {
                                id: true,
                                uuid: true,
                                title: true,
                                status: true,
                                coverMediaAssetId: true,
                                templateVersion: true,
                                contentRevision: true,
                                questionsRevision: true,
                                metadataRevision: true,
                                isDeleted: true,
                            },
                        },
                        schoolLessonTemplate: {
                            select: {
                                id: true,
                                uuid: true,
                                status: true,
                                isDeleted: true,
                                coverMediaAssetId: true,
                                sourceVersion: true,
                                sourceContentRevision: true,
                                sourceQuestionsRevision: true,
                                sourceMetadataRevision: true,
                                contentModifiedLocally: true,
                                questionsModifiedLocally: true,
                                metadataModifiedLocally: true,
                            },
                        },
                    },
                });

                if (
                    !lockedDist ||
                    lockedDist.isDeleted ||
                    lockedDist.status !== 'ACTIVE' ||
                    !lockedDist.sourceLessonTemplate ||
                    lockedDist.sourceLessonTemplate.isDeleted ||
                    !lockedDist.schoolLessonTemplate ||
                    lockedDist.schoolLessonTemplate.isDeleted
                ) {
                    throw new NotFoundException('نسخة الدرس غير موجودة');
                }

                const liveSource = lockedDist.sourceLessonTemplate;
                const liveFork = lockedDist.schoolLessonTemplate;

                if (!['READY', 'PUBLISHED'].includes(liveSource.status)) {
                    throw new BadRequestException(
                        'هذا الدرس قيد التعديل حالياً من قبل المنصة، يرجى المحاولة لاحقاً',
                    );
                }

                // بوابة منع تسريب التعديلات غير المُرسلة (فجوة #2):
                // 1) يجب وجود تحديث مُرسل فعلياً وغير متجاهَل
                const pending = computeSchoolForkPendingUpdate(
                    lockedDist,
                    liveFork,
                );
                if (!pending.hasUpdate) {
                    throw new BadRequestException(
                        'لا يوجد تحديث مُرسل متاح حالياً لهذا الدرس',
                    );
                }
                // 2) منع قراءة تعديلات منصة أحدث لم تُرسل بعد عبر push-update
                if (liveSource.templateVersion > lockedDist.distributedVersion) {
                    throw new BadRequestException(
                        'يوجد تعديلات جديدة قيد المراجعة في المنصة لم تُرسل بعد، يرجى المحاولة لاحقاً',
                    );
                }

                // حماية قاعدة الحد الأدنى للأسئلة: منع استبدال أسئلة درس جاهز/منشور بأقل من 5 أسئلة من المنصة
                if (
                    (scope === 'ALL' || scope === 'QUESTIONS') &&
                    liveFork.status !== 'DRAFT'
                ) {
                    const sourceQuestionsCount = await tx.question.count({
                        where: { templateId: liveSource.id, isDeleted: false },
                    });
                    assertMinimumQuestionsForPlatformUpdate(sourceQuestionsCount);
                }

                const result = await applyPlatformUpdateToSchoolTemplateTx(tx, {
                    sourceTemplate: liveSource,
                    schoolTemplate: liveFork,
                    scope,
                    mediaLifecycle: this.mediaLifecycle,
                    actorUserId: userId,
                    actorTeacherId: teacherId,
                    schoolId,
                });

                await tx.contentDistribution.update({
                    where: { id: lockedDist.id },
                    data: {
                        dismissedVersion: null,
                    },
                });

                const updatedFork = await tx.lessonTemplate.findUnique({
                    where: { id: liveFork.id },
                    select: {
                        sourceVersion: true,
                        sourceContentRevision: true,
                        sourceQuestionsRevision: true,
                        sourceMetadataRevision: true,
                    },
                });

                const remaining = updatedFork
                    ? computeSchoolForkPendingUpdate(
                          { ...lockedDist, dismissedVersion: null },
                          updatedFork,
                      )
                    : {
                          hasUpdate: false,
                          parts: {
                              content: false,
                              questions: false,
                              metadata: false,
                          },
                      };

                return {
                    schoolLessonUuid: liveFork.uuid,
                    scope,
                    appliedContent: result.appliedContent,
                    appliedQuestions: result.appliedQuestions,
                    appliedMetadata: result.appliedMetadata,
                    sourceVersion:
                        updatedFork?.sourceVersion ?? liveFork.sourceVersion ?? 1,
                    hasRemainingUpdate: remaining.hasUpdate,
                    remainingParts: remaining.parts,
                    message: 'تم تطبيق تحديث المنصة بنجاح',
                };
            },
            { timeout: 15000 },
        );
    }

    // ═══════════════════════════════════════════════════════════
    //  6. Dismiss Platform Update — تجاهل التحديث الحالي
    // ═══════════════════════════════════════════════════════════

    async dismissPlatformUpdate(
        schoolId: number,
        userUuid: string,
        lessonUuid: string,
    ) {
        const { userId, teacherId } = await this.getTeacherContext(schoolId, userUuid);

        const distribution = await this.prisma.contentDistribution.findFirst({
            where: {
                schoolId,
                status: 'ACTIVE',
                isDeleted: false,
                sourceLessonTemplate: {
                    uuid: lessonUuid,
                    ownerType: 'PLATFORM',
                    isDeleted: false,
                },
            },
            include: {
                sourceLessonTemplate: {
                    select: {
                        id: true,
                        subjectDictionaryId: true,
                    },
                },
                schoolLessonTemplate: {
                    select: { id: true, isDeleted: true },
                },
            },
        });

        if (!distribution) {
            throw new NotFoundException('هذا الدرس غير متاح لمدرستك');
        }

        const dictId = distribution.sourceLessonTemplate.subjectDictionaryId;
        if (!dictId) {
            throw new ForbiddenException('ليس لديك صلاحية لهذه المادة');
        }

        const assignment = await this.findActiveTeacherSubjectAssignment(
            schoolId,
            teacherId,
            dictId,
        );
        if (!assignment) {
            throw new ForbiddenException('ليس لديك صلاحية لهذه المادة');
        }

        if (
            !distribution.schoolLessonTemplate ||
            distribution.schoolLessonTemplate.isDeleted
        ) {
            throw new BadRequestException('لم يتم نسخ هذا الدرس بعد');
        }

        await this.prisma.contentDistribution.update({
            where: { id: distribution.id },
            data: {
                dismissedVersion: distribution.distributedVersion,
            },
        });

        return {
            dismissedVersion: distribution.distributedVersion,
            message: 'تم تجاهل التحديث الحالي',
        };
    }

    // ═══════════════════════════════════════════════════════════
    //  Deep Copy Helpers
    // ═══════════════════════════════════════════════════════════

    /**
     * نسخ ContentBlocks + BlockItems
     */
    private async copyBlocksAndItems(
        tx: any,
        sourceTemplateId: number,
        targetTemplateId: number,
    ) {
        await copyBlocksAndItemsTx(
            tx,
            sourceTemplateId,
            targetTemplateId,
            this.mediaLifecycle,
        );
    }

    /**
     * نسخ Questions + Options + MatchingPairs + OrderingItems + FillBlanks + FillAnswers
     */
    private async copyQuestions(
        tx: any,
        sourceTemplateId: number,
        targetTemplateId: number,
    ) {
        await copyQuestionsTx(
            tx,
            sourceTemplateId,
            targetTemplateId,
            this.mediaLifecycle,
        );
    }
}
