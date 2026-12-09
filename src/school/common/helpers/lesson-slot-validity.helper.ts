export interface ValidatableTimetableSlot {
    isDeleted: boolean;
    subjectSectionId: number | null;
    timetable: {
        sectionId: number;
        status: string;
        isDeleted: boolean;
        section: {
            isDeleted: boolean;
            grade: {
                schoolId: number;
                isDeleted: boolean;
            } | null;
        } | null;
    } | null;
    subjectSection: {
        subjectId: number;
        sectionId: number;
        isDeleted: boolean;
    } | null;
}

export interface TimetableSlotValidityContext {
    schoolId: number;
    subjectId: number | null;
    expectedSectionId?: number | null;
    targetedSectionIds?: ReadonlySet<number>;
}

/**
 * القاعدة الموحدة لصلاحية حصة الجدول في عمليات الاستهداف والنشر الحالية.
 * لا يُستخدم هذا التحقق لحذف أو تعديل الارتباطات التاريخية للدروس المنشورة.
 */
export function isTimetableSlotValidForLesson(
    slot: ValidatableTimetableSlot | null | undefined,
    context: TimetableSlotValidityContext,
): boolean {
    if (!slot || slot.isDeleted) return false;
    if (
        slot.subjectSectionId == null ||
        !slot.subjectSection ||
        slot.subjectSection.isDeleted
    ) {
        return false;
    }
    if (
        context.subjectId == null ||
        slot.subjectSection.subjectId !== context.subjectId
    ) {
        return false;
    }
    if (
        !slot.timetable ||
        slot.timetable.isDeleted ||
        slot.timetable.status !== 'PUBLISHED'
    ) {
        return false;
    }
    if (
        !slot.timetable.section ||
        slot.timetable.section.isDeleted ||
        !slot.timetable.section.grade ||
        slot.timetable.section.grade.isDeleted ||
        slot.timetable.section.grade.schoolId !== context.schoolId
    ) {
        return false;
    }
    if (slot.timetable.sectionId !== slot.subjectSection.sectionId) {
        return false;
    }
    if (
        context.expectedSectionId != null &&
        slot.subjectSection.sectionId !== context.expectedSectionId
    ) {
        return false;
    }
    if (
        context.targetedSectionIds &&
        context.targetedSectionIds.size > 0 &&
        !context.targetedSectionIds.has(slot.subjectSection.sectionId)
    ) {
        return false;
    }
    return true;
}

