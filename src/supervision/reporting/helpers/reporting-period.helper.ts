// src/supervision/reporting/helpers/reporting-period.helper.ts
import { BadRequestException } from '@nestjs/common';

export type ReportingPeriodPreset =
  | 'TERM'
  | 'TODAY'
  | 'THIS_WEEK'
  | 'THIS_MONTH'
  | 'CUSTOM';

export interface ResolvedReportingPeriod {
  preset: ReportingPeriodPreset;
  /** NULL في حالة TERM (كل الفصل)؛ غير NULL للفترات الجزئية [startAt, endAtExclusive) */
  startAt: Date | null;
  /** نهاية الفترة نصف المفتوحة بتوقيت Asia/Aden */
  endAtExclusive: Date;
  /** الحد الأقصى للاستحقاق التاريخي: LEAST(endAtExclusive, now) */
  cutoffAt: Date;
}

/** الإزاحة الثابتة لمنطقة Asia/Aden (اليمن لا يطبق التوقيت الصيفي: دائماً UTC+3) */
const ADEN_OFFSET_MS = 3 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** تحويل تاريخ UTC إلى مكونات اليوم المحلي بتوقيت Asia/Aden */
function toAdenParts(date: Date): {
  year: number;
  month: number; // 0-based
  day: number;
  dayOfWeek: number; // 0=Sun..6=Sat
} {
  const shifted = new Date(date.getTime() + ADEN_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth(),
    day: shifted.getUTCDate(),
    dayOfWeek: shifted.getUTCDay(),
  };
}

/** بناء Date(UTC) لبداية يوم محلي 00:00:00.000 بتوقيت Asia/Aden */
function adenStartOfDay(year: number, monthZeroBased: number, day: number): Date {
  const utcMs = Date.UTC(year, monthZeroBased, day, 0, 0, 0, 0) - ADEN_OFFSET_MS;
  return new Date(utcMs);
}

function parseYmdStrict(value: string, fieldName: string): { y: number; m: number; d: number } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) {
    throw new BadRequestException({
      errorCode: 'INVALID_DATE_FORMAT',
      message: `تنسيق التاريخ غير صالح في ${fieldName}؛ الصيغة المطلوبة YYYY-MM-DD`,
    });
  }
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const probe = new Date(Date.UTC(y, m - 1, d));
  if (
    probe.getUTCFullYear() !== y ||
    probe.getUTCMonth() !== m - 1 ||
    probe.getUTCDate() !== d
  ) {
    throw new BadRequestException({
      errorCode: 'INVALID_DATE_VALUE',
      message: `قيمة التاريخ غير صالحة في ${fieldName}`,
    });
  }
  return { y, m: m - 1, d };
}

/**
 * حسم حدود الفترة الزمنية نصف المفتوحة [startAt, endAtExclusive) بتوقيت Asia/Aden
 * وبداية الأسبوع يوم السبت (متوافق مع Reporting Data Spec v1.3 §2.2 وreports.service.ts).
 */
export function resolveReportingPeriod(params: {
  preset?: ReportingPeriodPreset;
  dateFrom?: string;
  dateTo?: string;
  now?: Date;
}): ResolvedReportingPeriod {
  const now = params.now ?? new Date();
  const preset: ReportingPeriodPreset = params.preset ?? 'TERM';
  const adenNow = toAdenParts(now);

  if (preset === 'TERM') {
    return {
      preset,
      startAt: null,
      endAtExclusive: now,
      cutoffAt: now,
    };
  }

  if (preset === 'TODAY') {
    const startAt = adenStartOfDay(adenNow.year, adenNow.month, adenNow.day);
    const endAtExclusive = new Date(startAt.getTime() + DAY_MS);
    return {
      preset,
      startAt,
      endAtExclusive,
      cutoffAt: now < endAtExclusive ? now : endAtExclusive,
    };
  }

  if (preset === 'THIS_WEEK') {
    // بداية الأسبوع يوم السبت (6): Sat->0, Sun->1, Mon->2, Tue->3, Wed->4, Thu->5, Fri->6
    const daysSinceSaturday = (adenNow.dayOfWeek + 1) % 7;
    const todayStart = adenStartOfDay(adenNow.year, adenNow.month, adenNow.day);
    const startAt = new Date(todayStart.getTime() - daysSinceSaturday * DAY_MS);
    const endAtExclusive = new Date(todayStart.getTime() + DAY_MS);
    return {
      preset,
      startAt,
      endAtExclusive,
      cutoffAt: now < endAtExclusive ? now : endAtExclusive,
    };
  }

  if (preset === 'THIS_MONTH') {
    const startAt = adenStartOfDay(adenNow.year, adenNow.month, 1);
    const todayStart = adenStartOfDay(adenNow.year, adenNow.month, adenNow.day);
    const endAtExclusive = new Date(todayStart.getTime() + DAY_MS);
    return {
      preset,
      startAt,
      endAtExclusive,
      cutoffAt: now < endAtExclusive ? now : endAtExclusive,
    };
  }

  // CUSTOM
  if (!params.dateFrom || !params.dateTo) {
    throw new BadRequestException({
      errorCode: 'CUSTOM_PERIOD_DATES_REQUIRED',
      message: 'يجب تحديد dateFrom و dateTo عند اختيار periodPreset=CUSTOM',
    });
  }
  const fromParts = parseYmdStrict(params.dateFrom, 'dateFrom');
  const toParts = parseYmdStrict(params.dateTo, 'dateTo');

  const startAt = adenStartOfDay(fromParts.y, fromParts.m, fromParts.d);
  // شاملة كامل يوم dateTo حتى 23:59:59.999 -> نهاية نصف مفتوحة = بداية اليوم التالي
  const endAtExclusive = new Date(
    adenStartOfDay(toParts.y, toParts.m, toParts.d).getTime() + DAY_MS,
  );

  if (endAtExclusive <= startAt) {
    throw new BadRequestException({
      errorCode: 'INVALID_DATE_RANGE',
      message: 'يجب أن يكون dateFrom أقدم من أو مساوياً لـ dateTo',
    });
  }
  const spanDays = (endAtExclusive.getTime() - startAt.getTime()) / DAY_MS;
  if (spanDays > 366) {
    throw new BadRequestException({
      errorCode: 'DATE_RANGE_TOO_WIDE',
      message: 'الحد الأقصى للفترة المخصصة هو 366 يوماً',
    });
  }

  const cutoffAt = endAtExclusive < now ? endAtExclusive : now;
  return {
    preset,
    startAt,
    endAtExclusive,
    cutoffAt,
  };
}

/** تطبيع رقم هاتف يمني/دولي إلى صيغة أرقام E.164 لواتساب (بدون +)، أو null إن كان غير صالح */
export function normalizeWhatsappPhone(raw: string | null | undefined): {
  phone: string | null;
  whatsappAvailable: boolean;
  whatsappPhoneE164: string | null;
} {
  if (!raw || !raw.trim()) {
    return { phone: null, whatsappAvailable: false, whatsappPhoneE164: null };
  }
  const trimmed = raw.trim();
  let digits = trimmed.replace(/[^\d]/g, '');
  if (digits.startsWith('00')) {
    digits = digits.slice(2);
  }
  // أرقام يمنية محلية (9 أرقام تبدأ بـ 7 مثل 77xxxxxxx أو 10 أرقام تبدأ بـ 07)
  if (digits.length === 10 && digits.startsWith('07')) {
    digits = `967${digits.slice(1)}`;
  } else if (digits.length === 9 && digits.startsWith('7')) {
    digits = `967${digits}`;
  } else if (digits.startsWith('9670') && digits.length === 13) {
    digits = `967${digits.slice(4)}`;
  }

  if (digits.length < 10 || digits.length > 15) {
    return { phone: trimmed, whatsappAvailable: false, whatsappPhoneE164: null };
  }
  return {
    phone: trimmed,
    whatsappAvailable: true,
    whatsappPhoneE164: digits,
  };
}

export function round1(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return null;
  return Math.round(num * 10) / 10;
}

export function toAdenIsoString(date: Date | null | undefined): string | null {
  if (!date) return null;
  const shifted = new Date(date.getTime() + ADEN_OFFSET_MS);
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  return (
    `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}` +
    `T${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}+03:00`
  );
}
