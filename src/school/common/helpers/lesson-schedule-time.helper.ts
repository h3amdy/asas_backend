// src/school/common/helpers/lesson-schedule-time.helper.ts
// ─── حساب موعد نشر الحصة بتوقيت المدرسة (Asia/Aden = UTC+03:00) ──────────
// يحوّل تاريخ اليوم الدراسي (داخل نافذة الأسبوع weekStart..weekStart+6،
// باستخدام ترقيم الجدول المدرسي 0=السبت..6=الجمعة) إلى لحظة منتصف الليل
// بتوقيت اليمن معبَّراً عنها بـ UTC.
// مثال: يوم 2026-12-08 في اليمن → 2026-12-07T21:00:00.000Z
// ───────────────────────────────────────────────────────────────────────────

export const SCHOOL_DEFAULT_TIMEZONE = 'Asia/Aden';
export const SCHOOL_DEFAULT_UTC_OFFSET_MINUTES = 180; // UTC+03:00 (بدون توقيت صيفي)

export interface SchedulableSlotInput {
    weekDate: Date | null;
    weekday: number;
    termStartDate?: Date | null;
}

/**
 * يحسب لحظة منتصف الليل (00:00:00.000) ليوم الحصة بتوقيت المدرسة داخل نافذة
 * الأسبوع التي تبدأ عند `weekStart` (بأي يوم يبدأ فيه الفصل الدراسي) وفق ترقيم
 * الجدول المدرسي (`0=السبت .. 6=الجمعة`)، ويُرجعها كـ Date (لحظة UTC مكافئة)
 * دون الاعتماد على المنطقة الزمنية لنظام التشغيل.
 */
export function computeSlotScheduledAtUtc(
    weekStart: Date,
    weekday: number,
    utcOffsetMinutes: number = SCHOOL_DEFAULT_UTC_OFFSET_MINUTES,
): Date {
    const year = weekStart.getUTCFullYear();
    const month = weekStart.getUTCMonth();
    const day = weekStart.getUTCDate();

    // تحويل ترقيم JS (0=الأحد..6=السبت) إلى ترقيم الجدول المدرسي (0=السبت..6=الجمعة)
    const weekStartSchoolDow = (weekStart.getUTCDay() + 1) % 7;
    const normalizedWeekday = ((weekday % 7) + 7) % 7;
    const dayOffset = (normalizedWeekday - weekStartSchoolDow + 7) % 7;

    const utcMidnightMs = Date.UTC(year, month, day + dayOffset, 0, 0, 0, 0);
    return new Date(utcMidnightMs - utcOffsetMinutes * 60_000);
}

/**
 * يحسب أقرب موعد نشر (UTC) بين مجموعة حصص مرتبطة،
 * مع دعم تصفية الحصص التي لم يحن وقتها بعد (`onlyAfter`).
 */
export function computeEarliestSlotScheduledAtUtc(
    slots: SchedulableSlotInput[],
    options?: {
        onlyAfter?: Date;
        utcOffsetMinutes?: number;
    },
): Date | null {
    let earliest: Date | null = null;
    const onlyAfter = options?.onlyAfter;
    const utcOffsetMinutes = options?.utcOffsetMinutes;

    for (const slot of slots) {
        const weekStart = slot.weekDate ?? slot.termStartDate ?? null;
        if (!weekStart) continue;

        const slotDate = computeSlotScheduledAtUtc(
            weekStart,
            slot.weekday,
            utcOffsetMinutes,
        );

        if (onlyAfter && !(slotDate > onlyAfter)) {
            continue;
        }

        if (earliest === null || slotDate < earliest) {
            earliest = slotDate;
        }
    }

    return earliest;
}
