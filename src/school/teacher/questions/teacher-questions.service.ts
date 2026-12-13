// src/school/teacher/questions/teacher-questions.service.ts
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
import { CreateQuestionDto } from './dto/create-question.dto';
import { UpdateQuestionDto } from './dto/update-question.dto';
import { ReorderQuestionsDto } from './dto/reorder-questions.dto';
import { bumpQuestionsRevision } from '../../common/helpers/lesson-revision.helper';
import {
    assertCanDeleteQuestionFromTemplate,
    lockLessonTemplateStatusForUpdate,
} from '../../../common/validation/lesson-questions.rule';

/**
 * ❓ Teacher Questions Service
 * منطق إدارة أسئلة الدروس — TCH-090→094, TCH-096→101
 */
@Injectable()
export class TeacherQuestionsService {
    private readonly mediaAccessPolicy: MediaAccessPolicyService;

    constructor(
        private readonly prisma: PrismaService,
        @Optional() mediaAccessPolicy?: MediaAccessPolicyService,
    ) {
        this.mediaAccessPolicy =
            mediaAccessPolicy ?? new MediaAccessPolicyService(this.prisma);
    }

    // ─────────────────────────────────────────────────────────
    // Helper: التحقق أن المعلم يملك هذا الدرس
    // ─────────────────────────────────────────────────────────
    private async assertTeacherOwnsLesson(
        schoolId: number,
        userUuid: string,
        lessonUuid: string,
    ) {
        const user = await this.prisma.user.findFirst({
            where: { uuid: userUuid, schoolId },
            include: { teacher: { select: { userId: true } } },
        });

        if (!user || !user.teacher) {
            throw new ForbiddenException('ليس لديك صلاحية لهذا الإجراء');
        }

        const lesson = await this.prisma.lessonTemplate.findFirst({
            where: { uuid: lessonUuid, schoolId, isDeleted: false },
        });

        if (!lesson) {
            throw new NotFoundException('الدرس غير موجود');
        }

        const assignment = await this.prisma.subjectSectionTeacher.findFirst({
            where: {
                teacherId: user.teacher.userId,
                isDeleted: false,
                isActive: true,
                subjectSection: {
                    subjectId: lesson.subjectId!,
                    isDeleted: false,
                },
            },
        });

        if (!assignment) {
            throw new ForbiddenException('ليس لديك صلاحية لهذا الدرس');
        }

        return { lesson, userId: user.id, teacherId: user.teacher.userId };
    }

    // ─────────────────────────────────────────────────────────
    // Helper: التحقق أن المعلم يملك هذا السؤال
    // ─────────────────────────────────────────────────────────
    private async assertTeacherOwnsQuestion(
        schoolId: number,
        userUuid: string,
        questionUuid: string,
    ) {
        const user = await this.prisma.user.findFirst({
            where: { uuid: userUuid, schoolId },
            include: { teacher: { select: { userId: true } } },
        });

        if (!user || !user.teacher) {
            throw new ForbiddenException('ليس لديك صلاحية لهذا الإجراء');
        }

        const question = await this.prisma.question.findFirst({
            where: { uuid: questionUuid, isDeleted: false },
            include: { template: { select: { id: true, subjectId: true, schoolId: true, status: true } } },
        });

        if (!question) {
            throw new NotFoundException('السؤال غير موجود');
        }

        if (question.template.schoolId !== schoolId) {
            throw new ForbiddenException('ليس لديك صلاحية لهذا السؤال');
        }

        const assignment = await this.prisma.subjectSectionTeacher.findFirst({
            where: {
                teacherId: user.teacher.userId,
                isDeleted: false,
                isActive: true,
                subjectSection: {
                    subjectId: question.template.subjectId!,
                    isDeleted: false,
                },
            },
        });

        if (!assignment) {
            throw new ForbiddenException('ليس لديك صلاحية لهذا السؤال');
        }

        return { question, userId: user.id, teacherId: user.teacher.userId };
    }

    // ─────────────────────────────────────────────────────────
    // Helper: تحويل UUID إلى ID رقمي
    // P4-5 Hardening (F-P45-02): كل حقول الوسائط تمر عبر MediaAccessPolicyService
    //  - أصل مدرسة أخرى → 404 ASSET_NOT_FOUND (مثل عدم الوجود لمنع الاستكشاف)
    //  - أصول المنصة غير الفيديو مسموحة (Decision 3 — الأسئلة المستنسخة من المنصة تحتفظ بمراجعها)
    //  - VIDEO → 400 VIDEO_NOT_ALLOWED_HERE
    // ─────────────────────────────────────────────────────────
    private async resolveAssetUuid(
        schoolId: number,
        uuid: string | null | undefined,
    ): Promise<number | null> {
        if (!uuid) return null;
        const asset = await this.mediaAccessPolicy.assertCanLinkNonVideoAsset(
            this.prisma,
            uuid,
            { targetOwnerType: 'SCHOOL', schoolId },
        );
        return asset.id;
    }

    /// يحل UUID → ID أو يتحقق من ID المُمرَّر مباشرة بنفس سياسة الملكية
    private async resolveAssetField(
        schoolId: number,
        assetId: number | null | undefined,
        assetUuid: string | null | undefined,
    ): Promise<number | null> {
        if (assetId) {
            const asset = await this.mediaAccessPolicy.assertCanLinkNonVideoAsset(
                this.prisma,
                { id: assetId },
                { targetOwnerType: 'SCHOOL', schoolId },
            );
            return asset.id;
        }
        if (assetUuid) return this.resolveAssetUuid(schoolId, assetUuid);
        return null;
    }

    /// للتعديل: undefined = بلا تغيير، null = إزالة صريحة، وإلا يُتحقق من الأصل
    private async resolveUpdateAssetField(
        schoolId: number,
        assetId: number | null | undefined,
        assetUuid: string | null | undefined,
    ): Promise<number | null | undefined> {
        if (assetId !== undefined) {
            if (assetId === null) return null;
            const asset = await this.mediaAccessPolicy.assertCanLinkNonVideoAsset(
                this.prisma,
                { id: assetId },
                { targetOwnerType: 'SCHOOL', schoolId },
            );
            return asset.id;
        }
        if (assetUuid) return this.resolveAssetUuid(schoolId, assetUuid);
        return undefined;
    }

    // ─────────────────────────────────────────────────────────
    // Helper: include للبيانات الفرعية
    // ─────────────────────────────────────────────────────────
    private readonly questionDetailInclude = {
        // وسائط السؤال والشرح
        questionImageAsset: { select: { uuid: true } },
        questionAudioAsset: { select: { uuid: true } },
        explanationImageAsset: { select: { uuid: true } },
        explanationAudioAsset: { select: { uuid: true } },
        options: {
            where: { isDeleted: false },
            orderBy: { orderIndex: 'asc' as const },
            include: {
                imageAsset: { select: { uuid: true } },
                audioAsset: { select: { uuid: true } },
            },
        },
        matchingPairs: {
            where: { isDeleted: false },
            orderBy: { leftOrderIndex: 'asc' as const },
            include: {
                leftImageAsset: { select: { uuid: true } },
                leftAudioAsset: { select: { uuid: true } },
                rightImageAsset: { select: { uuid: true } },
                rightAudioAsset: { select: { uuid: true } },
            },
        },
        orderingItems: {
            where: { isDeleted: false },
            orderBy: { orderIndex: 'asc' as const },
            include: {
                imageAsset: { select: { uuid: true } },
                audioAsset: { select: { uuid: true } },
            },
        },
        fillBlanks: {
            where: { isDeleted: false },
            orderBy: { orderIndex: 'asc' as const },
        },
        fillAnswers: {
            where: { isDeleted: false },
        },
    };

    // ─────────────────────────────────────────────────────────
    // Helper: تحويل السؤال لشكل الاستجابة
    // ─────────────────────────────────────────────────────────
    private formatQuestion(q: any) {
        return {
            id: q.id,
            uuid: q.uuid,
            type: q.type,
            orderIndex: q.orderIndex,
            instructionText: q.instructionText,
            questionText: q.questionText,
            questionImageAssetId: q.questionImageAssetId,
            questionImageAssetUuid: q.questionImageAsset?.uuid ?? null,
            questionAudioAssetId: q.questionAudioAssetId,
            questionAudioAssetUuid: q.questionAudioAsset?.uuid ?? null,
            score: q.score,
            explanationText: q.explanationText,
            explanationImageAssetId: q.explanationImageAssetId,
            explanationImageAssetUuid: q.explanationImageAsset?.uuid ?? null,
            explanationAudioAssetId: q.explanationAudioAssetId,
            explanationAudioAssetUuid: q.explanationAudioAsset?.uuid ?? null,
            // البيانات الفرعية
            options: q.options?.map((o: any) => ({
                id: o.id,
                uuid: o.uuid,
                optionText: o.optionText,
                imageAssetId: o.imageAssetId,
                imageAssetUuid: o.imageAsset?.uuid ?? null,
                audioAssetId: o.audioAssetId,
                audioAssetUuid: o.audioAsset?.uuid ?? null,
                isCorrect: o.isCorrect,
                orderIndex: o.orderIndex,
            })),
            matchingPairs: q.matchingPairs?.map((p: any) => ({
                id: p.id,
                uuid: p.uuid,
                pairKey: p.pairKey,
                leftText: p.leftText,
                leftImageAssetId: p.leftImageAssetId,
                leftImageAssetUuid: p.leftImageAsset?.uuid ?? null,
                leftAudioAssetId: p.leftAudioAssetId,
                leftAudioAssetUuid: p.leftAudioAsset?.uuid ?? null,
                rightText: p.rightText,
                rightImageAssetId: p.rightImageAssetId,
                rightImageAssetUuid: p.rightImageAsset?.uuid ?? null,
                rightAudioAssetId: p.rightAudioAssetId,
                rightAudioAssetUuid: p.rightAudioAsset?.uuid ?? null,
                leftOrderIndex: p.leftOrderIndex,
                rightOrderIndex: p.rightOrderIndex,
            })),
            orderingItems: q.orderingItems?.map((i: any) => ({
                id: i.id,
                uuid: i.uuid,
                itemText: i.itemText,
                imageAssetId: i.imageAssetId,
                imageAssetUuid: i.imageAsset?.uuid ?? null,
                audioAssetId: i.audioAssetId,
                audioAssetUuid: i.audioAsset?.uuid ?? null,
                correctIndex: i.correctIndex,
                orderIndex: i.orderIndex,
            })),
            fillBlanks: q.fillBlanks?.map((b: any) => ({
                id: b.id,
                uuid: b.uuid,
                blankKey: b.blankKey,
                orderIndex: b.orderIndex,
                placeholder: b.placeholder,
            })),
            fillAnswers: q.fillAnswers?.map((a: any) => ({
                id: a.id,
                uuid: a.uuid,
                blankKey: a.blankKey,
                answerText: a.answerText,
                isPrimary: a.isPrimary,
            })),
        };
    }

    // ═════════════════════════════════════════════════════════
    //  SRS-QST-01 — عرض قائمة الأسئلة
    // ═════════════════════════════════════════════════════════
    async getQuestions(
        schoolId: number,
        userUuid: string,
        lessonUuid: string,
        includeDetails = false,
    ) {
        const { lesson, userId, teacherId } = await this.assertTeacherOwnsLesson(schoolId, userUuid, lessonUuid);

        if (includeDetails) {
            const questions = await this.prisma.question.findMany({
                where: { templateId: lesson.id, isDeleted: false },
                orderBy: { orderIndex: 'asc' },
                include: this.questionDetailInclude,
            });

            return {
                questions: questions.map((q) => this.formatQuestion(q)),
                contentRevision: lesson.contentRevision,
                questionsRevision: lesson.questionsRevision,
            };
        }

        const questions = await this.prisma.question.findMany({
            where: { templateId: lesson.id, isDeleted: false },
            orderBy: { orderIndex: 'asc' },
            include: {
                _count: {
                    select: {
                        options: { where: { isDeleted: false } },
                        matchingPairs: { where: { isDeleted: false } },
                        orderingItems: { where: { isDeleted: false } },
                        fillBlanks: { where: { isDeleted: false } },
                    },
                },
            },
        });

        return {
            questions: questions.map((q) => ({
                id: q.id,
                uuid: q.uuid,
                type: q.type,
                orderIndex: q.orderIndex,
                questionText: q.questionText,
                hasImage: q.questionImageAssetId !== null,
                hasAudio: q.questionAudioAssetId !== null,
                optionsCount: q._count.options,
                pairsCount: q._count.matchingPairs,
                itemsCount: q._count.orderingItems,
                blanksCount: q._count.fillBlanks,
            })),
            contentRevision: lesson.contentRevision,
            questionsRevision: lesson.questionsRevision,
        };
    }

    // ═════════════════════════════════════════════════════════
    //  SRS-QST-02 — إنشاء سؤال (Nested Transaction)
    // ═════════════════════════════════════════════════════════
    async createQuestion(
        schoolId: number,
        userUuid: string,
        lessonUuid: string,
        dto: CreateQuestionDto,
    ) {
        const { lesson, userId, teacherId } = await this.assertTeacherOwnsLesson(schoolId, userUuid, lessonUuid);

        // BR-03: سؤال غير فارغ
        this.validateQuestionNotEmpty(dto);

        // BR-04: قواعد اكتمال النوع
        this.validateTypeRules(dto);

        // BR-02: فرادة الترتيب (auto-resolve إذا كان الترتيب مستخدماً)
        let finalOrderIndex = dto.orderIndex;
        const existingOrder = await this.prisma.question.findFirst({
            where: {
                templateId: lesson.id,
                orderIndex: dto.orderIndex,
                isDeleted: false,
            },
        });

        if (existingOrder) {
            const maxOrder = await this.prisma.question.aggregate({
                where: { templateId: lesson.id, isDeleted: false },
                _max: { orderIndex: true },
            });
            finalOrderIndex = (maxOrder._max.orderIndex ?? 0) + 1;
        }

        // Transaction: إنشاء السؤال + بياناته الفرعية
        // تحويل UUIDs → IDs قبل الـ transaction
        const questionImageAssetId = await this.resolveAssetField(schoolId, dto.questionImageAssetId, dto.questionImageAssetUuid);
        const questionAudioAssetId = await this.resolveAssetField(schoolId, dto.questionAudioAssetId, dto.questionAudioAssetUuid);
        const explanationImageAssetId = await this.resolveAssetField(schoolId, dto.explanationImageAssetId, dto.explanationImageAssetUuid);
        const explanationAudioAssetId = await this.resolveAssetField(schoolId, dto.explanationAudioAssetId, dto.explanationAudioAssetUuid);

        const result = await this.prisma.$transaction(async (tx) => {
            // 1. إنشاء السؤال
            const question = await tx.question.create({
                data: {
                    templateId: lesson.id,
                    type: dto.type,
                    orderIndex: finalOrderIndex,
                    instructionText: dto.instructionText ?? null,
                    questionText: dto.questionText ?? null,
                    questionImageAssetId,
                    questionAudioAssetId,
                    explanationText: dto.explanationText ?? null,
                    explanationImageAssetId,
                    explanationAudioAssetId,
                },
            });

            // 2. إنشاء البيانات الفرعية حسب النوع
            await this.createSubItems(tx, question.id, dto, schoolId);

            // DEC-026: questionsRevision++
            await bumpQuestionsRevision(tx, lesson.id, {
                markLocallyModified: true,
                actorUserId: userId,
                actorTeacherId: teacherId,
                schoolId,
            });

            // 3. جلب السؤال كاملاً
            return tx.question.findUnique({
                where: { id: question.id },
                include: this.questionDetailInclude,
            });
        });

        return this.formatQuestion(result);
    }

    // ═════════════════════════════════════════════════════════
    //  SRS-QST-03a — جلب سؤال بالتفصيل
    // ═════════════════════════════════════════════════════════
    async getQuestion(
        schoolId: number,
        userUuid: string,
        questionUuid: string,
    ) {
        const { question, userId, teacherId } = await this.assertTeacherOwnsQuestion(schoolId, userUuid, questionUuid);

        const detail = await this.prisma.question.findUnique({
            where: { id: question.id },
            include: this.questionDetailInclude,
        });

        return this.formatQuestion(detail);
    }

    // ═════════════════════════════════════════════════════════
    //  SRS-QST-03b — تعديل سؤال (Replace Strategy)
    // ═════════════════════════════════════════════════════════
    async updateQuestion(
        schoolId: number,
        userUuid: string,
        questionUuid: string,
        dto: UpdateQuestionDto,
    ) {
        const { question, userId, teacherId } = await this.assertTeacherOwnsQuestion(schoolId, userUuid, questionUuid);

        // التحقق: إذا تم إرسال بيانات فرعية → تحقق من قواعد الاكتمال
        if (dto.options || dto.matchingPairs || dto.orderingItems || dto.fillBlanks || dto.fillAnswers) {
            this.validateTypeRulesForUpdate(question.type, dto);
        }

        // تحويل UUIDs/IDs → IDs بعد التحقق من الملكية (F-P45-02: يشمل الحقول الرقمية المباشرة)
        const resolvedQuestionImageAssetId = await this.resolveUpdateAssetField(
            schoolId, dto.questionImageAssetId, dto.questionImageAssetUuid,
        );
        const resolvedQuestionAudioAssetId = await this.resolveUpdateAssetField(
            schoolId, dto.questionAudioAssetId, dto.questionAudioAssetUuid,
        );
        const resolvedExplanationImageAssetId = await this.resolveUpdateAssetField(
            schoolId, dto.explanationImageAssetId, dto.explanationImageAssetUuid,
        );
        const resolvedExplanationAudioAssetId = await this.resolveUpdateAssetField(
            schoolId, dto.explanationAudioAssetId, dto.explanationAudioAssetUuid,
        );

        const result = await this.prisma.$transaction(async (tx) => {
            // 1. تحديث حقول السؤال
            const updateData: any = {};
            if (dto.instructionText !== undefined) updateData.instructionText = dto.instructionText;
            if (dto.questionText !== undefined) updateData.questionText = dto.questionText;
            if (resolvedQuestionImageAssetId !== undefined) updateData.questionImageAssetId = resolvedQuestionImageAssetId;
            if (resolvedQuestionAudioAssetId !== undefined) updateData.questionAudioAssetId = resolvedQuestionAudioAssetId;
            if (dto.explanationText !== undefined) updateData.explanationText = dto.explanationText;
            if (resolvedExplanationImageAssetId !== undefined) updateData.explanationImageAssetId = resolvedExplanationImageAssetId;
            if (resolvedExplanationAudioAssetId !== undefined) updateData.explanationAudioAssetId = resolvedExplanationAudioAssetId;

            if (Object.keys(updateData).length > 0) {
                await tx.question.update({
                    where: { id: question.id },
                    data: updateData,
                });
            }

            // 2. Replace Strategy: حذف القديم + إدراج الجديد
            if (dto.options) {
                await tx.questionOption.updateMany({
                    where: { questionId: question.id },
                    data: { isDeleted: true, deletedAt: new Date() },
                });
                await this.createOptions(tx, question.id, dto.options, schoolId);
            }

            if (dto.matchingPairs) {
                // Hard-delete بسبب @@unique([questionId, pairKey])
                await tx.questionMatchingPair.deleteMany({
                    where: { questionId: question.id },
                });
                await this.createMatchingPairs(tx, question.id, dto.matchingPairs, schoolId);
            }

            if (dto.orderingItems) {
                // Hard-delete بسبب @@unique([questionId, correctIndex]) و @@unique([questionId, orderIndex])
                await tx.questionOrderingItem.deleteMany({
                    where: { questionId: question.id },
                });
                await this.createOrderingItems(tx, question.id, dto.orderingItems, schoolId);
            }

            if (dto.fillBlanks || dto.fillAnswers) {
                // Hard-delete بسبب @@unique([questionId, blankKey]) — soft-delete يسبب تعارض
                await tx.questionFillAnswer.deleteMany({
                    where: { questionId: question.id },
                });
                await tx.questionFillBlank.deleteMany({
                    where: { questionId: question.id },
                });
                if (dto.fillBlanks) await this.createFillBlanks(tx, question.id, dto.fillBlanks);
                if (dto.fillAnswers) await this.createFillAnswers(tx, question.id, dto.fillAnswers);
            }

            // DEC-026: questionsRevision++
            await bumpQuestionsRevision(tx, question.template.id, {
                markLocallyModified: true,
                actorUserId: userId,
                actorTeacherId: teacherId,
                schoolId,
            });

            // 3. جلب السؤال المحدّث
            return tx.question.findUnique({
                where: { id: question.id },
                include: this.questionDetailInclude,
            });
        });

        return this.formatQuestion(result);
    }

    // ═════════════════════════════════════════════════════════
    //  SRS-QST-04 — حذف سؤال (Cascading Soft-Delete)
    // ═════════════════════════════════════════════════════════
    async deleteQuestion(
        schoolId: number,
        userUuid: string,
        questionUuid: string,
    ) {
        const { question, userId, teacherId } = await this.assertTeacherOwnsQuestion(schoolId, userUuid, questionUuid);

        await this.prisma.$transaction(async (tx) => {
            const currentStatus = await lockLessonTemplateStatusForUpdate(
                tx,
                question.template.id,
                question.template.status,
            );
            if (currentStatus !== 'DRAFT') {
                const activeQuestionsCount = await tx.question.count({
                    where: { templateId: question.template.id, isDeleted: false },
                });
                assertCanDeleteQuestionFromTemplate(
                    currentStatus,
                    activeQuestionsCount,
                );
            }

            const now = new Date();

            // Soft-delete البيانات الفرعية
            await tx.questionOption.updateMany({
                where: { questionId: question.id },
                data: { isDeleted: true, deletedAt: now },
            });
            await tx.questionMatchingPair.updateMany({
                where: { questionId: question.id },
                data: { isDeleted: true, deletedAt: now },
            });
            await tx.questionOrderingItem.updateMany({
                where: { questionId: question.id },
                data: { isDeleted: true, deletedAt: now },
            });
            await tx.questionFillBlank.updateMany({
                where: { questionId: question.id },
                data: { isDeleted: true, deletedAt: now },
            });
            await tx.questionFillAnswer.updateMany({
                where: { questionId: question.id },
                data: { isDeleted: true, deletedAt: now },
            });

            // Soft-delete السؤال
            await tx.question.update({
                where: { id: question.id },
                data: { isDeleted: true, deletedAt: now },
            });

            // DEC-026: questionsRevision++
            await bumpQuestionsRevision(tx, question.template.id, {
                markLocallyModified: true,
                actorUserId: userId,
                actorTeacherId: teacherId,
                schoolId,
            });
        });

        return { message: 'تم حذف السؤال بنجاح' };
    }

    // ═════════════════════════════════════════════════════════
    //  SRS-QST-05 — إعادة ترتيب الأسئلة
    // ═════════════════════════════════════════════════════════
    async reorderQuestions(
        schoolId: number,
        userUuid: string,
        lessonUuid: string,
        dto: ReorderQuestionsDto,
    ) {
        const { lesson, userId, teacherId } = await this.assertTeacherOwnsLesson(schoolId, userUuid, lessonUuid);

        // تحقق أن جميع الـ UUIDs تتبع لهذا الدرس
        const questions = await this.prisma.question.findMany({
            where: { templateId: lesson.id, isDeleted: false },
            select: { id: true, uuid: true },
        });

        const existingUuids = new Set(questions.map((q) => q.uuid));
        for (const uuid of dto.orderedUuids) {
            if (!existingUuids.has(uuid)) {
                throw new BadRequestException(`السؤال ${uuid} غير موجود في هذا الدرس`);
            }
        }

        // إعادة ترتيب داخل transaction
        // نستخدم قيم سالبة مؤقتة لتجنب تعارض unique constraint
        await this.prisma.$transaction(async (tx) => {
            // Step 1: تعيين قيم سالبة مؤقتة
            for (let i = 0; i < dto.orderedUuids.length; i++) {
                await tx.question.update({
                    where: { uuid: dto.orderedUuids[i] },
                    data: { orderIndex: -(i + 1) },
                });
            }

            // Step 2: تعيين القيم النهائية
            for (let i = 0; i < dto.orderedUuids.length; i++) {
                await tx.question.update({
                    where: { uuid: dto.orderedUuids[i] },
                    data: { orderIndex: i + 1 },
                });
            }

            // DEC-026: questionsRevision++
            await bumpQuestionsRevision(tx, lesson.id, {
                markLocallyModified: true,
                actorUserId: userId,
                actorTeacherId: teacherId,
                schoolId,
            });
        });

        return { message: 'تم تحديث ترتيب الأسئلة' };
    }

    // ─────────────────────────────────────────────────────────
    // Private: إنشاء البيانات الفرعية
    // ─────────────────────────────────────────────────────────
    private async createSubItems(tx: any, questionId: number, dto: CreateQuestionDto, schoolId: number) {
        switch (dto.type) {
            case 'MCQ':
            case 'TRUE_FALSE':
                if (dto.options) await this.createOptions(tx, questionId, dto.options, schoolId);
                break;
            case 'MATCHING':
                if (dto.matchingPairs) await this.createMatchingPairs(tx, questionId, dto.matchingPairs, schoolId);
                break;
            case 'ORDERING':
            case 'IMAGE_STEP_SORTING':
                if (dto.orderingItems) await this.createOrderingItems(tx, questionId, dto.orderingItems, schoolId);
                break;
            case 'FILL':
                if (dto.fillBlanks) await this.createFillBlanks(tx, questionId, dto.fillBlanks);
                if (dto.fillAnswers) await this.createFillAnswers(tx, questionId, dto.fillAnswers);
                break;
        }
    }

    private async createOptions(tx: any, questionId: number, options: any[], schoolId: number) {
        for (const opt of options) {
            const imageAssetId = await this.resolveAssetField(schoolId, opt.imageAssetId, opt.imageAssetUuid);
            const audioAssetId = await this.resolveAssetField(schoolId, opt.audioAssetId, opt.audioAssetUuid);
            await tx.questionOption.create({
                data: {
                    questionId,
                    optionText: opt.optionText ?? null,
                    imageAssetId,
                    audioAssetId,
                    isCorrect: opt.isCorrect,
                    orderIndex: opt.orderIndex,
                },
            });
        }
    }

    private async createMatchingPairs(tx: any, questionId: number, pairs: any[], schoolId: number) {
        for (const pair of pairs) {
            const leftImageAssetId = await this.resolveAssetField(schoolId, pair.leftImageAssetId, pair.leftImageAssetUuid);
            const leftAudioAssetId = await this.resolveAssetField(schoolId, pair.leftAudioAssetId, pair.leftAudioAssetUuid);
            const rightImageAssetId = await this.resolveAssetField(schoolId, pair.rightImageAssetId, pair.rightImageAssetUuid);
            const rightAudioAssetId = await this.resolveAssetField(schoolId, pair.rightAudioAssetId, pair.rightAudioAssetUuid);
            await tx.questionMatchingPair.create({
                data: {
                    questionId,
                    pairKey: pair.pairKey,
                    leftText: pair.leftText ?? null,
                    leftImageAssetId,
                    leftAudioAssetId,
                    rightText: pair.rightText ?? null,
                    rightImageAssetId,
                    rightAudioAssetId,
                    leftOrderIndex: pair.leftOrderIndex ?? null,
                    rightOrderIndex: pair.rightOrderIndex ?? null,
                },
            });
        }
    }

    private async createOrderingItems(tx: any, questionId: number, items: any[], schoolId: number) {
        for (const item of items) {
            const imageAssetId = await this.resolveAssetField(schoolId, item.imageAssetId, item.imageAssetUuid);
            const audioAssetId = await this.resolveAssetField(schoolId, item.audioAssetId, item.audioAssetUuid);
            await tx.questionOrderingItem.create({
                data: {
                    questionId,
                    itemText: item.itemText ?? null,
                    imageAssetId,
                    audioAssetId,
                    correctIndex: item.correctIndex,
                    orderIndex: item.orderIndex,
                },
            });
        }
    }

    private async createFillBlanks(tx: any, questionId: number, blanks: any[]) {
        for (const blank of blanks) {
            await tx.questionFillBlank.create({
                data: {
                    questionId,
                    blankKey: blank.blankKey,
                    orderIndex: blank.orderIndex,
                    placeholder: blank.placeholder ?? null,
                },
            });
        }
    }

    private async createFillAnswers(tx: any, questionId: number, answers: any[]) {
        for (const answer of answers) {
            await tx.questionFillAnswer.create({
                data: {
                    questionId,
                    blankKey: answer.blankKey,
                    answerText: answer.answerText,
                    isPrimary: answer.isPrimary ?? false,
                },
            });
        }
    }

    // ─────────────────────────────────────────────────────────
    // Private: Validation Helpers
    // ─────────────────────────────────────────────────────────

    /** BR-03: سؤال غير فارغ */
    private validateQuestionNotEmpty(dto: CreateQuestionDto | UpdateQuestionDto) {
        const hasText = dto.questionText && dto.questionText.trim().length > 0;
        const hasImage = dto.questionImageAssetId != null || (dto as any).questionImageAssetUuid != null;
        const hasAudio = dto.questionAudioAssetId != null || (dto as any).questionAudioAssetUuid != null;

        if (!hasText && !hasImage && !hasAudio) {
            throw new BadRequestException('أضف نص السؤال أو صورة أو صوت');
        }
    }

    /** BR-04: قواعد اكتمال النوع */
    private validateTypeRules(dto: CreateQuestionDto) {
        switch (dto.type) {
            case 'MCQ':
                this.validateMCQ(dto.options);
                break;
            case 'TRUE_FALSE':
                this.validateTrueFalse(dto.options);
                break;
            case 'MATCHING':
                this.validateMatching(dto.matchingPairs);
                break;
            case 'ORDERING':
            case 'IMAGE_STEP_SORTING':
                this.validateOrdering(dto.orderingItems);
                break;
            case 'FILL':
                this.validateFill(dto.fillBlanks, dto.fillAnswers);
                break;
        }
    }

    /** Validation لتعديل السؤال — بيانات فرعية فقط */
    private validateTypeRulesForUpdate(type: string, dto: UpdateQuestionDto) {
        switch (type) {
            case 'MCQ':
                if (dto.options) this.validateMCQ(dto.options);
                break;
            case 'TRUE_FALSE':
                if (dto.options) this.validateTrueFalse(dto.options);
                break;
            case 'MATCHING':
                if (dto.matchingPairs) this.validateMatching(dto.matchingPairs);
                break;
            case 'ORDERING':
            case 'IMAGE_STEP_SORTING':
                if (dto.orderingItems) this.validateOrdering(dto.orderingItems);
                break;
            case 'FILL':
                if (dto.fillBlanks || dto.fillAnswers) this.validateFill(dto.fillBlanks, dto.fillAnswers);
                break;
        }
    }

    private isOptionValid(opt: any): boolean {
        return !!(opt.optionText?.trim() || opt.imageAssetId || opt.imageAssetUuid || opt.audioAssetId || opt.audioAssetUuid);
    }

    private validateMCQ(options?: any[]) {
        if (!options || options.length < 2) {
            throw new BadRequestException('سؤال MCQ يحتاج خيارين صالحين على الأقل');
        }
        const validOptions = options.filter((o) => this.isOptionValid(o));
        if (validOptions.length < 2) {
            throw new BadRequestException('سؤال MCQ يحتاج خيارين صالحين على الأقل');
        }
        const correctCount = options.filter((o) => o.isCorrect).length;
        if (correctCount !== 1) {
            throw new BadRequestException('سؤال MCQ يحتاج إجابة صحيحة واحدة فقط');
        }
    }

    private validateTrueFalse(options?: any[]) {
        if (!options || options.length !== 2) {
            throw new BadRequestException('سؤال صح/خطأ يحتاج خيارين');
        }
        const correctCount = options.filter((o) => o.isCorrect).length;
        if (correctCount !== 1) {
            throw new BadRequestException('حدد الإجابة الصحيحة (صح أو خطأ)');
        }
    }

    private validateMatching(pairs?: any[]) {
        if (!pairs || pairs.length < 2) {
            throw new BadRequestException('سؤال المطابقة يحتاج زوجين صالحين على الأقل');
        }
        for (const pair of pairs) {
            const leftValid = !!(pair.leftText?.trim() || pair.leftImageAssetId || pair.leftImageAssetUuid || pair.leftAudioAssetId || pair.leftAudioAssetUuid);
            const rightValid = !!(pair.rightText?.trim() || pair.rightImageAssetId || pair.rightImageAssetUuid || pair.rightAudioAssetId || pair.rightAudioAssetUuid);
            if (!leftValid || !rightValid) {
                throw new BadRequestException('كل زوج يجب أن يحتوي نص أو صورة أو صوت في كلا الطرفين');
            }
        }
    }

    private validateOrdering(items?: any[]) {
        if (!items || items.length < 2) {
            throw new BadRequestException('سؤال الترتيب يحتاج عنصرين صالحين على الأقل');
        }
        for (const item of items) {
            const valid = !!(item.itemText?.trim() || item.imageAssetId || item.imageAssetUuid || item.audioAssetId || item.audioAssetUuid);
            if (!valid) {
                throw new BadRequestException('كل عنصر يجب أن يحتوي نص أو صورة أو صوت');
            }
        }
    }

    private validateFill(blanks?: any[], answers?: any[]) {
        if (!blanks || blanks.length < 1) {
            throw new BadRequestException('سؤال ملء الفراغات يحتاج فراغاً واحداً على الأقل');
        }
        if (!answers || answers.length < 1) {
            throw new BadRequestException('أضف إجابة واحدة على الأقل للفراغات');
        }
        // تحقق أن كل فراغ له إجابة
        const blankKeys = new Set(blanks.map((b) => b.blankKey));
        const answerKeys = new Set(answers.map((a) => a.blankKey));
        for (const key of blankKeys) {
            if (!answerKeys.has(key)) {
                throw new BadRequestException(`الفراغ "${key}" ليس له إجابة`);
            }
        }
    }
}
