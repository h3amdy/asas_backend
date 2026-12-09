// src/school/common/helpers/lesson-revision.helper.ts
//
// DEC-026: Revision Infrastructure — Phase 2
//
// Helpers لزيادة contentRevision / questionsRevision
// وتحديث Lesson.updatedAt كـ Sync signal.
//
// قواعد (من DEC-026 + SRS-LSN-026):
//   - Revision يزيد بغض النظر عن حالة الدرس (DRAFT/READY/SCHEDULED/PUBLISHED)
//   - contentRevision مستقل عن questionsRevision
//   - Lesson.updatedAt = Sync signal مستقل عن Revision وعن حالة النشر
//   - كل العمليات داخل Transaction واحدة (ذرية)
//   - لا نستخدم DB Trigger — العملية في Service
//
import { PrismaService } from '../../../prisma/prisma.service';

type PrismaTransaction = Parameters<Parameters<PrismaService['$transaction']>[0]>[0];

/**
 * تحديث `Lesson.updatedAt` لكل Lessons المرتبطة بالـ Template.
 *
 * هذا Sync signal يخبر أي مستهلك (Student / Teacher / Admin)
 * أن نسخته المحلية من الـ Lesson قد تكون قديمة.
 *
 * - يعمل على كل الحالات (DRAFT/READY/SCHEDULED/PUBLISHED) عدا ARCHIVED
 * - يستبعد الـ Lessons المحذوفة (isDeleted = true)
 * - مستقل عن النشر — DEC-026 §21
 *
 * @param tx         — Prisma transaction client
 * @param templateId — ID الـ LessonTemplate المتأثر
 */
export async function touchRelatedLessons(
    tx: PrismaTransaction,
    templateId: number,
): Promise<void> {
    await tx.lesson.updateMany({
        where: {
            templateId,
            status: { not: 'ARCHIVED' },
            isDeleted: false,
        },
        data: {
            updatedAt: new Date(),
        },
    });
}

/**
 * زيادة `contentRevision` على LessonTemplate وتحديث Sync signal.
 *
 * يُستدعى عند أي mutation على المحتوى التعليمي:
 *   createBlock, updateBlock, deleteBlock, reorderBlocks,
 *   createBlockItem, updateBlockItem, deleteBlockItem, reorderBlockItems
 *
 * - لا يزيد questionsRevision
 * - يعمل بغض النظر عن حالة الدرس — DEC-026 §5
 * - يجب أن يُستدعى داخل نفس Transaction مع الـ mutation
 *
 * @param tx         — Prisma transaction client
 * @param templateId — ID الـ LessonTemplate المتأثر
 */
export interface BumpRevisionOptions {
    /**
     * When true, marks the corresponding local modification flag on LessonTemplate
     * so Platform update distribution knows this forked lesson was customized locally.
     */
    markLocallyModified?: boolean;
    /** المستخدم الذي أجرى التعديل (DEC-027: شفافية التعديل المشترك) */
    actorUserId?: number;
    /** معرّف المعلم إن كان المحرر معلماً، لتحديث مراجعته المعتمدة تلقائياً */
    actorTeacherId?: number;
    /** معرّف المدرسة لتوثيق AuditLog */
    schoolId?: number;
    /** true عند التحديث التلقائي من المنصة دون مستخدم مدرسة لإعادة تعيين المحرر إلى null */
    isPlatformSync?: boolean;
}

export type SharedLessonEditScope = 'CONTENT' | 'QUESTIONS' | 'METADATA';

const SHARED_EDIT_AUDIT_ACTIONS: Record<SharedLessonEditScope, string> = {
    CONTENT: 'SHARED_LESSON_CONTENT_EDITED',
    QUESTIONS: 'SHARED_LESSON_QUESTIONS_EDITED',
    METADATA: 'SHARED_LESSON_METADATA_EDITED',
};

/**
 * توثيق تعديل قالب مشترك في AuditLog عندما يوجد زملاء آخرون لديهم دروس منشورة أو مجدولة عليه.
 */
export async function recordSharedMetadataEditAudit(
    tx: PrismaTransaction,
    params: {
        templateId: number;
        templateUuid?: string;
        schoolId?: number | null;
        actorUserId: number;
        actorTeacherId?: number;
        scope?: SharedLessonEditScope;
        contentRevision?: number;
        questionsRevision?: number;
    },
): Promise<void> {
    const txAny = tx as any;
    if (
        typeof txAny?.lesson?.findMany !== 'function' ||
        typeof txAny?.auditLog?.create !== 'function'
    ) {
        return;
    }

    const colleagueLessons = await txAny.lesson.findMany({
        where: {
            templateId: params.templateId,
            isDeleted: false,
            status: { in: ['PUBLISHED', 'SCHEDULED'] },
            ...(params.actorTeacherId != null && {
                teacherId: { not: params.actorTeacherId },
            }),
        },
        select: { teacherId: true },
    });

    if (!Array.isArray(colleagueLessons) || colleagueLessons.length === 0) {
        return;
    }

    const scope: SharedLessonEditScope = params.scope ?? 'METADATA';
    await txAny.auditLog.create({
        data: {
            actorUserId: params.actorUserId,
            schoolId: params.schoolId ?? null,
            entityType: 'LESSON_TEMPLATE',
            entityId: params.templateUuid ?? String(params.templateId),
            action: SHARED_EDIT_AUDIT_ACTIONS[scope],
            metadata: {
                templateId: params.templateId,
                ...(params.contentRevision != null && {
                    contentRevision: params.contentRevision,
                }),
                ...(params.questionsRevision != null && {
                    questionsRevision: params.questionsRevision,
                }),
                affectedTeacherIds: colleagueLessons.map((l: any) => l.teacherId),
            },
        },
    });
}

async function applyRevisionTransparency(
    tx: PrismaTransaction,
    params: {
        templateId: number;
        scope: 'CONTENT' | 'QUESTIONS';
        updatedTemplate: any;
        options?: BumpRevisionOptions;
    },
): Promise<void> {
    const { templateId, scope, updatedTemplate, options } = params;
    const txAny = tx as any;

    if (
        options?.actorTeacherId != null &&
        typeof txAny?.lesson?.updateMany === 'function'
    ) {
        const rev =
            scope === 'CONTENT'
                ? updatedTemplate?.contentRevision
                : updatedTemplate?.questionsRevision;
        if (typeof rev === 'number') {
            await txAny.lesson.updateMany({
                where: {
                    templateId,
                    teacherId: options.actorTeacherId,
                    isDeleted: false,
                    status: { not: 'ARCHIVED' },
                },
                data:
                    scope === 'CONTENT'
                        ? { acknowledgedContentRevision: rev }
                        : { acknowledgedQuestionsRevision: rev },
            });
        }
    }

    if (options?.actorUserId != null) {
        await recordSharedMetadataEditAudit(tx, {
            templateId,
            templateUuid: updatedTemplate?.uuid,
            schoolId: options.schoolId ?? updatedTemplate?.schoolId ?? null,
            actorUserId: options.actorUserId,
            actorTeacherId: options.actorTeacherId,
            scope,
            contentRevision: updatedTemplate?.contentRevision,
            questionsRevision: updatedTemplate?.questionsRevision,
        });
    }
}

export async function bumpContentRevision(
    tx: PrismaTransaction,
    templateId: number,
    options?: BumpRevisionOptions,
): Promise<void> {
    const updated = await tx.lessonTemplate.update({
        where: { id: templateId },
        data: {
            contentRevision: { increment: 1 },
            ...(options?.markLocallyModified && {
                contentModifiedLocally: true,
            }),
            ...(options?.actorUserId != null
                ? {
                      lastEditedByUserId: options.actorUserId,
                      lastEditedAt: new Date(),
                      lastEditScope: 'CONTENT',
                  }
                : options?.isPlatformSync
                  ? {
                        lastEditedByUserId: null,
                        lastEditedAt: new Date(),
                        lastEditScope: 'CONTENT',
                    }
                  : {}),
        },
        select: {
            id: true,
            uuid: true,
            schoolId: true,
            contentRevision: true,
            questionsRevision: true,
        },
    });
    await applyRevisionTransparency(tx, {
        templateId,
        scope: 'CONTENT',
        updatedTemplate: updated,
        options,
    });
    await touchRelatedLessons(tx, templateId);
}

/**
 * زيادة `questionsRevision` على LessonTemplate وتحديث Sync signal.
 *
 * يُستدعى عند أي mutation على الأسئلة:
 *   createQuestion, updateQuestion, deleteQuestion, reorderQuestions
 *
 * - لا يزيد contentRevision
 * - يعمل بغض النظر عن حالة الدرس — DEC-026 §5
 * - يجب أن يُستدعى داخل نفس Transaction مع الـ mutation
 *
 * @param tx         — Prisma transaction client
 * @param templateId — ID الـ LessonTemplate المتأثر
 */
export async function bumpQuestionsRevision(
    tx: PrismaTransaction,
    templateId: number,
    options?: BumpRevisionOptions,
): Promise<void> {
    const updated = await tx.lessonTemplate.update({
        where: { id: templateId },
        data: {
            questionsRevision: { increment: 1 },
            ...(options?.markLocallyModified && {
                questionsModifiedLocally: true,
            }),
            ...(options?.actorUserId != null
                ? {
                      lastEditedByUserId: options.actorUserId,
                      lastEditedAt: new Date(),
                      lastEditScope: 'QUESTIONS',
                  }
                : options?.isPlatformSync
                  ? {
                        lastEditedByUserId: null,
                        lastEditedAt: new Date(),
                        lastEditScope: 'QUESTIONS',
                    }
                  : {}),
        },
        select: {
            id: true,
            uuid: true,
            schoolId: true,
            contentRevision: true,
            questionsRevision: true,
        },
    });
    await applyRevisionTransparency(tx, {
        templateId,
        scope: 'QUESTIONS',
        updatedTemplate: updated,
        options,
    });
    await touchRelatedLessons(tx, templateId);
}
