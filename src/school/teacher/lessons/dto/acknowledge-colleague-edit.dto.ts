import { IsInt, IsOptional, Min } from 'class-validator';

/**
 * DEC-027: جسم طلب إقرار مراجعة تعديلات الزملاء على الدرس المنشور.
 * يربط الإقرار بالنسخة الفعلية التي شاهدها المعلم (Revision-Pinned Acknowledgement).
 */
export class AcknowledgeColleagueEditDto {
    @IsOptional()
    @IsInt()
    @Min(1)
    seenContentRevision?: number;

    @IsOptional()
    @IsInt()
    @Min(1)
    seenQuestionsRevision?: number;
}
