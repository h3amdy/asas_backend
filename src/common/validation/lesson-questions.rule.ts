import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

/**
 * الحد الأدنى الإلزامي لعدد الأسئلة النشطة في الدرس قبل اعتماده كجاهز (READY) أو نشره.
 * يُطبّق على دروس معلمي المدارس ومكتبة المنصة على حد سواء.
 */
export const MIN_LESSON_QUESTIONS = 5;

/**
 * يقفل صف `lesson_templates` داخل المعاملة الحالية (`SELECT ... FOR UPDATE`)
 * ويعيد حالته الحية (`status`) لمنع سباقات التزامن بين `deleteQuestion` و `updateStatus`.
 *
 * في اختبارات الوحدة ذات الموكات الخفيفة بدون `$queryRaw` يعيد `fallbackStatus`.
 */
export async function lockLessonTemplateStatusForUpdate(
    tx: Prisma.TransactionClient,
    templateId: number,
    fallbackStatus: string,
): Promise<string> {
    if (typeof (tx as any).$queryRaw !== 'function') {
        return fallbackStatus;
    }

    const rows = await tx.$queryRaw<Array<{ status: string }>>(Prisma.sql`
        SELECT status
        FROM lesson_templates
        WHERE id = ${templateId}
        FOR UPDATE
    `);

    return rows[0]?.status ?? fallbackStatus;
}

export function assertMinimumQuestionsForReady(questionsCount: number): void {
    if (questionsCount < MIN_LESSON_QUESTIONS) {
        throw new BadRequestException(
            `أضف ${MIN_LESSON_QUESTIONS} أسئلة على الأقل قبل تجهيز الدرس (المتوفر حالياً: ${questionsCount} من ${MIN_LESSON_QUESTIONS}).`,
        );
    }
}

export function assertMinimumQuestionsForPublish(questionsCount: number): void {
    if (questionsCount < MIN_LESSON_QUESTIONS) {
        throw new BadRequestException(
            `لا يمكن نشر الدرس قبل إضافة ${MIN_LESSON_QUESTIONS} أسئلة على الأقل (المتوفر حالياً: ${questionsCount} من ${MIN_LESSON_QUESTIONS}).`,
        );
    }
}

export function assertMinimumQuestionsForForkPublish(
    questionsCount: number,
): void {
    if (questionsCount < MIN_LESSON_QUESTIONS) {
        throw new BadRequestException(
            `لا يمكن نسخ هذا الدرس للنشر المباشر لأنه يحتوي على ${questionsCount} من ${MIN_LESSON_QUESTIONS} أسئلة. يمكنك نسخه كمسودة وإكمال الأسئلة أولاً.`,
        );
    }
}

export function assertMinimumQuestionsForPlatformUpdate(
    questionsCount: number,
): void {
    if (questionsCount < MIN_LESSON_QUESTIONS) {
        throw new BadRequestException(
            `لا يمكن استبدال أسئلة درس جاهز أو منشور بتحديث من المنصة يحتوي على ${questionsCount} من ${MIN_LESSON_QUESTIONS} أسئلة فقط. يمكنك تحديث المحتوى فقط أو إرجاع الدرس لمسودة إذا لم يكن منشوراً.`,
        );
    }
}

export function assertCanDeleteQuestionFromTemplate(
    templateStatus: string,
    currentQuestionsCount: number,
): void {
    if (
        templateStatus !== 'DRAFT' &&
        currentQuestionsCount <= MIN_LESSON_QUESTIONS
    ) {
        throw new BadRequestException(
            `لا يمكن حذف السؤال لأن الدرس الجاهز أو المنشور يجب أن يحتوي ${MIN_LESSON_QUESTIONS} أسئلة على الأقل. أضف سؤالاً بديلاً أولاً أو أعد الدرس لمسودة إذا لم يكن منشوراً.`,
        );
    }
}
